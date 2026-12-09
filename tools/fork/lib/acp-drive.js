// Drives `agy acp` through the smoke relay (spec section 16): agy runs its own turn against the
// relay's endpoint, so the usage it reports can be compared with Meowcode's (the cache parity check,
// parityVerdict below). Modelled on the live test's acp-drive.js.
//
// The driver speaks ACP over agy's stdio: initialize, session/new, session/set_model and one
// session/prompt, allows every permission request (agy runs with --dangerously-skip-permissions,
// so there should be none) and kills agy at the end, whatever happened. It prints nothing and
// keeps nothing of agy's output.
import { spawn } from "node:child_process";

const KILL_GRACE_MS = 2000;

// driveAgy({ endpoint, cwd, model, prompt, timeoutMs }): resolves once the prompt's turn ended,
// rejects with a short message when agy would not start, ended early, answered a call with an
// error or ran out of time. `command` and `env` are for tests (a stand-in for agy).
//
// agy runs detached, in a process group of its own, so that the end can kill what it started too;
// that also means a Ctrl-C at the terminal does not reach it. Until agy has closed, an exit hook
// and SIGINT and SIGTERM handlers kill its group, and the signal then takes its default course.
// A process that has already exited is never signalled (its id could be someone else's by now).
export function driveAgy({ endpoint, cwd, model, prompt, timeoutMs = 300000, command = "agy", env = process.env }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, ["acp", "--cloud_code_endpoint", endpoint, "--dangerously-skip-permissions", "--disable-telemetry"], { cwd, env, stdio: ["pipe", "pipe", "ignore"], detached: true });
    } catch (e) {
      return reject(new Error(`could not start agy: ${e?.code ?? e?.message ?? e}`));
    }
    let settled = false, exited = false, cleaned = false, buffer = "", nextId = 1, grace;
    const pending = new Map();
    const kill = (signal) => {
      if (exited || !Number.isInteger(child.pid)) return;
      try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
    };
    const onExit = () => kill("SIGKILL");
    const onSignal = (signal) => {
      kill("SIGKILL");
      cleanup();
      process.kill(process.pid, signal);
    };
    const onInt = () => onSignal("SIGINT");
    const onTerm = () => onSignal("SIGTERM");
    process.on("exit", onExit);
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    // the hooks stay until agy is gone (close), or it never started (error)
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(grace);
      process.off("exit", onExit);
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      kill("SIGTERM");
      grace = setTimeout(() => kill("SIGKILL"), KILL_GRACE_MS);
      grace.unref?.();
      for (const fail of pending.values()) fail(new Error("agy was stopped"));
      pending.clear();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`agy did not finish within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    const send = (message) => { try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch {} };
    const call = (method, params) => new Promise((ok, fail) => {
      const id = nextId++;
      pending.set(id, (reply) => (reply instanceof Error ? fail(reply) : ok(reply)));
      send({ jsonrpc: "2.0", id, method, params });
    });

    child.on("exit", () => { exited = true; });
    child.on("error", (e) => { exited = true; cleanup(); finish(new Error(e?.code === "ENOENT" ? "could not start agy (is it on PATH?)" : `could not start agy: ${e?.code ?? e?.message ?? e}`)); });
    child.on("close", (code) => { exited = true; cleanup(); finish(new Error(`agy ended early (exit ${code})`)); });
    child.stdout.setEncoding("utf8");
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0;) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m && m.id !== undefined && m.method === undefined && pending.has(m.id)) {
          const done = pending.get(m.id);
          pending.delete(m.id);
          done(m);
        } else if (m && m.method && m.id !== undefined) {
          // a request of agy's: permission requests are allowed, anything else is not supported
          if (m.method === "session/request_permission") {
            const options = Array.isArray(m.params?.options) ? m.params.options : [];
            const allow = options.find((o) => /allow/.test(String(o?.kind))) ?? options[0];
            send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
          } else send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported" } });
        }
      }
    });

    (async () => {
      const ok = (reply, what) => {
        if (reply?.error) throw new Error(`agy refused ${what}: ${String(reply.error.message ?? "").slice(0, 200)}`);
        return reply?.result;
      };
      ok(await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }), "initialize");
      const session = ok(await call("session/new", { cwd, mcpServers: [] }), "session/new");
      const sessionId = session?.sessionId;
      if (typeof sessionId !== "string") throw new Error("agy gave no session id");
      ok(await call("session/set_model", { sessionId, modelId: model }), "session/set_model");
      ok(await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] }), "session/prompt");
    })().then(() => finish(null), (e) => finish(e));
  });
}

// ---- the parity verdict ----------------------------------------------------------------------------

// Spec section 7 (d): a request reads back the previous request's prompt minus a fixed gap (2,049
// tokens in every live case, agy's included). For requests 2 and later, gap = previous prompt -
// cached. The check fails when agy's own gaps differ from each other (Google changed the rule),
// when a Meowcode gap differs from agy's, or when Meowcode's cached share over those requests is
// below agy's. `lines` is a table of both runs and the verdict.
const gapsOf = (run) => run.slice(1).map((r, i) => run[i].prompt - r.cached);
const shareOf = (run) => run.slice(1).reduce((n, r) => ({ cached: n.cached + r.cached, prompt: n.prompt + r.prompt }), { cached: 0, prompt: 0 });
const percent = (s) => (s.prompt > 0 ? `${((s.cached / s.prompt) * 100).toFixed(1)}%` : "n/a");

export function parityVerdict({ meow, agy }) {
  const lines = [];
  let ok = true;
  lines.push("run       request  prompt    cached    gap");
  for (const [name, run] of [["meowcode", meow], ["agy", agy]]) {
    const gaps = gapsOf(run);
    run.forEach((r, i) => lines.push(`${name.padEnd(10)}${String(i + 1).padEnd(9)}${String(r.prompt).padEnd(10)}${String(r.cached).padEnd(10)}${i === 0 ? "-" : gaps[i - 1]}`));
    if (run.length === 0) lines.push(`${name.padEnd(10)}no request`);
  }
  const agyGaps = gapsOf(agy);
  const meowGaps = gapsOf(meow);
  if (agy.length < 2) { ok = false; lines.push(`agy made ${agy.length} request(s); the parity check needs 2 or more`); }
  else if (new Set(agyGaps).size > 1) { ok = false; lines.push(`Google's read-back rule changed: agy's gaps were ${agyGaps.join(", ")}`); }
  if (meow.length < 2) { ok = false; lines.push(`Meowcode made ${meow.length} request(s); the parity check needs 2 or more`); }
  if (agyGaps.length > 0 && new Set(agyGaps).size === 1) {
    const g = agyGaps[0];
    meowGaps.forEach((gap, i) => {
      if (gap === g) return;
      ok = false;
      lines.push(`request ${i + 2} read back ${meow[i + 1].cached} of the previous ${meow[i].prompt}; agy's gap is ${g}`);
    });
    const m = shareOf(meow), a = shareOf(agy);
    // cached/prompt compared by cross-multiplying, so equal shares never fail on rounding
    if (m.prompt > 0 && a.prompt > 0 && m.cached * a.prompt < a.cached * m.prompt) {
      ok = false;
      lines.push(`Meowcode's cached share is below agy's (${percent(m)} against ${percent(a)})`);
    }
  }
  lines.push(`cached share, requests 2 and later: meowcode ${percent(shareOf(meow))}, agy ${percent(shareOf(agy))}`);
  lines.push(ok ? "parity: ok" : "parity: FAILED");
  return { ok, lines };
}
