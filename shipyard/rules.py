"""Rules: what an event or a PR's state turns into. Pure functions over snapshots and
the "rules" config, so they are unit-tested against fixture PR states.

Three outputs:
  next_steps()   the next steps a PR's GitHub state calls for; the page shows the
                 first as the card's chip and draws nothing of its own.
  memory_chip()  the chip a PR earns from time or memory (waiting, snoozed).
  reactions()    what an event sets in motion: a pass, a proposed card, a pin, a
                 review worktree, or a cleanup. Rules never call an agent directly;
                 they hand back a pass for the queue.
"""
from datetime import datetime, timezone
import re

from . import events

# Machine accounts that act as bots are plain users to GitHub; their names give them away.
BOT_NAME = re.compile(r"bot(\[bot\])?$", re.I)

# Which pass each event asks for, and which rule switches it off.
EVENT_PASSES = {
    "feedback": ("feedback", "address_feedback"),
    "ci_failed": ("ci_failed", "fix_ci"),
    "review_requested_of_me": ("pre_review", "review"),
    "review_rerequested": ("re_review", "re_review"),
    "review_dismissed": ("re_review", "re_review"),
    "review_addressed": ("re_review", "re_review"),
}


# The steps that keep each pass's card current; with none of them left, the card is done.
STEPS_FOR_PASS = {
    "feedback": ("address_feedback", "rerequest_review"),
    "ci_failed": ("fix_ci",),
    "pre_review": ("review",),
    "re_review": ("re_review",),
    "conflicts": ("resolve_conflicts",),
}


def parse_time(iso):
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00"))
    except ValueError:
        return None


def hours_since(iso, now):
    t = parse_time(iso)
    return (now - t).total_seconds() / 3600 if t else None


def waiting_since(snap):
    """When the PR started waiting on its current reviewers: the newest review request
    for someone still requested, else when it left draft, else when it was opened."""
    times = [snap.get("requested_at", {}).get(r) for r in snap.get("requested") or []]
    times = [t for t in times if t]
    return max(times) if times else snap.get("ready_at") or snap.get("created")


def memory_chip(snap, rules, now=None, snoozed_until=None, nudged_at=None):
    now = now or datetime.now(timezone.utc)
    if snoozed_until:
        until = parse_time(snoozed_until)
        if until and until > now:
            return {"kind": "snoozed", "label": f"Snoozed · {until.strftime('%b %-d')}",
                    "until": snoozed_until}
    if snap.get("state") != "OPEN" or snap.get("draft"):
        return None
    if not snap.get("mine"):
        rule = rules.get("ask_rereview")
        waited = hours_since(events.author_moved_at(snap), now)
        if rule and waited is not None and waited >= rule["after_hours"]:
            age = f"{int(waited // 24)}d" if waited >= 24 else f"{int(waited)}h"
            return {"kind": "rerequest_mine", "label": f"Re-request review · {age}", "author": snap.get("author")}
        return None
    rule = rules.get("nudge")
    waiting_on = [r for r in snap.get("requested") or []]
    if rule and waiting_on and snap.get("decision") not in ("APPROVED", "CHANGES_REQUESTED"):
        # A nudge restarts the clock, so the chip comes back only after another full wait.
        waited = min((h for h in (hours_since(waiting_since(snap), now), hours_since(nudged_at, now))
                      if h is not None), default=None)
        if waited is not None and waited >= rule["after_hours"]:
            age = f"{int(waited // 24)}d" if waited >= 24 else f"{int(waited)}h"
            return {"kind": "nudge", "label": f"Nudge · {age}", "reviewers": waiting_on}
    return None


def _clip(text, n):
    return f"{text[:n - 1]}…" if len(text) > n else text


def _approval_step(snap, rules):
    approvers = [r["author"] for r in events.approval_feedback(snap, rules.get("image_sign_off", True))
                 if _spoke_since(snap, r["author"], snap.get("approval_dismissed"))]
    if approvers and rules.get("address_feedback"):
        return {"kind": "address_feedback", "label": f"Reply to approval · {len(approvers)}", "tone": "gold",
                "reviewers": approvers, "approval": True}
    return None


def _after_close_step(snap, rules):
    """Comments, review notes, and thread replies from people since the PR merged or
    closed that you haven't answered: a later comment of yours answers all of them, and
    a later reply of yours in a thread answers that thread."""
    closed = snap.get("merged_at") or snap.get("closed_at")
    if not closed or not rules.get("address_feedback"):
        return None
    viewer = snap.get("viewer")

    def person(who, bot=False):
        return who and who != viewer and not bot and not BOT_NAME.search(who)

    replied = max((c.get("created") or "" for c in snap.get("comments") or [] if c.get("author") == viewer), default="")
    said = [(c["author"], c.get("created") or "", replied) for c in snap.get("comments") or []
            if person(c.get("author"), c.get("bot"))]
    said += [(r["author"], r.get("submitted") or "", replied) for r in snap.get("reviews") or []
             if person(r.get("author"), r.get("bot")) and not events.signed_off(r.get("body"), rules.get("image_sign_off", True))]
    for t in snap.get("threads") or []:
        if t.get("resolved"):
            continue
        answered = max([replied] + [c.get("created") or "" for c in t.get("comments") or [] if c.get("author") == viewer])
        said += [(c["author"], c.get("created") or "", answered) for c in t.get("comments") or []
                 if person(c.get("author"), c.get("bot"))]
    waiting = list(dict.fromkeys(who for who, at, answered in said if at > closed and at > answered))
    waiting = [a for a in waiting if _spoke_since(snap, a, snap.get("approval_dismissed"))]
    if not waiting:
        return None
    return {"kind": "address_feedback", "tone": "gold", "reviewers": waiting, "closed": True,
            "label": f"Reply to comments after {'merge' if snap.get('merged_at') else 'close'} from {_names(waiting)}"}


def _spoke_since(snap, author, since):
    """Whether someone reviewed or commented after a time; always, with no time."""
    if not since:
        return True
    times = [r.get("submitted") for r in snap.get("reviews") or [] if r.get("author") == author]
    times += [c.get("created") for c in (snap.get("comments") or []) + [c for t in snap.get("threads") or []
                                                                    for c in t.get("comments") or []]
              if c.get("author") == author]
    return any(t and t > since for t in times)


STUCK_RUN_HOURS = 0.5


def _required_checks_step(snap, now):
    if snap.get("ci") != "EXPECTED" or snap.get("decision") != "APPROVED":
        return None
    stuck = [r for r in snap.get("queued_runs") or [] if (hours_since(r.get("since"), now) or 0) >= STUCK_RUN_HOURS]
    if stuck:
        hours = int(max(hours_since(r.get("since"), now) for r in stuck))
        runs = f"{len(stuck)} workflow run{'s' if len(stuck) != 1 else ''}"
        return {"kind": "restart_runs", "label": "Re-run stuck checks", "tone": "gold", "runs": stuck,
                "title": f"{runs} queued for {f'{hours}h' if hours else 'over 30m'}"}
    return {"kind": "required_checks", "label": "Waiting on required checks", "tone": "muted",
            "runs": snap.get("queued_runs") or [], "title": "GitHub is blocking the merge until required checks report"}


def _unasked(snap, rules, now):
    """Why a PR you reviewed is back with you though nobody asked: "addressed" when the
    author answered your threads, "quiet" when they updated it and then left it a while."""
    if snap.get("draft") or snap.get("author_bot"):
        return None
    if rules.get("unasked_rereview") and events.threads_addressed(snap):
        return "addressed"
    rule = rules.get("ask_rereview")
    waited = hours_since(events.author_moved_at(snap), now)
    return "quiet" if rule and waited is not None and waited >= rule["after_hours"] else None


def next_steps(snap, rules, cards=(), now=None):
    """Every next step the PR's GitHub state calls for, most urgent first. Each rule
    gates its own step; `cards` lends the re-review its progress."""
    if snap.get("dropped"):
        return []
    if snap.get("state") != "OPEN":
        if not snap.get("mine"):
            return []
        steps = [_approval_step(snap, rules) if snap.get("state") == "MERGED" else None, _after_close_step(snap, rules)]
        return [s for s in steps if s]
    out = []
    if not snap.get("mine"):
        runs = snap.get("approval_runs") or []
        if runs:
            out.append({"kind": "approve_workflows", "label": f"Approve workflows · {len(runs)}", "tone": "gold",
                        "runs": runs, "title": "GitHub waits for a maintainer before running a fork's workflows"})
        review = snap.get("my_review")
        requested = snap.get("requested_me")
        if (requested or snap.get("owner_review")) and not review and rules.get("review"):
            out.append({"kind": "review", "label": "Review", "tone": "gold"})
        asked = (requested and review) or (review or {}).get("state") == "DISMISSED"
        unasked = None if asked else _unasked(snap, rules, now or datetime.now(timezone.utc))
        if (asked or unasked) and rules.get("re_review"):
            card = next((c for c in cards if c.get("pass") == "re_review" and c.get("total")), None)
            step = {"kind": "re_review", "tone": "gold",
                    "label": f"Re-review · {card['addressed']} of {card['total']} addressed" if card else "Re-review"}
            if unasked:
                step.update(unasked=unasked, since=review.get("submitted"))
            out.append(step)
        if any((c.get("auto_wait") or {}).get("hold") for c in cards):
            out.append({"kind": "merge_held", "label": "Merges when green", "tone": "muted",
                        "title": "Shipyard merges this once every check passes"})
        # A bot's PR has no author to merge it, and a contributor to your repo usually can't.
        elif _yours_to_merge(snap, review) and _mergeable({**snap, "decision": snap.get("decision") or "APPROVED"}, rules):
            out.append(dict(MERGE_STEP))
        return out
    pending = set(snap.get("requested") or [])
    waiting = [a for a in dict.fromkeys(events.requesters(snap, rules.get("image_sign_off", True))) if a not in pending]
    if waiting:
        commits = {r["author"]: r.get("commit") for r in snap.get("reviews") or [] if not r.get("bot")}
        pushed = all(commits.get(a) and commits[a] != snap.get("head") for a in waiting)
        open_threads = [t for t in snap.get("threads") or [] if not t.get("resolved")]
        if open_threads:
            # A push answers only the threads it made outdated.
            ready = all(t.get("outdated") or (t.get("comments") or [{}])[-1].get("author") == snap.get("viewer")
                        for t in open_threads)
        else:
            submitted = {r["author"]: r.get("submitted") or "" for r in snap.get("reviews") or []}
            ready = pushed or all(any(c.get("author") == snap.get("viewer") and (c.get("created") or "") > submitted.get(a, "")
                                      for c in snap.get("comments") or []) for a in waiting)
        if ready and rules.get("rerequest_review"):
            out.append({"kind": "rerequest_review", "label": f"Re-request review · {len(waiting)}", "tone": "gold",
                        "reviewers": waiting,
                        "title": "Every open thread has your reply or is outdated" if open_threads else
                        "You pushed since the review" if pushed else "You replied since the review"})
        elif rules.get("address_feedback"):
            out.append({"kind": "address_feedback", "label": f"Address feedback from {_names(waiting)}", "tone": "red",
                        "reviewers": waiting})
    elif snap.get("decision") == "REVIEW_REQUIRED" and not snap.get("draft") and rules.get("rerequest_review"):
        dismissed = [r["author"] for r in snap.get("reviews") or []
                     if r.get("state") == "DISMISSED" and r.get("dismissed_from") == "APPROVED"
                     and r["author"] not in pending]
        # A comment like "lgtm" or a thumbs-up GIF reads as done, but GitHub still wants an approval.
        signed = [] if pending else [r["author"] for r in snap.get("reviews") or []
                                     if r.get("state") == "COMMENTED" and r.get("author") != snap.get("viewer")]
        if dismissed:
            out.append({"kind": "rerequest_review", "label": f"Re-request review · {len(dismissed)}", "tone": "gold",
                        "reviewers": dismissed, "title": "An approval was dismissed"})
        elif signed:
            out.append({"kind": "ask_approval", "label": "Ask for approval", "tone": "gold", "reviewers": signed,
                        "title": "Signed off in a comment, but the PR still needs an approval to merge"})
    approval = _approval_step(snap, rules)
    feedback = next((s for s in out if s["kind"] == "address_feedback"), None)
    if approval and feedback:
        feedback["approvers"] = approval["reviewers"]
        feedback["label"] = f"Address feedback from {_names(feedback['reviewers'] + feedback['approvers'])}"
    elif approval:
        out.append(approval)
    conflicting = snap.get("mergeable") == "CONFLICTING"
    if conflicting and rules.get("resolve_conflicts"):
        out.append({"kind": "resolve_conflicts", "label": "Resolve conflicts", "tone": "red",
                    "title": f"Conflicts with {snap.get('base')}"})
    behind = snap.get("behind_parent")
    if behind and not conflicting and rules.get("update_stack"):
        out.append({"kind": "update_branch", "label": f"Update from #{snap['stack_parent']}", "tone": "gold",
                    "behind": behind, "parent": snap["stack_parent"],
                    "title": f"#{snap['stack_parent']} has {behind} commit{'s' if behind != 1 else ''} this branch doesn't"})
    queued = any((c.get("auto_wait") or {}).get("action") == "rerun_checks" for c in cards)
    if snap.get("ci") in events.FAILING and queued:
        out.append({"kind": "rerun_queued", "label": "Re-run queued", "tone": "muted",
                    "title": "Re-runs the failed jobs once the running checks finish"})
    elif snap.get("ci") in events.FAILING and rules.get("fix_ci"):
        names = [c["name"] for c in snap.get("failing") or [] if c.get("name")]
        on_base = set(snap.get("failing_on_base") or [])
        titles = [f"{n} (also failing on {snap.get('base')})" if n in on_base else n for n in names]
        out.append({"kind": "fix_ci", "tone": "red", "title": ", ".join(titles),
                    "label": f"Fix CI · {_clip(names[0], 18)}" if names else "Fix CI"})
    waiting = _required_checks_step(snap, now or datetime.now(timezone.utc))
    if waiting:
        out.append(waiting)
    if snap.get("draft") and rules.get("mark_ready"):
        out.append({"kind": "mark_ready", "label": "Mark ready", "tone": "muted", "optional": True,
                    "title": "Draft: mark it ready for review when it's done"})
    if _mergeable(snap, rules):
        out.append(dict(MERGE_STEP))
    elif snap.get("merge_restricted") == "blocked" and _merge_ready(snap, rules):
        out.append({"kind": "merge_blocked", "label": "Blocked by GitHub", "tone": "muted",
                    "title": "Approved and every required check passed, but GitHub still blocks the merge"})
    elif snap.get("merge_restricted") and _merge_ready(snap, rules):
        out.append({"kind": "merge_restricted", "label": "Merge restricted by a ruleset", "tone": "muted",
                    "title": f"A ruleset limits who can merge into {snap.get('base')}"})
    return out


MERGE_STEP = {"kind": "merge", "label": "Merge", "tone": "green"}



def _names(logins):
    names = [a.removesuffix("[bot]") for a in logins]
    if len(names) <= 2:
        return " and ".join(names)
    return f"{names[0]} +{len(names) - 1}"


def _yours_to_merge(snap, review):
    if (review or {}).get("state") != "APPROVED":
        return False
    if snap.get("author_bot"):
        return True
    own_repo = snap.get("repo", "").split("/")[0].lower() == (snap.get("viewer") or "").lower()
    return own_repo and review.get("commit") == snap.get("head")


def _mergeable(snap, rules):
    return _merge_ready(snap, rules) and not snap.get("merge_restricted")


def _merge_ready(snap, rules):
    return (snap.get("decision") == "APPROVED" and snap.get("ci") in (None, "SUCCESS") and not snap.get("auto_merge")
            and not snap.get("draft") and snap.get("mergeable") != "CONFLICTING" and rules.get("merge"))


def pass_mode(event_name, rules):
    """("pass name", "auto" | "ask") for an event, or None when the rule is off."""
    entry = EVENT_PASSES.get(event_name)
    if not entry:
        return None
    pass_name, rule = entry
    if not rules.get(rule):
        return None
    mode = (rules.get("passes") or {}).get(pass_name, "auto")
    return (pass_name, mode) if mode else None


def reactions(event, snap, rules):
    """The list of things an event sets in motion, as small dicts for the server."""
    name = event["name"]
    out = []
    if name == "pr_opened":
        out.append({"do": "pin"})
    elif name == "pushed_after_feedback":
        ready = _rerequest_ready(snap, rules)
        reviewers = [r for r in event["data"].get("reviewers") or [] if r in ready]
        if reviewers:
            out.append({"do": "propose", "action": "rerequest_review",
                        "title": f"Re-request {', '.join(reviewers)}'s review",
                        "reason": "You pushed after changes were requested.",
                        "payload": {"reviewers": reviewers}})
    elif name == "merged" and events.approval_feedback(snap, rules.get("image_sign_off", True)):
        out.append({"do": "close_cards", "except": ["feedback"]})
    elif name in ("merged", "closed"):
        out.append({"do": "close_cards"})
    elif name == "ci_recovered":
        out.append({"do": "close_cards", "kinds": ["ci_failed"]})
    if name == "review_requested_of_me":
        out.append({"do": "review_worktree"})
    chosen = pass_mode(name, rules)
    if chosen:
        out.append({"do": "pass", "pass": chosen[0], "mode": chosen[1]})
    return out


def card_is_stale(card, snap, rules):
    """A Next card stops applying once no next step calls for it."""
    kinds = STEPS_FOR_PASS.get(card.get("pass"))
    if kinds:
        if card.get("pass") in ("ci_failed", "conflicts") and card.get("head") != snap.get("head"):
            return True
        return not any(s["kind"] in kinds for s in next_steps(snap, rules))
    if snap.get("state") != "OPEN":
        return True
    if card.get("action") == "rerequest_review":
        wanted = set((card.get("payload") or {}).get("reviewers") or [])
        return bool(wanted) and not wanted & set(_rerequest_ready(snap, rules))
    return False


def _rerequest_ready(snap, rules):
    return [a for s in next_steps(snap, rules) if s["kind"] == "rerequest_review" for a in s.get("reviewers") or []]
