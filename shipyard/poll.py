"""GitHub polling: one search per list, then a detail query for each PR whose light
signature (updatedAt, head, checks, review decision, draft) moved. Check results don't
bump a PR's updatedAt, which is why the signature carries them too.

Each PR becomes a plain snapshot dict; events.py diffs two of them."""
import concurrent.futures
from datetime import datetime, timedelta, timezone
import hashlib
from pathlib import Path
import time

from .config import view_targets

# A change to how PRs are read or shaped must re-read them all, so saved memory carries this.
VERSION = hashlib.sha1(Path(__file__).read_bytes()).hexdigest()[:12]

SEARCHES = {
    "mine": "is:pr is:open archived:false author:@me",
    "requested": "is:pr is:open archived:false review-requested:@me",
    "reviewed": "is:pr is:open archived:false reviewed-by:@me -author:@me",
    "owned": "is:pr is:open archived:false draft:false user:@me -author:@me",
}

SEARCH_QUERY = """
query($q: String!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      id updatedAt isDraft reviewDecision headRefOid mergeable mergeStateStatus
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts {
        checkRunCountsByState { state count } statusContextCountsByState { state count } } } } } }
    } }
  }
}"""

DETAIL_FIELDS = """
  id number title url state isDraft createdAt updatedAt mergedAt closedAt body
  headRefName headRefOid baseRefName additions deletions changedFiles isCrossRepository
  baseRef { rules(first: 50) { nodes { type parameters {
    ... on RequiredStatusChecksParameters { requiredStatusChecks { context } } } } } }
  repository { nameWithOwner viewerDefaultMergeMethod }
  author { __typename login avatarUrl }
  reviewDecision mergeable mergeStateStatus
  labels(first: 10) { nodes { name color } }
  viewerCanEnableAutoMerge viewerCanDisableAutoMerge
  comments(last: 10) { totalCount nodes { createdAt author { __typename login } } }
  autoMergeRequest { enabledAt }
  viewerLatestReview { databaseId state submittedAt commit { oid } onBehalfOf(first: 1) { nodes { slug } } }
  reviewRequests(first: 20) { nodes { requestedReviewer {
    __typename ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Team { slug name } } } }
  latestReviews(first: 20) { nodes { databaseId state submittedAt body author { __typename login avatarUrl } commit { oid } } }
  latestOpinionatedReviews(first: 20) { nodes { databaseId state submittedAt body author { __typename login } commit { oid } } }
  pendingReviews: reviews(first: 10, states: [PENDING]) { nodes { author { login } } }
  reviewThreads(first: 50) { nodes {
    id isResolved isOutdated path line
    comments(first: 20) { nodes { databaseId body createdAt diffHunk author { __typename login } } }
    latest: comments(last: 1) { nodes { createdAt author { login } } }
  } }
  commits(last: 1) { nodes { commit {
    oid committedDate
    checkSuites(first: 30) { nodes { status workflowRun { databaseId url updatedAt workflow { name } } } }
    statusCheckRollup { state contexts(first: 100) {
      totalCount checkRunCountsByState { state count } statusContextCountsByState { state count }
      nodes {
      __typename
      ... on CheckRun { name conclusion status detailsUrl databaseId
                        checkSuite { workflowRun { databaseId workflow { name } } } }
      ... on StatusContext { context state targetUrl }
    } } }
  } } }
  timelineItems(last: 40, itemTypes: [REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT, REVIEW_DISMISSED_EVENT]) { nodes {
    __typename
    ... on ReviewRequestedEvent { createdAt requestedReviewer {
      __typename ... on User { login } ... on Team { slug } } }
    ... on ReadyForReviewEvent { createdAt }
    ... on ReviewDismissedEvent { previousReviewState review { databaseId } }
  } }
"""

DETAIL_QUERY = f"""
query($ids: [ID!]!) {{
  nodes(ids: $ids) {{ ... on PullRequest {{ {DETAIL_FIELDS} }} }}
}}"""

# Merged history is per view, so the page asks for it rather than the poll keeping it.
MERGED_SEARCHES = {
    "mine": "is:merged author:@me",
    "review": "is:merged reviewed-by:@me -author:@me",
}
RECENT_CLOSED = 10  # your latest PRs closed without merging, watched for comments after the close
MERGED_PAGE_SIZE = 10  # a view's Show more reveals 10 at a time
MERGED_SEARCH_MAX = 128  # GitHub refuses a search query over 256 characters
RECENT_MERGED = 25  # your latest merges across every repo, which the page narrows to a view

MERGED_QUERY = """
query($q: String!, $after: String, $first: Int!) {
  search(query: $q, type: ISSUE, first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      id number title url state isDraft createdAt updatedAt mergedAt closedAt
      headRefName baseRefName headRefOid additions deletions changedFiles
      autoMergeRequest { enabledAt }
      labels(first: 10) { nodes { name color } }
      viewerCanEnableAutoMerge viewerCanDisableAutoMerge
      repository { nameWithOwner }
      author { login avatarUrl }
      reviewDecision
      comments(last: 10) { totalCount nodes { createdAt author { __typename login } } }
      viewerLatestReview { state submittedAt commit { oid } onBehalfOf(first: 1) { nodes { slug } } }
      reviewRequests(first: 10) { nodes { requestedReviewer {
        __typename ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Team { slug name } } } }
      latestReviews(first: 10) { nodes { state author { login avatarUrl } commit { oid } } }
      latestOpinionatedReviews(first: 20) { nodes { state author { login } } }
      pendingReviews: reviews(first: 10, states: [PENDING]) { nodes { author { login } } }
      reviewThreads(first: 20) { nodes { isResolved
        comments(first: 1) { nodes { author { login } } }
        latest: comments(last: 1) { nodes { createdAt author { login } } } } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { state contexts(first: 30) { nodes {
        __typename
        ... on CheckRun { name conclusion detailsUrl }
        ... on StatusContext { context state targetUrl }
      } } } } } }
    } }
  }
}"""

# Merges for the Insights charts: only the dates, so a few pages cover months.
INSIGHTS_WEEKS = 12
INSIGHTS_MAX_PAGES = 3
INSIGHTS_WINDOW_DAYS = 14
# History older than this is kept in the db; bump the version when insight_row changes shape.
INSIGHTS_SETTLED_DAYS = INSIGHTS_WINDOW_DAYS - 1
INSIGHTS_ROW_VERSION = 1
INSIGHTS_QUERY = """
query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      createdAt mergedAt additions deletions
      author { __typename login }
      reviews(first: 20) { nodes { state submittedAt author { login } } }
    } }
  }
}"""

# What the page's sidebar lists under Activity, read when it opens.
TIMELINE_QUERY = """
query($id: ID!, $draft: Boolean = false) { node(id: $id) { ... on PullRequest {
  bodyHTML
  suggestedReviewers @include(if: $draft) { reviewer { login } }
  repository @include(if: $draft) { assignableUsers(first: 100) { nodes { login } } }
  pendingReviews: reviews(first: 5, states: [PENDING]) { nodes { id body author { login }
    comments(first: 100) { nodes { id body path line startLine originalLine outdated diffHunk } } } }
  conversation: comments(last: 10) { nodes { id body createdAt url author { __typename login avatarUrl } } }
  reviews(last: 10, states: [APPROVED, CHANGES_REQUESTED, COMMENTED]) { nodes {
    id body state submittedAt url author { __typename login avatarUrl } } }
  reviewThreads(first: 50) { nodes { isResolved path line
    root: comments(first: 1) { nodes { databaseId } }
    comments(last: 10) { nodes { id body createdAt url author { __typename login avatarUrl } } } } }
} } }"""

BASE_CHECKS_QUERY = """
query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { ... on Commit {
    statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name conclusion status databaseId checkSuite { workflowRun { databaseId workflow { name } } } }
      ... on StatusContext { context state }
    } } }
  } } } }
}"""

OWNER_QUERY = "query($login: String!) { repositoryOwner(login: $login) { __typename } }"

FAILING = {"FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"}
RUNNING = {"IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "EXPECTED"}
DETAIL_BATCH = 10
HUNK_LINES = 6


def hunk_tail(hunk):
    """The last few lines of a review comment's diff hunk, which ends at the commented line."""
    lines = [l for l in (hunk or "").splitlines() if not l.startswith("@@")]
    return "\n".join(lines[-HUNK_LINES:]) or None


def checks_running(rollup):
    """How many checks are still queued or running; the rollup reads FAILURE once one fails."""
    contexts = (rollup or {}).get("contexts") or {}
    counts = (contexts.get("checkRunCountsByState") or []) + (contexts.get("statusContextCountsByState") or [])
    return sum(c.get("count") or 0 for c in counts if c.get("state") in RUNNING)


def last_commit(node):
    return ((node.get("commits") or {}).get("nodes") or [{}])[0].get("commit") or {}


def branch_rules(node):
    return ((node.get("baseRef") or {}).get("rules") or {}).get("nodes") or []


def present(conn):
    """A connection's nodes less the nulls GitHub returns for ones the token can't read."""
    return [n for n in (conn or {}).get("nodes") or [] if n]


def run_of(ctx):
    return (ctx.get("checkSuite") or {}).get("workflowRun") or {}


def signature(node):
    commit = last_commit(node)
    rollup = commit.get("statusCheckRollup") or {}
    return "|".join(str(v) for v in (node.get("updatedAt"), node.get("headRefOid"), rollup.get("state"),
                                     checks_running(rollup), node.get("reviewDecision"), node.get("isDraft"),
                                     node.get("mergeable"), node.get("mergeStateStatus") == "BLOCKED"))


def blocked_after_approval(node):
    """Search can keep returning BLOCKED for a PR GitHub has since cleared to merge, so
    these are re-read every poll rather than trusted from the signature."""
    commit = last_commit(node)
    state = (commit.get("statusCheckRollup") or {}).get("state")
    return (node.get("mergeStateStatus") == "BLOCKED" and node.get("reviewDecision") == "APPROVED"
            and not node.get("isDraft") and state in (None, "SUCCESS"))


def reviewer_name(rr):
    rr = rr or {}
    return rr.get("login") or (f"team:{rr['slug']}" if rr.get("slug") else None)


PAGE_FIELDS = ("id", "number", "title", "url", "state", "isDraft", "createdAt", "updatedAt", "mergedAt", "closedAt",
               "headRefName", "baseRefName", "headRefOid", "additions", "deletions", "changedFiles",
               "autoMergeRequest", "labels", "viewerCanEnableAutoMerge", "viewerCanDisableAutoMerge",
               "repository", "author", "reviewDecision", "reviewRequests", "viewerLatestReview",
               "latestOpinionatedReviews", "pendingReviews")
PAGE_CONTEXT_FIELDS = ("__typename", "name", "conclusion", "detailsUrl", "context", "state", "targetUrl")


def is_failing(ctx):
    if ctx.get("__typename") == "CheckRun":
        return ctx.get("conclusion") in FAILING
    return ctx.get("state") in ("FAILURE", "ERROR")


def current_checks(rollup):
    """The rollup's checks less any run a later run of the same workflow job replaced, and less
    the jobs a later run of the workflow cancelled before it has reached them itself."""
    nodes = present((rollup or {}).get("contexts"))

    def key(ctx):
        if ctx.get("__typename") != "CheckRun" or not ctx.get("databaseId"):
            return None
        return (run_of(ctx).get("workflow") or {}).get("name"), ctx.get("name")

    latest, newest_job = {}, {}
    for ctx in nodes:
        k = key(ctx)
        if not k:
            continue
        if k not in latest or ctx["databaseId"] > latest[k]["databaseId"]:
            latest[k] = ctx
        run = (k[0], run_of(ctx).get("databaseId"))
        newest_job[run] = max(newest_job.get(run, 0), ctx["databaseId"])

    # Run ids don't follow the order runs started in, so a later run is one still adding jobs.
    def superseded(ctx):
        workflow, run = key(ctx)[0], run_of(ctx).get("databaseId")
        return ctx.get("conclusion") == "CANCELLED" and any(
            w == workflow and r != run and job > ctx["databaseId"] for (w, r), job in newest_job.items())

    return [c for c in nodes if not key(c) or (latest[key(c)] is c and not superseded(c))]


def failing_checks(rollup):
    """The checks failing now, each with the workflow it belongs to."""
    out = []
    for ctx in current_checks(rollup):
        if not is_failing(ctx):
            continue
        if ctx.get("__typename") == "CheckRun":
            run = run_of(ctx)
            out.append({"name": ctx.get("name"), "url": ctx.get("detailsUrl"), "job_id": ctx.get("databaseId"),
                        "run_id": run.get("databaseId"), "workflow": (run.get("workflow") or {}).get("name")})
        else:
            out.append({"name": ctx.get("context"), "url": ctx.get("targetUrl"), "job_id": None, "run_id": None,
                        "workflow": None})
    return out


def ci_state(rollup):
    """GitHub's rollup state, except that it keeps failing on a run a later one replaced, as when
    adding a label reruns a label check."""
    rollup = rollup or {}
    state, contexts = rollup.get("state"), rollup.get("contexts") or {}
    nodes = present(contexts)
    if state not in ("FAILURE", "ERROR") or len(nodes) < (contexts.get("totalCount") or 0):
        return state
    current = current_checks(rollup)
    replaced = [c for c in nodes if not any(c is k for k in current)]
    if any(is_failing(c) for c in current) or not any(is_failing(c) for c in replaced):
        return state
    running = any((c.get("status") if c.get("__typename") == "CheckRun" else c.get("state")) in RUNNING
                  for c in current)
    return "PENDING" if running else "SUCCESS"


PASSED = {"SUCCESS", "SKIPPED", "NEUTRAL"}


def _open_threads(node):
    return any(not t.get("isResolved") and not t.get("isOutdated")
               for t in (node.get("reviewThreads") or {}).get("nodes") or [])


def required_checks_passed(node, rollup):
    """Every check the base branch's rulesets require reported and passed. False when the
    rulesets name none, as when the requirement comes from classic branch protection."""
    base_rules = branch_rules(node)
    required = {c.get("context") for r in base_rules if r.get("type") == "REQUIRED_STATUS_CHECKS"
                for c in ((r.get("parameters") or {}).get("requiredStatusChecks") or [])}
    passed = {c.get("name") if c.get("__typename") == "CheckRun" else c.get("context")
              for c in current_checks(rollup)
              if (c.get("conclusion") if c.get("__typename") == "CheckRun" else c.get("state")) in PASSED}
    return bool(required) and required <= passed


def merge_restricted(node):
    """Why GitHub blocks a merge the reviews and checks don't explain: "ruleset" when a ruleset
    restricts updates to the base branch, so only those it allows can merge; "blocked" when the
    PR is approved and every required check passed, so the reason is one GitHub's API doesn't name."""
    if node.get("mergeStateStatus") != "BLOCKED":
        return None
    base_rules = branch_rules(node)
    if any(r.get("type") == "UPDATE" for r in base_rules):
        return "ruleset"
    commit = last_commit(node)
    rollup = commit.get("statusCheckRollup")
    if (node.get("reviewDecision") == "APPROVED" and not node.get("isDraft") and not _open_threads(node)
            and ci_state(rollup) in (None, "SUCCESS") and required_checks_passed(node, rollup)):
        return "blocked"
    return None


def pr_ci(node, rollup):
    """The CI state, or EXPECTED when GitHub blocks an approved PR whose checks all passed: a
    required check never reported, as when its workflow run sits in the queue."""
    state = ci_state(rollup)
    if (state in (None, "SUCCESS") and node.get("mergeStateStatus") == "BLOCKED" and not node.get("isDraft")
            and node.get("reviewDecision") == "APPROVED" and not _open_threads(node) and not merge_restricted(node)):
        return "EXPECTED"
    return state


def unexplained_block(node):
    return merge_restricted(node) == "blocked" or pr_ci(node, last_commit(node).get("statusCheckRollup")) == "EXPECTED"


def queued_runs(commit):
    """The latest queued run of each workflow; one event can queue a workflow several times."""
    latest = {}
    for suite in present(commit.get("checkSuites")):
        run = suite.get("workflowRun")
        if not run or suite.get("status") not in ("QUEUED", "WAITING", "PENDING", "REQUESTED"):
            continue
        name = (run.get("workflow") or {}).get("name")
        if name not in latest or (run.get("databaseId") or 0) > latest[name]["run_id"]:
            latest[name] = {"run_id": run.get("databaseId") or 0, "name": name,
                            "url": run.get("url"), "since": run.get("updatedAt")}
    return list(latest.values())


def first_author(conn):
    return [{"author": n.get("author")} for n in ((conn or {}).get("nodes") or [])[:1]]


def page_pr(node):
    """The PR in the shape the page's own GitHub queries return, so the page can draw it as is."""
    commit = last_commit(node)
    rollup = commit.get("statusCheckRollup")
    ci = pr_ci(node, rollup)
    comments = node.get("comments") or {}
    return {
        **{k: node.get(k) for k in PAGE_FIELDS},
        "latestOpinionatedReviews": {"nodes": [{"state": r.get("state"), "author": r.get("author")}
                                               for r in (node.get("latestOpinionatedReviews") or {}).get("nodes") or []]},
        "latestReviews": {"nodes": [{"state": r.get("state"), "author": r.get("author"), "commit": r.get("commit"),
                                     "submittedAt": r.get("submittedAt"), "hasBody": bool((r.get("body") or "").strip())}
                                    for r in (node.get("latestReviews") or {}).get("nodes") or []]},
        "comments": {"totalCount": comments.get("totalCount") or 0},
        "recentComments": {"nodes": comments.get("nodes") or []},
        "mergeRestricted": merge_restricted(node),
        "reviewThreads": {"nodes": [{"isResolved": bool(t.get("isResolved")),
                                     "opener": {"nodes": first_author(t.get("comments"))},
                                     "comments": {"nodes": [{"author": n.get("author"), "createdAt": n.get("createdAt")}
                                                            for n in ((t.get("latest") or {}).get("nodes") or [])[:1]]}}
                                    for t in (node.get("reviewThreads") or {}).get("nodes") or []]},
        "commits": {"nodes": [{"commit": {"oid": commit.get("oid"), "statusCheckRollup": (rollup or ci) and {
            "state": ci,
            # The page shows the overall state and names only the failing checks.
            "contexts": {"nodes": [{k: c[k] for k in PAGE_CONTEXT_FIELDS if k in c}
                                   for c in current_checks(rollup) if is_failing(c)]}}}}]},
    }


def snapshot(node, viewer):
    """Flatten a PullRequest node into what events and rules need."""
    repo = node["repository"]["nameWithOwner"]
    commit = last_commit(node)
    rollup = commit.get("statusCheckRollup") or {}
    failing = failing_checks(rollup)
    requested = [n for n in (reviewer_name(r.get("requestedReviewer"))
                             for r in (node.get("reviewRequests") or {}).get("nodes") or []) if n]
    requested_at, ready_at, dismissed_from = {}, None, {}
    for item in (node.get("timelineItems") or {}).get("nodes") or []:
        if item.get("__typename") == "ReviewRequestedEvent":
            name = reviewer_name(item.get("requestedReviewer"))
            if name:
                requested_at[name] = max(requested_at.get(name, ""), item.get("createdAt") or "")
        elif item.get("__typename") == "ReadyForReviewEvent":
            ready_at = item.get("createdAt")
        elif item.get("__typename") == "ReviewDismissedEvent":
            dismissed_from[(item.get("review") or {}).get("databaseId")] = item.get("previousReviewState")
    author = (node.get("author") or {}).get("login")
    latest = (node.get("latestReviews") or {}).get("nodes") or []
    listed = {(r.get("author") or {}).get("login") for r in latest}
    # GitHub drops a re-requested reviewer from latestReviews, though their approval still stands.
    latest = latest + [r for r in (node.get("latestOpinionatedReviews") or {}).get("nodes") or []
                       if r.get("state") == "APPROVED" and (r.get("author") or {}).get("login") not in listed]
    reviews = []
    for r in latest:
        login = (r.get("author") or {}).get("login")
        if login and login != author:
            reviews.append({"id": r.get("databaseId"), "state": r.get("state"), "author": login,
                            "bot": r["author"].get("__typename") == "Bot",
                            "submitted": r.get("submittedAt"), "body": (r.get("body") or "")[:2000],
                            "dismissed_from": dismissed_from.get(r.get("databaseId")),
                            "commit": (r.get("commit") or {}).get("oid")})
    mine = node.get("viewerLatestReview")
    if mine and mine.get("state") == "PENDING":
        mine = None
    threads = []
    for t in (node.get("reviewThreads") or {}).get("nodes") or []:
        threads.append({
            "id": t.get("id"), "resolved": bool(t.get("isResolved")), "outdated": bool(t.get("isOutdated")),
            "path": t.get("path"), "line": t.get("line"),
            "hunk": hunk_tail(((t.get("comments") or {}).get("nodes") or [{}])[0].get("diffHunk")),
            "comments": [{"id": c.get("databaseId"), "author": (c.get("author") or {}).get("login"),
                          "bot": (c.get("author") or {}).get("__typename") == "Bot",
                          "body": (c.get("body") or "")[:2000], "created": c.get("createdAt")}
                         for c in (t.get("comments") or {}).get("nodes") or []],
        })
    return {
        "key": f"{repo}#{node['number']}",
        "id": node["id"],
        "repo": repo,
        "number": node["number"],
        "title": node.get("title") or "",
        "url": node.get("url"),
        "state": node.get("state"),
        "draft": bool(node.get("isDraft")),
        "author": author,
        "viewer": viewer,
        "mine": author == viewer,
        "author_bot": (node.get("author") or {}).get("__typename") == "Bot",
        "fork": bool(node.get("isCrossRepository")),
        "branch": node.get("headRefName"),
        "base": node.get("baseRefName"),
        "head": node.get("headRefOid"),
        "created": node.get("createdAt"),
        "updated": node.get("updatedAt"),
        "merged_at": node.get("mergedAt"),
        "closed_at": node.get("closedAt"),
        "body": (node.get("body") or "")[:4000],
        "additions": node.get("additions"),
        "deletions": node.get("deletions"),
        "changed_files": node.get("changedFiles"),
        "decision": node.get("reviewDecision"),
        "auto_merge": bool(node.get("autoMergeRequest")),
        "merge_method": (node.get("repository") or {}).get("viewerDefaultMergeMethod"),
        "mergeable": node.get("mergeable"),
        "merge_restricted": merge_restricted(node),
        "requested": requested,
        "requested_me": viewer in requested,
        "owner_review": (repo.split("/")[0].lower() == (viewer or "").lower() and author != viewer
                         and not node.get("isDraft") and not mine),
        "requested_at": requested_at,
        "ready_at": ready_at,
        "reviews": reviews,
        "my_review": ({"id": mine.get("databaseId"), "state": mine.get("state"),
                       "dismissed_from": dismissed_from.get(mine.get("databaseId")),
                       "submitted": mine.get("submittedAt"),
                       "commit": (mine.get("commit") or {}).get("oid")} if mine else None),
        "threads": threads,
        "comments": [{"author": (c.get("author") or {}).get("login"), "created": c.get("createdAt"),
                      "bot": (c.get("author") or {}).get("__typename") == "Bot"}
                     for c in (node.get("comments") or {}).get("nodes") or []],
        "ci": pr_ci(node, rollup),
        "failing": failing,
        "queued_runs": queued_runs(commit),
        "checks_running": checks_running(rollup),
        "last_commit_at": commit.get("committedDate"),
        "page": page_pr(node),
    }



def insight_row(n):
    """A merged PR, cut to what the Insights charts read: size, who wrote it, and who
    reviewed it when."""
    author = n.get("author") or {}
    reviews = [[(r.get("author") or {}).get("login"), r["submittedAt"]]
               for r in (n.get("reviews") or {}).get("nodes") or []
               if r and r.get("submittedAt") and r.get("state") != "PENDING"]
    return {"created": n["createdAt"], "merged": n["mergedAt"],
            "size": (n.get("additions") or 0) + (n.get("deletions") or 0),
            "author": author.get("login"), "bot": author.get("__typename") == "Bot",
            "reviews": reviews}

# GitHub briefly reports BLOCKED while it recomputes a PR's merge state, as when its base moves.
BLOCK_GRACE_SECONDS = 150


class Poller:
    def __init__(self, github, clock=time.monotonic):
        self.github = github
        self.clock = clock
        self.block_grace = BLOCK_GRACE_SECONDS
        self.blocked_since = {}
        self.signatures = {}  # PR node id -> last light signature
        self.owner_types = {}  # login -> "org" | "user"
        self.lists = {}  # PR node id -> names of the SEARCHES it was on in the last poll
        self.deleted = set()  # PR node ids GitHub no longer resolves, from the last poll

    def memory(self):
        return {"version": VERSION, "signatures": self.signatures, "lists": self.lists}

    def restore(self, memory):
        """Pick up where the last process left off, unless this code reads PRs differently."""
        if memory and memory.get("version") == VERSION:
            self.signatures = dict(memory.get("signatures") or {})
            self.lists = dict(memory.get("lists") or {})

    def search(self, q):
        nodes, viewer, after = [], None, None
        for _ in range(4):  # 200 PRs is plenty for one person's lists
            data = self.github.graphql(SEARCH_QUERY, {"q": q, "after": after})
            viewer = data["viewer"]["login"]
            nodes += [n for n in data["search"]["nodes"] if n and n.get("id")]
            page = data["search"]["pageInfo"]
            if not page["hasNextPage"]:
                break
            after = page["endCursor"]
        return viewer, nodes

    def owner_qualifier(self, login):
        """Search needs org: or user: depending on the account type."""
        if login not in self.owner_types:
            owner = self.github.graphql(OWNER_QUERY, {"login": login}).get("repositoryOwner")
            if not owner:
                raise LookupError(f'"{login}" is not a GitHub user or organization, or the token lacks access.')
            self.owner_types[login] = "org" if owner["__typename"] == "Organization" else "user"
        return self.owner_types[login]

    def scope(self, view):
        """Search qualifiers for a view: comma-separated repos, orgs, or users, which GitHub ORs."""
        return " ".join(f"repo:{t}" if "/" in t else f"{self.owner_qualifier(t)}:{t}" for t in view_targets(view))

    def recent_merged(self, kind):
        q = f"is:pr archived:false {MERGED_SEARCHES[kind]} sort:updated-desc"
        search = self.github.graphql(MERGED_QUERY, {"q": q, "after": None, "first": RECENT_MERGED})["search"]
        return [page_pr(n) for n in search["nodes"] if n and n.get("number")]

    def recent_closed(self):
        q = "is:pr archived:false is:closed is:unmerged author:@me sort:updated-desc"
        search = self.github.graphql(MERGED_QUERY, {"q": q, "after": None, "first": RECENT_CLOSED})["search"]
        return [page_pr(n) for n in search["nodes"] if n and n.get("number") and n.get("state") == "CLOSED"]

    def merged(self, view, kind, after=None, text=""):
        """One page of a view's merged history (all of yours with no view), newest first,
        narrowed to PRs matching `text` when given."""
        if kind not in MERGED_SEARCHES:
            raise ValueError(f'Unknown merged list "{kind}".')
        scope = f"{self.scope(view)} " if view else ""
        text = " ".join(text.split())[:MERGED_SEARCH_MAX]
        words = f"{text} " if text else ""
        q = f"is:pr archived:false {scope}{MERGED_SEARCHES[kind]} {words}sort:updated-desc"
        search = self.github.graphql(MERGED_QUERY, {"q": q, "after": after or None, "first": MERGED_PAGE_SIZE})["search"]
        page = search["pageInfo"]
        return {"prs": [page_pr(n) for n in search["nodes"] if n and n.get("number")],
                "after": page["endCursor"] if page["hasNextPage"] else None}

    def insights(self, view, since):
        """Your merges and the merges you reviewed since a date. Reading reviews makes each
        page slow, so two-week windows are searched side by side."""
        scope = f"{self.scope(view)} " if view else ""
        start = datetime.strptime(since, "%Y-%m-%d").date()
        days = (datetime.now(timezone.utc).date() - start).days + 1
        windows = [(start + timedelta(days=d), start + timedelta(days=min(d + INSIGHTS_WINDOW_DAYS, days) - 1))
                   for d in range(0, days, INSIGHTS_WINDOW_DAYS)]

        def window(job):
            kind, (lo, hi) = job
            q = f"is:pr archived:false {scope}{MERGED_SEARCHES[kind]} merged:{lo}..{hi}"
            rows, after = [], None
            for _ in range(INSIGHTS_MAX_PAGES):
                found = self.github.graphql(INSIGHTS_QUERY, {"q": q, "after": after})["search"]
                rows += [insight_row(n) for n in found["nodes"] if n and n.get("mergedAt")]
                if not found["pageInfo"]["hasNextPage"]:
                    break
                after = found["pageInfo"]["endCursor"]
            return kind, rows

        jobs = [(kind, w) for kind in MERGED_SEARCHES for w in windows]
        out = {kind: [] for kind in MERGED_SEARCHES}
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            for kind, rows in pool.map(window, jobs):
                out[kind] += rows
        return out

    def timeline(self, node_id, draft=False):
        if not node_id:
            raise ValueError("Which PR?")
        node = self.github.graphql(TIMELINE_QUERY, {"id": node_id, "draft": draft}).get("node")
        if not node:
            raise LookupError("GitHub has no such PR, or the token can't see it.")
        return node

    def failing_on(self, repo, branch):
        """The (workflow, name) of each check failing on a branch's head."""
        owner, name = repo.split("/", 1)
        data = self.github.graphql(BASE_CHECKS_QUERY, {"owner": owner, "name": name, "ref": f"refs/heads/{branch}"})
        target = ((data.get("repository") or {}).get("ref") or {}).get("target") or {}
        return {(c["workflow"], c["name"]) for c in failing_checks(target.get("statusCheckRollup"))}

    def details(self, ids, viewer):
        ids = list(ids)
        batches = [ids[i:i + DETAIL_BATCH] for i in range(0, len(ids), DETAIL_BATCH)]
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            pages = list(pool.map(lambda b: self.github.graphql(DETAIL_QUERY, {"ids": b}), batches))
        # A deleted PR, or one in a deleted repo, reads back as null.
        self.deleted = {i for batch, data in zip(batches, pages) for i, n in zip(batch, data["nodes"]) if n is None}
        return [snapshot(self.hold_fresh_block(n), viewer) for data in pages for n in data["nodes"]
                if n and n.get("number")]

    def hold_fresh_block(self, node):
        """The node as read, or as not yet blocked while a block nothing explains is newer than the grace."""
        if not unexplained_block(node):
            self.blocked_since.pop(node["id"], None)
            return node
        since = self.blocked_since.setdefault(node["id"], self.clock())
        if self.clock() - since >= self.block_grace:
            return node
        return {**node, "mergeStateStatus": "UNKNOWN"}

    def poll(self, known_open):
        """(viewer, changed snapshots, ids still open). `known_open` is the set of node
        ids the caller holds as open; any that dropped out of every list are re-read so a
        merge or close is seen."""
        viewer, light, lists = None, {}, {}
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(SEARCHES)) as pool:
            found = list(pool.map(self.search, SEARCHES.values()))
        for name, (viewer, nodes) in zip(SEARCHES, found):
            for n in nodes:
                light[n["id"]] = n
                lists.setdefault(n["id"], []).append(name)
        self.lists = lists
        changed = [i for i, n in light.items() if self.signatures.get(i) != signature(n) or blocked_after_approval(n)]
        gone = [i for i in known_open if i not in light]
        self.deleted = set()
        snaps = self.details(changed + gone, viewer) if viewer else []
        # A read can come back empty, or say blocked when search says clear; the signature
        # wouldn't move when the block lifts, so such a PR keeps none and is read again.
        held = {s["id"] for s in snaps if s["id"] in self.blocked_since
                and s["ci"] != "EXPECTED" and not s["merge_restricted"]}
        settled = {s["id"] for s in snaps if s["id"] in light and s["id"] not in held
                   and (light[s["id"]].get("mergeStateStatus") == "BLOCKED"
                        or (s["ci"] != "EXPECTED" and not s["merge_restricted"]))}
        for i in changed:
            if i in settled:
                self.signatures[i] = signature(light[i])
            else:
                self.signatures.pop(i, None)
        for i in gone:
            self.signatures.pop(i, None)
        return viewer, snaps, set(light)
