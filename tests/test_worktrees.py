import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock
from pathlib import Path

from shipyard import worktrees

# Your own git config (commit signing, hooks, aliases) stays out of the fixture repos.
os.environ.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout.strip()


class GitCase(unittest.TestCase):
    """A bare "origin" on github.com/o/r's URL shape, and a clone under a scan root."""

    def new_worktree(self, branch):
        path = worktrees.worktree_path(str(self.clone), branch)
        git(self.clone, "worktree", "add", "-q", "-b", branch, path, "origin/main")
        return path

    template = None

    @classmethod
    def build_template(cls):
        """Made once: copying it per test is much faster than running the git setup again."""
        tmp = tempfile.TemporaryDirectory()
        base = Path(os.path.realpath(tmp.name))
        origin = base / "github.com" / "o" / "r.git"
        origin.mkdir(parents=True)
        git(origin, "init", "--bare", "-q", "-b", "main")
        seed = base / "seed"
        git(base, "init", "-q", "-b", "main", str(seed))
        for args in (("config", "user.email", "t@example.com"), ("config", "user.name", "T")):
            git(seed, *args)
        (seed / "app.py").write_text("print(1)\n")
        git(seed, "add", ".")
        git(seed, "commit", "-qm", "init")
        git(seed, "remote", "add", "origin", str(origin))
        git(seed, "push", "-q", "origin", "main")
        # someone else's PR #5, published the way GitHub publishes PR heads
        git(seed, "switch", "-qc", "theirs")
        (seed / "app.py").write_text("print(2)\n")
        git(seed, "commit", "-qam", "their change")
        pr_head = git(seed, "rev-parse", "HEAD")
        git(seed, "push", "-q", "origin", "HEAD:refs/pull/5/head")
        clone = base / "dev" / "r"
        subprocess.run(["git", "clone", "-q", str(origin), str(clone)], check=True)
        for args in (("config", "user.email", "t@example.com"), ("config", "user.name", "T"),
                     ("config", "fetch.prune", "true")):
            git(clone, *args)
        GitCase.template = (tmp, base, pr_head)

    def setUp(self):
        if not GitCase.template:
            self.build_template()
        _, template, self.pr_head = GitCase.template
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(os.path.realpath(self.tmp.name))
        for part in ("github.com", "dev"):
            shutil.copytree(template / part, base / part, symlinks=True)
        self.root = base / "dev"
        self.clone = self.root / "r"
        git(self.clone, "remote", "set-url", "origin", str(base / "github.com" / "o" / "r.git"))
        self.repo = worktrees.parse_origin(git(self.clone, "config", "--get", "remote.origin.url"))
        self.roots = [str(self.root)]


class Discover(GitCase):
    def test_checks_only_main_clones_for_edits(self):
        path = self.new_worktree("me/task")
        (self.clone / "app.py").write_text("print(3)\n")
        found = {w["path"]: w for w in worktrees.discover(self.roots)}
        self.assertTrue(found[str(self.clone)]["dirty"])
        self.assertNotIn("dirty", found[path])


class FolderCandidates(GitCase):
    def test_finds_the_folder_holding_your_prs_clones(self):
        base = self.root.parent
        with mock.patch("shipyard.worktrees.Path.home", return_value=base):
            self.assertEqual(worktrees.folder_candidates({self.repo}),
                             [{"path": "~/dev", "clones": 1, "matching": 1}])
            self.assertEqual(worktrees.folder_candidates({"someone/else"}), [])


class ReviewWorktree(GitCase):
    def test_creates_then_moves_to_new_head(self):
        out = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots)
        self.assertTrue(out["ok"], out)
        self.assertEqual(out["path"], str(self.clone / ".claude" / "worktrees" / "review-5"))
        self.assertEqual(git(out["path"], "rev-parse", "HEAD"), self.pr_head)
        again = worktrees.review_worktree(self.repo, 5, None, self.roots)
        self.assertTrue(again["ok"], again)

    def test_refuses_to_move_a_review_worktree_with_edits(self):
        out = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots)
        Path(out["path"], "app.py").write_text("edited\n")
        again = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots)
        self.assertFalse(again["ok"])


    def test_clones_when_no_root_holds_the_repo(self):
        clones = Path(self.tmp.name) / "clones"
        origin = git(self.clone, "config", "--get", "remote.origin.url")
        with mock.patch.object(worktrees, "CLONES_DIR", clones), \
                mock.patch.object(worktrees, "clone_url", return_value=origin):
            out = worktrees.review_worktree(self.repo, 5, self.pr_head, [], clone_missing=True)
            self.assertTrue(out["ok"], out)
            self.assertEqual(out["path"], str(clones / "o" / "r" / ".claude" / "worktrees" / "review-5"))
            self.assertEqual(git(out["path"], "rev-parse", "HEAD"), self.pr_head)
            out = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots, clone_missing=True)
            self.assertEqual(out["path"], str(self.clone / ".claude" / "worktrees" / "review-5"))
        self.assertFalse(worktrees.review_worktree(self.repo, 5, self.pr_head, [])["ok"])

    def test_refuses_to_move_a_review_worktree_with_its_own_commits(self):
        out = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots)
        Path(out["path"], "app.py").write_text("tried something\n")
        git(out["path"], "commit", "-qam", "experiment")
        again = worktrees.review_worktree(self.repo, 5, self.pr_head, self.roots)
        self.assertFalse(again["ok"])
        self.assertIn("commits of its own", again["error"])



class ApplyFix(GitCase):
    def test_applies_new_and_changed_files_commits_and_pushes(self):
        from shipyard import actions
        path = self.new_worktree("me/fix")
        git(path, "push", "-q", "-u", "origin", "me/fix")
        head = git(path, "rev-parse", "HEAD")
        diff = ("--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-print(1)\n+print(10)\n"
                "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+hello\n")
        snap = {"head": head, "branch": "me/fix"}
        out = actions.apply_fix(None, snap, {"diff": diff}, {"worktree": {"path": path}})
        self.assertEqual(out, "applied the fix and pushed")
        self.assertEqual(git(path, "status", "--porcelain"), "")
        self.assertIn("new.txt", git(path, "show", "--stat", "HEAD"))
        self.assertEqual(git(self.clone, "ls-remote", "origin", "me/fix").split()[0], git(path, "rev-parse", "HEAD"))

    def test_checks_out_a_branch_that_is_only_on_origin(self):
        from shipyard import actions
        git(self.clone, "push", "-q", "origin", "origin/main:refs/heads/me/remote")
        head = git(self.clone, "rev-parse", "origin/main")
        snap = {"head": head, "branch": "me/remote", "repo": self.repo, "mine": True}
        diff = "--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-print(1)\n+print(10)\n"
        out = actions.apply_fix(None, snap, {"diff": diff}, {"worktree": None, "roots": self.roots})
        self.assertEqual(out, "applied the fix and pushed")
        path = worktrees.worktree_path(str(self.clone), "me/remote")
        self.assertEqual(git(self.clone, "ls-remote", "origin", "me/remote").split()[0], git(path, "rev-parse", "HEAD"))

    def test_refuses_a_checkout_on_another_branch(self):
        from shipyard import actions
        path = self.new_worktree("me/fix3")
        head = git(path, "rev-parse", "HEAD")
        git(path, "switch", "-qc", "other")
        with self.assertRaisesRegex(actions.ActionError, "isn't on me/fix3"):
            actions.apply_fix(None, {"head": head, "branch": "me/fix3"}, {"diff": "x"}, {"worktree": {"path": path}})

    def test_refuses_when_checkout_moved_or_diff_does_not_apply(self):
        from shipyard import actions
        path = self.new_worktree("me/fix2")
        with self.assertRaises(actions.ActionError):
            actions.apply_fix(None, {"head": "0" * 40, "branch": "me/fix2"}, {"diff": "x"}, {"worktree": {"path": path}})
        head = git(path, "rev-parse", "HEAD")
        with self.assertRaisesRegex(actions.ActionError, "doesn't apply"):
            actions.apply_fix(None, {"head": head, "branch": "me/fix2"},
                              {"diff": "--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-nope\n+x\n"}, {"worktree": {"path": path}})


class ResolveConflicts(GitCase):
    def test_merges_base_resolves_blocks_and_pushes_the_merge(self):
        from shipyard import actions
        path = self.new_worktree("me/clash")
        Path(path, "app.py").write_text("print('mine')\n")
        git(path, "commit", "-qam", "mine")
        git(path, "push", "-q", "origin", "HEAD:me/clash", "HEAD:refs/pull/7/head")
        head = git(path, "rev-parse", "HEAD")
        (self.clone / "app.py").write_text("print('base')\n")
        git(self.clone, "commit", "-qam", "base")
        git(self.clone, "push", "-q", "origin", "main")
        out = worktrees.merge_worktree(self.repo, 7, head, "main", self.roots)
        self.assertTrue(out["ok"], out)
        self.assertEqual([(b[2], b[3]) for b in out["files"]["app.py"]], [("print('mine')\n", "print('base')\n")])
        with self.assertRaises(worktrees.GitError):
            worktrees.commit_merge(out["path"], "main", "me/clash", {"app.py": []})
        sha = worktrees.commit_merge(out["path"], "main", "me/clash", {"app.py": ["print('both')"]})
        self.assertEqual(git(out["path"], "show", f"{sha}:app.py"), "print('both')")
        snap = {"repo": self.repo, "number": 7, "head": head, "branch": "me/clash", "base": "main"}
        git(self.clone, "commit", "-q", "--allow-empty", "-m", "more base")
        git(self.clone, "push", "-q", "origin", "main")
        with self.assertRaisesRegex(actions.ActionError, "main has moved"):
            actions.push_merge(None, snap, {"sha": sha}, {"roots": self.roots})
        git(self.clone, "push", "-q", "-f", "origin", "HEAD~1:main")
        actions.push_merge(None, snap, {"sha": sha}, {"roots": self.roots})
        self.assertEqual(git(self.clone, "ls-remote", "origin", "me/clash").split()[0], sha)
        self.assertFalse(os.path.isdir(out["path"]))
        with self.assertRaisesRegex(actions.ActionError, "new commits"):
            actions.push_merge(None, {**snap, "head": sha}, {"sha": sha}, {"roots": self.roots})


if __name__ == "__main__":
    unittest.main()


class HttpsRemote(unittest.TestCase):
    def test_network_commands_reach_github_over_https(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        git(tmp.name, "init", "-q")
        git(tmp.name, "remote", "add", "origin", "git@github.com:o/r.git")
        config = worktrees.git_command(tmp.name, "fetch")[3:-1]
        for args in (("ls-remote", "--get-url", "origin"), ("remote", "get-url", "--push", "origin")):
            url = git(tmp.name, *config, *args)
            self.assertEqual(url, "https://github.com/o/r.git")
        self.assertEqual(worktrees.git_command(tmp.name, "status"), ["git", "-C", tmp.name, "status"])
