"""Run the real Shipyard server against fake GitHub and agent data, for the browser
smoke test (tests/ui/smoke.mjs) or to look at the sidebar without touching GitHub:

    python3 tests/ui/demo_server.py 4399
"""
import copy
import functools
import http.server
import json
import os
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent.parent), str(HERE.parent)]

from fixtures import check_run, pr_node  # noqa: E402
from test_orchestrator import FakeAgent, FakeGitHub  # noqa: E402

from shipyard.agents.claude_code import ClaudeCode  # noqa: E402
from shipyard.orchestrator import Orchestrator  # noqa: E402
from shipyard import config  # noqa: E402
from shipyard.config import REPO_DIR, validate_config  # noqa: E402
from shipyard.server import Handler  # noqa: E402


DESCRIPTIONS = {"PR_o/r_205": '<p>Bumps <a href="https://example.com/glob">glob</a>.</p>'
                 '<details><summary>Release notes</summary><p>Fixes a leak.</p></details>'
                 '<table><thead><tr><th>Before</th><th>After</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
                 '<img src="x" onerror="window.__xss=1"><a href="javascript:window.__xss=1">bad link</a>'
                 '<script>window.__xss=1</script>'
                 '<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" disabled checked> Ran tests</li></ul>'
                 '<p><img src="https://private-user-images.githubusercontent.com/1/2-d2fa4518-d649-4c36-85a2-3d08fae2dff3.png?jwt=x"></p>'}


class DemoGitHub(FakeGitHub):
    """Applies the merges, reviews, and review requests the smoke test makes, since the server
    re-reads a PR right after an action, and answers the merged-history and timeline reads."""

    def __init__(self):
        super().__init__()
        self.merged = {"author:@me": [], "reviewed-by:@me": []}
        self.drafts = {
            "PR_o/r_201": {"id": "PRR1", "body": "One issue with accents below.", "comments": [
                {"id": "PRC1", "body": "This strips accents before matching exact names.", "path": "search/tokenize.py",
                 "line": 12, "startLine": None, "originalLine": 12, "outdated": False,
                 "diffHunk": "@@ -10,2 +10,3 @@ def tokenize(text):\n     words = text.split()\n-    return words\n+    words = [strip_accents(w) for w in words]\n+    return [w.lower() for w in words]"},
                {"id": "PRC2", "body": "nit: unused import", "path": "search/index.py", "line": 2, "startLine": None,
                 "originalLine": 2, "outdated": False, "diffHunk": "@@ -1,1 +1,2 @@\n import re\n+import unicodedata"}]},
            "PR_o/r_202": {"id": "PRR2", "body": "Thanks! Empty exports still crash (export.py:40).", "comments": []},
            "PR_me/tools_207": {"id": "PRR3", "body": "One question on the wording.", "comments": []}}

        self.talk = {"PR_o/r_104": [
            {"id": "IC1", "body": "Is this **ready** for review?<!-- tracker:abc -->", "createdAt": ago(hours=2), "url": "https://github.com/o/r/pull/104#c1",
             "author": {"__typename": "User", "login": "jm", "avatarUrl": ""}},
            {"id": "IC2", "body": "Coverage report: 91%", "createdAt": ago(hours=1), "url": "https://github.com/o/r/pull/104#c2",
             "author": {"__typename": "Bot", "login": "codecov", "avatarUrl": ""}},
            {"id": "IC3", "body": "Preview app deploys soon.", "createdAt": ago(hours=1), "url": "",
             "author": {"__typename": "User", "login": "DeployBot", "avatarUrl": ""}}]}

    def graphql(self, query, variables=None):
        q = (variables or {}).get("q", "")
        if "merged:" in q and ".." in q:
            mine = "reviewed-by:@me" not in q
            rows = []
            for d in range(0, 84, 3 if mine else 4):
                age = 1 + (d * 7) % (5 if mine else 3)
                n = d // (3 if mine else 4)
                size = [18, 64, 140, 320, 760, 1400][n % 6]
                author = "me" if mine else ["ana", "raj", "ana", "lee", "dependabot"][n % 5]
                reviewers = [["ana", "raj", "lee", "kim", "ana"][n % 5]] + (["lee"] if n % 3 == 0 else []) if mine else ["me"]
                rows.append({"createdAt": ago(days=d + age, hours=3), "mergedAt": ago(days=d),
                             "additions": size * 3 // 4, "deletions": size // 4,
                             "author": {"__typename": "Bot" if author == "dependabot" else "User", "login": author},
                             "reviews": {"nodes": [{"state": "APPROVED", "author": {"login": r},
                                                    "submittedAt": ago(days=d + age, hours=3 - (2 + (n * 5 + i * 7) % 20))}
                                                   for i, r in enumerate(reviewers)]}})
            lo, hi = q.split("merged:")[1].split()[0].split("..")
            rows = [r for r in rows if lo <= r["mergedAt"][:10] <= hi]
            return {"search": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": rows}}
        if "is:merged" in q:
            nodes = self.merged["reviewed-by:@me" if "reviewed-by:@me" in q else "author:@me"]
            words = [w.lower() for w in q.split() if ":" not in w]
            nodes = [n for n in nodes if all(w in n["title"].lower() for w in words)]
            return {"search": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": copy.deepcopy(nodes)}}
        if "updatePullRequestReviewComment" in query:
            for d in self.drafts.values():
                for c in d["comments"]:
                    if c["id"] == variables["id"]:
                        c["body"] = variables["body"]
            return {}
        if "submitPullRequestReview" in query:
            node = self.nodes.get(next((k for k, d in self.drafts.items() if d["id"] == variables["id"]), None))
            if node:
                state = {"APPROVE": "APPROVED", "REQUEST_CHANGES": "CHANGES_REQUESTED"}.get(variables["event"], "COMMENTED")
                node["viewerLatestReview"] = {"databaseId": 14, "state": state, "submittedAt": ago(minutes=0),
                                              "commit": {"oid": node["headRefOid"]}, "onBehalfOf": {"nodes": []}}
                node["reviewRequests"]["nodes"] = [r for r in node["reviewRequests"]["nodes"]
                                                   if r["requestedReviewer"].get("login") != "me"]
            self.drafts = {k: d for k, d in self.drafts.items() if d["id"] != variables["id"]}
            return {}
        if "deletePullRequestReviewComment" in query:
            for d in self.drafts.values():
                d["comments"] = [c for c in d["comments"] if c["id"] != variables["id"]]
            return {}
        if "markPullRequestReadyForReview" in query:
            node = self.nodes[variables["id"]]
            node["isDraft"] = False
            self.put(node, *[name for name, nodes in self.lists.items() if node in nodes])
            return {}
        if "node(id:" in query:
            d = self.drafts.get(variables["id"])
            return {"node": {
                "bodyHTML": DESCRIPTIONS.get(variables["id"], "<p>Does a thing.</p>"),
                **({"suggestedReviewers": [{"reviewer": {"login": "ana"}}],
                    "repository": {"assignableUsers": {"nodes": [{"login": "me"}, {"login": "raj"}]}}}
                   if variables.get("draft") else {}),
                "conversation": {"nodes": copy.deepcopy(self.talk.get(variables["id"], []))}, "reviews": {"nodes": []},
                "reviewThreads": {"nodes": [
                    {"isResolved": t["isResolved"], "path": t["path"], "line": t["line"],
                     "root": {"nodes": [{"databaseId": t["comments"]["nodes"][0]["databaseId"]}]},
                     "comments": {"nodes": [{"id": f"RC{c['databaseId']}", "body": c["body"], "createdAt": c["createdAt"],
                                             "url": "", "author": {"__typename": "User", "avatarUrl": "", **c["author"]}}
                                            for c in t["comments"]["nodes"]]}}
                    for t in self.nodes.get(variables["id"], {}).get("reviewThreads", {}).get("nodes", [])]},
                "pendingReviews": {"nodes": [{"id": d["id"], "body": d["body"], "author": {"login": "me"},
                                              "comments": {"nodes": copy.deepcopy(d["comments"])}}] if d else []}}}
        if "PullRequestAutoMerge(" in query:
            node = self.nodes[variables["id"]]
            on = "enablePullRequestAutoMerge" in query
            node.update(autoMergeRequest={"enabledAt": ago(minutes=0)} if on else None,
                        viewerCanDisableAutoMerge=on, viewerCanEnableAutoMerge=not on)
            self.put(node, *[name for name, nodes in self.lists.items() if node in nodes])
            return {}
        if "mergePullRequest" in query:
            node = self.nodes[variables["id"]]
            node.update(state="MERGED", mergedAt=ago(minutes=0))
            self.put(node)
        return super().graphql(query, variables)

    def rest(self, method, path, body=None):
        if path.endswith("/approve"):
            self.awaiting_runs = []
        if path.endswith("/replies"):
            for node in self.nodes.values():
                for t in node["reviewThreads"]["nodes"]:
                    if t["comments"]["nodes"][0]["databaseId"] == int(path.split("/")[-2]):
                        reply = {"databaseId": 950, "body": body["body"], "createdAt": ago(minutes=0), "author": {"login": "me"}}
                        t["comments"]["nodes"].append(reply)
                        t["latest"] = {"nodes": [reply]}
        if path.startswith("/repos/o/r/issues/") and path.endswith("/comments"):
            self.talk.setdefault(f"PR_o/r_{path.split('/')[-2]}", []).append(
                {"id": f"IC{len(self.calls)}", "body": body["body"], "createdAt": ago(minutes=0), "url": "",
                 "author": {"__typename": "User", "login": "me", "avatarUrl": ""}})
        if path.endswith("/compare/h111...h110"):
            return {"ahead_by": 3}
        if path.endswith("/requested_reviewers"):
            number = int(path.split("/")[-2])
            node = next(n for n in self.nodes.values() if n["number"] == number)
            node["reviewRequests"]["nodes"] += [{"requestedReviewer": {"__typename": "User", "login": r}}
                                                for r in (body or {}).get("reviewers") or []]
        return super().rest(method, path, body)


def ago(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).strftime("%Y-%m-%dT%H:%M:%SZ")


def approved(at, oid):
    return {"databaseId": 12, "state": "APPROVED", "submittedAt": at, "commit": {"oid": oid}, "onBehalfOf": {"nodes": []}}


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 4399
    tmp = Path(tempfile.mkdtemp(prefix="shipyard-demo-"))
    checkout = tmp / "dev" / "r" / ".claude" / "worktrees" / "feature"
    checkout.mkdir(parents=True)
    merged_wt = tmp / "dev" / "r" / ".claude" / "worktrees" / "old-feature"
    merged_wt.mkdir(parents=True)

    gh = DemoGitHub()
    gh.put(pr_node(101, head="h101", branch="me/webhook-retry", decision="CHANGES_REQUESTED",
                   title="Add retry to the webhook sender",
                   reviews=[{"state": "CHANGES_REQUESTED", "author": "rev", "body": "A couple of things."}],
                   threads=[{"body": "Why retry 5 times? GitHub already retries.", "comment_id": 501,
                             "path": "webhooks.py", "line": 12,
                             "hunk": "@@ -10,2 +10,3 @@\n def send(event):\n-    retries = 3\n+    retries = 5"}],
                   updated=ago(hours=1)), "author:@me")
    gh.base_contexts = [check_run("rspec", "FAILURE", job=70, run=71)]
    gh.put(pr_node(102, head="h102", branch="me/ci-cache", ci="FAILURE",
                   contexts=[check_run("rspec", "FAILURE", job=7, run=8)], requested=["jm"],
                   requested_at={"jm": ago(hours=3)}, updated=ago(hours=2)), "author:@me")
    gh.put(pr_node(103, head="h103", branch="me/parser", decision="APPROVED",
                   reviews=[{"state": "APPROVED", "author": "jm", "body": ""}]), "author:@me")
    gh.put(pr_node(109, head="h109", branch="me/lookups", decision="APPROVED",
                   reviews=[{"state": "APPROVED", "author": "jm", "body": "Approving, though I'd prefer a Map here."}],
                   threads=[{"body": "Should the docs mention the new lookup?", "author": "jm", "path": "docs/lookups.md",
                             "line": 4, "comment_id": 709}]),
           "author:@me")
    gh.put(pr_node(110, head="h110", branch="me/schema", decision="APPROVED", mergeable="CONFLICTING",
                   reviews=[{"state": "APPROVED", "author": "jm", "body": ""}]), "author:@me")
    gh.put(pr_node(112, head="h112", branch="me/stuck-ci", decision="APPROVED", merge_state="BLOCKED",
                   queued=[("Build", 4112, ago(hours=13))],
                   reviews=[{"state": "APPROVED", "author": "jm", "body": ""}]), "author:@me")
    gh.put(pr_node(113, head="h113", branch="me/hotfix", base="release", decision="APPROVED", merge_state="BLOCKED",
                   base_rules=["UPDATE"], reviews=[{"state": "APPROVED", "author": "jm", "body": ""}]), "author:@me")
    gh.put(pr_node(111, head="h111", branch="me/schema-docs", base="me/schema", requested=["jm"],
                   requested_at={"jm": ago(hours=1)}), "author:@me")
    lookups = pr_node(98, head="h98", branch="me/merge-on-approval", requested=["jm"])
    gh.put(lookups, "author:@me")
    gh.put(pr_node(104, head="h104", branch="me/onboarding", draft=True, committed=ago(days=5),
                   updated=ago(days=5)), "author:@me")
    gh.put(pr_node(105, head="h105", branch="me/auth", requested=["jm"], requested_at={"jm": ago(hours=30)},
                   updated=ago(hours=30)), "author:@me")
    gh.put(pr_node(106, head="h106", branch="me/readme", decision="CHANGES_REQUESTED",
                   reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"}], threads=[{"body": "Typo", "author": "rev", "replies": ["me"]}]),
           "author:@me")
    gh.put(pr_node(107, head="h107", branch="me/typo", decision="CHANGES_REQUESTED",
                   reviews=[{"state": "COMMENTED", "author": "rev"}],
                   threads=[{"body": "Done?", "author": "me"}, {"body": "Not yet", "author": "rev"}]), "author:@me")
    gh.put(pr_node(108, head="h108", branch="me/flag", decision="CHANGES_REQUESTED", requested=["rev"]), "author:@me")
    gh.put(pr_node(114, head="h114", branch="me/copy", decision="APPROVED", ci="PENDING", requested=["jm"],
                   standing=[("APPROVED", "jm")]), "author:@me")
    fork = pr_node(206, author="fay", head="h206", branch="fay/first-pr", requested=["me"], ci=None, updated=ago(hours=2))
    fork["isCrossRepository"] = True
    gh.put(fork, "review-requested:@me")
    gh.awaiting_runs = [{"id": 4206, "name": "CI", "event": "pull_request"}]
    for n, author, title in ((210, "hu", "Translate the weekday names to Portuguese"),
                             (211, "ivy", "Read a range of one value as that value")):
        first = pr_node(n, author=author, head=f"h{n}", branch=f"{author}/{n}", requested=["me"], ci=None, title=title,
                        updated=ago(hours=8))
        first["isCrossRepository"] = True
        gh.put(first, "review-requested:@me")
    gh.put(pr_node(201, author="alice", head="h201", branch="alice/search", requested=["me"],
                   updated=ago(hours=4)), "review-requested:@me")
    gh.put(pr_node(202, author="bob", head="h202", branch="bob/export", requested=["me"],
                   my_review={"databaseId": 9, "state": "CHANGES_REQUESTED", "submittedAt": ago(days=1),
                              "commit": {"oid": "old"}},
                   threads=[{"body": "Handle empty export", "author": "me"}], updated=ago(hours=5)),
           "review-requested:@me", "reviewed-by:@me")
    gh.put(pr_node(203, author="cy", head="h203", branch="cy/follow-up", standing=[("CHANGES_REQUESTED", "me")],
                   threads=[{"body": "Rename this", "author": "me", "replies": ["cy"], "at": ago(hours=2)},
                            {"body": "And this", "author": "me"},
                            {"body": "Old one", "author": "me", "replies": ["cy"], "at": ago(days=2)}],
                   my_review={"databaseId": 10, "state": "COMMENTED", "submittedAt": ago(days=1),
                              "commit": {"oid": "h203"}, "onBehalfOf": {"nodes": []}}), "reviewed-by:@me")
    gh.put(pr_node(204, author="di", head="h204", branch="di/drive-by",
                   my_review={"databaseId": 11, "state": "COMMENTED", "submittedAt": ago(days=1),
                              "commit": {"oid": "h204"}, "onBehalfOf": {"nodes": []}}), "reviewed-by:@me")
    gh.put(pr_node(205, author="ed", head="h205", branch="ed/asked", requested_at={"me": ago(days=2)},
                   my_review={"databaseId": 13, "state": "COMMENTED", "submittedAt": ago(days=1),
                              "commit": {"oid": "h205"}, "onBehalfOf": {"nodes": []}}), "reviewed-by:@me")
    for n, title in ((208, "Bump ws from 8.23.1 to 8.23.2"), (209, "Bump vite from 8.4.1 to 8.4.2")):
        bump = pr_node(n, author="dependabot", head=f"h{n}", branch=f"dependabot/{n}", requested=["me"],
                       title=title, updated=ago(hours=13))
        bump["author"]["__typename"] = "Bot"
        gh.put(bump, "review-requested:@me")
    for n, title, reviewed in ((212, "Bump packaging from 26.3 to 26.4", "h212"), (213, "Bump distlib from 0.4.4 to 0.4.5", "h213"),
                               (214, "Bump virtualenv from 21.15.5 to 21.17.2", "old")):
        bump = pr_node(n, author="dependabot", head=f"h{n}", branch=f"dependabot/{n}", title=title, decision="APPROVED",
                       updated=ago(hours=3), my_review={"databaseId": n, "state": "APPROVED", "submittedAt": ago(hours=4),
                                                         "commit": {"oid": reviewed}, "onBehalfOf": {"nodes": []}})
        bump["author"]["__typename"] = "Bot"
        gh.put(bump, "reviewed-by:@me")
    gh.put(pr_node(207, author="gus", head="h207", repo="me/tools", branch="gus/arabic-comma", updated=ago(hours=8)),
           "user:@me -author:@me")
    gh.merged["author:@me"] = [pr_node(99, head="h99", branch="me/old-feature", state="MERGED", merged_at=ago(hours=20)),
                               pr_node(93, head="h93", branch="me/retry-note", state="MERGED", merged_at=ago(hours=30),
                                       updated=ago(hours=2), comments=[{"author": "jm", "at": ago(hours=2)}])]
    gh.nodes["PR_o/r_93"] = gh.merged["author:@me"][1]
    gh.merged["reviewed-by:@me"] = [
        pr_node(97, author="cy", head="h97", state="MERGED", merged_at=ago(hours=5),
                threads=[{"body": "Why?", "author": "me", "replies": ["cy"], "at": ago(hours=5)}],
                my_review=approved(ago(hours=6), "h97")),
        pr_node(96, author="cy", head="h96", state="MERGED", merged_at=ago(hours=1),
                comments=[{"author": "cy", "at": ago(hours=1)}], my_review=approved(ago(hours=2), "h96")),
        pr_node(95, author="cy", head="h95", state="MERGED", merged_at=ago(hours=1),
                comments=[{"author": "cy", "at": ago(hours=3)}, {"author": "me", "at": ago(hours=2)}],
                my_review=approved(ago(hours=4), "h95")),
    ]

    transcript = tmp / "s-open.jsonl"
    transcript.write_text("".join(json.dumps({"type": "user", "message": {"role": "user", "content": t}}) + "\n"
                                  for t in ["Add retries to the webhook sender", "make the backoff exponential",
                                            "open the PR"]))
    os.utime(transcript, (time.time() - 7200, time.time() - 7200))

    class DemoAgent(FakeAgent):
        started = set()

        def run(self, cwd, prompt, *args, **kw):
            result = super().run(cwd, prompt, *args, **kw)
            if "started this session" in prompt:
                self.started.add(result["session_id"])
            return result

        def session_file(self, path, sid):
            return transcript if sid == "s-open" or sid in self.started else None

        def user_messages(self, text):
            return ClaudeCode().user_messages(text)

        def title(self, text):
            return ClaudeCode().title(text)

    agent = DemoAgent(str(checkout))
    agent.answers = {
        '"Bump ': {
            "summary": "A patch bump with a lockfile change only.",
            "proposals": [{"action": "submit_review", "confidence": "high", "reason": "patch bump, lockfile only",
                           "payload": {"event": "APPROVE", "body": "Patch bump.", "comments": []}}],
            "auto_approve": {"on": False, "why": "nothing to re-check"}},
        "reviewer requested changes": {
            "summary": "Rev questions the retry count and wants the backoff capped. Plan: drop `MAX_RETRIES` "
                       "to 3 with jitter, and reply that GitHub doesn't retry failed deliveries.",
            "proposals": [{"action": "continue", "confidence": "high", "reason": "the backoff change needs code"},
                          {"action": "post_reply", "confidence": "high", "reason": "the question has a factual answer",
                           "payload": {"comment_id": 501, "body": "GitHub doesn't retry failed deliveries, "
                                       "so we do. I'll drop it to 3 with jitter."}}]},
        "CI failure": {
            "summary": "rspec timed out reaching the npm registry; the diff doesn't touch that path.",
            "proposals": [{"action": "rerun_checks", "confidence": "high", "reason": "network timeout, looks flaky"},
                          {"action": "apply_fix", "confidence": "low", "reason": "pin the registry mirror",
                           "payload": {"diff": "--- a/.npmrc\n+++ b/.npmrc\n@@ -0,0 +1 @@\n+registry=https://mirror.example/\n"}}]},
        "first-pass code review": {
            "summary": "Adds fuzzy search to the index. Solid overall; the tokenizer drops accents, "
                       "which breaks exact matches for non-ASCII names.",
            "proposals": [{"action": "submit_review", "confidence": "medium", "reason": "one real bug, otherwise fine",
                           "payload": {"event": "REQUEST_CHANGES", "body": "One issue with accents below.",
                                       "comments": [{"path": "search/tokenize.py", "line": 12,
                                                     "body": "This strips accents before matching exact names."}]}}],
            "auto_approve": {"on": True, "why": "the one fix is small and checkable from the diff"}},
        "merging in main": {
            "summary": "Both sides renamed the migration's column; kept main's name and the PR's default.",
            "proposals": [{"action": "push_merge", "confidence": "high", "reason": "both changes survive",
                           "payload": {"files": [{"path": "db/schema.sql",
                                                  "resolutions": ["owner_id INTEGER NOT NULL DEFAULT 0"]}]}}]},
        "re-review": {
            "summary": "2 of 3 threads addressed; empty exports still crash.", "addressed": 2, "total": 3,
            "proposals": [{"action": "comment_unresolved", "confidence": "high", "reason": "one thread is open",
                           "payload": {"body": "Thanks! Empty exports still crash (export.py:40)."}}]},
    }
    wts = [{"repo": "o/r", "branch": "me/webhook-retry", "path": str(checkout), "main": False,
            "workspace": None, "dirty": False, "activity": 0},
           {"repo": "o/r", "branch": "me/ci-cache", "path": str(checkout), "main": False,
            "workspace": None, "dirty": False, "activity": 0},
           {"repo": "o/r", "branch": "me/old-feature", "path": str(merged_wt), "main": False,
            "workspace": None, "dirty": False, "activity": 0}]
    for target in ("shipyard.orchestrator.adapter_for", "shipyard.server.worktrees.discover",
                   "shipyard.orchestrator.worktrees.discover", "shipyard.orchestrator.worktrees.review_worktree",
                   "shipyard.orchestrator.worktrees.ensure_clone"):
        value = {"shipyard.orchestrator.adapter_for": agent,
                 "shipyard.orchestrator.worktrees.review_worktree": {"ok": True, "path": str(checkout)},
                 "shipyard.orchestrator.worktrees.ensure_clone": {"ok": False, "error": "No local clone of o/r."}}.get(target, wts)
        mock.patch(target, return_value=value).start()
    mock.patch("shipyard.orchestrator.worktrees.merge_worktree", return_value={
        "ok": True, "path": str(checkout), "head": "h110", "other": [],
        "files": {"db/schema.sql": [(0, 5, "user_id INTEGER DEFAULT 0\n", "owner_id INTEGER NOT NULL\n")]}}).start()
    mock.patch("shipyard.orchestrator.worktrees.commit_merge", return_value="c" * 40).start()
    mock.patch.dict("shipyard.actions.RUN", push_merge=lambda *a: "resolved the conflicts with main and pushed the merge").start()

    mock.patch.dict("shipyard.config.AUTO_DEFAULTS", approve_rereview=True).start()
    mock.patch.dict(config.RULE_DEFAULTS["passes"], pre_review="auto").start()
    comp = Orchestrator(validate_config({"rules": {"passes": {"feedback": "auto"}}, "auto": {"rerun_checks": False}}), [str(tmp / "dev")], tmp / "demo.db", github=gh,
                     config_path=tmp / "shipyard.config.json")
    comp.poller.block_grace = 0
    comp.poll_once()
    lookups.update(state="MERGED", reviewDecision="APPROVED", updatedAt=ago(minutes=10), mergedAt=ago(minutes=10),
                   latestReviews={"nodes": [{"databaseId": 98, "state": "APPROVED", "submittedAt": ago(minutes=10),
                                             "body": "Approving, though I'd prefer a Map here.",
                                             "author": {"login": "jm"}, "commit": {"oid": "h98"}}]})
    gh.put(lookups)
    comp.poll_once()
    comp.db.add_card("o/r#108", {"kind": "pass", "title": "Feedback", "handled": {
        "action": "enable_auto_merge", "result": "turned on auto-merge", "undoable": True}}, status="handled")
    Handler.session_token = "demo-token"
    Handler.orchestrator = comp
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port),
                                            functools.partial(Handler, directory=str(REPO_DIR)))
    httpd.daemon_threads = True
    print(f"demo server on http://localhost:{port}", flush=True)
    comp.drain_queue()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    os._exit(0)


if __name__ == "__main__":
    main()
