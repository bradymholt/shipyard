"""The server's memory, in one SQLite file in the data folder (see app.data_dir): the last
snapshot of each PR, events already handled, pins, snoozes, cards, passes, activity,
how often each action ran automatically on each PR, whether each may be approved
on a re-review, the page's session token, and which view is showing."""
import json
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timezone

SCHEMA = """
CREATE TABLE IF NOT EXISTS prs (key TEXT PRIMARY KEY, node_id TEXT, snapshot TEXT NOT NULL, seen REAL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, head TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL, data TEXT, UNIQUE (key, name, head));
CREATE TABLE IF NOT EXISTS pins (key TEXT PRIMARY KEY, path TEXT, session_id TEXT, how TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS snoozes (key TEXT PRIMARY KEY, until TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approval_dismissals (key TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cards (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL,
  created TEXT NOT NULL, updated TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS passes (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL, name TEXT NOT NULL, head TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL, mode TEXT, session_id TEXT, card_id INTEGER, question TEXT, error TEXT,
  summary TEXT, created TEXT NOT NULL, finished TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS passes_once ON passes (key, name, head);
CREATE TABLE IF NOT EXISTS activity (id INTEGER PRIMARY KEY, key TEXT NOT NULL, at TEXT NOT NULL, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS auto_runs (key TEXT NOT NULL, action TEXT NOT NULL, count INTEGER NOT NULL,
  PRIMARY KEY (key, action));
CREATE TABLE IF NOT EXISTS auto_approve (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL, by TEXT NOT NULL,
  why TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notices (key TEXT PRIMARY KEY, head TEXT NOT NULL DEFAULT '', at TEXT NOT NULL,
  text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS cards_key ON cards (key, status);
CREATE INDEX IF NOT EXISTS passes_key ON passes (key);
CREATE INDEX IF NOT EXISTS activity_key ON activity (key, id);
"""
# Rows that belong to one PR, dropped with it.
PER_PR_TABLES = ("events", "cards", "passes", "activity", "pins", "snoozes", "approval_dismissals", "auto_runs", "auto_approve",
                 "notices")
KEEP_DAYS = 14
ACTIVITY_PER_PR = 100


def iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def now_iso():
    return iso(datetime.now(timezone.utc))


class State:
    def __init__(self, path):
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        with self.lock:
            self.db.executescript(SCHEMA)
            # A restart cuts running passes short. Re-running one could add a second
            # turn to your session, so mark it failed; its card offers Try again.
            self.db.execute("UPDATE passes SET status = 'failed', error = 'interrupted by a restart' "
                            "WHERE status IN ('running', 'queued')")
            for row in self.db.execute("SELECT card_id FROM passes WHERE error = 'interrupted by a restart' "
                                       "AND card_id IS NOT NULL").fetchall():
                self.db.execute("UPDATE cards SET data = json_set(data, '$.kind', 'error', '$.error', "
                                "'Interrupted by a restart.') WHERE id = ? AND status = 'open' "
                                "AND json_extract(data, '$.kind') = 'running'", (row[0],))
            self.db.execute("UPDATE cards SET status = 'open' WHERE status = 'acting'")
            self.db.execute("DROP TABLE IF EXISTS clicks")
            # The feedback pass and its events were once named "changes_requested".
            for old, new in (("changes_requested", "feedback"), ("pushed_after_changes_requested", "pushed_after_feedback")):
                for table in ("events", "passes"):
                    self.db.execute(f"UPDATE OR IGNORE {table} SET name = ? WHERE name = ?", (new, old))
                    self.db.execute(f"DELETE FROM {table} WHERE name = ?", (old,))
            self.db.execute("UPDATE cards SET data = json_set(data, '$.pass', 'feedback') "
                            "WHERE json_extract(data, '$.pass') = 'changes_requested'")
            self.db.execute("UPDATE cards SET status = 'done' WHERE status = 'open' "
                            "AND json_extract(data, '$.pass') = 'ask'")
            self.db.commit()

    def close(self):
        with self.lock:
            self.db.close()

    def poll_memory(self):
        value = self._meta("poll")
        return json.loads(value) if value else None

    def set_poll_memory(self, memory):
        self._set_meta("poll", json.dumps(memory))

    def session_token(self):
        """The token the page sends with every POST. It outlives restarts, so an open tab
        keeps working when saving the server's code reloads it."""
        with self.lock:
            row = self.db.execute("SELECT value FROM meta WHERE key = 'session_token'").fetchone()
            if row:
                return row[0]
            token = secrets.token_urlsafe(32)
            self.db.execute("INSERT INTO meta (key, value) VALUES ('session_token', ?)", (token,))
            self.db.commit()
            return token

    def automation(self):
        """"on" once you've let Shipyard act on its own, "held" until then, None before the
        first start decides."""
        return self._meta("automation")

    def set_automation(self, value):
        self._set_meta("automation", value)

    def welcomed(self):
        """True once the welcome was dismissed, False while it shows, None before the first start decides."""
        value = self._meta("welcomed")
        return value == "1" if value is not None else None

    def set_welcomed(self, done=True):
        self._set_meta("welcomed", "1" if done else "0")

    def has_history(self):
        return bool(self._rows("SELECT 1 FROM prs LIMIT 1") or self._meta("poll") is not None)

    def current_view(self):
        return self._meta("current_view", "")

    def set_current_view(self, view):
        self._set_meta("current_view", view)

    def insights_history(self, view):
        value = self._meta(f"insights:{view}")
        return json.loads(value) if value else None

    def set_insights_history(self, view, value):
        self._set_meta(f"insights:{view}", json.dumps(value))

    def take_old_views(self):
        """Views saved here before they moved to the config file, once."""
        value = self._meta("views")
        self._exec("DELETE FROM meta WHERE key = 'views'")
        return json.loads(value) if value else None

    def _meta(self, key, default=None):
        rows = self._rows("SELECT value FROM meta WHERE key = ?", (key,))
        return rows[0]["value"] if rows else default

    def _set_meta(self, key, value):
        self._exec("INSERT INTO meta (key, value) VALUES (?, ?) "
                   "ON CONFLICT(key) DO UPDATE SET value = excluded.value", (key, value))

    def _exec(self, sql, args=()):
        with self.lock:
            cur = self.db.execute(sql, args)
            self.db.commit()
            return cur

    def _rows(self, sql, args=()):
        with self.lock:
            return [dict(r) for r in self.db.execute(sql, args).fetchall()]

    # ---- PR snapshots
    def pr(self, key):
        rows = self._rows("SELECT snapshot FROM prs WHERE key = ?", (key,))
        return json.loads(rows[0]["snapshot"]) if rows else None

    def prs(self):
        return [json.loads(r["snapshot"]) for r in self._rows("SELECT snapshot FROM prs")]

    def save_pr(self, snap):
        self._exec("INSERT INTO prs (key, node_id, snapshot, seen) VALUES (?, ?, ?, ?) "
                   "ON CONFLICT(key) DO UPDATE SET node_id = excluded.node_id, "
                   "snapshot = excluded.snapshot, seen = excluded.seen",
                   (snap["key"], snap["id"], json.dumps(snap), time.time()))

    def forget_nodes(self, node_ids):
        if not node_ids:
            return
        marks = ",".join("?" * len(node_ids))
        with self.lock:
            keys = [r[0] for r in self.db.execute(f"SELECT key FROM prs WHERE node_id IN ({marks})", tuple(node_ids))]
            for table in ("prs", *PER_PR_TABLES):
                self.db.execute(f"DELETE FROM {table} WHERE key IN ({','.join('?' * len(keys))})", keys)
            self.db.commit()

    def open_node_ids(self):
        """Open PRs still on one of your lists; a PR that dropped off every list (say a
        review request was withdrawn) is read once more, then left alone. A recently
        merged PR whose approval comments still hold a card keeps being read until you
        answer."""
        out = set()
        since = iso(datetime.fromtimestamp(time.time() - KEEP_DAYS * 86400, timezone.utc))
        for r in self._rows("SELECT key, snapshot FROM prs"):
            snap = json.loads(r["snapshot"])
            if snap.get("state") == "OPEN" and not snap.get("dropped"):
                out.add(snap["id"])
            elif (snap.get("state") == "MERGED" and (snap.get("merged_at") or "") > since and
                  any(c.get("pass") == "feedback" for c in self.cards(r["key"], ("open",)))):
                out.add(snap["id"])
        return out

    def prune(self, days=KEEP_DAYS):
        """Closed or dropped PRs stay a while for Recently Merged cleanup, then go with
        everything kept about them. Finished cards and old activity go sooner."""
        cutoff = time.time() - days * 86400
        cutoff_iso = iso(datetime.fromtimestamp(cutoff, timezone.utc))
        with self.lock:
            self.db.execute("DELETE FROM prs WHERE seen < ? AND (json_extract(snapshot, '$.state') != 'OPEN' "
                            "OR json_extract(snapshot, '$.dropped'))", (cutoff,))
            for table in PER_PR_TABLES:
                self.db.execute(f"DELETE FROM {table} WHERE key NOT IN (SELECT key FROM prs)")
            self.db.execute("DELETE FROM cards WHERE status IN ('done', 'dismissed') AND updated < ?", (cutoff_iso,))
            self.db.execute("DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity AS a WHERE "
                            "a.key = activity.key ORDER BY id DESC LIMIT ?)", (ACTIVITY_PER_PR,))
            self.db.commit()

    # ---- events
    def record_event(self, key, event):
        """True when the event is new for this PR and head; False when already handled."""
        try:
            self._exec("INSERT INTO events (key, name, head, at, data) VALUES (?, ?, ?, ?, ?)",
                       (key, event["name"], event.get("head") or "", now_iso(),
                        json.dumps(event.get("data") or {})))
            return True
        except sqlite3.IntegrityError:
            return False

    def head_seen_at(self, key, head):
        rows = self._rows("SELECT MIN(at) AS at FROM events WHERE key = ? AND head = ?", (key, head or ""))
        return rows[0]["at"] if rows else None

    # ---- pins and snoozes
    def pin(self, key):
        rows = self._rows("SELECT * FROM pins WHERE key = ?", (key,))
        return rows[0] if rows else None

    def set_pin(self, key, path, session_id, how):
        self._exec("INSERT OR REPLACE INTO pins (key, path, session_id, how, at) VALUES (?, ?, ?, ?, ?)",
                   (key, path, session_id, how, now_iso()))

    def snooze(self, key):
        rows = self._rows("SELECT until FROM snoozes WHERE key = ?", (key,))
        return rows[0]["until"] if rows else None

    def set_snooze(self, key, until):
        if until:
            self._exec("INSERT OR REPLACE INTO snoozes (key, until) VALUES (?, ?)", (key, until))
        else:
            self._exec("DELETE FROM snoozes WHERE key = ?", (key,))

    def approval_dismissed(self, key):
        rows = self._rows("SELECT at FROM approval_dismissals WHERE key = ?", (key,))
        return rows[0]["at"] if rows else None

    def dismiss_approval(self, key):
        self._exec("INSERT OR REPLACE INTO approval_dismissals (key, at) VALUES (?, ?)", (key, now_iso()))

    # ---- cards
    def add_card(self, key, data, status="open"):
        t = now_iso()
        data = {**data, "created": data.get("created") or t}
        cur = self._exec("INSERT INTO cards (key, status, data, created, updated) VALUES (?, ?, ?, ?, ?)",
                         (key, status, json.dumps(data), t, t))
        return cur.lastrowid

    def delete_card(self, card_id):
        self._exec("DELETE FROM cards WHERE id = ?", (card_id,))

    def claim_card(self, card_id):
        """Atomically move an open card to 'acting' so one press acts once."""
        cur = self._exec("UPDATE cards SET status = 'acting', updated = ? WHERE id = ? AND status = 'open'",
                         (now_iso(), card_id))
        return cur.rowcount == 1

    def card(self, card_id):
        rows = self._rows("SELECT * FROM cards WHERE id = ?", (card_id,))
        return self._card(rows[0]) if rows else None

    @staticmethod
    def _card(row):
        return {**json.loads(row["data"]), "id": row["id"], "key": row["key"], "status": row["status"],
                "updated": row["updated"]}

    def update_card(self, card_id, status=None, **fields):
        with self.lock:
            card = self.card(card_id)
            if not card:
                return None
            data = {k: v for k, v in card.items() if k not in ("id", "key", "status", "updated")}
            data.update(fields)
            self._exec("UPDATE cards SET status = ?, data = ?, updated = ? WHERE id = ?",
                       (status or card["status"], json.dumps(data), now_iso(), card_id))
            return self.card(card_id)

    def cards(self, key=None, statuses=("open", "handled")):
        marks = ",".join("?" * len(statuses))
        sql = f"SELECT * FROM cards WHERE status IN ({marks})"
        args = list(statuses)
        if key:
            sql += " AND key = ?"
            args.append(key)
        return [self._card(r) for r in self._rows(sql + " ORDER BY id", args)]

    # ---- passes
    def queue_pass(self, key, name, head, mode, card_id):
        """The new pass id, or None when this pass already ran for this head. The card
        is attached in the same insert, so a worker never sees a pass without one."""
        try:
            cur = self._exec("INSERT INTO passes (key, name, head, status, mode, card_id, created) "
                             "VALUES (?, ?, ?, 'queued', ?, ?, ?)",
                             (key, name, head or "", mode, card_id, now_iso()))
            return cur.lastrowid
        except sqlite3.IntegrityError:
            return None

    def claim_pass(self, pass_id):
        """Atomically move a queued pass to running; False when another thread got it."""
        cur = self._exec("UPDATE passes SET status = 'running' WHERE id = ? AND status = 'queued'", (pass_id,))
        return cur.rowcount == 1

    def pass_(self, pass_id):
        rows = self._rows("SELECT * FROM passes WHERE id = ?", (pass_id,))
        return rows[0] if rows else None

    def queued_passes(self):
        return self._rows("SELECT * FROM passes WHERE status = 'queued' ORDER BY id")

    def update_pass(self, pass_id, **fields):
        if fields.get("status") in ("done", "failed", "skipped"):
            fields.setdefault("finished", now_iso())
        sets = ", ".join(f"{k} = ?" for k in fields)
        self._exec(f"UPDATE passes SET {sets} WHERE id = ?", (*fields.values(), pass_id))

    def passes(self, key):
        return self._rows("SELECT * FROM passes WHERE key = ? ORDER BY id", (key,))

    def shipyard_turns(self, session_id):
        """Turns Shipyard itself added to a session (forks add none)."""
        rows = self._rows("SELECT COUNT(*) AS n FROM passes WHERE session_id = ? AND status = 'done' "
                          "AND mode IN ('resume', 'fresh')", (session_id,))
        return rows[0]["n"]

    # ---- activity and trust
    def log(self, key, text):
        self._exec("INSERT INTO activity (key, at, text) VALUES (?, ?, ?)", (key, now_iso(), text))

    def last_logged(self, key, text):
        rows = self._rows("SELECT at FROM activity WHERE key = ? AND text = ? ORDER BY id DESC LIMIT 1", (key, text))
        return rows[0]["at"] if rows else None

    def activity(self, key, limit=30):
        return list(reversed(self._rows("SELECT at, text FROM activity WHERE key = ? ORDER BY id DESC LIMIT ?",
                                        (key, limit))))

    def notice(self, key, head):
        """The last background failure on a PR, while it still has the head it had then."""
        rows = self._rows("SELECT at, text FROM notices WHERE key = ? AND head = ?", (key, head or ""))
        return rows[0] if rows else None

    def set_notice(self, key, head, text):
        self._exec("INSERT OR REPLACE INTO notices (key, head, at, text) VALUES (?, ?, ?, ?)",
                   (key, head or "", now_iso(), text))

    def clear_notice(self, key):
        self._exec("DELETE FROM notices WHERE key = ?", (key,))

    def work_since(self, since):
        """What Shipyard did since an ISO time: passes finished by kind, actions it took on
        its own, and the ones it left for you. Kept only as long as the PRs they belong to."""
        passes = self._rows("SELECT name, COUNT(*) AS n FROM passes WHERE status = 'done' AND created >= ? "
                            "GROUP BY name", (since,))
        auto = self._rows("SELECT json_extract(data, '$.handled.action') AS name, COUNT(*) AS n FROM cards "
                          "WHERE status = 'handled' AND json_extract(data, '$.handled.flag') IS NOT NULL "
                          "AND updated >= ? GROUP BY name", (since,))
        held = self._rows("SELECT json_extract(data, '$.auto_action') AS name, COUNT(*) AS n FROM cards "
                          "WHERE json_extract(data, '$.auto_held') IS NOT NULL AND updated >= ? GROUP BY name", (since,))
        oldest = self._rows("SELECT MIN(created) AS at FROM passes")[0]["at"]
        count = lambda rows: {r["name"]: r["n"] for r in rows if r["name"]}
        return {"since": since, "oldest": oldest, "passes": count(passes), "auto": count(auto), "held": count(held)}

    def auto_runs(self, key, action):
        rows = self._rows("SELECT count FROM auto_runs WHERE key = ? AND action = ?", (key, action))
        return rows[0]["count"] if rows else 0

    def count_auto_run(self, key, action):
        self._exec("INSERT INTO auto_runs (key, action, count) VALUES (?, ?, 1) "
                   "ON CONFLICT(key, action) DO UPDATE SET count = count + 1", (key, action))

    def auto_approve(self, key):
        rows = self._rows("SELECT enabled, by, why, at FROM auto_approve WHERE key = ?", (key,))
        return {"on": bool(rows[0]["enabled"]), "by": rows[0]["by"], "why": rows[0]["why"], "at": rows[0]["at"]} if rows else None

    def set_auto_approve(self, key, on, by, why=None):
        self._exec("INSERT OR REPLACE INTO auto_approve (key, enabled, by, why, at) VALUES (?, ?, ?, ?, ?)",
                   (key, int(bool(on)), by, why, now_iso()))
