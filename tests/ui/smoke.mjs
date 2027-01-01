// Browser smoke test for the board chips and the sidebar.
//
//   node tests/ui/smoke.mjs [screenshot-dir]
//
// Starts tests/ui/demo_server.py (the real Shipyard server over fake GitHub and agent
// data) and checks what renders. Needs Playwright with Chromium.
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
// The repo has no package.json, so fall back to a global `npm i -g playwright`, which
// require() doesn't search on its own.
function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
    return require(path.join(globalRoot, "playwright"));
  }
}
const { chromium } = loadPlaywright();
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const shots = process.argv[2] || null;
const DEMO_PORT = 4399;

function start(cmd, args, ready) {
  const child = spawn(cmd, args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${args.join(" ")} did not start`)), 15000);
    const onData = (d) => { if (ready.test(String(d))) { clearTimeout(timer); resolve(child); } };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`${args.join(" ")} exited ${code}`)));
  });
}

const failures = [];
function check(cond, message) {
  if (cond) console.log(`  ok   ${message}`);
  else { console.log(`  FAIL ${message}`); failures.push(message); }
}

// The first page starts with views in local storage, where they used to live.
// Makes the server push its state and resolves true once the page has it.
async function serverPush(page) {
  const pushed = page.evaluate(() => new Promise((resolve) => {
    const before = window.__dashboard.state.serverState;
    const wait = setInterval(() => { if (window.__dashboard.state.serverState !== before) { clearInterval(wait); resolve(true); } }, 50);
    setTimeout(() => { clearInterval(wait); resolve(false); }, 5000);
  }));
  await page.evaluate(() => fetch("api/unpin?key=o%2Fr%23205", { method: "POST", headers: { "X-Shipyard-Token": window.__dashboard.state.sessionToken } }));
  return pushed;
}

async function openPage(browser, port, viewport = { width: 1440, height: 900 }, localViews = false) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  if (localViews) {
    await context.addInitScript(() => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("ghpr.repos", JSON.stringify(["o/r"]));
      localStorage.setItem("ghpr.currentRepo", "o/r");
    });
  }
  const direct = [];
  await context.route("https://api.github.com/**", (route) => { direct.push(route.request().url()); return route.abort(); });
  await context.route("https://avatars.example/**", (route) => route.fulfill({ status: 404, body: "" }));
  await context.route("https://fonts.googleapis.com/**", (route) => route.fulfill({ body: "" }));
  const page = await context.newPage();
  const mergedCalls = [];
  page.on("request", (r) => { if (r.url().includes("/api/merged")) mergedCalls.push(r.url()); });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  await page.goto(`http://localhost:${port}/`);
  await page.waitForSelector(".card[data-key]");
  return { page, errors, context, direct, mergedCalls };
}

const chipText = (page, n) => page.locator(`.card[data-key="o/r#${n}"] .next-row .next-label`).first().textContent().catch(() => null);

const children = [];
try {
  children.push(await start("python3", ["tests/ui/demo_server.py", String(DEMO_PORT)], /demo server on/));
  const browser = await chromium.launch();

  console.log("board");
  const { page, errors, direct, mergedCalls } = await openPage(browser, DEMO_PORT, undefined, true);
  check(await page.evaluate(() => window.__dashboard.state.views.current === "o/r" && localStorage.getItem("ghpr.repos") === null),
    "views kept in the browser move to the server");
  await page.locator("#repo-select").selectOption("");
  await page.waitForFunction(() => document.querySelector("#list-title").textContent.includes("everything you're involved in"));
  check(await page.locator('.card[data-key="o/r#101"]').count() === 1, "with no view the board shows everything you're involved in");
  await page.locator("#repo-select").selectOption("o/r");
  await page.waitForFunction(() => document.querySelector("#list-title").textContent.includes("o/r"));
  await page.waitForSelector('.card[data-key="o/r#105"] .next-row');
  check((await chipText(page, 101))?.includes("Address feedback from rev"), "changes requested → Address feedback from rev");
  check((await chipText(page, 102))?.includes("Fix CI · rspec"), "failing check → Fix CI · rspec");
  check((await chipText(page, 106))?.includes("Re-request review · 1"), "replied last on every thread → Re-request review · 1");
  check((await chipText(page, 107))?.includes("Address feedback from "), "a comment review on top of changes requested → Address feedback");
  check(await page.locator('.card[data-key="o/r#108"] .next-row').count() === 0, "re-requested after changes → no chip, waiting on the reviewer");
  check(await page.locator('.card[data-key^="o/r#10"] .review-badge.changes').count() === 0, "no standalone Changes requested badge");
  check(await page.locator('.card[data-key="o/r#114"]').count() === 1 && await page.locator('.card[data-key="o/r#114"] .review-badge').count() === 0,
    "approved, CI running, review re-requested → no Approved badge");
  check((await chipText(page, 103))?.trim() === "Merge", "approved and green → Merge");
  check((await chipText(page, 109))?.includes("Reply to approval · 1"), "approved with comments, auto-merge on → Reply to approval · 1");
  check(await chipText(page, 104) === "Mark ready" && await page.locator('.card[data-key="o/r#104"] .next-row.optional').count() === 1,
    "your draft's next step is Mark ready, without counting as needing you");
  check((await chipText(page, 105))?.includes("Nudge · 1d"), "server memory chip → Nudge · 1d");
  check(await page.locator('.card[data-key="o/r#105"] .next-row.optional').count() === 1, "a nudge is optional, so it doesn't count as needing you");
  check(await page.locator('.card[data-key="o/r#101"] .plan-dot').count() === 1, "plan-ready dot on a card with a pass");
  check(await page.locator('.card[data-key="o/r#99"] .wt-links').count() === 1, "a merged card keeps its worktree links");
  check((await chipText(page, 98))?.includes("Reply to approval · 1"), "merged before you answered the approval → Reply to approval");
  check(await page.locator('.card[data-key="o/r#99"] .next-row').count() === 0, "a merged card without approval comments gets no chip");
  check((await chipText(page, 93))?.includes("Reply to comments after merge from jm") &&
    await page.locator(".lane").nth(0).locator('.card[data-key="o/r#93"]').count() === 1,
    "a comment after the merge puts the merged PR back in Working → Reply to comments after merge");
  check(await chipText(page, 110) === "Resolve conflicts", "an approved PR with conflicts asks you to resolve them, not merge");
  check(await chipText(page, 111) === "Update from #110", "a branch behind the PR it's stacked on asks you to update it");
  check(await chipText(page, 112) === "Re-run stuck checks" &&
    await page.locator(".lane").nth(1).locator('.card[data-key="o/r#112"] .ci.pending').count() === 1,
    "an approved PR blocked on queued required checks waits in Waiting and offers a re-run, not Merge");
  await page.locator('.card[data-key="o/r#112"] .next-row').click();
  check(await page.locator('#sidebar .next-card [data-pr-action="restart_runs"]').count() === 1,
    "the stuck-checks card offers Cancel and re-run");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-stuck-checks.png` });
  await page.keyboard.press("Escape");
  check(await chipText(page, 113) === "Merge restricted by a ruleset" &&
    await page.locator(".lane").nth(1).locator('.card[data-key="o/r#113"] .ci.success').count() === 1,
    "an approved PR whose base a ruleset restricts waits in Waiting with passing checks, not Merge");
  await page.locator('.card[data-key="o/r#113"] .next-row').click();
  check((await page.locator("#sidebar .next-card").first().textContent()).includes("limits who can merge into release") &&
    await page.locator('#sidebar .next-card [data-pr-action="merge"]').count() === 0,
    "the restricted-merge card explains the ruleset and offers no Merge");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-merge-restricted.png` });
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#98"] .next-row').click();
  await page.waitForSelector("#sidebar .next-card");
  check((await page.locator("#sidebar").locator(".next-card").first().textContent()).includes("I'd prefer a Map") &&
    await page.locator("#sidebar").locator('[data-pr-action="rerequest_review"]').count() === 0,
    "a merged PR keeps its approval feedback card, without re-request");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-merged-approval.png` });
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#109"] .next-row').click();
  await page.locator("#sidebar .next-card [data-dismiss]").click();
  await page.waitForSelector('#sidebar .next-card:has-text("approved with comments")');
  check(await page.locator('#sidebar .next-card [data-pr-action="merge"]').count() === 1,
    "an approval with comments on a mergeable PR offers Merge on its card");
  let finishDismiss;
  const dismissHeld = new Promise((resolve) => { finishDismiss = resolve; });
  await page.route("**/api/dismiss-approval?*", async (route) => { await dismissHeld; await route.continue(); });
  await page.locator('#sidebar .next-card:has-text("approved with comments") [data-dismiss-approval]').click();
  check(!(await chipText(page, 109))?.includes("Reply to approval") && await page.locator("#sidebar [data-dismiss-approval]").count() === 0,
    "Dismiss clears Reply to approval before the server answers");
  check(await serverPush(page) && !(await chipText(page, 109))?.includes("Reply to approval"),
    "a server push while dismissing doesn't bring Reply to approval back");
  const dismissed = page.waitForResponse((r) => r.url().includes("api/dismiss-approval"));
  finishDismiss();
  await dismissed;
  await page.unroute("**/api/dismiss-approval?*");
  check(!(await chipText(page, 109))?.includes("Reply to approval"), "Dismiss clears Reply to approval");
  const thread = page.locator('#sidebar .cv-item:has(code:text("docs/lookups.md:4"))');
  await thread.waitFor();
  await thread.locator("[data-cv-reply]").click();
  check(await thread.locator("textarea").inputValue() === "", "a code thread's reply starts empty");
  await thread.locator("textarea").fill("Added a line to the docs.");
  await thread.locator('button[data-pr-action="post_reply"]').click();
  await thread.locator(".cv-reply").waitFor();
  check(true, "a code thread shows with its file and line, and Reply answers it in place");
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#110"] .next-row').click();
  let finishRun;
  const runHeld = new Promise((resolve) => { finishRun = resolve; });
  await page.route("**/api/run-pass?*", async (route) => { await runHeld; await route.continue(); });
  await page.locator('#sidebar button[data-run-pass="conflicts"]:has-text("Fix conflicts")').click();
  check(await page.locator('#sidebar .next-card:has-text("resolving the conflicts")').count() === 1,
    "Fix conflicts shows it's working before the server answers");
  check(await serverPush(page) && await page.locator('#sidebar .next-card:has-text("resolving the conflicts")').count() === 1,
    "a server push while starting Fix conflicts keeps it working");
  finishRun();
  await page.waitForSelector('#sidebar .sb-handled:has-text("pushed the merge")');
  await page.unroute("**/api/run-pass?*");
  check(true, "Fix conflicts resolves the conflicts and pushes the merge");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-conflicts.png` });
  await page.keyboard.press("Escape");
  check((await page.locator("#server-status").textContent()).trim() === "Connected", "footer shows Shipyard connected");
  await page.keyboard.press("?");
  check(await page.locator("#shortcuts-dialog[open] kbd").count() > 0, "? lists the keyboard shortcuts");
  await page.keyboard.press("Escape");
  await page.locator("#shortcuts-hint").click();
  check(await page.locator("#shortcuts-dialog[open]").count() === 1, "the footer hint opens the same list");
  await page.keyboard.press("Escape");
  await page.keyboard.press("j");
  const firstKey = await page.evaluate(() => document.activeElement.dataset.key);
  await page.keyboard.press("Enter");
  check(firstKey && await page.evaluate((k) => document.querySelector(".card.selected")?.dataset.key === k && document.activeElement.id === "sidebar", firstKey),
    "j focuses the first card and Enter opens it in the sidebar");
  await page.keyboard.press("Escape");
  check(await page.evaluate((k) => !document.body.classList.contains("sidebar-open") && document.activeElement.dataset.key === k, firstKey),
    "Esc closes the sidebar and returns focus to its card");
  const [badge, steps, lanes] = await page.evaluate(() => [
    document.querySelector("#count-mine").textContent,
    document.querySelectorAll(".card:not(.merged-divider ~ .card) .next-row:not(.muted):not(.optional):not(:has(.next-status))").length,
    [...document.querySelectorAll(".lane-needs")].reduce((n, el) => n + parseInt(el.textContent, 10), 0),
  ]);
  check(steps > 0 && badge === String(steps) && lanes === steps, "the My PRs badge and lane headers count the Next steps on the board");
  check((await page.locator("#list-title").textContent()).includes(`, ${steps} need you`) &&
    /^\d+ of \d+ need/.test(await page.locator(".lane-needs").first().textContent()), "the title and lane headers say what their counts are");
  if (shots) await page.screenshot({ path: `${shots}/board.png`, fullPage: true });

  check(await page.locator('.card[data-key="o/r#101"] a[href$="/pull/101"]').count() === 1, "the title is a card's one link to the PR");
  check((await page.locator('.card[data-key="o/r#101"] .card-title a').getAttribute("href"))?.endsWith("/pull/101"), "a card title links to the PR on GitHub");
  await page.locator('.card[data-key="o/r#101"] .card-meta').click();
  await page.waitForSelector("#sidebar .next-card");
  const sb = page.locator("#sidebar");
  check(await sb.isVisible(), "clicking a card opens the sidebar");
  await sb.locator("textarea").first().focus();
  await page.keyboard.type("j");
  check(await page.locator('.card.selected[data-key="o/r#101"]').count() === 1, "typing j in a field doesn't move to another card");
  await page.keyboard.press("Backspace");
  check((await sb.locator(".next-card .primary").allTextContents()).join() === "Post reply", "a card's first runnable proposal is its one primary button");
  const lefts = await page.evaluate(() => [".header-inner", ".container"].map((s) => document.querySelector(s).getBoundingClientRect().left));
  check(Math.abs(lefts[0] - lefts[1]) < 1, "the header stays lined up with the board when the sidebar opens");
  check((await sb.locator(".sb-title").textContent()).includes("Add retry to the webhook sender"), "sidebar header shows the PR");
  check((await sb.locator(".sb-title a").getAttribute("href"))?.endsWith("/pull/101"), "the sidebar title links to the PR on GitHub");
  check(await sb.locator("[data-description-toggle]").count() === 0, "your own PR's sidebar leaves out its description");
  await page.locator('.card[data-key="o/r#106"] .card-meta').click();
  await sb.locator("[data-cv-earlier].cv-toggle").click();
  const typo = sb.locator('.cv-item:has(.cv-where)');
  check(await typo.locator(".cv-reply").count() === 1 && (await typo.locator(".cv-reply .cv-body").textContent()) === "reply"
    && await typo.locator("[data-cv-reply]").count() === 0, "a review thread shows your reply under their comment");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-thread-reply.png` });
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#101"] .card-meta').click();
  check((await sb.locator(".next-card.first p").first().textContent()).includes("Rev questions the retry count"), "Next card shows the agent's judgment");
  check(await sb.locator(".next-card.first p code").first().textContent() === "MAX_RETRIES", "backticks in the agent's summary render as code");
  const opened = page.waitForResponse((r) => r.url().includes("/api/agent-session"));
  await sb.locator("button.wt-agent[data-agent-start]").click();
  check((await (await opened).json()).session === "s-open", "the header's agent button opens the PR's pinned session");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-feedback.png` });

  const address = sb.locator('button[data-agent-start]:has-text("Address in Claude Code")');
  const addressed = page.waitForResponse((r) => r.url().includes("/api/agent-session"));
  await address.click();
  check((await (await addressed).json()).session === "s-open", "Address in Claude Code opens the PR's session, like the header button");
  check((await sb.locator(".nc-proposal a.nc-thread").getAttribute("href"))?.endsWith("/pull/101#discussion_r501"), "drafted reply links to its review thread");
  check((await sb.locator(".nc-proposal .nc-snippet").textContent())?.includes("+    retries = 5"), "drafted reply shows the code it answers");
  check(await sb.locator(".nc-proposal a.nc-thread").evaluate((a) => getComputedStyle(a).textDecorationLine) === "underline", "thread link looks like a link");
  const reply = sb.locator(".nc-proposal textarea");
  check((await reply.inputValue()).startsWith("GitHub doesn't retry"), "drafted reply is shown in full before posting");
  await reply.fill("Edited: dropping to 3 retries with jitter.");
  const replied = page.waitForResponse((r) => r.url().includes("/api/card-action"));
  await sb.locator('button.nc-run[data-action="post_reply"]').click();
  check(await sb.locator('button.nc-run[data-action="post_reply"]').count() === 0, "Post reply closes the card on the click");
  await replied;
  await page.waitForFunction(() => window.__dashboard.state.serverState.prs["o/r#101"].activity.some((a) => a.text.includes("posted a reply")));
  const posted = await page.evaluate(() => window.__dashboard.state.serverState.prs["o/r#101"].activity.map((a) => a.text));
  check(posted.includes("posted a reply on a review thread"), "Post reply goes through the server and the card closes");
  await sb.locator('button.nc-run[data-pr-action="rerequest_review"]').click();
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Re-request review closes the sidebar on the click");
  await page.locator(".lane").nth(1).locator('.card[data-key="o/r#101"]').waitFor({ timeout: 2000 }).catch(() => {});
  check(await page.locator(".lane").nth(1).locator('.card[data-key="o/r#101"]').count() === 1, "Re-request review moves the card to Waiting right away");
  check(await page.waitForSelector('.card.changed[data-key="o/r#101"]', { timeout: 3000 }).then(() => true, () => false),
    "a card that changed in a refresh is highlighted");

  await page.keyboard.press("Escape");  // the wide sidebar covers the other lanes
  await page.locator('.card[data-key="o/r#102"] .next-row').click();
  await page.waitForSelector('#sidebar [data-show-diff]');
  check((await sb.locator(".sb-state").textContent()).includes("also failing on main"), "a check that fails on the base branch too says so");
  check(await sb.locator('button.nc-run[data-action="apply_fix"]').count() === 0, "Apply fix stays hidden until the diff is shown");
  await sb.locator("[data-show-diff]").click();
  check((await sb.locator(".next-card pre").textContent()).includes("registry=https://mirror.example/"), "diff shows first");
  check((await sb.locator(".next-card .primary").allTextContents()).join() === "Re-run failed jobs", "a shown fix stays a plain button");
  check(await sb.locator('button.nc-run[data-action="apply_fix"]').count() === 1, "then Apply fix and push appears");
  check(await sb.locator('a.btn-link:has-text("View log")').count() === 1, "CI card links the failing log");
  check(await sb.locator('.nc-suggest:has([data-suggest-on="rerun_checks"])').count() === 1, "a proposed re-run suggests turning automatic re-runs on");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-suggest.png` });
  await sb.locator('[data-suggest-dismiss="rerun_checks"]').click();
  check(await sb.locator(".nc-suggest").count() === 0, "dismissing the suggestion hides it");

  await page.keyboard.press("Escape");  // the open sidebar covers the Ready lane
  await page.locator('.card[data-key="o/r#103"] .next-row').click();
  let refuseMerge;
  const mergeRefused = new Promise((resolve) => { refuseMerge = resolve; });
  await page.route("**/api/pr-action?*action=merge*", async (route) => {
    await mergeRefused;
    await route.fulfill({ status: 502, json: { error: "Base branch was modified." } });
  });
  await sb.locator('button.nc-run[data-pr-action="merge"]').click();
  check(await page.locator('.card.merged[data-key="o/r#103"]').count() === 1, "Merge moves the card to Recently merged before GitHub answers");
  refuseMerge();
  await page.waitForSelector("#error-dialog[open]", { timeout: 5000 }).catch(() => {});
  check(await page.locator('.card.merged[data-key="o/r#103"]').count() === 0 && await page.locator('.card[data-key="o/r#103"]').count() === 1,
    "a merge GitHub refused puts the card back");
  await page.locator("#error-action").click();
  await page.unroute("**/api/pr-action?*action=merge*");
  await sb.locator('button.nc-run[data-pr-action="merge"]').click();
  await page.waitForSelector('.card.merged[data-key="o/r#103"]', { timeout: 2000 });
  check(await page.locator('.card[data-key="o/r#103"]:not(.merged)').count() === 0, "Merge moves the card to Recently merged right away");
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Merge closes the sidebar");

  const amKey = await page.locator(".card[data-key]:has(button.am-toggle.off)").first().getAttribute("data-key");
  const am = page.locator(`.card[data-key="${amKey}"] button.am-toggle`);
  let refuseAutoMerge;
  const autoMergeRefused = new Promise((resolve) => { refuseAutoMerge = resolve; });
  await page.route("**/api/pr-action?*action=enable_auto_merge*", async (route) => {
    await autoMergeRefused;
    await route.fulfill({ status: 502, json: { error: "Auto-merge isn't allowed here." } });
  });
  await am.click();
  check(await am.evaluate((b) => b.classList.contains("on")), "Auto-merge turns on as soon as you click it");
  check(await serverPush(page) && await am.evaluate((b) => b.classList.contains("on")),
    "a server push while auto-merge is still turning on doesn't turn it back off");
  refuseAutoMerge();
  await page.waitForSelector("#error-dialog[open]", { timeout: 5000 }).catch(() => {});
  check(await am.evaluate((b) => b.classList.contains("off")), "auto-merge GitHub refused turns back off");
  await page.locator("#error-close").click();
  await page.unroute("**/api/pr-action?*action=enable_auto_merge*");
  const accepted = page.waitForResponse((r) => r.url().includes("action=enable_auto_merge"));
  await am.click();
  await accepted;
  check(await am.evaluate((b) => b.classList.contains("on")), "auto-merge GitHub accepted stays on");
  await am.click();
  check(await am.evaluate((b) => b.classList.contains("off")), "turning auto-merge off shows at once too");

  await page.locator('.card[data-key="o/r#108"] .card-meta').click();
  await page.waitForSelector('#sidebar .sb-handled:has-text("turned on auto-merge")');
  let finishUndo;
  const undoHeld = new Promise((resolve) => { finishUndo = resolve; });
  await page.route("**/api/undo?*", async (route) => {
    await undoHeld;
    await route.fulfill({ json: { ok: true, result: "turned off auto-merge" } });
  });
  await sb.locator(".sb-handled button[data-undo]").click();
  check(await sb.locator(".sb-handled").count() === 0, "Undo clears the handled card at once");
  check(await serverPush(page) && await sb.locator(".sb-handled").count() === 0,
    "a server push while Undo is still running doesn't bring the handled card back");
  const undone = page.waitForResponse((r) => r.url().includes("api/undo"));
  finishUndo();
  await undone;
  await page.unroute("**/api/undo?*");

  await page.locator('.card[data-key="o/r#104"] .card-meta').click();
  await page.waitForSelector("#sidebar .cv-item");
  check((await sb.locator(".cv-item").count()) === 1 && (await sb.locator(".cv-item .cv-body").textContent()) === "Is this ready for review?",
    "Conversation shows a colleague's comment without its hidden HTML comment, and skips bots and bot-named accounts");
  check(await sb.locator(".cv-item .cv-body strong").textContent() === "ready", "a comment's Markdown is rendered");
  const images = await page.evaluate(async () => {
    const { fmtMarkdown } = await import("./js/html.js");
    const div = document.createElement("div");
    div.innerHTML = fmtMarkdown('![shot](https://github.com/user-attachments/assets/ab-12) <img width="260" alt="Image" src="https://example.com/a.png"> `<img src="https://example.com/b.png">`');
    return [...div.querySelectorAll("img")].map((i) => i.getAttribute("src"));
  });
  check(images.join() === "api/image?url=https%3A%2F%2Fgithub.com%2Fuser-attachments%2Fassets%2Fab-12,https://example.com/a.png",
    "images in Markdown show inline, GitHub's through the server, and not inside code");
  await sb.locator('datalist option[value="ana"]').waitFor({ state: "attached" });
  const candidates = await sb.locator("datalist option").evaluateAll((os) => os.map((o) => o.value));
  check(candidates.includes("jm") && candidates.includes("raj") && !candidates.includes("me"),
    "Mark ready offers people who review your PRs and GitHub's suggestions as reviewers, not you");
  await sb.locator("[data-cv-reply]").click();
  check(await sb.locator(".cv-item textarea").inputValue() === "@jm ", "Reply starts with an @mention");
  await sb.locator(".cv-item textarea").fill("@jm Yes, go ahead");
  await sb.locator('.cv-item button[data-pr-action="post_reply"]').click();
  await sb.locator(".cv-item.answered .cv-reply").waitFor();
  check((await sb.locator(".cv-reply .cv-body").textContent()) === "@jm Yes, go ahead" && await sb.locator("[data-cv-reply]").count() === 0,
    "your reply shows under the comment, marked answered");
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#104"] .card-meta').click();
  await sb.locator("[data-cv-earlier].cv-toggle.collapsed").waitFor();
  check(await sb.locator(".cv-item").count() === 0 && (await sb.locator("[data-cv-earlier].cv-toggle").textContent()).includes("Conversation · 2"),
    "once answered, Conversation reopens as one collapsed line");
  await sb.locator("[data-cv-earlier].cv-toggle").click();
  check(await sb.locator(".cv-item").count() === 2, "expanding it shows the whole conversation");
  const readyBtn = sb.locator('button.nc-run[data-pr-action="mark_ready"]');
  await sb.locator(".nc-reviewer input").fill("@ana");
  check(await readyBtn.textContent() === "Request review and mark ready", "naming a reviewer says the request goes out too");
  let releaseReady;
  const readyHeld = new Promise((resolve) => { releaseReady = resolve; });
  await page.route("**/api/pr-action?*action=mark_ready*", async (route) => { await readyHeld; await route.continue(); });
  const markedReady = page.waitForResponse((r) => r.url().includes("action=mark_ready"));
  await readyBtn.click();
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Mark ready closes the sidebar on the click");
  check(await page.locator('.card.draft[data-key="o/r#104"]').count() === 0 && await page.locator('.card[data-key="o/r#104"] .next-row:has-text("Mark ready")').count() === 0
    && await page.locator('.card[data-key="o/r#104"] .reviewers').innerHTML().then((h) => h.includes("ana")),
    "the card leaves draft with the reviewer requested before GitHub answers");
  releaseReady();
  check(JSON.parse((await markedReady).request().postData()).payload.reviewers.join() === "ana", "Mark ready sends the reviewer you named");
  await page.unroute("**/api/pr-action?*action=mark_ready*");

  await page.locator('.card[data-key="o/r#105"] .card-meta').click();
  await page.waitForSelector("#sidebar select[data-snooze]");
  let finishSnooze;
  const snoozeHeld = new Promise((resolve) => { finishSnooze = resolve; });
  await page.route("**/api/snooze?*", async (route) => { await snoozeHeld; await route.continue(); });
  await sb.locator("select[data-snooze]").selectOption("24");
  check(await page.locator('button.snoozed-toggle[aria-expanded="false"]').count() === 1
    && await page.locator('.card[data-key="o/r#105"]').count() === 0, "a snoozed card folds into a collapsed Snoozed section before the server answers");
  check(await serverPush(page) && await page.locator('.card[data-key="o/r#105"]').count() === 0,
    "a server push while snoozing doesn't unsnooze the card");
  const snoozed = page.waitForResponse((r) => r.url().includes("api/snooze"));
  finishSnooze();
  await snoozed;
  await page.unroute("**/api/snooze?*");
  await page.keyboard.press("Escape");
  await page.locator("button.snoozed-toggle").click();
  await page.waitForSelector('.card.snoozed[data-key="o/r#105"]');
  check((await chipText(page, 105))?.startsWith("Snoozed"), "snoozed card dims with the until-date on the chip");
  check(await page.evaluate(() => {
    const lane = document.querySelector('.card[data-key="o/r#105"]').closest(".lane");
    const keys = [...lane.querySelectorAll(".card[data-key]")].map((c) => c.dataset.key);
    return keys.length > 1 && keys.at(-1) === "o/r#105";
  }), "an opened Snoozed section sits at the bottom of its lane");

  const mineSizes = await page.locator(".card-meta .f-add").count();
  await page.locator('.tab[data-filter="review"]').click();
  check((await page.locator(".lane-header").first().textContent()).startsWith("To review"), "the Reviews lane that waits on you isn't called Waiting");
  await page.waitForSelector('.card[data-key="o/r#201"] .next-row');
  check((await chipText(page, 201))?.trim() === "Review", "review request → Review");
  await page.waitForSelector(".batch-group .batch-row", { timeout: 10000 }).catch(() => {});
  const batch = page.locator(".batch-group", { hasText: "Ready to approve" });
  check(await batch.locator(".batch-row").count() === 2 && await batch.locator('.batch-row[data-key="o/r#201"]').count() === 0,
    "PRs pre-reviewed as a clean high-confidence approve gather in Ready to approve, and nothing else does");
  await batch.locator('input[data-batch-key="o/r#209"]').click();
  check(await batch.locator("button.batch-run").textContent() === "Approve 1", "unchecking a row leaves it out of the batch");
  const batched = page.waitForRequest((r) => r.url().includes("api/batch-approve"));
  await batch.locator("button.batch-run").click();
  check(JSON.parse((await batched).postData()).cards.length === 1, "Approve sends only the checked PRs");
  check(await page.locator(".lane").nth(1).locator('.card[data-key="o/r#208"]').count() === 1
    && await page.locator(".batch-group", { hasText: "Ready to approve" }).count() === 0, "an approved PR moves to Review submitted at once, and a group of one goes back to a card");
  check((await page.locator('.card[data-key="o/r#201"] .card-meta').textContent()).endsWith("+10 −2") && mineSizes === 0,
    "a review card shows its line counts; your own cards don't");
  check((await chipText(page, 202))?.includes("Re-review · 2 of 3 addressed"), "re-request → Re-review · 2 of 3 addressed");
  check(await page.locator('.card[data-key="o/r#203"]').count() === 1, "a comment after your changes request keeps the PR on Reviews");
  check((await page.locator('.card[data-key="o/r#203"] .review-badge').allTextContents()).some((t) => t.includes("Author replied · 1 of 3")),
    "an author's thread reply counts only when it came after your latest review");
  await page.locator('.card[data-key="o/r#203"] .card-meta').click();
  await page.waitForSelector("#sidebar .cv-parent");
  check((await page.locator("#sidebar .cv-parent .cv-body").allTextContents()).some((t) => t.trim() === "Rename this"),
    "a thread reply shows the comment it answers");
  await page.keyboard.press("Escape");
  check((await page.locator('.card.merged[data-key="o/r#97"] .review-badge').allTextContents()).some((t) => t.includes("Author replied")),
    "an author's reply after merge shows Author replied on the Recently merged card");
  check((await page.locator('.card.merged[data-key="o/r#96"] .review-badge').allTextContents()).some((t) => t.includes("Author replied")),
    "an author's comment after your review shows Author replied");
  check(await page.locator('.card.merged[data-key="o/r#95"] .review-badge').count() === 0,
    "an author's comment you already answered shows no Author replied");
  check(await page.locator('.card[data-key="o/r#204"]').count() === 0, "a comment-only review doesn't add the PR to Reviews");
  check(await page.locator('.card[data-key="o/r#205"]').count() === 1, "a comment-only review that answered your review request keeps the PR on Reviews");
  const forks = page.locator(".batch-group", { hasText: "Approve workflows" });
  check(await forks.locator(".batch-row").count() === 3, "fork PRs waiting on workflows gather in one group across authors");
  await forks.locator('.batch-row[data-key="o/r#206"] .card-meta').click();
  await page.locator('#sidebar [data-pr-action="approve_workflows"]').click();
  await page.waitForFunction(() => !document.querySelector('#sidebar [data-pr-action="approve_workflows"]'), null, { timeout: 5000 }).catch(() => {});
  check((await chipText(page, 206))?.trim() === "Review" && await forks.locator(".batch-row").count() === 2,
    "Approve workflows approves the runs, and the PR leaves the group");
  const approvedRuns = page.waitForRequest((r) => r.url().includes("action=approve_workflows"));
  await forks.locator("button.batch-run").click();
  await approvedRuns;
  check(await forks.count() === 0 && (await chipText(page, 210))?.trim() === "Review",
    "Approve workflows for a group clears each PR's step at once");
  await page.keyboard.press("Escape");
  const merges = page.locator(".batch-group", { hasText: "Ready to merge" });
  check(await merges.locator(".batch-row").count() === 2 && await page.locator('.batch-row[data-key="o/r#214"]').count() === 0,
    "approved PRs with Merge next gather in Ready to merge, but not one pushed to since you approved");
  const merging = page.waitForRequest((r) => r.url().includes("api/batch-merge"));
  await merges.locator("button.batch-run").click();
  check(JSON.parse((await merging).postData()).keys.length === 2, "Merge sends the checked PRs in one request");
  check(await page.locator('.card.merged[data-key="o/r#212"]').count() === 1 && await page.locator('.card:not(.merged)[data-key="o/r#213"]').count() === 0,
    "merged PRs move to Recently merged at once");
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#201"] .next-row').click();
  await page.waitForSelector('#sidebar [data-pr-action="submit_draft_review"]');
  check(await sb.locator('a.btn-link:has-text("Finish review on GitHub")').count() === 0, "a draft Shipyard can show is finished here, with no GitHub button");
  check(await sb.locator('.next-card :text("Continue in")').count() === 0, "a review card has no Continue button");
  await sb.locator("#sidebar .dc textarea, .dc textarea").first().waitFor({ timeout: 5000 }).catch(() => {});
  check(await sb.locator('textarea[data-field^="dc-"]').count() === 2 && await sb.locator(".dc-code .hl").first().textContent().then((t) => t.includes("return [w.lower()")),
    "the pre-review card shows each draft comment under its code, with the commented line marked");
  await sb.locator('textarea[data-field="dc-PRC1"]').fill("Accents get stripped before exact matches.");
  const saved = page.waitForResponse((r) => r.url().includes("action=edit_draft_comment"));
  await sb.locator('[data-pr-action="edit_draft_comment"][data-comment-id="PRC1"]').click();
  await saved;
  check(await sb.locator('textarea[data-field="dc-PRC1"]').inputValue() === "Accents get stripped before exact matches.", "Save keeps the edited draft comment");
  const del = sb.locator('[data-pr-action="delete_draft_comment"][data-comment-id="PRC2"]');
  await del.click();
  check((await del.textContent()).includes("Delete this comment?"), "Delete asks once more");
  await del.click();
  await page.waitForFunction(() => !document.querySelector('#sidebar textarea[data-field="dc-PRC2"]'), null, { timeout: 5000 }).catch(() => {});
  check(await sb.locator('textarea[data-field^="dc-"]').count() === 1, "a confirmed Delete removes the draft comment");
  check((await sb.locator(".nc-verdict").textContent()).includes("Request changes"), "the pre-review leads with its verdict");
  check(!(await sb.locator(".next-card.first").textContent()).includes("Solid overall"), "a review card with a verdict leaves out the summary");
  const auto = sb.locator("input[data-auto-approve]");
  check(await auto.isChecked() && (await sb.locator(".next-card.first .sb-auto label").getAttribute("title")).startsWith("Set by the pre-review")
    && await sb.locator(".sb-h", { hasText: "Auto-approve" }).count() === 0 && await sb.locator(".nc-opts .sb-auto").count() === 1,
    "the pre-review turns auto-approve on for small asks, above the card's submit button");
  let finishAuto;
  const autoHeld = new Promise((resolve) => { finishAuto = resolve; });
  await page.route("**/api/auto-approve?*", async (route) => { await autoHeld; await route.continue(); });
  await auto.uncheck();
  check((await sb.locator(".sb-auto label").getAttribute("title")).startsWith("Set by you") && !(await auto.isChecked()),
    "unchecking auto-approve shows your choice before the server answers");
  check(await serverPush(page) && !(await auto.isChecked()), "a server push while saving auto-approve doesn't check it again");
  const autoSaved = page.waitForResponse((r) => r.url().includes("api/auto-approve"));
  finishAuto();
  await autoSaved;
  await page.unroute("**/api/auto-approve?*");
  check(!(await auto.isChecked()), "unchecking auto-approve saves your choice");
  if (shots) await page.screenshot({ path: `${shots}/sidebar-review.png` });
  check(await sb.locator('select[data-field="ds-PRR1-event"]').inputValue() === "REQUEST_CHANGES"
    && await sb.locator('textarea[data-field="ds-PRR1"]').inputValue() === "One issue with accents below.",
    "Submit starts from the pre-review's verdict and the draft's summary");
  await sb.locator('[data-pr-action="submit_draft_review"]').click();
  await page.waitForFunction(() => !document.body.classList.contains("sidebar-open"), null, { timeout: 5000 }).catch(() => {});
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Submit review sends the draft and closes the sidebar");
  await page.locator('.card[data-key="o/r#202"] .next-row').click();
  await page.waitForSelector('#sidebar textarea[data-field="ds-PRR2"]', { timeout: 5000 }).catch(() => {});
  check(await sb.locator('textarea[data-field="ds-PRR2"]').inputValue().catch(() => "") === "Thanks! Empty exports still crash (export.py:40)."
    && await sb.locator('select[data-field="ds-PRR2-event"]').inputValue() === "COMMENT"
    && await sb.locator('textarea[data-field^="dc-"]').count() === 0
    && await sb.locator('a.btn-link:has-text("Finish review on GitHub")').count() === 0,
    "the re-review card shows its drafted comment to edit and submit here");
  await sb.locator('textarea[data-field="ds-PRR2"]').fill("Empty exports still crash.");
  await sb.locator('select[data-field="ds-PRR2-event"]').selectOption("REQUEST_CHANGES");
  let failGitHub;
  const githubAnswered = new Promise((resolve) => { failGitHub = resolve; });
  await page.route("**/api/pr-action?*", async (route) => {
    await githubAnswered;
    await route.fulfill({ status: 502, json: { error: "GitHub is down." } });
  });
  const laneOf = (key) => page.evaluate((k) => document.querySelector(`.card[data-key="${k}"]`)?.closest(".lane")?.querySelector(".lane-header")?.textContent || "", key);
  await sb.locator('[data-pr-action="submit_draft_review"]').click();
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Submit review closes the sidebar without waiting on GitHub");
  check((await laneOf("o/r#202")).startsWith("Review submitted"), "a submitted review moves its card to Review submitted before GitHub answers");
  failGitHub();
  await page.waitForSelector("#error-dialog[open]", { timeout: 5000 }).catch(() => {});
  check((await page.locator("#error-title").textContent()).includes("Couldn't submit the review on o/r#202"), "a failed submit says which PR it was");
  check((await laneOf("o/r#202")).startsWith("To review"), "a review GitHub didn't take moves back to To review");
  await page.locator("#error-action").click();
  await page.waitForSelector('#sidebar textarea[data-field="ds-PRR2"]', { timeout: 5000 }).catch(() => {});
  check(await sb.locator('textarea[data-field="ds-PRR2"]').inputValue().catch(() => "") === "Empty exports still crash.",
    "Reopen brings back the card with what you typed");
  await page.unroute("**/api/pr-action?*");
  await sb.locator('[data-pr-action="submit_draft_review"]').click();
  await page.waitForFunction(() => !document.body.classList.contains("sidebar-open"), null, { timeout: 5000 }).catch(() => {});
  check(!(await page.evaluate(() => document.body.classList.contains("sidebar-open"))), "Submit review sends the re-review and closes the sidebar");
  await page.locator("#repo-select").selectOption("");
  await page.locator('.card[data-key="me/tools#207"] .card-meta').click();
  await sb.locator('button:has-text("Run pre-review")').click();
  await page.waitForSelector('#sidebar [data-pr-action="submit_draft_review"]', { timeout: 20000 }).catch(() => {});
  await sb.locator('select[data-field="ds-PRR3-event"]').selectOption("COMMENT");
  let ownedAnswer;
  const ownedGate = new Promise((resolve) => { ownedAnswer = resolve; });
  await page.route("**/api/pr-action?*", async (route) => { await ownedGate; await route.continue(); });
  await sb.locator('[data-pr-action="submit_draft_review"]').click();
  check((await laneOf("me/tools#207")).startsWith("Review submitted")
    && !(await page.locator('.card[data-key="me/tools#207"] .next-row').count()),
    "a review on your own repo moves to Review submitted, with no Review step, before GitHub answers");
  check(await serverPush(page) && (await laneOf("me/tools#207")).startsWith("Review submitted"),
    "a server push while the review is still sending doesn't move it back");
  const ownedDone = page.waitForResponse((r) => r.url().includes("action=submit_draft_review"));
  ownedAnswer();
  await ownedDone;
  await page.unroute("**/api/pr-action?*");
  await page.waitForTimeout(300);
  check((await laneOf("me/tools#207")).startsWith("Review submitted"), "it stays there before search lists it as reviewed");
  await page.locator("#repo-select").selectOption("o/r");
  await page.waitForFunction(() => document.querySelector("#list-title").textContent.includes("o/r"));
  await page.keyboard.press("Escape");
  check(!(await sb.isVisible()), "Esc closes the sidebar");
  await page.locator('.card[data-key="o/r#205"] .card-meta').click();
  check(!(await page.evaluate(() => window.__dashboard.state.serverState.prs["o/r#205"].session)), "a PR you only commented on has no session yet");
  const description = sb.locator(".sb-section:has([data-description-toggle])");
  await description.locator(".cv-body").waitFor({ timeout: 5000 }).catch(() => {});
  check((await description.locator(".cv-body p").first().textContent().catch(() => "")) === "Bumps glob.", "a PR you review shows its description");
  check(await description.locator(".cv-body details:not([open]) summary").textContent() === "Release notes"
    && await description.locator(".cv-body table td").count() === 2, "the description's HTML renders: details start closed, tables are tables");
  check(!(await page.evaluate(() => window.__xss)) && await description.locator(".cv-body script, .cv-body [onerror], .cv-body a[href^='javascript']").count() === 0
    && (await description.locator(".cv-body").textContent()).includes("bad link"), "scripts, handlers and javascript: links are dropped");
  check(await description.locator(".cv-body li").textContent() === "☑ Ran tests", "a task list keeps its checkboxes");
  check((await description.locator(".cv-body img").getAttribute("src"))?.endsWith(encodeURIComponent("https://github.com/user-attachments/assets/d2fa4518-d649-4c36-85a2-3d08fae2dff3")),
    "a pasted image loads from its unsigned address through the server");
  await description.locator(".cv-body summary").click();
  await description.locator(".cv-body details[open]").waitFor();
  await page.waitForTimeout(50);
  await page.keyboard.press("Escape");
  await page.locator('.card[data-key="o/r#205"] .card-meta').click();
  check(await description.locator(".cv-body details[open]").count() === 1, "an opened details stays open");
  if (shots) await page.screenshot({ path: `${shots}/description.png` });
  await description.locator("[data-description-toggle]").click();
  check(await description.locator(".cv-body").count() === 0, "the description collapses");
  await description.locator("[data-description-toggle]").click();
  check(await description.locator(".cv-body").count() === 1, "and opens again");
  await sb.locator("button.wt-agent[data-agent-start]").click();
  check(await page.waitForFunction(() => window.__dashboard.state.serverState.prs["o/r#205"].session?.id, null, { timeout: 10000 }).then(() => true, () => false)
    && !(await page.locator("#error-dialog[open]").count()), "the header's agent button starts a session when the PR has none");
  await page.keyboard.press("Escape");
  await page.locator(".card[data-key] .card-meta").first().click();
  await sb.locator(".sb-h").first().click();
  check(await sb.isVisible(), "a click inside the sidebar keeps it open");
  await page.mouse.click(8, 890);
  check(!(await sb.isVisible()), "a click on the board's empty space closes the sidebar");

  await page.locator('.tab[data-filter="insights"]').click();
  await page.waitForSelector(".ins-chart >> nth=2");
  check((await page.locator(".ins-tile").first().textContent()).includes("Merged this week"), "Insights leads with this week's merges");
  check(await page.locator(".ins-panel:has-text('Who reviews your PRs') .ins-people tbody tr").count() > 0, "Insights lists who reviews your PRs");
  check(!(await page.locator(".ins-panel:has-text('Whose PRs you review')").textContent()).includes("dependabot"), "bot PRs stay out of the review numbers");
  check(await page.locator(".ins-chart .s-mine").count() > 0, "Insights charts the last 12 weeks of merges");
  check(await page.locator("#sort-select").isHidden(), "Insights has no sort order");
  if (shots) await page.screenshot({ path: `${shots}/insights.png`, fullPage: true });
  await page.locator('.tab[data-filter="mine"]').click();
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(" | ")}` : ""}`);

  check(mergedCalls.length === 0, "merged history arrives with the server's pushes, without the page asking");

  console.log("load failures");
  const failing = await openPage(browser, DEMO_PORT);
  const fail = (route) => route.fulfill({ status: 500, json: { error: "boom" } });
  await failing.page.route("**/api/timeline?*", fail);
  await failing.page.locator('.tab[data-filter="review"]').click();
  await failing.page.locator('.card[data-key="o/r#205"] .card-meta').click();
  const retry = failing.page.locator("#sidebar [data-detail-retry]");
  await retry.waitFor({ timeout: 5000 }).catch(() => {});
  check((await failing.page.locator("#sidebar .nc-error").textContent().catch(() => "")).includes("boom"), "a failed details read shows its error");
  await failing.page.unroute("**/api/timeline?*");
  await retry.click();
  check(await failing.page.locator("#sidebar [data-description-toggle]").waitFor({ timeout: 5000 }).then(() => true, () => false)
    && await retry.count() === 0, "Retry reads the details again");
  await failing.page.keyboard.press("Escape");
  await failing.page.locator('.tab[data-filter="mine"]').click();
  await failing.page.route("**/api/merged?*", fail);
  await failing.page.locator('button.merged-more[data-merged="more"]').click();
  check(await failing.page.locator("#error-dialog[open]:has-text('boom')").waitFor({ timeout: 5000 }).then(() => true, () => false),
    "a failed Show more says why");
  await failing.context.close();

  console.log("search");
  check(await page.locator("#search-input").isHidden(), "search starts as an icon");
  await page.keyboard.press("/");
  check(await page.locator("#search-input").evaluate((el) => el === document.activeElement), "/ opens the search box");
  await page.locator("#search-input").fill("99");
  await page.waitForSelector('.merged-divider.search ~ .card.merged[data-key="o/r#99"]');
  check(mergedCalls.at(-1)?.includes("q=99"), "a search asks the server's GitHub search for merged PRs");
  await page.locator("#search-input").fill("#101");
  await page.waitForSelector('.card[data-key="o/r#101"]:not(.merged)');
  check(await page.locator(".card:not(.merged)").count() === 1, "a search narrows the open cards too");
  check((await page.locator("#list-title").textContent()).startsWith("1 of ") && await page.locator("#search.filtering").count() === 1,
    "a filtered board says how many of its PRs match and tints the search box");
  check((await page.locator("#search-banner").textContent()).includes("“#101”"), "a filtered board shows a bar naming the search");
  await page.locator("#search-input").fill("no such pr");
  check(await page.waitForFunction(() => !document.querySelector(".card") && document.querySelector(".merged-none"), null, { timeout: 3000 })
    .then(() => true, () => false), "a search with no matches empties the board instead of showing recent merges");
  await page.locator("#search-input").fill("#101");
  await page.waitForSelector(".card:not(.merged) >> nth=0");
  await page.locator("#search-input").blur();
  await page.keyboard.press("Escape");
  await page.waitForSelector(".merged-divider:not(.search)");
  check(await page.locator("#search-input").waitFor({ state: "hidden", timeout: 2000 }).then(() => true, () => false),
    "Esc clears the search and collapses it to the icon, even with the box unfocused");
  const callsBefore = mergedCalls.length;
  await page.keyboard.press("/");
  await page.locator("#search-input").fill("#101");
  await page.waitForFunction((n) => window.__dashboard.state.mergedSearch.key && !window.__dashboard.state.mergedSearch.loading, callsBefore);
  check(mergedCalls.length > callsBefore, "repeating a cleared search asks the server again");
  await page.keyboard.press("Escape");

  console.log("first run");
  await page.route("**/api/setup-check", (route) => route.fulfill({ json: { ok: true, checks: [
    { label: "GitHub", ok: false, detail: "no token", fix: "Run `gh auth login` in a terminal, then check again." }] } }));
  await page.evaluate(() => {
    const { state, render } = window.__dashboard;
    Object.assign(state.serverState, { welcome: true, automation: "held" });
    render();
  });
  const welcome = page.locator("#welcome-dialog[open]");
  await welcome.waitFor();
  const heights = [await welcome.evaluate((d) => d.offsetHeight)];
  check((await welcome.textContent()).includes("Your coding agent."), "the welcome starts with what Shipyard does, naming no agent");
  await welcome.locator('[data-wel="next"]').click();
  await welcome.locator(".wel-fix").waitFor();
  check((await welcome.textContent()).includes("gh auth login"), "a failing setup check says how to fix it");
  await page.unroute("**/api/setup-check");
  await welcome.locator('[data-wel="recheck"]').click();
  await welcome.locator(".wel-mark.ok").nth(1).waitFor();
  check(await welcome.locator(".wel-mark.bad, [data-wel=recheck]").count() === 0, "checking again shows GitHub and the agent working");
  if (shots) await page.screenshot({ path: `${shots}/welcome-checks.png` });
  heights.push(await welcome.evaluate((d) => d.offsetHeight));
  await welcome.locator('[data-wel="next"]').click();
  heights.push(await welcome.evaluate((d) => d.offsetHeight));
  check(await welcome.locator('[data-pick="o"]').count() === 1, "it suggests views from the owners of your PRs");
  await welcome.locator('[data-wel="next"]').click();
  heights.push(await welcome.evaluate((d) => d.offsetHeight));
  check((await welcome.textContent()).includes("re-reviews PRs you reviewed when they change"),
    "its last step says what turning Shipyard on would do, from your settings");
  check(heights.every((h) => h === heights[0]), `the welcome keeps one size across its steps${heights.every((h) => h === heights[0]) ? "" : `: ${heights}`}`);
  if (shots) await page.screenshot({ path: `${shots}/welcome.png` });
  await welcome.locator('[data-wel="done"]').last().click();
  await page.waitForSelector("#welcome-dialog[open]", { state: "detached" });
  check(await page.locator(".auto-intro, .welcome").count() === 0, "after the welcome, the board shows no prompt of its own");
  await page.evaluate(() => { window.__dashboard.state.serverState.automation = "on"; });

  console.log("settings");
  await page.click("#settings-btn");
  await page.click('#set-nav [data-pane="rules"]');
  await page.waitForSelector('[data-path="rules.nudge.after_hours"] input');
  check(await page.locator(".list").isHidden() && (await page.evaluate(() => location.hash)) === "#settings/rules",
    "settings open as their own page, one pane at a time");
  const fileSets = () => page.evaluate(async () => (await (await fetch("api/settings")).json()).fields
    .filter((f) => f.set && f.path[0] !== "views").map((f) => f.path.join(".")));
  check((await fileSets()).length === 0, "settings show every field at its default before any change");
  const hours = page.locator('[data-path="rules.nudge.after_hours"] input');
  await hours.fill("48");
  await hours.press("Enter");
  await page.waitForSelector('[data-path="rules.nudge"] .set-dot');
  check(await page.locator('#set-nav [data-pane="rules"] .set-nav-count').textContent() === "1", "the sidebar counts a pane's changed settings");
  check((await page.locator('[data-path="rules.nudge"] .set-default').textContent()) === "Default: 24" &&
    JSON.stringify(await fileSets()) === '["rules.nudge.after_hours"]', "changing a setting writes only that key and shows its default");
  await page.locator('[data-path="rules.nudge"] [data-reset]').click();
  await page.waitForSelector('[data-path="rules.nudge"] .set-dot', { state: "detached" });
  check((await fileSets()).length === 0, "Reset takes the setting back out of the file");
  const order = await page.locator("#settings-fields .set-row").evaluateAll((rows) => rows.map((r) => r.dataset.path));
  check(order.indexOf("rules.passes.ci_failed") === order.indexOf("rules.fix_ci") + 1 &&
    order.indexOf("rules.instructions.ci_failed") === order.indexOf("rules.passes.ci_failed") + 1 &&
    order.indexOf("auto.rerun_checks") === order.indexOf("rules.passes.ci_failed") + 2 &&
    order.indexOf("auto.approve_rereview") === order.indexOf("rules.passes.re_review") + 2,
    "each pass sits under its next step, with its instructions and automatic actions under it");
  check(JSON.stringify(await page.locator("#settings-fields .set-heading").allTextContents()) === '["My PRs","Reviews"]',
    "workflows group under the board's two tabs");
  await page.click('.set-nav-sub[data-sub="reviews"]');
  await page.waitForSelector('.set-nav-sub.current[data-sub="reviews"]');
  check((await page.evaluate(() => location.hash)) === "#settings/rules/reviews", "a workflow group in the sidebar jumps to its section and stays marked");
  await page.locator('[data-path="rules.fix_ci"] input').uncheck();
  await page.waitForSelector('[data-path="rules.fix_ci"] .set-dot');
  check(await page.locator('[data-path="rules.passes.ci_failed"], [data-path="auto.rerun_checks"]').count() === 0,
    "turning a next step off hides its pass and actions");
  await page.locator('[data-path="rules.fix_ci"] [data-reset]').click();
  await page.waitForSelector('[data-path="auto.rerun_checks"]');
  await page.click('[data-path="rules.passes.ci_failed"] [data-value="ask"]');
  await page.waitForSelector('[data-path="rules.passes.ci_failed"] [data-value="ask"][aria-pressed="true"]');
  check(JSON.stringify(await fileSets()) === '["rules.passes.ci_failed"]', "the agent pass switches with one click");
  await page.locator('[data-path="rules.passes.ci_failed"] [data-reset]').click();
  await page.waitForSelector('[data-path="rules.passes.ci_failed"] [data-value="auto"][aria-pressed="true"]');
  const instructions = page.locator('[data-path="rules.instructions.ci_failed"] textarea');
  await instructions.fill("Flaky specs live in spec/system.");
  await instructions.blur();
  await page.waitForSelector('[data-path="rules.instructions.ci_failed"] .set-dot');
  await instructions.fill("");
  await instructions.blur();
  await page.waitForSelector('[data-path="rules.instructions.ci_failed"] .set-dot', { state: "detached" });
  check((await fileSets()).length === 0, "a pass's instructions save, and clearing them takes them back out of the file");
  await page.click('[data-prompt="rules.instructions.ci_failed"] summary');
  check(/failing job log[\s\S]*Your instructions go here[\s\S]*Answer with one JSON object/.test(
    await page.locator('[data-prompt="rules.instructions.ci_failed"] pre').textContent()),
    "Shipyard's prompt shows where a pass's instructions go");
  if (shots) await page.screenshot({ path: `${shots}/passes.png`, fullPage: true });
  await page.click('#set-nav [data-pane="agent"]');
  await page.waitForSelector('[data-path="agent.url"]');
  check(await page.locator('[data-path="agent.command"]').count() === 0, "opening by URL hides the command");
  await page.selectOption('[data-path="agent.mode"] select', "command");
  await page.waitForSelector('[data-path="agent.command"]');
  check(await page.locator('[data-path="agent.url"]').count() === 0, "running a command hides the URL");
  await page.locator('[data-path="agent.mode"] [data-reset]').click();
  await page.waitForSelector('[data-path="agent.url"]');
  await page.click("#settings-back");
  await page.waitForSelector(".list", { state: "visible" });
  check((await page.evaluate(() => location.hash)) === "", "Back to board returns to the board");

  console.log("refresh");
  await page.waitForTimeout(1100);  // clicking back into this page focused its window, and a second focus that soon is ignored
  const asked = page.waitForRequest((r) => r.url().endsWith("api/check-now"), { timeout: 3000 }).then(() => true, () => false);
  await page.evaluate(() => {
    window.__dashboard.state.serverState.status.lastPoll = "2000-01-01T00:00:00Z";
    dispatchEvent(new Event("focus"));
  });
  check(await asked, "coming back to the window asks the server to check GitHub");
  await page.evaluate(() => { window.__dashboard.state.serverState.status.polling = true; window.__dashboard.updateGitHubStatus(); });
  check(await page.locator("#github-status.checking #last-updated").textContent() === "Checking GitHub…", "a check in progress says so");

  console.log("narrow window");
  const narrow = await openPage(browser, DEMO_PORT, { width: 420, height: 900 });
  check(await narrow.page.locator('.card[data-key="o/r#101"]').count() === 1, "a browser with nothing stored shows the server's saved view");
  await narrow.page.locator('.card[data-key="o/r#101"] .card-meta').click();
  await narrow.page.waitForSelector("#sidebar .sb-title");
  const settled = () => narrow.page.waitForFunction(() => {
    const r = document.querySelector("#sidebar").getBoundingClientRect();
    const wide = Math.min(704, innerWidth - 4 * parseFloat(getComputedStyle(document.documentElement).fontSize));
    return r.right === innerWidth && (innerWidth > 900 ? r.width === wide : r.left === 0);
  });
  await settled();
  const box = await narrow.page.locator("#sidebar").boundingBox();
  check(box.x === 0 && box.y === 0 && box.width === 420 && box.height === 900, "sidebar covers the window on a narrow one");
  check(await narrow.page.locator("#sidebar .sb-back").isVisible(), "the covering sidebar has a way back to the board");
  const overflow = await narrow.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check(overflow <= 0, "no horizontal scroll on a phone-width window");
  await narrow.page.setViewportSize({ width: 1100, height: 900 });
  await settled();
  const under = await narrow.page.evaluate(() => {
    const list = document.querySelector(".list").getBoundingClientRect();
    return list.right > document.querySelector("#sidebar").getBoundingClientRect().left
      && Math.round(list.right) === Math.round(document.querySelector(".container").getBoundingClientRect().right - parseFloat(getComputedStyle(document.querySelector(".container")).paddingRight));
  });
  check(under, "the sidebar overlays the board without moving it on a wider window");
  await narrow.page.setViewportSize({ width: 420, height: 900 });
  await settled();
  if (shots) await narrow.page.screenshot({ path: `${shots}/narrow.png`, fullPage: true });

  console.log("new activity");
  check(await narrow.page.locator(".new-dot").count() === 0, "a first load marks nothing as new");
  await narrow.page.evaluate(() => localStorage.setItem("ghpr.seen", JSON.stringify({ since: "2000-01-01T00:00:00Z", prs: {} })));
  await narrow.page.reload();
  await narrow.page.waitForSelector('.card[data-key="o/r#102"] .new-dot');
  await narrow.page.locator('.card[data-key="o/r#102"] .card-meta').click();
  await narrow.page.waitForSelector("#sidebar .sb-title");
  await narrow.page.locator("#sidebar [data-close]").first().click();
  check(await narrow.page.locator('.card[data-key="o/r#102"] .new-dot').count() === 0, "opening a PR clears its new-activity dot");

  console.log("GitHub failure");
  await narrow.page.evaluate(() => {
    const { state, updateGitHubStatus } = window.__dashboard;
    state.serverState.status.github = "GitHub rate limit: You have exceeded a secondary rate limit. Retrying at 3:05 PM.";
    updateGitHubStatus();
  });
  await narrow.page.waitForSelector("#stale-banner:not(.hidden)");
  check((await narrow.page.locator("#stale-detail").textContent()).includes("You have exceeded a secondary rate limit."),
    "a failed server poll shows GitHub's message in the stale banner");
  console.log("dark theme");
  await narrow.page.emulateMedia({ colorScheme: "dark" });
  const bodyBg = () => narrow.page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  check(await bodyBg() === "rgb(247, 249, 250)", "the page is light by default, even when the system is dark");
  await narrow.page.goto(`http://localhost:${DEMO_PORT}/#settings/appearance`);
  await narrow.page.locator('[data-path="theme"] button[data-value="dark"]').click();
  await narrow.page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  const sums = await narrow.page.evaluate(() => ["body", ".card", ".card-title"].map((sel) => {
    const cs = getComputedStyle(document.querySelector(sel));
    return (sel === "body" || sel === ".card" ? cs.backgroundColor : cs.color).match(/\d+/g).slice(0, 3).reduce((n, v) => n + Number(v), 0);
  }));
  check(sums[0] < 200 && sums[1] < 250 && sums[2] > 500, "the Dark theme gives dark surfaces and light text");
  await narrow.page.reload();
  check(await narrow.page.evaluate(() => document.documentElement.dataset.theme) === "dark", "a saved theme survives a reload");
  await narrow.page.locator('[data-path="theme"] [data-reset]').click();
  await narrow.page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  check(narrow.errors.length === 0, `no page errors narrow${narrow.errors.length ? `: ${narrow.errors.join(" | ")}` : ""}`);

  await browser.close();
} finally {
  for (const child of children) child.kill();
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
