import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from shipyard import actions
from shipyard.github import GitHubError, log_excerpt

from fixtures import check_run, snap


class RecordingGitHub:
    def __init__(self, fail_inline=None, graphql_errors=()):
        self.calls = []
        self.fail_inline = fail_inline
        self.graphql_errors = list(graphql_errors)

    def rest(self, method, path, body=None):
        if self.fail_inline and body and body.get("comments"):
            raise self.fail_inline
        self.calls.append((method, path, body))

    def graphql(self, query, variables):
        self.calls.append(("graphql", query, variables))
        if self.graphql_errors:
            raise self.graphql_errors.pop(0)


class Actions(unittest.TestCase):
    def test_review_with_a_bad_line_folds_comments_into_the_body(self):
        gh = RecordingGitHub(fail_inline=GitHubError("line must be part of the diff", 422))
        payload = {"event": "COMMENT", "body": "Summary.", "comments": [{"path": "a.py", "line": 9, "body": "Hmm."}]}
        self.assertEqual(actions.run(gh, "submit_review", snap(author="alice"), payload), "submitted a review")
        method, path, body = gh.calls[-1]
        self.assertEqual(path, "/repos/o/r/pulls/1/reviews")
        self.assertNotIn("comments", body)
        self.assertIn("`a.py:9` Hmm.", body["body"])

    def test_review_is_not_reposted_after_a_timeout(self):
        gh = RecordingGitHub(fail_inline=GitHubError("network error reaching GitHub"))
        payload = {"event": "COMMENT", "body": "x", "comments": [{"path": "a.py", "line": 9, "body": "y"}]}
        with self.assertRaises(GitHubError):
            actions.run(gh, "submit_review", snap(author="alice"), payload)
        self.assertEqual(gh.calls, [])

    def test_merge_keeps_its_method_unless_the_repo_disallows_it(self):
        gh = RecordingGitHub(graphql_errors=[GitHubError("Merge method squash merging is not allowed on this repository")])
        self.assertEqual(actions.run(gh, "merge", snap(), {}), "merged (merge)")
        self.assertEqual(gh.calls[-1][2]["head"], "aaa")  # pinned to the head you saw
        gh = RecordingGitHub(graphql_errors=[GitHubError("Required status check \"ci\" is expected")])
        with self.assertRaises(actions.ActionError):
            actions.run(gh, "merge", snap(), {})
        self.assertEqual(len(gh.calls), 1)

    def test_merge_and_auto_merge_start_with_your_last_used_method(self):
        gh = RecordingGitHub()
        self.assertEqual(actions.run(gh, "merge", {**snap(), "merge_method": "MERGE"}, {}), "merged (merge)")
        actions.run(gh, "enable_auto_merge", {**snap(), "merge_method": "REBASE"}, {})
        self.assertEqual(gh.calls[-1][2]["m"], "REBASE")

    def test_stacked_pr_merges_through_the_async_api(self):
        gh = RecordingGitHub(graphql_errors=[GitHubError(
            "This pull request is part of a stack and must be merged using the asynchronous merge REST API.")])
        self.assertEqual(actions.run(gh, "merge", snap(), {}), "merging (squash)")
        self.assertEqual(gh.calls[-1], ("PUT", "/repos/o/r/pulls/1/merge-async", {"merge_method": "squash", "sha": "aaa"}))

    def test_approve_can_turn_auto_merge_on_or_merge_when_nothing_is_pending(self):
        gh = RecordingGitHub()
        payload = {"merge": True}
        self.assertEqual(actions.run(gh, "approve", snap(author="bob"), payload), "approved and enabled auto-merge")
        self.assertEqual(gh.calls[0][1], "/repos/o/r/pulls/1/reviews")
        self.assertIn("enablePullRequestAutoMerge", gh.calls[1][1])
        self.assertEqual(payload["merged"], "auto_merge")
        gh = RecordingGitHub(graphql_errors=[GitHubError("Pull request is in clean status")])
        payload = {"merge": True}
        self.assertEqual(actions.run(gh, "approve", snap(author="bob"), payload), "approved and merged (squash)")
        self.assertIn("mergePullRequest", gh.calls[-1][1])
        self.assertEqual(payload["merged"], "merged")
        gh = RecordingGitHub(graphql_errors=[GitHubError("Required status check \"ci\" is expected")])
        payload = {"merge": True}
        self.assertTrue(actions.run(gh, "approve", snap(author="bob"), payload).startswith("approved, but merging failed"))
        self.assertNotIn("merged", payload)
        payload = {"merge": True}
        self.assertEqual(actions.run(RecordingGitHub(), "approve", {**snap(author="bob"), "auto_merge": True}, payload),
                         "approved and auto-merge was already on")
        self.assertEqual(payload["merged"], "auto_merge")
        gh = RecordingGitHub(graphql_errors=[GitHubError("Pull request Pull request is in unstable status")])
        payload = {"merge": True}
        self.assertEqual(actions.run(gh, "approve", snap(author="bob", ci="FAILURE"), payload),
                         "approved and holding the merge until the checks pass")
        self.assertTrue(payload["hold_merge"])
        self.assertFalse(any("mergePullRequest" in c[1] for c in gh.calls))
        gh = RecordingGitHub()
        self.assertEqual(actions.run(gh, "approve", snap(author="bob"), {}), "approved")
        self.assertEqual(len(gh.calls), 1)

    def test_non_approval_review_needs_text(self):
        with self.assertRaises(actions.ActionError):
            actions.run(RecordingGitHub(), "submit_review", snap(author="alice"), {"event": "REQUEST_CHANGES"})
        with self.assertRaises(actions.ActionError):
            actions.run(RecordingGitHub(), "post_reply", snap(), {"body": "  "})

    def test_reply_and_resolve(self):
        gh = RecordingGitHub()
        result = actions.run(gh, "post_reply", snap(), {"body": "Done.", "comment_id": 7, "thread_id": "T1", "resolve": True})
        self.assertEqual(result, "replied on a review thread and resolved it")
        self.assertTrue(gh.calls[0][1].endswith("/comments/7/replies"))
        self.assertIn("resolveReviewThread", gh.calls[1][1])
        self.assertEqual(gh.calls[1][2], {"id": "T1"})

    def test_apply_suggestion_commits_and_pushes(self):
        with tempfile.TemporaryDirectory() as tmp:
            git = lambda cwd, *a: subprocess.run(["git", "-C", cwd, *a], check=True, capture_output=True, text=True).stdout.strip()
            remote, work = os.path.join(tmp, "remote.git"), os.path.join(tmp, "work")
            subprocess.run(["git", "init", "-q", "--bare", remote], check=True)
            subprocess.run(["git", "clone", "-q", remote, work], check=True, capture_output=True)
            for k, v in (("user.name", "t"), ("user.email", "t@example.com")):
                git(work, "config", k, v)
            git(work, "checkout", "-q", "-b", "feature")
            Path(work, "app.py").write_text("a = 1\nretries = 5\nb = 2\n")
            git(work, "add", "app.py")
            git(work, "commit", "-q", "-m", "init")
            s = snap(branch="feature", head=git(work, "rev-parse", "HEAD"))
            gh = RecordingGitHub()
            result = actions.run(gh, "apply_suggestion", s, {"path": "app.py", "line": 2, "suggestion": "MAX_RETRIES = 5",
                                                             "author": "rev", "thread_id": "T1", "resolve": True}, {"worktree": {"path": work}})
            self.assertEqual(result, "applied a suggestion, pushed, and resolved its thread")
            self.assertEqual(Path(work, "app.py").read_text(), "a = 1\nMAX_RETRIES = 5\nb = 2\n")
            self.assertEqual(git(remote, "log", "-1", "--format=%s", "feature"), "Apply suggestion from @rev")
            with self.assertRaises(actions.ActionError):
                actions.run(gh, "apply_suggestion", s, {"path": "../x", "line": 1, "suggestion": ""}, {"worktree": {"path": work}})

    def test_splice_lines_replaces_and_deletes(self):
        self.assertEqual(actions.splice_lines("a\nb\nc\n", 2, 3, "B\nC2\nD"), "a\nB\nC2\nD\n")
        self.assertEqual(actions.splice_lines("a\nb\nc", 3, 3, "z"), "a\nb\nz")
        self.assertEqual(actions.splice_lines("a\nb\n", 1, 1, ""), "b\n")
        with self.assertRaises(actions.ActionError):
            actions.splice_lines("a\n", 2, 2, "x")

    def test_log_excerpt_ends_at_the_last_error(self):
        log = "\n".join(["2026-01-01T00:00:00.1Z ##[group]Run tests", "2026-01-01T00:00:01.2Z 1 failed",
                         "2026-01-01T00:00:01.3Z ##[endgroup]", "2026-01-01T00:00:02.0Z ##[error]Process exited with code 1",
                         "2026-01-01T00:00:03.0Z Post job cleanup."])
        self.assertEqual(log_excerpt(log), "1 failed\n##[error]Process exited with code 1")

    def test_add_draft_comment_starts_a_review_when_there_is_none(self):
        class StartsReview(RecordingGitHub):
            def graphql(self, query, variables):
                super().graphql(query, variables)
                return {"addPullRequestReview": {"pullRequestReview": {"id": "R9"}}}
        gh = StartsReview()
        actions.run(gh, "add_draft_comment", snap(), {"path": "a.py", "line": 4, "side": "RIGHT", "body": "Why?"})
        self.assertIn("addPullRequestReview(", gh.calls[0][1])
        self.assertEqual(gh.calls[1][2], {"review": "R9", "path": "a.py", "line": 4, "side": "RIGHT", "body": "Why?"})

    def test_submit_draft_review(self):
        gh = RecordingGitHub()
        self.assertEqual(actions.run(gh, "submit_draft_review", snap(), {"review_id": "R1", "event": "APPROVE", "body": " LGTM "}), "approved")
        self.assertIn("submitPullRequestReview", gh.calls[0][1])
        self.assertEqual(gh.calls[0][2], {"id": "R1", "event": "APPROVE", "body": "LGTM"})
        with self.assertRaises(actions.ActionError):
            actions.run(gh, "submit_draft_review", snap(), {"review_id": "R1", "event": "MERGE"})

    def test_react_rejects_unknown_reactions(self):
        with self.assertRaises(actions.ActionError):
            actions.run(RecordingGitHub(), "react", snap(), {"subject_id": "C1", "content": "THUMBS_UP; drop"})

    def test_rerequest_splits_users_and_teams(self):
        gh = RecordingGitHub()
        actions.run(gh, "rerequest_review", snap(), {"reviewers": ["jm", "team:web"]})
        self.assertEqual(gh.calls[-1][2], {"reviewers": ["jm"], "team_reviewers": ["web"]})

    def test_rerun_only_failed_actions_runs(self):
        gh = RecordingGitHub()
        s = snap(ci="FAILURE", contexts=[check_run("a", "FAILURE", run=3), check_run("b", "FAILURE", job=12, run=3)])
        self.assertIn("1 workflow run", actions.run(gh, "rerun_checks", s, {}))
        with self.assertRaises(actions.ActionError):
            actions.run(gh, "rerun_checks", snap(), {})

    def test_restart_runs_cancels_then_reruns(self):
        gh = RecordingGitHub()
        s = snap(decision="APPROVED", merge_state="BLOCKED", queued=[("Build", 77, "2026-10-20T22:00:00Z")])
        actions.run(gh, "restart_runs", s, {})
        self.assertEqual([c[1] for c in gh.calls], ["/repos/o/r/actions/runs/77/cancel", "/repos/o/r/actions/runs/77/rerun"])

    def test_unknown_action(self):
        with self.assertRaises(actions.ActionError):
            actions.run(RecordingGitHub(), "force_push", snap(), {})


if __name__ == "__main__":
    unittest.main()
