// What each PR needs from you: review state, next steps, lanes, and sort order.
import { state } from "./base.js";
import { mergeMergedLists, prKey } from "./data.js";

const reviewRequested = (pr, login) => (pr.reviewRequests?.nodes || []).some((n) => n.requestedReviewer?.login === login);
export const reviewRequestedForViewer = (pr) => reviewRequested(pr, state.viewer);
const awaitingYou = (pr) => reviewRequestedForViewer(pr) || !!serverPr(pr)?.ownerReview;
const onYourRepo = (pr) => (pr.repository?.nameWithOwner || "").split("/")[0].toLowerCase() === (state.viewer || "").toLowerCase();
export const awaitingReview = (pr) => (pr.reviewRequests?.nodes || []).length > 0;
export const isClosed = (pr) => !!pr.mergedAt || pr.state === "CLOSED";

// GitHub has no diff comment outside a review: "Add single comment" still creates a
// review with state COMMENTED, so reviewed-by:@me matches PRs you merely chimed in
// on. A COMMENTED review only counts when it answered a request: onBehalfOf names a
// team (GitHub sets it just for a review that fulfills that team's request), the
// timeline shows your review was asked for before you submitted it, or an earlier
// approval or changes request of yours still stands.
function viewerGaveVerdict(pr) {
  const verdict = pr.viewerLatestReview?.state;
  if (verdict === "COMMENTED") {
    const requestedAt = serverPr(pr)?.requestedAt;
    return onYourRepo(pr) || (pr.viewerLatestReview?.onBehalfOf?.nodes || []).length > 0 ||
      (!!requestedAt && requestedAt <= (pr.viewerLatestReview?.submittedAt || "")) ||
      (pr.latestOpinionatedReviews?.nodes || []).some((r) => r.author?.login === state.viewer);
  }
  return verdict === "APPROVED" || verdict === "CHANGES_REQUESTED" || verdict === "DISMISSED";
}

export function reviewItem(pr) {
  if (pr.author?.login === state.viewer) return false;
  if (awaitingYou(pr)) return true;
  // viewerLatestReview only comes back on the reviewed-by fetch, so check that copy.
  const reviewed = state.reviewedPrs.find((r) => prKey(r) === prKey(pr));
  return !!reviewed && viewerGaveVerdict(reviewed);
}

export const isReviewedMerge = (pr) => pr.author?.login !== state.viewer && viewerGaveVerdict(pr);

export const reviewedMergedItems = () => state.reviewedMerged.filter(isReviewedMerge);

// Repos with a "dismiss stale reviews" ruleset void the review on a push; without one
// the review still stands, so new commits alone don't put the PR back on the reviewer.
function viewerReviewDismissed(pr) {
  return pr.viewerLatestReview?.state === "DISMISSED";
}

export function hasNewCommitsSinceReview(pr) {
  const reviewedCommit = pr.viewerLatestReview?.commit?.oid;
  const currentCommit = pr.commits?.nodes?.[0]?.commit?.oid;
  return !!(reviewedCommit && currentCommit && reviewedCommit !== currentCommit);
}

export function matchesFilter(pr) {
  if (state.filter === "mine" && pr.author?.login !== state.viewer) return false;
  if (state.filter === "review" && !reviewItem(pr)) return false;
  return true;
}

export function ciOk(pr) {
  const ci = rollupState(pr);
  return !ci || ci === "SUCCESS";
}

// Ready to merge first, then actionable-by-author, then unassigned, then waiting on a reviewer.
function sortRank(pr) {
  if (pr.reviewDecision === "APPROVED") return ciOk(pr) ? 0 : 1;
  if (pr.reviewDecision === "CHANGES_REQUESTED") return 1;
  return awaitingReview(pr) ? 3 : 2;
}

function reviewSortRank(pr) {
  if (hasNewCommitsSinceReview(pr)) return 0;
  if (awaitingYou(pr)) return 1;
  return 2;
}

export const isSnoozed = (pr) => !pr.mergedAt && serverPr(pr)?.chip?.kind === "snoozed";

// Snoozed cards sink to the bottom of their lane under every sort, keeping that sort among themselves.
export function sortComparator() {
  const inner = innerComparator();
  return (a, b) => isSnoozed(a) - isSnoozed(b) || inner(a, b);
}

function innerComparator() {
  if (state.sort === "priority")
    return (a, b) => {
      const rank = state.filter === "review" ? reviewSortRank : sortRank;
      return rank(a) - rank(b) || new Date(b.updatedAt) - new Date(a.updatedAt);
    };
  if (state.sort === "created")
    return (a, b) => new Date(b.createdAt) - new Date(a.createdAt);
  return (a, b) => new Date(b.updatedAt) - new Date(a.updatedAt);
}

export function stackParents(prs) {
  const branchKey = (pr, ref) => `${pr.repository?.nameWithOwner || ""}#${ref}`;
  const byHead = new Map();
  for (const pr of prs) if (!byHead.has(branchKey(pr, pr.headRefName))) byHead.set(branchKey(pr, pr.headRefName), pr);
  const parents = new Map();
  for (const pr of prs) {
    const parent = byHead.get(branchKey(pr, pr.baseRefName));
    if (parent && parent !== pr) parents.set(prKey(pr), parent);
  }
  return parents;
}

// Board lanes: 0 Working (incl. drafts), 1 Waiting (on reviewer), 2 Ready (approved).
export function laneOf(pr) {
  if (pr.isDraft || isClosed(pr)) return 0;
  if (pr.reviewDecision === "APPROVED") return rollupState(pr) === "EXPECTED" || pr.mergeRestricted ? 1 : 2;
  if (awaitingReview(pr)) return 1;
  return 0;
}

// The server's step can trail a review you just submitted, so it counts only for the review it read.
function unaskedRereview(pr) {
  const step = serverSteps(pr).find((s) => s.kind === "re_review" && s.unasked);
  return !!step && (pr.viewerLatestReview?.submittedAt || "") <= (step.since || "");
}

export function reviewLaneOf(pr) {
  return awaitingYou(pr) || viewerReviewDismissed(pr) || unaskedRereview(pr) ? 0 : 1;
}

const FAILING_CONCLUSIONS = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

export const serverPr = (pr) => state.serverState?.prs?.[prKey(pr)] || null;

export const agentName = () => state.agent?.name || "your agent";

export const rollupState = (pr) => pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;

export function failingChecks(pr) {
  const nodes = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes || [];
  return nodes
    .filter((c) => c.__typename === "CheckRun" ? FAILING_CONCLUSIONS.has(c.conclusion) : c.state === "FAILURE" || c.state === "ERROR")
    .map((c) => ({ name: c.name || c.context || "check", url: c.detailsUrl || c.targetUrl }));
}

export const REVIEW_STATES = { approve: "APPROVED", APPROVE: "APPROVED", comment_unresolved: "COMMENTED",
  COMMENT: "COMMENTED", REQUEST_CHANGES: "CHANGES_REQUESTED" };

// Show a re-request right away, so the card moves to Waiting before GitHub's data catches up.
export function markRequested(pr, reviewers) {
  const added = (reviewers || []).filter((r) => !reviewRequested(pr, r)).map((r) => ({ requestedReviewer:
    r.startsWith("team:") ? { __typename: "Team", name: r.slice(5) } : { __typename: "User", login: r } }));
  pr.reviewRequests = { nodes: [...(pr.reviewRequests?.nodes || []), ...added] };
}

// Checks start again after a re-run or a pushed fix. Copied, not changed in place, so a failure can restore the server's copy.
export function markChecksRunning(pr) {
  const [head, ...rest] = pr.commits?.nodes || [];
  const rollup = head?.commit?.statusCheckRollup;
  if (!rollup) return;
  pr.commits = { ...pr.commits, nodes: [{ ...head, commit: { ...head.commit, statusCheckRollup: { ...rollup, state: "PENDING" } } }, ...rest] };
}

// Likewise for a review you just submitted, so the card moves to Review submitted.
export function markReviewed(pr, reviewState) {
  const key = prKey(pr);
  const review = { state: reviewState, submittedAt: new Date().toISOString(),
    commit: { oid: pr.headRefOid }, onBehalfOf: { nodes: [] } };
  let reviewed = state.reviewedPrs.find((p) => prKey(p) === key);
  if (!reviewed) state.reviewedPrs = [...state.reviewedPrs, (reviewed = { ...pr })];
  for (const copy of new Set([pr, reviewed])) {
    copy.reviewRequests = { nodes: (copy.reviewRequests?.nodes || [])
      .filter((n) => n.requestedReviewer?.login !== state.viewer) };
    copy.viewerLatestReview = review;
  }
  const cp = serverPr(pr);
  if (cp) {
    cp.ownerReview = false;
    cp.steps = (cp.steps || []).filter((s) => s.kind !== "review" && s.kind !== "re_review");
  }
}

// Likewise for a merge, so the card drops to Recently merged without waiting for a sync.
export function markMerged(pr) {
  const key = prKey(pr);
  const mergedAt = new Date().toISOString();
  const mine = state.prs.find((p) => prKey(p) === key);
  const reviewed = state.reviewedPrs.find((p) => prKey(p) === key);
  state.prs = state.prs.filter((p) => p !== mine);
  state.reviewedPrs = state.reviewedPrs.filter((p) => p !== reviewed);
  if (mine) state.merged = mergeMergedLists([{ ...mine, mergedAt }], state.merged);
  if (reviewed) state.reviewedMerged = mergeMergedLists([{ ...reviewed, mergedAt }], state.reviewedMerged);
}

// The server works out every next step; a merged or closed PR keeps only the replies you owe.
export function serverSteps(pr) {
  const steps = serverPr(pr)?.steps || [];
  return isClosed(pr) ? steps.filter((s) => s.approval || s.closed) : steps;
}

// A card gets one chip, only when there is a next step. The server decides every
// one, so a page without it shows none.
export function nextChip(pr) {
  const cp = serverPr(pr);
  if (isSnoozed(pr)) return { ...cp.chip, tone: "muted" };
  const chip = serverSteps(pr)[0];
  if (chip) return chip;
  if (cp?.chip?.kind === "snoozed") return null;
  if (cp?.chip?.kind === "nudge" || cp?.chip?.kind === "rerequest_mine") return { ...cp.chip, tone: "gold", optional: true };
  if (cp?.chip) return { ...cp.chip, tone: "muted" };
  return null;
}

export const needsYou = (pr) => {
  const chip = nextChip(pr);
  return !!chip && chip.tone !== "muted" && !chip.optional && !serverPr(pr)?.running;
};

const allPrs = () => [...state.prs, ...state.reviewedPrs, ...state.merged, ...state.reviewedMerged, ...state.mergedSearch.prs];

export const findPr = (key) => allPrs().find((pr) => prKey(pr) === key);

export const isReviewPr = (pr) => pr.author?.login !== state.viewer;

// When you last opened each PR, so the board can mark what moved since. "since" is the first
// load, so a new install starts with nothing marked. A stamp runs a minute ahead because an
// action you take bumps updatedAt a moment after you take it.
const SEEN_KEY = "ghpr.seen";
const SEEN_AHEAD_MS = 60_000;
const SEEN_KEEP_MS = 30 * 86_400_000;
let seen = null;

function seenStore() {
  if (seen) return seen;
  try { seen = JSON.parse(localStorage.getItem(SEEN_KEY) || "null"); } catch { /* unreadable: start over */ }
  if (!seen?.since || typeof seen.prs !== "object") {
    seen = { since: new Date().toISOString(), prs: {} };
    saveSeen();
  }
  return seen;
}

function saveSeen() {
  const cutoff = new Date(Date.now() - SEEN_KEEP_MS).toISOString();
  for (const [key, at] of Object.entries(seen.prs)) if (at < cutoff) delete seen.prs[key];
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* storage unavailable */ }
}

export function markSeen(pr) {
  if (!pr || pr.mergedAt) return;
  const store = seenStore();
  const key = prKey(pr);
  if (new Date(store.prs[key] || 0) > new Date()) return;
  store.prs[key] = new Date(Date.now() + SEEN_AHEAD_MS).toISOString();
  saveSeen();
}

// A PR of yours you've never opened counts as seen when you created it.
function seenAt(pr) {
  const store = seenStore();
  const created = pr.author?.login === state.viewer ? new Date(pr.createdAt).getTime() + SEEN_AHEAD_MS : 0;
  return store.prs[prKey(pr)] ? new Date(store.prs[prKey(pr)]).getTime() : Math.max(new Date(store.since).getTime(), created);
}

export function isUnseen(pr) {
  if (isClosed(pr) || !state.targetedLoaded) return false;
  return new Date(pr.updatedAt).getTime() > seenAt(pr);
}

// Machine accounts that act as bots are plain users to GitHub; their names give them away.
export const isBot = (author) => author?.__typename === "Bot" || /bot$/i.test(author?.login || "");
export const fromOthers = (author) => !!author?.login && author.login !== state.viewer && !isBot(author);

// Someone else commented, or reviewed with a note, since you last opened the PR.
export function hasUnreadComment(pr) {
  if (isClosed(pr) || !state.targetedLoaded) return false;
  const latest = [
    ...(pr.recentComments?.nodes || []).filter((c) => fromOthers(c.author)).map((c) => c.createdAt),
    ...(pr.latestReviews?.nodes || []).filter((r) => r.hasBody && fromOthers(r.author)).map((r) => r.submittedAt),
  ].filter(Boolean).sort().at(-1);
  return !!latest && new Date(latest).getTime() > seenAt(pr);
}

// A card whose PR changed in the server's latest push glows briefly, so a refresh shows what it brought.
const CHANGED_MS = 2500;
const signatures = new Map();
const changedUntil = new Map();

export function noteChanges() {
  const first = !signatures.size;
  for (const [key, cp] of Object.entries(state.serverState?.prs || {})) {
    const sig = JSON.stringify([cp.pr, cp.chip?.label, (cp.steps || []).map((s) => s.label),
      (cp.cards || []).map((c) => `${c.id}:${c.kind}`), cp.notice?.at]);
    if (!first && signatures.get(key) !== sig) changedUntil.set(key, Date.now() + CHANGED_MS);
    signatures.set(key, sig);
  }
}

// How far into its glow a card is, in ms, or -1 when it isn't glowing.
export function changedFor(pr) {
  const left = (changedUntil.get(prKey(pr)) || 0) - Date.now();
  return left > 0 ? CHANGED_MS - left : -1;
}

export function stageOf(pr) {
  if (pr.mergedAt) return "Merged";
  if (pr.state === "CLOSED") return "Closed";
  if (isReviewPr(pr)) return reviewLaneOf(pr) === 0 ? "To review" : "Review submitted";
  return pr.isDraft ? "Draft" : ["Working", "Waiting", "Ready"][laneOf(pr)];
}
