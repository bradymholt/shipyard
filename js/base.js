// The page's shared state and the DOM handles every module uses. Imports nothing, so it loads first.

export const LS = {
  FILTER: "ghpr.filter",
};

export const $ = (sel) => document.querySelector(sel);

export const listBody = $("#list-body");

export const DEFAULT_LAUNCHER = {
  name: "VS Code",
  mode: "url",
  target: "workspace",
  url: "vscode://file/{path}",
  command: ["code", "{path}"],
};

// The server writes its session token and config into the page it serves.
const BOOT = JSON.parse(document.getElementById("shipyard-boot")?.textContent || "{}");

export const state = {
  prs: [],              // targeted set: my PRs plus open PRs awaiting my review
  merged: [],           // my recently merged PRs, shown as context on the My PRs tab
  reviewedPrs: [],      // open PRs I reviewed
  reviewedMerged: [],   // recently merged PRs I reviewed, shown on the review board
  recentMerged: { mine: [], review: [] },   // your latest merges everywhere, pushed by the server
  mergedHistory: { mine: [], review: [] },  // the view's older merges, fetched by Show more
  mergedCursor: undefined,   // how far back Show more has walked; null once it reaches the end
  reviewedMergedCursor: undefined,
  targetedLoaded: false,     // true once the server has polled GitHub
  viewer: null,
  ownerTypes: {},            // login -> "org" | "user", from the server's merged searches
  filter: ["review", "insights"].includes(localStorage.getItem(LS.FILTER)) ? localStorage.getItem(LS.FILTER) : "mine",
  sort: localStorage.getItem("ghpr.sort") || "priority",
  worktrees: {},        // "repo#branch" -> { path, workspace }
  sessionToken: BOOT.token || "",  // required for mutations
  pageVersion: BOOT.pageVersion || "",  // the page files this tab loaded; the server reports when they change
  views: BOOT.views || { views: [], current: "" },  // saved on the server
  launcher: BOOT.launcher || DEFAULT_LAUNCHER,
  agent: BOOT.agent || null,  // coding agent whose latest session a checkout can resume
  rules: BOOT.rules || null,  // the server's "rules" config (which chips are on)
  serverState: null, // its per-PR chips, cards, sessions, and activity, pushed over SSE
  refreshing: false,       // asked the server to poll and waiting for it
  // Instant results of actions still running, applied again over each push of older server data.
  inFlightEdits: new Set(),
  mergedExtra: 0,           // merged cards revealed past the first few
  mergedLoading: false,
  search: "",               // the board's search text: open cards are filtered here, merged history on GitHub
  // The merged search's results, for the kind, view, and text in `key`, and the cursor past them.
  mergedSearch: { key: "", prs: [], after: null, loading: false, error: "" },
};

// On a phone the lanes stack, so each can be collapsed to keep the next one in reach.
export const narrowViewport = matchMedia("(max-width: 700px)");

export function storedSet(name) {
  try { return new Set(JSON.parse(localStorage.getItem(name) || "[]")); } catch { return new Set(); }
}

export function saveStoredSet(name, set) {
  try { localStorage.setItem(name, JSON.stringify([...set])); } catch { /* storage unavailable */ }
}
