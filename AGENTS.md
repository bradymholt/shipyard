# Shipyard

A focused dashboard for staying on top of GitHub pull requests — reviewer state, CI
status, stacked PRs, and the work needing your attention, in one place. Runs locally,
served by its own local server. The simple hosted dashboard it grew out of lives on
separately as Harbor (https://github.com/bradymholt/harbor); Shipyard has no hosted mode.

Claude Code, Codex, and other agents all read this file. Never create a separate
`CLAUDE.md`.

## Architecture

- **The page** — vanilla HTML, CSS, and JS: no framework, no bundler, no build step, no
  dependencies to install. Edit the files directly. `index.html` is the markup, `app.css`
  the styles, and `js/` native ES modules, loaded from `js/main.js`: `base.js` (shared
  `state` and DOM handles; it imports nothing, so code that runs at load can rely on it),
  `server.js` (requests, the event stream, views, checkouts), `data.js` (PR lists and
  merged history), `prs.js` (review state, next steps, lanes), `board.js`, `sidebar.js`,
  `settings.js`, `insights.js` (the Insights tab's charts), and `html.js` (icons, escaping, formatting). A module can't assign to
  another's export, so shared mutable values live on `state`.
- **`shipyard.py`** — thin launcher for the server (Python 3 stdlib
  only). Keep it as the entry point: the run command, the Homebrew formula, and these docs
  all point at it.
- **`shipyard/`** — the server. It serves the page, pushes your local checkouts with
  its state, runs branch and worktree actions, and watches your PRs as a shipping
  orchestrator. The flow runs one
  way: `poll.py` (GitHub GraphQL, token from `gh auth token`) produces snapshots,
  `events.py` diffs them into named events, `rules.py` turns events into chips, passes,
  and proposed cards, and `orchestrator.py` runs passes through `agents/` (one adapter per
  coding agent: Claude Code, Codex), stores everything in SQLite (`state.py`), and pushes
  the page's state over Server-Sent Events (`server.py`). `actions.py` holds the GitHub
  calls behind card buttons; `passes/*.md` are the prompt templates. Rules never call an
  agent directly, and nothing posts under the user's name without the page showing the
  text first.
  Binds to localhost; discovery is read-only.
- **`~/.shipyard.config.json`**, or **`shipyard.config.json`** in the repo when only that
  one exists — server config (scan roots, app launcher, coding agent, `rules`, and the `auto`
  trust flags). Copy from `shipyard.config.example.json`; every setting is validated in
  `shipyard/config.py`. Saves write through a symlink to its target.
- **`tests/`** — `python3 -m unittest discover tests` for the server; `node
  tests/ui/smoke.mjs` drives the page in Chromium against `tests/ui/demo_server.py` (the
  real server over fake GitHub and agent data).

The server makes every GitHub call, with the `gh auth token` token; the page never
talks to GitHub or holds a token. The page builds its lists from the PRs the server
pushes, filtered to the current view, including your latest merges, which the server
searches every 15 minutes and pushes as their own event. It asks `/api/merged` only
for a view's older merges (Show more), reads a PR's timeline from `/api/timeline`,
and acts through `/api/pr-action`.
Settings live in that config file, and the settings page (`#settings`) edits them too. Its fields
come from `FIELDS` in `shipyard/settings.py`: each has a path into the file, a default, and
how the page shows it. A save splices one value into the file's own JSON at that path (a
reset deletes it), validates the result, and writes the raw form back, never the validated
config, so the file holds only what you changed. It refuses when the value changed since the
page loaded. A new setting goes in `validate_config` and, to show it on the page, `FIELDS`. Machine
state (PRs, cards, pins, the token, which view is showing) lives in `shipyard.db` under
`~/Library/Application Support/shipyard/` on macOS or `$XDG_DATA_HOME/shipyard/`
(`~/.local/share/shipyard/`) elsewhere, moved there from the code folder on first run;
display preferences (tab, sort, collapsed lanes) stay in the browser's local storage.

## Running it

```bash
python3 shipyard.py ~/dev     # from a checkout: serve + match PRs to clones under ~/dev
open http://localhost:4321
```

There is nothing to build or install. Users install with Homebrew (`brew install
bradymholt/tap/shipyard`, then `brew services start shipyard`), which puts the code in a
folder that each upgrade replaces: keep nothing the server writes in the code folder, and
don't assume a Git checkout or a working directory. The version is `__version__` in
`shipyard/__init__.py` (`shipyard.py --version`).

### The maintainer's machine

Homebrew runs Shipyard and this checkout supplies its code. The maintainer's dotfiles
Brewfile installs `bradymholt/tap/shipyard` and starts its service (starts at login, restarts
if it exits, logs to `$(brew --prefix)/var/log/shipyard.{out,err}.log`). `script/link-brew`
pins the formula, so `brew upgrade` and `brew autoupdate` leave it alone, and replaces its
`libexec` with a link to the main checkout, so the service runs this repo's `main`. If
`$(brew --prefix shipyard)/libexec` is not a link to this checkout (a new machine, or after
`brew reinstall`), run `script/link-brew`. It is safe to re-run, and finds the main checkout
from a worktree too.

Page edits (`index.html`, `app.css`, `js/`) show on reload; server code (`shipyard.py`,
`shipyard/`) runs after `brew services restart shipyard`. Don't start a second real server
from a checkout or worktree on another port: it would share the service's `shipyard.db` and
run every pass twice. To try a change from a worktree, use `python3 tests/ui/demo_server.py
4399`, which runs over fake data in a temporary folder.

To check the setup when something seems off:

```bash
ls -l "$(brew --prefix shipyard)/libexec"   # a link to this checkout
brew list --pinned                          # includes shipyard
brew services info shipyard                 # Running: true
tail "$(brew --prefix)/var/log/shipyard.err.log"
```

If any of these is wrong, `script/link-brew` fixes it.

## Releasing

A release is a PR that bumps `__version__` in `shipyard/__init__.py` (patch for fixes, minor
for features). Merging it runs `.github/workflows/release.yml`, which tags `vX.Y.Z`, publishes a
GitHub release with generated notes, and points `Formula/shipyard.rb` in
`bradymholt/homebrew-tap` at the new tarball. That last step uses the `TAP_TOKEN` secret, a
fine-grained token with Contents write on `homebrew-tap` only. If a step fails, re-run the
workflow from the Actions tab; each step skips what is already done.

Don't bump the version unasked. After merging a fix or feature Homebrew users would notice,
say that `main` has unreleased changes since the last tag (`git describe --tags --abbrev=0`)
and offer to release. A release doesn't change the maintainer's machine, which is pinned and
linked. A change to the formula alone (dependencies, the wrapper) goes straight to the tap
with a `revision` bump; the workflow drops `revision` at the next version.

## Design system

Colors, fonts, and spacing tokens are CSS custom properties in the `:root` block at the
top of `app.css` (`--green`, `--fg-muted`, `--purple`, `--sans`, etc.). **Use these
variables — never hardcode a hex color or font stack.** The `theme` setting picks light
(the default), dark, or the system's choice: a token whose value changes gives both as
`light-dark(light, dark)`, so a new color token needs both too. Text on a color that stays
the same in both themes (a GitHub label, an avatar) uses `--on-light` / `--on-dark`, not
`--fg` / `--surface`. When adding UI, match the weight and size of nearby elements so new
pieces don't outshout existing ones (e.g. row meta is `11px/500-600`, the PR title is
`15px/600`).

## Workflow

Ship each change end to end without being asked: commit to a feature branch, open a PR, and
merge it with `gh pr merge --squash`. An unmerged PR is an unshipped change, and merging is the
standing instruction, not something to ask about. There is no CI, so check the change yourself
before merging: run the unit tests, and the browser smoke test for page changes. Run the smoke test once, after the change is
done; while a new check is failing, debug it with a short script that runs just that check, not
the full suite. Keep
unrelated work out of the commit, and stop rather than merge when something looks wrong.

The maintainer's Homebrew service runs the main checkout (see "The maintainer's machine"),
so a merge reaches it only after that checkout pulls.
Finish with `git pull --ff-only` there; open tabs reload themselves on the next push once nothing
typed would be lost. When the pull changes `shipyard.py` or `shipyard/`, run `brew services
restart shipyard`.
