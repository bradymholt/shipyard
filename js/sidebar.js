// The PR sidebar: next steps, proposals, and the conversation.
import { $, saveStoredSet, state, storedSet } from "./base.js";
import { AGENT_ICONS, agoSpan, BACK_ICON, busy, CLOSE_ICON, DEFAULT_AGENT_ICON, esc, fmtCode, fmtMarkdown, GITHUB_ICON, safeHtml, LANE_CHEVRON, showError } from "./html.js";
import { apiCall, apiGet, automationHeld, saveSetting, worktreeFor } from "./server.js";
import { applyServerPrs, prKey } from "./data.js";
import { agentName, serverPr, serverSteps, failingChecks, findPr, fromOthers, isBot, isClosed, isReviewPr, markChecksRunning, markMerged, markSeen, markRequested, markReviewed, REVIEW_STATES, rollupState, stageOf } from "./prs.js";
import { agentUrl, ciLook, openAgent, openCheckoutButton, openInApp, render } from "./board.js";

// One component whose sections appear when the server is connected, like the
// worktree icons: Header, Next, Auto-approve, Conversation.
export let sidebarKey = null;

const drafts = new Map();       // unsent text (edited replies), by field id

// Text you typed and haven't sent; a review's event choice and a session pick are not text.
export const hasUnsentText = () => [...drafts].some(([field, value]) =>
  !field.endsWith("-event") && !field.endsWith("-reviewers") && !field.startsWith("pin-") && String(value || "").trim());

const shownDiffs = new Set();   // proposals whose diff was shown; Apply fix waits for that

const detailCache = new Map();  // key -> { updatedAt, loading, data, error }
const replying = new Set();     // comment ids with an open reply box
const longOpen = new Set();     // comment ids shown in full
const detailsOpen = new Map();  // PR key -> which of its description's <details> are open
const earlierShown = new Set(); // PR keys showing the whole conversation
const answered = new Map();     // comment id -> the reply you just posted, shown until the sidebar closes


let lastSidebarHtml = "";

const AUTO_HELD_LABELS = { approve: "Auto-approve", rerun_checks: "Auto re-run", apply_fix: "Auto-fix",
  enable_auto_merge: "Auto-merge" };

const ACTION_LABELS = {
  rerun_checks: "Re-run failed jobs", apply_fix: "Apply fix and push", post_reply: "Post reply",
  approve: "Approve", comment_unresolved: "Comment on unresolved", submit_review: "Submit as review",
  enable_auto_merge: "Enable auto-merge", merge: "Merge", mark_ready: "Mark ready", nudge: "Post nudge",
  rerequest_review: "Re-request review",
};

// The sidebar closes on the click; typed text stays in drafts until success, so Reopen restores it.
const FINISHING = {
  approve: "approve", submit_review: "submit the review", submit_draft_review: "submit the review",
  comment_unresolved: "post the comment", merge: "merge", enable_auto_merge: "turn on auto-merge",
  rerequest_review: "re-request review", nudge: "post the nudge", mark_ready: "mark it ready",
};
const inFlight = new Set();

// The steps an action takes care of, gone from the page the moment it's pressed.
const STEPS_SETTLED = {
  rerun_checks: ["fix_ci"], apply_fix: ["fix_ci"], restart_runs: ["restart_runs", "required_checks"],
  update_branch: ["update_branch"], approve_workflows: ["approve_workflows"], mark_ready: ["mark_ready"],
  rerequest_review: ["rerequest_review", "ask_approval"],
};
const CHECKS_RESTART = new Set(["rerun_checks", "apply_fix", "restart_runs"]);

// Actions that put words in front of someone show the full text, editable, before they post.
const TEXT_ACTIONS = new Set(["post_reply", "comment_unresolved", "submit_review", "nudge", "approve", "edit_draft_comment",
  "submit_draft_review"]);

const PASS_FOR_CHIP = { fix_ci: "ci_failed", review: "pre_review", re_review: "re_review" };

// Automation that starts off but most people want: offered once, where it would have helped.
const SUGGESTIONS = {
  rerun_checks: { path: ["auto", "rerun_checks"], value: true,
    text: () => `Re-run checks on its own when ${agentName()} is confident they're flaky?` },
  pre_review: { path: ["rules", "passes", "pre_review"], value: "auto",
    text: () => "Pre-review on its own whenever your review is requested?" },
};
const SUGGEST_DISMISSED_KEY = "ghpr.dismissedSuggestions";
const dismissedSuggestions = () => storedSet(SUGGEST_DISMISSED_KEY);
const suggestionOn = (name) => {
  const config = state.serverState?.config || {};
  return name === "pre_review" ? config.rules?.passes?.pre_review === "auto" : !!config.auto?.[name];
};

function suggestHtml(name) {
  if (!state.serverState?.config || suggestionOn(name) || dismissedSuggestions().has(name)) return "";
  return `<div class="nc-suggest"><span>${esc(SUGGESTIONS[name].text())}</span>
    <button type="button" data-suggest-on="${name}">Turn on</button>
    <button type="button" class="sb-close" data-suggest-dismiss="${name}" title="Don't suggest this again" aria-label="Dismiss">${CLOSE_ICON}</button></div>`;
}

const MERGE_ON_APPROVE_KEY = "ghpr.mergeOnApprove";
const DESCRIPTION_OPEN_KEY = "ghpr.descriptionOpen";
const mergeOnApprove = () => localStorage.getItem(MERGE_ON_APPROVE_KEY) === "1";

const RUN_LABELS = { feedback: "Plan the response", ci_failed: "Diagnose CI", pre_review: "Run pre-review", re_review: "Run re-review" };
const runPassButton = (pass, cls) => `<button type="button" class="${cls}" data-run-pass="${esc(pass)}" title="Asks ${esc(agentName())} and shows you its answer">${RUN_LABELS[pass] || `Ask ${esc(agentName())}`}</button>`;

export const PASS_LABELS = { feedback: "Plan for the feedback", ci_failed: "Why CI failed", pre_review: "Pre-review", re_review: "Re-review", new_session: "New session", conflicts: "Conflict resolution" };

function forgetConversation() {
  answered.clear();
  earlierShown.clear();
}

export function openSidebar(key) {
  if (key !== sidebarKey) forgetConversation();
  sidebarKey = key;
  document.body.classList.add("sidebar-open");
  render();
  $("#sidebar").scrollTop = 0;
  document.querySelector(".card.selected")?.scrollIntoView({ block: "nearest" });
}

export function closeSidebar() {
  forgetConversation();
  sidebarKey = null;
  document.body.classList.remove("sidebar-open");
  render();
}

// Show a draft edit now; rereadDraft reads it again, since editing a pending review doesn't change the PR's updatedAt.
function updateDraft(key, action, payload) {
  const cached = detailCache.get(key);
  if (action === "submit_draft_review" && cached?.data?.pendingReviews) cached.data.pendingReviews.nodes = [];
  for (const review of cached?.data?.pendingReviews?.nodes || []) {
    const nodes = review.comments?.nodes || [];
    if (action === "delete_draft_comment") review.comments.nodes = nodes.filter((c) => c.id !== payload.comment_id);
    else for (const c of nodes) if (c.id === payload.comment_id) c.body = payload.body;
  }
}

function rereadDraft(key) {
  const cached = detailCache.get(key);
  if (cached && !cached.loading) cached.updatedAt = null;
  loadDetail(key);
}

// The timeline is read on demand, once per PR update.
async function loadDetail(key) {
  const pr = findPr(key);
  if (!pr) return;
  const cached = detailCache.get(key);
  if (cached && (cached.loading || cached.updatedAt === pr.updatedAt)) return;
  detailCache.set(key, { updatedAt: pr.updatedAt, loading: true, data: cached?.data || null, error: cached?.error });
  let entry;
  try {
    const draft = pr.isDraft && !isReviewPr(pr) ? "&draft=1" : "";
    const { node } = await apiGet(`api/timeline?id=${encodeURIComponent(pr.id)}${draft}`);
    entry = { updatedAt: pr.updatedAt, loading: false, data: node };
  } catch (err) {
    entry = { updatedAt: pr.updatedAt, loading: false, data: cached?.data || null, error: err.message };
  }
  detailCache.set(key, entry);
  if (sidebarKey === key) renderSidebar();
}

function checksText(pr) {
  const s = rollupState(pr);
  if (!s) return "";
  const failing = failingChecks(pr);
  const onBase = (serverPr(pr)?.failingOnBase || []).length;
  const text = { SUCCESS: "Checks passing", PENDING: "Checks running", EXPECTED: "Waiting on required checks" }[s]
    || `${failing.length || "Checks"} failing${onBase ? ` · ${onBase < failing.length ? `${onBase} ` : ""}also failing on ${pr.baseRefName}` : ""}`;
  const [cls, icon] = ciLook(s);
  return `<span class="ci ${cls}">${icon}${esc(text)}</span>`;
}

// Resume a specific session (the pinned one) in the agent's app.
function sessionLink(path, sessionId, inner, cls, key) {
  const agent = state.agent;
  if (!agent || !sessionId || !path) return "";
  const data = `data-continue="${esc(key || "")}"`;
  if (agent.mode === "command") {
    return `<button type="button" class="${cls}" ${data} data-agent-path="${esc(path)}" data-agent-session="${esc(sessionId)}" title="Open the PR session in ${esc(agent.name)}">${inner}</button>`;
  }
  return `<a class="${cls}" ${data} href="${esc(agentUrl(path, sessionId))}" title="Open the PR session in ${esc(agent.name)}">${inner}</a>`;
}

// The session every link for a PR opens: the pinned one, or none if nothing is pinned.
export function sessionTarget(pr) {
  const cp = serverPr(pr);
  return cp?.session?.id && cp.path ? { path: cp.path, session: cp.session } : null;
}

function continueTarget(pr) {
  const target = sessionTarget(pr);
  return target && { path: target.path, session: target.session.id };
}

function continueButton(pr, cls = "") {
  const target = continueTarget(pr);
  return target ? sessionLink(target.path, target.session, `Continue in ${esc(agentName())}`, `btn-link ${cls}`, prKey(pr)) : "";
}

// Opens the PR's session like the header button.
function promptButton(pr, verb, cls = "") {
  if (!state.agent) return "";
  return `<button type="button" class="${cls}" data-agent-start data-node="${esc(pr.id || "")}"
    title="Open this PR's ${esc(agentName())} session">${esc(verb)} in ${esc(agentName())}</button>`;
}

// The pushed state pins the new session once its first turn is done.
async function sessionStarted(key, before) {
  for (let waited = 0; waited < 180_000; waited += 500) {
    const cp = state.serverState?.prs?.[key];
    if (cp?.session?.id && cp.path) return { path: cp.path, session: cp.session.id };
    const failed = (cp?.cards || []).find((c) => c.pass === "new_session" && ["error", "raw"].includes(c.kind) && !before.has(c.id));
    if (failed) throw new Error(failed.error || "Couldn't start the session.");
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The session is taking too long to start. Try again in a minute.");
}

function sidebarHeader(pr) {
  const key = prKey(pr);
  const cp = serverPr(pr);
  const wt = worktreeFor(pr);
  const comments = pr.comments?.totalCount || 0;
  const size = pr.additions != null
    ? `<span><span class="f-add">+${pr.additions}</span> <span class="f-del">−${pr.deletions}</span> · ${pr.changedFiles} file${pr.changedFiles === 1 ? "" : "s"}</span>` : "";
  let launch = `<a class="wt-link" href="${esc(pr.url)}" target="_blank" rel="noopener" title="Open on GitHub">${GITHUB_ICON}<span>GitHub</span></a>`;
  const icon = AGENT_ICONS[state.agent?.sessions] || DEFAULT_AGENT_ICON;
  if (state.agent) {
    launch += `<button type="button" class="wt-link wt-agent" data-agent-start data-node="${esc(pr.id || "")}"
      title="Open a ${esc(agentName())} session for this PR, starting one if there's none">${icon}<span>${esc(agentName())}</span></button>`;
  }
  const checkout = wt || (cp?.path ? { path: cp.path, workspace: null, main: false } : null);
  if (checkout) launch += openCheckoutButton(checkout, state.launcher.name || "Open");
  return `
    <div class="sb-top">
      <button type="button" class="sb-back" data-close>${BACK_ICON}Board</button>
      <div class="sb-where">${esc(pr.repository?.nameWithOwner || "")} · #${pr.number} · ${esc(pr.headRefName || "")}</div>
      <button type="button" class="sb-close" data-close title="Close (Esc)" aria-label="Close">${CLOSE_ICON}</button>
    </div>
    <div class="sb-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">${fmtCode(pr.title)}</a></div>
    <div class="sb-state"><span>${esc(stageOf(pr))}</span>${checksText(pr)}${size}${comments ? `<span>${comments} comment${comments === 1 ? "" : "s"}</span>` : ""}</div>
    <div class="sb-launch">${launch}</div>`;
}

function textField(field, text) {
  const value = drafts.has(field) ? drafts.get(field) : text || "";
  const rows = Math.min(10, Math.max(3, value.split("\n").length + 1));
  return `<textarea rows="${rows}" data-field="${esc(field)}">${esc(value)}</textarea>`;
}

// A review card leads with its verdict: what to do with the PR, then where to do it.
const VERDICTS = { APPROVE: ["Approve", "green"], REQUEST_CHANGES: ["Request changes", "red"], COMMENT: ["Comment", ""] };

const verdictProposal = (card) => (card.pass === "pre_review" || card.pass === "re_review")
  ? (card.proposals || []).findIndex((p) => p.action === "finish_on_github" || p.action === "approve") : -1;

function verdictHtml(p) {
  const [label, tone] = VERDICTS[p.action === "approve" ? "APPROVE" : p.payload?.event] || VERDICTS.COMMENT;
  return `<div class="nc-verdict ${tone}"><div class="nc-verdict-head"><span class="nc-verdict-pre">Recommends</span><span class="nc-verdict-label">${label}</span><span class="nc-verdict-conf">${esc(p.confidence)} confidence</span></div>
    ${p.reason ? `<p class="nc-verdict-why">${fmtCode(p.reason)}</p>` : ""}</div>`;
}

const cancelWaitButton = (card) => `<button type="button" data-cancel-wait="${card.id}">Cancel re-run</button>`;

const CONTEXT_LINES = 8;

// The end of a comment's diff hunk, which stops at the commented line, numbered like the file.
function codeContextHtml(c) {
  const rows = [];
  let left = 0;
  let right = 0;
  for (const text of (c.diffHunk || "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) { left = Number(hunk[1]); right = Number(hunk[2]); continue; }
    if (!text || text.startsWith("\\")) continue;
    if (text[0] === "-") rows.push({ text, cls: "del", num: left++ });
    else { rows.push({ text, cls: text[0] === "+" ? "add" : "", num: right, right: right++ }); if (text[0] !== "+") left++; }
  }
  if (!rows.length) return "";
  const end = c.line || c.originalLine;
  const start = c.startLine || end;
  return `<pre class="dc-code">${rows.slice(-CONTEXT_LINES).map((r) =>
    `<span class="${r.cls}${!c.outdated && r.right >= start && r.right <= end ? " hl" : ""}"><span class="dc-num">${r.num}</span>${esc(r.text)}</span>`).join("")}</pre>`;
}

const myDraft = (pr) => (detailCache.get(prKey(pr))?.data?.pendingReviews?.nodes || []).find((r) => r.author?.login === state.viewer);

// Your pending review's comments, each under the code it's on, editable in place.
function draftCommentsHtml(pr) {
  const d = detailCache.get(prKey(pr));
  if (!d?.data) return d?.error ? "" : `<p class="nc-reason">Reading the draft…</p>`;
  const review = myDraft(pr);
  if (!review) return "";
  return review.comments.nodes.map((c) => {
    const f = `dc-${c.id}`;
    const end = c.line || c.originalLine;
    const where = `${esc(c.path || "")}${end ? `:${c.startLine && c.startLine !== end ? `${c.startLine}-` : ""}${end}` : ""}`;
    return `<div class="dc">
      <div class="nc-snippet-where">${where}${c.outdated ? " · outdated" : ""}</div>
      ${codeContextHtml(c)}
      ${textField(f, c.body)}
      <div class="nc-actions"><button type="button" class="nc-run" data-pr-action="edit_draft_comment" data-comment-id="${esc(c.id)}" data-field="${esc(f)}">Save</button>
        <button type="button" class="nc-run nc-quiet" data-pr-action="delete_draft_comment" data-comment-id="${esc(c.id)}" data-confirm="Delete this comment?">Delete</button></div>
    </div>`;
  }).join("");
}

const EVENT_LABELS = { COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" };

// The draft's summary and verdict, starting from what the pre-review recommended; submitting finishes the card.
// Approving can merge too where the merge is yours: a bot's PR, or one in your own account's repo.
function mergeCheckHtml(pr, field) {
  const owner = (pr.repository?.nameWithOwner || "").split("/")[0].toLowerCase();
  if (pr.autoMergeRequest || (pr.author?.__typename !== "Bot" && owner !== (state.viewer || "").toLowerCase())) return "";
  const gated = serverSteps(pr).some((s) => s.kind === "approve_workflows");
  return `<label class="nc-check" title="${gated ? "Also approves the waiting workflows, and merges once their checks pass."
    : "Turns auto-merge on with the approval, or merges right away when GitHub has nothing left to wait for. When a check GitHub doesn't require is failing or running, Shipyard merges once it passes."}">
      <input type="checkbox" data-merge-on-approve="${esc(field)}"${mergeOnApprove() ? " checked" : ""}> Merge when green${gated ? ", after approving the waiting workflows" : ""}</label>`;
}

// What happens with an approval, together above the button that approves: merging now, and approving later.
function approveOptionsHtml(pr, card, field, approving) {
  const review = card.pass === "pre_review" || card.pass === "re_review";
  const opts = (approving ? mergeCheckHtml(pr, field) : "") + (review ? autoApproveHtml(pr, card.auto_held) : "");
  return opts && `<div class="nc-opts">${opts}</div>`;
}

function submitDraftHtml(pr, card, p, review) {
  const field = `ds-${review.id}`;
  const event = drafts.get(`${field}-event`) || p.payload?.event || "COMMENT";
  return `<div class="dc"><div class="nc-snippet-where">Summary</div>${textField(field, review.body)}
    ${approveOptionsHtml(pr, card, field, event === "APPROVE")}<div class="nc-actions"><select data-field="${esc(field)}-event" aria-label="Verdict">${Object.entries(EVENT_LABELS).map(([e, label]) =>
      `<option value="${e}"${e === event ? " selected" : ""}>${label}</option>`).join("")}</select>
      <button type="button" class="nc-run primary" data-pr-action="submit_draft_review" data-review-id="${esc(review.id)}"
        data-field="${esc(field)}" data-done-card="${card.id}">Submit review</button></div></div>`;
}

function proposalHtml(pr, card, p, i, bare = false, lead = false) {
  if (p.action === "continue") return p.reason ? `<p class="nc-reason">${fmtCode(p.reason)}</p>` : "";
  if (p.action === "finish_on_github") {
    const review = !p.payload?.error && myDraft(pr);
    const n = review ? review.comments?.nodes?.length || 0 : p.payload?.comments || 0;
    const drafted = p.payload?.error ? esc(p.payload.error)
      : `Drafted on GitHub as a pending review with ${n ? `${n} comment${n === 1 ? "" : "s"}` : "only a summary"}, visible only to you. `
        + (review ? "Edit it here, then submit." : "Edit it there, then submit.");
    const github = `<a class="btn-link primary" href="${esc(`${pr.url}/files`)}" target="_blank" rel="noopener">Finish review on GitHub</a>`;
    return `
    <div class="nc-proposal">
      <p class="nc-reason">${drafted}</p>
      ${n && !p.payload?.error ? draftCommentsHtml(pr) : ""}
      ${review ? submitDraftHtml(pr, card, p, review) : `<div class="nc-actions">${github}</div>`}
    </div>`;
  }
  const field = `c${card.id}-${i}`;
  const label = p.action === "post_reply" && !p.payload?.comment_id ? "Post comment" : ACTION_LABELS[p.action] || p.action;
  let body = "";
  const ctx = p.action === "post_reply" ? p.context : null;
  if (ctx?.hunk) {
    body += `<div class="nc-snippet-where">${esc(ctx.path || "")}${ctx.line ? `:${esc(ctx.line)}` : ""}${ctx.outdated ? " · outdated" : ""}</div>
      <pre class="nc-snippet">${esc(ctx.hunk)}</pre>`;
  }
  if (p.action === "approve" && state.approveReplies?.length) {
    body += `<div class="nc-pills">${state.approveReplies.map((r) => `<button type="button" class="nc-pill" data-fill="${esc(field)}" data-text="${esc(r)}">${esc(r)}</button>`).join("")}</div>`;
  }
  if (TEXT_ACTIONS.has(p.action)) body += textField(field, p.payload?.body);
  if (p.action === "approve") body += approveOptionsHtml(pr, card, field, true);
  if (p.action === "submit_review") {
    const event = drafts.get(`${field}-event`) || p.payload?.event || "COMMENT";
    body += `<div class="nc-actions"><select data-field="${field}-event">${["COMMENT", "APPROVE", "REQUEST_CHANGES"].map((e) =>
      `<option value="${e}"${e === event ? " selected" : ""}>${{ COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" }[e]}</option>`).join("")}</select></div>`;
    const inline = p.payload?.comments || [];
    if (inline.length) {
      body += `<ul class="nc-inline">${inline.map((c) => `<li><code>${esc(c.path)}:${esc(c.line)}</code> ${fmtCode(c.body)}</li>`).join("")}</ul>`;
    }
  }
  let button = `<button type="button" class="nc-run${lead || (bare && p.action === "approve") ? " primary" : ""}" data-card="${card.id}" data-index="${i}" data-action="${esc(p.action)}" data-field="${field}">${esc(label)}</button>`;
  if (p.action === "apply_fix") {
    // Never the default: the diff shows first, and the button stays plain.
    button = shownDiffs.has(field)
      ? `<div class="nc-reason">Commit: ${esc(p.payload?.message || "")}</div><pre>${esc(p.payload?.diff || "(no diff)")}</pre>${button}`
      : `<button type="button" data-show-diff="${field}">Show diff</button>`;
  }
  if (p.action === "rerun_checks" && card.auto_wait?.manual) button = cancelWaitButton(card);
  const where = p.action === "post_reply" && p.payload?.comment_id
    ? ` · replies on <a class="nc-thread" href="${esc(`${pr.url}#discussion_r${p.payload.comment_id}`)}" target="_blank" rel="noopener">the review thread</a>` : "";
  return `
    <div class="nc-proposal">
      ${bare ? "" : `<div class="nc-reason"><strong>${esc(label)}</strong> · ${esc(p.confidence)} confidence${where} — ${fmtCode(p.reason || "")}</div>`}
      ${body}
      <div class="nc-actions">${button}</div>
    </div>`;
}

function afterApprovalButton(pr) {
  const kinds = serverSteps(pr).map((s) => s.kind);
  return kinds.includes("merge") ? `<button type="button" class="nc-run" data-pr-action="merge">Merge</button>`
    : kinds.includes("resolve_conflicts") ? promptButton(pr, "Resolve conflicts") : "";
}

function serverCardHtml(pr, card, first) {
  const cls = `next-card${first ? " first" : ""}`;
  const dismiss = `<button type="button" class="sb-close nc-x" data-dismiss="${card.id}" title="Dismiss" aria-label="Dismiss">${CLOSE_ICON}</button>`;
  const title = esc(PASS_LABELS[card.pass] || card.title || "Next");
  const viewLog = card.pass === "ci_failed" && failingChecks(pr)[0]?.url
    ? `<a class="btn-link" href="${esc(failingChecks(pr)[0].url)}" target="_blank" rel="noopener">View log</a>` : "";
  // Whether a re-run makes sense can hinge on what only you know (say, you freed a quota).
  const rerun = (card.proposals || []).some((p) => p.action === "rerun_checks") ? ""
    : card.auto_wait?.manual ? cancelWaitButton(card)
    : card.pass === "ci_failed" && !card.auto_wait
    ? `<button type="button" class="nc-run" data-pr-action="rerun_checks" data-done-card="${card.id}">${esc(ACTION_LABELS.rerun_checks)}</button>` : "";
  if (card.kind === "running") {
    return `<div class="${cls}"><div class="nc-head"><span class="plan-dot running"></span>${title}</div>
      <p class="nc-reason">${card.pass === "conflicts" ? `${esc(agentName())} is resolving the conflicts…`
        : `${esc(agentName())} is reading the PR…`}</p></div>`;
  }
  if (card.kind === "offer") {
    return `<div class="${cls}"><div class="nc-head">${title}${dismiss}</div>
      <div class="nc-actions">${runPassButton(card.pass, first ? "primary" : "")}${continueButton(pr)}</div>
      ${card.pass === "pre_review" ? suggestHtml("pre_review") : ""}</div>`;
  }
  if (card.kind === "error" || card.kind === "raw") {
    const raw = card.raw ? `<pre>${esc(card.raw)}</pre><div class="nc-actions"><button type="button" data-copy="${card.id}">Copy</button>${continueButton(pr)}</div>` : "";
    const retry = card.kind === "error" && card.pass
      ? `<div class="nc-actions"><button type="button" data-run-pass="${esc(card.pass)}">Try again</button>${continueButton(pr)}</div>` : "";
    return `<div class="${cls}"><div class="nc-head">${title}${dismiss}</div>
      <p class="${card.kind === "error" ? "nc-error" : "nc-reason"}">${esc(card.error || "")}</p>${raw}${retry}</div>`;
  }
  if (card.kind === "proposal") {
    const hold = card.auto_wait?.hold;
    return `<div class="${cls}"><div class="nc-head">${fmtCode(card.title)}${dismiss}</div>
      <p class="nc-reason">${fmtCode(card.summary || "")}</p>
      <div class="nc-actions"><button type="button" class="nc-run${first && !hold ? " primary" : ""}" data-card="${card.id}" data-index="0" data-action="${esc(card.action)}">${hold ? "Merge now" : esc(ACTION_LABELS[card.action] || "Do it")}</button>
        <button type="button" data-dismiss="${card.id}">${hold ? "Don't merge" : "Dismiss"}</button></div></div>`;
  }
  const chip = card.pass === "feedback"
    ? serverSteps(pr).find((s) => s.kind === "address_feedback" || s.kind === "rerequest_review") : null;
  const rerequest = card.pass === "feedback" ? (chip?.approval ? afterApprovalButton(pr) : "") + promptButton(pr, "Address")
    + (chip?.approval ? "" : rerequestButton(chip?.reviewers, card.id)) : "";
  const review = card.pass === "pre_review" || card.pass === "re_review";
  const openKept = card.kept
    ? sessionLink(card.kept.path, card.kept.session, review ? "Open the review session" : "Open the session", "btn-link", prKey(pr)) : "";
  const vi = verdictProposal(card);
  const verdict = vi >= 0 ? verdictHtml(card.proposals[vi]) : "";
  const grouped = review && (card.proposals || []).some((p) => p.action === "approve" || (p.action === "finish_on_github" && !p.payload?.error && myDraft(pr)));
  const autoHere = review && autoApproveHtml(pr, card.auto_held);
  const held = autoHere ? (grouped ? "" : autoHere)
    : card.auto_held ? `<p class="nc-held">${AUTO_HELD_LABELS[card.auto_action] || AUTO_HELD_LABELS.approve} is on, but this one waits for you: ${esc(card.auto_held)}.</p>`
    : card.auto_wait?.until ? `<p class="nc-held">Auto-approves at ${esc(new Date(card.auto_wait.until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}, a few minutes after the push.</p>`
    : card.auto_wait?.manual ? `<p class="nc-held">Re-runs the failed jobs once the rest of the workflow run finishes.</p>`
    : card.auto_wait ? `<p class="nc-held">Re-runs the failed checks automatically once the running ones finish.</p>` : "";
  // One button leads, on the first card only: the first proposal that runs from here, or Continue when the
  // agent only said to carry on. A review card's verdict already leads, a fix stays behind its diff, and
  // nothing leads while the card is waiting to act on its own.
  const list = card.proposals || [];
  const leads = first && vi < 0 && !card.auto_wait;
  const lead = leads ? list.findIndex((p) => !["continue", "apply_fix"].includes(p.action)) : -1;
  const leadContinue = leads && lead < 0 && list.some((p) => p.action === "continue");
  const proposals = list.map((p, i) => proposalHtml(pr, card, p, i, i === vi, i === lead)).join("");
  return `<div class="${cls}"><div class="nc-head">${title}${dismiss}</div>${verdict}${held}
    ${verdict ? "" : `<p>${fmtCode(card.summary || "")}</p>`}${proposals}
    ${review && !openKept ? "" : `<div class="nc-actions">${openKept}${review ? "" : continueButton(pr, leadContinue ? "primary" : "")}${rerun}${rerequest}${viewLog}</div>`}
    ${list.some((p) => p.action === "rerun_checks") ? suggestHtml("rerun_checks") : ""}</div>`;
}

function rerequestButton(reviewers, cardId, cls = "") {
  if (!reviewers?.length) return "";
  const done = cardId ? ` data-done-card="${cardId}"` : "";
  return `<button type="button" class="nc-run ${cls}" data-pr-action="rerequest_review" data-reviewers="${esc(reviewers.join(","))}"${done}>Re-request review</button>`;
}

// People who review your PRs in this repo come first, then GitHub's suggestions, then anyone assignable.
function reviewerCandidates(pr) {
  const repo = pr.repository?.nameWithOwner;
  const counts = new Map();
  for (const p of [...state.prs, ...state.merged]) {
    if (p === pr || p.repository?.nameWithOwner !== repo) continue;
    const logins = [...(p.latestReviews?.nodes || []).map((r) => r.author?.login),
      ...(p.reviewRequests?.nodes || []).map((n) => n.requestedReviewer?.login)];
    for (const login of new Set(logins)) if (login) counts.set(login, (counts.get(login) || 0) + 1);
  }
  const data = detailCache.get(prKey(pr))?.data;
  const taken = new Set([state.viewer, ...(pr.reviewRequests?.nodes || []).map((n) => n.requestedReviewer?.login)]);
  return [...new Set([...[...counts].sort((a, b) => b[1] - a[1]).map(([login]) => login),
    ...(data?.suggestedReviewers || []).map((s) => s.reviewer?.login),
    ...(data?.repository?.assignableUsers?.nodes || []).map((u) => u.login)])]
    .filter((login) => login && !taken.has(login) && !isBot({ login }));
}

function reviewerPickerHtml(pr, field) {
  const f = `${field}-reviewers`;
  return `<label class="nc-reviewer">Request review from
    <input type="text" list="${esc(f)}-list" data-field="${esc(f)}" value="${esc(drafts.get(f) || "")}" placeholder="Optional: login or org/team" autocomplete="off" spellcheck="false"></label>
    <datalist id="${esc(f)}-list">${reviewerCandidates(pr).map((l) => `<option value="${esc(l)}"></option>`).join("")}</datalist>`;
}

const readyLabel = (picked) => (picked ? "Request review and mark ready" : "Mark ready");

const pickedReviewers = (text) => (text || "").split(/[\s,]+/).map((r) => r.replace(/^@/, "")).filter(Boolean)
  .map((r) => (r.includes("/") ? `team:${r.split("/").pop()}` : r));

// With no card from the server, the chip still implies the buttons that fit it.
function derivedCardHtml(pr, chip, first = true) {
  if (!chip) return "";
  const key = prKey(pr);
  const field = `d-${key}-${chip.kind}`;
  const run = (action, label, cls = "") => `<button type="button" class="nc-run ${cls}" data-pr-action="${esc(action)}" data-field="${esc(field)}">${esc(label)}</button>`;
  const rerequest = rerequestButton(chip.reviewers, null, chip.kind === "address_feedback" ? "" : "primary");
  let body = "";
  let actionsHtml = "";
  if (chip.kind === "approve_workflows") {
    const names = [...new Set(chip.runs.map((r) => r.name).filter(Boolean))].join(", ");
    body = `GitHub won't run this fork's workflows until a maintainer approves them${names ? `: ${esc(names)}` : ""}. Until then the PR has no checks, and auto-merge waits.`;
    actionsHtml = `<button type="button" class="nc-run primary" data-pr-action="approve_workflows" data-runs="${esc(chip.runs.map((r) => r.id).join(","))}">Approve workflows</button>`;
  } else if (chip.kind === "mark_ready") {
    body = "This is a draft. When it's done, mark it ready for review. To ask someone specific, name them and the request goes out first.";
    actionsHtml = reviewerPickerHtml(pr, field) + run("mark_ready", readyLabel(pickedReviewers(drafts.get(`${field}-reviewers`)).length), "primary");
  } else if (chip.kind === "merge") {
    body = "Approved and checks are green.";
    actionsHtml = run("merge", "Merge", "primary") + (pr.viewerCanEnableAutoMerge ? run("enable_auto_merge", "Enable auto-merge") : "");
  } else if (chip.kind === "rerequest_mine") {
    body = `@${chip.author} updated this after your review but hasn't asked you to look again. Put it back in your review queue:`;
    actionsHtml = rerequestButton([state.viewer], null, "primary");
  } else if (chip.kind === "nudge") {
    const owner = (pr.repository?.nameWithOwner || "").split("/")[0];
    const mentions = (chip.reviewers || []).map((r) => r.startsWith("team:") ? `@${owner}/${r.slice(5)}` : `@${r}`).join(" ");
    body = `Waiting on review for ${chip.label.split("· ")[1] || "a while"}. The nudge posts as a PR comment under your name:`;
    actionsHtml = textField(field, `${mentions} friendly nudge: this is ready for review when you have a minute. Thanks!`) + run("nudge", "Post nudge", "primary");
  } else if (chip.kind === "ask_approval") {
    body = `${chip.reviewers.join(", ")} signed off in a comment, but GitHub still needs an approval to merge. Ask again so it lands in their review queue:`;
    actionsHtml = rerequest;
  } else if (chip.kind === "rerequest_review") {
    body = `${chip.title}. Ask ${chip.reviewers.join(", ")} to look again:`;
    actionsHtml = rerequest + continueButton(pr);
  } else if (chip.kind === "address_feedback") {
    const open = serverPr(pr)?.openThreads || 0;
    const verb = chip.closed ? `commented after it ${pr.mergedAt ? "merged" : "closed"}`
      : chip.approval ? "approved with comments"
      : pr.reviewDecision === "CHANGES_REQUESTED" ? "requested changes" : "left review comments";
    const approved = chip.approvers?.length ? `; ${chip.approvers.join(", ")} approved with comments` : "";
    body = `${chip.reviewers.join(", ")} ${verb}${approved}${open ? ` · ${open} open thread${open === 1 ? "" : "s"}` : ""}.`;
    actionsHtml = chip.closed ? promptButton(pr, "Reply")
      : (chip.approval ? afterApprovalButton(pr) : "") + promptButton(pr, "Address", chip.approval ? "" : "primary")
        + (chip.approval ? "" : rerequest);
  } else if (chip.kind === "resolve_conflicts") {
    body = `This branch conflicts with ${pr.baseRefName || "its base"}, so it can't merge until they're resolved.`;
    actionsHtml = `<button type="button" class="nc-run primary" data-run-pass="conflicts">Fix conflicts</button>` + promptButton(pr, "Resolve");
  } else if (chip.kind === "update_branch") {
    body = `#${chip.parent}, which this is stacked on, has ${chip.behind} commit${chip.behind === 1 ? "" : "s"} ${pr.headRefName || "this branch"} doesn't. Bring them in on GitHub:`;
    actionsHtml = `<button type="button" class="nc-run" data-pr-action="update_branch" data-method="merge">Merge ${esc(pr.baseRefName || "base")} in</button>`
      + `<button type="button" class="nc-run" data-pr-action="update_branch" data-method="rebase">Rebase</button>`;
  } else if (chip.kind === "restart_runs" || chip.kind === "required_checks") {
    body = chip.kind === "restart_runs"
      ? `${chip.title}, so GitHub won't merge this until its required checks report.`
      : "Every check that reported passed, but GitHub is waiting on required checks that haven't reported yet.";
    actionsHtml = (chip.kind === "restart_runs" ? run("restart_runs", "Cancel and re-run", "primary") : "")
      + `<a class="btn-link" href="${esc(pr.url)}/checks" target="_blank" rel="noopener">View checks</a>`;
  } else if (chip.kind === "merge_blocked") {
    body = "Approved and every required check passed, but GitHub still blocks the merge, often for a review rule such as one asking for another approval. GitHub's merge box says why.";
    actionsHtml = `<a class="btn-link" href="${esc(pr.url)}" target="_blank" rel="noopener">View on GitHub</a>`;
  } else if (chip.kind === "merge_restricted") {
    body = `Approved and checks are green, but a ruleset limits who can merge into ${pr.baseRefName || "the base branch"}, so it can't be merged from here.`;
    actionsHtml = `<a class="btn-link" href="${esc(pr.url)}" target="_blank" rel="noopener">View on GitHub</a>`;
  } else if (PASS_FOR_CHIP[chip.kind]) {
    body = { fix_ci: `Failing: ${failingChecks(pr).map((c) => c.name).join(", ") || "checks"}.`,
      review: "Your review is requested.", re_review: { addressed: `@${pr.author?.login} answered your comments but hasn't asked you to look again.`,
        quiet: `@${pr.author?.login} updated this after your review but hasn't asked you to look again.`,
      }[chip.unasked] || "The author asked you to look again." }[chip.kind];
    actionsHtml = runPassButton(PASS_FOR_CHIP[chip.kind], "primary") + continueButton(pr)
      + (chip.kind === "fix_ci" && failingChecks(pr)[0]?.url ? `<a class="btn-link" href="${esc(failingChecks(pr)[0].url)}" target="_blank" rel="noopener">View log</a>` : "");
  } else {
    return "";
  }
  const x = chip.kind === "address_feedback" && (chip.approval || chip.closed)
    ? `<button type="button" class="sb-close nc-x" data-dismiss-approval="${esc(key)}" title="Dismiss until they say something new" aria-label="Dismiss">${CLOSE_ICON}</button>` : "";
  return `<div class="next-card${first ? " first" : ""}"><div class="nc-head">${esc(chip.label)}${x}</div><p class="nc-reason">${esc(body)}</p>
    <div class="nc-actions">${actionsHtml}</div>${chip.kind === "review" ? suggestHtml("pre_review") : ""}</div>`;
}

function nextSection(pr) {
  const key = prKey(pr);
  const cp = serverPr(pr);
  const open = !isClosed(pr);
  // A new session is opened from the header, not shown as a card.
  const cards = (cp?.cards || []).filter((c) => c.pass !== "new_session");
  // Approving a fork's workflows unblocks its checks, so it leads even when a pass left a card.
  const gate = cards.length && open ? serverSteps(pr).find((s) => s.kind === "approve_workflows") : null;
  let html = (gate ? derivedCardHtml(pr, gate) : "") + cards.map((c, i) => serverCardHtml(pr, c, i === 0 && !gate)).join("");
  let derived = null;
  if (!html && cp) html = derivedCardHtml(pr, derived = serverSteps(pr)[0] || (cp.chip?.kind !== "snoozed" ? cp.chip : null));
  // Marking ready is the only way out of draft here, so its card shows even behind another step.
  const ready = open ? serverSteps(pr).find((s) => s.kind === "mark_ready") : null;
  if (ready && ready !== derived) html += derivedCardHtml(pr, ready, !html);
  if (!html) {
    html = !cp && open
      ? `<div class="sb-empty">Shipyard follows PRs you opened, were asked to review, or reviewed. This one isn't among them${state.serverState ? "" : " yet"}.</div>`
      : `<div class="sb-empty">Nothing to do right now.</div>`;
  }
  html += (cp?.handled || []).map((c) => {
    const h = c.handled || {};
    return `<div class="sb-handled"><strong>Handled:</strong> ${esc(h.result || "")}${h.reason ? ` — ${esc(h.reason)}` : ""}
      ${h.undoable ? `<button type="button" data-undo="${c.id}">Undo</button>` : ""}
      <button type="button" data-dismiss="${c.id}">OK</button></div>`;
  }).join("");
  let snooze = "";
  if (cp && open) {
    const until = cp.snoozedUntil && new Date(cp.snoozedUntil) > new Date() ? cp.snoozedUntil : null;
    snooze = `<span class="sb-h-aside snooze-menu"><select data-snooze="${esc(key)}" title="Snooze dims the card until then">
      <option value="">${until ? `Snoozed until ${new Date(until).toLocaleString([], { weekday: "short", hour: "numeric" })}` : "Snooze…"}</option>
      ${until ? '<option value="0">Unsnooze</option>' : ""}
      <option value="4">4 hours</option><option value="24">1 day</option><option value="72">3 days</option><option value="168">1 week</option>
    </select></span>`;
  }
  return `<div class="sb-section"><div class="sb-h">Next${snooze}</div>${html}</div>`;
}

const REVIEW_VERBS = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed" };
const LONG_COMMENT = 600;
const LONG_PARENT = 120;

// What people said on the PR: comments, reviews that came with a note, and each open code thread
// as its latest comment from someone else, under the comment it answers, and answered once your
// reply is the thread's last word.
function conversation(data) {
  const comments = (data.conversation?.nodes || []).map((c) => ({ ...c, at: c.createdAt }));
  const reviews = (data.reviews?.nodes || []).filter((r) => r.body?.trim()).map((r) => ({ ...r, at: r.submittedAt, verb: REVIEW_VERBS[r.state] }));
  const threads = (data.reviewThreads?.nodes || []).filter((t) => !t.isResolved).flatMap((t) => {
    const nodes = t.comments?.nodes || [];
    const last = nodes.filter((c) => fromOthers(c.author)).at(-1);
    const myReplies = nodes.slice(nodes.indexOf(last) + 1).filter((c) => !fromOthers(c.author));
    return last ? [{ ...last, at: last.createdAt, where: `${t.path}${t.line ? `:${t.line}` : ""}`, parent: nodes[nodes.indexOf(last) - 1],
      rootId: t.root?.nodes?.[0]?.databaseId, settled: !fromOthers(nodes.at(-1).author), myReplies }] : [];
  });
  return [...comments, ...reviews, ...threads].filter((c) => c.at && !isBot(c.author)).sort((a, b) => a.at.localeCompare(b.at));
}

function parentHtml(p) {
  if (!p) return "";
  const body = (p.body || "").replace(/<!--[\s\S]*?-->/g, "").trim();
  const clamped = (body.length > LONG_PARENT || body.includes("\n")) && !longOpen.has(p.id);
  return `<div class="cv-parent${clamped ? " clamped" : ""}">
    <div class="cv-meta"><strong>${fromOthers(p.author) ? esc(p.author.login) : "You"}</strong><a href="${esc(p.url || "")}" target="_blank" rel="noopener">${agoSpan(p.createdAt)}</a></div>
    <div class="cv-body">${fmtMarkdown(body)}</div>
    ${clamped ? `<button type="button" class="cv-more" data-cv-more="${esc(p.id)}">Show all</button>` : ""}</div>`;
}

function commentHtml(c, full) {
  const field = `cv-${c.id}`;
  const body = (c.body || "").replace(/<!--[\s\S]*?-->/g, "").trim();
  const long = body.length > LONG_COMMENT && !longOpen.has(c.id);
  const mine = !fromOthers(c.author);
  const reply = replying.has(c.id)
    ? `${textField(field, c.where ? "" : `@${c.author.login} `)}<div class="nc-actions">
        <button type="button" class="nc-run primary" data-pr-action="post_reply" data-field="${esc(field)}" data-reply-to="${esc(c.id)}"${c.where ? ` data-comment-id="${esc(c.rootId)}"` : ""}>Post</button>
        <button type="button" class="nc-quiet" data-cv-cancel="${esc(c.id)}">Cancel</button></div>`
    : answered.has(c.id) ? (full ? "" : `<div class="cv-reply"><div class="cv-meta"><strong>You</strong><span>replied · answered</span></div>
        <div class="cv-body">${fmtMarkdown(answered.get(c.id))}</div></div>`)
    : c.myReplies?.length ? c.myReplies.map((r) => `<div class="cv-reply"><div class="cv-meta"><strong>You</strong><span>replied</span>${agoSpan(r.createdAt)}</div>
        <div class="cv-body">${fmtMarkdown((r.body || "").replace(/<!--[\s\S]*?-->/g, "").trim())}</div></div>`).join("")
    : mine ? "" : `<div class="nc-actions"><button type="button" data-cv-reply="${esc(c.id)}">Reply</button></div>`;
  return `<div class="cv-item${mine ? " mine" : ""}${answered.has(c.id) ? " answered" : ""}">
    ${c.where ? `<div class="cv-where">on <code>${esc(c.where)}</code></div>` : ""}
    ${parentHtml(c.parent)}
    <div class="cv-meta">${c.author.avatarUrl ? `<img src="${esc(c.author.avatarUrl)}" alt="">` : ""}<strong>${esc(c.author.login)}</strong>
      ${c.verb ? `<span>${esc(c.verb)}</span>` : ""}<a href="${esc(c.url || "")}" target="_blank" rel="noopener">${agoSpan(c.at)}</a></div>
    ${body.trim() ? `<div class="cv-body">${fmtMarkdown(long ? `${body.slice(0, LONG_COMMENT)}…` : body)}</div>` : ""}
    ${long ? `<button type="button" class="cv-more" data-cv-more="${esc(c.id)}">Show all</button>` : ""}
    ${reply}</div>`;
}

// Comments from others since you last said something, to read and answer; never a next step.
function conversationSection(pr) {
  const key = prKey(pr);
  const data = detailCache.get(key)?.data;
  if (!data?.conversation) return "";
  const items = conversation(data);
  const since = [pr.viewerLatestReview?.submittedAt, ...items.filter((c) => !c.where && !fromOthers(c.author)).map((c) => c.at)]
    .filter(Boolean).sort().at(-1) || "";
  const waiting = (c) => (c.where ? !c.settled : fromOthers(c.author) && c.at > since);
  const open = items.filter((c) => waiting(c) || replying.has(c.id) || answered.has(c.id));
  if (!items.length) return "";
  const all = earlierShown.has(key);
  if (!open.length) {
    return `<div class="sb-section"><button type="button" class="sb-h cv-toggle${all ? "" : " collapsed"}" data-cv-earlier="${esc(key)}"
      aria-expanded="${all}">${LANE_CHEVRON}Conversation · ${items.length}</button>${all ? items.map((c) => commentHtml(c, true)).join("") : ""}</div>`;
  }
  const shown = all ? items : open;
  const more = !all && items.length > open.length
    ? `<button type="button" class="cv-more" data-cv-earlier="${esc(key)}">Show earlier</button>` : "";
  return `<div class="sb-section"><div class="sb-h">Conversation</div>${shown.map((c) => commentHtml(c, all)).join("")}${more}</div>`;
}

// Your reply counts as an answer right away; the timeline read catches up after.
function noteReply(key, commentId, body) {
  replying.delete(commentId);
  answered.set(commentId, body);
  const cached = detailCache.get(key);
  if (cached?.data?.conversation) {
    const thread = (cached.data.reviewThreads?.nodes || []).find((t) => t.comments?.nodes?.some((c) => c.id === commentId));
    (thread ? thread.comments : cached.data.conversation).nodes.push({ id: `local-${Date.now()}`, body,
      createdAt: new Date().toISOString(), author: { __typename: "User", login: state.viewer } });
  }
}

// A failed read leaves out the description, conversation, and draft, so say why.
function detailErrorSection(pr) {
  const d = detailCache.get(prKey(pr));
  if (!d?.error) return "";
  return `<div class="sb-section"><p class="nc-error">Couldn't load this PR's details: ${esc(d.error)}</p>
    <div class="nc-actions"><button type="button" data-detail-retry${d.loading ? " disabled" : ""}>${d.loading ? "Retrying…" : "Retry"}</button></div></div>`;
}

function descriptionOpen() {
  try { return localStorage.getItem(DESCRIPTION_OPEN_KEY) !== "0"; } catch { return true; }
}

function descriptionSection(pr) {
  if (!isReviewPr(pr)) return "";
  const body = detailCache.get(prKey(pr))?.data?.bodyHTML || "";
  if (!body.trim()) return "";
  const open = descriptionOpen();
  return `<div class="sb-section"><button type="button" class="sb-h cv-toggle${open ? "" : " collapsed"}" data-description-toggle
    aria-expanded="${open}">${LANE_CHEVRON}Description</button>${open ? `<div class="cv-body">${safeHtml(body, detailsOpen.get(prKey(pr)))}</div>` : ""}</div>`;
}

const AUTO_BY = { review: "Set by the pre-review", you: "Set by you" };

// The checkbox, with why it's set: on hover when that's just history, in view when it changes what happens.
function autoApproveHtml(pr, held) {
  const setting = serverPr(pr)?.autoApprove;
  if (!setting || pr.mergedAt || !isReviewPr(pr)) return "";
  const rule = state.serverState?.config?.approveRereview;
  const blocked = automationHeld() ? "Held: Shipyard isn't acting on its own until you turn it on."
    : !rule ? 'Off for every PR. Turn it on in <a href="#settings/rules/reviews">Settings</a>.' : "";
  const why = AUTO_BY[setting.by] ? `${AUTO_BY[setting.by]}${setting.why ? `: ${setting.why}` : "."}`
    : setting.on ? "On because your last review approved it." : "Off because your last review didn't approve it.";
  const note = blocked || (held && setting.on ? `Waits for you here: ${esc(held)}.` : "");
  return `<div class="sb-auto"><label title="${esc(why)}"><input type="checkbox" data-auto-approve="${esc(prKey(pr))}"${setting.on && rule ? " checked" : ""}${rule ? "" : " disabled"}>
      Auto-approve when a re-review finds my review addressed (doesn't merge)</label>${note ? `<div class="auto-why">${note}</div>` : ""}</div>`;
}

// With no review card to hold it, the checkbox gets a section of its own.
function autoApproveSection(pr) {
  if ((serverPr(pr)?.cards || []).some((c) => c.pass === "pre_review" || c.pass === "re_review")) return "";
  const html = autoApproveHtml(pr);
  return html && `<div class="sb-section"><div class="sb-h">Auto-approve</div>${html}</div>`;
}

export function renderSidebar() {
  const el = $("#sidebar");
  const pr = sidebarKey && findPr(sidebarKey);
  if (!pr) {
    if (sidebarKey) { sidebarKey = null; document.body.classList.remove("sidebar-open"); }
    if (lastSidebarHtml) { el.innerHTML = ""; lastSidebarHtml = ""; }
    return;
  }
  loadDetail(sidebarKey);
  markSeen(pr);
  const html = sidebarHeader(pr) + nextSection(pr) + autoApproveSection(pr) + detailErrorSection(pr) + descriptionSection(pr) + conversationSection(pr);
  if (html === lastSidebarHtml) return;
  // Re-rendering on every pushed update must not eat what you're typing.
  const active = document.activeElement;
  const field = el.contains(active) ? active.dataset.field : null;
  const caret = field && "selectionStart" in active ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = el.scrollTop;
  el.innerHTML = html;
  lastSidebarHtml = html;
  el.scrollTop = scroll;
  if (field) {
    const again = el.querySelector(`[data-field="${CSS.escape(field)}"]`);
    if (again) {
      again.focus();
      if (caret && again.setSelectionRange) again.setSelectionRange(...caret);
    }
  }
}

// Show a change to the server's copy of a PR now, and keep it through pushes until the server
// answers; a refusal puts back what the server last pushed and shows the error.
function changeThen(key, change, url, body, title) {
  const edit = () => {
    const pr = key && findPr(key);
    const cp = pr && serverPr(pr);
    if (cp) change(pr, cp);
  };
  edit();
  state.inFlightEdits.add(edit);
  render();
  return busy(null, async () => {
    try {
      await apiCall(url, body);
      state.inFlightEdits.delete(edit);
    } catch (err) {
      state.inFlightEdits.delete(edit);
      applyServerPrs();
      render();
      throw err;
    }
  }, title);
}

// A dismissed or undone card leaves at once.
function dropThen(pr, id, url, title, undo) {
  return changeThen(pr && prKey(pr), (pr, cp) => {
    cp.cards = (cp.cards || []).filter((c) => String(c.id) !== id);
    cp.handled = (cp.handled || []).filter((c) => String(c.id) !== id);
    if (undo === "enable_auto_merge") Object.assign(pr, { autoMergeRequest: null, viewerCanEnableAutoMerge: true });
  }, url, undefined, title);
}

const fieldValue = (field) => {
  const el = $("#sidebar").querySelector(`[data-field="${CSS.escape(field)}"]`);
  return el ? el.value : drafts.get(field);
};

$("#sidebar").addEventListener("input", (e) => {
  const field = e.target.dataset?.field;
  if (field) drafts.set(field, e.target.value);
  const ready = field?.endsWith("-reviewers") && $("#sidebar").querySelector(`[data-pr-action="mark_ready"][data-field="${CSS.escape(field.slice(0, -"-reviewers".length))}"]`);
  if (ready) ready.textContent = readyLabel(pickedReviewers(e.target.value).length);
});

$("#sidebar").addEventListener("change", async (e) => {
  const t = e.target;
  if (t.dataset.field) drafts.set(t.dataset.field, t.value);
  if (t.dataset.field?.endsWith("-event")) renderSidebar();
  if (t.dataset.snooze !== undefined && t.value !== "") {
    const hours = Number(t.value) || null;
    const until = hours && new Date(Date.now() + hours * 3600e3).toISOString();
    await changeThen(t.dataset.snooze, (pr, cp) => {
      cp.snoozedUntil = until || null;
      if (until) cp.chip = { kind: "snoozed", label: `Snoozed · ${new Date(until).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`, until };
      else if (cp.chip?.kind === "snoozed") cp.chip = null;
    }, `api/snooze?key=${encodeURIComponent(t.dataset.snooze)}`, { hours }, "Couldn't snooze");
  }
  if (t.dataset.autoApprove !== undefined) {
    const on = t.checked;
    await changeThen(t.dataset.autoApprove, (pr, cp) => {
      if (cp.autoApprove) cp.autoApprove = { ...cp.autoApprove, on, by: "you", why: null };
    }, `api/auto-approve?key=${encodeURIComponent(t.dataset.autoApprove)}`, { on }, "Couldn't change auto-approve");
  }
  if (t.dataset.mergeOnApprove !== undefined) localStorage.setItem(MERGE_ON_APPROVE_KEY, t.checked ? "1" : "0");
});

$("#sidebar").addEventListener("toggle", (e) => {
  const i = e.target.dataset?.details;
  if (i === undefined || !sidebarKey) return;
  const open = detailsOpen.get(sidebarKey) || new Set();
  if (e.target.open) open.add(Number(i)); else open.delete(Number(i));
  detailsOpen.set(sidebarKey, open);
}, true);

$("#sidebar").addEventListener("click", async (e) => {
  const t = (sel) => e.target.closest(sel);
  const key = sidebarKey;
  const pr = key && findPr(key);
  let btn;
  if (t("[data-close]")) return closeSidebar();
  if ((btn = t("[data-agent-start]"))) {
    const node = btn.dataset.node ? `&node=${encodeURIComponent(btn.dataset.node)}` : "";
    const before = new Set((serverPr(pr)?.cards || []).map((c) => c.id));
    return busy(btn, async () => {
      const data = await apiCall(`api/agent-session?key=${encodeURIComponent(key)}${node}`);
      const target = data.session ? data : await sessionStarted(key, before);
      if (state.agent.mode === "command") await openAgent(target.path, target.session);
      else window.location.href = agentUrl(target.path, target.session);
    }, `Couldn't open ${agentName()}`);
  }
  if ((btn = t("[data-continue]"))) {
    // Log it; the link itself opens the session (or the server runs the command).
    apiCall(`api/pr-action?key=${encodeURIComponent(key)}&action=continue`, {}).catch(() => {});
    if (btn.dataset.agentSession) {
      e.preventDefault();
      await busy(btn, () => openAgent(btn.dataset.agentPath, btn.dataset.agentSession));
    }
    return;
  }
  if ((btn = t("button.wt-open"))) return busy(btn, () => openInApp(btn.dataset.target));
  if ((btn = t("[data-fill]"))) {
    drafts.set(btn.dataset.fill, btn.dataset.text);
    const box = $("#sidebar").querySelector(`textarea[data-field="${CSS.escape(btn.dataset.fill)}"]`);
    if (box) box.value = btn.dataset.text;
    return;
  }
  if (t("[data-detail-retry]")) {
    rereadDraft(key);
    return renderSidebar();
  }
  if ((btn = t("[data-cv-reply]"))) {
    replying.add(btn.dataset.cvReply);
    renderSidebar();
    const box = $("#sidebar").querySelector(`textarea[data-field="cv-${CSS.escape(btn.dataset.cvReply)}"]`);
    box?.focus();
    box?.setSelectionRange(box.value.length, box.value.length);
    return;
  }
  if ((btn = t("[data-cv-cancel]"))) {
    replying.delete(btn.dataset.cvCancel);
    drafts.delete(`cv-${btn.dataset.cvCancel}`);
    return renderSidebar();
  }
  if ((btn = t("[data-cv-more]"))) { longOpen.add(btn.dataset.cvMore); return renderSidebar(); }
  if ((btn = t("[data-description-toggle]"))) {
    try { localStorage.setItem(DESCRIPTION_OPEN_KEY, descriptionOpen() ? "0" : "1"); } catch { /* storage unavailable */ }
    return renderSidebar();
  }
  if ((btn = t("[data-cv-earlier]"))) {
    const k = btn.dataset.cvEarlier;
    if (!earlierShown.delete(k)) earlierShown.add(k);
    return renderSidebar();
  }
  if ((btn = t("[data-show-diff]"))) { shownDiffs.add(btn.dataset.showDiff); return renderSidebar(); }
  if ((btn = t("[data-copy]"))) {
    const card = (serverPr(pr)?.cards || []).find((c) => String(c.id) === btn.dataset.copy);
    try { await navigator.clipboard.writeText(card?.raw || ""); btn.textContent = "Copied"; } catch { showError("Copy failed; select the text instead."); }
    return;
  }
  if ((btn = t("[data-run-pass]"))) {
    const node = btn.dataset.node ? `&node=${encodeURIComponent(btn.dataset.node)}` : "";
    const pass = btn.dataset.runPass;
    const shown = new Set((serverPr(pr)?.cards || []).map((c) => c.id));
    return changeThen(key, (pr, cp) => {
      const replaced = (c) => shown.has(c.id) && c.pass === pass && (["offer", "error", "raw"].includes(c.kind) || pass === "new_session");
      cp.cards = (cp.cards || []).filter((c) => !replaced(c));
      if (cp.cards.some((c) => c.pass === pass && !shown.has(c.id))) return;
      cp.cards.push({ id: `starting-${pass}`, kind: "running", pass });
      cp.running = true;
    }, `api/run-pass?key=${encodeURIComponent(key)}&pass=${encodeURIComponent(pass)}${node}`, undefined, `Couldn't ask ${agentName()}`);
  }
  if ((btn = t("[data-suggest-on]"))) {
    const { path, value } = SUGGESTIONS[btn.dataset.suggestOn];
    return busy(btn, () => saveSetting(path, { value }), "Couldn't turn it on");
  }
  if ((btn = t("[data-suggest-dismiss]"))) {
    saveStoredSet(SUGGEST_DISMISSED_KEY, dismissedSuggestions().add(btn.dataset.suggestDismiss));
    lastSidebarHtml = "";
    return renderSidebar();
  }
  if ((btn = t("[data-dismiss-approval]"))) {
    return changeThen(btn.dataset.dismissApproval, (pr, cp) => { cp.steps = (cp.steps || []).filter((s) => !s.approval && !s.closed); },
      `api/dismiss-approval?key=${encodeURIComponent(btn.dataset.dismissApproval)}`);
  }
  if ((btn = t("[data-dismiss]"))) return dropThen(pr, btn.dataset.dismiss, `api/dismiss?card=${btn.dataset.dismiss}`);
  if ((btn = t("[data-cancel-wait]"))) return busy(btn, () => apiCall(`api/cancel-wait?card=${btn.dataset.cancelWait}`));
  if ((btn = t("[data-undo]"))) {
    const undone = (serverPr(pr)?.handled || []).find((c) => String(c.id) === btn.dataset.undo)?.handled?.action;
    return dropThen(pr, btn.dataset.undo, `api/undo?card=${btn.dataset.undo}`, "Couldn't undo", undone);
  }
  if ((btn = t("button.nc-run"))) {
    // A button that throws away writing asks once more, on itself.
    if (btn.dataset.confirm && !btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = btn.dataset.confirm;
      btn.classList.add("nc-confirm");
      return;
    }
    const action = btn.dataset.action || btn.dataset.prAction;
    const finishing = FINISHING[action] && key;
    if (finishing && inFlight.has(key)) return;
    const field = btn.dataset.field;
    const payload = {};
    if (field && TEXT_ACTIONS.has(action)) payload.body = fieldValue(field) || "";
    if (action === "submit_review" || action === "submit_draft_review") payload.event = fieldValue(`${field}-event`) || "COMMENT";
    if (btn.dataset.reviewId) payload.review_id = btn.dataset.reviewId;
    if (btn.dataset.commentId) payload.comment_id = btn.dataset.commentId;
    if ((action === "approve" || payload.event === "APPROVE") && field) payload.merge = !!$(`#sidebar [data-merge-on-approve="${field}"]`)?.checked;
    if (btn.dataset.reviewers) payload.reviewers = btn.dataset.reviewers.split(",");
    if (btn.dataset.runs) payload.runs = btn.dataset.runs.split(",");
    if (btn.dataset.method) payload.method = btn.dataset.method;
    if (action === "mark_ready" && field) payload.reviewers = pickedReviewers(fieldValue(`${field}-reviewers`));
    const cp = pr && serverPr(pr);
    const cards = cp?.cards;
    const card = (cards || []).find((c) => String(c.id) === (btn.dataset.card || btn.dataset.doneCard));
    const reviewState = REVIEW_STATES[action === "submit_review" || action === "submit_draft_review" ? payload.event : action];
    // GitHub's data catches up in a second or two; show the result now.
    const before = cp && { cards: cp.cards, steps: cp.steps, ownerReview: cp.ownerReview, chip: cp.chip };
    const settled = STEPS_SETTLED[action];
    const edit = () => {
      const pr = findPr(key);
      const cp = pr && serverPr(pr);
      if (cp && settled) cp.steps = (cp.steps || []).filter((s) => !settled.includes(s.kind));
      if (cp && action === "nudge" && cp.chip?.kind === "nudge") cp.chip = null;
      if (cp && card) cp.cards = (cp.cards || []).filter((c) => c.id !== card.id);
      if (!pr || pr.mergedAt || pr.state === "CLOSED") return;
      if (action === "rerequest_review") markRequested(pr, payload.reviewers || card?.payload?.reviewers);
      if (reviewState) markReviewed(pr, reviewState);
      if (action === "mark_ready") {
        pr.isDraft = false;
        markRequested(pr, payload.reviewers);
      }
      if (action === "merge") markMerged(pr);
      if (action === "enable_auto_merge") pr.autoMergeRequest = { enabledAt: new Date().toISOString() };
      if (CHECKS_RESTART.has(action)) markChecksRunning(pr);
    };
    edit();
    state.inFlightEdits.add(edit);
    const replyTo = btn.dataset.replyTo;
    const touchesDetail = replyTo || action.endsWith("draft_comment") || action === "submit_draft_review";
    const cached = touchesDetail && detailCache.get(key);
    const detailBefore = cached?.data && structuredClone(cached.data);
    if (replyTo) noteReply(key, replyTo, payload.body);
    if (action === "edit_draft_comment" || action === "delete_draft_comment" || action === "submit_draft_review") updateDraft(key, action, payload);
    if (finishing) {
      inFlight.add(key);
      closeSidebar();
    } else render();
    const title = finishing ? `Couldn't ${FINISHING[action]} on ${key}` : undefined;
    const reopen = finishing ? { label: "Reopen", run: () => openSidebar(key) } : null;
    return busy(null, async () => {
      let data;
      try {
        data = btn.dataset.prAction
          ? await apiCall(`api/pr-action?key=${encodeURIComponent(key)}&action=${encodeURIComponent(action)}${btn.dataset.doneCard ? `&card=${encodeURIComponent(btn.dataset.doneCard)}` : ""}`, { payload })
          : await apiCall(`api/card-action?card=${btn.dataset.card}&index=${btn.dataset.index}`, { payload });
      } catch (err) {
        state.inFlightEdits.delete(edit);
        if (cp) Object.assign(cp, before);
        if (replyTo) { answered.delete(replyTo); replying.add(replyTo); }
        if (detailBefore) cached.data = detailBefore;
        applyServerPrs();
        render();
        throw err;
      }
      // The server pushed what the action changed before it answered.
      state.inFlightEdits.delete(edit);
      if (data?.queued) return;
      if (data?.warning) showError(data.warning, "Not merged");
      if (field) drafts.delete(field);
      if (action === "mark_ready") drafts.delete(`${field}-reviewers`);
      if (data?.merged === "merged" && pr) markMerged(pr);
      if (data?.merged === "auto_merge" && pr) pr.autoMergeRequest = { enabledAt: new Date().toISOString() };
      if (touchesDetail) rereadDraft(key);
      if (action === "submit_draft_review") {
        drafts.delete(`${field}-event`);
        if (pr?.pendingReviews) pr.pendingReviews.nodes = pr.pendingReviews.nodes.filter((r) => r.author?.login !== state.viewer);
      }
      render();
    }, title, reopen).finally(() => inFlight.delete(key));
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !sidebarKey || document.querySelector("dialog[open]")) return;
  // Hand focus back to the card only when the keyboard had taken it into the sidebar; a card opened
  // with the mouse would otherwise pick up a focus ring that reads as still selected.
  const key = sidebarKey;
  const within = $("#sidebar").contains(document.activeElement);
  if (!within) document.activeElement?.blur?.();
  closeSidebar();
  if (within) document.querySelector(`.card[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
});

// A click on the board's empty space closes the sidebar; cards and controls keep their own behavior.
document.addEventListener("click", (e) => {
  // A sidebar button may re-render before this runs, detaching its target.
  if (!sidebarKey || !e.target.isConnected || document.querySelector("dialog[open]")) return;
  if (e.target.closest("#sidebar, .card[data-key], dialog, a, button, input, select, textarea, label, summary")) return;
  closeSidebar();
});
