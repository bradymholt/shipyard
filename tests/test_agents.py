import json
import os
import stat
import tempfile
import textwrap
import time
import unittest
from pathlib import Path
from unittest import mock

from shipyard.agents import AgentError, parse_json_answer
from shipyard.agents.claude_code import ClaudeCode
from shipyard.agents.codex import Codex, _meta


def write_jsonl(path, records):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r) + "\n" for r in records))


def user(text):
    return {"type": "user", "message": {"role": "user", "content": text}}


def tool_result():
    return {"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "content": "ok"}]}}


class HomeCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)
        patcher = mock.patch.object(Path, "home", return_value=self.home)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.tmp.cleanup)
        self.checkout = str(self.home / "dev" / "repo")
        os.makedirs(self.checkout)

    def fake_cli(self, name, script):
        bin_dir = self.home / "bin"
        bin_dir.mkdir(exist_ok=True)
        exe = bin_dir / name
        exe.write_text("#!/usr/bin/env python3\n" + textwrap.dedent(script))
        exe.chmod(exe.stat().st_mode | stat.S_IEXEC)
        patcher = mock.patch.dict(os.environ, {"PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"})
        patcher.start()
        self.addCleanup(patcher.stop)


class ClaudeSessions(HomeCase):
    def project(self):
        import re
        return self.home / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(self.checkout))

    def test_pin_prefers_the_session_that_ran_gh_pr_create_for_this_pr(self):
        url = "https://github.com/o/r/pull/7"
        write_jsonl(self.project() / "parent.jsonl", [user("plan the feature"), user("gh pr create for other")])
        write_jsonl(self.project() / "child.jsonl", [user("build it"), user(f"ran gh pr create → {url}")])
        write_jsonl(self.project() / "latest.jsonl", [user("unrelated, newest")])
        claude = ClaudeCode()
        self.assertEqual(claude.find_pr_session(self.checkout, "feature", url), {"id": "child", "how": "pr-url"})
        # no transcript mentions the PR: fall back to the newest session in the checkout
        os.utime(self.project() / "latest.jsonl", (time.time() + 5, time.time() + 5))
        found = claude.find_pr_session(self.checkout, "nomatch", "https://github.com/o/r/pull/99")
        self.assertEqual(found, {"id": "latest", "how": "latest"})

    def test_no_latest_fallback_when_asked(self):
        write_jsonl(self.project() / "other.jsonl", [user("about another PR")])
        found = ClaudeCode().find_pr_session(self.checkout, "feature", "https://github.com/o/r/pull/7", latest=False)
        self.assertIsNone(found)

    def test_pin_skips_sessions_a_shipyard_pass_started(self):
        url = "https://github.com/o/r/pull/7"
        write_jsonl(self.project() / "mine.jsonl", [user("build it")])
        write_jsonl(self.project() / "pass.jsonl", [user(f"Shipyard (the PR dashboard) asks: gh pr create → {url}")])
        os.utime(self.project() / "mine.jsonl", (time.time() - 5, time.time() - 5))
        self.assertEqual(ClaudeCode().find_pr_session(self.checkout, "feature", url), {"id": "mine", "how": "latest"})

    def test_discard_removes_only_that_session(self):
        write_jsonl(self.project() / "keep.jsonl", [user("mine")])
        write_jsonl(self.project() / "fork.jsonl", [user("shipyard question")])
        claude = ClaudeCode()
        self.assertTrue(claude.discard(self.checkout, "fork"))
        self.assertFalse(claude.discard(self.checkout, "missing"))
        self.assertEqual([s["id"] for s in claude.list_sessions(self.checkout)], ["keep"])

    def test_user_messages_skip_tool_results(self):
        text = "".join(json.dumps(r) + "\n" for r in [user("one"), tool_result(), user("two"),
                                                       {"type": "assistant", "message": {}}])
        self.assertEqual(ClaudeCode().user_messages(text), ["one", "two"])

    def test_title_is_the_last_custom_title(self):
        text = "".join(json.dumps(r) + "\n" for r in [
            user("first message"), {"type": "custom-title", "customTitle": "Old name"},
            {"type": "ai-title", "aiTitle": "Generated name"}, {"type": "custom-title", "customTitle": "Desktop name"}])
        self.assertEqual(ClaudeCode().title(text), "Desktop name")
        self.assertIsNone(ClaudeCode().title(json.dumps(user("no title yet"))))

    def test_user_messages_keep_text_after_a_system_reminder(self):
        record = {"type": "user", "message": {"role": "user", "content": [
            {"type": "text", "text": "<system-reminder>\nYou are in a worktree\n</system-reminder>\n\n"},
            {"type": "text", "text": "what does this table do?"}]}}
        self.assertEqual(ClaudeCode().user_messages(json.dumps(record)), ["what does this table do?"])

    def test_liveness_from_recent_writes(self):
        write_jsonl(self.project() / "s.jsonl", [user("hi")])
        claude = ClaudeCode()
        self.assertTrue(claude.is_live(self.checkout, "s"))
        old = time.time() - 3600
        os.utime(self.project() / "s.jsonl", (old, old))
        with mock.patch("shipyard.agents.processes_in", return_value=False):
            self.assertFalse(claude.is_live(self.checkout, "s"))

    def test_liveness_can_share_one_process_scan(self):
        claude = ClaudeCode()
        with mock.patch("shipyard.agents.processes_in", side_effect=AssertionError("scanned again")):
            self.assertTrue(claude.is_live(self.checkout, "gone", lambda: {os.path.realpath(self.checkout)}))
            self.assertFalse(claude.is_live(self.checkout, "gone", lambda: set()))

    def test_fork_command(self):
        argv = ClaudeCode().command("hi", {"type": "object"}, "fork", "abc", None)
        self.assertEqual(argv[argv.index("--resume") + 1], "abc")
        self.assertIn("--fork-session", argv)
        self.assertIn("--json-schema", argv)
        self.assertEqual(argv[argv.index("--permission-mode") + 1], "dontAsk")
        self.assertNotIn("Edit", argv[argv.index("--allowedTools"):argv.index("--disallowedTools")])
        fresh = ClaudeCode().command("hi", {}, "fresh", None, "new-id")
        self.assertEqual(ClaudeCode().command("hi", {}, "fresh", None, "x", name="Fix it (#7)")[-2:], ["--name", "Fix it (#7)"])
        self.assertEqual(fresh[fresh.index("--session-id") + 1], "new-id")
        self.assertNotIn("--setting-sources", fresh)
        self.assertNotIn("--model", fresh)
        sonnet = ClaudeCode().command("hi", {}, "fresh", None, "x", model="sonnet")
        self.assertEqual(sonnet[sonnet.index("--model") + 1], "sonnet")
        theirs = ClaudeCode().command("hi", {}, "fresh", None, "x", untrusted=True)
        self.assertEqual(theirs[theirs.index("--setting-sources") + 1], "user")
        allowed = theirs[theirs.index("--allowedTools"):theirs.index("--disallowedTools")]
        denied = theirs[theirs.index("--disallowedTools"):]
        self.assertIn("Bash(git diff:*)", allowed)
        self.assertIn("Bash(git diff *--output*)", denied)
        self.assertIn("Bash(git fetch *--upl*)", denied)
        self.assertFalse(any(t.startswith(("Bash(git log", "Bash(git show")) for t in allowed))

    def test_run_parses_structured_output(self):
        self.fake_cli("claude", """
            import json, sys
            args = sys.argv[1:]
            json.dump({"type": "result", "is_error": False, "session_id": "s2", "result": "",
                       "structured_output": {"summary": "flaky", "proposals": []},
                       "args": args}, sys.stdout)
        """)
        out = ClaudeCode().run(self.checkout, "why?", {}, "fork", "s1")
        self.assertEqual(out, {"session_id": "s2", "answer": {"summary": "flaky", "proposals": []}})

    def test_run_falls_back_to_json_in_text_and_reports_errors(self):
        self.fake_cli("claude", """
            import json, sys
            json.dump({"is_error": False, "session_id": "s", "result": "Here:\\n```json\\n{\\"summary\\": \\"x\\", \\"proposals\\": []}\\n```"}, sys.stdout)
        """)
        self.assertEqual(ClaudeCode().run(self.checkout, "q", {})["answer"]["summary"], "x")
        self.fake_cli("claude", """
            import json, sys
            json.dump({"is_error": True, "result": "not logged in"}, sys.stdout)
        """)
        with self.assertRaisesRegex(AgentError, "not logged in"):
            ClaudeCode().run(self.checkout, "q", {})


class CodexSessions(HomeCase):
    def setUp(self):
        super().setUp()
        _meta.clear()

    def rollout(self, sid, cwd, messages, day="2026/10/24"):
        f = self.home / ".codex" / "sessions" / day / f"rollout-{sid}.jsonl"
        write_jsonl(f, [{"type": "session_meta", "payload": {"id": sid, "cwd": cwd}}] + [
            {"type": "response_item", "payload": {"type": "message", "role": "user",
                                                  "content": [{"type": "input_text", "text": m}]}}
            for m in messages])
        return f

    def test_sessions_and_messages(self):
        self.rollout("c1", self.checkout, ["<environment_context>…</environment_context>", "fix it"])
        codex = Codex()
        self.assertEqual(codex.sessions([self.checkout])[self.checkout]["id"], "c1")
        f = codex.session_file(self.checkout, "c1")
        self.assertEqual(codex.user_messages(f.read_text()), ["fix it"])
        self.assertFalse(codex.can_fork)

    def test_run_reads_thread_and_last_message(self):
        self.fake_cli("codex", """
            import json, sys
            args = sys.argv[1:]
            out = args[args.index("--output-last-message") + 1]
            assert "--output-schema" in args and "read-only" in args
            open(out, "w").write(json.dumps({"summary": "ok", "proposals": [], "resume": "resume" in args}))
            print(json.dumps({"type": "thread.started", "thread_id": "t9"}))
        """)
        out = Codex().run(self.checkout, "q", {"type": "object"}, mode="fork", session_id="c1")
        self.assertEqual(out["session_id"], "t9")
        self.assertFalse(out["answer"]["resume"])  # no headless fork: a fresh session instead
        out = Codex().run(self.checkout, "q", {}, mode="resume", session_id="c1")
        self.assertTrue(out["answer"]["resume"])
        argv = Codex().command("q", "schema.json", "last.txt", "resume", "c1", model="gpt-5")
        self.assertEqual(argv[argv.index("--model") + 1:argv.index("resume")], ["gpt-5"])


class ParseAnswer(unittest.TestCase):
    def test_variants(self):
        self.assertEqual(parse_json_answer('{"a": 1}'), {"a": 1})
        self.assertEqual(parse_json_answer('Sure! {"a": 2} hope that helps'), {"a": 2})
        self.assertEqual(parse_json_answer({"a": 3}), {"a": 3})
        with self.assertRaises(AgentError):
            parse_json_answer("no json here")


if __name__ == "__main__":
    unittest.main()
