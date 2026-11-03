// Window geometry from Hyprland, for the cat to walk between windows. A session finds its own
// window with a title handshake (several kitty windows share one process, so the pid can't tell
// them apart): it sets its terminal title to a token for a moment, finds that title in
// `hyprctl -j clients`, and restores the title. From then on Hyprland's event socket says when
// windows move, open, close, change title or focus, or the workspace changes.
//
// Without HYPRLAND_INSTANCE_SIGNATURE nothing here connects or runs; every other window is then
// only reachable through the door.
//
// A client is hyprctl's: { address, at: [x, y], size: [w, h], workspace: { id }, hidden, mapped,
// title, ... }, in pixels on the global layout.

import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";

const POLLS = 5;
const POLL_MS = 100;
const RETRY_MS = [2000, 5000, 15000, 30000]; // a handshake that found nothing is tried again after these, then no more
const LOST_AFTER = 2; // failed handshakes after which the window counts as lost (the terminal ignores the title)
const NEAR_CELLS = 2; // edges this close (in cells) touch
// what changes where windows are (focus and title changes, many a second on a busy desktop, don't).
// A window resized in place says nothing: the session's terminal changing size does (refresh()).
const EVENTS = new Set([
  "movewindow",
  "openwindow",
  "closewindow",
  "workspace",
  "moveworkspace",
  "focusedmon",
  "monitoradded",
  "monitorremoved",
  "activespecial",
  "fullscreen",
  "changefloatingmode",
  "togglegroup",
  "moveintogroup",
  "moveoutofgroup",
]);

export const hyprAvailable = (env = process.env) => Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);

function realSchedule(fn, ms) {
  const h = setTimeout(fn, ms);
  h.unref?.();
  return () => clearTimeout(h);
}

// what `hyprctl -j <what>` prints as a list, or null
function readList(what, env) {
  if (!hyprAvailable(env)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile("hyprctl", ["-j", what], { timeout: 2000, env }, (err, out) => {
      if (err) return resolve(null);
      try {
        const v = JSON.parse(out);
        resolve(Array.isArray(v) ? v : null);
      } catch {
        resolve(null);
      }
    });
  });
}

// hyprctl's clients, or null
export const readClients = (env = process.env) => readList("clients", env);

// hyprctl's monitors ({ id, scale, activeWorkspace: { id }, ... }), or null
export const readMonitors = (env = process.env) => readList("monitors", env);

export function findWindow({ clients, token }) {
  return (clients ?? []).find((c) => typeof c?.title === "string" && c.title.includes(token)) ?? null;
}

// setTitle(token) then setTitle(null) to restore; readClients() -> clients; -> the client or null.
export async function handshake({ setTitle, readClients: read = () => readClients(), token, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  try {
    setTitle(token);
    for (let i = 0; i < POLLS; i++) {
      if (i) await sleep(POLL_MS);
      let clients = null;
      try {
        clients = await read();
      } catch {
        return null;
      }
      const found = findWindow({ clients, token });
      if (found) return found;
    }
    return null;
  } catch {
    return null;
  } finally {
    try {
      setTitle(null);
    } catch {}
  }
}

// The size of one cell in pixels: the window's size over the session's columns and rows.
export function cellSize(client, { columns, rows }) {
  if (!client?.size || !(columns > 0) || !(rows > 0)) return null;
  return { w: client.size[0] / columns, h: client.size[1] / rows };
}

// A height in pixels as a row of `client` with cells of `cellPx`.
export function toRow(px, client, cellPx) {
  return Math.floor((px - client.at[1]) / cellPx.h);
}

const visible = (c) => c && c.mapped !== false && !c.hidden;
const sameSpace = (a, b) => a.workspace?.id !== undefined && a.workspace.id === b.workspace?.id;

// The windows touching `me` on the left and on the right, on the same workspace and overlapping
// the cat's height (at.y_px, in pixels), their edges within two cells.
export function neighbors(clients, me, { cellPx, at }) {
  const near = NEAR_CELLS * (cellPx?.w ?? 10);
  const y = at.y_px;
  const out = { left: null, right: null };
  if (!me) return out;
  const left = me.at[0];
  const right = me.at[0] + me.size[0];
  for (const c of clients ?? []) {
    if (c === me || (c.address && c.address === me.address) || !visible(c) || !sameSpace(c, me)) continue;
    if (!(y >= c.at[1] && y < c.at[1] + c.size[1])) continue;
    const cl = c.at[0], cr = c.at[0] + c.size[0];
    if (Math.abs(cl - right) <= near && (!out.right || Math.abs(cl - right) < Math.abs(out.right.at[0] - right))) out.right = c;
    if (Math.abs(left - cr) <= near && (!out.left || Math.abs(left - cr) < Math.abs(left - (out.left.at[0] + out.left.size[0])))) out.left = c;
  }
  return out;
}

// Follows Hyprland's event socket; onEvent({ type, data }) for window and workspace events
// ("movewindowv2" arrives as "movewindow"). Never reconnects. -> stop()
export function watchHypr(onEvent, { env = process.env } = {}) {
  if (!hyprAvailable(env) || !env.XDG_RUNTIME_DIR) return () => {};
  const sock = path.join(env.XDG_RUNTIME_DIR, "hypr", env.HYPRLAND_INSTANCE_SIGNATURE, ".socket2.sock");
  let buf = "";
  let conn = null;
  try {
    conn = net.createConnection(sock);
    conn.unref?.();
    conn.setEncoding("utf8");
    conn.on("error", () => {});
    conn.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const sep = line.indexOf(">>");
        if (sep < 0) continue;
        const type = line.slice(0, sep).replace(/v2$/, "");
        if (!EVENTS.has(type)) continue;
        try {
          onEvent({ type, data: line.slice(sep + 2) });
        } catch {}
      }
    });
  } catch {
    return () => {};
  }
  return () => {
    try {
      conn?.destroy();
    } catch {}
  };
}

// This session's window, every client and the monitors, kept current: the handshake at start (the
// title is pushed on the terminal's title stack, set to a token and popped back), then a fresh
// `hyprctl -j clients` and `monitors` whenever the event socket says something moved, after which
// onChange() is called. A handshake that finds nothing is tried again after RETRY_MS, and so is
// one whose window has closed: a background session is attached to one window after another.
// After LOST_AFTER failures lost() says so (a terminal that ignores the title, tmux without
// set-titles), and after the last retry it stops flashing the title. find() forgets the window
// and starts looking again (the session was attached);
// refresh() reads the geometry again soon (the terminal changed size, which Hyprland doesn't say).
// write(s) writes to the terminal; read, watch, schedule and sleep are for tests.
// -> { window() -> client | null, clients() -> clients, monitors() -> monitors, lost(), find(), refresh(), stop() }
export function liveHypr({
  env = process.env,
  write,
  onChange = () => {},
  read = { clients: () => readClients(env), monitors: () => readMonitors(env) },
  watch = watchHypr,
  schedule = realSchedule,
  sleep,
}) {
  let mine = null;
  let list = [];
  let screens = [];
  let stopped = false;
  let pending = null;
  let finding = false;
  let again = false;
  let tries = 0;
  let retryCancel = null;
  const token = `meowcat-${Math.random().toString(36).slice(2, 8)}`;
  const changed = () => {
    try {
      onChange();
    } catch {}
  };
  const refresh = async () => {
    const [c, m] = await Promise.all([read.clients(), read.monitors()]);
    if (stopped) return;
    if (m) screens = m;
    if (c) {
      list = c;
      if (mine) {
        mine = c.find((x) => x.address === mine.address) ?? null;
        if (!mine) find(); // its window closed: which one is it in now?
      }
    }
    changed();
  };
  const setTitle = (t) => write(t === null ? "\x1b[23;2t" : `\x1b[22;2t\x1b]2;${t}\x07`);
  function find() {
    if (stopped) return;
    retryCancel?.();
    retryCancel = null;
    if (finding) {
      again = true;
      return;
    }
    finding = true;
    if (mine) {
      mine = null;
      changed();
    }
    handshake({ setTitle, readClients: read.clients, token, ...(sleep ? { sleep } : {}) })
      .then((c) => {
        finding = false;
        if (stopped) return;
        if (again) {
          again = false;
          return find();
        }
        if (c) {
          tries = 0;
          mine = c;
          return refresh();
        }
        if (++tries === LOST_AFTER) changed();
        if (tries <= RETRY_MS.length) retryCancel = schedule(find, RETRY_MS[tries - 1]);
      })
      .catch(() => {
        finding = false;
      });
  }
  // one read for whatever moved in the next 100 ms
  const soon = () => {
    if (pending || stopped) return;
    pending = schedule(() => {
      pending = null;
      refresh().catch(() => {});
    }, 100);
  };
  find();
  const stopWatch = watch(soon, { env });
  return {
    window: () => mine,
    clients: () => list,
    monitors: () => screens,
    lost: () => !mine && tries >= LOST_AFTER,
    find() {
      tries = 0;
      find();
    },
    refresh: soon,
    stop() {
      stopped = true;
      stopWatch();
      pending?.();
      retryCancel?.();
    },
  };
}
