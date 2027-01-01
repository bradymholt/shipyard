// The board: lanes, cards, and Recently merged.
import { $, listBody, LS, narrowViewport, saveStoredSet, state, storedSet } from "./base.js";
import { AGENT_ICONS, agoSpan, busy, DEFAULT_AGENT_ICON, EMPTY_ICON, esc, fmtCode, ICONS, labelColors, LANE_CHEVRON, LAUNCH_ICON, showError, timeAgo } from "./html.js";
import { apiCall, apiJson, apiPost, getCurrentRepo, serverStatusHtml, worktreeFor } from "./server.js";
import { applyServerPrs, fetchMergedPage, githubProblem, MERGED_INITIAL, MERGED_MAX_PAGES_PER_CLICK, MERGED_SEARCHES, MERGED_STEP, mergeMergedLists, ownerType, prKey, viewTargets } from "./data.js";
import { agentName, awaitingReview, stackParents, ciOk, findPr, markMerged, markReviewed, serverSteps, isClosed, rollupState, serverPr, hasNewCommitsSinceReview, hasUnreadComment, changedFor, isReviewedMerge, isSnoozed, isUnseen, laneOf, markSeen, matchesFilter, needsYou, nextChip, reviewedMergedItems, reviewItem, reviewLaneOf, reviewRequestedForViewer, sortComparator } from "./prs.js";
import { insightsHtml, stackedPanels } from "./insights.js";
import { maybeShowWelcome } from "./welcome.js";
import { closeSidebar, openSidebar, PASS_LABELS, renderSidebar, sessionTarget, sidebarKey } from "./sidebar.js";

const laneEmptyText = (name, reviewBoard) => reviewBoard
  ? (name === "To review" ? "You're all caught up" : "Nothing reviewed yet")
  : ({ Working: "Nothing in progress", Waiting: "Nothing awaiting review", Ready: "Nothing ready to merge" }[name] || "Nothing here");

const avatarHtml = (login, avatarUrl) => avatarUrl
  ? `<img src="${esc(avatarUrl)}&s=48" alt="${esc(login)}">`
  : `<span class="team-avatar">${esc(login.slice(0, 2).toUpperCase())}</span>`;

function reviewerHtml(login, avatarUrl, stateClass, stateIcon, title) {
  return `<span class="reviewer" title="${esc(title)}">${avatarHtml(login, avatarUrl)}<span class="state-dot ${stateClass}">${stateIcon}</span></span>`;
}

function authorAvatar(pr) {
  const login = pr.author?.login || "ghost";
  return `<span class="reviewer" title="opened by ${esc(login)}">${avatarHtml(login, pr.author?.avatarUrl)}</span>`;
}

function buildReviewers(pr) {
  const parts = [];
  const reviewed = new Set();
  for (const r of pr.latestReviews?.nodes || []) {
    if (!r.author || r.author.login === pr.author?.login) continue;
    if (reviewed.has(r.author.login)) continue;
    reviewed.add(r.author.login);
    const map = {
      APPROVED: ["state-approved", ICONS.check, "approved"],
      CHANGES_REQUESTED: ["state-changes", ICONS.changes, "requested changes"],
      COMMENTED: ["state-commented", ICONS.comment, "commented"],
      DISMISSED: ["state-commented", ICONS.dot, "review dismissed"],
      PENDING: ["state-pending", ICONS.clock, "review pending"],
    };
    const [cls, icon, verb] = map[r.state] || map.COMMENTED;
    parts.push(reviewerHtml(r.author.login, r.author.avatarUrl, cls, icon, `${r.author.login} ${verb}`));
  }
  for (const req of pr.reviewRequests?.nodes || []) {
    const rr = req.requestedReviewer;
    if (!rr) continue;
    const login = rr.login || rr.name;
    if (!login || reviewed.has(login)) continue;
    parts.push(reviewerHtml(login, rr.avatarUrl, "state-pending", ICONS.clock, `${login} — review requested`));
  }
  return parts.join("");
}

function reviewBadge(pr) {
  if (pr.reviewDecision === "APPROVED")
    return `<span class="review-badge approved">${ICONS.check} Approved</span>`;
  if (pr.reviewDecision === "CHANGES_REQUESTED")
    return `<span class="review-badge changes">${ICONS.changes} Changes requested</span>`;
  return awaitingReview(pr)
    ? `<span class="review-badge pending">${ICONS.clock} Awaiting review</span>`
    : `<span class="review-badge none">Needs review</span>`;
}

function viewerReviewBadge(pr) {
  if (reviewRequestedForViewer(pr))
    return `<span class="review-badge pending">${ICONS.clock} Review requested</span>`;
  if (serverPr(pr)?.ownerReview)
    return `<span class="review-badge pending">${ICONS.clock} Needs your review</span>`;
  const reviewState = pr.viewerLatestReview?.state;
  if (reviewState === "DISMISSED")
    return `<span class="review-badge pending">${ICONS.dot} Your review was dismissed</span>`;
  if (reviewState === "APPROVED")
    return `<span class="review-badge approved">${ICONS.check} You approved</span>`;
  if (reviewState === "CHANGES_REQUESTED")
    return `<span class="review-badge changes">${ICONS.changes} You requested changes</span>`;
  if (reviewState === "COMMENTED")
    return `<span class="review-badge none">${ICONS.comment} You commented</span>`;
  return `<span class="review-badge none">Review submitted</span>`;
}

function reviewUpdateBadge(pr) {
  return hasNewCommitsSinceReview(pr)
    ? `<span class="review-badge pending">${ICONS.clock} Updated since your review</span>`
    : "";
}

function authorRepliedBadge(pr) {
  const comments = pr.recentComments?.nodes || [];
  const since = [pr.viewerLatestReview?.submittedAt,
    ...comments.filter((c) => c.author?.login === state.viewer).map((c) => c.createdAt)].filter(Boolean).sort().at(-1);
  const mine = (pr.reviewThreads?.nodes || [])
    .filter((t) => !t.isResolved && t.opener?.nodes?.[0]?.author?.login === state.viewer);
  const replied = mine.filter((t) => {
    const last = t.comments?.nodes?.[0];
    return last?.author?.login === pr.author?.login && (!since || !last.createdAt || last.createdAt > since);
  }).length;
  const commented = !!since && comments.some((c) => c.author?.login === pr.author?.login && c.createdAt > since);
  if (!replied && !commented) return "";
  const count = replied && replied < mine.length ? ` · ${replied} of ${mine.length}` : "";
  const title = [replied && `${pr.author.login} replied last on ${replied} of your ${mine.length} open thread${mine.length === 1 ? "" : "s"}`,
    commented && `${pr.author.login} commented after your review`].filter(Boolean).join("; ");
  return `<span class="review-badge pending" title="${esc(title)}">${ICONS.comment} Author replied${count}</span>`;
}

function pendingReviewBadge(pr) {
  const pending = (pr.pendingReviews?.nodes || []).some((review) => review.author?.login === state.viewer);
  return pending
    ? `<span class="review-badge none" title="You have an unsubmitted review on GitHub">${ICONS.comment} Review in progress</span>`
    : "";
}

const CI_STATES = {
  SUCCESS: ["success", ICONS.check, "Checks passing"],
  FAILURE: ["failure", ICONS.x, "Checks failing"],
  ERROR: ["failure", ICONS.x, "Checks errored"],
  PENDING: ["pending", ICONS.dot, "Checks running"],
  EXPECTED: ["pending", ICONS.dot, "Waiting on required checks"],
};

export const ciLook = (rollup) => CI_STATES[rollup] || CI_STATES.PENDING;

export function ciHtml(pr) {
  const s = rollupState(pr);
  if (!s) return "";
  const [cls, icon, title] = ciLook(s);
  return `<span class="ci ${cls}" title="${title}">${icon}</span>`;
}

const launchTarget = (checkout) => state.launcher.target === "workspace"
  ? (checkout.workspace || checkout.path)
  : checkout.path;

const encodePath = (path) => String(path).split("/").map(encodeURIComponent).join("/");
const launcherUrl = (target) => state.launcher.url.replaceAll("{path}", encodePath(target));
export const agentUrl = (path, sessionId) => state.agent.url
  .replaceAll("{session}", encodeURIComponent(sessionId))
  .replaceAll("{path}", encodePath(path));

export async function openInApp(target) {
  if (state.launcher.mode === "url") {
    window.location.href = launcherUrl(target);
    return;
  }
  try {
    await apiJson(await apiPost(`open-app?path=${encodeURIComponent(target)}`));
  } catch (err) {
    showError(err.message);
  }
}

export async function openAgent(path, session) {
  try {
    await apiJson(await apiPost(`open-agent?path=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ""}`));
  } catch (err) {
    showError(err.message);
  }
}

function agentButton(pr) {
  const agent = state.agent;
  const checkout = sessionTarget(pr);
  if (!agent || !checkout) return "";
  const icon = AGENT_ICONS[agent.sessions] || DEFAULT_AGENT_ICON;
  const title = `Open the PR session in ${agent.name} (last active ${timeAgo(checkout.session.updated * 1000)})`;
  if (agent.mode === "command") {
    return `<button class="wt-link wt-agent" data-path="${esc(checkout.path)}" data-session="${esc(checkout.session.id)}" title="${esc(title)}">${icon}</button>`;
  }
  return `<a class="wt-link wt-agent" href="${esc(agentUrl(checkout.path, checkout.session.id))}" title="${esc(title)}">${icon}</a>`;
}

export function openCheckoutButton(wt, label = "") {
  const target = launchTarget(wt);
  const inner = label ? `${LAUNCH_ICON}<span>${esc(label)}</span>` : LAUNCH_ICON;
  const mod = wt.main ? " current" : " worktree";  // green for main clone, purple for a worktree
  const appName = state.launcher.name || "configured app";
  const title = wt.main
    ? `This branch is checked out in your main repo — open it in ${appName}`
    : `This branch is checked out in a worktree — open it in ${appName}`;
  return state.launcher.mode === "command"
    ? `<button class="wt-link wt-open${mod}" data-target="${esc(target)}" title="${esc(title)}">${inner}</button>`
    : `<a class="wt-link${mod}" href="${esc(launcherUrl(target))}" title="${esc(title)}">${inner}</a>`;
}

// A merged PR's branch may still be checked out locally, with a session worth
// returning to for follow-up ideas left in review. Offer only what already exists:
// no checking out or moving a branch that's done.
function mergedWorktreeLinks(pr) {
  const wt = worktreeFor(pr);
  const local = wt ? `${agentButton(pr)}${openCheckoutButton(wt)}` : "";
  return local && `<div class="card-icons"><span class="wt-links">${local}</span></div>`;
}

function worktreeLinks(pr) {
  // A single "Open" control; where it opens (and how it
  // looks) depends on where the branch is checked out.
  const repoName = pr.repository?.nameWithOwner || "";
  const repo = esc(repoName);
  const branch = esc(pr.headRefName);
  const wt = worktreeFor(pr);

  // Already checked out somewhere → open that checkout directly. Green marks the
  // one that's the main repo's current branch.
  if (wt) {
    return `<span class="wt-links">${agentButton(pr)}${openCheckoutButton(wt)}</span>`;
  }

  // A review worktree is detached, so it has no branch entry among the pushed worktrees.
  const cp = serverPr(pr);
  if (cp?.path) {
    return `<span class="wt-links">${agentButton(pr)}${openCheckoutButton({ path: cp.path, workspace: null, main: false })}</span>`;
  }

  // Not checked out anywhere → open by checking the branch out in the main repo
  // (blocked if the main repo has uncommitted changes).
  const mainWt = Object.values(state.worktrees).find((w) => w.repo === repoName && w.main);
  const mainOn = mainWt && mainWt.branch ? ` (on ${mainWt.branch})` : "";
  const mainBtn = mainWt && mainWt.dirty
    ? `<button class="wt-link wt-main blocked" disabled title="${esc(`Can't check out here — your main clone${mainOn} has uncommitted changes. Commit or stash them there first.`)}">${LAUNCH_ICON}</button>`
    : `<button class="wt-link wt-main" data-repo="${repo}" data-branch="${branch}" title="Check out in your main clone and open in ${esc(state.launcher.name)}">${LAUNCH_ICON}</button>`;
  return `<span class="wt-links">${mainBtn}${agentButton(pr)}</span>`;
}

// Where the owner/repo link goes: on My PRs, your authored PRs; on Reviews, the
// repo's review queue scoped to the PR's column (still waiting on you vs. reviewed).
// Merged items (from Recently merged) carry mergedAt, so scope those to is:closed —
// they're no longer open and wouldn't show under the open filter.
// A dismissed review lands in To review but has no matching search qualifier, so it
// falls back to reviewed-by:@me — the one list GitHub will actually return it in.
function repoPullsUrl(pr) {
  const base = `https://github.com/${pr.repository?.nameWithOwner || ""}/pulls`;
  const openState = pr.mergedAt ? "is:closed" : "is:open";
  if (state.filter === "review") {
    const who = !pr.mergedAt && reviewRequestedForViewer(pr) ? "user-review-requested:@me" : "reviewed-by:@me";
    return `${base}?q=${encodeURIComponent(`${openState} is:pr ${who}`)}`;
  }
  if (pr.mergedAt) return `${base}?q=${encodeURIComponent(`is:pr is:closed author:${state.viewer || "@me"}`)}`;
  return state.viewer ? `${base}/${state.viewer}` : base;
}

function repoPrefix(pr, bold = false) {
  const repoName = pr.repository?.nameWithOwner;
  if (!repoName || repoName === getCurrentRepo()) return "";
  const name = bold ? `<strong>${esc(repoName)}</strong>` : esc(repoName);
  return `<a href="${esc(repoPullsUrl(pr))}" target="_blank" rel="noopener">${name}</a> `;
}

function mergedCard(pr) {
  return `
    <div class="${cardClasses(pr, "merged")}" data-key="${esc(prKey(pr))}" tabindex="0"${glowAttr(pr)}>
      <div class="card-title"><span class="pr-icon merged">${ICONS.merged}</span><a href="${esc(pr.url)}" target="_blank" rel="noopener">${fmtCode(pr.title)}</a></div>
      <div class="card-meta">${repoPrefix(pr, true)}<span class="pr-num">#${pr.number}</span> ${pr.mergedAt ? "merged" : "closed"} ${agoSpan(pr.mergedAt || pr.closedAt)} ${pr.author?.login !== state.viewer ? authorRepliedBadge(pr) : ""}</div>
      ${mergedWorktreeLinks(pr)}
      ${nextRowHtml(pr)}
    </div>`;
}

function toggleStored(set, name, key) {
  if (!set.delete(key)) set.add(key);
  saveStoredSet(name, set);
  render();
}

const collapsedLanes = storedSet("ghpr.collapsedLanes");
const toggleLane = (key) => toggleStored(collapsedLanes, "ghpr.collapsedLanes", key);
const openSnoozed = storedSet("ghpr.openSnoozed");
const toggleSnoozed = (key) => toggleStored(openSnoozed, "ghpr.openSnoozed", key);

const mergedKind = () => (state.filter === "review" ? "review" : "mine");

const mergedItems = () => (mergedKind() === "review" ? reviewedMergedItems() : state.merged);

const mergedHasMore = () => state[MERGED_SEARCHES[mergedKind()].cursorKey] !== null;

const isSearching = () => !!state.search;

const mergedSearchKey = () => JSON.stringify([mergedKind(), getCurrentRepo(), state.search]);

// GitHub qualifiers like repo: only mean something to the merged search.
function matchesSearch(pr) {
  const words = state.search.toLowerCase().split(" ").filter((w) => w && !w.includes(":"));
  if (!words.length) return true;
  const text = [pr.title, `#${pr.number}`, pr.repository?.nameWithOwner, pr.headRefName, pr.author?.login]
    .join(" ").toLowerCase();
  return words.every((w) => text.includes(w));
}

const mergedSearchItems = () => (mergedKind() === "review"
  ? state.mergedSearch.prs.filter(isReviewedMerge) : state.mergedSearch.prs);

// A result that arrives after the kind, view, or text changed is for a search no longer showing.
async function searchMerged(more = false) {
  const s = state.mergedSearch;
  if (more && s.loading) return;
  const key = mergedSearchKey();
  if (!more) Object.assign(s, { key, prs: [], after: null, error: "" });
  s.loading = true;
  try {
    const { prs, after } = await fetchMergedPage(mergedKind(), more ? s.after : null, state.search);
    if (s.key !== key) return;
    s.prs = mergeMergedLists(s.prs, prs);
    s.after = after;
  } catch (err) {
    if (s.key === key) s.error = err.message;
  } finally {
    if (s.key === key) { s.loading = false; render(); }
  }
}

function mergedSearchSection() {
  const s = state.mergedSearch;
  const items = mergedSearchItems();
  let out = items.map(mergedCard).join("");
  if (!s.loading && !items.length) {
    out += `<div class="merged-none">${esc(s.error ? `Search failed: ${s.error}` : "No merged pull requests match.")}</div>`;
  }
  const action = s.loading ? `<button type="button" class="merged-more" disabled>Searching…</button>`
    : s.after ? `<button type="button" class="merged-more" data-merged="more">Show more</button>` : "";
  if (action) out += `<div class="merged-actions">${action}</div>`;
  return out;
}

function mergedSection(items, renderItem) {
  const shown = items.slice(0, MERGED_INITIAL + state.mergedExtra);
  let out = shown.map(renderItem).join("");
  const actions = state.mergedLoading
    ? `<button type="button" class="merged-more" disabled>Loading…</button>`
    : (items.length > shown.length || mergedHasMore()
        ? `<button type="button" class="merged-more" data-merged="more">Show more</button>` : "")
      + (state.mergedExtra > 0
        ? `<button type="button" class="merged-more" data-merged="less">Show less</button>` : "");
  if (actions) out += `<div class="merged-actions">${actions}</div>`;
  return out;
}

// Reveal another batch, walking the search further back when the local list runs dry.
async function revealMoreMerged() {
  state.mergedExtra += MERGED_STEP;
  const kind = mergedKind();
  const { cursorKey } = MERGED_SEARCHES[kind];
  const want = MERGED_INITIAL + state.mergedExtra;
  if (mergedItems().length >= want || state[cursorKey] === null || state.mergedLoading) { render(); return; }
  state.mergedLoading = true;
  render();
  try {
    for (let page = 0; page < MERGED_MAX_PAGES_PER_CLICK; page++) {
      const { prs, after } = await fetchMergedPage(kind, state[cursorKey] || null);
      state.mergedHistory[kind] = mergeMergedLists(state.mergedHistory[kind], prs);
      state[cursorKey] = after;
      applyServerPrs();
      if (!after || mergedItems().length >= want) break;
    }
  } catch (err) {
    showError(err.message, "Couldn't load more merged PRs");
  } finally {
    state.mergedLoading = false;
    render();
  }
}

function autoMergeChip(pr) {
  const on = !!pr.autoMergeRequest;
  if (on && !pr.viewerCanDisableAutoMerge)
    return `<span class="am-toggle on" title="Auto-merge is on">${ICONS.check} Auto-merge</span>`;
  if (!on && !pr.viewerCanEnableAutoMerge) return "";
  return on
    ? `<button class="am-toggle on" data-pr="${esc(pr.id)}" data-action="disable" title="Auto-merge is on. Click to disable.">${ICONS.check} Auto-merge</button>`
    : `<button class="am-toggle off" data-pr="${esc(pr.id)}" data-action="enable" title="Auto-merge is off. Click to enable.">Auto-merge</button>`;
}

function prCard(pr, parent, showAutoMerge = false, reviewMode = false) {
  if (isClosed(pr)) return mergedCard(pr);
  const basedOn = parent
    ? `<a class="card-stack" href="${esc(parent.url)}" target="_blank" rel="noopener" title="Stacked on #${parent.number}">↳ #${parent.number}</a>`
    : "";
  const unread = hasUnreadComment(pr);
  const comments = pr.comments.totalCount || unread
    ? `<span class="comments${unread ? " unread" : ""}" title="${pr.comments.totalCount} comments${unread ? ", new since you last looked" : ""}">${ICONS.comment}${pr.comments.totalCount || ""}</span>`
    : "";
  const draft = pr.isDraft && reviewMode ? '<span class="draft-pill">Draft</span>' : "";
  const labels = (pr.labels?.nodes || [])
    .map((l) => `<span class="label-pill" style="${labelColors(l.color)}">${esc(l.name)}</span>`)
    .join("");
  const chip = nextRowHtml(pr);
  // The Next row names the next step for changes requested or approved-but-red, so the
  // state badge would only repeat it. Once review is re-requested, the PR is waiting on
  // the reviewer: "Changes requested" would read as yours to act on, and "Approved" as done.
  const waitingOnReview = awaitingReview(pr);
  const nextKind = nextChip(pr)?.kind;
  const badge = reviewMode
    ? nextKind === "review" || nextKind === "re_review" ? "" : viewerReviewBadge(pr)
    : !chip && !waitingOnReview && (pr.reviewDecision === "CHANGES_REQUESTED" ||
        (pr.reviewDecision === "APPROVED" && !ciOk(pr)))
      ? reviewBadge(pr)
      : "";
  const reviewUpdate = reviewMode ? reviewUpdateBadge(pr) : "";
  const size = reviewMode && pr.additions != null
    ? ` · <span class="f-add">+${pr.additions}</span> <span class="f-del">−${pr.deletions}</span>` : "";
  const authorReplied = reviewMode && reviewLaneOf(pr) === 1 ? authorRepliedBadge(pr) : "";
  const pendingReview = reviewMode && reviewLaneOf(pr) === 0 ? pendingReviewBadge(pr) : "";
  const unseen = isUnseen(pr) && sidebarKey !== prKey(pr)
    ? '<span class="new-dot" title="Updated since you last opened it"></span>' : "";
  return `
    <div class="${cardClasses(pr, pr.isDraft ? "draft" : "")}" data-key="${esc(prKey(pr))}" tabindex="0"${glowAttr(pr)}>
      <div class="card-title">${unseen}<a href="${esc(pr.url)}" target="_blank" rel="noopener">${fmtCode(pr.title)}</a>${draft}${labels}</div>
      <div class="card-meta">${repoPrefix(pr)}<span class="pr-num">#${pr.number}</span> by ${esc(pr.author?.login || "ghost")} · ${agoSpan(pr.updatedAt)}${size}</div>
      <div class="card-icons">
        ${ciHtml(pr)}
        ${comments}
        <span class="reviewers">${reviewMode ? authorAvatar(pr) : buildReviewers(pr)}</span>
        ${badge}
        ${reviewUpdate}
        ${authorReplied}
        ${pendingReview}
        ${basedOn}
        ${showAutoMerge ? autoMergeChip(pr) : ""}
        ${worktreeLinks(pr)}
      </div>
      ${noticeHtml(pr)}
      ${chip}
    </div>`;
}

// What failed or was cancelled in the background, which no next step would explain.
function noticeHtml(pr) {
  const notice = serverPr(pr)?.notice;
  return notice
    ? `<div class="card-notice" title="${esc(notice.text)}">${esc(notice.text)} · ${agoSpan(notice.at)}</div>` : "";
}

const batchCard = (pr) => (serverPr(pr)?.cards || []).find((c) => c.batch);
const workflowStep = (pr) => serverSteps(pr).find((s) => s.kind === "approve_workflows");

// Next steps that are safe to take on several PRs at once: no input, nothing posted
// you haven't read. A PR joins the first kind it fits; a group needs two.
const BATCHES = {
  approve: {
    fits: batchCard,
    title: "Ready to approve",
    note: () => `<span class="batch-note" title="Pre-reviewed as approve with high confidence and no comments, checks passing, and unchanged since">High confidence · no comments · checks passing</span>`,
    button: (n) => `Approve ${n}`,
    after: () => "No review text is posted",
    rowNote: (pr) => batchCard(pr)?.proposals?.[0]?.reason || "",
    settle: (pr, cp) => {
      cp.cards = (cp.cards || []).filter((c) => !c.batch);
      markReviewed(pr, "APPROVED");
    },
    run: async (prs) => {
      const cards = new Map(prs.map((pr) => [batchCard(pr).id, prKey(pr)]));
      const { results } = await apiCall("api/batch-approve", { cards: [...cards.keys()] });
      return Object.entries(results).filter(([, r]) => !r.ok).map(([id, r]) => `${cards.get(Number(id))}: ${r.error}`);
    },
    failed: "Some weren't approved",
  },
  workflows: {
    fits: workflowStep,
    title: "Approve workflows",
    note: () => `<span class="batch-note" title="GitHub waits for a maintainer before running a fork's workflows">Fork PRs waiting on you to run CI</span>`,
    button: (n) => `Approve workflows for ${n}`,
    after: () => "Runs each author's code in CI",
    rowNote: (pr) => [...new Set((workflowStep(pr)?.runs || []).map((r) => r.name).filter(Boolean))].join(", "),
    settle: (pr, cp) => { cp.steps = (cp.steps || []).filter((s) => s.kind !== "approve_workflows"); },
    run: async (prs) => {
      const outcomes = await Promise.allSettled(prs.map((pr) =>
        apiCall(`api/pr-action?key=${encodeURIComponent(prKey(pr))}&action=approve_workflows`, { payload: { runs: workflowStep(pr).runs.map((r) => r.id) } })));
      return outcomes.map((o, i) => o.status === "rejected" ? `${prKey(prs[i])}: ${o.reason.message}` : null).filter(Boolean);
    },
    failed: "Some workflows weren't approved",
  },
  merge: {
    fits: (pr) => serverPr(pr)?.batchMerge,
    title: "Ready to merge",
    note: () => `<span class="batch-note" title="You approved the current commit, checks passing, and nothing blocks the merge">Approved at the latest commit · checks passing</span>`,
    button: (n) => `Merge ${n}`,
    after: () => "One at a time; a conflict stops only that one",
    rowNote: () => "",
    settle: (pr) => markMerged(pr),
    run: async (prs) => {
      const { results } = await apiCall("api/batch-merge", { keys: prs.map(prKey) });
      return Object.entries(results).filter(([, r]) => !r.ok).map(([key, r]) => `${key}: ${r.error}`);
    },
    failed: "Some weren't merged",
  },
};

const batchSkipped = new Set();  // PR keys unchecked in a batch group
let batchGroups = [];

function laneBatchGroups(prs) {
  const byKind = new Map();
  for (const pr of prs) {
    const kind = Object.keys(BATCHES).find((k) => BATCHES[k].fits(pr));
    if (!kind) continue;
    if (!byKind.has(kind)) byKind.set(kind, { kind, prs: [] });
    byKind.get(kind).prs.push(pr);
  }
  const groups = [...byKind.values()].filter((g) => g.prs.length > 1);
  for (const group of groups) group.index = batchGroups.push(group) - 1;
  return groups;
}

function batchGroupHtml(group) {
  const batch = BATCHES[group.kind];
  const picked = group.prs.filter((pr) => !batchSkipped.has(prKey(pr))).length;
  const rows = group.prs.map((pr) => {
    const key = prKey(pr);
    const note = batch.rowNote(pr);
    return `
      <div class="${cardClasses(pr, "batch-row")}" data-key="${esc(key)}" tabindex="0">
        <input type="checkbox" class="batch-pick" data-batch-key="${esc(key)}" aria-label="Include #${pr.number}"${batchSkipped.has(key) ? "" : " checked"}>
        <div class="batch-body">
          <div class="card-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">${fmtCode(pr.title)}</a></div>
          <div class="card-meta">${repoPrefix(pr)}<span class="pr-num">#${pr.number}</span> by ${esc(pr.author?.login || "ghost")}${note ? ` · ${fmtCode(note)}` : ""}</div>
          ${noticeHtml(pr)}
        </div>
      </div>`;
  }).join("");
  return `
    <div class="batch-group">
      <div class="batch-head"><span class="batch-title">${batch.title}</span>${batch.note()}</div>
      ${rows}
      <div class="batch-actions"><button type="button" class="batch-run" data-batch-group="${group.index}"${picked ? "" : " disabled"}>${batch.button(picked)}</button><span class="batch-note">${batch.after()}</span></div>
    </div>`;
}

async function runBatch(group) {
  const batch = BATCHES[group.kind];
  const picked = group.prs.filter((pr) => !batchSkipped.has(prKey(pr)));
  const keys = picked.map(prKey);
  const edit = () => {
    for (const key of keys) {
      const pr = findPr(key);
      const cp = pr && serverPr(pr);
      if (cp) batch.settle(pr, cp);
    }
  };
  const sent = batch.run(picked);  // reads each PR's step before the edit drops it
  edit();
  state.inFlightEdits.add(edit);
  render();
  let failed;
  try {
    failed = await sent;
  } catch (err) {
    failed = [err.message];
  }
  state.inFlightEdits.delete(edit);
  for (const key of keys) batchSkipped.delete(key);
  applyServerPrs();
  render();
  if (failed.length) showError(failed.join("\n"), batch.failed);
}

function sizeSortSelect() {
  const sel = $("#sort-select");
  const opt = sel.options[sel.selectedIndex];
  if (!opt) return;
  const cs = getComputedStyle(sel);
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;white-space:nowrap";
  probe.style.fontSize = cs.fontSize;
  probe.style.fontFamily = cs.fontFamily;
  probe.style.fontWeight = cs.fontWeight;
  probe.textContent = opt.textContent;
  document.body.appendChild(probe);
  // border-box: width must cover text + the element's own padding and border
  // (both scale with the rem base), plus a hair of slack for the caret.
  const chrome = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight)
    + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth) + 2;
  sel.style.width = probe.offsetWidth + chrome + "px";
  probe.remove();
}

const LOADING_HTML = '<div class="loading"><div class="spinner"></div>Loading pull requests…</div>';

function setTabCount(el, n, what) {
  el.textContent = n || "";
  el.classList.toggle("hidden", n === 0);
  el.title = n ? `${n} pull request${n === 1 ? " needs" : "s need"} ${what}` : "";
}

export function render() {
  renderBoard();
  renderSidebar();
  maybeShowWelcome();
}

function renderBoard() {
  $("#server-status").innerHTML = serverStatusHtml();

  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.filter === state.filter));
  const reviewSet = [...new Map([...state.prs, ...state.reviewedPrs].map((pr) =>
    [prKey(pr), pr]
  )).values()];
  const stepsFor = (prs) => prs.filter(needsYou).length;
  const mineCount = stepsFor(state.prs.filter((pr) => pr.author?.login === state.viewer));
  setTabCount($("#count-mine"), mineCount, "your attention");
  const reviewCount = stepsFor(reviewSet.filter(reviewItem));
  setTabCount($("#count-review"), reviewCount, "your review");
  const attention = mineCount + reviewCount;
  document.title = attention ? `Shipyard (${attention})` : "Shipyard";
  $("#sort-select").classList.toggle("hidden", state.filter === "insights");
  $("#search").classList.toggle("hidden", state.filter === "insights");
  $("#search").classList.toggle("filtering", isSearching());
  $("#search-banner").classList.toggle("hidden", !isSearching() || state.filter === "insights");
  $("#search-banner-text").innerHTML = isSearching() ? `Filtered to pull requests matching <strong>“${esc(state.search)}”</strong>` : "";
  if (state.filter === "insights") {
    $("#list-title").innerHTML = `Insights · ${targetLinkHtml()}`;
    listBody.innerHTML = state.targetedLoaded ? insightsHtml(render)
      : githubProblem() ? loadErrorHtml() : LOADING_HTML;
    return;
  }
  const reviewBoard = state.filter === "review";
  const dataset = reviewBoard ? reviewSet : state.prs;
  $("#sort-select").value = state.sort;
  sizeSortSelect();  // a native select sizes to its widest option; shrink to the selected one so the caret hugs the text

  const parents = stackParents(dataset);
  const onBoard = dataset.filter(reviewBoard ? reviewItem : matchesFilter);
  const matches = onBoard.filter(matchesSearch);
  const count = matches.length;
  const laneItems = reviewBoard ? [[], []] : [[], [], []];
  for (const pr of matches) laneItems[reviewBoard ? reviewLaneOf(pr) : laneOf(pr)].push(pr);
  const defs = reviewBoard
    ? [["To review", "yellow"], ["Review submitted", "green"]]
    : [["Working", "blue"], ["Waiting", "yellow"], ["Ready", "green"]];
  const searching = isSearching();
  if (searching && state.mergedSearch.key !== mergedSearchKey()) searchMerged();
  const recentMerged = searching ? mergedSearchItems() : mergedItems();
  batchGroups = [];
  let html = `<div class="board${reviewBoard ? " two-lane" : ""}">` + defs.map(([name, color], i) => {
    const inLane = laneItems[i];
    const groups = laneBatchGroups(inLane.filter((pr) => !isSnoozed(pr) && !pr.isDraft));
    const batched = new Set(groups.flatMap((g) => g.prs.map(prKey)));
    const laneKeys = new Set(inLane.map(prKey));
    const kids = new Map();
    const roots = [];
    for (const pr of inLane) {
      const parent = parents.get(prKey(pr));
      if (parent && laneKeys.has(prKey(parent)) && isSnoozed(parent) === isSnoozed(pr)) {
        if (!kids.has(prKey(parent))) kids.set(prKey(parent), []);
        kids.get(prKey(parent)).push(pr);
      } else {
        roots.push(pr);
      }
    }
    roots.sort(sortComparator());
    const seen = new Set();
    const renderCardTree = (pr, depth) => {
      if (seen.has(prKey(pr))) return "";
      seen.add(prKey(pr));
      const parent = parents.get(prKey(pr));
      const chipParent = parent && !laneKeys.has(prKey(parent)) ? parent : null;
      const showAutoMerge = !reviewBoard && i >= 1;
      let out = depth === 0
        ? prCard(pr, chipParent, showAutoMerge, reviewBoard)
        : `<div class="card-nest" style="margin-left: ${(depth - 1) * 14 / 16}rem"><span class="stack-elbow" title="Stacked PR"></span>${prCard(pr, chipParent, showAutoMerge, reviewBoard)}</div>`;
      for (const kid of kids.get(prKey(pr)) || []) out += renderCardTree(kid, depth + 1);
      return out;
    };
    // Non-drafts first; group drafts at the bottom under a labeled divider (Working lane).
    const renderGroup = (keep) => {
      let out = roots.filter(keep).map((r) => renderCardTree(r, 0)).join("");
      for (const pr of inLane) if (keep(pr) && !seen.has(prKey(pr))) out += renderCardTree(pr, 0);
      return out;
    };
    let laneHtml = groups.map(batchGroupHtml).join("");
    laneHtml += renderGroup((p) => !p.isDraft && !isSnoozed(p) && !batched.has(prKey(p)));
    const draftHtml = renderGroup((p) => p.isDraft && !isSnoozed(p));
    if (draftHtml) laneHtml += '<div class="drafts-divider"></div>' + draftHtml;
    const laneKey = `${reviewBoard ? "review" : "mine"}:${name}`;
    const snoozedCount = inLane.filter(isSnoozed).length;
    if (snoozedCount) {
      const open = openSnoozed.has(laneKey);
      laneHtml += `<button type="button" class="snoozed-toggle" aria-expanded="${open}" data-snoozed-lane="${esc(laneKey)}"><span>${snoozedCount} snoozed${LANE_CHEVRON}</span></button>`;
      if (open) laneHtml += renderGroup(isSnoozed);
    }
    if (i === (reviewBoard ? 1 : 2) && searching) {
      laneHtml += '<div class="merged-divider search"></div>' + mergedSearchSection();
    } else if (i === (reviewBoard ? 1 : 2) && recentMerged.length) {
      laneHtml += '<div class="merged-divider"></div>' + mergedSection(recentMerged, mergedCard);
    }
    const needs = stepsFor(inLane);
    const laneCount = `<span class="lane-count">${needs
      ? `<span class="lane-needs">${needs}${needs < inLane.length ? ` of ${inLane.length}` : ""} need${needs === 1 ? "s" : ""} you</span>`
      : inLane.length}</span>`;
    const collapsible = narrowViewport.matches;
    const collapsed = collapsible && collapsedLanes.has(laneKey);
    const header = collapsible
      ? `<div class="lane-header" role="button" tabindex="0" aria-expanded="${!collapsed}" data-lane="${esc(laneKey)}"><span class="lane-dot ${color}"></span>${name}${laneCount}<span class="lane-chevron">${LANE_CHEVRON}</span></div>`
      : `<div class="lane-header"><span class="lane-dot ${color}"></span>${name}${laneCount}</div>`;
    return `
    <div class="lane${collapsed ? " collapsed" : ""}">
      ${header}
      ${laneHtml || `<div class="lane-empty">${EMPTY_ICON}<span>${searching ? "No matches" : laneEmptyText(name, reviewBoard)}</span></div>`}
    </div>`;
  }).join("") + "</div>";
  if (!count && !recentMerged.length && !searching) html = "";
  const targetLink = targetLinkHtml();

  // Until the server's first poll, show the spinner (or why it failed) rather than
  // the empty "No pull requests match." message.
  if (!state.targetedLoaded) {
    $("#list-title").innerHTML = `Pull requests · ${targetLink}`;
    listBody.innerHTML = githubProblem()
      ? loadErrorHtml()
      : LOADING_HTML;
    return;
  }
  const needs = reviewBoard ? reviewCount : mineCount;
  const noun = (n) => `${reviewBoard ? "review" : "pull request"}${n === 1 ? "" : "s"}`;
  const titleLabel = isSearching()
    ? `${count} of ${onBoard.length} ${noun(onBoard.length)} match${onBoard.length === 1 ? "es" : ""}`
    : `${count} ${noun(count)}` + (needs ? `, ${needs} need${needs === 1 ? "s" : ""} you` : "");
  $("#list-title").innerHTML = `${titleLabel} · ${targetLink}`;
  const focused = document.activeElement?.matches?.(".card[data-key]") ? document.activeElement.dataset.key : null;
  listBody.innerHTML = html || `<div class="empty">${EMPTY_ICON}<span>No pull requests match.</span></div>`;
  if (focused) cardEl(focused)?.focus({ preventScroll: true });
}

const cardEl = (key) => listBody.querySelector(`.card[data-key="${CSS.escape(key)}"]`);

function targetLinkHtml() {
  return getCurrentRepo() ? viewTargets(getCurrentRepo()).map((target) => {
    const targetUrl = target.includes("/") ? `https://github.com/${esc(target)}/pulls`
      : ownerType(target) === "org" ? `https://github.com/orgs/${esc(target)}/repositories`
      : ownerType(target) === "user" ? `https://github.com/${esc(target)}?tab=repositories`
      : `https://github.com/${esc(target)}`;
    return `<a href="${targetUrl}" target="_blank" rel="noopener">${esc(target)}</a>`;
  }).join(", ") : "everything you're involved in";
}

function loadErrorHtml() {
  return `<div class="error-box">${esc(githubProblem())}</div>`;
}

const togglesInFlight = new Set();

listBody.addEventListener("click", async (e) => {
  const chip = e.target.closest("button.next-row");
  if (chip) { openSidebar(chip.dataset.open); return; }
  const pick = e.target.closest("input.batch-pick");
  if (pick) {
    if (!batchSkipped.delete(pick.dataset.batchKey)) batchSkipped.add(pick.dataset.batchKey);
    render();
    return;
  }
  const batchBtn = e.target.closest("button.batch-run");
  if (batchBtn) { runBatch(batchGroups[batchBtn.dataset.batchGroup]); return; }
  // A click anywhere on a card that isn't a link or control opens its sidebar.
  const card = e.target.closest(".card[data-key]");
  if (card && !e.target.closest("a, button, input, select, textarea")) {
    if (sidebarKey === card.dataset.key) closeSidebar(); else openSidebar(card.dataset.key);
    return;
  }
  const laneHeader = e.target.closest(".lane-header[data-lane]");
  if (laneHeader) { toggleLane(laneHeader.dataset.lane); return; }
  const snoozedToggle = e.target.closest("button.snoozed-toggle");
  if (snoozedToggle) { toggleSnoozed(snoozedToggle.dataset.snoozedLane); return; }
  const mergedMore = e.target.closest("button.merged-more");
  if (mergedMore) {
    if (mergedMore.dataset.merged === "less") { state.mergedExtra = 0; render(); }
    else if (isSearching()) { searchMerged(true); render(); }
    else revealMoreMerged();
    return;
  }

  const openBtn = e.target.closest("button.wt-open");
  if (openBtn) {
    openBtn.disabled = true;
    try {
      await openInApp(openBtn.dataset.target);
    } finally {
      openBtn.disabled = false;
    }
    return;
  }


  const agentBtn = e.target.closest("button.wt-agent");
  if (agentBtn) {
    agentBtn.disabled = true;
    try {
      await openAgent(agentBtn.dataset.path, agentBtn.dataset.session);
    } finally {
      agentBtn.disabled = false;
    }
    return;
  }

  const mainBtn = e.target.closest("button.wt-main");
  if (mainBtn) {
    return busy(mainBtn, async () => {
      const data = await apiJson(await apiPost(`open-in-main?repo=${encodeURIComponent(mainBtn.dataset.repo)}&branch=${encodeURIComponent(mainBtn.dataset.branch)}`));
      await openInApp(launchTarget(data));
    }, "Can't open in main clone");
  }

  const toggle = e.target.closest("button.am-toggle");
  const togglePr = toggle && state.prs.find((p) => p.id === toggle.dataset.pr);
  if (!togglePr) return;
  const action = toggle.dataset.action === "enable" ? "enable_auto_merge" : "disable_auto_merge";
  if (togglesInFlight.has(togglePr.id)) return;
  togglesInFlight.add(togglePr.id);
  const key = prKey(togglePr);
  const enabledAt = new Date().toISOString();
  // Show the change now; a refusal puts back what the server last pushed.
  const edit = () => {
    const pr = findPr(key);
    if (!pr) return;
    if (action === "enable_auto_merge") Object.assign(pr, { autoMergeRequest: { enabledAt }, viewerCanDisableAutoMerge: true });
    else Object.assign(pr, { autoMergeRequest: null, viewerCanEnableAutoMerge: true });
  };
  edit();
  state.inFlightEdits.add(edit);
  render();
  try {
    await apiCall(`api/pr-action?key=${encodeURIComponent(key)}&action=${action}`, { payload: {} });
    state.inFlightEdits.delete(edit);
    markSeen(findPr(key) || togglePr);
  } catch (err) {
    state.inFlightEdits.delete(edit);
    applyServerPrs();
    showError(err.message, `Couldn't change auto-merge on ${key}`);
  } finally {
    togglesInFlight.delete(togglePr.id);
  }
  render();
});

const search = $("#search");
const searchInput = $("#search-input");
let searchTimer;

function setSearch(text) {
  clearTimeout(searchTimer);
  search.classList.toggle("has-text", !!searchInput.value);
  if (text === state.search) return;
  state.search = text;
  if (!text) state.mergedSearch.key = "";
  render();
}

function openSearch() {
  search.classList.add("open");
  searchInput.focus();
}

function closeSearch() {
  searchInput.value = "";
  setSearch("");
  search.classList.remove("open");
  searchInput.blur();
}

searchInput.addEventListener("input", () => {
  search.classList.toggle("has-text", !!searchInput.value);
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => setSearch(searchInput.value.trim().replace(/\s+/g, " ")), 300);
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.stopPropagation();
  closeSearch();
});
searchInput.addEventListener("blur", () => { if (!searchInput.value) search.classList.remove("open"); });
// mousedown, not click: the input would blur and collapse the box before the click landed.
$("#search-toggle").addEventListener("mousedown", (e) => { e.preventDefault(); openSearch(); });
$("#search-toggle").addEventListener("click", openSearch);
$("#search-banner-clear").addEventListener("click", closeSearch);
$("#search-clear").addEventListener("mousedown", (e) => {
  e.preventDefault();
  searchInput.value = "";
  setSearch("");
  searchInput.focus();
});

$("#sort-select").addEventListener("change", (e) => {
  state.sort = e.target.value;
  localStorage.setItem("ghpr.sort", state.sort);
  render();
});

listBody.addEventListener("keydown", (e) => {
  if (e.target.matches(".card[data-key]") && e.key === "Enter") {
    e.preventDefault();
    openSidebar(e.target.dataset.key);
    $("#sidebar").focus({ preventScroll: true });
    return;
  }
  const laneHeader = e.target.closest(".lane-header[data-lane]");
  if (!laneHeader || (e.key !== "Enter" && e.key !== " ")) return;
  e.preventDefault();
  toggleLane(laneHeader.dataset.lane);
  listBody.querySelector(`.lane-header[data-lane="${CSS.escape(laneHeader.dataset.lane)}"]`)?.focus();
});

narrowViewport.addEventListener("change", render);

$("#shortcuts-hint").addEventListener("click", () => $("#shortcuts-dialog").showModal());

// Capture runs this before the sidebar's own Esc handler, which would otherwise close the
// sidebar first and leave this one seeing no sidebar, clearing the search on the same press.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !state.search || sidebarKey || document.querySelector("dialog[open]")) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (document.body.classList.contains("settings-open")) return;
  closeSearch();
}, true);

// j and k walk the cards in reading order; with the sidebar open, it follows along. ? lists the shortcuts.
document.addEventListener("keydown", (e) => {
  if (!["j", "k", "?", "/"].includes(e.key) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]") || document.querySelector("dialog[open]")) return;
  if (e.key === "?") { e.preventDefault(); $("#shortcuts-dialog").showModal(); return; }
  if (document.body.classList.contains("settings-open")) return;
  if (e.key === "/") {
    if (state.filter !== "insights") { e.preventDefault(); openSearch(); }
    return;
  }
  const cards = [...listBody.querySelectorAll(".card[data-key]")].filter((c) => c.offsetParent);
  const current = sidebarKey || (document.activeElement?.matches?.(".card[data-key]") ? document.activeElement.dataset.key : null);
  const at = cards.findIndex((c) => c.dataset.key === current);
  const next = cards[at < 0 ? 0 : at + (e.key === "j" ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  if (sidebarKey) {
    openSidebar(next.dataset.key);
    $("#sidebar").focus({ preventScroll: true });
  } else {
    next.focus();
  }
});
stackedPanels.addEventListener("change", () => { if (state.filter === "insights") render(); });

document.querySelectorAll(".tab").forEach((tab) =>
  tab.addEventListener("click", () => {
    state.filter = tab.dataset.filter;
    state.mergedExtra = 0;
    localStorage.setItem(LS.FILTER, state.filter);
    closeSidebar();
  })
);

// The card's bottom row: the PR's next step, when it has one. It opens the sidebar.
function nextRowHtml(pr) {
  const chip = nextChip(pr);
  const cp = serverPr(pr);
  const ready = (cp?.cards || []).find((c) => c.kind === "pass");
  const dot = cp?.running
    ? `<span class="next-spinner" title="${esc(agentName())} is working on this PR"></span>`
    : cp?.planReady && ready ? `<span class="plan-dot" title="${esc(agentName())} has looked at this — open it to see"></span>` : "";
  if (!chip && !dot) return "";
  const label = chip ? chip.label : cp.running ? "Reading…" : PASS_LABELS[ready?.pass] || "Ready to read";
  const prefix = chip?.kind === "snoozed" ? "" : `<span class="next-prefix">→ Next:</span>`;
  return `<button type="button" class="next-row ${chip?.tone || ""}${chip?.optional ? " optional" : ""}" data-open="${esc(prKey(pr))}" title="${esc(chip?.title || "Open details")}">${prefix}${dot}<span class="next-label">${esc(label)}</span>${chip && cp?.running ? '<span class="next-status">Working…</span>' : ""}</button>`;
}

function cardClasses(pr, extra) {
  return ["card", extra, isSnoozed(pr) ? "snoozed" : "", sidebarKey === prKey(pr) ? "selected" : "",
    changedFor(pr) >= 0 ? "changed" : ""].filter(Boolean).join(" ");
}

// Re-rendering restarts a CSS animation, so each render picks the glow up where it had got to.
const glowAttr = (pr) => (changedFor(pr) >= 0 ? ` style="animation-delay:-${changedFor(pr)}ms"` : "");
