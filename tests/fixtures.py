"""Builders for GitHub GraphQL PR nodes and snapshots used across the tests."""
import copy

from shipyard.poll import snapshot

VIEWER = "me"


def check_run(name, conclusion, job=11, run=22):
    return {"__typename": "CheckRun", "name": name, "conclusion": conclusion, "status": "COMPLETED",
            "detailsUrl": f"https://github.com/o/r/actions/runs/{run}/job/{job}", "databaseId": job,
            "checkSuite": {"workflowRun": {"databaseId": run}}}


def pr_node(number=1, author=VIEWER, head="aaa", state="OPEN", decision=None, ci="SUCCESS",
            contexts=None, requested=(), reviews=(), threads=(), draft=False, my_review=None,
            updated="2026-10-20T10:00:00Z", requested_at=None, committed="2026-10-20T09:00:00Z",
            created="2026-10-19T09:00:00Z", repo="o/r", branch="feature", comments=(), running=0,
            title=None, merged_at=None, standing=(), mergeable="MERGEABLE",
            base="main", merge_state="CLEAN", queued=(), base_rules=()):
    """A PullRequest node shaped like the server's detail query returns."""
    requested_at = requested_at or {}
    return copy.deepcopy({
        "id": f"PR_{repo}_{number}", "number": number, "title": title or f"PR {number}",
        "url": f"https://github.com/{repo}/pull/{number}", "state": state, "isDraft": draft,
        "createdAt": created, "updatedAt": updated, "mergedAt": merged_at, "closedAt": None,
        "body": "Does a thing.", "headRefName": branch, "headRefOid": head, "baseRefName": base,
        "baseRef": {"rules": {"nodes": [t if isinstance(t, dict) else {"type": t} for t in base_rules]}},
        "additions": 10, "deletions": 2, "changedFiles": 3,
        "repository": {"nameWithOwner": repo}, "author": {"login": author},
        "reviewDecision": decision, "mergeable": mergeable, "mergeStateStatus": merge_state, "autoMergeRequest": None,
        "labels": {"nodes": []}, "viewerCanEnableAutoMerge": True, "viewerCanDisableAutoMerge": False,
        "viewerLatestReview": my_review,
        "latestOpinionatedReviews": {"nodes": [{"state": s, "author": {"login": a}} for s, a in standing]},
        "pendingReviews": {"nodes": []},
        "reviewRequests": {"nodes": [{"requestedReviewer": {"__typename": "User", "login": r}}
                                     for r in requested]},
        "latestReviews": {"nodes": [
            {"databaseId": r.get("id", i + 100), "state": r["state"], "submittedAt": r.get("at", updated),
             "body": r.get("body", ""), "author": {"login": r["author"], **({"__typename": "Bot"} if r.get("bot") else {})}, "commit": {"oid": r.get("commit", head)}}
            for i, r in enumerate(reviews)]},
        "reviewThreads": {"nodes": [
            {"id": f"T{i}", "isResolved": t.get("resolved", False), "isOutdated": t.get("outdated", False),
             "path": t.get("path", "app.py"), "line": t.get("line", 3),
             "comments": {"nodes": [{"databaseId": t.get("comment_id", 500 + i), "body": t["body"],
                                     "createdAt": t.get("at", updated), "diffHunk": t.get("hunk"),
                                     "author": {"login": t.get("author", "rev")}}] +
                                   [{"databaseId": 900 + i, "body": "reply", "createdAt": t.get("at", updated),
                                     "author": {"login": who}} for who in t.get("replies", ())]},
             "latest": {"nodes": [{"createdAt": t.get("at", updated),
                                   "author": {"login": ([t.get("author", "rev")] + list(t.get("replies", ())))[-1]}}]}}
            for i, t in enumerate(threads)]},
        "comments": {"totalCount": len(comments),
                     "nodes": [{"createdAt": c.get("at", updated), "author": {"login": c["author"]}}
                               for c in comments]},
        "commits": {"nodes": [{"commit": {
            "oid": head, "committedDate": committed,
            "checkSuites": {"nodes": [{"status": "QUEUED", "workflowRun": {
                "databaseId": run, "url": f"https://github.com/{repo}/actions/runs/{run}",
                "updatedAt": at, "workflow": {"name": name}}} for name, run, at in queued]},
            "statusCheckRollup": {"state": ci, "contexts": {
                "nodes": contexts or [], "checkRunCountsByState": [{"state": "IN_PROGRESS", "count": running}]}}
            if ci else None}}]},
        "timelineItems": {"nodes": [
            {"__typename": "ReviewRequestedEvent", "createdAt": at,
             "requestedReviewer": {"__typename": "User", "login": who}}
            for who, at in requested_at.items()] + [
            {"__typename": "ReviewDismissedEvent", "previousReviewState": r["dismissed_from"],
             "review": {"databaseId": r.get("id", i + 100)}}
            for i, r in enumerate(reviews) if r.get("dismissed_from")]},
    })


def snap(**kw):
    return snapshot(pr_node(**kw), VIEWER)
