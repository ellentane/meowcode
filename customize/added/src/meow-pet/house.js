// The house: one cat for the whole machine. Every interactive session with the cat on keeps a
// file here (`<id>.json`, rewritten every heartbeat) and `cat.json` names the session holding the
// cat. Exactly one live session holds it; the rest only beat.
//
// The holder is a function of the files and the time, so every session agrees on it without
// talking: cat.json's holder while its heartbeat is fresh, else the most recently focused live
// session (ties go to the lowest id). A beat that finds cat.json naming a dead session writes the
// new holder down. Claims go through an exclusive `cat.lock`, so two sessions claiming in the same
// instant can't both win. A file that fails to parse counts as absent. `now` is always passed in.
//
// The house lives in $XDG_RUNTIME_DIR (tmpfs, gone at logout); without one there is no house and
// each session keeps its own cat.

import fs from "node:fs";
import path from "node:path";

export const HEARTBEAT_MS = 2000;
export const DEAD_MS = 6000;
const STALE_LOCK_MS = 2000;
const CLEAR_MS = 60_000; // a session dead this long has its file cleared away

export function houseDir(env = process.env) {
  const run = env.XDG_RUNTIME_DIR;
  if (!run) return null;
  try {
    fs.accessSync(run, fs.constants.W_OK);
  } catch {
    return null;
  }
  return path.join(run, "meowcode", "house");
}

function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}

// Writes through a temporary file; makes the folder again if it was wiped under us (logind clears
// the runtime dir on the last logout, even with sessions still running in tmux).
function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value));
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(value));
  }
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// A heartbeat from the future (the clock stepped back) doesn't keep a dead session alive.
const alive = (s, now) =>
  s && typeof s.heartbeat === "number" && now - s.heartbeat <= DEAD_MS && s.heartbeat - now <= HEARTBEAT_MS;
// cat.json's holder still counts while it is alive, or for a moment after a claim it made before its
// first beat
const holding = (cat, live, now) =>
  cat?.holder && (live.some((s) => s.id === cat.holder) || (typeof cat.since === "number" && now - cat.since <= DEAD_MS && now >= cat.since));

// The most recently focused of `sessions`; ties go to the lowest id.
function electee(sessions) {
  let best = null;
  for (const s of sessions)
    if (!best || (s.lastFocusAt ?? -Infinity) > (best.lastFocusAt ?? -Infinity) || ((s.lastFocusAt ?? -Infinity) === (best.lastFocusAt ?? -Infinity) && s.id < best.id))
      best = s;
  return best?.id ?? null;
}

export function createHouse({ dir, id, now }) {
  fs.mkdirSync(dir, { recursive: true });
  const mine = path.join(dir, `${id}.json`);
  const catFile = path.join(dir, "cat.json");
  const lockFile = path.join(dir, "cat.lock");
  let lastFocusAt = null;
  let lastBeat = now;
  const startedAt = now;

  function sessions(t, { clear = false } = {}) {
    const out = [];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const name of names) {
      if (!name.endsWith(".json") || name === "cat.json") continue;
      const file = path.join(dir, name);
      const s = readJson(file);
      if (alive(s, t) && typeof s.id === "string") out.push(s);
      else if (clear && (!s || typeof s.heartbeat !== "number" || t - s.heartbeat > CLEAR_MS)) fs.rmSync(file, { force: true });
    }
    return out;
  }

  function holder(t) {
    const live = sessions(t);
    const cat = readJson(catFile);
    return holding(cat, live, t) ? cat.holder : electee(live);
  }

  // Runs fn holding cat.lock; false when another session holds it. The lock carries a token, so
  // only its owner removes it.
  function withLock(fn) {
    const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
    let fd = null;
    for (let attempt = 0; attempt < 3 && fd === null; attempt++) {
      try {
        fd = fs.openSync(lockFile, "wx");
        fs.writeSync(fd, token);
      } catch (e) {
        if (fd !== null) {
          fs.closeSync(fd);
          fd = null;
        }
        if (e?.code === "ENOENT") {
          fs.mkdirSync(dir, { recursive: true });
          continue;
        }
        // a lock left by a crash goes away after a couple of seconds
        try {
          if (Date.now() - fs.statSync(lockFile).mtimeMs > STALE_LOCK_MS) fs.rmSync(lockFile, { force: true });
          else return false;
        } catch {}
      }
    }
    if (fd === null) return false;
    try {
      return fn();
    } finally {
      fs.closeSync(fd);
      try {
        if (fs.readFileSync(lockFile, "utf8") === token) fs.rmSync(lockFile, { force: true });
      } catch {}
    }
  }

  function writeHolder(who, t) {
    const cat = readJson(catFile);
    writeJson(catFile, { holder: who, since: cat?.holder === who ? cat.since : t, handoff: null });
  }

  return {
    id,
    beat(t, info = {}) {
      // just woke (the machine slept, or the loop stalled): every other heartbeat looks stale
      // until the others beat too, so don't hand the cat around this time
      const woke = t - lastBeat > DEAD_MS;
      lastBeat = t;
      if (info.focused) lastFocusAt = t;
      writeJson(mine, {
        id,
        pid: process.pid,
        window: info.window ?? null,
        columns: info.columns ?? null,
        rows: info.rows ?? null,
        cellPx: info.cellPx ?? null,
        renderer: info.renderer ?? null,
        focused: Boolean(info.focused),
        waiting: Boolean(info.waiting),
        title: info.title ?? null,
        lastFocusAt: lastFocusAt ?? startedAt,
        heartbeat: t,
      });
      // cat.json naming nobody alive: write down who has the cat now
      if (woke || holding(readJson(catFile), sessions(t), t)) return;
      withLock(() => {
        const live = sessions(t, { clear: true });
        if (!holding(readJson(catFile), live, t)) writeHolder(electee(live), t);
      });
    },
    holder,
    holds(t) {
      return holder(t) === id;
    },
    sessions,
    // Takes the cat when nobody alive holds it, or from the holder with { force: true } (/cat come).
    // True when this session holds it afterwards.
    claim(t, { force = false } = {}) {
      withLock(() => {
        const cat = readJson(catFile);
        if (!force && cat?.holder !== id && holding(cat, sessions(t), t)) return false;
        writeHolder(id, t);
        return true;
      });
      return readJson(catFile)?.holder === id;
    },
    // Walks the cat over to session `to` through its `side` edge ("left" | "right", or null for
    // through the door): cat.json names `to` and keeps what it needs to enter (height on screen in
    // pixels, speed, behavior) until it takes it.
    handoff(t, { to, side = null, y_px = null, vx = 0, behavior = null }) {
      return Boolean(withLock(() => {
        writeJson(catFile, { holder: to, since: t, handoff: { from: id, side, y_px, vx, behavior, at: t } });
        return true;
      }));
    },
    // Asks the holder for the cat (the window you look at): it saves and hands it over through the
    // door at its next beat. cat.json keeps the request until a handoff replaces it.
    want(t) {
      return Boolean(withLock(() => {
        const cat = readJson(catFile);
        if (!cat?.holder || cat.holder === id) return false;
        writeJson(catFile, { ...cat, wanted: { id, at: t } });
        return true;
      }));
    },
    // A request for the cat from another live session, or null.
    wanted(t) {
      const w = readJson(catFile)?.wanted;
      if (!w || w.id === id || !sessions(t).some((s) => s.id === w.id)) return null;
      return w;
    },
    // The handoff waiting for this session, once: its `side` is the edge the cat comes in by.
    takeHandoff(t) {
      const cat = readJson(catFile);
      const h = cat?.handoff;
      if (cat?.holder !== id || !h || h.from === id) return null;
      withLock(() => {
        const now = readJson(catFile);
        if (now?.holder === id && now.handoff?.at === h.at) writeJson(catFile, { ...now, handoff: null });
      });
      const enter = h.side === "right" ? "left" : h.side === "left" ? "right" : null;
      return { ...h, side: enter };
    },
    // Passes the cat to the most recently focused other session (or nobody).
    release(t = lastBeat) {
      withLock(() => {
        if (readJson(catFile)?.holder !== id) return;
        writeHolder(electee(sessions(t).filter((s) => s.id !== id)), t);
      });
    },
    leave(t = lastBeat) {
      fs.rmSync(mine, { force: true });
      this.release(t);
    },
  };
}
