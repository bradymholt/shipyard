"""Actions: the GitHub calls (and the one git push) the server makes for a card.

Each runs only when you press its button, or, for an action type you trusted in
"auto", when the server presses it for you. Anything that posts text under your
name shows that text on the card first; post_reply is never automatic.
"""
import os
import re
import tempfile
import time

from . import worktrees
from .github import GitHubError

# Trust flag behind each action type; actions without one are always manual.
TRUST_FLAG = {
    "rerun_checks": "rerun_checks",
    "approve": "approve_rereview",
    "post_reply": "post_reply",
    "apply_fix": "apply_fix",
}
# What Undo does for an automatic action, where there is a sensible inverse.
UNDOABLE = {"enable_auto_merge"}
MERGE_METHODS = ("SQUASH", "MERGE", "REBASE")


class ActionError(RuntimeError):
    pass


class RunsStillRunning(ActionError):
    def __init__(self, runs):
        super().__init__("The workflow run is still going, and GitHub re-runs failed jobs only once the whole run "
                         "finishes. Try again when it's done.")
        self.runs = runs


def _pulls(snap):
    return f"/repos/{snap['repo']}/pulls/{snap['number']}"


def rerun_checks(gh, snap, payload, ctx):
    runs = sorted({c["run_id"] for c in snap.get("failing") or [] if c.get("run_id")})
    if payload.get("runs"):
        runs = [r for r in runs if r in payload["runs"]]
    if not runs:
        raise ActionError("No failed GitHub Actions runs to re-run (other CI has to be re-run there).")
    running = []
    for run in runs:
        try:
            gh.rest("POST", f"/repos/{snap['repo']}/actions/runs/{run}/rerun-failed-jobs")
        except GitHubError as e:
            if "already running" not in str(e):
                raise
            running.append(run)
    if running:
        raise RunsStillRunning(running)
    return f"re-ran failed jobs in {len(runs)} workflow run{'s' if len(runs) != 1 else ''}"


def restart_runs(gh, snap, payload, ctx):
    """Cancel each queued workflow run and run it again. GitHub re-runs a run only once it has
    finished, and a cancel takes a moment to land."""
    runs = [r["run_id"] for r in snap.get("queued_runs") or [] if r.get("run_id")]
    if not runs:
        raise ActionError("No queued workflow runs to re-run.")
    for run in runs:
        try:
            gh.rest("POST", f"/repos/{snap['repo']}/actions/runs/{run}/cancel")
        except GitHubError as e:
            if e.status != 409:
                raise
    pending = list(runs)
    for attempt in range(10):
        for run in list(pending):
            try:
                gh.rest("POST", f"/repos/{snap['repo']}/actions/runs/{run}/rerun")
                pending.remove(run)
            except GitHubError:
                if attempt == 9:
                    raise
        if not pending:
            break
        time.sleep(2)
    return f"cancelled and re-ran {len(runs)} workflow run{'s' if len(runs) != 1 else ''}"


def _reviewer_lists(reviewers):
    users = [r for r in reviewers if not r.startswith("team:")]
    teams = [r[5:] for r in reviewers if r.startswith("team:")]
    return {"reviewers": users, "team_reviewers": teams}


def rerequest_review(gh, snap, payload, ctx):
    reviewers = payload.get("reviewers") or []
    if not reviewers:
        raise ActionError("No reviewers to re-request.")
    gh.rest("POST", f"{_pulls(snap)}/requested_reviewers", _reviewer_lists(reviewers))
    return f"re-requested review from {', '.join(reviewers)}"


def _method_not_allowed(error):
    # GitHub: "Merge method squash merging is not allowed on this repository"
    text = str(error).lower()
    return "merge method" in text and "not allowed" in text


def _nothing_to_wait_for(error):
    # GitHub: "Pull request is in clean status": auto-merge has nothing left to wait on.
    return "clean status" in str(error).lower()


def _unstable(error):
    # GitHub: "Pull request is in unstable status": no required check is left to wait on,
    # but one that isn't required is failing or still running.
    return "unstable status" in str(error).lower()


def _hold_merge(payload):
    payload["hold_merge"] = True
    return "holding the merge until the checks pass"


def _with_merge_method(snap, run):
    """Try the method you last used on the repo, then the rest in order, moving on only
    when the repo disallows one; any other failure (branch protection, a network error)
    stops there."""
    preferred = snap.get("merge_method")
    for method in sorted(MERGE_METHODS, key=lambda m: m != preferred):
        try:
            run(method)
            return method
        except Exception as e:
            if not _method_not_allowed(e):
                raise ActionError(str(e)) from e
    raise ActionError("The repository allows none of squash, merge, or rebase.")


def _auto_merge(gh, snap, enable):
    if not enable:
        gh.graphql("mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) "
                   "{ clientMutationId } }", {"id": snap["id"]})
        return
    _with_merge_method(snap, lambda m: gh.graphql(
        "mutation($id: ID!, $m: PullRequestMergeMethod!, $head: GitObjectID) { enablePullRequestAutoMerge("
        "input: {pullRequestId: $id, mergeMethod: $m, expectedHeadOid: $head}) { clientMutationId } }",
        {"id": snap["id"], "m": m, "head": snap.get("head")}))


def enable_auto_merge(gh, snap, payload, ctx):
    _auto_merge(gh, snap, True)
    return "enabled auto-merge"


def undo_enable_auto_merge(gh, snap, payload, ctx):
    _auto_merge(gh, snap, False)
    return "disabled auto-merge"


def _merge_with(gh, snap, method):
    # expectedHeadOid / sha: commits pushed after you looked are not merged with it.
    try:
        gh.graphql(
            "mutation($id: ID!, $m: PullRequestMergeMethod!, $head: GitObjectID) { mergePullRequest("
            "input: {pullRequestId: $id, mergeMethod: $m, expectedHeadOid: $head}) { clientMutationId } }",
            {"id": snap["id"], "m": method, "head": snap.get("head")})
        return "merged"
    except GitHubError as e:
        # GitHub: "This pull request is part of a stack and must be merged using the asynchronous merge REST API"
        if "asynchronous merge" not in str(e).lower():
            raise
    out = gh.rest("PUT", f"{_pulls(snap)}/merge-async",
                  {"merge_method": method.lower(), "sha": snap.get("head")}) or {}
    if out.get("status") == "failed":
        raise GitHubError((out.get("details") or {}).get("message") or "GitHub could not merge it")
    return "merged" if out.get("status") == "merged" else "merging"


def merge(gh, snap, payload, ctx):
    done = {}
    method = _with_merge_method(snap, lambda m: done.update(verb=_merge_with(gh, snap, m)))
    return f"{done['verb']} ({method.lower()})"


def update_branch(gh, snap, payload, ctx):
    method = "REBASE" if payload.get("method") == "rebase" else "MERGE"
    gh.graphql("mutation($id: ID!, $head: GitObjectID, $m: PullRequestBranchUpdateMethod) { updatePullRequestBranch("
               "input: {pullRequestId: $id, expectedHeadOid: $head, updateMethod: $m}) { clientMutationId } }",
               {"id": snap["id"], "head": snap.get("head"), "m": method})
    return f"{'rebased the branch onto' if method == 'REBASE' else 'merged'} {snap.get('base')}" + (
        "" if method == "REBASE" else " into the branch")


def mark_ready(gh, snap, payload, ctx):
    gh.graphql("mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) "
               "{ clientMutationId } }", {"id": snap["id"]})
    return "marked ready for review"


def _text(payload):
    body = (payload.get("body") or "").strip()
    if not body:
        raise ActionError("There is no text to post.")
    return body


def post_reply(gh, snap, payload, ctx):
    body = _text(payload)
    comment = payload.get("comment_id")
    if comment:
        gh.rest("POST", f"{_pulls(snap)}/comments/{int(comment)}/replies", {"body": body})
        if payload.get("resolve") and payload.get("thread_id"):
            _resolve(gh, payload["thread_id"], True)
            return "replied on a review thread and resolved it"
        return "posted a reply on a review thread"
    _comment(gh, snap, body)
    return "posted a comment"


def _resolve(gh, thread_id, resolved):
    verb = "resolveReviewThread" if resolved else "unresolveReviewThread"
    gh.graphql(f"mutation($id: ID!) {{ {verb}(input: {{threadId: $id}}) {{ clientMutationId }} }}", {"id": thread_id})


def resolve_thread(gh, snap, payload, ctx):
    if not payload.get("thread_id"):
        raise ActionError("Which thread?")
    resolved = not payload.get("unresolve")
    _resolve(gh, payload["thread_id"], resolved)
    return "resolved a review thread" if resolved else "reopened a review thread"


REACTIONS = {"THUMBS_UP", "THUMBS_DOWN", "LAUGH", "HOORAY", "CONFUSED", "HEART", "ROCKET", "EYES"}


def react(gh, snap, payload, ctx):
    content = payload.get("content") or "THUMBS_UP"
    if content not in REACTIONS or not payload.get("subject_id"):
        raise ActionError("Which comment, and which reaction?")
    verb = "removeReaction" if payload.get("remove") else "addReaction"
    gh.graphql(f"mutation($id: ID!, $content: ReactionContent!) {{ {verb}(input: {{subjectId: $id, content: $content}}) "
               "{ clientMutationId } }", {"id": payload["subject_id"], "content": content})
    return "removed a reaction" if payload.get("remove") else "reacted to a comment"


NUDGED = "nudged the reviewers"


def nudge(gh, snap, payload, ctx):
    _comment(gh, snap, _text(payload))
    return NUDGED


def _comment(gh, snap, body):
    gh.rest("POST", f"/repos/{snap['repo']}/issues/{snap['number']}/comments", {"body": body})


def _review(gh, snap, event, body, comments=()):
    review = {"commit_id": snap.get("head")}
    if event:
        review["event"] = event
    if body:
        review["body"] = body
    inline = [{"path": c["path"], "line": int(c["line"]), "side": "RIGHT", "body": c["body"]}
              for c in comments if c.get("path") and c.get("line") and c.get("body")]
    if inline:
        review["comments"] = inline
    try:
        gh.rest("POST", f"{_pulls(snap)}/reviews", review)
    except GitHubError as e:
        if "one pending review" in str(e):
            raise ActionError("You already have a pending review on this PR; finish it on GitHub.") from e
        if not inline or e.status != 422:
            raise
        # A line outside the diff rejects the whole review; fold the comments into the body.
        folded = "\n".join(f"- `{c['path']}:{c['line']}` {c['body']}" for c in inline)
        review.pop("comments")
        review["body"] = f"{body}\n\n{folded}".strip()
        gh.rest("POST", f"{_pulls(snap)}/reviews", review)


def _merge_after_approval(gh, snap, payload):
    """Turn auto-merge on, or merge now when GitHub has nothing left to wait for.
    payload["merged"] tells the orchestrator which happened. With checks failing or running
    that auto-merge won't wait on, payload["hold_merge"] asks it to merge once they pass."""
    if snap.get("auto_merge"):
        payload["merged"] = "auto_merge"
        return "auto-merge was already on"
    if (snap.get("page") or {}).get("viewerCanEnableAutoMerge"):
        try:
            _auto_merge(gh, snap, True)
            payload["merged"] = "auto_merge"
            return "enabled auto-merge"
        except ActionError as e:
            if _unstable(e):
                return _hold_merge(payload)
            if not _nothing_to_wait_for(e):
                raise
    elif snap.get("ci") not in (None, "SUCCESS") or snap.get("checks_running"):
        return _hold_merge(payload)
    result = merge(gh, snap, payload, {})
    payload["merged"] = "merged"
    return result


def approve(gh, snap, payload, ctx):
    _review(gh, snap, "APPROVE", (payload.get("body") or "").strip())
    if not payload.get("merge"):
        return "approved"
    try:
        return f"approved and {_merge_after_approval(gh, snap, payload)}"
    except Exception as e:
        # The approval is already posted, so the card is done; Merge comes back as a next step.
        return f"approved, but merging failed: {e}"


def comment_unresolved(gh, snap, payload, ctx):
    _review(gh, snap, "COMMENT", _text(payload))
    return "commented on what is still open"


def submit_review(gh, snap, payload, ctx):
    event = payload.get("event") if payload.get("event") in ("APPROVE", "COMMENT", "REQUEST_CHANGES") else "COMMENT"
    body = (payload.get("body") or "").strip()
    if event != "APPROVE" and not body:
        raise ActionError("A review that isn't an approval needs a summary.")
    _review(gh, snap, event, body, payload.get("comments") or [])
    return {"APPROVE": "approved", "COMMENT": "submitted a review",
            "REQUEST_CHANGES": "requested changes"}[event]


def apply_fix(gh, snap, payload, ctx):
    """Apply the shown diff in the PR's checkout, commit, and push. Refuses unless the
    checkout is on the PR's branch, clean, and at the PR's head."""
    diff = payload.get("diff") or ""
    if not diff.strip():
        raise ActionError("There is no diff to apply.")
    path = _pr_checkout(snap, ctx, "the fix")
    with tempfile.NamedTemporaryFile("w", suffix=".diff", delete=False) as fh:
        fh.write(diff if diff.endswith("\n") else diff + "\n")
        patch = fh.name
    try:
        # --index stages what the diff touches, new files included, and nothing else.
        for args in (("apply", "--check", "--index", patch), ("apply", "--index", patch)):
            error = worktrees.mutate_git(path, *args, timeout=60)
            if error:
                raise ActionError(f"The diff doesn't apply cleanly: {error}")
    finally:
        os.unlink(patch)
    _commit_and_push(path, snap, payload.get("message") or "Fix the failing CI checks")
    return "applied the fix and pushed"


def _pr_checkout(snap, ctx, what):
    """The path of the PR's local checkout, refusing unless it is on the PR's branch, clean,
    and at the PR's head, so a change lands on what reviewers see."""
    checkout = ctx.get("worktree")
    if not checkout and snap.get("mine") and ctx.get("roots"):
        checkout = worktrees.branch_worktree(snap["repo"], snap["branch"], ctx["roots"])
        if not checkout["ok"]:
            raise ActionError(f"Couldn't check out {snap['branch']} to apply {what}: {checkout['error']}")
    if not checkout:
        raise ActionError(f"The branch isn't checked out locally, so there is nowhere to apply {what}.")
    path = checkout["path"]
    if worktrees.has_tracked_changes(path):
        raise ActionError("The checkout has uncommitted changes. Commit or stash them first.")
    if worktrees.try_git(path, "symbolic-ref", "--short", "HEAD").strip() != snap["branch"]:
        raise ActionError(f"The checkout isn't on {snap['branch']}.")
    if worktrees.try_git(path, "rev-parse", "HEAD").strip() != snap.get("head"):
        raise ActionError(f"The checkout isn't at the PR's head; pull first so {what} applies to what reviewers see.")
    return path


def _commit_and_push(path, snap, message):
    for args in (("commit", "-m", message), ("push", "origin", f"HEAD:{snap['branch']}")):
        error = worktrees.mutate_git(path, *args, timeout=120)
        if error:
            raise ActionError(error)


def splice_lines(text, start, end, replacement):
    """text with its lines start..end (1-based, inclusive) replaced; an empty replacement deletes them."""
    lines = text.splitlines(keepends=True)
    if not 1 <= start <= end <= len(lines):
        raise ActionError(f"Lines {start}-{end} aren't in the file anymore; pull and look again.")
    eol = "\r\n" if lines[start - 1].endswith("\r\n") else "\n"
    new = [line + eol for line in replacement.split("\n")] if replacement else []
    if new and end == len(lines) and not lines[-1].endswith(("\n", "\r")):
        new[-1] = new[-1][:-len(eol)]
    return "".join(lines[:start - 1] + new + lines[end:])


def apply_suggestion(gh, snap, payload, ctx):
    """Commit a reviewer's suggested change in the PR's checkout and push it."""
    rel = payload.get("path") or ""
    line = int(payload.get("line") or 0)
    start = int(payload.get("start_line") or line)
    if not rel or not line or "suggestion" not in payload:
        raise ActionError("Which suggestion?")
    path = _pr_checkout(snap, ctx, "the suggestion")
    root = os.path.realpath(path)
    target = os.path.realpath(os.path.join(root, rel))
    if not target.startswith(root + os.sep) or not os.path.isfile(target):
        raise ActionError(f"{rel} isn't a file in the checkout.")
    with open(target, encoding="utf-8", newline="") as fh:
        text = fh.read()
    with open(target, "w", encoding="utf-8", newline="") as fh:
        fh.write(splice_lines(text, start, line, payload["suggestion"]))
    error = worktrees.mutate_git(path, "add", "--", rel, timeout=30)
    if error:
        raise ActionError(error)
    author = payload.get("author")
    _commit_and_push(path, snap, f"Apply suggestion from @{author}" if author else "Apply review suggestion")
    if payload.get("resolve") and payload.get("thread_id"):
        _resolve(gh, payload["thread_id"], True)
        return "applied a suggestion, pushed, and resolved its thread"
    return "applied a suggestion and pushed"


def draft_review(gh, snap, payload, ctx):
    """Leave the review pending on GitHub, visible only to you until you submit it there."""
    _review(gh, snap, None, (payload.get("body") or "").strip(), payload.get("comments") or [])
    return "drafted a pending review on GitHub"


def _need(payload, field, what):
    value = payload.get(field)
    if not value:
        raise ActionError(f"Which {what}?")
    return value


def edit_draft_comment(gh, snap, payload, ctx):
    gh.graphql("mutation($id: ID!, $body: String!) { updatePullRequestReviewComment("
               "input: {pullRequestReviewCommentId: $id, body: $body}) { clientMutationId } }",
               {"id": _need(payload, "comment_id", "comment"), "body": _text(payload)})
    return "edited a comment in your draft review"


def add_draft_comment(gh, snap, payload, ctx):
    """A line comment in your pending review, starting one at the PR's head when there is none."""
    body = _text(payload)
    side = payload.get("side") or "RIGHT"
    line = int(payload.get("line") or 0)
    if side not in ("LEFT", "RIGHT") or not line or not payload.get("path"):
        raise ActionError("Which line?")
    review = payload.get("review_id")
    if not review:
        data = gh.graphql("mutation($pr: ID!, $oid: GitObjectID) { addPullRequestReview(input: {pullRequestId: $pr, commitOID: $oid}) "
                          "{ pullRequestReview { id } } }", {"pr": snap["id"], "oid": snap.get("head")})
        review = (((data or {}).get("addPullRequestReview") or {}).get("pullRequestReview") or {}).get("id")
        if not review:
            raise ActionError("GitHub didn't start a draft review.")
    gh.graphql("mutation($review: ID!, $path: String!, $line: Int!, $side: DiffSide!, $body: String!) { addPullRequestReviewThread("
               "input: {pullRequestReviewId: $review, path: $path, line: $line, side: $side, body: $body}) { clientMutationId } }",
               {"review": review, "path": payload["path"], "line": line, "side": side, "body": body})
    return "added a comment to your draft review"


def delete_draft_comment(gh, snap, payload, ctx):
    gh.graphql("mutation($id: ID!) { deletePullRequestReviewComment(input: {id: $id}) { clientMutationId } }",
               {"id": _need(payload, "comment_id", "comment")})
    return "deleted a comment from your draft review"


REVIEW_EVENTS = {"COMMENT", "APPROVE", "REQUEST_CHANGES"}


def submit_draft_review(gh, snap, payload, ctx):
    event = payload.get("event") or "COMMENT"
    if event not in REVIEW_EVENTS:
        raise ActionError(f"Unknown review verdict: {event}")
    body = (payload.get("body") or "").strip()
    gh.graphql("mutation($id: ID!, $event: PullRequestReviewEvent!, $body: String) { submitPullRequestReview("
               "input: {pullRequestReviewId: $id, event: $event, body: $body}) { clientMutationId } }",
               {"id": _need(payload, "review_id", "review"), "event": event, "body": body})
    return {"COMMENT": "submitted your review", "APPROVE": "approved", "REQUEST_CHANGES": "requested changes"}[event]


def discard_draft_review(gh, snap, payload, ctx):
    gh.graphql("mutation($id: ID!) { deletePullRequestReview(input: {pullRequestReviewId: $id}) { clientMutationId } }",
               {"id": _need(payload, "review_id", "review")})
    return "discarded your draft review"


def push_merge(gh, snap, payload, ctx):
    """Push the merge commit a conflicts pass made, once the PR's head is still the one
    it merged into. A plain push, so a branch that moved since is refused."""
    sha = payload.get("sha") or ""
    clone = worktrees.find_clone(snap["repo"], ctx.get("roots") or [])
    if not clone or not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ActionError("There is no merge commit to push.")
    if worktrees.try_git(clone, "rev-parse", f"{sha}^1").strip() != snap.get("head"):
        raise ActionError("The PR has new commits since the merge was made; resolve the conflicts again.")
    base = snap.get("base") or ""
    error = worktrees.mutate_git(clone, "fetch", "origin", f"+refs/heads/{base}:refs/remotes/origin/{base}", timeout=120)
    if error or worktrees.try_git(clone, "rev-parse", f"{sha}^2").strip() != \
            worktrees.try_git(clone, "rev-parse", f"origin/{base}").strip():
        raise ActionError(f"{base} has moved since the merge was made; resolve the conflicts again.")
    error = worktrees.mutate_git(clone, "push", "origin", f"{sha}:refs/heads/{snap['branch']}", timeout=120)
    if error:
        raise ActionError(error)
    worktrees.mutate_git(clone, "worktree", "remove", "--force",
                         worktrees.merge_worktree_path(clone, snap["number"]), timeout=60)
    return f"resolved the conflicts with {snap.get('base')} and pushed the merge"


RUN = {
    "rerun_checks": rerun_checks, "restart_runs": restart_runs, "rerequest_review": rerequest_review,
    "enable_auto_merge": enable_auto_merge, "disable_auto_merge": undo_enable_auto_merge,
    "merge": merge, "mark_ready": mark_ready, "update_branch": update_branch,
    "post_reply": post_reply, "nudge": nudge, "approve": approve, "resolve_thread": resolve_thread, "react": react,
    "edit_draft_comment": edit_draft_comment, "add_draft_comment": add_draft_comment, "delete_draft_comment": delete_draft_comment,
    "submit_draft_review": submit_draft_review, "apply_suggestion": apply_suggestion, "discard_draft_review": discard_draft_review,
    "comment_unresolved": comment_unresolved, "submit_review": submit_review, "apply_fix": apply_fix,
    "draft_review": draft_review, "push_merge": push_merge,
}
UNDO = {"enable_auto_merge": undo_enable_auto_merge}


def run(gh, action, snap, payload, ctx=None):
    fn = RUN.get(action)
    if not fn:
        raise ActionError(f"Unknown action: {action}")
    return fn(gh, snap, payload or {}, ctx or {})


def undo(gh, action, snap, payload, ctx=None):
    fn = UNDO.get(action)
    if not fn:
        raise ActionError(f"{action} can't be undone from here.")
    return fn(gh, snap, payload or {}, ctx or {})

