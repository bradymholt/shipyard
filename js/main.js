// Entry point: starts the page.
import { state } from "./base.js";
import { connectServerEvents, moveLocalViews, noteWatching, refreshOnFocus } from "./server.js";
import { updateGitHubStatus } from "./data.js";
import { render } from "./board.js";
import { renderRepoSelect, renderViewsList, route } from "./settings.js";
import { closeSidebar, openSidebar } from "./sidebar.js";

for (const key of Object.keys(localStorage)) {
  if (key === "ghpr.token" || key === "ghpr.ownerTypes" || key === "ghpr.theme" || key.startsWith("ghpr.cache.")) localStorage.removeItem(key);
}

moveLocalViews().finally(() => {
  renderRepoSelect();
  renderViewsList();
  render();
});

connectServerEvents();
route();


setInterval(updateGitHubStatus, 10 * 1000);
setInterval(noteWatching, 20 * 1000);

document.addEventListener("visibilitychange", refreshOnFocus);
// Switching back from another app focuses the window without changing the tab's visibility.
addEventListener("focus", refreshOnFocus);

window.__dashboard = { render, state, openSidebar, closeSidebar, updateGitHubStatus };
