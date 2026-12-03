// The PR sidebar: next steps, proposals, the pinned session, and activity.
import { $, saveStoredSet, state, storedSet } from "./base.js";
import { AGENT_ICONS, agoSpan, BACK_ICON, busy, clip, CLOSE_ICON, COLLAPSE_ICON, DEFAULT_AGENT_ICON, esc, EXPAND_ICON, fmtCode, GITHUB_ICON, safeHtml, showError, timeAgo } from "./html.js";
import { apiCall, apiGet, apiJson, apiPost, automationHeld, saveSetting, worktreeFor } from "./server.js";
import { prKey } from "./data.js";
import { agentName, serverPr, serverSteps, failingChecks, findPr, isReviewPr, markMerged, markSeen, markRequested, markReviewed, REVIEW_STATES, rollupState, stageOf } from "./prs.js";
import { agentUrl, ciLook, openAgent, openCheckoutButton, openInApp, render } from "./board.js";

// One component whose sections appear when the server is connected, like the
// worktree icons: Header, Next, Auto-approve, PR session, Activity.
export let sidebarKey = null;

const drafts = new Map();       // unsent text (edited replies), by field id

// Text you typed and haven't sent; a review's event choice and a session pick are not text.
export const hasUnsentText = () => [...drafts].some(([field, value]) =>
  !field.endsWith("-event") && !field.startsWith("pin-") && String(value || "").trim());

const shownDiffs = new Set();   // proposals whose diff was shown; Apply fix waits for that

const detailCache = new Map();  // key -> { updatedAt, loading, data, error }

let sessionChoices = null;      // { key, sessions } while the re-pin picker is open

let lastSidebarHtml = "";

// Expanded, the sidebar widens and splits into sections, so comments and threads have room.
const WIDE_KEY = "ghpr.sidebarWide";
let wide = (() => { try { return localStorage.getItem(WIDE_KEY) === "1"; } catch { return false; } })();
let section = "next";
const SECTIONS = { next: "Next", draft: "My draft review", conversation: "Conversation", threads: "Threads", checks: "Checks" };
const checkLogs = new Map();  // key -> { failing, loading, data, error }, read when Checks shows
const showResolved = new Set();  // PR keys whose resolved threads are shown

function setWide(on) {
  wide = on;
  try { localStorage.setItem(WIDE_KEY, on ? "1" : "0"); } catch { /* private mode */ }
  document.body.classList.toggle("sidebar-wide", on);
}

const AUTO_HELD_LABELS = { approve: "Auto-approve", rerun_checks: "Auto re-run", apply_fix: "Auto-fix",
  enable_auto_merge: "Auto-merge" };

const ACTION_LABELS = {
  rerun_checks: "Re-run failed jobs", apply_fix: "Apply fix and push", post_reply: "Post reply",
  approve: "Approve", comment_unresolved: "Comment on unresolved", submit_review: "Submit as review",
  enable_auto_merge: "Enable auto-merge", merge: "Merge", mark_ready: "Mark ready", nudge: "Post nudge",
  rerequest_review: "Re-request review",
};

// Actions that put words in front of someone show the full text, editable, before they post.
const TEXT_ACTIONS = new Set(["post_reply", "comment_unresolved", "submit_review", "nudge", "approve"]);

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
const mergeOnApprove = () => localStorage.getItem(MERGE_ON_APPROVE_KEY) === "1";

const RUN_LABELS = { feedback: "Plan the response", ci_failed: "Diagnose CI", pre_review: "Run pre-review", re_review: "Run re-review" };
const runPassButton = (pass, cls) => `<button type="button" class="${cls}" data-run-pass="${esc(pass)}" title="Asks ${esc(agentName())} and shows you its answer">${RUN_LABELS[pass] || `Ask ${esc(agentName())}`}</button>`;

export const PASS_LABELS = { feedback: "Plan for the feedback", ci_failed: "Why CI failed", pre_review: "Pre-review", re_review: "Re-review", new_session: "New session", conflicts: "Conflict resolution" };

const HOW_PINNED = { "pr-url": "opened this PR", branch: "ran gh pr create for this branch",
  latest: "latest in the checkout", manual: "picked by you", shipyard: "started by Shipyard", review: "review worktree",
  stack: "opened another PR in this stack" };

export function openSidebar(key) {
  sidebarKey = key;
  document.body.classList.toggle("sidebar-wide", wide);
  sessionChoices = null;
  document.body.classList.add("sidebar-open");
  render();
  $("#sidebar").scrollTop = 0;
  document.querySelector(".card.selected")?.scrollIntoView({ block: "nearest" });
}

export function closeSidebar() {
  sidebarKey = null;
  document.body.classList.remove("sidebar-open");
  render();
}

// Actions that change what the timeline read shows; a reaction doesn't touch the PR's updatedAt.
const DETAIL_ACTIONS = new Set(["post_reply", "resolve_thread", "react", "edit_draft_comment", "delete_draft_comment",
  "submit_draft_review", "discard_draft_review", "apply_suggestion", "add_draft_comment"]);
const DRAFT_TEXT = new Set(["edit_draft_comment", "submit_draft_review", "add_draft_comment"]);

function refreshDetail(key) {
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
  detailCache.set(key, { updatedAt: pr.updatedAt, loading: true, data: cached?.data || null });
  let entry;
  try {
    const { node } = await apiGet(`api/timeline?id=${encodeURIComponent(pr.id)}`);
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

// A new session with the rule's prompt typed in; agents without a prompt URL resume instead.
function promptButton(pr, rule, verb, cls = "") {
  const url = state.agent?.prompt_url;
  const template = state.rules?.[rule]?.prompt;
  if (!url || !template) return continueButton(pr, cls);
  const prompt = template.replaceAll("{url}", pr.url).replaceAll("{repo}", pr.repository?.nameWithOwner || "")
    .replaceAll("{number}", pr.number).replaceAll("{branch}", pr.headRefName || "").replaceAll("{base}", pr.baseRefName || "");
  // A pin can sit in a clone that has since switched off your branch.
  const review = isReviewPr(pr);
  const path = (review ? continueTarget(pr)?.path || worktreeFor(pr)?.path || serverPr(pr)?.path : worktreeFor(pr)?.path) || "";
  const link = url.replaceAll("{prompt}", encodeURIComponent(prompt));
  const make = path || review ? "" : ` data-make-worktree="${esc(link)}"`;
  const href = link.replaceAll("{path}", encodeURIComponent(path));
  return `<a class="btn-link ${cls}" data-continue="${esc(prKey(pr))}"${make} href="${esc(href)}" title="${esc(prompt)}">${esc(verb)} in new session</a>`;
}

function sidebarHeader(pr) {
  const key = prKey(pr);
  const cp = serverPr(pr);
  const wt = worktreeFor(pr);
  const comments = pr.comments?.totalCount || 0;
  const open = serverPr(pr)?.openThreads || 0;
  const jump = (to, text) => wide ? `<span>${text}</span>` : `<button type="button" class="sb-jump" data-section="${to}">${text}</button>`;
  const size = pr.additions != null
    ? `<span><span class="f-add">+${pr.additions}</span> <span class="f-del">−${pr.deletions}</span> · ${pr.changedFiles} file${pr.changedFiles === 1 ? "" : "s"}</span>` : "";
  let launch = `<a class="wt-link" href="${esc(pr.url)}" target="_blank" rel="noopener" title="Open on GitHub">${GITHUB_ICON}<span>GitHub</span></a>`;
  const target = continueTarget(pr);
  const icon = AGENT_ICONS[state.agent?.sessions] || DEFAULT_AGENT_ICON;
  if (target) launch += sessionLink(target.path, target.session, `${icon}<span>${esc(agentName())}</span>`, "wt-link wt-agent", key);
  const checkout = wt || (cp?.path ? { path: cp.path, workspace: null, main: false } : null);
  if (checkout) launch += openCheckoutButton(checkout, state.launcher.name || "Open");
  return `
    <div class="sb-top">
      <button type="button" class="sb-back" data-close>${BACK_ICON}Board</button>
      <div class="sb-where">${esc(pr.repository?.nameWithOwner || "")} · #${pr.number} · ${esc(pr.headRefName || "")}</div>
      <button type="button" class="sb-close sb-expand" data-expand title="${wide ? "Collapse" : "Expand to read comments and threads"}" aria-label="${wide ? "Collapse" : "Expand"}" aria-pressed="${wide}">${wide ? COLLAPSE_ICON : EXPAND_ICON}</button>
      <button type="button" class="sb-close" data-close title="Close (Esc)" aria-label="Close">${CLOSE_ICON}</button>
    </div>
    <div class="sb-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">${fmtCode(pr.title)}</a></div>
    <div class="sb-state"><span>${esc(stageOf(pr))}</span>${checksText(pr)}${size}${comments ? jump("conversation", `${comments} comment${comments === 1 ? "" : "s"}`) : ""}${open ? jump("threads", `${open} open thread${open === 1 ? "" : "s"}`) : ""}</div>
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

function proposalHtml(pr, card, p, i, bare = false, lead = false) {
  if (p.action === "continue") return p.reason ? `<p class="nc-reason">${fmtCode(p.reason)}</p>` : "";
  if (p.action === "finish_on_github") {
    const n = p.payload?.comments || 0;
    const drafted = p.payload?.error ? esc(p.payload.error)
      : n ? `Drafted on GitHub as a pending review with ${n} comment${n === 1 ? "" : "s"}, visible only to you. Edit it here or on GitHub, then submit.`
      : "Drafted on GitHub as a pending review with only a summary, visible only to you. Edit it here or on GitHub, then submit.";
    return `
    <div class="nc-proposal">
      <p class="nc-reason">${drafted}</p>
      <div class="nc-actions">${p.payload?.error ? "" : `<button type="button" class="primary" data-section="draft">Edit draft review</button>`}<a class="btn-link${p.payload?.error ? " primary" : ""}" href="${esc(`${pr.url}/files`)}" target="_blank" rel="noopener">Finish review on GitHub</a></div>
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
  if (p.action === "approve" && !pr.autoMergeRequest && pr.author?.__typename === "Bot") {
    body += `<label class="nc-check" title="Turns auto-merge on with the approval, or merges right away when GitHub has nothing left to wait for. When a check GitHub doesn't require is failing or running, Shipyard merges once it passes.">
      <input type="checkbox" data-merge-on-approve="${field}"${mergeOnApprove() ? " checked" : ""}> Merge once green</label>`;
  }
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
  if (p.action === "approve") button += `<a class="btn-link" href="${esc(`${pr.url}/files`)}" target="_blank" rel="noopener">Finish review on GitHub</a>`;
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
    : kinds.includes("resolve_conflicts") ? promptButton(pr, "resolve_conflicts", "Resolve conflicts") : "";
}

function serverCardHtml(pr, card, first) {
  const cls = `next-card${first ? " first" : ""}`;
  const dismiss = `<button type="button" class="sb-close nc-x" data-dismiss="${card.id}" title="Dismiss" aria-label="Dismiss">${CLOSE_ICON}</button>`;
  const title = esc(PASS_LABELS[card.pass] || card.title || "Next");
  const viewLog = card.pass === "ci_failed" && failingChecks(pr).length ? `<button type="button" data-section="checks">View log</button>` : "";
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
  const rerequest = card.pass === "feedback" ? (chip?.approval ? afterApprovalButton(pr) : "") + promptButton(pr, "address_feedback", "Address")
    + (chip?.approval ? "" : rerequestButton(chip?.reviewers, card.id)) : "";
  const review = card.pass === "pre_review" || card.pass === "re_review";
  const openKept = card.kept
    ? sessionLink(card.kept.path, card.kept.session, review ? "Open the review session" : "Open the session", "btn-link", prKey(pr)) : "";
  const vi = verdictProposal(card);
  const verdict = vi >= 0 ? verdictHtml(card.proposals[vi]) : "";
  const held = card.auto_held ? `<p class="nc-held">${AUTO_HELD_LABELS[card.auto_action] || AUTO_HELD_LABELS.approve} is on, but this one waits for you: ${esc(card.auto_held)}.</p>`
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

// With no card from the server, the chip still implies the buttons that fit it.
function derivedCardHtml(pr, chip) {
  if (!chip) return "";
  const key = prKey(pr);
  const field = `d-${key}-${chip.kind}`;
  const run = (action, label, cls = "") => `<button type="button" class="nc-run ${cls}" data-pr-action="${esc(action)}" data-field="${esc(field)}">${esc(label)}</button>`;
  const rerequest = rerequestButton(chip.reviewers, null, chip.kind === "address_feedback" ? "" : "primary");
  let body = "";
  let actionsHtml = "";
  if (chip.kind === "merge") {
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
    const verb = chip.approval ? "approved with comments"
      : pr.reviewDecision === "CHANGES_REQUESTED" ? "requested changes" : "left review comments";
    body = `${chip.reviewers.join(", ")} ${verb}${open ? ` · ${open} open thread${open === 1 ? "" : "s"}` : ""}.`;
    actionsHtml = (chip.approval ? afterApprovalButton(pr) : "") + promptButton(pr, "address_feedback", "Address", chip.approval ? "" : "primary") + (chip.approval
      ? `<button type="button" data-section="conversation">Read the review</button>` : rerequest);
  } else if (chip.kind === "resolve_conflicts") {
    body = `This branch conflicts with ${pr.baseRefName || "its base"}, so it can't merge until they're resolved.`;
    actionsHtml = `<button type="button" class="nc-run primary" data-run-pass="conflicts">Fix conflicts</button>` + promptButton(pr, "resolve_conflicts", "Resolve");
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
      + (chip.kind === "fix_ci" && failingChecks(pr).length ? `<button type="button" data-section="checks">View log</button>` : "");
  } else {
    return "";
  }
  return `<div class="next-card first"><div class="nc-head">${esc(chip.label)}</div><p class="nc-reason">${esc(body)}</p>
    <div class="nc-actions">${actionsHtml}</div>${chip.kind === "review" ? suggestHtml("pre_review") : ""}</div>`;
}

function nextSection(pr) {
  const key = prKey(pr);
  const cp = serverPr(pr);
  const open = !pr.mergedAt;
  // New sessions show under PR session.
  const cards = (cp?.cards || []).filter((c) => c.pass !== "new_session");
  let html = cards.map((c, i) => serverCardHtml(pr, c, i === 0)).join("");
  if (!html && cp) html = derivedCardHtml(pr, serverSteps(pr)[0] || (cp.chip?.kind !== "snoozed" ? cp.chip : null));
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

const AUTO_BY = { review: "Set by the pre-review", you: "Set by you" };

function autoApproveSection(pr) {
  const cp = serverPr(pr);
  const setting = cp?.autoApprove;
  if (!setting || pr.mergedAt || !isReviewPr(pr)) return "";
  const rule = state.serverState?.config?.approveRereview;
  const why = automationHeld() ? "Held: Shipyard isn't acting on its own until you turn it on."
    : !rule ? 'Off for every PR. Turn it on in <a href="#settings/rules/reviews">Settings</a>.'
    : esc(AUTO_BY[setting.by] ? `${AUTO_BY[setting.by]}${setting.why ? `: ${setting.why}` : "."}`
      : setting.on ? "On because your last review approved it." : "Off because your last review didn't approve it.");
  return `<div class="sb-section"><div class="sb-h">Auto-approve</div><div class="sb-auto">
    <label><input type="checkbox" data-auto-approve="${esc(prKey(pr))}"${setting.on && rule ? " checked" : ""}${rule ? "" : " disabled"}>
      Approve on its own when a re-review finds my review addressed</label>
    <div class="auto-why">${why}</div></div></div>`;
}

function sessionSection(pr) {
  if (!state.agent) return "";
  const key = prKey(pr);
  const cp = serverPr(pr);
  const newSession = (cls) => `<button type="button" class="${cls}" data-run-pass="new_session" data-node="${esc(pr.id)}" title="Start a ${esc(agentName())} session about this PR and pin it">New session</button>`;
  if (!cp) {
    return `<div class="sb-section"><div class="sb-h">PR session</div><div class="sb-session">
      <div class="sb-empty">No ${esc(agentName())} session for this PR.</div><div class="nc-actions">${newSession("")}</div></div></div>`;
  }
  const s = cp.session;
  const starting = (cp.cards || []).find((c) => c.pass === "new_session");
  if (starting?.kind === "running") {
    return `<div class="sb-section"><div class="sb-h">PR session</div><div class="sb-session">
      <div class="sb-empty">Starting a new ${esc(agentName())} session…</div></div></div>`;
  }
  const failed = ["error", "raw"].includes(starting?.kind) ? `<p class="nc-error">${esc(starting.error || "Couldn't start the session.")}</p>` : "";
  let picker = "";
  if (sessionChoices?.key === key) {
    picker = sessionChoices.sessions.length
      ? `<div class="nc-actions"><select data-field="pin-${esc(key)}">${sessionChoices.sessions.map((x) =>
          `<option value="${esc(x.id)}"${s?.id === x.id ? " selected" : ""}>${esc(clip(x.title || x.id, 60))} · ${esc(timeAgo(x.updated * 1000))}</option>`).join("")}</select>
          <button type="button" data-pin="${esc(key)}">Pin</button><button type="button" class="nc-quiet" data-repin-cancel>Cancel</button></div>`
      : `<div class="sb-empty">No ${esc(agentName())} sessions in this checkout.</div>`;
  }
  const repin = cp.path ? `<button type="button" class="nc-quiet" data-repin="${esc(key)}">${s ? "Re-pin" : "Pin a session"}</button>` : "";
  let body;
  if (!s) {
    body = `<div class="sb-empty">${cp.path ? `No ${esc(agentName())} session pinned.` : "No local checkout for this PR."}</div>
      <div class="nc-actions">${newSession("")}${repin}</div>`;
  } else {
    const yours = Math.max(0, s.turns - (s.shipyardTurns || 0));
    const ex = cp.exchange;
    const shownAbove = ex && (cp.cards || []).some((c) => c.pass === ex.pass && c.summary === ex.summary);
    body = `
      <div class="sess-title">${esc(s.title || s.id)}</div>
      <div class="sess-meta"><span class="dot ${s.live ? "ok" : "off"}"></span>${s.live ? "active now" : `idle · ${agoSpan(s.updated * 1000)}`}
        · ${yours} yours · ${s.shipyardTurns || 0} Shipyard's${s.how ? ` · ${esc(HOW_PINNED[s.how] || s.how)}` : ""}</div>
      ${ex ? `<div class="sess-exchange"><strong>${esc(PASS_LABELS[ex.pass] || ex.pass)}</strong> · ${agoSpan(ex.at)}${ex.mode === "fork" ? " · in a fork" : ""}${shownAbove ? "" : `<br>${fmtCode(clip(ex.summary || "", 280))}`}</div>` : ""}
      <div class="nc-actions">${repin}
        <button type="button" class="nc-quiet" data-unpin="${esc(key)}" title="Stop using this session for the PR">Unpin</button>${newSession("nc-quiet")}</div>`;
  }
  return `<div class="sb-section"><div class="sb-h">PR session</div><div class="sb-session">${failed}${body}${picker}</div></div>`;
}

function timelineEntries(d) {
  const out = [];
  for (const n of d?.timelineItems?.nodes || []) {
    const who = (x) => x?.login ? `@${x.login}` : "someone";
    switch (n.__typename) {
      case "PullRequestCommit": out.push({ at: n.commit.committedDate, text: `commit: ${n.commit.messageHeadline}` }); break;
      case "PullRequestReview": out.push({ at: n.submittedAt, text: `${who(n.author)} ${{ APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed", DISMISSED: "review dismissed" }[n.state] || "reviewed"}` }); break;
      case "ReviewRequestedEvent": out.push({ at: n.createdAt, text: `review requested from ${n.requestedReviewer?.login ? `@${n.requestedReviewer.login}` : n.requestedReviewer?.name || "a reviewer"}` }); break;
      case "IssueComment": out.push({ at: n.createdAt, text: `${who(n.author)} commented` }); break;
      case "ReadyForReviewEvent": out.push({ at: n.createdAt, text: "marked ready for review" }); break;
      case "ConvertToDraftEvent": out.push({ at: n.createdAt, text: "converted to draft" }); break;
      case "MergedEvent": out.push({ at: n.createdAt, text: `merged by ${who(n.actor)}` }); break;
      case "HeadRefForcePushedEvent": out.push({ at: n.createdAt, text: "force-pushed" }); break;
      case "ReviewDismissedEvent": out.push({ at: n.createdAt, text: "a review was dismissed" }); break;
    }
  }
  return out;
}

function activitySection(pr) {
  const key = prKey(pr);
  const entries = [
    ...timelineEntries(detailCache.get(key)?.data),
    ...(serverPr(pr)?.activity || []).map((a) => ({ at: a.at, text: a.text, shipyard: true })),
  ].filter((e) => e.at).sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 25);
  if (!entries.length) return "";
  return `<div class="sb-section"><div class="sb-h">Activity</div><ul class="sb-activity">${entries.map((e) =>
    `<li><span class="act-when">${agoSpan(e.at)}</span><span>${e.shipyard ? '<span class="act-shipyard">Shipyard</span> ' : ""}${esc(e.text)}</span></li>`).join("")}</ul></div>`;
}

function detailState(key) {
  const d = detailCache.get(key);
  if (d?.data) return null;
  return `<div class="sb-empty">${d?.error ? `Couldn't read the PR from GitHub: ${esc(d.error)}` : "Reading the PR from GitHub…"}</div>`;
}

const REVIEW_VERBS = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed", DISMISSED: "reviewed (dismissed)" };

// Comments and reviews with something to read get a box; the rest of the timeline stays one line each.
function conversationItems(pr, d) {
  const items = [];
  const who = (x) => x?.login ? `@${x.login}` : "someone";
  for (const n of d?.timelineItems?.nodes || []) {
    if (n.__typename === "IssueComment") {
      items.push({ at: n.createdAt, box: true, who: who(n.author), verb: "commented", html: n.bodyHTML, url: n.url, node: n });
    } else if (n.__typename === "PullRequestReview") {
      // A reply in a review thread is its own empty COMMENTED review; Threads shows those.
      if (!n.bodyHTML && n.state === "COMMENTED") continue;
      items.push({ at: n.submittedAt, box: !!n.bodyHTML, who: who(n.author), verb: REVIEW_VERBS[n.state] || "reviewed",
        state: n.state, html: n.bodyHTML, url: n.url, node: n });
    }
  }
  const rich = new Set(["IssueComment", "PullRequestReview"]);
  const events = timelineEntries({ timelineItems: { nodes: (d?.timelineItems?.nodes || []).filter((n) => !rich.has(n.__typename)) } });
  items.push(...events, ...(serverPr(pr)?.activity || []).map((a) => ({ at: a.at, text: a.text, shipyard: true })));
  if (d?.createdAt) items.push({ at: d.createdAt, box: true, who: who(d.author), verb: "opened the PR", html: d.bodyHTML || "<p><em>No description.</em></p>", url: pr.url });
  return items.filter((e) => e.at).sort((a, b) => new Date(b.at) - new Date(a.at));
}

function conversationPane(pr) {
  const key = prKey(pr);
  const loading = detailState(key);
  if (loading) return loading;
  const field = `cv-${key}`;
  const compose = `<div class="cv-compose">${textField(field, "")}<div class="nc-actions">
    <button type="button" class="nc-run primary" data-pr-action="post_reply" data-field="${esc(field)}">Comment</button>
    <span class="sb-empty">Posts on the PR as you.</span></div></div>`;
  return compose + `<ol class="cv">${conversationItems(pr, detailCache.get(key).data).map((e) => e.box
    ? `<li class="cv-box${e.state ? ` cv-${e.state.toLowerCase()}` : ""}"><div class="cv-h"><strong>${esc(e.who)}</strong> ${esc(e.verb)}
        <span class="cv-aside">${agoSpan(e.at)}${e.url ? ` · <a href="${esc(e.url)}" target="_blank" rel="noopener">GitHub</a>` : ""}</span></div>
        <div class="md">${safeHtml(e.html)}</div>
        ${e.node ? `<div class="cv-foot">${reactionsHtml(e.node)}${e.who !== `@${state.viewer}` && e.who !== "someone"
          ? `<button type="button" class="nc-quiet" data-quote="${esc(field)}" data-who="${esc(e.who)}">Reply</button>` : ""}</div>` : ""}</li>`
    : `<li class="cv-event"><span class="act-when">${agoSpan(e.at)}</span><span>${e.shipyard ? '<span class="act-shipyard">Shipyard</span> ' : ""}${esc(e.text || `${e.who} ${e.verb}`)}</span></li>`).join("")}</ol>`;
}

const REACTION_EMOJI = { THUMBS_UP: "👍", THUMBS_DOWN: "👎", LAUGH: "😄", HOORAY: "🎉", CONFUSED: "😕", HEART: "❤️", ROCKET: "🚀", EYES: "👀" };

// The reactions a comment has, each a toggle for yours, and a 👍 to add when it has none from you.
function reactionsHtml(node) {
  if (!node?.id) return "";
  const groups = (node.reactionGroups || []).filter((g) => g.reactors?.totalCount && REACTION_EMOJI[g.content]);
  if (!groups.some((g) => g.content === "THUMBS_UP")) groups.unshift({ content: "THUMBS_UP", viewerHasReacted: false, reactors: { totalCount: 0 } });
  return `<span class="cv-reactions">${groups.map((g) =>
    `<button type="button" class="nc-run cv-react${g.viewerHasReacted ? " on" : ""}" data-pr-action="react" data-subject="${esc(node.id)}"
      data-content="${g.content}"${g.viewerHasReacted ? " data-remove" : ""} aria-pressed="${!!g.viewerHasReacted}"
      title="${g.viewerHasReacted ? "Remove your reaction" : "React"}">${REACTION_EMOJI[g.content]}${g.reactors.totalCount ? ` ${g.reactors.totalCount}` : ""}</button>`).join("")}</span>`;
}

const HUNK_LINES = 6;

function hunkHtml(hunk) {
  const lines = (hunk || "").split("\n").filter((l) => l && !l.startsWith("@@")).slice(-HUNK_LINES);
  if (!lines.length) return "";
  return `<pre class="th-hunk">${lines.map((l) => `<span class="${l[0] === "+" ? "add" : l[0] === "-" ? "del" : ""}">${esc(l) || " "}</span>`).join("")}</pre>`;
}

// A reviewer's ```suggestion block, which replaces the commented lines when applied.
function suggestionOf(body) {
  const m = /```suggestion[^\n]*\n([\s\S]*?)```/.exec((body || "").replace(/\r\n/g, "\n"));
  return m ? m[1].replace(/\n$/, "") : null;
}

function applyButtons(pr, t, c) {
  const text = suggestionOf(c.body);
  if (text === null || t.isResolved || t.isOutdated || !t.line || t.diffSide === "LEFT" || pr.author?.login !== state.viewer) return "";
  const data = `data-pr-action="apply_suggestion" data-path="${esc(t.path)}" data-line="${t.line}" data-start-line="${t.startLine || t.line}"
    data-suggestion="${esc(text)}" data-author="${esc(c.author?.login || "")}" data-thread-id="${esc(t.id)}"`;
  return `<button type="button" class="nc-run" ${data}>Apply suggestion</button>
    <button type="button" class="nc-run" ${data} data-resolve>Apply and resolve</button>`;
}

function threadHtml(pr, t) {
  const comments = t.comments?.nodes || [];
  const last = comments[comments.length - 1];
  const aside = t.isResolved ? "Resolved" : last?.author?.login ? `Last from @${esc(last.author.login)}` : "";
  return `<div class="th${t.isResolved ? " resolved" : ""}"><div class="th-h"><span class="th-path">${esc(t.path || "")}${t.line ? `:${esc(t.line)}` : ""}</span>
      ${t.isOutdated ? '<span class="th-tag">Outdated</span>' : ""}
      <span class="cv-aside">${aside}${comments[0]?.url ? ` · <a href="${esc(comments[0].url)}" target="_blank" rel="noopener">GitHub</a>` : ""}</span></div>
    ${hunkHtml(t.opener?.nodes?.[0]?.diffHunk)}
    ${comments.map((c) => `<div class="th-c"><div class="cv-h"><strong>@${esc(c.author?.login || "ghost")}</strong><span class="cv-aside">${agoSpan(c.createdAt)}</span></div>
      <div class="md">${safeHtml(c.bodyHTML)}</div><div class="cv-foot">${reactionsHtml(c)}${applyButtons(pr, t, c)}</div></div>`).join("")}
    ${threadActions(t, comments[0])}</div>`;
}

function threadActions(t, first) {
  const thread = `data-thread-id="${esc(t.id)}"`;
  if (t.isResolved) {
    return `<div class="nc-actions"><button type="button" class="nc-run" data-pr-action="resolve_thread" ${thread} data-unresolve>Reopen</button></div>`;
  }
  const field = `th-${t.id}`;
  const reply = first?.databaseId ? `data-comment-id="${first.databaseId}" ${thread} data-field="${esc(field)}"` : "";
  return `<div class="th-reply">${reply ? textField(field, "") : ""}<div class="nc-actions">
    ${reply ? `<button type="button" class="nc-run primary" data-pr-action="post_reply" ${reply}>Reply</button>
      <button type="button" class="nc-run" data-pr-action="post_reply" ${reply} data-resolve>Reply and resolve</button>` : ""}
    <button type="button" class="nc-run" data-pr-action="resolve_thread" ${thread}>Resolve</button></div></div>`;
}

const threadLatest = (t) => { const c = t.comments?.nodes || []; return c[c.length - 1]?.createdAt || ""; };

function threadsPane(pr) {
  const key = prKey(pr);
  const loading = detailState(key);
  if (loading) return loading;
  const all = [...(detailCache.get(key).data.reviewThreads?.nodes || [])].sort((a, b) => threadLatest(b).localeCompare(threadLatest(a)));
  const open = all.filter((t) => !t.isResolved);
  const resolved = all.filter((t) => t.isResolved);
  if (!all.length) return `<div class="sb-empty">No review threads.</div>`;
  const shown = showResolved.has(key);
  return (open.length ? open.map((t) => threadHtml(pr, t)).join("") : `<div class="sb-empty">No open threads.</div>`)
    + (resolved.length ? `<div class="nc-actions"><button type="button" class="nc-quiet" data-show-resolved>${shown ? "Hide" : "Show"} ${resolved.length} resolved</button></div>`
      + (shown ? resolved.map((t) => threadHtml(pr, t)).join("") : "") : "");
}

const myPending = (d) => (d?.pendingReviews?.nodes || []).find((r) => r.author?.login === state.viewer);
const polledPending = (pr) => (pr.pendingReviews?.nodes || []).some((r) => r.author?.login === state.viewer);

// The pre-review's card holds the verdict it recommended; submitting here finishes that card.
function draftCard(pr) {
  const card = (serverPr(pr)?.cards || []).find((c) => (c.proposals || []).some((p) => p.action === "finish_on_github"));
  return card && { id: card.id, event: card.proposals.find((p) => p.action === "finish_on_github").payload?.event };
}

const EVENT_LABELS = { COMMENT: "Comment", APPROVE: "Approve", REQUEST_CHANGES: "Request changes" };

function draftPane(pr) {
  const key = prKey(pr);
  const loading = detailState(key);
  if (loading) return loading;
  const review = myPending(detailCache.get(key).data);
  if (!review) return `<p class="sb-empty">You have no draft review on this PR. A line comment starts one, visible only to you until you submit it.</p>${lineCommentHtml(pr, null)}`;
  const comments = review.comments?.nodes || [];
  const card = draftCard(pr);
  const field = `drs-${review.id}`;
  const event = drafts.get(`${field}-event`) || card?.event || "COMMENT";
  const reviewId = `data-review-id="${esc(review.id)}"`;
  const done = card ? ` data-done-card="${card.id}"` : "";
  return `<p class="sb-empty">Only you can see this until you submit it. Edits save to the pending review on GitHub.</p>
    ${comments.map((c) => {
      const f = `dr-${c.id}`;
      const line = c.line || c.originalLine;
      return `<div class="th"><div class="th-h"><span class="th-path">${esc(c.path || "")}${line ? `:${esc(line)}` : ""}</span>
          ${c.outdated ? '<span class="th-tag">Outdated</span>' : ""}</div>
        ${hunkHtml(c.diffHunk)}
        <div class="th-reply">${textField(f, c.body)}<div class="nc-actions">
          <button type="button" class="nc-run" data-pr-action="edit_draft_comment" data-comment-id="${esc(c.id)}" data-field="${esc(f)}">Save</button>
          <button type="button" class="nc-run nc-quiet" data-pr-action="delete_draft_comment" data-comment-id="${esc(c.id)}" data-confirm="Delete this comment?">Delete</button></div></div></div>`;
    }).join("")}
    <div class="th dr-submit"><div class="cv-h"><strong>Summary</strong></div>
      <div class="th-reply">${textField(field, review.body)}</div>
      <div class="nc-actions"><select data-field="${esc(field)}-event">${Object.entries(EVENT_LABELS).map(([e, label]) =>
        `<option value="${e}"${e === event ? " selected" : ""}>${label}</option>`).join("")}</select>
        <button type="button" class="nc-run primary" data-pr-action="submit_draft_review" ${reviewId} data-field="${esc(field)}"${done}>Submit review</button>
        <button type="button" class="nc-run nc-quiet" data-pr-action="discard_draft_review" ${reviewId}
          data-confirm="Discard the review${comments.length ? ` and its ${comments.length} comment${comments.length === 1 ? "" : "s"}` : ""}?">Discard</button></div></div>`
    .replace('<div class="th dr-submit">', `${lineCommentHtml(pr, review.id)}<div class="th dr-submit">`);
}

// Picking a line to comment on: the changed files are read when you start, and one file's diff shows at a time.
const prFiles = new Map();  // key -> { head, loading, data, error }
let picker = null;          // { key, file, side, line }
const MAX_DIFF_ROWS = 1500;

async function loadPrFiles(pr) {
  const key = prKey(pr);
  const cached = prFiles.get(key);
  if (cached && (cached.loading || cached.head === pr.headRefOid)) return;
  prFiles.set(key, { head: pr.headRefOid, loading: true, data: cached?.data || null });
  let entry;
  try {
    entry = { head: pr.headRefOid, data: await apiGet(`api/pr-files?key=${encodeURIComponent(key)}`) };
  } catch (err) {
    entry = { head: pr.headRefOid, data: cached?.data || null, error: err.message };
  }
  prFiles.set(key, entry);
  if (sidebarKey === key) renderSidebar();
}

// Each diff line with the side and number GitHub anchors a comment to: new lines on the right, removed on the left.
function diffRows(patch) {
  const rows = [];
  let left = 0;
  let right = 0;
  for (const text of (patch || "").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) { left = Number(hunk[1]); right = Number(hunk[2]); rows.push({ hunk: text }); continue; }
    if (text.startsWith("\\")) continue;
    if (text[0] === "-") rows.push({ text, cls: "del", side: "LEFT", line: left++ });
    else if (text[0] === "+") rows.push({ text, cls: "add", side: "RIGHT", line: right++ });
    else { rows.push({ text, cls: "", side: "RIGHT", line: right++ }); left++; }
  }
  return rows;
}

function lineCommentHtml(pr, reviewId) {
  const key = prKey(pr);
  if (picker?.key !== key) {
    return `<div class="nc-actions dr-add-start"><button type="button" data-start-pick>Add a line comment</button></div>`;
  }
  loadPrFiles(pr);
  const entry = prFiles.get(key);
  const head = `<div class="cv-h"><strong>Add a line comment</strong><span class="cv-aside"><button type="button" class="nc-quiet" data-stop-pick>Cancel</button></span></div>`;
  if (!entry?.data) {
    return `<div class="th dr-add">${head}<div class="sb-empty">${entry?.error ? `Couldn't list the changed files: ${esc(entry.error)}` : "Reading the changed files…"}</div></div>`;
  }
  const files = entry.data.files.filter((f) => f.patch);
  const file = files.find((f) => f.path === picker.file);
  const select = `<select data-pick-file aria-label="File"><option value="">Pick a changed file…</option>${files.map((f) =>
    `<option value="${esc(f.path)}"${f.path === picker.file ? " selected" : ""}>${esc(f.path)}</option>`).join("")}</select>`;
  if (!file) return `<div class="th dr-add">${head}${select}</div>`;
  const rows = diffRows(file.patch);
  const field = `dl-${key}`;
  const form = (r) => `<div class="dr-form">${textField(field, "")}<div class="nc-actions">
    <button type="button" class="nc-run primary" data-pr-action="add_draft_comment" data-field="${esc(field)}" data-path="${esc(file.path)}"
      data-line="${r.line}" data-side="${r.side}"${reviewId ? ` data-review-id="${esc(reviewId)}"` : ""}>Add to draft review</button></div></div>`;
  const body = rows.slice(0, MAX_DIFF_ROWS).map((r) => {
    if (r.hunk) return `<div class="dr-hunk">${esc(r.hunk)}</div>`;
    const picked = picker.side === r.side && picker.line === r.line;
    return `<button type="button" class="dr-line ${r.cls}${picked ? " picked" : ""}" data-pick-line="${r.side}:${r.line}"
      aria-pressed="${picked}"><span class="dr-num">${r.line}</span><span class="dr-text">${esc(r.text) || " "}</span></button>${picked ? form(r) : ""}`;
  }).join("");
  const more = rows.length > MAX_DIFF_ROWS ? `<div class="sb-empty">The rest of this diff is too long to show here.</div>` : "";
  return `<div class="th dr-add">${head}${select}<div class="dr-diff">${body}</div>${more}</div>`;
}

// Read again when the failing set changes, which covers a new push too.
async function loadCheckLogs(pr) {
  const key = prKey(pr);
  const failing = `${pr.headRefOid}:${failingChecks(pr).map((c) => c.name).join(",")}`;
  const cached = checkLogs.get(key);
  if (cached && (cached.loading || cached.failing === failing)) return;
  checkLogs.set(key, { failing, loading: true, data: cached?.data || null });
  let entry;
  try {
    entry = { failing, data: await apiGet(`api/check-logs?key=${encodeURIComponent(key)}`) };
  } catch (err) {
    entry = { failing, data: cached?.data || null, error: err.message };
  }
  checkLogs.set(key, entry);
  if (sidebarKey === key) renderSidebar();
}

function checksPane(pr) {
  const key = prKey(pr);
  if (!failingChecks(pr).length) {
    return `<div class="sb-empty">${rollupState(pr) === "PENDING" ? "Checks are still running." : "No failing checks."}</div>`;
  }
  loadCheckLogs(pr);
  const entry = checkLogs.get(key);
  const onBase = new Set(serverPr(pr)?.failingOnBase || []);
  const actions = `<div class="nc-actions ci-actions">${runPassButton("ci_failed", "primary")}${promptButton(pr, "fix_ci", "Fix")}
    <button type="button" class="nc-run" data-pr-action="rerun_checks">${esc(ACTION_LABELS.rerun_checks)}</button></div>`;
  if (!entry?.data) {
    return actions + `<div class="sb-empty">${entry?.error ? `Couldn't read the logs: ${esc(entry.error)}` : "Reading the failing logs…"}</div>`;
  }
  return actions + entry.data.checks.map((c) => `<div class="th"><div class="th-h"><span class="ci-fail-name">${esc(c.workflow ? `${c.workflow} / ${c.name}` : c.name)}</span>
      ${onBase.has(c.name) ? `<span class="th-tag">Also failing on ${esc(pr.baseRefName || "base")}</span>` : ""}
      <span class="cv-aside">${c.url ? `<a href="${esc(c.url)}" target="_blank" rel="noopener">Full log</a>` : ""}</span></div>
    ${c.log ? `<pre class="ci-log">${c.log.split("\n").map((l) => l.startsWith("##[error]")
      ? `<span class="err">${esc(l.slice(9))}</span>` : esc(l)).join("\n")}</pre>`
      : `<div class="sb-empty">No log for this check${c.url ? "; it reports elsewhere" : ""}.</div>`}</div>`).join("");
}

function wideBody(pr) {
  const d = detailCache.get(prKey(pr))?.data;
  const pending = myPending(d);
  const counts = {
    checks: failingChecks(pr).length,
    ...d && {
      draft: pending?.comments?.nodes?.length,
      conversation: (d.timelineItems?.nodes || []).filter((n) => n.bodyHTML).length,
      threads: (d.reviewThreads?.nodes || []).filter((t) => !t.isResolved).length,
    },
  };
  const hasDraft = pending || (!d && polledPending(pr)) || section === "draft" || (isReviewPr(pr) && !pr.mergedAt);
  const hasChecks = !!rollupState(pr) || section === "checks";
  const rail = Object.entries(SECTIONS).filter(([id]) => (id !== "draft" || hasDraft) && (id !== "checks" || hasChecks)).map(([id, label]) =>
    `<button type="button" role="tab" aria-selected="${section === id}" data-section="${id}">${label}${counts[id] ? `<span class="sb-rail-n">${counts[id]}</span>` : ""}</button>`).join("");
  const pane = section === "draft" ? draftPane(pr)
    : section === "checks" ? checksPane(pr)
    : section === "conversation" ? conversationPane(pr)
    : section === "threads" ? threadsPane(pr)
    : nextSection(pr) + autoApproveSection(pr) + sessionSection(pr);
  return `<div class="sb-body"><nav class="sb-rail" role="tablist" aria-label="PR sections">${rail}</nav>
    <div class="sb-main" role="tabpanel">${pane}</div></div>`;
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
  const html = sidebarHeader(pr) + (wide ? wideBody(pr) : nextSection(pr) + autoApproveSection(pr) + sessionSection(pr) + activitySection(pr));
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

// Run a server request from a button, showing progress on it and any error in a dialog.
const fieldValue = (field) => {
  const el = $("#sidebar").querySelector(`[data-field="${CSS.escape(field)}"]`);
  return el ? el.value : drafts.get(field);
};

$("#sidebar").addEventListener("input", (e) => {
  const field = e.target.dataset?.field;
  if (field) drafts.set(field, e.target.value);
});

$("#sidebar").addEventListener("change", async (e) => {
  const t = e.target;
  if (t.dataset.field) drafts.set(t.dataset.field, t.value);
  if (t.dataset.pickFile !== undefined && picker) {
    Object.assign(picker, { file: t.value || null, side: null, line: null });
    renderSidebar();
  }
  if (t.dataset.snooze !== undefined && t.value !== "") {
    const hours = Number(t.value) || null;
    await busy(null, () => apiCall(`api/snooze?key=${encodeURIComponent(t.dataset.snooze)}`, { hours }));
  }
  if (t.dataset.autoApprove !== undefined) {
    await busy(null, () => apiCall(`api/auto-approve?key=${encodeURIComponent(t.dataset.autoApprove)}`, { on: t.checked }));
  }
  if (t.dataset.mergeOnApprove !== undefined) localStorage.setItem(MERGE_ON_APPROVE_KEY, t.checked ? "1" : "0");
});

$("#sidebar").addEventListener("click", async (e) => {
  const t = (sel) => e.target.closest(sel);
  const key = sidebarKey;
  const pr = key && findPr(key);
  let btn;
  if (t("[data-close]")) return closeSidebar();
  if (t("[data-expand]")) { setWide(!wide); section = "next"; return renderSidebar(); }
  if ((btn = t("[data-section]"))) {
    section = btn.dataset.section;
    if (!wide) setWide(true);
    renderSidebar();
    $("#sidebar").scrollTop = 0;
    return;
  }
  if ((btn = t("[data-quote]"))) {
    const box = $("#sidebar").querySelector(`textarea[data-field="${CSS.escape(btn.dataset.quote)}"]`);
    if (box) {
      if (!box.value.includes(btn.dataset.who)) box.value = `${btn.dataset.who} ${box.value}`.trimEnd() + " ";
      drafts.set(btn.dataset.quote, box.value);
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
      box.scrollIntoView({ block: "nearest" });
    }
    return;
  }
  if (t("[data-start-pick]")) { picker = { key, file: null, side: null, line: null }; return renderSidebar(); }
  if (t("[data-stop-pick]")) { picker = null; return renderSidebar(); }
  if ((btn = t("[data-pick-line]")) && picker) {
    const [side, line] = btn.dataset.pickLine.split(":");
    const same = picker.side === side && picker.line === Number(line);
    Object.assign(picker, same ? { side: null, line: null } : { side, line: Number(line) });
    renderSidebar();
    $("#sidebar").querySelector(".dr-form textarea")?.focus({ preventScroll: true });
    return;
  }
  if ((btn = t("[data-show-resolved]"))) {
    if (showResolved.has(key)) showResolved.delete(key); else showResolved.add(key);
    return renderSidebar();
  }
  if ((btn = t("[data-continue]"))) {
    // Log it; the link itself opens the session (or the server runs the command).
    apiCall(`api/pr-action?key=${encodeURIComponent(key)}&action=continue`, {}).catch(() => {});
    if (btn.dataset.makeWorktree && pr) {
      e.preventDefault();
      await busy(btn, async () => {
        const data = await apiJson(await apiPost(`branch-worktree?repo=${encodeURIComponent(pr.repository?.nameWithOwner || "")}&branch=${encodeURIComponent(pr.headRefName || "")}`));
        window.location.href = btn.dataset.makeWorktree.replaceAll("{path}", encodeURIComponent(data.path));
      });
    } else if (btn.dataset.agentSession) {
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
  if ((btn = t("[data-show-diff]"))) { shownDiffs.add(btn.dataset.showDiff); return renderSidebar(); }
  if ((btn = t("[data-copy]"))) {
    const card = (serverPr(pr)?.cards || []).find((c) => String(c.id) === btn.dataset.copy);
    try { await navigator.clipboard.writeText(card?.raw || ""); btn.textContent = "Copied"; } catch { showError("Copy failed; select the text instead."); }
    return;
  }
  if ((btn = t("[data-run-pass]"))) {
    const node = btn.dataset.node ? `&node=${encodeURIComponent(btn.dataset.node)}` : "";
    return busy(btn, () => apiCall(`api/run-pass?key=${encodeURIComponent(key)}&pass=${encodeURIComponent(btn.dataset.runPass)}${node}`), `Couldn't ask ${agentName()}`);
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
  if ((btn = t("[data-dismiss]"))) return busy(btn, () => apiCall(`api/dismiss?card=${btn.dataset.dismiss}`));
  if ((btn = t("[data-cancel-wait]"))) return busy(btn, () => apiCall(`api/cancel-wait?card=${btn.dataset.cancelWait}`));
  if ((btn = t("[data-undo]"))) return busy(btn, () => apiCall(`api/undo?card=${btn.dataset.undo}`), "Couldn't undo");
  if ((btn = t("[data-repin]"))) {
    return busy(btn, async () => {
      const data = await apiGet(`api/sessions?key=${encodeURIComponent(btn.dataset.repin)}`);
      sessionChoices = { key: btn.dataset.repin, sessions: data.sessions };
      lastSidebarHtml = "";
      renderSidebar();
    }, "Couldn't list sessions");
  }
  if (t("[data-repin-cancel]")) { sessionChoices = null; return renderSidebar(); }
  if ((btn = t("[data-unpin]"))) return busy(btn, () => apiCall(`api/unpin?key=${encodeURIComponent(btn.dataset.unpin)}`));
  if ((btn = t("[data-pin]"))) {
    const session = fieldValue(`pin-${btn.dataset.pin}`);
    return busy(btn, async () => {
      await apiCall(`api/pin?key=${encodeURIComponent(btn.dataset.pin)}&session=${encodeURIComponent(session || "")}`);
      sessionChoices = null;
    });
  }
  if ((btn = t("button.nc-run"))) {
    // A button that throws away your writing asks once more, on itself.
    if (btn.dataset.confirm && !btn.dataset.armed) {
      btn.dataset.armed = "1";
      btn.textContent = btn.dataset.confirm;
      btn.classList.add("nc-confirm");
      return;
    }
    const action = btn.dataset.action || btn.dataset.prAction;
    const field = btn.dataset.field;
    const payload = {};
    if (field && (TEXT_ACTIONS.has(action) || DRAFT_TEXT.has(action))) payload.body = fieldValue(field) || "";
    if (action === "submit_draft_review") payload.event = fieldValue(`${field}-event`) || "COMMENT";
    if (action === "submit_review") payload.event = fieldValue(`${field}-event`) || "COMMENT";
    if (action === "approve" && field) payload.merge = !!$(`#sidebar [data-merge-on-approve="${field}"]`)?.checked;
    if (btn.dataset.reviewers) payload.reviewers = btn.dataset.reviewers.split(",");
    if (btn.dataset.method) payload.method = btn.dataset.method;
    if (btn.dataset.commentId) payload.comment_id = /^\d+$/.test(btn.dataset.commentId) ? Number(btn.dataset.commentId) : btn.dataset.commentId;
    if (btn.dataset.reviewId) payload.review_id = btn.dataset.reviewId;
    if (action === "add_draft_comment") Object.assign(payload, { path: btn.dataset.path, line: Number(btn.dataset.line), side: btn.dataset.side });
    if (btn.dataset.suggestion !== undefined) {
      Object.assign(payload, { path: btn.dataset.path, line: Number(btn.dataset.line), start_line: Number(btn.dataset.startLine),
        suggestion: btn.dataset.suggestion, author: btn.dataset.author });
    }
    if (btn.dataset.threadId) payload.thread_id = btn.dataset.threadId;
    if (btn.dataset.resolve !== undefined) payload.resolve = true;
    if (btn.dataset.unresolve !== undefined) payload.unresolve = true;
    if (btn.dataset.subject) Object.assign(payload, { subject_id: btn.dataset.subject, content: btn.dataset.content, remove: btn.dataset.remove !== undefined });
    return busy(btn, async () => {
      const data = btn.dataset.prAction
        ? await apiCall(`api/pr-action?key=${encodeURIComponent(key)}&action=${encodeURIComponent(action)}${btn.dataset.doneCard ? `&card=${encodeURIComponent(btn.dataset.doneCard)}` : ""}`, { payload })
        : await apiCall(`api/card-action?card=${btn.dataset.card}&index=${btn.dataset.index}`, { payload });
      if (data?.queued) return;
      if (data?.warning) showError(data.warning, "Not merged");
      if (field) drafts.delete(field);
      // The server's update and GitHub's catch up in a second or two; show the result now.
      const cp = pr && serverPr(pr);
      const cardId = btn.dataset.card || btn.dataset.doneCard;
      const card = (cp?.cards || []).find((c) => String(c.id) === cardId);
      if (action === "rerequest_review") markRequested(pr, payload.reviewers || card?.payload?.reviewers);
      const reviewState = REVIEW_STATES[action === "submit_review" || action === "submit_draft_review" ? payload.event : action];
      if ((action === "submit_draft_review" || action === "discard_draft_review") && pr) {
        if (pr.pendingReviews) pr.pendingReviews.nodes = pr.pendingReviews.nodes.filter((r) => r.author?.login !== state.viewer);
        if (field) drafts.delete(`${field}-event`);
        section = "next";
      }
      if (reviewState && pr) markReviewed(pr, reviewState);
      const merged = action === "merge" || data?.merged === "merged";
      if (merged && pr) markMerged(pr);
      if (action === "mark_ready" && pr) pr.isDraft = false;
      if ((action === "enable_auto_merge" || data?.merged === "auto_merge") && pr) pr.autoMergeRequest = { enabledAt: new Date().toISOString() };
      if (card) cp.cards = cp.cards.filter((c) => c !== card);
      // Show the edit now, so the box doesn't flash its old text until the re-read lands.
      const review = myPending(detailCache.get(key)?.data);
      if (review && (action === "edit_draft_comment" || action === "delete_draft_comment")) {
        const nodes = review.comments?.nodes || [];
        if (action === "delete_draft_comment") review.comments.nodes = nodes.filter((c) => c.id !== payload.comment_id);
        else for (const c of nodes) if (c.id === payload.comment_id) c.body = payload.body;
      }
      if (action === "add_draft_comment" && picker) Object.assign(picker, { side: null, line: null });
      if (DETAIL_ACTIONS.has(action)) refreshDetail(key);
      if (merged) closeSidebar();
      else render();
    });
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
