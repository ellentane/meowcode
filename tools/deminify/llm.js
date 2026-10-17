// agy (Antigravity CLI) driver: one structured-output call per request.
//
// agy runs headless inside an empty jail directory with --sandbox and no
// --add-dir, so the only thing it sees is the prompt. Results are cached by
// a hash of (model, schema, prompt): reruns and resumes cost nothing.
// Concurrency adapts: a call that comes back 429 without output lowers the
// limit, a run of successes raises it again.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { WORK } from "./lib.js";

const JAIL = path.join(WORK, "jail");
// Private HOME for agy: its settings turn off auto-approved tools and access
// outside the (empty) jail; the OAuth token is a symlink to the real one.
const AGY_HOME = path.join(WORK, "agyhome");
const NO_TOOLS = "Do not call any tools: answer directly from the text below, in one response.\n\n";
// DEMINIFY_LLM_CACHE keeps answers across runs (tools/fork puts it in its store): a rerun pays nothing
const CACHE = process.env.DEMINIFY_LLM_CACHE ?? path.join(WORK, "cache");
const LOG = path.join(WORK, "llm-log.jsonl");
fs.mkdirSync(JAIL, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });

const MAX_ARG = 120_000; // Linux MAX_ARG_STRLEN is 128 KiB per argument

export const stats = { calls: 0, cached: 0, failed: 0, retries: 0, inTok: 0, outTok: 0, limit: 12, active: 0 };
let maxLimit = 20;
let okStreak = 0;
const waiters = [];

export function setConcurrency(n, max = n) { stats.limit = n; maxLimit = max; }

async function acquire() {
  while (stats.active >= stats.limit) await new Promise((r) => waiters.push(r));
  stats.active++;
}
function release() {
  stats.active--;
  // wake everyone; acquire() re-checks the (possibly changed) limit
  for (const w of waiters.splice(0)) w();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runAgy(args, timeoutMs) {
  return new Promise((resolve) => {
    const proc = Bun.spawn(["agy", ...args], { cwd: JAIL, env: { ...process.env, HOME: AGY_HOME }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(([out, err, code]) => {
      clearTimeout(timer);
      resolve({ out, err, code });
    });
  });
}

// Codex CLI backend (model "codex:<slug>"): prompt on stdin, answer written
// by --output-schema / -o. Runs with the user's normal CODEX_HOME (auth tokens
// rotate, so a private copy would log the user out) but --ignore-user-config,
// --ephemeral, a read-only sandbox, and the empty jail as working root.
let codexSeq = 0;
async function runCodex(slug, prompt, schemaStr, timeoutMs) {
  const id = `${process.pid}-${codexSeq++}`;
  const schemaFile = path.join(JAIL, `schema-${id}.json`);
  const outFile = path.join(JAIL, `out-${id}.json`);
  fs.writeFileSync(schemaFile, schemaStr);
  const proc = Bun.spawn(["codex", "exec", "-m", slug, "-c", 'model_reasoning_effort="low"', "--ignore-user-config",
    "--ephemeral", "--skip-git-repo-check", "-s", "read-only", "-C", JAIL, "--output-schema", schemaFile,
    "--json", "-o", outFile, "-"], { cwd: JAIL, stdin: new Blob([NO_TOOLS_CODEX + prompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let answer = null, usage = null, tools = 0, errMsg = null;
  try { answer = JSON.parse(fs.readFileSync(outFile, "utf8")); } catch {}
  for (const line of out.split("\n")) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === "turn.completed") usage = ev.usage;
      if (ev.type === "item.completed" && ev.item?.type && ev.item.type !== "agent_message" && ev.item.type !== "reasoning") tools++;
      if (ev.type === "error" || ev.type === "turn.failed") errMsg = JSON.stringify(ev.error ?? ev.message ?? ev).slice(0, 300);
    } catch {}
  }
  fs.rmSync(schemaFile, { force: true });
  fs.rmSync(outFile, { force: true });
  return { answer, usage, tools, err: answer ? null : (errMsg ?? (err || out).slice(-300) ?? `exit ${code}`) };
}
const NO_TOOLS_CODEX = "Do not run any commands or use any tools: answer directly from the text below, in one response.\n\n";

// OpenCode backend (model "opencode:<provider/model>", e.g. Zen free models):
// stock `opencode run --agent plan` (Zen's free tier only answers OpenCode's
// own agents), prompt on stdin, empty jail dir; no structured-output flag, so
// the schema goes into the prompt and the JSON is parsed out of the text.
const JAIL_OC = path.join(WORK, "jail-oc");
fs.mkdirSync(JAIL_OC, { recursive: true });
function extractJSON(text) {
  const t = text.replace(/^```(?:json)?\s*|\s*```\s*$/g, "");
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch {} }
  return null;
}
async function runOpencode(slug, prompt, schemaStr, timeoutMs) {
  const full = NO_TOOLS_CODEX + prompt + `\n\nRespond with only one JSON object matching this JSON Schema, no prose and no code fences:\n${schemaStr}`;
  const proc = Bun.spawn(["opencode", "run", "--agent", "plan", "-m", slug, "--format", "json", "--dir", JAIL_OC],
    { cwd: JAIL_OC, stdin: new Blob([full]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let text = "", usage = { input_tokens: 0, output_tokens: 0 }, tools = 0, errMsg = null;
  for (const line of out.split("\n")) {
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === "text") text += ev.part?.text ?? "";
    if (ev.part?.type === "tool") tools++;
    if (ev.type === "step_finish") { usage.input_tokens += ev.part?.tokens?.input ?? 0; usage.output_tokens += ev.part?.tokens?.output ?? 0; }
    if (ev.type === "error") errMsg = ev.error?.data?.message ?? JSON.stringify(ev.error).slice(0, 300);
  }
  const answer = text ? extractJSON(text) : null;
  return { answer, usage, tools, err: answer ? null : (errMsg ?? (text ? "unparseable: " + text.slice(0, 150) : (err || out).slice(-300))) };
}

// Claude Code backend (model "claude:<model>", e.g. claude:claude-haiku-5-5):
// `claude -p` with no tools, low effort, prompt on stdin, --json-schema.
async function runClaude(model, prompt, schemaStr, timeoutMs) {
  const proc = Bun.spawn(["claude", "-p", "--model", model, "--effort", "low", "--tools", "", "--output-format", "json",
    "--json-schema", schemaStr], { cwd: JAIL_OC, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let j = null;
  try { j = JSON.parse(out); } catch {}
  const answer = j && !j.is_error ? j.structured_output ?? null : null;
  const usage = j?.usage && { input_tokens: (j.usage.input_tokens ?? 0) + (j.usage.cache_read_input_tokens ?? 0), output_tokens: j.usage.output_tokens };
  return { answer, usage, tools: 0, cost: j?.total_cost_usd ?? 0, err: answer ? null : (j?.result ?? (err || out).slice(-300)) };
}

// Model "fake:<anything>": no model at all. Every TARGETS id gets a name hashed from the prompt,
// so the same prompt always gets the same names: for checking that a naming run is reproducible
// (two runs, same tree) without paying for one. Answers take a random 0-3 s, as real ones take
// varying time (longer than building a module's model), or a run would not show what depends
// on which answer comes first.
// Nothing is cached.
function fakeAnswer(prompt) {
  const ids = [...prompt.matchAll(/^(_\$\d+): /gm)].map((m) => m[1]);
  return { names: ids.map((id) => ({ id, name: "n" + crypto.createHash("sha1").update(prompt + "\0" + id).digest("hex").slice(0, 10) })) };
}

// ask({ prompt, schema, model, validate? }) -> structured_output
// `validate(out)` may throw to reject an answer (counts as a retryable failure).
export async function ask({ prompt, schema, model, validate, tag = "", acceptPartial = false }) {
  if (model.startsWith("fake:")) { stats.calls++; await sleep(Math.random() * 3000); return fakeAnswer(prompt); }
  const codex = model.startsWith("codex:") || model.startsWith("opencode:") || model.startsWith("claude:");
  if (!codex && Buffer.byteLength(prompt) > MAX_ARG) throw new Error(`prompt too large (${Buffer.byteLength(prompt)} bytes)`);
  const schemaStr = JSON.stringify(schema);
  const h = crypto.createHash("sha256").update(model + "\0" + schemaStr + "\0" + prompt).digest("hex");
  const cfile = path.join(CACHE, h.slice(0, 2), h + ".json");
  try {
    const hit = JSON.parse(fs.readFileSync(cfile, "utf8"));
    // A cached answer that fails validation was taken as partial (nothing else is cached), so
    // where partial answers are allowed it is taken again: asking anew would get a different
    // answer, which changes the names other modules' prompts show, and a rerun would pay for all
    // of those instead of replaying the cache.
    try { validate?.(hit.out); } catch (e) { if (!acceptPartial) throw e; }
    stats.cached++;
    return hit.out;
  } catch {}

  const args = ["-p", NO_TOOLS + prompt, "--model", model, "--output-format", "json", "--json-schema", schemaStr,
    "--disable-slash-commands", "--sandbox", "--print-timeout", "420s"];
  let lastErr = "";
  for (let attempt = 0; attempt < 12; attempt++) {
    await acquire();
    const t0 = Date.now();
    let res;
    let j = null;
    try {
      if (codex) {
        const r = model.startsWith("opencode:") ? await runOpencode(model.slice(9), prompt, schemaStr, 600_000)
          : model.startsWith("claude:") ? await runClaude(model.slice(7), prompt, schemaStr, 600_000)
          : await runCodex(model.slice(6), prompt, schemaStr, 600_000);
        stats.cost = (stats.cost ?? 0) + (r.cost ?? 0);
        j = { structured_output: r.answer, error: r.err, status: r.answer ? "SUCCESS" : "ERROR", num_turns: r.tools,
          usage: r.usage && { input_tokens: r.usage.input_tokens, output_tokens: r.usage.output_tokens } };
        res = { out: "", err: r.err ?? "" };
      } else {
        res = await runAgy(args, 480_000);
      }
    } finally { release(); }
    stats.calls++;
    if (!codex) { try { j = JSON.parse(res.out); } catch {} }
    const out = j?.structured_output;
    let bad = null;
    if (out && typeof out === "object") {
      try { validate?.(out); } catch (e) { bad = "invalid: " + e.message; }
      // after a few rejected answers, take what is usable rather than fail the whole job
      if (bad && attempt >= 2 && acceptPartial) bad = null;
    } else {
      bad = j?.error ?? (res.err || res.out).slice(0, 300) ?? "no output";
    }
    fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), tag, model, attempt, ms: Date.now() - t0,
      status: j?.status, turns: j?.num_turns, ok: !bad, err: bad?.slice(0, 200), in: j?.usage?.input_tokens, out: j?.usage?.output_tokens }) + "\n");
    if (!bad) {
      stats.inTok += j.usage?.input_tokens ?? 0;
      stats.outTok += j.usage?.output_tokens ?? 0;
      if (++okStreak >= 15 && stats.limit < maxLimit) { stats.limit++; okStreak = 0; }
      fs.mkdirSync(path.dirname(cfile), { recursive: true });
      fs.writeFileSync(cfile, JSON.stringify({ model, tag, out }));
      return out;
    }
    lastErr = bad;
    stats.retries++;
    okStreak = 0;
    if (/429|RESOURCE_EXHAUSTED|capacity|quota|usage limit|rate limit|too many requests/i.test(bad)) {
      stats.limit = Math.max(2, stats.limit - 2);
      await sleep(Math.min(900_000, 5_000 * 2 ** attempt) + Math.random() * 3_000);
    } else {
      await sleep(2_000 + Math.random() * 2_000);
    }
  }
  stats.failed++;
  throw new Error(`agy failed after retries: ${lastErr}`);
}
