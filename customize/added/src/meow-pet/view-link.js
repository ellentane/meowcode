// A session's link to the one cat. It tries to bind the socket first: binding is the election
// (wire.js), so on success this session starts the keeper in-process (keeper.js) and then joins it
// like every other view; when the name is taken it joins the keeper already there.
//
// What the view says comes in two kinds. State (hello, window, ledges, focus, waiting, senses) is
// sent only when it changes, and all of it again after every reconnect, so a new keeper learns
// every window at once. Events (moment, pointer, command) go out as they come and are never
// repeated.
//
// The keeper going away closes the socket: the link tells its handlers (a `lost` message, so the
// view stops drawing a cat nobody moves), waits a random 0-50 ms, so the views don't all try at
// once, and tries again, binding or joining; the one that binds starts its keeper from the last cat
// message it got. While it can neither bind nor join it tries every 2 s.
//
// A socket file left behind by a crash refuses connections. Taking it over is done under an
// exclusive lock file next to it (created O_EXCL; one older than STALE_LOCK_MS was left by a crash):
// the holder checks again that nobody answers, removes the file and binds, so two sessions finding
// it stale at once never both unlink and bind (which would make two keepers). A session that finds
// the lock taken tries again a moment later, and then finds the new keeper. (An abstract name,
// which tests use, is never stale.)

import fs from "node:fs";
import nodeNet from "node:net";
import path from "node:path";
import { encode, lines, privateDir } from "./wire.js";

const SPREAD_MS = 50;
const RETRY_MS = 2000;
const STALE_LOCK_MS = 2000;
const noop = () => {};

// Takes the lock file: -> its release, or null when another session holds it.
function takeLock(file) {
  const token = `${process.pid}.${Math.random().toString(36).slice(2)}`;
  for (let tries = 0; tries < 2; tries++) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        fs.writeSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (fs.readFileSync(file, "utf8") === token) fs.rmSync(file, { force: true });
        } catch {}
      };
    } catch (e) {
      if (e?.code !== "EEXIST") return null;
      try {
        if (Date.now() - fs.statSync(file).mtimeMs <= STALE_LOCK_MS) return null;
        fs.rmSync(file, { force: true });
      } catch {}
    }
  }
  return null;
}
const STATE = new Set(["hello", "window", "ledges", "focus", "waiting", "senses"]);

function realSchedule(fn, ms) {
  const h = setTimeout(fn, ms);
  h.unref?.();
  return () => clearTimeout(h);
}

// startKeeper({ server, env, now, schedule, from }) -> keeper (with stop()) or null when this
// session may not keep the cat now; the link then only joins.
export function connectCat({ env = process.env, id, path: where, net = nodeNet, startKeeper, now = Date.now, schedule = realSchedule, random = Math.random }) {
  const handlers = new Map();
  const state = new Map(); // type -> the last payload sent, as JSON
  let sock = null;
  let connected = false;
  let server = null;
  let keeper = null;
  let lastCat = null;
  let retryCancel = null;
  let stopped = false;
  const abstract = where.startsWith("\0");
  const lockFile = `${where}.lock`;

  const write = (type, payload) => {
    try {
      sock.write(encode({ ...payload, type }));
    } catch {}
  };

  function dispatch(msg) {
    if (msg.type === "cat") lastCat = msg;
    for (const fn of handlers.get(msg.type) ?? [])
      try {
        fn(msg);
      } catch {}
  }

  function later(ms) {
    if (stopped) return;
    retryCancel?.();
    retryCancel = schedule(() => {
      retryCancel = null;
      attempt();
    }, ms);
  }

  // our keeper is gone once its server stops listening (it failed, or was stopped)
  function dropDeadKeeper() {
    if (keeper && !server?.listening) {
      try {
        keeper.stop();
      } catch {}
      keeper = null;
      server = null;
    }
  }

  function join() {
    let s;
    try {
      s = net.createConnection(where);
    } catch {
      return later(RETRY_MS);
    }
    sock = s;
    let refused = false;
    s.unref?.();
    s.on("data", lines(dispatch));
    s.on("error", (e) => {
      if (connected || stopped) return;
      // refused: nobody listens, maybe a file left by a crash
      if (e?.code === "ECONNREFUSED" && !abstract) refused = true;
    });
    s.once("connect", () => {
      if (stopped) return s.destroy();
      connected = true;
      // the hello first: the keeper knows a view by its id
      const order = [...state.keys()].sort((a, b) => (b === "hello") - (a === "hello"));
      for (const type of order) write(type, JSON.parse(state.get(type)));
    });
    s.once("close", () => {
      const was = connected;
      connected = false;
      if (sock === s) sock = null;
      if (stopped) return;
      if (was) dispatch({ type: "lost" });
      dropDeadKeeper();
      if (refused) return reclaim();
      later(was ? random() * SPREAD_MS : RETRY_MS);
    });
  }

  // whether anybody answers on the socket: "alive", "dead" (refused), "gone" or "unknown"
  function probe(done) {
    let s;
    try {
      s = net.createConnection(where);
    } catch {
      return done("unknown");
    }
    let over = false;
    const end = (state) => {
      if (over) return;
      over = true;
      try {
        s.destroy();
      } catch {}
      done(state);
    };
    s.once("connect", () => end("alive"));
    s.once("error", (e) => end(e?.code === "ECONNREFUSED" ? "dead" : e?.code === "ENOENT" ? "gone" : "unknown"));
  }

  // The socket file refused us: under the lock, a file still dead is removed and bound again.
  function reclaim() {
    if (stopped) return;
    let release = null;
    try {
      release = takeLock(lockFile);
    } catch {}
    if (!release) return later(SPREAD_MS + random() * SPREAD_MS); // another session is at it
    probe((state) => {
      if (stopped) return release();
      if (state === "dead")
        try {
          fs.unlinkSync(where);
        } catch {}
      attempt(release);
    });
  }

  // settled: called once the bind is over either way (reclaim's lock goes then)
  function attempt(settled = noop) {
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      try {
        settled();
      } catch {}
    };
    if (stopped) return settle();
    dropDeadKeeper();
    if (keeper) {
      settle();
      return join(); // ours still runs: we only lost our own connection to it
    }
    let srv;
    try {
      if (!abstract) privateDir(path.dirname(where));
      srv = net.createServer();
    } catch {
      settle();
      return later(RETRY_MS);
    }
    let bound = false;
    srv.on("error", (e) => {
      if (bound || stopped) return settle();
      settle();
      if (e?.code === "EADDRINUSE") join();
      else later(RETRY_MS);
    });
    const listening = () => {
      bound = true;
      settle();
      if (stopped) return srv.close();
      srv.unref?.();
      let k = null;
      try {
        k = startKeeper({ server: srv, env, now, schedule, from: lastCat });
      } catch {}
      if (!k) {
        srv.close();
        return later(RETRY_MS);
      }
      server = srv;
      keeper = k;
      join();
    };
    try {
      srv.listen(where, listening);
    } catch {
      settle();
      later(RETRY_MS);
    }
  }

  attempt();

  return {
    id,
    send(type, payload = {}) {
      if (stopped) return;
      if (STATE.has(type)) {
        const json = JSON.stringify(payload);
        if (state.get(type) === json) return;
        state.set(type, json);
      }
      if (connected) write(type, payload);
    },
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => handlers.get(type).delete(fn);
    },
    lastCat: () => lastCat,
    stop() {
      if (stopped) return;
      stopped = true;
      retryCancel?.();
      try {
        sock?.destroy();
      } catch {}
      try {
        keeper?.stop();
      } catch {}
      keeper = null;
      server = null;
    },
  };
}
