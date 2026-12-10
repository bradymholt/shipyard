"""Named events from the difference between two snapshots of one PR.

derive(prev, cur) is pure: prev is None the first time a PR is seen, and the first
sighting reports conditions that already hold (changes requested, CI red, a review
request) so a PR you open the board on is handled like one that just changed. The
caller dedupes by (PR, event, head SHA), so a re-poll never fires the same event twice.
"""

import re

FAILING = {"FAILURE", "ERROR"}

FEEDBACK = {"CHANGES_REQUESTED", "COMMENTED"}


# An approval whose body is only one of these is a plain sign-off, not feedback to answer.
SIGN_OFF = re.compile(r"^(lgtm|looks good( to me)?|ship ?it|:shipit:|approved?|nice( work| one)?|"
                      r"great( work)?|thanks?( you)?|ty)?[\s!.,:;)\U0001F300-\U0001FAFF\u2600-\u27BF]*$", re.I)
IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>", re.I)


def signed_off(body, image_sign_off=True):
    body = body or ""
    return bool(SIGN_OFF.match((IMAGE.sub("", body) if image_sign_off else body).strip()))


def approval_feedback(snap, image_sign_off=True):
    """Approving reviews with something still to answer: a thread the approver opened that is
    unresolved without your reply last, or a review body beyond a sign-off that you haven't
    pushed or commented after."""
    viewer = snap.get("viewer")
    out = []
    for r in snap.get("reviews") or []:
        if r.get("state") != "APPROVED":
            continue
        threads = [t for t in snap.get("threads") or [] if not t.get("resolved") and t.get("comments")
                   and t["comments"][0].get("author") == r["author"]]
        if any(t["comments"][-1].get("author") != viewer for t in threads):
            out.append(r)
            continue
        if signed_off(r.get("body"), image_sign_off):
            continue
        answered = (r.get("commit") and r["commit"] != snap.get("head")) or any(
            c.get("author") == viewer and (c.get("created") or "") > (r.get("submitted") or "")
            for c in (snap.get("comments") or []) + [c for t in snap.get("threads") or []
                                                     for c in t.get("comments") or []])
        if not answered:
            out.append(r)
    return out


def _feedback_ids(snap, image_sign_off=True):
    return ({r["id"] for r in snap.get("reviews") or [] if r.get("state") in FEEDBACK} |
            {r["id"] for r in approval_feedback(snap, image_sign_off)})


def requesters(snap, image_sign_off=True):
    """Who a PR with feedback is waiting to hear back from. GitHub keeps the decision
    until that reviewer approves, but a later comment-only review replaces theirs in
    latestReviews; then it's whoever hasn't approved. Without a changes-requested
    decision, a comment-only review counts while its threads are open, or while its
    body says more than a sign-off. A bot's body is only a summary, so its review counts
    while a thread it opened is open without your reply last."""
    reviews = snap.get("reviews") or []
    if snap.get("decision") != "CHANGES_REQUESTED":
        open_threads = [t for t in snap.get("threads") or [] if not t.get("resolved") and t.get("comments")]

        def waiting(r):
            if r.get("bot"):
                return any(t["comments"][0].get("author") == r["author"] and
                           t["comments"][-1].get("author") != snap.get("viewer") for t in open_threads)
            return bool(open_threads) or not signed_off(r.get("body"), image_sign_off)
        return [r["author"] for r in reviews if r.get("state") == "COMMENTED" and waiting(r)]
    asked = [r["author"] for r in reviews if r.get("state") == "CHANGES_REQUESTED"]
    return asked or [r["author"] for r in reviews if r.get("state") in FEEDBACK]


def needs_changes(snap, image_sign_off=True):
    return (snap.get("decision") == "CHANGES_REQUESTED" or
            bool(requesters(snap, image_sign_off) or approval_feedback(snap, image_sign_off)))


def author_moved_at(snap):
    """When the author last pushed or commented after your review, while it still asks
    something of them and they haven't asked you to look again; None otherwise."""
    review = snap.get("my_review") or {}
    since = review.get("submitted")
    if review.get("state") not in FEEDBACK or snap.get("requested_me") or not since:
        return None
    # A comment-only review counts when it answered a request, not when you chimed in.
    asked = (snap.get("requested_at") or {}).get(snap.get("viewer"))
    if review["state"] == "COMMENTED" and not (asked and asked <= since):
        return None
    author = snap.get("author")
    times = [c.get("created") for t in snap.get("threads") or [] for c in t.get("comments") or []
             if c.get("author") == author]
    times += [c.get("created") for c in snap.get("comments") or [] if c.get("author") == author]
    if review.get("commit") != snap.get("head"):
        times.append(snap.get("last_commit_at"))
    times = [t for t in times if t and t > since]
    return max(times) if times else None


def threads_addressed(snap):
    """The author answered every thread you opened without asking you back: each open one
    is outdated or has their reply after your last comment, and they moved since your review."""
    if (snap.get("mine") or snap.get("state") != "OPEN" or snap.get("draft") or snap.get("author_bot")
            or not author_moved_at(snap)):
        return False
    viewer, author = snap.get("viewer"), snap.get("author")
    opened = [t for t in snap.get("threads") or [] if t.get("comments") and t["comments"][0].get("author") == viewer]

    def answered(thread):
        authors = [c.get("author") for c in thread["comments"]]
        last_mine = len(authors) - 1 - authors[::-1].index(viewer)
        return thread.get("outdated") or author in authors[last_mine + 1:]

    return bool(opened) and all(answered(t) for t in opened if not t.get("resolved"))


def derive(prev, cur, image_sign_off=True, unasked=True):
    events = []

    def add(name, key=None, **data):
        # The head SHA is the dedupe key; `key` refines it when the same head can earn
        # the event again (a second reviewer requesting changes on the same commit).
        events.append({"name": name, "head": f"{cur.get('head')}{key or ''}", "data": data})

    first = prev is None
    if cur["state"] == "MERGED":
        if first or prev.get("state") != "MERGED":
            add("merged")
            # Auto-merge can land on the approval itself, before its comments were seen open.
            approvals = approval_feedback(cur, image_sign_off) if cur["mine"] else []
            if approvals:
                ids = sorted(str(r["id"]) for r in approvals if r.get("id") is not None)
                add("feedback", key=f":{','.join(ids)}" if ids else None,
                    reviewers=[r["author"] for r in approvals])
        return events
    if cur["state"] != "OPEN":
        if first or prev.get("state") == "OPEN":
            add("closed")
        return events

    if cur["mine"]:
        if first:
            add("pr_opened")
        changes = needs_changes(cur, image_sign_off)
        # A reviewer's comment-only review (each inline reply makes one) is new feedback too.
        new_feedback = _feedback_ids(cur, image_sign_off) - (set() if first else _feedback_ids(prev, image_sign_off))
        if changes and (first or not needs_changes(prev, image_sign_off) or new_feedback):
            ids = sorted(str(i) for i in _feedback_ids(cur, image_sign_off) if i is not None)
            reviewers = requesters(cur, image_sign_off)
            reviewers += [r["author"] for r in approval_feedback(cur, image_sign_off) if r["author"] not in reviewers]
            add("feedback", key=f":{','.join(ids)}" if ids else None, reviewers=reviewers)
        if (not first and prev.get("head") != cur.get("head") and
                needs_changes(prev, image_sign_off)):
            skip = set(cur.get("requested") or []) | {r["author"] for r in cur.get("reviews") or [] if r.get("bot")}
            reviewers = [r for r in requesters(cur, image_sign_off) if r not in skip]
            if reviewers:
                add("pushed_after_feedback", reviewers=reviewers)
        failing = cur.get("ci") in FAILING
        was_failing = not first and prev.get("ci") in FAILING and prev.get("head") == cur.get("head")
        if failing and not was_failing:
            add("ci_failed", checks=[c["name"] for c in cur.get("failing") or []])
        if not first and prev.get("ci") in FAILING and cur.get("ci") == "SUCCESS":
            add("ci_recovered")
        if cur.get("decision") == "APPROVED" and (first or prev.get("decision") != "APPROVED"):
            add("approved")
        return events

    mine = cur.get("my_review")
    was_requested = not first and prev.get("requested_me")
    was_addressed = unasked and not first and threads_addressed(prev)
    if cur.get("requested_me") and not was_requested:
        add("review_rerequested" if mine else "review_requested_of_me")
    if unasked and not first and not was_addressed and threads_addressed(cur):
        add("review_addressed", key=f":{mine.get('id')}")
    if (mine and mine.get("state") == "DISMISSED" and
            (first or (prev.get("my_review") or {}).get("state") != "DISMISSED")):
        add("review_dismissed")
    if (not first and mine and prev.get("head") != cur.get("head") and
            mine.get("commit") != cur.get("head")):
        add("new_commits_since_my_review")
    return events
