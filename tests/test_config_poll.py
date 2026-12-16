import json
import os
import tempfile
import unittest

from pathlib import Path

from unittest import mock

from shipyard.config import find_config_path, validate_auto, validate_config, validate_rules, write_raw
from shipyard import passes, settings
from shipyard.poll import Poller, signature, snapshot

from fixtures import VIEWER, check_run, pr_node


class Config(unittest.TestCase):
    def test_defaults(self):
        cfg = validate_config({})
        self.assertEqual(cfg["rules"]["nudge"], {"after_hours": 24})
        self.assertEqual(cfg["rules"]["passes"]["ci_failed"], "auto")
        self.assertEqual({k for k, v in cfg["auto"].items() if v}, set())
        self.assertIsNotNone(validate_config({"auto": {"approve_rereview": True}})["auto"]["approve_rereview"])
        self.assertEqual(cfg["approve_replies"][:2], ["LGTM", "Looks great!"])
        with self.assertRaises(ValueError):
            validate_config({"approve_replies": ["LGTM", " "]})
        self.assertEqual((cfg["theme"], validate_config({"theme": "dark"})["theme"]), ("light", "dark"))
        with self.assertRaises(ValueError):
            validate_config({"theme": "sepia"})

    def test_rules_validation(self):
        self.assertEqual(validate_rules({"instructions": {"ci_failed": "Flaky specs live in spec/system."}})["instructions"],
                         {"ci_failed": "Flaky specs live in spec/system."})
        self.assertEqual(validate_rules({"models": {"pre_review": "sonnet"}})["models"], {"pre_review": "sonnet"})
        self.assertEqual(validate_rules({})["models"], {})
        self.assertEqual(validate_rules({"models": {"pre_review": {"small": "sonnet"}}})["models"]["pre_review"],
                         {"small": "sonnet"})
        self.assertIs(validate_rules({"nudge": False})["nudge"], False)
        self.assertEqual(validate_rules({"nudge": True})["nudge"], {"after_hours": 24})
        self.assertEqual(validate_rules({"passes": {"pre_review": "ask"}})["passes"]["pre_review"], "ask")
        self.assertIs(validate_rules({"address_feedback": {"prompt": "/respond {url}"}})["address_feedback"], True,
                      "a config from before the prompt was retired still loads")
        for bad in ({"address_feedback": {"other": 1}}, {"nudge": {"after_days": 1}}, {"nudge": {"after_hours": 0}}, {"merge": "yes"},
                    {"passes": {"pre_review": "sometimes"}}, {"passes": {"lint": "auto"}}, {"unknown": 1},
                    {"instructions": {"lint": "x"}}, {"instructions": {"ci_failed": 3}},
                    {"models": {"lint": "sonnet"}}, {"models": {"pre_review": " "}},
                    {"models": {"pre_review": {"tiny": "sonnet"}}}, {"models": {"pre_review": {"small": {"model": "x"}}}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_rules(bad)

    def test_small_and_bot_prs_take_the_small_model(self):
        setting = {"model": "opus", "small": "sonnet"}
        small = {"additions": 60, "deletions": 40, "changed_files": 5}
        self.assertEqual(passes.pass_model(setting, {}, small), "sonnet")
        self.assertEqual(passes.pass_model(setting, {}, {**small, "deletions": 41}), "opus")
        self.assertEqual(passes.pass_model(setting, {}, {"additions": 900, "changed_files": 30, "author_bot": True}), "sonnet")
        self.assertIsNone(passes.pass_model({"small": "sonnet"}, {}, {**small, "changed_files": 6}))
        self.assertEqual(passes.pass_model("sonnet", {}, {}), "sonnet")

    def test_a_pass_takes_the_agents_models_unless_it_sets_its_own(self):
        agent = {"model": "opus", "small_model": "sonnet"}
        small, big = {"additions": 10, "changed_files": 1}, {"additions": 900, "changed_files": 30}
        self.assertEqual((passes.pass_model(None, agent, small), passes.pass_model(None, agent, big)), ("sonnet", "opus"))
        self.assertEqual((passes.pass_model({"small": "haiku"}, agent, small), passes.pass_model({"small": "haiku"}, agent, big)),
                         ("haiku", "opus"))
        self.assertEqual(passes.pass_model("haiku", agent, small), "haiku")
        with self.assertRaises(ValueError):
            validate_config({"agent": {"model": " "}})

    def test_pass_instructions_go_before_the_answer_format(self):
        prompt = passes.render("ci_failed", {}, "Flaky specs live in spec/system.")
        self.assertLess(prompt.index("Flaky specs live in spec/system."), prompt.index("Answer with one JSON object"))
        self.assertNotIn("instructions from the user", passes.render("ci_failed", {}, "  "))

    def test_auto_validation(self):
        auto = validate_auto({"rerun_checks": {"when": "confidence >= medium", "max_per_pr": 3},
                              "enable_auto_merge": True})
        self.assertEqual(auto["rerun_checks"], {"min_confidence": "medium", "max_per_pr": 3})
        self.assertNotIn("enable_auto_merge", auto)
        self.assertEqual(validate_auto({"approve_rereview": {"max_lines": 10}})["approve_rereview"]["max_lines"], 10)
        self.assertEqual(validate_auto({"approve_rereview": True})["approve_rereview"]["max_lines"], 30)
        self.assertEqual(validate_auto({"approve_rereview": True})["approve_rereview"]["min_wait_minutes"], 3)
        self.assertEqual(validate_auto({"approve_rereview": {"min_wait_minutes": 0}})["approve_rereview"]["min_wait_minutes"], 0)
        self.assertEqual(validate_auto({"apply_fix": True})["apply_fix"]["max_lines"], 20)
        for bad in ({"post_reply": True}, {"rerequest_review": True}, {"rerun_checks": {"when": "sometimes"}},
                    {"rerun_checks": {"max_per_pr": 0}}, {"merge_everything": True},
                    {"approve_rereview": {"max_lines": -1}}, {"approve_rereview": {"min_wait_minutes": -1}}, {"rerun_checks": {"max_lines": 5}}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_auto(bad)

    def test_existing_settings_still_validate(self):
        with self.assertRaises(ValueError):
            validate_config({"agent": {"sessions": "copilot"}})
        self.assertIsNone(validate_config({"agent": None})["agent"])

    def test_each_kind_of_session_brings_its_own_defaults(self):
        codex = validate_config({"agent": {"sessions": "codex"}})["agent"]
        self.assertEqual((codex["name"], codex["mode"], codex["command"][-2:]), ("Codex", "command", ["{path}", "{session}"]))
        self.assertEqual(validate_config({"agent": {"sessions": "codex", "name": "Mine"}})["agent"]["name"], "Mine")
        cursor = validate_config({"launcher": {"app": "cursor"}})["launcher"]
        self.assertEqual((cursor["name"], cursor["url"], cursor["command"]), ("Cursor", "cursor://file/{path}", ["cursor", "{path}"]))
        self.assertEqual(validate_config({"launcher": {"mode": "command"}})["launcher"]["app"], "vscode")
        with self.assertRaises(ValueError):
            validate_config({"launcher": {"app": "notepad"}})
        fields = {tuple(f["path"]): f for f in settings.fields({"agent": {"sessions": "codex"}})}
        self.assertEqual((fields[("agent", "name")]["value"], fields[("agent", "name")]["set"]), ("Codex", False))
        self.assertNotIn("prompt_url", validate_config({"agent": {"prompt_url": "claude://code/new"}})["agent"],
                         "a config from before the setting was retired still loads")



class ConfigPath(unittest.TestCase):
    def test_home_config_wins_over_repo_fallback(self):
        with tempfile.TemporaryDirectory() as home, tempfile.TemporaryDirectory() as repo, \
                mock.patch("shipyard.config.REPO_DIR", Path(repo)):
            home_path, repo_path = Path(home) / ".shipyard.config.json", Path(repo) / "shipyard.config.json"
            self.assertEqual(find_config_path(home), home_path)
            repo_path.write_text("{}")
            self.assertEqual(find_config_path(home), repo_path)
            home_path.write_text("{}")
            self.assertEqual(find_config_path(home), home_path)

    def test_save_through_symlink_keeps_it(self):
        with tempfile.TemporaryDirectory() as tmp:
            target, link = Path(tmp) / "dotfiles.json", Path(tmp) / ".shipyard.config.json"
            target.write_text("{}")
            link.symlink_to(target)
            write_raw({"theme": "dark"}, link)
            self.assertTrue(link.is_symlink())
            self.assertEqual(json.loads(target.read_text()), {"theme": "dark"})


class Snapshot(unittest.TestCase):
    def test_flattens_what_rules_need(self):
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE", job=5, run=6),
                                               check_run("lint", "SUCCESS")],
                       requested=["jm"], requested_at={"jm": "2026-10-20T00:00:00Z"},
                       reviews=[{"state": "CHANGES_REQUESTED", "author": "rev"},
                                {"state": "COMMENTED", "author": VIEWER}],
                       threads=[{"body": "why?", "comment_id": 77}])
        s = snapshot(node, VIEWER)
        self.assertEqual(s["key"], "o/r#1")
        self.assertTrue(s["mine"])
        self.assertEqual(s["failing"], [{"name": "rspec", "url": node["commits"]["nodes"][0]["commit"][
            "statusCheckRollup"]["contexts"]["nodes"][0]["detailsUrl"], "job_id": 5, "run_id": 6, "workflow": None}])
        self.assertEqual(s["requested"], ["jm"])
        self.assertEqual(s["requested_at"], {"jm": "2026-10-20T00:00:00Z"})
        # the author's own review comments don't count as reviews of their PR
        self.assertEqual([r["author"] for r in s["reviews"]], ["rev"])
        self.assertEqual(s["threads"][0]["comments"][0]["id"], 77)

    def test_a_rerun_replaces_the_failed_run(self):
        failed, passed = check_run("labels", "FAILURE", job=5), check_run("labels", "SUCCESS", job=9)
        s = snapshot(pr_node(ci="FAILURE", contexts=[failed, passed]), VIEWER)
        self.assertEqual((s["ci"], s["failing"]), ("SUCCESS", []))
        self.assertEqual(s["page"]["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"], "SUCCESS")
        other = check_run("rspec", "FAILURE", job=3)
        self.assertEqual(snapshot(pr_node(ci="FAILURE", contexts=[failed, passed, other]), VIEWER)["ci"], "FAILURE")

    def test_a_newer_run_supersedes_the_jobs_it_cancelled(self):
        cancelled = check_run("lint", "CANCELLED", job=5, run=2)
        building = {**check_run("build", None, job=9, run=1), "status": "IN_PROGRESS"}
        s = snapshot(pr_node(ci="FAILURE", contexts=[cancelled, building]), VIEWER)
        self.assertEqual((s["ci"], s["failing"]), ("PENDING", []))
        failed = check_run("lint", "FAILURE", job=5, run=2)
        self.assertEqual(snapshot(pr_node(ci="FAILURE", contexts=[failed, building]), VIEWER)["ci"], "FAILURE")

    def test_team_requests(self):
        node = pr_node()
        node["reviewRequests"]["nodes"] = [{"requestedReviewer": {"__typename": "Team", "slug": "web"}}]
        self.assertEqual(snapshot(node, VIEWER)["requested"], ["team:web"])

    def test_skips_suites_and_checks_github_returns_as_null(self):
        node = pr_node(ci="FAILURE", contexts=[check_run("rspec", "FAILURE")],
                       queued=[("CI", 7, "2026-10-20T09:30:00Z")])
        commit = node["commits"]["nodes"][0]["commit"]
        commit["checkSuites"]["nodes"].insert(0, None)
        commit["statusCheckRollup"]["contexts"]["nodes"].insert(0, None)
        s = snapshot(node, VIEWER)
        self.assertEqual([r["run_id"] for r in s["queued_runs"]], [7])
        self.assertEqual([c["name"] for c in s["failing"]], ["rspec"])

    def test_page_shape(self):
        node = pr_node(contexts=[check_run("lint", "SUCCESS"), check_run("rspec", "FAILURE")], comments=[{"author": "rev"}],
                       reviews=[{"state": "APPROVED", "author": "rev", "body": "lgtm"}],
                       threads=[{"body": "why?", "author": VIEWER, "replies": ["you", "me2"]}])
        node["comments"]["totalCount"] = 4
        node["reviewThreads"]["nodes"][0]["latest"] = {"nodes": [{"author": {"login": "me2"}, "createdAt": "T"}]}
        page = snapshot(node, VIEWER)["page"]
        self.assertEqual(page["comments"], {"totalCount": 4})
        self.assertEqual(page["recentComments"]["nodes"][0]["author"], {"login": "rev"})
        self.assertEqual(page["latestReviews"]["nodes"], [{"state": "APPROVED", "author": {"login": "rev"},
                                                          "commit": {"oid": "aaa"},
                                                      "submittedAt": "2026-10-20T10:00:00Z", "hasBody": True}])
        self.assertEqual(page["reviewThreads"]["nodes"], [{"isResolved": False,
                                                          "opener": {"nodes": [{"author": {"login": VIEWER}}]},
                                                          "comments": {"nodes": [{"author": {"login": "me2"}, "createdAt": "T"}]}}])
        [ctx] = page["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["contexts"]["nodes"]
        self.assertEqual((ctx["name"], set(ctx)), ("rspec", {"__typename", "name", "conclusion", "detailsUrl"}))
        self.assertIsNone(snapshot(pr_node(ci=None), VIEWER)["page"]["commits"]["nodes"][0]["commit"]["statusCheckRollup"])


class FakeGitHub:
    def __init__(self, lists, details):
        self.lists = lists      # search string -> nodes
        self.details = details  # node id -> full node
        self.detail_calls = []

    def graphql(self, query, variables):
        if "search(" in query:
            nodes = next((v for k, v in self.lists.items() if k in variables["q"]), [])
            return {"viewer": {"login": VIEWER},
                    "search": {"pageInfo": {"hasNextPage": False, "endCursor": None}, "nodes": nodes}}
        self.detail_calls.append(list(variables["ids"]))
        return {"nodes": [self.details[i] for i in variables["ids"]]}


class MergedHistory(unittest.TestCase):
    def test_scopes_the_search_to_the_view_and_looks_up_owners_once(self):
        calls = []

        class GitHub:
            def graphql(self, query, variables):
                calls.append(variables)
                if "repositoryOwner" in query:
                    return {"repositoryOwner": {"__typename": "Organization" if variables["login"] == "acme" else "User"}}
                return {"search": {"pageInfo": {"hasNextPage": True, "endCursor": "c1"},
                                   "nodes": [pr_node(state="MERGED"), {}]}}

        poller = Poller(GitHub())
        out = poller.merged("acme, o/r,someone", "review")
        self.assertEqual(calls[-1]["q"], "is:pr archived:false org:acme repo:o/r user:someone "
                                         "is:merged reviewed-by:@me -author:@me sort:updated-desc")
        self.assertEqual(([p["number"] for p in out["prs"]], out["after"]), ([1], "c1"))
        poller.merged("acme", "mine", "c1")
        poller.merged("", "mine")
        self.assertEqual(calls[-1]["q"], "is:pr archived:false is:merged author:@me sort:updated-desc")
        poller.merged("", "mine", text="  login   fix ")
        self.assertEqual(calls[-1]["q"], "is:pr archived:false is:merged author:@me login fix sort:updated-desc")
        self.assertEqual(sum("login" in c for c in calls), 2)
        with self.assertRaises(ValueError):
            poller.merged("acme is:open", "mine")


class PollerTest(unittest.TestCase):
    def test_details_only_for_moved_prs_and_vanished_ones(self):
        a, b = pr_node(1), pr_node(2)
        gh = FakeGitHub({"author:@me": [a, b]}, {a["id"]: a, b["id"]: b})
        poller = Poller(gh)
        viewer, snaps, open_ids = poller.poll(set())
        self.assertEqual(viewer, VIEWER)
        self.assertEqual(sorted(s["number"] for s in snaps), [1, 2])
        # nothing moved: no detail query at all
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual(snaps, [])
        self.assertEqual(len(gh.detail_calls), 1)
        # a check result changes the signature even though updatedAt didn't move
        a["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"] = "FAILURE"
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual([s["number"] for s in snaps], [1])
        # b drops out of every list (merged): it is re-read so the merge is seen
        gh.lists["author:@me"] = [a]
        b["state"] = "MERGED"
        _, snaps, open_ids = poller.poll(open_ids)
        self.assertEqual([(s["number"], s["state"]) for s in snaps], [(2, "MERGED")])
        self.assertEqual(open_ids, {a["id"]})

    def test_approved_but_blocked_prs_are_reread_every_poll(self):
        a = pr_node(1, decision="APPROVED", merge_state="BLOCKED")
        gh = FakeGitHub({"author:@me": [a]}, {a["id"]: a})
        poller = Poller(gh)
        _, _, open_ids = poller.poll(set())
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual([s["number"] for s in snaps], [1])

    def test_a_read_that_says_blocked_is_reread_though_search_says_clear(self):
        light = pr_node(1, decision="APPROVED")
        full = pr_node(1, decision="APPROVED", merge_state="BLOCKED")
        gh = FakeGitHub({"author:@me": [light]}, {light["id"]: full})
        poller = Poller(gh)
        poller.block_grace = 0
        _, snaps, open_ids = poller.poll(set())
        self.assertEqual([s["ci"] for s in snaps], ["EXPECTED"])
        full["mergeStateStatus"] = "CLEAN"
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual([s["ci"] for s in snaps], ["SUCCESS"])
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual(snaps, [])

    def test_a_block_shows_only_once_it_holds_past_the_grace(self):
        light = pr_node(1, decision="APPROVED")
        full = pr_node(1, decision="APPROVED", merge_state="BLOCKED")
        now = [0]
        poller = Poller(FakeGitHub({"author:@me": [light]}, {light["id"]: full}), clock=lambda: now[0])
        _, snaps, open_ids = poller.poll(set())
        self.assertEqual([(s["ci"], s["merge_restricted"]) for s in snaps], [("SUCCESS", None)])
        now[0] = 200
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual([s["ci"] for s in snaps], ["EXPECTED"])

    def test_a_block_that_clears_within_the_grace_never_shows(self):
        light = pr_node(1, decision="APPROVED")
        full = pr_node(1, decision="APPROVED", merge_state="BLOCKED")
        now = [0]
        poller = Poller(FakeGitHub({"author:@me": [light]}, {light["id"]: full}), clock=lambda: now[0])
        _, snaps, open_ids = poller.poll(set())
        self.assertEqual([s["ci"] for s in snaps], ["SUCCESS"])
        full["mergeStateStatus"] = "CLEAN"
        now[0] = 60
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual([s["ci"] for s in snaps], ["SUCCESS"])
        now[0] = 200
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual(snaps, [])

    def test_a_block_search_agrees_on_isnt_reread(self):
        a = pr_node(1, merge_state="BLOCKED", base_rules=["UPDATE"])
        poller = Poller(FakeGitHub({"author:@me": [a]}, {a["id"]: a}))
        _, _, open_ids = poller.poll(set())
        _, snaps, _ = poller.poll(open_ids)
        self.assertEqual(snaps, [])

    def test_signature_includes_checks(self):
        a = pr_node()
        before = signature(a)
        a["commits"]["nodes"][0]["commit"]["statusCheckRollup"]["state"] = "PENDING"
        self.assertNotEqual(before, signature(a))


if __name__ == "__main__":
    unittest.main()
