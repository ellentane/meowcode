// Asking a model from the pipeline: `claude -p` in an empty directory, no tools, the prompt on
// stdin, the answer as structured output. Answers are cached by the prompt's hash, so asking the
// same thing again (another run, another session) costs nothing.
//
//   askClaude(prompt, {model, schema, ...})          {answer, cost}
//   cachedAsk(prompt, {model, schema, dir, ...})     {answer, cost, cached}
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const TIMEOUT = 120_000;

// `check(answer)` says whether an answer is usable; a run that gives none throws with the
// model's last line of output
export async function askClaude(prompt, { model, schema, dir, effort = "low", timeout = TIMEOUT, check = (a) => a != null }) {
  const jail = path.join(dir, "jail");
  fs.mkdirSync(jail, { recursive: true });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  if (!Bun.which("claude")) throw new Error("the claude command isn't installed");
  const proc = Bun.spawn(["claude", "-p", "--model", model, "--effort", effort, "--tools", "", "--output-format", "json",
    "--json-schema", JSON.stringify(schema)], { cwd: jail, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeout);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let j = null;
  try { j = JSON.parse(out); } catch {}
  const answer = j && !j.is_error ? j.structured_output : null;
  if (!check(answer)) throw new Error((j?.result ?? (err || out || "no answer")).trim().split("\n").pop().slice(0, 200));
  return { answer, cost: j.total_cost_usd ?? 0 };
}

export const promptHash = (model, prompt) => crypto.createHash("sha256").update(model + "\0" + prompt).digest("hex");

// The cache key of a cachedAsk: the prompt and everything else that shapes the answer (the
// schema, the effort), so changing either asks again. promptHash stays as the notes keep it.
export const askHash = (model, prompt, { schema, effort = "low" } = {}) =>
  crypto.createHash("sha256").update(model + "\0" + prompt + "\0" + JSON.stringify(schema ?? null) + "\0" + effort).digest("hex");

// `ask` stands in for askClaude (tests); the answer is kept in `dir`/answers/<hash>.json. Only an
// answer that passes `check` is kept, and a kept one that doesn't (hand-edited, from an older
// check) is asked again.
export async function cachedAsk(prompt, { model, dir, ask = askClaude, check = (a) => a != null, ...opts }) {
  const file = path.join(dir, "answers", `${askHash(model, prompt, opts).slice(0, 16)}.json`);
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (check(c.answer)) return { answer: c.answer, cost: c.cost ?? 0, cached: true };
  } catch {}
  const { answer, cost = 0 } = await ask(prompt, { model, dir, check, ...opts });
  if (!check(answer)) throw new Error("the answer didn't pass its check");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ answer, cost, model, at: new Date().toISOString() }) + "\n");
  return { answer, cost, cached: false };
}
