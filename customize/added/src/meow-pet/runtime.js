// The session's side of the cat: a view of the one cat every Meowcode window shares. It links to
// the keeper over the socket (view-link.js; the first session to bind runs the keeper in-process),
// tells it about this window and what the session senses, and keeps what the keeper sends that
// concerns this window, for the views to draw: the cat whenever its box is over this window's grid
// (while it crosses into a neighbour, each window draws its own part), but the pointer and /cat's
// pet, play, treat, nap and wake only where it is. Created lazily by the first view that mounts (never
// at import), only in interactive sessions with the cat on.
//
// What it tells the keeper: who it is (hello), where its window is on the desktop (window: from
// Hyprland when there is one, and no window until Hyprland has found it; else, or when Hyprland
// can't find it, a place far from every other window, so the cat comes and goes only through the
// door), the window's ledges, focus, whether the session waits for you, the sense
// hub's snapshot and each moment it drained, the pointer in desktop pixels, and /cat's commands.
//
// Only a session that can draw the cat is a view: one whose screen went away (its view unmounted
// and no frame comes when asked for a second: the screen was handed to another session; the
// transcript view unmounts it too, but its frames go on), one stopped with ctrl+z (until it
// continues) and a background session nobody is attached to (attach.js) close their link, so the
// keeper never puts the cat where nobody sees it, and a keeper running there hands it over.
//
// The setting is read every two seconds: off in /config closes the link, on opens it again. A
// session with nowhere to meet the others (no $XDG_RUNTIME_DIR, no socket) keeps a cat of its own
// on a private socket. Three keeper failures in a minute stop the cat for the login (keeper.js):
// every session's link closes at its next beat and none opens one, private or shared, until the cat
// is turned off and on in /config, which lifts the stop. Anything that throws hides the cat for
// the rest of the session, writes one line to meowcode/cat.log and never reaches the caller; its
// link closes, so another session takes over the keeper if it ran here.
//
// MEOWCODE_CAT_SCRIPT=<file> (screen captures): JSON lines { at: ms, event } replace the live
// senses; the cat runs on a private keeper, starts new (seed 1) and saves nothing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { useEffect, useState, useSyncExternalStore } from "../vendor/react/react.js";
import { defaultHub } from "./senses.js";
import { newInner, petPath, sanitizeName, sanitizeText } from "./mood.js";
import { connectCat } from "./view-link.js";
import { startKeeper as realStartKeeper, keeperAllowed, catStopped, clearCatStop } from "./keeper.js";
import { socketPath } from "./wire.js";
import { gridOf } from "./world.js";
import { CAT_W, CAT_H } from "./body.js";
import { hyprAvailable, liveHypr, cellSize } from "./hypr.js";
import { catMode, readCatMode } from "./settings.js";
import { attachState } from "./attach.js";

const BEAT_MS = 2000; // how often the setting is read again
const UNMOUNTED_MS = 1000; // how long the views may be gone, no frame drawn, before the window is no room (a remount is quicker)
const AWAY_MS = 10 * 60 * 1000;
const TRACE_MS = 60_000; // paw prints in the window it left
const PRINTS = 6; // they fade one at a time (screen-view.js), a redraw for each
const DEFAULT_CELL = { w: 10, h: 20 }; // when the terminal never tells its cell
// How long a window waits for the terminal's cell, each time its link opens, before it guesses one
// (the window over its columns and rows with Hyprland, which counts the terminal's margins in):
// the cat is placed in the window as soon as it is sent, and a guess that turns out wrong moves
// every surface under it. A background session's terminal answers only once it is attached.
const CELL_WAIT_MS = 1500;
const FAR = 100_000; // px between windows placed without Hyprland
const NO_WINDOW = { grid: null, address: null, workspace: null, shown: false };
const POINTER = new Set(["pet", "hold", "drop", "bat", "spot"]);
const COMMANDS = new Set(["play", "treat", "nap", "wake"]);

const num = (v) => typeof v === "number" && Number.isFinite(v);

function realSchedule(fn, ms) {
  const h = setTimeout(fn, ms);
  h.unref?.();
  return () => clearTimeout(h);
}

function readScript(file) {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .filter((l) => Number.isFinite(l?.at) && l.event && typeof l.event === "object")
    .sort((a, b) => a.at - b.at);
}

// pet.json for /cat before the keeper's status arrives: never moves a broken file.
function peekPet(file, now) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...newInner(now), ...raw, name: sanitizeName(raw?.name) };
  } catch {
    return newInner(now);
  }
}

// Where a window without Hyprland sits: x a large multiple of a hash of its id, so no two such
// windows are ever neighbours.
function farX(id) {
  let h = 0;
  for (const ch of id) h = (Math.imul(h, 31) + ch.charCodeAt(0)) >>> 0;
  return (1 + (h % 1_000_000)) * FAR;
}

// -> runtime, or null when the cat is off or the session isn't interactive. `config` is the
// global config, or a function returning it (read from upstream when left out). `hub` is the
// sense hub (tests give each session its own); `hypr` the window geometry ({ window(), monitors() },
// null for none; Hyprland's when left out); `socket` the shared socket's name (wire.js's by
// default). `step` replaces the brain and `seed` its randomness in a keeper this session runs.
// `signals` says when a stopped session continues (SIGCONT; the process by default); `attach`
// whether a terminal is attached ({ attached(), subscribe(fn) }, attach.js's by default: null, always,
// for a session in its own terminal).
export function startCat({ env = process.env, now = Date.now, schedule = realSchedule, interactive = false, config, step, seed, hub = defaultHub, hypr, socket, signals = process, attach } = {}) {
  const { subscribe: listen, snapshot, drain, feed, setScripted, setNameForSenses } = hub;
  const readMode = () => (config === undefined ? readCatMode(env) : catMode(env, typeof config === "function" ? config() : config));
  let mode = readMode();
  if (mode === "off" || !interactive) return null;

  const script = env.MEOWCODE_CAT_SCRIPT ? readScript(env.MEOWCODE_CAT_SCRIPT) : null;
  const shared = socket ?? socketPath(env);
  const id = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const title = path.basename(process.cwd());
  let link = null;
  let ownDir = null; // a private keeper's runtime dir (and config dir in script mode)
  let screen = { columns: null, rows: null, renderer: null, reducedMotion: false, cell: null };
  let win = null; // the window message last sent
  let ledges = null; // { ledges, keepOut, prompt? } from the view
  let cat = null; // the last cat message
  let trace = null; // the last trace for this window
  let lastStatus = null;
  let focused = true;
  let away = false;
  let lastActive = now();
  let hidden = false;
  let dead = false;
  let stopped = false;
  let wasOff = false; // the setting was off at a beat: on again lifts a stop
  let beatCancel = null;
  let mounts = 0; // the views mounted now (the first one started this runtime before it counted)
  let unmounted = false; // no view, and no frame drawn when asked, for UNMOUNTED_MS
  let framedAt = -Infinity; // when the renderer last drew a frame
  let askFrame = null; // asks the renderer for one
  let unmountCancel = null;
  let suspended = false; // stopped with ctrl+z, until SIGCONT
  if (attach === undefined) attach = attachState(env);
  let joinedAt = now(); // when the link last opened: the wait for the cell counts from it
  let cellWaitCancel = null;
  const timers = new Set(); // the script's lines
  const fades = new Set(); // the paw prints' redraws
  const subs = new Set();
  if (hypr === undefined)
    hypr = !script && hyprAvailable(env) && process.stdout.isTTY ? liveHypr({ env, write: (s) => process.stdout.write(s), onChange: () => guardedWindow() }) : null;

  const notify = () => {
    for (const fn of subs)
      try {
        fn();
      } catch {}
  };

  function teardown() {
    beatCancel?.();
    unmountCancel?.();
    cellWaitCancel?.();
    for (const c of [...timers, ...fades]) c();
    timers.clear();
    fades.clear();
    for (const quiet of [() => unlisten(), () => unattach?.(), () => signals.removeListener?.("SIGCONT", continued), () => closeLink(), () => hypr?.stop?.(), () => script && setScripted(false)])
      try {
        quiet();
      } catch {}
    if (ownDir)
      try {
        fs.rmSync(ownDir, { recursive: true, force: true });
      } catch {}
    ownDir = null;
  }

  function fail(error) {
    if (dead) return;
    dead = true;
    try {
      const log = path.join(path.dirname(petPath(env)), "cat.log");
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${new Date().toISOString()} the cat stopped: ${String(error?.stack ?? error).split("\n").slice(0, 4).join(" | ")}\n`);
    } catch {}
    teardown();
    notify();
  }
  // fn, returning `otherwise` once the cat is gone or when fn throws
  const guard =
    (fn, otherwise) =>
    (...args) => {
      if (dead || stopped) return otherwise;
      try {
        return fn(...args);
      } catch (e) {
        fail(e);
        return otherwise;
      }
    };

  const here = () => (cat?.room ?? lastStatus?.room?.id) === id;
  // the cat's box (x the left, y the foot line) over this window's grid, in desktop px
  const over = (c, g) => Boolean(g) && c.x < g.x + g.cols * g.cell.w && c.x + CAT_W > g.x && c.y - CAT_H < g.y + g.rows * g.cell.h && c.y > g.y;
  // another window's cat: only while it is over this one and that window is shown (not `away`)
  const mine = () => (dead || hidden || stopped || !cat || (cat.room !== id && (cat.away || !over(cat, win?.grid))) ? null : cat);

  // ---------------------------------------------------------------- what the keeper hears

  const me = () => {
    try {
      return hypr?.window() ?? null;
    } catch {
      return null;
    }
  };
  const monitors = () => {
    try {
      return hypr?.monitors?.() ?? [];
    } catch {
      return [];
    }
  };

  // The window message: the client's rectangle on the desktop, its grid in desktop px, and
  // whether its workspace is shown on a monitor. Null until the view says the terminal's size and
  // its cell (or CELL_WAIT_MS has passed since the link opened); with Hyprland, until the window is
  // found, or lost (Hyprland can't find it: then a place far from the others, shown only while the
  // session has focus, since its workspace is unknown).
  function windowNow() {
    const { columns, rows } = screen;
    if (!(columns > 0 && rows > 0)) return null;
    if (!screen.cell && now() - joinedAt < CELL_WAIT_MS) return null;
    const client = me();
    // Hyprland can't find it (the terminal ignores the title): placed as without Hyprland
    const lost = Boolean(hypr && !client && hypr.lost?.());
    if (hypr && !client && !lost) return null;
    if (client?.at && client?.size) {
      const all = monitors();
      const scale = all.find((m) => m.id === client.monitor)?.scale;
      const s = num(scale) && scale > 0 ? scale : 1;
      const c = cellSize(client, { columns, rows });
      const cell = screen.cell ?? (c && { w: c.w * s, h: c.h * s });
      const shown = client.mapped !== false && !client.hidden && (!all.length || all.some((m) => m.activeWorkspace?.id === client.workspace?.id));
      const rect = { at: client.at, size: client.size };
      // the window's own sides, around the text: where it meets its neighbours
      const frame = { x0: rect.at[0] * s, x1: (rect.at[0] + rect.size[0]) * s - 1, y0: rect.at[1] * s, y1: (rect.at[1] + rect.size[1]) * s - 1 };
      return { rect, frame, grid: gridOf(rect, s, { columns, rows, cell }), address: client.address, workspace: client.workspace?.id ?? null, shown };
    }
    const cell = screen.cell ?? DEFAULT_CELL;
    const rect = { at: [farX(id), 0], size: [columns * cell.w, rows * cell.h] };
    // with Hyprland its workspace is unknown: shown while it has focus, so the cat never waits in it unseen
    return { rect, grid: gridOf(rect, 1, { columns, rows, cell }), address: id, workspace: null, shown: !lost || focused };
  }
  function sendWindow() {
    const was = win;
    win = windowNow();
    if (win) link?.send("window", win);
    else if (was) link?.send("window", NO_WINDOW); // its window is gone: no room until it is found
  }
  const guardedWindow = guard(sendWindow);

  const sendHello = () =>
    link?.send("hello", { id, title, renderer: screen.renderer, cell: screen.cell ?? win?.grid.cell ?? null, reducedMotion: Boolean(screen.reducedMotion) });
  function sendLedges() {
    if (hidden) link?.send("ledges", { ledges: null, keepOut: [] });
    else if (ledges) link?.send("ledges", ledges);
  }

  // what the sense hub knows now, and the moments it gathered since the last time
  function forward() {
    const moments = drain();
    if (!link) return;
    const snap = snapshot();
    link.send("focus", { focused });
    link.send("waiting", { waiting: snap.status === "waiting" });
    link.send("senses", { snapshot: snap });
    for (const moment of moments) link.send("moment", { moment });
  }

  // ---------------------------------------------------------------- the link

  // a cat of its own: nowhere to meet the others, or a script's capture
  const alone = Boolean(script) || !shared || !env.XDG_RUNTIME_DIR;

  function openLink() {
    joinedAt = now();
    cellWaitCancel?.();
    cellWaitCancel = schedule(guardedWindow, CELL_WAIT_MS + 10); // the wait for the cell is over
    let keeperEnv = env;
    let where = shared;
    if (alone) {
      ownDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-cat-"));
      keeperEnv = { ...env, XDG_RUNTIME_DIR: ownDir, ...(script ? { CLAUDE_CONFIG_DIR: ownDir } : {}) };
      where = path.join(ownDir, "cat.sock");
    }
    const startKeeper = (o) =>
      keeperAllowed(o.env, now) ? realStartKeeper({ ...o, mode: readMode, ...(step ? { step } : {}), ...(script ? { seed: 1 } : seed !== undefined ? { seed } : {}) }) : null;
    link = connectCat({ env: keeperEnv, id, path: where, startKeeper, now, schedule });
    link.on(
      "cat",
      guard((m) => {
        const was = mine();
        cat = m;
        if (was || mine()) notify();
      }),
    );
    // the keeper went away: nothing is drawn until a keeper sends the cat again
    link.on(
      "lost",
      guard(() => {
        const was = mine();
        cat = null;
        if (was) notify();
      }),
    );
    link.on("trace", guard((m) => heardTrace({ ...m, title: sanitizeText(m.title, 40), name: sanitizeName(m.name) })));
    link.on(
      "status",
      guard((m) => {
        // what /cat prints comes from another process: never an escape sequence
        const inner = m.inner && typeof m.inner === "object" ? { ...m.inner, name: sanitizeName(m.inner.name) } : null;
        const room = m.room && typeof m.room === "object" ? { id: m.room.id, title: sanitizeText(m.room.title, 40) } : null;
        lastStatus = { ...m, inner, room };
        if (inner && "name" in m.inner) setNameForSenses(inner.name);
      }),
    );
    win = windowNow();
    sendHello();
    if (win) link.send("window", win);
    sendLedges();
    forward();
  }

  function closeLink() {
    if (!link) return;
    link.stop();
    link = null;
    cat = null;
    lastStatus = null;
    trace = null;
    notify();
  }

  function heardTrace(m) {
    if (m.room !== id) return;
    trace = m;
    for (const c of fades) c();
    fades.clear();
    for (let i = 1; i <= PRINTS; i++) {
      const cancel = schedule(
        guard(() => {
          fades.delete(cancel);
          notify();
        }),
        (TRACE_MS / PRINTS) * i + 10,
      );
      fades.add(cancel);
    }
    notify();
  }

  // ---------------------------------------------------------------- the session

  // whether this session can draw the cat now
  const present = () => !unmounted && !suspended && (!attach || attach.attached());

  // the link open while the cat is on, not stopped for the login, and this session can draw it
  function reconcile() {
    if (mode === "off" || (!alone && catStopped(env)) || !present()) closeLink();
    else if (!link) openLink();
  }
  const guardedReconcile = guard(reconcile);
  // attached again (maybe in another window): which window is it in now?
  // A new terminal has its own cell: the last one's is forgotten and the window waits for this one's.
  let wasAttached = attach?.attached() ?? true;
  let lastAttach = attach?.generation?.() ?? 0;
  const unattach = attach?.subscribe(
    guard(() => {
      const on = attach.attached();
      const gen = attach.generation?.() ?? 0;
      if (on && (!wasAttached || gen !== lastAttach)) {
        screen = { ...screen, cell: null };
        joinedAt = now();
        cellWaitCancel?.();
        cellWaitCancel = schedule(guardedWindow, CELL_WAIT_MS + 10);
        hypr?.find?.();
        sendWindow();
      }
      wasAttached = on;
      lastAttach = gen;
      reconcile();
    }),
  );

  function beat() {
    const t = now();
    mode = readMode();
    if (mode === "off") wasOff = true;
    else if (wasOff) {
      wasOff = false;
      if (!alone) clearCatStop(env);
    }
    reconcile();
    if (!away && !focused && t - lastActive >= AWAY_MS) {
      away = true;
      feed({ type: "away", away: true });
    }
    beatCancel = schedule(guardedBeat, BEAT_MS);
  }
  const guardedBeat = guard(beat);

  const unlisten = listen(
    guard((event) => {
      const t = now();
      if (event.type === "typing" || event.type === "submit") lastActive = t;
      if (event.type === "focus") {
        if (focused && !event.focused) lastActive = t;
        focused = Boolean(event.focused);
        if (hypr?.lost?.()) sendWindow();
      }
      if (away && (event.type === "typing" || event.type === "submit" || (event.type === "focus" && event.focused))) {
        away = false;
        feed({ type: "away", away: false });
        feed({ type: "returned" });
      }
      forward();
    }),
  );

  if (script) {
    setScripted(true);
    for (const line of script) {
      const cancel = schedule(
        guard(() => {
          timers.delete(cancel);
          feed(line.event);
        }),
        Math.max(0, line.at),
      );
      timers.add(cancel);
    }
  }

  // a cell { x, y } of the views on the desktop: the cell's middle, the feet on the line under it
  function cellToPx(a) {
    const g = win?.grid;
    if (!g || !num(a?.x) || !num(a?.y)) return {};
    return { x: g.x + (a.x + 0.5) * g.cell.w, y: g.y + (a.y + 1) * g.cell.h };
  }

  // With no view mounted the window is still drawn while frames come when asked for (the transcript
  // view); once none comes for UNMOUNTED_MS it is gone (the screen was handed away).
  function watchFrames() {
    const since = now();
    askFrame?.();
    unmountCancel?.();
    unmountCancel = schedule(
      guard(() => {
        unmountCancel = null;
        if (mounts) return;
        if (framedAt >= since) return watchFrames();
        unmounted = true;
        reconcile();
      }),
      UNMOUNTED_MS,
    );
  }

  // the session continued after ctrl+z
  function continued() {
    if (!suspended) return;
    suspended = false;
    guardedReconcile();
  }

  function setLedges({ ledges: list, keepOut = [], scrolled, prompt, floor }) {
    ledges = { ledges: list, keepOut, ...(prompt ? { prompt } : {}), ...(num(floor) && floor > 0 ? { floor } : {}) };
    // a scroll happens once: the ledges go again without it, so a reconnect doesn't repeat it
    if (!hidden && num(scrolled) && scrolled > 0) link?.send("ledges", { ...ledges, scrolled });
    sendLedges();
  }

  const runtime = {
    // what the view knows about the terminal: { columns, rows, renderer, reducedMotion, cell }
    setScreen: guard((s) => {
      const was = screen;
      screen = { ...screen, ...s };
      // the terminal changed size: so did its window, which Hyprland doesn't say
      if (was.columns !== screen.columns || was.rows !== screen.rows || was.cell?.w !== screen.cell?.w || was.cell?.h !== screen.cell?.h) hypr?.refresh?.();
      sendWindow();
      sendHello();
    }),
    // a view drawing this session's screen mounted: -> its unmount. With none for UNMOUNTED_MS the
    // window is no room, until one mounts again.
    mount: guard(() => {
      mounts++;
      unmountCancel?.();
      unmountCancel = null;
      if (unmounted) {
        unmounted = false;
        reconcile();
      }
      let done = false;
      return guard(() => {
        if (done) return;
        done = true;
        if (--mounts > 0) return;
        watchFrames();
      });
    }, () => {}),
    // the renderer drew a frame: a window that was gone is drawn again
    framed: guard(() => {
      framedAt = now();
      if (unmounted && !mounts) {
        unmounted = false;
        reconcile();
        watchFrames();
      }
    }),
    // how to ask the renderer for a frame (screen-view.js)
    wantFrames: guard((fn) => {
      askFrame = typeof fn === "function" ? fn : null;
    }),
    // the session is about to stop (ctrl+z): out of every room at once, back when it continues
    suspend: guard(() => {
      if (suspended) return;
      suspended = true;
      closeLink();
      signals.once?.("SIGCONT", continued);
    }),
    // the window's ledges [{ c0, c1, row }] and rows kept out; scrolled: rows the frame moved up;
    // prompt: { col } where the prompt's cursor is; floor: the row the cat's floor is on top of: the
    // prompt box's rule, else the first row under the frame in the default renderer
    setLedges: guard(setLedges),
    // the keeper's cat message (desktop px) while its box is over this window, else null
    render: () => mine(),
    // whether the cat is in this window's room: what the pointer may touch
    holding: () => Boolean(mine()) && cat.room === id,
    // paw prints in the window the cat left: { room, side, at, title, name } for a minute, else null
    traces: () => {
      if (trace && (now() - trace.at >= TRACE_MS || here())) trace = null;
      return dead || hidden || stopped ? null : trace;
    },
    // this window's text grid on the desktop, or null
    grid: () => win?.grid ?? null,
    // a background session's attached terminal: { on: whether one is attached, kitty: whether it
    // shows kitty graphics, generation: which attach }; null for a session in its own terminal
    attached: () => {
      if (!attach) return null;
      const on = attach.attached();
      return { on, kitty: on && Boolean(attach.kitty?.()), generation: attach.generation?.() ?? 0 };
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    // /cat and the pointer. True when it was passed on; false when the cat is elsewhere (pet, play,
    // treat, nap, wake and the pointer act only where it is) or the input was refused.
    interact: guard((action, args = {}) => {
      switch (action) {
        case "off":
          hidden = true;
          sendLedges();
          notify();
          return true;
        case "on":
          hidden = false;
          // a view that never sent ledges has none to give back: an empty list would make it a room
          if (ledges) link?.send("ledges", ledges);
          notify();
          return true;
        case "come":
          link?.send("command", { name: "come" });
          return Boolean(link);
        case "name": {
          const name = sanitizeName(args.name);
          if (!name || !link) return false;
          link.send("command", { name: "name", arg: name });
          setNameForSenses(name);
          return true;
        }
        default:
          if (!link || !here()) return false;
          if (POINTER.has(action)) link.send("pointer", { action, ...cellToPx(args) });
          else if (COMMANDS.has(action)) link.send("command", { name: action });
          else return false;
          return true;
      }
    }, false),
    // the keeper's last status, holding meaning the cat is in this window:
    // { holding, behavior, inner, mode, room: { id, title } | null, hidden, dead }
    status() {
      const s = lastStatus ?? {};
      return { holding: here(), behavior: s.behavior ?? null, inner: s.inner ?? peekPet(petPath(env), now()), mode, room: s.room ?? null, hidden, dead };
    },
    stop() {
      if (stopped) return;
      stopped = true;
      teardown();
      notify();
    },
  };

  guardedBeat();
  return runtime;
}

// ---------------------------------------------------------------- the views' side

const RETRY_MS = 2000;

// Holds the session's runtime: started on first use; while the cat is off in /config, asked again
// at most every two seconds, so turning it on takes effect without a restart. `never`: off for
// the whole run (MEOWCODE_CAT=off, not a terminal), never asked again.
export function runtimeSlot(start, now = Date.now, { never = false } = {}) {
  let rt = null;
  let askedAt = -Infinity;
  return {
    get() {
      if (rt) return rt;
      if (never && askedAt > -Infinity) return null;
      if (now() - askedAt < RETRY_MS) return null;
      askedAt = now();
      try {
        rt = start() ?? null;
      } catch {
        rt = null;
      }
      return rt;
    },
  };
}

const slot = runtimeSlot(
  () => {
    const rt = startCat({ interactive: Boolean(process.stdout.isTTY) });
    if (rt) process.once("exit", () => rt.stop());
    return rt;
  },
  Date.now,
  { never: process.env.MEOWCODE_CAT === "off" || !process.stdout.isTTY },
);

// The session's runtime, or null while the cat is off.
export function getCatRuntime() {
  return slot.get();
}

// The runtime once the view has drawn its first frame (the cat never delays startup).
// enabled: false (a screen reader) never starts it. While it is off in /config, the view asks again
// every few seconds, so the /config row takes effect without a restart.
export function useCatRuntime(enabled = true) {
  const [rt, setRt] = useState(null);
  useEffect(() => {
    if (!enabled || rt) return undefined;
    const ask = () => {
      const got = getCatRuntime();
      if (got) setRt(got);
      return got;
    };
    if (ask()) return undefined;
    const h = setInterval(() => {
      if (ask()) clearInterval(h);
    }, 5000);
    h.unref?.();
    return () => clearInterval(h);
  }, [enabled, rt]);
  return enabled ? rt : null;
}

const noSubscribe = () => () => {};
const nothing = () => null;

// What the cat looks like now, or null when this window doesn't show it.
export function useCatRender(rt) {
  return useSyncExternalStore(rt ? rt.subscribe : noSubscribe, rt ? rt.render : nothing);
}
