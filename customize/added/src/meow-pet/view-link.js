// A session's link to the one cat. It tries to bind the socket first: binding is the election
// (wire.js), so on success this session starts the keeper in-process (keeper.js) and then joins it
// like every other view; when the name is taken it joins the keeper already there.
//
// What the view says comes in two kinds. State (hello, window, ledges, focus, waiting, senses) is
// sent only when it changes, and all of it again after every reconnect, so a new keeper learns
// every window at once. Events (moment, pointer, command) go out as they come and are never
// repeated.
//
// The keeper going away closes the socket: the link waits a random 0-50 ms, so the views don't
// all try at once, and tries again, binding or joining; the one that binds starts its keeper from
// the last cat message it got. While it can neither bind nor join it tries every 2 s.
//
// A file socket (no abstract names) left behind by a crash refuses connections: it is removed and
// the next try binds it.

import fs from "node:fs";
import nodeNet from "node:net";
import path from "node:path";
import { encode, lines } from "./wire.js";

const SPREAD_MS = 50;
const RETRY_MS = 2000;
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
    s.unref?.();
    s.on("data", lines(dispatch));
    s.on("error", (e) => {
      if (connected || stopped) return;
      // refused: nobody listens, maybe a file left by a crash
      if (e?.code === "ECONNREFUSED" && !abstract)
        try {
          fs.unlinkSync(where);
        } catch {}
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
      dropDeadKeeper();
      later(was ? random() * SPREAD_MS : RETRY_MS);
    });
  }

  function attempt() {
    if (stopped) return;
    dropDeadKeeper();
    if (keeper) return join(); // ours still runs: we only lost our own connection to it
    let srv;
    try {
      if (!abstract) fs.mkdirSync(path.dirname(where), { recursive: true, mode: 0o700 });
      srv = net.createServer();
    } catch {
      return later(RETRY_MS);
    }
    let bound = false;
    srv.on("error", (e) => {
      if (bound || stopped) return;
      if (e?.code === "EADDRINUSE") join();
      else later(RETRY_MS);
    });
    const listening = () => {
      bound = true;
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
