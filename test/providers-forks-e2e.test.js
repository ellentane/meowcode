import "./support/openai-env.js";
// Forks and the effort router with registry ids, end to end through the built binary (Plan 1c
// Task 9c).
// Part 1 is Task 6: every fork or session that continues a parent's prompt prefix keys its GPT
// prompt cache on that parent (session-id and prompt_cache_key both the salted hash of the
// parent's id, ruling 26), and its own first request extends the parent's prefix. Fresh and
// briefed subagents keep their own key.
// Part 2 is Task 7: the effort router never puts an effort line into a registry model's
// conversation. It routes top-level (fake-sol, effortPerRequest true) or stands down (fake-luna,
// GPT), and a Claude model still gets its line.
// Keys are compared with providerKey(home, <raw id>) (I9), never with a raw id. Requests are
// picked by content (m17): every scripted reply tags the request it answers, and the prefix check
// runs per agent (I12), plus once over the parent's request and the fork's first.
// /fork, /subtask, /branch and the router run only in an interactive session (-p runs none of
// them; the router stands down for a headless run), so those cases drive the binary under a pty
// (scripts/pty-harness.py's terminal). They need python with pyte: MEOWCODE_PTY_PYTHON, else the
// fork tooling's venv, else python3.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MISS_WARNING } from "../customize/added/src/meow-cache-monitor.js";
import { SALT_FILE, deriveCacheKey } from "../customize/added/src/meow-provider-cache-key.js";
import { appendOnlyBreaks, fakeView, openaiView } from "./support/append-only.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { claudeReply, finish, startFakeProvider, text as fkText, tool as fkTool } from "./support/fake-provider.js";
import { seedOpenAI } from "./support/openai-env.js";
import { loadFixture, oaCall, oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import { BIN, baseEnv, freshHome, runMeowcode } from "./support/run-meowcode.js";

// Ruling 26: the key a provider sees for an upstream session or agent id, under this home's salt.
const providerKey = (home, id) => deriveCacheKey(fs.readFileSync(path.join(home.configDir, "providers", SALT_FILE), "utf8").trim(), id);

function filesUnder(dir, pred, out = []) {
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(p, pred, out);
    else if (pred(e.name)) out.push(p);
  }
  return out;
}

// The ids upstream gave this home's sessions (<id>.jsonl) and subagents (agent-<id>.jsonl).
function upstreamIds(home) {
  const names = filesUnder(path.join(home.configDir, "projects"), (n) => n.endsWith(".jsonl")).map((f) => path.basename(f));
  return {
    sessions: names.filter((n) => /^[0-9a-f-]{36}\.jsonl$/.test(n)).map((n) => n.slice(0, -6)),
    agents: names.filter((n) => /^agent-.+\.jsonl$/.test(n)).map((n) => n.slice(6, -6)),
  };
}

// A subagent's sidecar (subagents/agent-<id>.meta.json).
function sidecar(home, agentId) {
  const [file] = filesUnder(path.join(home.configDir, "projects"), (n) => n === `agent-${agentId}.meta.json`);
  return file ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

// Every transcript entry in this home (sessions and subagents).
const transcriptEntries = (home) =>
  filesUnder(path.join(home.configDir, "projects"), (n) => n.endsWith(".jsonl"))
    .flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)));

// The router's step and turn records (meowcode/router/router-YYYY-MM.jsonl).
function routerRecords(home) {
  const dir = path.join(home.configDir, "meowcode", "router");
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : [])
    .flatMap((f) => fs.readFileSync(path.join(dir, f), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)));
}

// Merges `patch` into the .claude.json freshHome wrote.
function setGlobalConfig(home, patch) {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
}

// A reply that tags the request it answers, so a case selects requests by the script that
// matched them, never by position.
const tagged = (tag, reply) => (q) => {
  q.tag = tag;
  return reply;
};
const text = (s, usage) => ({ events: oaStream(oaText(s), oaCompleted(usage)) });
const call = (callId, name, args, usage) => ({ events: oaStream(oaCall({ callId, name, args }), oaCompleted(usage)) });

// A subagent brief the prompt check (meow-subagent-lint.js) lets through: over 200 characters,
// with a deliverable. The fake matches the subagent's first request on "say <word>".
const brief = (word) => `say ${word}. This checks which prompt cache a subagent keys on; nothing needs reading or changing here: ` +
  `answer with the word ${word}_OK and nothing else, since the parent only reads that one word of your reply.`;

// The requests one script answered, and a short summary of every request for failure messages.
const tagOf = (oa, tag) => oa.requests("responses").filter((q) => q.tag === tag);
const summary = (oa) => JSON.stringify(oa.requests("responses").map((q) => ({ tag: q.tag ?? null, key: q.headers["session-id"], effort: q.body?.reasoning?.effort, n: q.body?.input?.length })));

// Where `b` stops extending `a` (openaiView), for a failure message: the head fields that differ
// and the first item that does.
function whyBreak(a, b) {
  const va = openaiView(a), vb = openaiView(b);
  if (!va || !vb) return "a wire-only request";
  const head = Object.keys(va.head).filter((k) => JSON.stringify(va.head[k]) !== JSON.stringify(vb.head[k]));
  const at = va.items.findIndex((item, i) => JSON.stringify(item) !== JSON.stringify(vb.items[i]));
  const show = (x) => JSON.stringify(x)?.slice(0, 600);
  const names = (v) => (v.head.tools ?? []).flatMap((t) => (t.type === "namespace" ? (t.tools ?? []).map((x) => x.name) : [t.name]));
  const toolDiff = head.includes("tools") ? ` (tools only before: ${names(va).filter((n) => !names(vb).includes(n))}; only after: ${names(vb).filter((n) => !names(va).includes(n))})` : "";
  return `head differs in [${head}]${toolDiff}` + (head.includes("instructions") ? `\n  before: ${show(va.head.instructions?.slice?.(-300))}\n  after:  ${show(vb.head.instructions?.slice?.(-300))}` : "") +
    (at < 0 ? "" : `; item ${at} differs:\n  before: ${show(va.items[at])}\n  after:  ${show(vb.items[at])}`);
}

// No request may reach anything but the two fakes: every other host goes to a closed port.
const NET_OFF = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" };

// ---- an interactive session under a pty -------------------------------------------------------
// The driver below runs scripts/pty-harness.py's terminal (it answers the start-up capability
// queries and keeps the screen with pyte), steered over stdin from here, so a case waits on the
// fakes' requests and on the screen, never on a fixed delay. The fakes answer from this
// process's event loop, so the driver runs async (Bun.spawn).
const HARNESS = new URL("../scripts/pty-harness.py", import.meta.url).pathname;
const PTY_PYTHON = [process.env.MEOWCODE_PTY_PYTHON, path.join(os.homedir(), ".local/share/meowcode/fork/venv/bin/python"), "python3"]
  .filter(Boolean).find((py) => py === "python3" || fs.existsSync(py));
const PYTE = Boolean(BIN) && Bun.spawnSync([PTY_PYTHON, "-c", "import pyte"]).exitCode === 0;
const DRIVER = String.raw`
import importlib.util, json, os, pty, select, signal, struct, sys, fcntl, termios
harness_path, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
cmd = sys.argv[4:]
spec = importlib.util.spec_from_file_location("pty_harness", harness_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Size: pass
size = Size(); size.cols = cols; size.rows = rows
h = mod.Harness(size)
pid, fd = pty.fork()
if pid == 0:
    os.environ.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "LINES": str(rows), "COLUMNS": str(cols)})
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * 8, rows * 16))
def emit(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
buf, alive, stdin = b"", True, sys.stdin.fileno()
try:
    while True:
        r, _, _ = select.select([fd, stdin] if alive else [stdin], [], [], 0.5)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                alive = False
                emit({"exited": True})
            else:
                h.raw.extend(data); h.respond(fd, data); h.feed()
        if stdin in r:
            chunk = os.read(stdin, 65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                c = json.loads(line)
                if "send" in c and alive:
                    os.write(fd, c["send"].encode())
                if "screen" in c:
                    emit({"screen": c["screen"], "text": "\n".join(h.screen.display)})
finally:
    if alive:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startTui({ args, env = {}, cwd, configDir }) {
  const proc = Bun.spawn([PTY_PYTHON, "-c", DRIVER, HARNESS, "140", "45", BIN, ...args], {
    cwd, env: { ...baseEnv(configDir), ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const waiting = new Map();
  let serial = 0, exited = false, last = "";
  (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of proc.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let at;
      while ((at = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.exited) exited = true;
        if (msg.screen !== undefined) waiting.get(msg.screen)?.(msg.text);
      }
    }
    exited = true;
    for (const resolve of waiting.values()) resolve(last);
  })();
  const command = (o) => { proc.stdin.write(JSON.stringify(o) + "\n"); proc.stdin.flush(); };
  const tui = {
    send: (keys) => command({ send: keys }),
    screen: () => exited ? Promise.resolve(last) : new Promise((resolve) => {
      const id = ++serial;
      waiting.set(id, (screen) => { waiting.delete(id); last = screen; resolve(screen); });
      command({ screen: id });
    }),
    // Waits until `ready(screen)` holds, checking every 150 ms.
    async waitFor(ready, what, ms = 20000) {
      const until = Date.now() + ms;
      for (;;) {
        const screen = await tui.screen();
        if (await ready(screen)) return screen;
        if (exited || Date.now() > until) throw new Error(`tui: no ${what} after ${ms} ms${exited ? " (the session exited)" : ""}\n${screen}`);
        await sleep(150);
      }
    },
    // Types a line and submits it once the prompt shows it, so it is never taken for a paste.
    async type(line) {
      tui.send(line);
      await tui.waitFor((s) => s.includes(line.slice(0, 40)), `typed "${line}"`, 5000);
      await sleep(150);
      tui.send("\r");
    },
    async close() {
      if (!exited) {
        tui.send("\x03");
        await sleep(200);
        tui.send("\x03");
        const until = Date.now() + 5000;
        while (!exited && Date.now() < until) await sleep(100);
      }
      try { proc.stdin.end(); } catch {}
      if (!exited) proc.kill("SIGKILL");
      await proc.exited;
    },
  };
  return tui;
}

// Starts an interactive session on `home`, waits for its prompt, runs `drive(tui)` and quits.
// HOME is the temp root: nothing reads the owner's home, and the build a background session
// starts (meow-current.js: ~/.local/share/meowcode/meowcode-current) is the one under test.
function linkCurrent(home) {
  const link = path.join(home.root, ".local/share/meowcode/meowcode-current");
  if (!fs.existsSync(link)) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(BIN, link);
  }
}
async function interactive(home, { args, env }, drive) {
  setGlobalConfig(home, { customApiKeyResponses: { approved: [env.ANTHROPIC_API_KEY], rejected: [] } });
  linkCurrent(home);
  const tui = startTui({ args, env: { ...env, HOME: home.root }, ...home });
  try {
    await tui.waitFor((s) => /\/effort|shift\+tab to cycle/.test(s), "prompt");
    await drive(tui);
  } finally {
    await tui.close();
  }
}

// A background session runs under a daemon that outlives the session that started it: stop
// every process still running on this home's config directory and drop the daemon's socket dir.
function reap(home) {
  let pids = [];
  try { pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid); } catch { return; }
  const mark = `CLAUDE_CONFIG_DIR=${home.configDir}`;
  for (const pid of pids) {
    let environ;
    try { environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8"); } catch { continue; }
    if (environ.split("\0").includes(mark)) try { process.kill(Number(pid), "SIGKILL"); } catch {}
  }
  try {
    const log = fs.readFileSync(path.join(home.configDir, "daemon.log"), "utf8");
    for (const m of log.matchAll(/control socket bound at (\S+)\/control\.sock/g)) {
      if (/^\/tmp\/cc-daemon-\d+\/[0-9a-f]+$/.test(m[1])) fs.rmSync(m[1], { recursive: true, force: true });
    }
  } catch {}
}

function fakes() {
  const f = { fake: null, oa: null, ENV: null };
  beforeAll(async () => {
    f.fake = await startFakeProvider();
    f.oa = await startFakeOpenAI();
    f.ENV = {
      MEOWCODE_OPENAI_API_BASE: f.oa.apiBase,
      MEOWCODE_OPENAI_AUTH_BASE: f.oa.authBase,
      MEOWCODE_FAKE_PROVIDER: f.fake.fakeUrl,
      ANTHROPIC_BASE_URL: f.fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
      ...NET_OFF,
    };
  });
  afterAll(async () => {
    await f.fake?.close();
    await f.oa?.close();
  });
  return f;
}

describe.skipIf(!BIN)("part 1: a fork keys on its parent's GPT prompt cache", () => {
  const f = fakes();
  let fake, oa, home, ENV;
  beforeEach(() => {
    ({ fake, oa, ENV } = f);
    fake.reset();
    oa.reset();
    home = freshHome();
    seedOpenAI(home.configDir);
  });
  afterEach(() => {
    reap(home);
    home.cleanup();
  });

  test.skipIf(!BIN)("an inheriting GPT fork keeps the parent's session-id and prefix", async () => {
    oa.script(tagged("parent", call("call_fk", "Agent", { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: brief("FORK"), run_in_background: false })), { match: "delegate" });
    oa.script(tagged("fork", text("FORK_OK", { input: 6000, cached: 5000 })), { match: "say FORK" });
    oa.script(tagged("parent", text("parent done", { input: 6500, cached: 5900 })));
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const parent = tagOf(oa, "parent"), fork = tagOf(oa, "fork");
    expect([parent.length, fork.length], summary(oa)).toEqual([2, 1]);
    const key = providerKey(home, r.result.session_id);
    for (const q of [...parent, ...fork]) expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual([key, key]);
    const [agent] = upstreamIds(home).agents;
    expect(sidecar(home, agent)).toMatchObject({ isFork: true, meowCacheKey: r.result.session_id });
    expect(fork[0].headers["session-id"]).not.toBe(providerKey(home, agent));
    // per agent (I12), then the fork's first request against the parent's request that launched it
    expect(appendOnlyBreaks(parent, openaiView)).toEqual([]);
    expect(appendOnlyBreaks(fork, openaiView)).toEqual([]);
    expect(appendOnlyBreaks([parent[0], fork[0]], openaiView)).toEqual([]);
    expect(fork[0].body.input.length).toBeGreaterThan(parent[0].body.input.length);
    expect(r.events.filter((e) => e.type === "system" && e.content === MISS_WARNING)).toEqual([]);
    expect(JSON.stringify(oa.requests("responses"))).not.toContain(r.result.session_id); // ruling 26: only the hash leaves
  }, 60000);

  test.skipIf(!BIN)("a fresh and a briefed GPT subagent each key on their own id", async () => {
    setGlobalConfig(home, { gptDefault: "gpt-6-luna" }); // model "gpt" differs from the parent's: a briefing, not a fork
    oa.script(tagged("parent", call("call_fr", "Agent", { subagent_type: "general-purpose", description: "fresh", prompt: brief("FRESH"), run_in_background: false })), { match: "delegate" });
    oa.script(tagged("fresh", text("FRESH_OK")), { match: "say FRESH" });
    oa.script(tagged("parent", call("call_br", "Agent", { subagent_type: "general-purpose", inherit_context: true, model: "gpt", description: "brief", prompt: brief("BRIEF"), run_in_background: false })));
    oa.script(tagged("briefed", text("BRIEF_OK")), { match: "say BRIEF" });
    oa.script(tagged("parent", text("parent done")));
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const agents = Object.fromEntries(upstreamIds(home).agents.map((id) => [sidecar(home, id)?.description, id]));
    expect(Object.keys(agents).sort()).toEqual(["brief", "fresh"]);
    expect(sidecar(home, agents.brief).isFork).not.toBe(true);
    const parentKey = providerKey(home, r.result.session_id);
    const [fresh] = tagOf(oa, "fresh"), [briefed] = tagOf(oa, "briefed");
    expect([fresh.headers["session-id"], fresh.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, agents.fresh)));
    expect([briefed.headers["session-id"], briefed.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, agents.brief)));
    expect(briefed.body.model).toBe("gpt-6-luna");
    for (const q of [fresh, briefed]) expect(q.headers["session-id"]).not.toBe(parentKey);
    for (const q of tagOf(oa, "parent")) expect(q.headers["session-id"]).toBe(parentKey);
  }, 60000);

  // /fork with the agent view closed is upstream's forked subagent (launchForkedSubagent).
  test.skipIf(!PYTE)("/fork keeps the parent's session-id and prefix", async () => {
    oa.script(tagged("origin", text("ORIGIN_FIRST")), { match: "first" });
    oa.script(tagged("fork", text("SLASH_FORK_OK", { input: 6000, cached: 5000 })), { match: "say SLASH" });
    await interactive(home, { args: ["--model", "gpt-6.2-sol"], env: { ...ENV, CLAUDE_CODE_DISABLE_AGENT_VIEW: "1" } }, async (tui) => {
      await tui.type("first");
      await tui.waitFor((s) => s.includes("ORIGIN_FIRST"), "first reply");
      await tui.type("/fork say SLASH");
      await tui.waitFor((s) => s.includes("say SLASH\" finished"), "the fork's end");
    });
    const [origin] = tagOf(oa, "origin"), [fork] = tagOf(oa, "fork");
    expect(fork, summary(oa)).toBeDefined();
    const { sessions: [session], agents: [agent] } = upstreamIds(home);
    expect([fork.headers["session-id"], fork.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, session)));
    expect(fork.headers["session-id"]).not.toBe(providerKey(home, agent));
    expect(origin.headers["session-id"]).toBe(providerKey(home, session));
    expect(appendOnlyBreaks([origin, fork], openaiView)).toEqual([]);
    expect(JSON.stringify(fork.body.input.at(-1))).toContain("<fork-boilerplate>");
  }, 60000);

  // With the agent view open (the default), /subtask is the forked subagent.
  test.skipIf(!PYTE)("/subtask keeps the parent's session-id and prefix", async () => {
    oa.script(tagged("origin", text("ORIGIN_FIRST")), { match: "first" });
    oa.script(tagged("fork", text("SUBTASK_OK")), { match: "say SUBTASK" });
    await interactive(home, { args: ["--model", "gpt-6.2-sol"], env: ENV }, async (tui) => {
      await tui.type("first");
      await tui.waitFor((s) => s.includes("ORIGIN_FIRST"), "first reply");
      await tui.type("/subtask say SUBTASK");
      await tui.waitFor((s) => s.includes("say SUBTASK\" finished"), "the subtask's end");
    });
    const [origin] = tagOf(oa, "origin"), [fork] = tagOf(oa, "fork");
    expect(fork, summary(oa)).toBeDefined();
    const { sessions: [session], agents: [agent] } = upstreamIds(home);
    expect([fork.headers["session-id"], fork.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, session)));
    expect(fork.headers["session-id"]).not.toBe(providerKey(home, agent));
    expect(appendOnlyBreaks([origin, fork], openaiView)).toEqual([]);
  }, 60000);

  // With the agent view open, /fork copies the conversation into a background session: a child
  // the daemon starts with --resume --fork-session, on the build meowcode-current names.
  async function backgroundFork() {
    oa.script(tagged("origin", text("ORIGIN_FIRST")), { match: "first" });
    oa.script(tagged("fork", text("BG_FORK_OK")), { match: "say BGFORK" });
    await interactive(home, { args: ["--model", "gpt-6.2-sol"], env: ENV }, async (tui) => {
      await tui.type("first");
      await tui.waitFor((s) => s.includes("ORIGIN_FIRST"), "first reply");
      await tui.type("/fork say BGFORK");
      await tui.waitFor(() => tagOf(oa, "fork").length > 0 || fake.requests("anthropic").some((q) => /gpt/.test(q.body.model ?? "")), "the background fork's request", 20000);
    });
    // a GPT conversation never reaches Anthropic's face, whatever process sends it
    expect(fake.requests("anthropic").filter((q) => /gpt/.test(q.body.model ?? "")).map((q) => q.body.model)).toEqual([]);
    const [origin] = tagOf(oa, "origin"), [fork] = tagOf(oa, "fork");
    expect(fork, summary(oa)).toBeDefined();
    return { origin, fork };
  }

  test.skipIf(!PYTE)("/fork into a background session keys on the session it copied", async () => {
    const { origin, fork } = await backgroundFork();
    const originId = upstreamIds(home).sessions.find((id) => providerKey(home, id) === origin.headers["session-id"]);
    const forkId = upstreamIds(home).sessions.find((id) => id !== originId);
    expect(originId).toBeDefined();
    expect(forkId).toBeDefined();
    expect([fork.headers["session-id"], fork.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, originId)));
    expect(fork.headers["session-id"]).not.toBe(providerKey(home, forkId));
    expect(fork.body.input.slice(0, origin.body.input.length)).toEqual(origin.body.input); // the history itself is kept
  }, 60000);

  // D3 (final review I3, ruling 110 (b)): upstream's background session offers TaskCreate, TaskGet,
  // TaskList and TaskUpdate whatever its model, which the GPT session it copied did not, so its
  // first request changed the tool list ahead of the whole history and missed the prefix cache.
  // On a registry model it keeps the copied session's tool set (patch 86).
  const TASK_TOOLS = ["TaskCreate", "TaskGet", "TaskList", "TaskUpdate"];
  const oaToolNames = (q) => (q.body.tools ?? []).flatMap((t) => (t.type === "namespace" ? t.tools : [t])).map((t) => t.name);
  test.skipIf(!PYTE)("/fork into a background session continues the copied session's prefix", async () => {
    const { origin, fork } = await backgroundFork();
    expect(appendOnlyBreaks([origin, fork], openaiView), whyBreak(origin, fork)).toEqual([]);
    for (const name of TASK_TOOLS) expect(oaToolNames(fork)).not.toContain(name);
    expect(oaToolNames(fork)).toEqual(oaToolNames(origin));
  }, 60000);

  // A model of ours keeps upstream's background session exactly: its /fork still gets the task tools.
  test.skipIf(!PYTE)("/fork into a background session on a model of ours still gets the task tools", async () => {
    const lastUser = (q) => JSON.stringify(q.body.messages?.findLast((m) => m.role === "user")?.content ?? "");
    fake.script("anthropic", claudeReply({ text: "ORIGIN_FIRST" }), { match: "first" });
    fake.script("anthropic", claudeReply({ text: "BG_FORK_OK" }), { match: "say BGFORK" });
    await interactive(home, { args: ["--model", "claude-opus-5-5"], env: ENV }, async (tui) => {
      await tui.type("first");
      await tui.waitFor((s) => s.includes("ORIGIN_FIRST"), "first reply");
      await tui.type("/fork say BGFORK");
      await tui.waitFor(() => fake.requests("anthropic").some((q) => lastUser(q).includes("say BGFORK")), "the background fork's request", 20000);
    });
    const fork = fake.requests("anthropic").find((q) => lastUser(q).includes("say BGFORK"));
    expect(fork.body.model).toBe("claude-opus-5-5");
    // on our models upstream defers them: the background session announces them for ToolSearch
    const texts = fork.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content) }])).filter((b) => b.type === "text").map((b) => b.text);
    const announced = texts.find((t) => t.startsWith("The following deferred tools are now available via ToolSearch."));
    expect(announced, JSON.stringify(texts.map((t) => t.slice(0, 80)))).toBeDefined();
    for (const name of TASK_TOOLS) expect(announced.split("\n")).toContain(name);
    expect(oa.requests("responses")).toEqual([]);
  }, 60000);

  // n2 (re-review, ruling 111): only a background session that continues a copied session keeps
  // that session's tool set. A fresh one on GPT (here `--bg` from a shell; a new agent-view session
  // is the same) has no copied prefix to keep, and gets upstream's background rule: the task tools.
  test.skipIf(!BIN)("a fresh GPT background session still gets the task tools", async () => {
    oa.script(tagged("fresh-bg", text("FRESH_BG_OK")), { match: "say FRESHBG" });
    setGlobalConfig(home, { customApiKeyResponses: { approved: [ENV.ANTHROPIC_API_KEY], rejected: [] } });
    linkCurrent(home);
    const proc = Bun.spawn([BIN, "--bg", "say FRESHBG", "--model", "gpt-6.2-sol"], {
      cwd: home.cwd, env: { ...baseEnv(home.configDir), ...ENV, HOME: home.root }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [out, err, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(status, `${out}\n${err}`).toBe(0);
    const until = Date.now() + 30000;
    while (tagOf(oa, "fresh-bg").length === 0 && Date.now() < until) await sleep(150);
    const [q] = tagOf(oa, "fresh-bg");
    expect(q, `${summary(oa)}\n${out}\n${err}`).toBeDefined();
    expect(q.body.model).toBe("gpt-6.2-sol");
    for (const name of TASK_TOOLS) expect(oaToolNames(q)).toContain(name);
    expect(fake.requests("anthropic").filter((r) => /gpt/.test(r.body.model ?? ""))).toEqual([]);
  }, 60000);

  test.skipIf(!BIN)("a resumed GPT fork keeps the key it ran on, in process and from its sidecar", async () => {
    const forkIdIn = (q) => /agentId: ([\w-]+)/.exec(q.body.input.findLast((i) => i.type === "function_call_output")?.output ?? "")?.[1];
    oa.script(tagged("parent", call("call_bg", "Agent", { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: brief("BG"), run_in_background: false })), { match: "delegate" });
    oa.script(tagged("fork", text("BG_OK")), { match: "say BG" });
    oa.script((q) => tagged("parent", call("call_sm", "SendMessage", { to: forkIdIn(q), summary: "ask the fork again", message: "say AGAIN" }))(q));
    oa.script(tagged("fork", text("AGAIN_OK")), { match: "say AGAIN" });
    oa.script(tagged("parent", text("parent done")));
    oa.script(tagged("parent", text("noted"))); // the fork's completion notice
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r.result?.is_error, r.stderr).toBe(false);
    const [agent] = upstreamIds(home).agents;
    const key = providerKey(home, r.result.session_id);
    expect(tagOf(oa, "fork").length, summary(oa)).toBe(2);
    expect(JSON.stringify(tagOf(oa, "fork")[1].body.input.at(-1))).toContain("say AGAIN");
    for (const q of tagOf(oa, "fork")) expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual([key, key]);
    expect(sidecar(home, agent)).toMatchObject({ isFork: true, meowCacheKey: r.result.session_id }); // kept through the continuation
    // a new process: the parent resumes and sends to the finished fork, which comes back from its sidecar
    oa.script(tagged("parent2", call("call_sm2", "SendMessage", { to: agent, summary: "ask the fork once more", message: "say ONCE MORE" })), { match: "ask again" });
    oa.script(tagged("fork2", text("ONCE_OK")), { match: "say ONCE MORE" });
    oa.script(tagged("parent2", text("parent done again")));
    oa.script(tagged("parent2", text("noted")));
    const r2 = await runMeowcode({ args: ["-p", "ask again", "--model", "gpt-6.2-sol", "--resume", r.result.session_id], env: ENV, ...home });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    const [again] = tagOf(oa, "fork2");
    expect(again, summary(oa)).toBeDefined();
    expect([again.headers["session-id"], again.body.prompt_cache_key]).toEqual([key, key]);
    expect(again.headers["session-id"]).not.toBe(providerKey(home, agent));
    expect(sidecar(home, agent)).toMatchObject({ meowCacheKey: r.result.session_id });
    expect(appendOnlyBreaks([...tagOf(oa, "fork"), again], openaiView)).toEqual([]); // the fork's own chain, across both processes
  }, 90000);

  // A session continued under a new id (--resume --fork-session); the cases below resume it
  // plainly and fork it again, each on the first origin's key.
  async function forkedSession() {
    oa.script(tagged("origin", text("origin first")), { match: "first" });
    const r1 = await runMeowcode({ args: ["-p", "first", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r1.result?.result, r1.stderr).toBe("origin first");
    oa.script(tagged("forked", text("forked one")), { match: "second" });
    const r2 = await runMeowcode({ args: ["-p", "second", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id, "--fork-session"], env: ENV, ...home });
    expect(r2.result?.result, r2.stderr).toBe("forked one");
    return { origin: r1.result.session_id, forked: r2.result.session_id };
  }

  test.skipIf(!BIN)("--resume --fork-session keys the new session on the one it continues", async () => {
    const { origin, forked } = await forkedSession();
    expect(forked).not.toBe(origin);
    const [o] = tagOf(oa, "origin"), [q] = tagOf(oa, "forked");
    expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, origin)));
    expect(q.headers["session-id"]).not.toBe(providerKey(home, forked));
    expect(appendOnlyBreaks([o, q], openaiView)).toEqual([]);
  }, 60000);

  test.skipIf(!BIN)("a later plain --resume of a forked session keeps the origin's key", async () => {
    const { origin, forked } = await forkedSession();
    oa.script(tagged("resumed", text("resumed")), { match: "third" });
    const r3 = await runMeowcode({ args: ["-p", "third", "--model", "gpt-6.2-sol", "--resume", forked], env: ENV, ...home });
    expect(r3.result?.session_id, r3.stderr).toBe(forked);
    const [q] = tagOf(oa, "resumed");
    expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, origin)));
    expect(appendOnlyBreaks([...tagOf(oa, "forked"), q], openaiView)).toEqual([]);
  }, 60000);

  test.skipIf(!BIN)("a fork of a forked session keys on the first origin", async () => {
    const { origin, forked } = await forkedSession();
    oa.script(tagged("fork-of-fork", text("fork of fork")), { match: "fourth" });
    const r4 = await runMeowcode({ args: ["-p", "fourth", "--model", "gpt-6.2-sol", "--resume", forked, "--fork-session"], env: ENV, ...home });
    const id = r4.result?.session_id;
    expect(id, r4.stderr).toBeDefined();
    expect([origin, forked]).not.toContain(id);
    const [q] = tagOf(oa, "fork-of-fork");
    expect([q.headers["session-id"], q.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, origin)));
    expect(q.headers["session-id"]).not.toBe(providerKey(home, forked));
    expect(appendOnlyBreaks([...tagOf(oa, "forked"), q], openaiView)).toEqual([]);
  }, 60000);

  test.skipIf(!PYTE)("/branch keys on the original session, before and after a later --resume", async () => {
    oa.script(tagged("origin", text("ORIGIN_FIRST")), { match: "first" });
    oa.script(tagged("branch", text("BRANCH_SECOND")), { match: "second" });
    const BRANCHED = /You're now in the new one \(([0-9a-f-]{36})\)/;
    let branchId = null;
    await interactive(home, { args: ["--model", "gpt-6.2-sol"], env: ENV }, async (tui) => {
      await tui.type("first");
      await tui.waitFor((s) => s.includes("ORIGIN_FIRST"), "first reply");
      await tui.type("/branch");
      branchId = BRANCHED.exec(await tui.waitFor((s) => BRANCHED.test(s), "the branch's id"))[1];
      await tui.type("second");
      await tui.waitFor((s) => s.includes("BRANCH_SECOND"), "the branch's reply");
    });
    const originId = upstreamIds(home).sessions.find((id) => id !== branchId);
    expect(upstreamIds(home).sessions.sort()).toEqual([originId, branchId].sort());
    const [origin] = tagOf(oa, "origin"), [branch] = tagOf(oa, "branch");
    expect(origin.headers["session-id"]).toBe(providerKey(home, originId));
    expect([branch.headers["session-id"], branch.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, originId)));
    expect(branch.headers["session-id"]).not.toBe(providerKey(home, branchId));
    expect(appendOnlyBreaks([origin, branch], openaiView)).toEqual([]);
    // the process quit; a new interactive one resumes the branch
    oa.script(tagged("resumed", text("THIRD_DONE")), { match: "third" });
    await interactive(home, { args: ["--model", "gpt-6.2-sol", "--resume", branchId], env: ENV }, async (tui) => {
      await tui.type("third");
      await tui.waitFor((s) => s.includes("THIRD_DONE"), "the resumed branch's reply");
    });
    const [resumed] = tagOf(oa, "resumed");
    expect([resumed.headers["session-id"], resumed.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, originId)));
    expect(appendOnlyBreaks([branch, resumed], openaiView), whyBreak(branch, resumed)).toEqual([]);
    // and a -p one: the key only, since -p offers no AskUserQuestion, EnterPlanMode or ExitPlanMode
    // and so sends another tool list than an interactive session
    oa.script(tagged("printed", text("FOURTH")), { match: "fourth" });
    const r = await runMeowcode({ args: ["-p", "fourth", "--model", "gpt-6.2-sol", "--resume", branchId], env: ENV, ...home });
    expect(r.result?.session_id, r.stderr).toBe(branchId);
    const [printed] = tagOf(oa, "printed");
    expect([printed.headers["session-id"], printed.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, originId)));
    expect(printed.body.input.slice(0, resumed.body.input.length)).toEqual(resumed.body.input);
  }, 60000);

  test.skipIf(!BIN)("a forked session's fresh subagent keys on its own id, its Agent-tool fork on the origin", async () => {
    oa.script(tagged("origin", text("origin first")), { match: "first" });
    const r1 = await runMeowcode({ args: ["-p", "first", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    expect(r1.result?.result, r1.stderr).toBe("origin first");
    oa.script(tagged("parent", call("call_fr", "Agent", { subagent_type: "general-purpose", description: "fresh", prompt: brief("FRESH"), run_in_background: false })), { match: "delegate" });
    oa.script(tagged("fresh", text("FRESH_OK")), { match: "say FRESH" });
    oa.script(tagged("parent", call("call_fk", "Agent", { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: brief("FORK"), run_in_background: false })));
    oa.script(tagged("fork", text("FORK_OK")), { match: "say FORK" });
    oa.script(tagged("parent", text("parent done")));
    const r2 = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id, "--fork-session"], env: ENV, ...home });
    expect(r2.result?.result, r2.stderr).toBe("parent done");
    const origin = r1.result.session_id, forked = r2.result.session_id;
    expect(forked).not.toBe(origin);
    const agents = Object.fromEntries(upstreamIds(home).agents.map((id) => [sidecar(home, id)?.description, id]));
    const originKey = providerKey(home, origin);
    for (const q of tagOf(oa, "parent")) expect(q.headers["session-id"]).toBe(originKey);
    const [fresh] = tagOf(oa, "fresh"), [fork] = tagOf(oa, "fork");
    expect([fresh.headers["session-id"], fresh.body.prompt_cache_key]).toEqual(Array(2).fill(providerKey(home, agents.fresh)));
    expect(fresh.headers["session-id"]).not.toBe(originKey);
    expect([fork.headers["session-id"], fork.body.prompt_cache_key]).toEqual([originKey, originKey]);
    expect(fork.headers["session-id"]).not.toBe(providerKey(home, forked));
    expect(sidecar(home, agents.fork)).toMatchObject({ isFork: true, meowCacheKey: origin }); // the map's key, not the forked session's id
    expect(appendOnlyBreaks(tagOf(oa, "parent"), openaiView)).toEqual([]);
    expect(appendOnlyBreaks([tagOf(oa, "parent")[1], fork], openaiView)).toEqual([]);
  }, 60000);

  // Ruling 97 (Task 6 concern 1): a forked session that compacts. In the process that compacted,
  // everything keys on the origin (checked by a plain test); a later resume in a new process loads
  // the chain from the last compact boundary, so the first assistant message it reads is the forked
  // session's own and the resume step keys it on its own id (pinned, final review I4).
  async function compactedFork() {
    oa.script(tagged("origin", text("origin first")), { match: "first" });
    const r1 = await runMeowcode({ args: ["-p", "first", "--model", "gpt-6.2-sol"], env: ENV, ...home });
    oa.script(tagged("forked", text("forked one")), { match: "second" });
    const r2 = await runMeowcode({ args: ["-p", "second", "--model", "gpt-6.2-sol", "--resume", r1.result.session_id, "--fork-session"], env: ENV, ...home });
    oa.script(tagged("overflow", { raw: [loadFixture("22-context-overflow").response.stream] }), { match: "go on" });
    oa.script(tagged("summary", text("<summary>SUMMARY</summary>")), { match: "<summary> block" });
    oa.script(tagged("after", text("after compaction")), { match: "go on" });
    const r3 = await runMeowcode({ args: ["-p", "go on", "--model", "gpt-6.2-sol", "--resume", r2.result.session_id], env: ENV, ...home });
    return { r1, r2, r3, originKey: providerKey(home, r1.result.session_id) };
  }

  test.skipIf(!BIN)("ruling 97: a forked session that compacts keeps the origin's key in the process that compacted", async () => {
    const { r3, originKey } = await compactedFork();
    expect(r3.result?.result, r3.stderr).toBe("after compaction");
    for (const tag of ["forked", "overflow", "summary", "after"]) expect(tagOf(oa, tag)[0].headers["session-id"], tag).toBe(originKey);
  }, 90000);

  // Only the new process's key is pinned: the run before it is checked without throwing, so the
  // case passes (and the pin shows as broken) if the setup no longer compacts as above.
  test.failing("ruling 97: a forked session that compacted keeps the origin's key on a later resume", async () => {
    const { r2, r3, originKey } = await compactedFork();
    const set = r3.result?.result === "after compaction" && ["forked", "overflow", "summary", "after"].every((tag) => tagOf(oa, tag)[0]?.headers["session-id"] === originKey);
    if (!set) return;
    oa.script(tagged("later", text("later")), { match: "later" });
    await runMeowcode({ args: ["-p", "later", "--model", "gpt-6.2-sol", "--resume", r2.result.session_id], env: ENV, ...home });
    const [later] = tagOf(oa, "later");
    expect(later?.headers["session-id"], `keys on ${later?.headers["session-id"] === providerKey(home, r2.result.session_id) ? "the forked session's own id" : "another id"}`).toBe(originKey);
  }, 90000);
});

describe.skipIf(!BIN)("part 2: the effort router with registry ids", () => {
  const f = fakes();
  let fake, oa, home, ENV;
  const steps = []; // every step record of every case, for the closing log check
  beforeEach(() => {
    ({ fake, oa, ENV } = f);
    fake.reset();
    oa.reset();
    home = freshHome();
    seedOpenAI(home.configDir);
  });
  afterEach(() => {
    steps.push(...routerRecords(home).filter((r) => r.type === "step"));
    reap(home);
    home.cleanup();
  });

  const EFFORT_LINE = "<system-reminder>Effort:";
  const ROUTER = { routerMode: "on", routerTiming: "step", routerModel: "haiku-medium" };
  // The router's decisions, answered in order. They match the digest ("## Situation"), never
  // the main loop's requests, whatever model the router asks.
  const decisions = (...levels) => {
    for (const level of levels) fake.script("anthropic", claudeReply({ text: JSON.stringify({ level, confidence: 0.95, kind: "read", reason: "reading files for context" }) }), { match: "## Situation" });
  };
  const isDecision = (q) => q.body.output_config?.format?.schema?.properties?.level !== undefined;
  const turnsLogged = (n) => routerRecords(home).filter((r) => r.type === "turn").length >= n;
  const stepRows = () => routerRecords(home).filter((r) => r.type === "step");
  const note = () => {
    fs.writeFileSync(path.join(home.cwd, "note.txt"), "NOTE_42");
    return path.join(home.cwd, "note.txt");
  };
  // fakeView without the effort: for fake-sol the effort is per request, outside the prefix
  const prefixView = (q) => {
    const v = fakeView(q);
    return v && { head: { ...v.head, effort: null }, items: v.items };
  };
  async function turn(tui, line, done, n) {
    await tui.type(line);
    await tui.waitFor((s) => s.includes(done), `"${done}"`);
    await tui.waitFor(() => turnsLogged(n), `turn ${n}'s record`, 10000);
  }

  test.skipIf(!PYTE)("fake-sol is routed: the level changes top-level only, no line, no prefix break", async () => {
    const file = note();
    setGlobalConfig(home, ROUTER);
    decisions("high", "low", "low", "low", "low");
    fake.script("fake", { events: [...fkTool("toolu_fk_1", "Read", { file_path: file }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...fkTool("toolu_fk_2", "Read", { file_path: file }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...fkText("READ_DONE"), finish({ kind: "end_turn" })] });
    await interactive(home, { args: ["--model", "fake-sol", "--effort", "high", "--allowedTools", "Read"], env: ENV }, async (tui) => {
      await turn(tui, "read note.txt twice", "READ_DONE", 1);
    });
    const qs = fake.requests("fake");
    expect(qs.map((q) => q.body.effort)).toEqual(["high", "low", "low"]);
    for (const q of qs) {
      expect(JSON.stringify(q.body.messages)).not.toContain(EFFORT_LINE);
      expect(q.body.messages.filter((m) => m.role === "system")).toEqual([]); // no marker message
      expect(q.body.inbound.blocks).not.toContain("mid_conv_system");
    }
    expect(appendOnlyBreaks(qs, prefixView)).toEqual([]);
    expect(new Set(qs.map((q) => q.headers["session-id"])).size).toBe(1);
    expect(JSON.stringify(transcriptEntries(home))).not.toContain(EFFORT_LINE);
    expect(stepRows().map((s) => [s.provider, s.level, s.standDown, s.switched, s.line])).toEqual([
      ["fake", "high", null, false, false], ["fake", "low", null, true, false], ["fake", "low", null, false, false],
    ]);
  }, 60000);

  test.skipIf(!PYTE)("fake-luna stands down, and a later turn on it asks no decision", async () => {
    const file = note();
    setGlobalConfig(home, ROUTER);
    decisions("low", "low", "low", "low", "low");
    fake.script("fake", { events: [...fkTool("toolu_fk_1", "Read", { file_path: file }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...fkText("READ_DONE"), finish({ kind: "end_turn" })] });
    fake.script("fake", { events: [...fkText("SECOND_DONE"), finish({ kind: "end_turn" })] });
    let asked = null;
    await interactive(home, { args: ["--model", "fake-luna", "--effort", "high", "--allowedTools", "Read"], env: ENV }, async (tui) => {
      await turn(tui, "read note.txt", "READ_DONE", 1);
      asked = fake.requests("anthropic").filter(isDecision).length;
      await turn(tui, "and now?", "SECOND_DONE", 2);
    });
    expect(fake.requests("anthropic").filter(isDecision).length).toBe(asked);
    expect(fake.requests("fake").map((q) => q.body.effort)).toEqual(["high", "high", "high"]);
    for (const q of fake.requests("fake")) expect(JSON.stringify(q.body.messages)).not.toContain(EFFORT_LINE);
    expect(appendOnlyBreaks(fake.requests("fake"))).toEqual([]);
    const rows = stepRows();
    expect(rows.length).toBe(3);
    for (const s of rows) expect([s.provider, s.level, s.standDown, s.line]).toEqual(["fake", "high", "no-per-message", false]);
  }, 60000);

  test.skipIf(!PYTE)("GPT stands down, and /effort still applies top-level on the next request", async () => {
    const file = note();
    setGlobalConfig(home, ROUTER);
    decisions("low", "low", "low", "low", "low");
    oa.script(tagged("turn1", call("call_1", "Read", { file_path: file })));
    oa.script(tagged("turn1", text("READ_DONE")));
    oa.script(tagged("turn2", text("SECOND_DONE")), { match: "and now?" });
    await interactive(home, { args: ["--model", "gpt-6.2-sol", "--effort", "high", "--allowedTools", "Read"], env: ENV }, async (tui) => {
      await turn(tui, "read note.txt", "READ_DONE", 1);
      await tui.type("/effort low");
      await tui.waitFor((s) => /○ low|effort.*low|low effort/i.test(s.split("\n").slice(-8).join("\n")), "the effort change");
      await turn(tui, "and now?", "SECOND_DONE", 2);
    });
    const qs = oa.requests("responses");
    expect(qs.map((q) => [q.tag ?? null, q.body.reasoning?.effort]), summary(oa)).toEqual([["turn1", "high"], ["turn1", "high"], ["turn2", "low"]]);
    for (const q of qs) expect(JSON.stringify(q.body.input)).not.toContain(EFFORT_LINE);
    expect(new Set(qs.map((q) => q.headers["session-id"])).size).toBe(1);
    expect(appendOnlyBreaks(tagOf(oa, "turn1"), openaiView)).toEqual([]);
    const rows = stepRows();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const s of rows) expect([s.provider, s.standDown, s.line]).toEqual(["openai", "no-per-message", false]);
  }, 60000);

  test.skipIf(!PYTE)("a Claude model still gets its effort line and marker (regression)", async () => {
    const file = note();
    setGlobalConfig(home, ROUTER);
    decisions("high", "low", "low", "low", "low");
    // from 2.1.337 the TUI asks for the session's title on the main model here (no Haiku): its reply
    // goes first, matched on the `<session>` it quotes the prompt in, so the turn's replies stay its own
    fake.script("anthropic", claudeReply({ text: '{"title":"Read note"}' }), { model: "opus", match: "<session>\n" });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01A", name: "Read", input: { file_path: file } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01B", name: "Read", input: { file_path: file } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "READ_DONE" }), { model: "opus" });
    await interactive(home, { args: ["--model", "claude-opus-5-5", "--effort", "high", "--allowedTools", "Read"], env: ENV }, async (tui) => {
      await turn(tui, "read note.txt twice", "READ_DONE", 1);
    });
    const main = fake.requests("anthropic").filter((q) => !isDecision(q) && (q.body.tools ?? []).length > 0);
    expect(main.map((q) => q.body.output_config?.effort)).toEqual(["high", "low", "low"]);
    const lined = main[1].body.messages.findLast((m) => m.role === "user");
    expect(JSON.stringify(lined.content)).toContain("<system-reminder>Effort: low.</system-reminder>");
    expect(main[1].body.messages.filter((m) => m.role === "system" && m.output_config?.effort === "low").length).toBe(1);
    const rows = stepRows();
    expect(rows.map((s) => [s.provider, s.level, s.switched, s.line])).toEqual([
      ["anthropic", "high", false, false], ["anthropic", "low", true, true], ["anthropic", "low", false, false],
    ]);
  }, 60000);

  // Final review I2: GPT's reasoning effort is part of the cached prefix (effortPerRequest false), so
  // a fork at another effort than its parent's re-sends the parent's whole history uncached. A GPT
  // fork keeps its parent's effort, whatever it asked for or the owner's cap would give, and its
  // launch line says so; the fake provider, whose effort goes per request, keeps the fork's own (m5).
  const KEEPS = "a fork keeps its parent's effort to reuse the cache";
  // the output the parent was sent for its call (a fork's own first request has its own copy of the call)
  const callOutput = (callId) => tagOf(oa, "parent").flatMap((q) => q.body.input ?? []).findLast((i) => i.type === "function_call_output" && i.call_id === callId)?.output ?? null;
  async function gptFork({ args, input = {}, config = null }) {
    if (config) setGlobalConfig(home, config);
    oa.script(tagged("parent", call("call_fk", "Agent", { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: brief("EFFORT"), run_in_background: false, ...input })), { match: "delegate" });
    oa.script(tagged("fork", text("EFFORT_OK")), { match: "say EFFORT" });
    oa.script(tagged("parent", text("parent done")));
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol", ...args], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const [agent] = upstreamIds(home).agents;
    expect(sidecar(home, agent)).toMatchObject({ isFork: true });
    const parent = tagOf(oa, "parent"), fork = tagOf(oa, "fork");
    expect([parent.length, fork.length], summary(oa)).toEqual([2, 1]);
    expect(fork[0].headers["session-id"]).toBe(providerKey(home, r.result.session_id));
    expect(JSON.stringify(fork[0].body.input)).not.toContain(EFFORT_LINE);
    return { parent, fork, launched: callOutput("call_fk") };
  }

  test.skipIf(!BIN)("I2: a GPT fork asked for another effort keeps its parent's, and its launch line says so", async () => {
    const { parent, fork, launched } = await gptFork({ args: ["--effort", "low"], input: { effort: "high" } });
    expect(parent.map((q) => q.body.reasoning?.effort)).toEqual(["low", "low"]);
    expect(fork[0].body.reasoning?.effort, summary(oa)).toBe("low");
    expect(appendOnlyBreaks([parent[0], fork[0]], openaiView), whyBreak(parent[0], fork[0])).toEqual([]);
    expect(launched).toContain(`effort: low (${KEEPS}) · context: fork`);
  }, 60000);

  test.skipIf(!BIN)("I2: a GPT fork under a subagentMaxEffort cap below the session's effort keeps its parent's", async () => {
    const { parent, fork, launched } = await gptFork({ args: ["--effort", "high"], config: { subagentMaxEffort: "low" } });
    expect(parent.map((q) => q.body.reasoning?.effort)).toEqual(["high", "high"]);
    expect(fork[0].body.reasoning?.effort, summary(oa)).toBe("high");
    expect(appendOnlyBreaks([parent[0], fork[0]], openaiView), whyBreak(parent[0], fork[0])).toEqual([]);
    expect(launched).toContain(`effort: high (${KEEPS}) · context: fork`);
  }, 60000);

  test.skipIf(!BIN)("I2: a GPT fork at its parent's effort says nothing more; a fresh GPT agent keeps the cap", async () => {
    const { fork, launched } = await gptFork({ args: ["--effort", "high"] });
    expect(fork[0].body.reasoning?.effort).toBe("high");
    expect(launched).toContain("effort: high · context: fork");
    expect(launched).not.toContain(KEEPS);
    oa.reset();
    setGlobalConfig(home, { subagentMaxEffort: "low" });
    oa.script(tagged("parent", call("call_fr", "Agent", { subagent_type: "general-purpose", model: "gpt", description: "fresh", prompt: brief("FRESH"), run_in_background: false })), { match: "delegate" });
    oa.script(tagged("fresh", text("FRESH_OK")), { match: "say FRESH" });
    oa.script(tagged("parent", text("parent done")));
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "gpt-6.2-sol", "--effort", "high"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(tagOf(oa, "fresh").map((q) => q.body.reasoning?.effort)).toEqual(["low"]);
    expect(callOutput("call_fr")).toContain("effort: low (effort capped from high) · context: fresh");
  }, 60000);

  // m5. Through the binary the per-message beta never reaches a registry request: registry ids
  // take no model betas (foreignAnswer("betas") is []) and ANTHROPIC_BETAS only feeds the native
  // model betas. So this checks what the binary can show: with the beta asked for, the fork's
  // own effort still goes top-level and no marker message goes out. The beta-on branch itself is
  // router-wire's registry case.
  test.skipIf(!BIN)("m5: a registry id with the per-message beta asked for puts no marker in the request", async () => {
    fake.script("fake", { events: [...fkTool("toolu_fk_ag", "Agent", { subagent_type: "general-purpose", inherit_context: true, effort: "high", description: "fork", prompt: brief("MARK"), run_in_background: false }), finish({ kind: "tool_use" })] }, { match: "delegate" });
    fake.script("fake", { events: [...fkText("MARK_OK"), finish({ kind: "end_turn" })] }, { match: "say MARK" });
    fake.script("fake", { events: [...fkText("parent done"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "fake-sol", "--effort", "low"], env: { ...ENV, ANTHROPIC_BETAS: "per-turn-control-2026-07-01" }, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const qs = fake.requests("fake");
    expect(qs.map((q) => q.body.effort)).toEqual(["low", "high", "low"]);
    expect(JSON.stringify(qs[1].body.messages.at(-1))).toContain("say MARK");
    for (const q of qs) {
      expect(q.body.messages.filter((m) => m.role === "system")).toEqual([]);
      expect([...q.body.inbound.blocks, ...q.body.inbound.dropped, ...q.body.inbound.unknown]).not.toContain("mid_conv_system");
      expect(JSON.stringify(q.body.messages)).not.toContain(EFFORT_LINE);
    }
    // what upstream asked for, as the transcript records it (the main loop's requests only)
    const asked = transcriptEntries(home).filter((e) => e.type === "api-request" && e.params?.model === "fake-sol").map((e) => e.params);
    expect(asked.map((p) => p.output_config?.effort)).toEqual(["low", "low"]);
    for (const p of asked) expect(p.betas).not.toContain("per-turn-control-2026-07-01");
  }, 60000);

  // Runs last: every step record the router cases above wrote.
  test.skipIf(!PYTE)("the router log: every step record names its provider, and no registry step logs a line", () => {
    expect(new Set(steps.map((s) => s.provider))).toEqual(new Set(["fake", "openai", "anthropic"]));
    for (const s of steps) expect(["anthropic", "openai", "google", "fake"]).toContain(s.provider);
    expect(steps.filter((s) => s.provider !== "anthropic" && s.line !== false)).toEqual([]);
    expect(steps.filter((s) => s.provider === "anthropic" && s.line === true).length).toBeGreaterThan(0);
  });
});
