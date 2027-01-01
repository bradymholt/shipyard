import copy
from datetime import datetime, timedelta, timezone
import os
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from shipyard import actions
from shipyard.agents import AgentError
from shipyard.github import GitHubError
from shipyard.orchestrator import Orchestrator
from shipyard.config import read_config, validate_config
from shipyard.settings import MISSING
from shipyard.state import State

from fixtures import VIEWER, check_run, pr_node


class FakeGitHub:
    def __init__(self):
        self.lists = {"author:@me": [], "review-requested:@me": [], "reviewed-by:@me": [], "user:@me -author:@me": []}
        self.nodes = {}
        self.calls = []
        self.compare = {"files": [{"filename": "a.py", "status": "modified", "additions": 3, "deletions": 1}]}
        self.pr_files = [{"filename": "a.py"}]
        self.running_runs = set()
        self.base_contexts = []
        self.awaiting_runs = []

    def put(self, node, *lists):
        self.nodes[node["id"]] = node
        for name in self.lists:
            self.lists[name] = [n for n in self.lists[name] if n["id"] != node["id"]]
        for name in lists:
            self.lists[name].append(node)

    def graphql(self, query, variables=None):
        if "search(" in query:
            nodes = self.lists[max((k for k in self.lists if k in variables["q"]), key=len)]
            if "merged:" in variables["q"]:
                lo, hi = variables["q"].split("merged:")[1].split("..")
                nodes = [n for n in nodes if lo <= (n.get("mergedAt") or "")[:10] <= hi]
            return {"viewer": {"login": VIEWER},
                    "search": {"pageInfo": {"hasNextPage": False}, "nodes": copy.deepcopy(nodes)}}
        if "nodes(ids" in query:
            return {"nodes": [copy.deepcopy(self.nodes.get(i)) for i in variables["ids"]]}
        if "ref(qualifiedName" in query:
            return {"repository": {"ref": {"target": {"statusCheckRollup": {"contexts": {"nodes": self.base_contexts}}}}}}
        self.calls.append(("graphql", query.split("(")[0].split()[-1], variables))
        return {}

    def rest(self, method, path, body=None):
        self.calls.append((method, path, body))
        if path.endswith("/rerun-failed-jobs") and int(path.split("/")[-2]) in self.running_runs:
            raise GitHubError('403 {"message":"This workflow is already running"}', 403)
        if "/compare/" in path:
            return self.compare
        if path == "/user":
            return {"login": VIEWER}
        if "status=action_required" in path:
            return {"workflow_runs": self.awaiting_runs}
        return self.pr_files if path.split("?")[0].endswith("/files") else {}

    def job_log_tail(self, repo, job_id, lines=150):
        return "Error: connect ETIMEDOUT registry.npmjs.org"


class FakeAgent:
    key = "fake"
    process_name = "fake"
    can_fork = True

    def __init__(self, checkout):
        self.checkout = checkout
        self.runs = []
        self.live = False
        self.answers = {}
        self.discarded = []
        self.before_answer = None

    def available(self):
        return True

    def version(self):
        return "1.0.0 (Fake)"

    def find_pr_session(self, path, branch, url, latest=True):
        return {"id": "s-open", "how": "pr-url"}

    def list_sessions(self, path):
        return [{"id": "s-open", "updated": 1}, {"id": "s-other", "updated": 0}]

    def session_file(self, path, sid):
        return None

    def session_files(self, path):
        return []

    def user_messages(self, text):
        return []

    def is_live(self, path, sid, cwds=None):
        return self.live

    def discard(self, path, sid):
        self.discarded.append(sid)
        return True

    def run(self, cwd, prompt, schema, mode="fresh", session_id=None, new_session_id=None, untrusted=False,
            name=None, model=None):
        self.runs.append({"cwd": cwd, "prompt": prompt, "mode": mode, "session": session_id,
                          "untrusted": untrusted, "name": name, "model": model})
        if self.before_answer:
            self.before_answer()
        produced = new_session_id or {"fork": "fork-1", "fresh": "fresh-1"}.get(mode, session_id)
        answer = next((a for marker, a in self.answers.items() if marker in prompt),
                      {"summary": "ok", "proposals": []})
        return {"session_id": produced, "answer": answer}


class OrchestratorCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.checkout = str(base / "checkout")
        Path(self.checkout).mkdir()
        self.config_path = base / "shipyard.config.json"
        self.gh = FakeGitHub()
        self.agent = FakeAgent(self.checkout)
        patches = [
            mock.patch("shipyard.orchestrator.adapter_for", return_value=self.agent),
            mock.patch("shipyard.orchestrator.worktrees.discover", return_value=[
                {"repo": "o/r", "branch": "feature", "path": self.checkout, "main": False}]),
            mock.patch("shipyard.orchestrator.worktrees.review_worktree",
                       return_value={"ok": True, "path": self.checkout}),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.raw = {}
        self.db_path = base / "shipyard.db"
        self.comp = Orchestrator(validate_config({}), [str(base)], self.db_path, github=self.gh,
                              config_path=self.config_path)
        self.addCleanup(self.comp.db.close)
        self.addCleanup(self.comp.stop)

    def trust(self, flag, value=True):
        self.raw.setdefault("auto", {})[flag] = value
        self.comp.config = validate_config(self.raw)

    def poll(self):
        self.comp.poll_once()
        self.idle()
        return self.comp.page_state()["prs"]

    def idle(self, timeout=5):
        deadline = time.time() + timeout
        while time.time() < deadline:
            busy = [p for s in self.comp.db.prs() for p in self.comp.db.passes(s["key"])
                    if p["status"] in ("queued", "running")]
            if not busy and not self.comp.running:
                return
            time.sleep(0.02)
        self.fail("passes did not finish")


class Restart(OrchestratorCase):
    def test_restores_the_last_poll_and_skips_unchanged_prs(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.comp.db.close()
        again = Orchestrator(validate_config({}), [self.checkout], self.db_path, github=self.gh)
        self.addCleanup(again.db.close)
        state = again.page_state()
        self.assertEqual((state["viewer"], state["prs"]["o/r#1"]["lists"]), (VIEWER, ["mine"]))
        self.assertTrue(state["status"]["lastPoll"])
        with mock.patch.object(again.poller, "details", wraps=again.poller.details) as details:
            again.poll_once()
        self.assertEqual(details.call_args.args[0], [])


class SessionToken(OrchestratorCase):
    def test_outlives_a_restart(self):
        token = self.comp.db.session_token()
        self.comp.db.close()
        self.assertEqual(State(self.db_path).session_token(), token)


class SharedCosts(OrchestratorCase):
    def test_one_process_scan_per_state_build(self):
        with mock.patch("shipyard.orchestrator.process_cwds", return_value=set()) as scan:
            cwds = self.comp.shared_process_scan()
            cwds(), cwds()
        self.assertEqual(scan.call_count, 1)

    def test_a_missed_session_lookup_waits_for_new_transcripts(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.comp.db.set_pin("o/r#1", None, None, None)
        snap = self.comp.db.pr("o/r#1")
        files = []
        with mock.patch.object(self.agent, "find_pr_session", return_value=None) as lookup, \
                mock.patch.object(self.agent, "session_files", side_effect=lambda path: files):
            self.comp.ensure_pin(snap)
            self.comp.ensure_pin(snap)
            self.assertEqual(lookup.call_count, 1)
            transcript = Path(self.checkout) / "s.jsonl"
            transcript.write_text("{}")
            files.append(("s", transcript))
            self.comp.ensure_pin(snap)
            self.assertEqual(lookup.call_count, 2)

    def test_recent_merges_are_searched_every_so_often_or_on_refresh(self):
        with mock.patch.object(self.comp.poller, "recent_merged", return_value=[{"number": 9}]) as search:
            self.poll()
            self.poll()
            self.assertEqual((search.call_count, self.comp.merged_version), (2, 1))  # one per list, once
            self.comp.check_now(merged=True)
            self.poll()
            self.assertEqual(search.call_count, 4)

    def test_polls_often_while_the_page_shows_or_your_checks_run(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.assertEqual(self.comp.poll_delay(), 60)
        self.comp.watching()
        self.assertEqual(self.comp.poll_delay(), 15)
        self.comp.watched_at -= 60
        self.assertEqual(self.comp.poll_delay(), 60)
        self.gh.put(pr_node(head="bbb", running=2), "author:@me")
        self.poll()
        self.assertEqual(self.comp.poll_delay(), 15)
        self.gh.put(pr_node(head="ccc"), "author:@me")
        self.poll()
        self.assertEqual(self.comp.poll_delay(), 60)
        self.gh.put(pr_node(number=2, author="dev", running=1, requested=(VIEWER,)), "review-requested:@me")
        self.poll()
        self.assertEqual(self.comp.poll_delay(), 15)

    def test_a_comment_after_the_merge_brings_back_a_reply_step_without_reacting(self):
        from shipyard.poll import page_pr
        self.poll()
        node = pr_node(number=9, state="MERGED", merged_at="2026-10-20T10:00:00Z", updated="2026-10-21T10:00:00Z",
                       comments=[{"author": "rev", "at": "2026-10-21T10:00:00Z"}])
        self.gh.nodes[node["id"]] = node
        with mock.patch.object(self.comp.poller, "recent_merged", return_value=[page_pr(node)]), \
                mock.patch.object(self.comp.poller, "recent_closed", return_value=[]):
            self.comp.check_now(merged=True)
            prs = self.poll()
        self.assertEqual([s["label"] for s in prs["o/r#9"]["steps"]], ["Reply to comments after merge from rev"])
        self.assertEqual(self.comp.db.cards("o/r#9"), [])
        self.assertEqual(self.agent.runs, [])

    def test_a_views_older_merges_are_reused_by_other_tabs(self):
        page = {"prs": [], "after": None}
        with mock.patch.object(self.comp.poller, "merged", return_value=page) as search:
            self.comp.merged_history("o/r", "mine")
            self.comp.merged_history("o/r ", "mine")
            self.assertEqual(search.call_count, 1)
            self.comp.merged_history("o/r", "mine", text="login")
            self.assertEqual(search.call_count, 2)

    def test_insights_search_recent_merges_once_per_view(self):
        node = pr_node(state="MERGED", merged_at="2026-10-20T00:00:00Z")
        node["reviews"] = {"nodes": [{"state": "APPROVED", "submittedAt": "2026-10-19T00:00:00Z", "author": {"login": "rev"}},
                                     {"state": "PENDING", "submittedAt": None, "author": {"login": "me"}}]}
        self.gh.put(node, "author:@me")
        with mock.patch.object(self.gh, "graphql", wraps=self.gh.graphql) as gql:
            out = self.comp.insights("")
            searched = gql.call_count
            self.comp.insights("")
        self.assertEqual(out["merged"]["mine"][0], {"created": node["createdAt"], "merged": "2026-10-20T00:00:00Z",
                                                    "size": 12, "author": "me", "bot": False,
                                                    "reviews": [["rev", "2026-10-19T00:00:00Z"]]})
        self.assertEqual(out["merged"]["review"], [])
        self.assertEqual(out["shipyard"]["passes"], {})
        self.assertEqual(gql.call_count, searched)  # the second read is the cache
        self.assertTrue(any(f"merged:{out['since']}.." in c.args[1]["q"] for c in gql.call_args_list))

    def test_insights_keep_settled_merges_and_search_only_recent_days(self):
        day = lambda n: (datetime.now(timezone.utc) - timedelta(days=n)).strftime("%Y-%m-%dT12:00:00Z")
        self.comp.viewer = VIEWER
        self.gh.put(pr_node(1, state="MERGED", merged_at=day(30)), "author:@me")
        self.gh.put(pr_node(2, state="MERGED", merged_at=day(2)), "author:@me")
        self.comp.insights("")
        self.comp.insights_cache.clear()
        with mock.patch.object(self.gh, "graphql", wraps=self.gh.graphql) as gql:
            out = self.comp.insights("")
        self.assertEqual(sorted(r["merged"] for r in out["merged"]["mine"]), [day(30), day(2)])
        self.assertTrue(gql.call_args_list)
        self.assertTrue(all(f"merged:{day(13)[:10]}.." in c.args[1]["q"] for c in gql.call_args_list))


class Settings(OrchestratorCase):
    def test_views_save_to_the_config_file_and_keep_the_rest(self):
        self.config_path.write_text(json.dumps({"roots": ["~/dev"]}))
        self.comp.save_setting(["views"], ["o/r ,acme", "o/r, acme", "me"], expect=[])
        self.assertEqual(self.config_path.read_text(), '{\n  "roots": ["~/dev"],\n  "views": ["o/r, acme", "me"]\n}\n')
        self.assertEqual(self.comp.set_current_view("gone")["current"], "")  # everything
        self.assertEqual(self.comp.set_current_view("me")["current"], "me")
        for path, value, expect in ((["views"], ["acme is:open"], MISSING), (["auto", "post_reply"], True, MISSING),
                                    (["views"], ["x"], ["stale"])):
            with self.assertRaises(ValueError):
                self.comp.save_setting(path, value, expect=expect)

    @mock.patch.dict("shipyard.config.AUTO_DEFAULTS", rerun_checks=True)
    def test_a_setting_saves_in_the_files_own_form_and_resets_away(self):
        self.config_path.write_text("{}")
        out = self.comp.save_setting(["auto", "rerun_checks", "when"], "medium", expect="high")
        self.assertEqual(json.loads(self.config_path.read_text()), {"auto": {"rerun_checks": {"when": "confidence >= medium"}}})
        self.assertEqual(read_config(self.config_path)["auto"]["rerun_checks"]["min_confidence"], "medium")
        field = next(f for f in out["fields"] if f["path"] == ["auto", "rerun_checks", "when"])
        self.assertEqual((field["value"], field["default"], field["set"]), ("medium", "high", True))
        self.comp.save_setting(["auto", "rerun_checks", "when"], reset=True)
        self.assertEqual(json.loads(self.config_path.read_text()), {})

    def test_the_agents_model_saves_under_agent_and_resets_away(self):
        self.config_path.write_text("{}")
        out = self.comp.save_setting(["agent", "model"], " opus ", expect="")
        self.assertEqual(json.loads(self.config_path.read_text()), {"agent": {"model": "opus"}})
        field = next(f for f in out["fields"] if f["path"] == ["agent", "model"])
        self.assertEqual((field["value"], field["default"], field["set"]), ("opus", "", True))
        self.comp.save_setting(["agent", "model"], reset=True)
        self.assertEqual(json.loads(self.config_path.read_text()), {})

    def test_switching_the_app_drops_the_old_apps_pinned_defaults(self):
        self.config_path.write_text(json.dumps({"launcher": {"name": "VS Code", "mode": "command", "url": "vscode://file/{path}"},
                                                "agent": {"name": "Claude Code", "url": "my://{session}"}}))
        self.comp.save_setting(["launcher", "app"], "cursor", expect="vscode")
        self.comp.save_setting(["agent", "sessions"], "codex", expect="claude-code")
        self.assertEqual(json.loads(self.config_path.read_text()),
                         {"launcher": {"mode": "command", "app": "cursor"}, "agent": {"url": "my://{session}", "sessions": "codex"}})
        self.assertEqual((self.comp.config["launcher"]["url"], self.comp.config["agent"]["name"]), ("cursor://file/{path}", "Codex"))

    def test_folders_from_settings_apply_without_a_restart(self):
        self.config_path.write_text("{}")
        comp = Orchestrator(validate_config({}), [], self.db_path, github=self.gh, config_path=self.config_path)
        self.assertEqual(comp.page_state()["roots"], [])
        with mock.patch("shipyard.orchestrator.worktrees.discover", return_value=[]) as scan:
            comp.save_setting(["roots"], self.checkout)
        self.assertEqual(comp.roots, [os.path.realpath(self.checkout)])
        scan.assert_called_once_with(comp.roots)

    def test_views_saved_in_the_database_move_to_the_config_file(self):
        self.comp.db.set_current_view("")
        self.comp.db._exec("INSERT INTO meta (key, value) VALUES ('views', ?)",
                           (json.dumps({"views": ["acme"], "current": "acme"}),))
        self.comp.move_old_views()
        self.assertEqual(json.loads(self.config_path.read_text())["views"], ["acme"])
        self.assertEqual(self.comp.views(), {"views": ["acme"], "current": "acme"})


class PageState(OrchestratorCase):
    def test_says_it_is_polling_only_while_it_is(self):
        during = []
        poll = self.comp.poller.poll
        self.comp.poller.poll = lambda *a: during.append(self.comp.page_state()["status"].get("polling")) or poll(*a)
        self.poll()
        self.assertEqual((during, "polling" in self.comp.page_state()["status"]), ([True], False))

    def test_carries_pr_state_and_open_thread_count_for_the_page(self):
        self.gh.put(pr_node(threads=[{"body": "a"}, {"body": "b", "resolved": True}]), "author:@me")
        pr = self.poll()["o/r#1"]
        self.assertEqual((pr["state"], pr["dropped"], pr["openThreads"]), ("OPEN", False, 1))
        self.assertEqual((pr["pr"]["number"], pr["pr"]["headRefName"]), (1, "feature"))
        self.assertEqual(pr["lists"], ["mine"])
        self.assertEqual([w["branch"] for w in self.comp.page_state()["worktrees"]], ["feature"])

    def test_a_pr_search_briefly_misses_keeps_its_cards(self):
        node = pr_node(author="alice", requested=["me"])
        self.gh.put(node, "review-requested:@me")
        self.poll()
        card = self.comp.db.add_card("o/r#1", {"kind": "pass", "pass": "pre_review", "head": node["headRefOid"]})
        self.gh.lists["review-requested:@me"] = []
        pr = self.poll()["o/r#1"]
        self.assertFalse(pr["dropped"])
        self.assertEqual(self.comp.db.card(card)["status"], "open")
        node["reviewRequests"] = {"nodes": []}
        self.assertTrue(self.poll()["o/r#1"]["dropped"])

    def test_a_deleted_pr_goes_with_its_cards(self):
        node = pr_node(draft=True)
        self.gh.put(node, "author:@me")
        self.poll()
        self.comp.db.add_card("o/r#1", {"kind": "pass", "pass": "pre_review", "head": node["headRefOid"]})
        self.gh.lists["author:@me"] = []
        del self.gh.nodes[node["id"]]
        self.assertNotIn("o/r#1", self.poll())
        self.assertEqual((self.comp.db.pr("o/r#1"), self.comp.db.cards("o/r#1")), (None, []))

    def test_a_review_you_just_submitted_stays_listed_until_search_catches_up(self):
        node = pr_node(author="alice", requested=["me"])
        self.gh.put(node, "review-requested:@me")
        self.poll()
        node["reviewRequests"] = {"nodes": []}
        node["viewerLatestReview"] = {"databaseId": 9, "state": "APPROVED", "submittedAt": "2026-10-19T00:00:00Z",
                                      "commit": {"oid": node["headRefOid"]}}
        self.gh.lists["review-requested:@me"] = []
        self.assertEqual(self.poll()["o/r#1"]["lists"], ["reviewed"])

    def test_carries_when_your_review_was_requested(self):
        self.gh.put(pr_node(author="alice", requested=["me"], requested_at={"me": "2026-10-22T08:00:00Z"}),
                    "review-requested:@me")
        self.assertEqual(self.poll()["o/r#1"]["waitingSince"], "2026-10-22T08:00:00Z")

    def test_keeps_when_your_review_was_asked_for(self):
        review = {"databaseId": 9, "state": "COMMENTED", "submittedAt": "2026-10-22T09:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(pr_node(author="alice", requested_at={"me": "2026-10-22T08:00:00Z"}, my_review=review),
                    "reviewed-by:@me")
        pr = self.poll()["o/r#1"]
        self.assertEqual(pr["requestedAt"], "2026-10-22T08:00:00Z")
        self.assertIsNone(pr["waitingSince"])


class AfterAction(OrchestratorCase):
    def test_rereads_the_pr_for_the_page_before_the_poll_does(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.gh.put(pr_node(state="MERGED"), "author:@me")
        self.comp.do_action("o/r#1", "merge", {})
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["pr"]["state"], "MERGED")

    def test_a_poll_that_read_before_an_approval_does_not_undo_it(self):
        node = pr_node(author="bob", requested=[VIEWER])
        self.gh.put(node, "review-requested:@me")
        self.poll()
        self.gh.put({**node, "title": "Renamed", "updatedAt": "2026-10-21T00:00:00Z"}, "review-requested:@me")
        poll = self.comp.poller.poll

        def approve_after_reading(known_open):
            read = poll(known_open)
            self.comp.do_action("o/r#1", "approve", {})
            return read

        with mock.patch.object(self.comp.poller, "poll", side_effect=approve_after_reading):
            state = self.poll()["o/r#1"]
        self.assertNotIn("review", [s["kind"] for s in state["steps"]])
        self.assertEqual(self.comp.db.pr("o/r#1")["my_review"]["state"], "APPROVED")
        approved = {"databaseId": 7, "state": "APPROVED", "submittedAt": "2026-10-20T11:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(pr_node(author="bob", title="Renamed", my_review=approved), "reviewed-by:@me")
        self.poll()
        self.assertEqual(self.comp.db.pr("o/r#1")["title"], "Renamed")

    def test_approving_with_merge_shows_the_outcome_before_the_poll(self):
        self.gh.put(pr_node(author="bob", requested=[VIEWER]), "review-requested:@me")
        self.poll()
        out = self.comp.do_action("o/r#1", "approve", {"merge": True})
        self.assertEqual(out["merged"], "auto_merge")
        self.assertTrue(self.comp.db.pr("o/r#1")["pending"]["auto_merge"])
        self.assertEqual(self.comp.db.pr("o/r#1")["my_review"]["state"], "APPROVED")

    def held_their_pr(self, **kw):
        node = pr_node(author="bot", **kw)
        node["author"]["__typename"] = "Bot"
        node["viewerCanEnableAutoMerge"] = False
        return node

    def test_merge_once_green_holds_the_merge_until_the_checks_pass(self):
        self.gh.put(self.held_their_pr(ci="FAILURE", contexts=[check_run("test", "FAILURE")], requested=[VIEWER]),
                    "review-requested:@me")
        self.poll()
        out = self.comp.do_action("o/r#1", "approve", {"merge": True})
        self.assertTrue(out["held"])
        self.assertNotIn("warning", out)
        state = self.poll()["o/r#1"]
        self.assertEqual([s["kind"] for s in state["steps"]], ["merge_held"])
        self.assertFalse(any(c[0] == "graphql" for c in self.gh.calls))
        # a bot's rebase moves the head; the hold follows it and merges once it is green
        approved = {"databaseId": 7, "state": "APPROVED", "submittedAt": "2026-10-20T11:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(self.held_their_pr(head="bbb", my_review=approved), "reviewed-by:@me")
        self.poll()
        self.assertFalse(any(c[0] == "graphql" for c in self.gh.calls))  # green has to last a second poll
        self.poll()
        self.assertEqual(self.gh.calls[-1][2]["head"], "bbb")
        self.assertEqual(self.comp.db.activity("o/r#1")[-1]["text"], "merged (squash)")

    def test_merge_once_green_on_a_fork_approves_its_waiting_workflows_and_holds(self):
        node = pr_node(author="fay", head="f1", ci=None, requested=[VIEWER])
        node["isCrossRepository"] = True
        self.gh.put(node, "review-requested:@me")
        self.gh.awaiting_runs = [{"id": 77, "name": "CI", "event": "pull_request"}]
        self.poll()
        out = self.comp.do_action("o/r#1", "submit_draft_review", {"review_id": "R1", "event": "APPROVE", "merge": True})
        self.assertTrue(out["held"])
        self.assertIn(("POST", "/repos/o/r/actions/runs/77/approve", None), self.gh.calls)
        self.assertFalse(any("AutoMerge" in str(c) or "mergePullRequest" in str(c) for c in self.gh.calls))
        self.gh.awaiting_runs = []
        self.assertEqual([s["kind"] for s in self.poll()["o/r#1"]["steps"]], ["merge_held"])

    def test_a_held_merge_stops_when_the_pr_changes(self):
        self.gh.put(self.held_their_pr(ci="FAILURE", contexts=[check_run("test", "FAILURE")], requested=[VIEWER]),
                    "review-requested:@me")
        self.poll()
        self.comp.do_action("o/r#1", "approve", {"merge": True})
        approved = {"databaseId": 7, "state": "APPROVED", "submittedAt": "2026-10-20T11:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(self.held_their_pr(head="bbb", my_review=approved, title="Bump x to 3"), "reviewed-by:@me")
        self.poll()
        self.assertFalse(any(c[0] == "graphql" for c in self.gh.calls))
        why = "stopped holding the merge: the PR changed after you approved it"
        self.assertEqual(self.comp.db.activity("o/r#1")[-1]["text"], why)
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["notice"]["text"], why)
        self.comp.do_action("o/r#1", "approve", {})
        self.assertIsNone(self.comp.page_state()["prs"]["o/r#1"]["notice"])

    def test_a_failed_held_merge_says_why_until_a_new_commit(self):
        red = {"ci": "FAILURE", "contexts": [check_run("test", "FAILURE")]}
        self.gh.put(self.held_their_pr(requested=[VIEWER], **red), "review-requested:@me")
        self.poll()
        self.comp.do_action("o/r#1", "approve", {"merge": True})
        approved = {"databaseId": 7, "state": "APPROVED", "submittedAt": "2026-10-20T11:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(self.held_their_pr(my_review=approved), "reviewed-by:@me")
        self.poll()
        with mock.patch.object(actions, "run", side_effect=actions.ActionError("Merge conflict")):
            self.assertEqual(self.poll()["o/r#1"]["notice"]["text"], "the held merge failed: Merge conflict")
        self.gh.put(self.held_their_pr(head="bbb", my_review=approved), "reviewed-by:@me")
        self.assertIsNone(self.poll()["o/r#1"]["notice"])

    def test_turns_auto_merge_off_for_the_page(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.comp.do_action("o/r#1", "disable_auto_merge", {})
        self.assertEqual(self.gh.calls[-1][2], {"id": "PR_o/r_1"})
        self.assertFalse(self.comp.db.pr("o/r#1")["pending"]["auto_merge"])


class BaseFailures(OrchestratorCase):
    def test_a_check_that_also_fails_on_the_base_is_marked(self):
        self.gh.put(pr_node(ci="FAILURE", contexts=[check_run("test", "FAILURE"), check_run("lint", "FAILURE", job=12)]),
                    "author:@me")
        self.gh.base_contexts = [check_run("test", "FAILURE", job=90), check_run("lint", "SUCCESS", job=91)]
        state = self.poll()["o/r#1"]
        self.assertEqual(state["failingOnBase"], ["test"])
        self.assertEqual(next(s for s in state["steps"] if s["kind"] == "fix_ci")["title"],
                         "test (also failing on main), lint")
        self.gh.base_contexts = []
        self.comp.base_checks = {}
        self.assertEqual(self.poll()["o/r#1"]["failingOnBase"], [])


class Stacks(OrchestratorCase):
    def test_a_branch_behind_the_pr_it_is_stacked_on_gets_an_update_step(self):
        self.gh.put(pr_node(1, head="p1", branch="parent"), "author:@me")
        self.gh.put(pr_node(2, head="c1", branch="child", base="parent"), "author:@me")
        self.gh.compare = {"ahead_by": 2}
        steps = self.poll()["o/r#2"]["steps"]
        self.assertEqual([s["label"] for s in steps], ["Update from #1"])
        self.assertIn(("GET", "/repos/o/r/compare/c1...p1", None), self.gh.calls)
        self.gh.calls.clear()
        self.poll()
        self.assertFalse([c for c in self.gh.calls if "/compare/" in c[1]], "an unchanged pair isn't compared again")
        self.comp.do_action("o/r#2", "update_branch", {"method": "rebase"})
        self.assertEqual(self.gh.calls[-1][2]["m"], "REBASE")
        self.assertEqual(self.comp.page_state()["prs"]["o/r#2"]["steps"], [])

    def test_a_fork_pr_whose_workflows_wait_for_approval_leads_with_approving_them(self):
        node = pr_node(3, author="alice", head="f1", ci=None, requested=["me"])
        node["isCrossRepository"] = True
        self.gh.put(node, "review-requested:@me")
        self.gh.awaiting_runs = [{"id": 77, "name": "CI", "event": "pull_request"}]
        steps = self.poll()["o/r#3"]["steps"]
        self.assertEqual([s["label"] for s in steps], ["Approve workflows · 1", "Review"])
        self.comp.do_action("o/r#3", "approve_workflows", {"runs": [77]})
        self.assertEqual(self.gh.calls[-1][:2], ("POST", "/repos/o/r/actions/runs/77/approve"))
        self.assertEqual([s["kind"] for s in self.comp.page_state()["prs"]["o/r#3"]["steps"]], ["review"])

    def test_a_pr_from_the_same_repo_never_asks_about_workflow_approvals(self):
        self.gh.put(pr_node(4, author="alice", ci=None, requested=["me"]), "review-requested:@me")
        self.poll()
        self.assertFalse([c for c in self.gh.calls if "/actions/runs?" in c[1]])


class ChangesRequested(OrchestratorCase):
    def setUp(self):
        super().setUp()
        self.raw = {"rules": {"passes": {"feedback": "auto"}}}
        self.comp.config = validate_config(self.raw)

    def test_pass_resumes_pinned_session_and_card_posts_the_edited_reply(self):
        self.comp.config = validate_config({**self.raw, "agent": {"model": "opus"}})
        self.agent.answers["reviewer requested changes"] = {
            "summary": "Rev wants a guard and asks why.",
            "proposals": [{"action": "continue", "confidence": "high", "reason": "needs code"},
                          {"action": "post_reply", "confidence": "high", "reason": "a reply answers it",
                           "payload": {"comment_id": 500, "body": "Because the cache is per-process."}},
                          {"action": "delete_repo", "confidence": "high", "reason": "nope"}]}
        self.gh.put(pr_node(decision="CHANGES_REQUESTED",
                            reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"}],
                            threads=[{"body": "why per-process?", "path": "cache.py", "line": 7,
                                      "hunk": "@@ -1,9 +1,9 @@\n" + "\n".join(f" line {n}" for n in range(1, 9))}]),
                    "author:@me")
        prs = self.poll()
        pr = prs["o/r#1"]
        self.assertEqual(pr["cards"][0]["proposals"][1]["context"],
                         {"path": "cache.py", "line": 7, "outdated": False,
                          "hunk": "\n".join(f" line {n}" for n in range(3, 9))})  # the last 6 lines
        self.assertEqual(self.agent.runs[0]["mode"], "resume")
        self.assertEqual(self.agent.runs[0]["session"], "s-open")
        self.assertEqual(self.agent.runs[0]["model"], "opus")
        self.assertIn("comment_id=500", self.agent.runs[0]["prompt"])
        self.assertTrue(pr["planReady"])
        card = pr["cards"][0]
        self.assertEqual(card["kind"], "pass")
        self.assertEqual([p["action"] for p in card["proposals"]], ["continue", "post_reply"])
        self.assertIn("asked for a plan in the pinned session", [a["text"] for a in pr["activity"]])

        # the same state polled again runs nothing new
        self.poll()
        self.assertEqual(len(self.agent.runs), 1)

        self.comp.card_action(card["id"], 1, {"body": "Edited reply."})
        self.assertIn(("POST", "/repos/o/r/pulls/1/comments/500/replies", {"body": "Edited reply."}),
                      self.gh.calls)
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["cards"], [])
        # replied last on every open thread, before the poll sees the reply
        self.assertEqual([s["kind"] for s in self.comp.page_state()["prs"]["o/r#1"]["steps"]], ["rerequest_review"])

    def test_live_session_gets_a_kept_fork_instead_of_a_turn(self):
        self.agent.live = True
        self.gh.put(pr_node(decision="CHANGES_REQUESTED",
                            reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"}]), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(self.agent.runs[0]["mode"], "fork")
        self.assertEqual(self.agent.discarded, [])
        self.assertEqual(card["kind"], "pass")
        self.assertEqual(card["kept"], {"path": self.checkout, "session": "fork-1", "fork": True})

    def test_live_session_without_fork_gets_a_kept_fresh_session(self):
        self.agent.live, self.agent.can_fork = True, False
        self.gh.put(pr_node(decision="CHANGES_REQUESTED",
                            reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"}]), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(self.agent.runs[0]["mode"], "fresh")
        self.assertEqual(self.agent.discarded, [])
        self.assertEqual(card["kept"]["fork"], False)

    def test_card_goes_away_once_feedback_is_addressed(self):
        node = pr_node(decision="CHANGES_REQUESTED", reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"}])
        self.gh.put(node, "author:@me")
        self.assertEqual(len(self.poll()["o/r#1"]["cards"]), 1)
        node["reviewDecision"] = "APPROVED"
        node["updatedAt"] = "2026-10-21T00:00:00Z"
        self.assertEqual(self.poll()["o/r#1"]["cards"], [])

    def test_approval_comments_outlast_an_auto_merge_until_answered(self):
        node = pr_node(requested=["rev"])
        self.gh.put(node, "author:@me")
        self.poll()
        node.update(state="MERGED", reviewDecision="APPROVED", updatedAt="2026-10-21T00:00:00Z",
                    mergedAt=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    latestReviews={"nodes": [{"databaseId": 7, "state": "APPROVED", "body": "I'd prefer a Map here",
                                              "submittedAt": "2026-10-21T00:00:00Z", "author": {"login": "rev"},
                                              "commit": {"oid": "aaa"}}]})
        self.gh.put(node)
        self.assertEqual([c["pass"] for c in self.poll()["o/r#1"]["cards"]], ["feedback"])
        node["comments"] = {"nodes": [{"createdAt": "2026-10-21T01:00:00Z", "author": {"login": "me"}}]}
        self.assertEqual(self.poll()["o/r#1"]["cards"], [])

    def test_a_dismissed_reply_to_approval_stays_away_until_the_approver_says_more(self):
        self.gh.put(pr_node(decision="APPROVED", reviews=[{"state": "APPROVED", "author": "rev", "body": "LGTM, thanks!"}]),
                    "author:@me")
        steps = lambda: [s["kind"] for s in self.comp.page_state()["prs"]["o/r#1"]["steps"]]
        self.poll()
        self.assertIn("address_feedback", steps())
        self.comp.dismiss_approval("o/r#1")
        self.assertNotIn("address_feedback", steps())
        self.gh.put(pr_node(decision="APPROVED", reviews=[{"state": "APPROVED", "author": "rev", "body": "LGTM, thanks!"}],
                            comments=[{"author": "rev", "at": "2099-01-01T00:00:00Z"}], updated="2099-01-01T00:00:00Z"),
                    "author:@me")
        self.poll()
        self.assertIn("address_feedback", steps())


class CiFailed(OrchestratorCase):
    def setUp(self):
        super().setUp()
        self.agent.answers["CI failure"] = {
            "summary": "npm registry timed out; unrelated to the diff.",
            "proposals": [{"action": "rerun_checks", "confidence": "high", "reason": "looked flaky"}]}

    def red(self, head="aaa"):
        return pr_node(head=head, ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22)])

    def test_fork_and_log_tail_in_prompt(self):
        self.trust("rerun_checks", False)
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(self.agent.runs[0]["mode"], "fork")
        self.assertIn("ETIMEDOUT", self.agent.runs[0]["prompt"])
        self.assertEqual(self.agent.discarded, ["fork-1"])  # the fork's transcript is not kept
        self.assertEqual(card["proposals"][0]["action"], "rerun_checks")
        self.assertFalse(any(c[0] == "POST" for c in self.gh.calls))  # manual until trusted

    def test_rerun_from_the_card_closes_it(self):
        self.trust("rerun_checks", False)
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.comp.do_action("o/r#1", "rerun_checks", {}, card["id"])
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["cards"], [])
        self.assertEqual(self.gh.calls[-1][1], "/repos/o/r/actions/runs/22/rerun-failed-jobs")

    def test_rerun_while_the_run_is_going_waits_for_it(self):
        self.trust("rerun_checks", False)
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22)], running=2)
        self.gh.put(node, "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.gh.running_runs.add(22)
        self.assertTrue(self.comp.do_action("o/r#1", "rerun_checks", {}, card["id"])["queued"])
        self.assertTrue(self.comp.page_state()["prs"]["o/r#1"]["cards"][0]["auto_wait"]["manual"])
        self.assertEqual([s["kind"] for s in self.comp.page_state()["prs"]["o/r#1"]["steps"]], ["rerun_queued"])
        self.gh.running_runs.clear()
        node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["checkRunCountsByState"] = []
        self.poll()
        reruns = [c for c in self.gh.calls if c[1] == "/repos/o/r/actions/runs/22/rerun-failed-jobs"]
        self.assertEqual(len(reruns), 2)
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["cards"], [])

    def test_a_failed_queued_rerun_says_why_on_the_pr(self):
        self.trust("rerun_checks", False)
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22)], running=2)
        self.gh.put(node, "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.gh.running_runs.add(22)
        self.comp.do_action("o/r#1", "rerun_checks", {}, card["id"])
        node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["checkRunCountsByState"] = []
        with mock.patch.object(actions, "run", side_effect=actions.ActionError("No permission")):
            self.assertEqual(self.poll()["o/r#1"]["notice"]["text"], "the queued re-run failed: No permission")

    def test_a_failed_automatic_rerun_says_why_on_the_pr(self):
        self.trust("rerun_checks")
        self.gh.put(self.red(), "author:@me")
        with mock.patch.object(actions, "run", side_effect=actions.ActionError("No permission")):
            self.assertEqual(self.poll()["o/r#1"]["notice"]["text"],
                             "couldn't rerun checks automatically: No permission")

    def test_rerun_while_the_run_is_going_says_so_with_queueing_off(self):
        self.trust("rerun_checks", False)
        self.comp.config["rules"]["queue_rerun"] = False
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.gh.running_runs.add(22)
        with self.assertRaisesRegex(RuntimeError, "still going"):
            self.comp.do_action("o/r#1", "rerun_checks", {}, card["id"])

    def test_trusted_rerun_fires_itself_and_lands_in_handled(self):
        self.trust("rerun_checks")
        self.gh.put(self.red(), "author:@me")
        pr = self.poll()["o/r#1"]
        self.assertIn(("POST", "/repos/o/r/actions/runs/22/rerun-failed-jobs", None), self.gh.calls)
        self.assertEqual(pr["cards"], [])
        self.assertEqual(pr["handled"][0]["handled"]["reason"], "looked flaky")
        self.assertFalse(pr["handled"][0]["handled"]["undoable"])

    def test_no_auto_action_when_the_card_closed_while_the_pass_ran(self):
        self.trust("rerun_checks")
        node = self.red()
        self.gh.put(node, "author:@me")

        def ci_recovers():  # CI goes green and the card closes before the agent answers
            for card in self.comp.db.cards("o/r#1", ("open",)):
                self.comp.db.update_card(card["id"], status="done")
        self.agent.before_answer = ci_recovers
        self.poll()
        self.assertFalse(any("rerun" in c[1] for c in self.gh.calls if c[0] == "POST"))
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["handled"], [])

    def test_no_auto_action_when_the_head_moved(self):
        self.trust("rerun_checks")
        self.gh.put(self.red(), "author:@me")

        def pushed():
            snap = self.comp.db.pr("o/r#1")
            self.comp.db.save_pr({**snap, "head": "newer"})
        self.agent.before_answer = pushed
        self.poll()
        self.assertFalse(any("rerun" in c[1] for c in self.gh.calls if c[0] == "POST"))

    def test_a_card_acts_once(self):
        self.trust("rerun_checks", False)
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.comp.card_action(card["id"], 0, None)
        with self.assertRaises(LookupError):
            self.comp.card_action(card["id"], 0, None)
        self.assertEqual(len([c for c in self.gh.calls if "rerun" in c[1]]), 1)

    def test_max_per_pr_caps_automatic_reruns(self):
        self.trust("rerun_checks")
        for head in ("a1", "a2", "a3"):
            node = self.red(head)
            node["updatedAt"] = f"2026-10-2{head[-1]}T00:00:00Z"
            self.gh.put(node, "author:@me")
            self.poll()
        reruns = [c for c in self.gh.calls if c[0] == "POST" and "rerun" in c[1]]
        self.assertEqual(len(reruns), 2)

    def test_trusted_rerun_waits_for_running_checks(self):
        self.trust("rerun_checks")
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22)], running=2)
        self.gh.put(node, "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertFalse(any("rerun" in c[1] for c in self.gh.calls))
        self.assertEqual(card["auto_wait"]["checks"], ["rspec"])
        node["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["checkRunCountsByState"] = []
        self.poll()
        self.assertIn(("POST", "/repos/o/r/actions/runs/22/rerun-failed-jobs", None), self.gh.calls)

    def test_waiting_rerun_holds_when_more_checks_fail(self):
        self.trust("rerun_checks")
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22)], running=2)
        self.gh.put(node, "author:@me")
        self.poll()
        self.gh.put(pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=11, run=22),
                                                    check_run("lint", "FAILURE", job=12, run=22)]), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertFalse(any("rerun" in c[1] for c in self.gh.calls))
        self.assertEqual(card["auto_held"], "more checks failed while it waited")
        self.assertEqual(card["auto_action"], "rerun_checks")

    def test_fix_without_a_commit_message_gets_one_from_its_reason(self):
        self.agent.answers["CI failure"] = {"summary": "Typo.", "proposals": [
            {"action": "apply_fix", "confidence": "high", "reason": "Fixes the typo in app.py, so rspec loads.",
             "payload": {"diff": "x"}}]}
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(card["proposals"][0]["payload"]["message"], "Fixes the typo in app.py")

    def test_setup_checks_say_what_to_fix(self):
        checks = lambda: [(c["id"], c["ok"], "fix" in c) for c in self.comp.setup_checks()["checks"]]
        self.assertEqual(checks(), [("github", True, False), ("agent", True, False)])
        with mock.patch.object(self.gh, "rest", side_effect=GitHubError("no token; run `gh auth login`")), \
                mock.patch.object(self.agent, "version", side_effect=AgentError("not found")):
            self.assertEqual(checks(), [("github", False, True), ("agent", False, True)])

    def test_a_new_install_offers_passes_and_presses_nothing_until_turned_on(self):
        self.comp.db.close()
        self.db_path.unlink()
        self.comp = Orchestrator(validate_config({}), [self.checkout], self.db_path, github=self.gh,
                                 config_path=self.config_path, first_run_hold=True)
        self.addCleanup(self.comp.db.close)
        self.gh.put(self.red(), "author:@me")
        state = self.poll()
        self.assertEqual(([c["kind"] for c in state["o/r#1"]["cards"]], self.agent.runs, self.comp.page_state()["automation"]),
                         (["offer"], [], "held"))
        restarted = Orchestrator(validate_config({}), [self.checkout], self.db_path, github=self.gh,
                                 config_path=self.config_path, first_run_hold=True)
        self.addCleanup(restarted.db.close)
        self.assertEqual((restarted.held(), restarted.page_state()["welcome"]), (True, True))  # polled since, still new
        self.comp.turn_on_automation()
        self.assertEqual(self.comp.page_state()["automation"], "on")
        again = Orchestrator(validate_config({}), [self.checkout], self.db_path, github=self.gh,
                             config_path=self.config_path, first_run_hold=True)
        self.addCleanup(again.db.close)
        self.assertFalse(again.held())

    def test_an_install_that_has_polled_before_isnt_held(self):
        self.gh.put(self.red(), "author:@me")
        self.poll()
        self.comp.db._exec("DELETE FROM meta WHERE key = 'automation'")
        again = Orchestrator(validate_config({}), [self.checkout], self.db_path, github=self.gh,
                             config_path=self.config_path, first_run_hold=True)
        self.addCleanup(again.db.close)
        self.assertFalse(again.held())

    def test_applied_fix_hides_fix_ci_before_the_next_poll(self):
        self.trust("rerun_checks", False)
        self.gh.put(self.red(), "author:@me")
        self.assertIn("fix_ci", [s["kind"] for s in self.poll()["o/r#1"]["steps"]])
        with mock.patch("shipyard.orchestrator.actions.run", return_value="applied the fix and pushed"):
            self.comp.do_action("o/r#1", "apply_fix", {"diff": "x"})
        self.assertNotIn("fix_ci", [s["kind"] for s in self.comp.page_state()["prs"]["o/r#1"]["steps"]])
        self.gh.put(self.red(head="bbb"), "author:@me")  # the fix failed CI too
        self.assertIn("fix_ci", [s["kind"] for s in self.poll()["o/r#1"]["steps"]])

    def test_trusted_fix_holds_when_it_edits_files_outside_the_pr(self):
        self.trust("apply_fix")
        diff = "--- a/other.py\n+++ b/other.py\n@@ -1 +1 @@\n-x = 1\n+x = 2\n"
        self.agent.answers["CI failure"] = {"summary": "Typo.", "proposals": [
            {"action": "apply_fix", "confidence": "high", "reason": "fix typo", "payload": {"diff": diff}}]}
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(card["auto_held"], "it edits other.py, which the PR doesn't change")

    def test_ask_mode_offers_instead_of_running(self):
        self.raw = {"rules": {"passes": {"ci_failed": "ask"}}, "auto": {"rerun_checks": False}}
        self.comp.config = validate_config(self.raw)
        self.gh.put(self.red(), "author:@me")
        card = self.poll()["o/r#1"]["cards"][0]
        self.assertEqual(card["kind"], "offer")
        self.assertEqual(self.agent.runs, [])
        self.comp.run_pass_now("o/r#1", "ci_failed")
        self.idle()
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["cards"][0]["kind"], "pass")


SMALL_CHANGE = [{"filename": "a.py", "status": "modified", "additions": 1, "deletions": 1}]


def earlier_review(state="CHANGES_REQUESTED"):
    """Your review from before the author's latest push."""
    return {"databaseId": 9, "state": state, "submittedAt": "2026-10-19T00:00:00Z", "commit": {"oid": "old"}}


class Reviews(OrchestratorCase):
    def review_posted(self, number=7):
        return any(c[1] == f"/repos/o/r/pulls/{number}/reviews" for c in self.gh.calls)

    def setUp(self):
        super().setUp()
        self.raw = {"rules": {"passes": {"pre_review": "auto"}}}
        self.comp.config = validate_config(self.raw)

    def test_pre_review_runs_fresh_in_review_worktree_and_pins_it(self):
        self.comp.config = validate_config({"agent": {"model": "opus"},
                                            "rules": {**self.raw["rules"], "models": {"pre_review": "sonnet"}}})
        self.agent.answers["first-pass code review"] = {
            "summary": "Solid; one edge case.",
            "proposals": [{"action": "submit_review", "confidence": "medium", "reason": "minor",
                           "payload": {"event": "COMMENT", "body": "Looks good; one question.",
                                       "comments": [{"path": "app.py", "line": 3, "body": "None here?"}]}}]}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        pr = self.poll()["o/r#5"]
        run = self.agent.runs[0]
        self.assertEqual((run["mode"], run["cwd"]), ("fresh", self.checkout))
        self.assertTrue(run["untrusted"])  # their checkout's agent settings don't load
        self.assertEqual(run["model"], "sonnet")
        self.assertEqual(self.comp.db.pin("o/r#5")["how"], "shipyard")
        self.assertEqual(self.agent.discarded, [])  # the pinned review session stays
        method, path, body = self.gh.calls[-1]
        self.assertEqual((method, path), ("POST", "/repos/o/r/pulls/5/reviews"))
        self.assertNotIn("event", body)  # pending: only you see it until you submit on GitHub
        self.assertEqual(body["comments"][0]["side"], "RIGHT")
        self.assertEqual(pr["cards"][0]["proposals"][0]["action"], "finish_on_github")

    def test_a_pr_on_your_own_repo_waits_on_you_without_starting_a_pass(self):
        bot = pr_node(number=7, author="dependabot", repo="me/lib")
        bot["author"]["__typename"] = "Bot"
        self.gh.put(bot, "user:@me -author:@me")
        self.gh.put(pr_node(number=6, author="stranger", repo="me/lib"), "user:@me -author:@me")
        pr = self.poll()["me/lib#6"]
        self.assertEqual((pr["lists"], pr["ownerReview"]), (["owned"], True))
        self.assertEqual([s["kind"] for s in pr["steps"]], ["review"])
        self.assertEqual(self.agent.runs, [])
        self.assertTrue(self.comp.page_state()["prs"]["me/lib#7"]["ownerReview"])
        reviewed = {"databaseId": 7, "state": "COMMENTED", "submittedAt": "2026-10-21T10:00:00Z", "commit": {"oid": "aaa"}}
        self.gh.put(pr_node(number=6, author="stranger", repo="me/lib", my_review=reviewed, updated="2026-10-21T10:00:00Z"),
                    "user:@me -author:@me", "reviewed-by:@me")
        self.assertFalse(self.poll()["me/lib#6"]["ownerReview"])

    def test_a_review_on_your_own_repo_moves_before_search_catches_up(self):
        self.gh.put(pr_node(number=6, author="stranger", repo="me/lib"), "user:@me -author:@me")
        self.poll()
        self.comp.do_action("me/lib#6", "submit_review", {"event": "COMMENT", "body": "One question."})
        pr = self.comp.page_state()["prs"]["me/lib#6"]
        self.assertEqual((pr["lists"], pr["ownerReview"], pr["steps"]), (["owned", "reviewed"], False, []))

    def test_pre_review_refuses_your_own_pr(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        card = self.comp.run_pass_now("o/r#1", "pre_review")["card"]
        self.idle()
        self.assertIn("this one is yours", self.comp.db.card(card)["error"])

    def test_clean_approval_stays_a_button_at_any_confidence(self):
        self.agent.answers["first-pass code review"] = {"summary": "Fine.", "proposals": [
            {"action": "submit_review", "confidence": "medium", "reason": "tiny and tested",
             "payload": {"event": "APPROVE", "body": "LGTM"}}]}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        pr = self.poll()["o/r#5"]
        self.assertFalse(any(c[1].endswith("/reviews") for c in self.gh.calls))
        self.assertEqual(pr["cards"][0]["proposals"][0]["action"], "approve")

    def test_approving_from_a_card_records_the_review_before_the_next_poll(self):
        self.agent.answers["first-pass code review"] = {"summary": "Fine.", "proposals": [
            {"action": "submit_review", "confidence": "medium", "reason": "tiny",
             "payload": {"event": "APPROVE", "body": "LGTM"}}]}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        card = self.poll()["o/r#5"]["cards"][0]
        self.comp.card_action(card["id"], 0, None)
        pr = self.comp.page_state()["prs"]["o/r#5"]
        self.assertNotIn("review", [s["kind"] for s in pr["steps"]])
        self.assertEqual(self.comp.db.pr("o/r#5")["my_review"]["state"], "APPROVED")

    def test_re_review_without_a_review_worktree_makes_one(self):
        from shipyard.orchestrator import worktrees
        self.gh.put(pr_node(number=6, author="bob", requested=[VIEWER], my_review=earlier_review()), "review-requested:@me")
        pr = self.poll()["o/r#6"]
        worktrees.review_worktree.assert_called()
        self.assertEqual(self.agent.runs[0]["cwd"], self.checkout)
        self.assertEqual(pr["cards"][0]["kind"], "pass")

    def test_re_review_drafts_unresolved_comment_as_pending_review(self):
        self.agent.answers = {"re-review": {"summary": "one left", "proposals": [
            {"action": "comment_unresolved", "confidence": "medium", "reason": "README", "payload": {"body": "Fix README"}},
            {"action": "approve", "confidence": "low", "reason": "minor", "payload": {"body": "ok"}}]}}
        self.gh.put(pr_node(number=6, author="bob", requested=[VIEWER], my_review=earlier_review()), "review-requested:@me")
        pr = self.poll()["o/r#6"]
        method, path, body = self.gh.calls[-1]
        self.assertEqual((path, body.get("body")), ("/repos/o/r/pulls/6/reviews", "Fix README"))
        self.assertNotIn("event", body)
        self.assertEqual([p["action"] for p in pr["cards"][0]["proposals"]], ["finish_on_github"])

    def test_trusted_approve_only_from_re_review_and_without_agent_text(self):
        self.trust("approve_rereview", {"min_wait_minutes": 0})
        self.agent.answers["first-pass code review"] = {"summary": "ok", "proposals": [
            {"action": "approve", "confidence": "high", "reason": "fine", "payload": {"body": "LGTM!!"}}]}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        self.poll()
        self.assertFalse(any(c[1].endswith("/reviews") for c in self.gh.calls))  # a first review stays manual
        self.agent.answers = {"re-review": {"summary": "all addressed", "proposals": [
            {"action": "approve", "confidence": "high", "reason": "threads fixed", "payload": {"body": "agent words"}}]}}
        self.gh.put(pr_node(number=7, author="bob", requested=[VIEWER], my_review=earlier_review("APPROVED")), "review-requested:@me")
        self.poll()
        posted = [c for c in self.gh.calls if c[1] == "/repos/o/r/pulls/7/reviews"]
        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0][2]["event"], "APPROVE")
        self.assertNotIn("body", posted[0][2])
        self.assertIn("approved automatically: threads fixed",
                      [a["text"] for a in self.comp.page_state()["prs"]["o/r#7"]["activity"]])

    def rereview_approval_posted(self, files, state="APPROVED", dismissed_from=None, auto_approve=None,
                                 wait=0):
        self.trust("approve_rereview", {"min_wait_minutes": wait})
        if auto_approve is not None:
            self.comp.db.set_auto_approve("o/r#7", auto_approve, "you")
        self.gh.compare = {"files": files}
        self.agent.answers = {"re-review": {"summary": "all addressed", "proposals": [
            {"action": "approve", "confidence": "high", "reason": "threads fixed"}]}}
        review = earlier_review(state)
        node = pr_node(number=7, author="bob", requested=[VIEWER], my_review=review)
        if state == "DISMISSED":
            node["timelineItems"]["nodes"].append({"__typename": "ReviewDismissedEvent",
                                                   "previousReviewState": dismissed_from, "review": {"databaseId": 9}})
        self.gh.put(node, "review-requested:@me")
        self.poll()
        return self.review_posted()

    def test_trusted_approve_fires_on_a_small_change(self):
        self.assertTrue(self.rereview_approval_posted(
            [{"filename": "a.py", "status": "modified", "additions": 20, "deletions": 10}]))

    def test_trusted_approve_waits_a_few_minutes_after_the_push(self):
        self.assertFalse(self.rereview_approval_posted(SMALL_CHANGE, wait=3))
        card = self.comp.db.cards("o/r#7", ("open",))[-1]
        self.assertIn("until", card["auto_wait"])
        self.comp.db._exec("UPDATE events SET at = '2000-01-01T00:00:00Z' WHERE key = 'o/r#7'")
        self.comp.db.update_card(card["id"], auto_wait={**card["auto_wait"], "until": "2000-01-01T00:03:00Z"})
        self.poll()
        self.assertTrue(self.review_posted())

    def test_trusted_approve_holds_back_unless_you_approved_before(self):
        self.assertFalse(self.rereview_approval_posted(SMALL_CHANGE, state="CHANGES_REQUESTED"))

    def test_trusted_approve_fires_after_changes_requested_when_turned_on(self):
        self.assertTrue(self.rereview_approval_posted(SMALL_CHANGE, state="CHANGES_REQUESTED", auto_approve=True))

    def test_trusted_approve_holds_back_when_turned_off(self):
        self.assertFalse(self.rereview_approval_posted(SMALL_CHANGE, auto_approve=False))

    def test_your_auto_approve_choice_beats_the_pre_review(self):
        self.agent.answers["first-pass code review"] = {"summary": "Fine.", "proposals": [],
                                                        "auto_approve": {"on": True, "why": "one rename"}}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        self.poll()
        self.assertEqual(self.comp.db.auto_approve("o/r#5")["why"], "one rename")
        self.comp.set_auto_approve("o/r#5", False)
        self.comp.run_pass_now("o/r#5", "pre_review")
        self.idle()
        self.assertEqual(len(self.agent.runs), 2)
        self.assertEqual({k: v for k, v in self.comp.db.auto_approve("o/r#5").items() if k in ("on", "by")},
                         {"on": False, "by": "you"})

    def test_auto_approve_stays_hidden_until_something_decides_it(self):
        self.agent.answers["first-pass code review"] = {"summary": "Fine.", "proposals": []}
        self.gh.put(pr_node(number=5, author="alice", requested=[VIEWER]), "review-requested:@me")
        self.poll()
        self.assertIsNone(self.comp.page_state()["prs"]["o/r#5"]["autoApprove"])
        self.comp.set_auto_approve("o/r#5", True)
        self.assertEqual(self.comp.page_state()["prs"]["o/r#5"]["autoApprove"]["by"], "you")

    def test_held_auto_approval_says_why_on_the_card(self):
        self.assertFalse(self.rereview_approval_posted(
            [{"filename": "a.py", "status": "modified", "additions": 25, "deletions": 6}]))
        card = self.comp.page_state()["prs"]["o/r#7"]["cards"][0]
        self.assertEqual(card["auto_held"], "31 lines changed since your review (limit 30)")

    def test_a_rereview_that_does_not_approve_says_so_with_auto_approve_on(self):
        self.trust("approve_rereview")
        self.agent.answers = {"re-review": {"summary": "one thread left", "proposals": []}}
        review = earlier_review("APPROVED")
        self.gh.put(pr_node(number=7, author="bob", requested=[VIEWER], my_review=review), "review-requested:@me")
        self.poll()
        card = self.comp.page_state()["prs"]["o/r#7"]["cards"][0]
        self.assertEqual(card["auto_held"], "the re-review didn't recommend approving")

    def test_trusted_approve_waits_for_a_request_when_the_re_review_was_unasked(self):
        self.trust("approve_rereview", {"min_wait_minutes": 0})
        self.comp.db.set_auto_approve("o/r#7", True, "you")
        self.gh.compare = {"files": SMALL_CHANGE}
        self.agent.answers = {"re-review": {"summary": "all addressed", "proposals": [
            {"action": "approve", "confidence": "high", "reason": "threads fixed"}]}}
        review = earlier_review()
        thread = {"author": VIEWER, "body": "rename this"}
        self.gh.put(pr_node(number=7, author="bob", my_review=review, threads=[thread]), "reviewed-by:@me")
        self.poll()
        self.assertEqual(self.comp.page_state()["prs"]["o/r#7"]["cards"], [])
        self.gh.put(pr_node(number=7, author="bob", my_review=review, threads=[{**thread, "replies": ["bob"]}],
                            updated="2026-10-21T10:00:00Z"), "reviewed-by:@me")
        self.poll()
        self.assertFalse(self.review_posted())
        card = self.comp.page_state()["prs"]["o/r#7"]["cards"][0]
        self.assertEqual((card["pass"], card["auto_held"]), ("re_review", "the author hasn't asked you to look again"))
        self.comp.run_pass_now("o/r#7", "re_review")
        self.idle()
        self.assertTrue(self.review_posted())

    def test_trusted_approve_fires_after_your_approval_was_dismissed(self):
        self.assertTrue(self.rereview_approval_posted(SMALL_CHANGE, state="DISMISSED", dismissed_from="APPROVED"))

    def test_trusted_approve_holds_back_on_a_large_change(self):
        self.assertFalse(self.rereview_approval_posted(
            [{"filename": "a.py", "status": "modified", "additions": 25, "deletions": 6}]))

    def test_trusted_approve_holds_back_when_a_file_is_added(self):
        self.assertFalse(self.rereview_approval_posted(
            [{"filename": "new.py", "status": "added", "additions": 2, "deletions": 0}]))

    def test_trusted_actions_never_fire_on_someone_elses_pr(self):
        self.trust("rerun_checks")
        self.agent.answers["re-review"] = {"summary": "flaky", "proposals": [
            {"action": "rerun_checks", "confidence": "high", "reason": "flaky"}]}
        review = earlier_review("COMMENTED")
        self.gh.put(pr_node(number=8, author="bob", requested=[VIEWER], my_review=review, ci="FAILURE",
                            contexts=[check_run("rspec", "FAILURE")]), "review-requested:@me")
        self.poll()
        self.assertFalse(any("rerun" in c[1] for c in self.gh.calls))


class Proposals(OrchestratorCase):
    def test_push_after_changes_requested_proposes_re_request(self):
        node = pr_node(decision="CHANGES_REQUESTED", reviews=[{"state": "CHANGES_REQUESTED", "author": "jm"}])
        self.gh.put(node, "author:@me")
        self.poll()
        node["headRefOid"] = "bbb"
        node["commits"]["nodes"][0]["commit"]["oid"] = "bbb"
        self.gh.put(node, "author:@me")
        cards = self.poll()["o/r#1"]["cards"]
        proposal = next(c for c in cards if c["kind"] == "proposal")
        self.assertEqual(proposal["title"], "Re-request jm's review")
        self.comp.card_action(proposal["id"], 0, None)
        self.assertIn(("POST", "/repos/o/r/pulls/1/requested_reviewers",
                       {"reviewers": ["jm"], "team_reviewers": []}), self.gh.calls)
        # the step goes at once, before a poll sees the request
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["steps"], [])


class BatchApprove(OrchestratorCase):
    def their_pr(self, number, confidence="high"):
        node = pr_node(number=number, author="alice", head=f"h{number}", requested=[VIEWER])
        self.gh.put(node, "review-requested:@me")
        self.poll()
        return node, self.comp.db.add_card(f"o/r#{number}", {
            "kind": "pass", "pass": "pre_review", "head": node["headRefOid"],
            "proposals": [{"action": "approve", "confidence": confidence, "reason": "bump",
                           "payload": {"body": "Looks fine."}}]})

    def test_approves_only_clean_high_confidence_prs_with_no_text(self):
        _, sure = self.their_pr(1)
        _, unsure = self.their_pr(2, confidence="medium")
        prs = self.comp.page_state()["prs"]
        flag = lambda key, cid: next(c for c in prs[key]["cards"] if c["id"] == cid)["batch"]  # noqa: E731
        self.assertEqual((flag("o/r#1", sure), flag("o/r#2", unsure)), (True, False))
        out = self.comp.batch_approve([sure, unsure])
        self.assertEqual((out["results"][sure]["ok"], out["results"][unsure]["ok"]), (True, False))
        reviews = [c for c in self.gh.calls if c[1].endswith("/reviews")]
        self.assertEqual(reviews, [("POST", "/repos/o/r/pulls/1/reviews", {"commit_id": "h1", "event": "APPROVE"})])

    def test_refuses_a_pr_whose_head_moved_since_the_pre_review(self):
        node, card = self.their_pr(1)
        node["headRefOid"] = "h9"
        node["commits"]["nodes"][0]["commit"]["oid"] = "h9"
        self.gh.put(node, "review-requested:@me")
        self.poll()
        self.assertFalse(self.comp.batch_approve([card])["results"][card]["ok"])
        self.assertFalse([c for c in self.gh.calls if c[1].endswith("/reviews")])


class BatchMerge(OrchestratorCase):
    def approved_bot_pr(self, number, reviewed):
        approved = {"databaseId": number, "state": "APPROVED", "submittedAt": "2026-10-20T11:00:00Z",
                    "commit": {"oid": reviewed}}
        node = pr_node(number=number, author="dependabot", head=f"h{number}", decision="APPROVED", my_review=approved)
        node["author"]["__typename"] = "Bot"
        self.gh.put(node, "reviewed-by:@me")

    def test_merges_only_prs_approved_at_their_current_head(self):
        self.approved_bot_pr(1, reviewed="h1")
        self.approved_bot_pr(2, reviewed="old")  # pushed to since you approved
        self.poll()
        prs = self.comp.page_state()["prs"]
        self.assertEqual((prs["o/r#1"]["batchMerge"], prs["o/r#2"]["batchMerge"]), (True, False))
        out = self.comp.batch_merge(["o/r#1", "o/r#2"])["results"]
        self.assertEqual((out["o/r#1"]["ok"], out["o/r#2"]["ok"]), (True, False))
        merges = [c[2]["id"] for c in self.gh.calls if c[0] == "graphql" and c[1] == "mutation"]
        self.assertEqual(merges, ["PR_o/r_1"])


class Dropped(OrchestratorCase):
    def test_pr_that_leaves_every_list_is_read_once_then_left(self):
        node = pr_node(number=5, author="alice", requested=[VIEWER])
        self.gh.put(node, "review-requested:@me")
        self.assertEqual(len(self.poll()["o/r#5"]["cards"]), 1)
        node["reviewRequests"]["nodes"] = []
        self.gh.put(node)  # request withdrawn: in no list, still open
        self.assertEqual(self.poll()["o/r#5"]["cards"], [])
        self.assertNotIn(node["id"], self.comp.db.open_node_ids())


class PageRequests(OrchestratorCase):
    def test_snooze_chip_and_repin(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.comp.snooze("o/r#1", 24)
        pr = self.comp.page_state()["prs"]["o/r#1"]
        self.assertEqual(pr["chip"]["kind"], "snoozed")
        self.comp.snooze("o/r#1", None)
        self.assertIsNone(self.comp.page_state()["prs"]["o/r#1"]["chip"])
        self.comp.repin("o/r#1", "s-other")
        self.assertEqual(self.comp.db.pin("o/r#1")["session_id"], "s-other")
        self.comp.unpin("o/r#1")
        self.poll()
        self.assertIsNone(self.comp.db.pin("o/r#1")["session_id"])  # the poll doesn't pin its guess again
        with self.assertRaises(LookupError):
            self.comp.repin("o/r#1", "not-in-this-checkout")

    def test_pin_found_once_the_worktree_appears_after_the_first_poll(self):
        self.gh.put(pr_node(), "author:@me")
        with mock.patch("shipyard.orchestrator.worktrees.discover", return_value=[]):
            self.poll()
        self.assertIsNone(self.comp.db.pin("o/r#1"))
        self.poll()
        self.assertEqual(self.comp.db.pin("o/r#1")["session_id"], "s-open")

    def test_stacked_pr_off_its_branch_takes_the_stack_session_that_links_it(self):
        transcript = Path(self.checkout) / "s-open.jsonl"
        transcript.write_text("opened https://github.com/o/r/pull/1 and https://github.com/o/r/pull/2")
        self.agent.session_file = lambda path, sid: transcript if sid == "s-open" else None
        self.agent.title = lambda text: ""
        self.gh.put(pr_node(), "author:@me")
        self.gh.put(pr_node(number=2, branch="feature-2", base="feature"), "author:@me")
        self.gh.put(pr_node(number=10, branch="feature-10", base="feature-2"), "author:@me")
        self.poll()
        self.assertEqual(self.comp.db.pin("o/r#2")["session_id"], "s-open")
        self.assertIsNone(self.comp.db.pin("o/r#10"))

    def test_fix_conflicts_resolves_and_pushes_the_merge(self):
        blocks = [(0, 5, "mine\n", "base\n")]
        merge = {"ok": True, "path": self.checkout, "head": "aaa", "files": {"app.py": blocks}, "other": []}
        self.agent.answers["merging in main"] = {"summary": "Kept both.", "proposals": [
            {"action": "push_merge", "confidence": "high", "reason": "both", "payload": {"files": [
                {"path": "app.py", "resolutions": ["mine\nbase"]}]}}]}
        self.gh.put(pr_node(mergeable="CONFLICTING"), "author:@me")
        self.poll()
        self.assertEqual(self.comp.page_state()["prs"]["o/r#1"]["cards"], [])
        with mock.patch("shipyard.orchestrator.worktrees.merge_worktree", return_value=merge), \
                mock.patch("shipyard.orchestrator.worktrees.commit_merge", return_value="b" * 40) as commit, \
                mock.patch.dict("shipyard.actions.RUN", push_merge=mock.Mock(return_value="pushed it")):
            push = actions.RUN["push_merge"]
            self.comp.run_pass_now("o/r#1", "conflicts")
            self.idle()
        commit.assert_called_once_with(self.checkout, "main", "feature", {"app.py": ["mine\nbase"]})
        self.assertIn("- app.py (1 block)", self.agent.runs[-1]["prompt"])
        self.assertEqual(push.call_args[0][2], {"sha": "b" * 40})
        pr = self.comp.page_state()["prs"]["o/r#1"]
        self.assertEqual((pr["cards"], pr["handled"][0]["handled"]["result"]), ([], "pushed it"))

    def test_new_session_starts_fresh_and_replaces_the_pin(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.assertEqual(self.comp.db.pin("o/r#1")["session_id"], "s-open")
        self.comp.run_pass_now("o/r#1", "new_session")
        self.idle()
        self.assertEqual((self.agent.runs[-1]["mode"], self.agent.runs[-1]["name"]), ("fresh", "PR 1 (#1)"))
        self.assertEqual(self.comp.db.pin("o/r#1")["session_id"], "fresh-1")
        self.assertEqual(self.agent.discarded, [])
        self.assertEqual(self.comp.db.cards("o/r#1", ("open",)), [])  # no card; the pin is the result
        self.assertFalse(self.comp.page_state()["prs"]["o/r#1"]["planReady"])

    def test_new_session_reads_a_merged_pr_it_never_saw(self):
        self.gh.put(pr_node(), "author:@me")
        self.poll()
        self.gh.put(pr_node(number=9, state="MERGED"))
        self.comp.run_pass_now("o/r#9", "new_session", "PR_o/r_9")
        self.idle()
        self.assertEqual(self.comp.db.pin("o/r#9")["session_id"], "fresh-1")

    def test_agent_session_opens_a_found_session_or_starts_one(self):
        self.gh.put(pr_node(), "author:@me")
        self.gh.put(pr_node(number=2, author="alice"), "review-requested:@me")
        self.poll()
        self.comp.db.set_pin("o/r#1", "/x", None, "unpinned")
        self.assertEqual(self.comp.agent_session("o/r#1")["session"], "s-open")
        self.agent.find_pr_session = lambda *a, **kw: None
        self.assertEqual(self.comp.agent_session("o/r#2"), {"ok": True, "starting": True})
        self.assertEqual(self.comp.agent_session("o/r#2"), {"ok": True, "starting": True})
        self.idle()
        self.assertEqual(self.comp.db.pin("o/r#2")["session_id"], "fresh-1")

    def test_unknown_pr(self):
        with self.assertRaises(LookupError):
            self.comp.do_action("o/r#404", "merge", {})



class ReloadConfig(OrchestratorCase):
    def test_a_hand_edit_is_picked_up_and_a_bad_one_is_ignored(self):
        edited = validate_config({"rules": {"merge": False}})
        with mock.patch("shipyard.orchestrator.config_mtime", return_value=1.0), \
                mock.patch("shipyard.orchestrator.read_config", return_value=edited):
            self.comp.reload_config()
        self.assertFalse(self.comp.config["rules"]["merge"])
        with mock.patch("shipyard.orchestrator.config_mtime", return_value=2.0), \
                mock.patch("shipyard.orchestrator.read_config", side_effect=ValueError("bad")), \
                mock.patch("builtins.print") as warn:
            self.comp.reload_config()
        self.assertIs(self.comp.config, edited)
        warn.assert_called_once_with("Warning: kept the previous config: bad")


class Prune(OrchestratorCase):
    def test_a_forgotten_pr_takes_its_rows_with_it(self):
        db = self.comp.db
        self.gh.put(pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=1, run=2)]), "author:@me")
        self.poll()
        db.log("o/r#1", "x")
        db._exec("UPDATE prs SET seen = 0, snapshot = json_set(snapshot, '$.state', 'MERGED')")
        db.prune()
        for table in ("prs", "events", "cards", "passes", "activity"):
            self.assertEqual(db._rows(f"SELECT COUNT(*) AS n FROM {table}")[0]["n"], 0, table)


if __name__ == "__main__":
    unittest.main()
