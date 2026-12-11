// repair: a release that moved what a patch anchors on is fixed the way it is fixed by hand.
//
// When customize fails, a headless agent (the installed build, which still works) gets the
// failure, the new upstream tree and how to diff it against the last release, and changes
// customize/ until customize passes. Then the pipeline's own gates decide: customize, build,
// verify and the drill must pass on the changed customize/, and a second agent, which did not
// write the fix, reviews it against each patch's intent. Only then is it committed, by the
// pipeline in the repo's commit style (never by an agent), and the update goes on to install.
// A gate that fails sends its failure back for one more attempt. Anything short of a commit puts
// customize/ back as it was, saves the attempt as a diff in the store and stops the update with
// the original failure, as before.
//
// No repair when customize/, tools/ or test/ has uncommitted changes: the fix is committed with
// everything under customize/, and a gate that passes on an edit in progress proves nothing.
//
//   MEOWCODE_REPAIR=off        a failed customize stops the update, as before
//   MEOWCODE_REPAIR_MODEL      the agents' model (default claude-opus-5-5)
//   MEOWCODE_REPAIR_BUDGET     the most one agent run may spend, in USD (default 15)
//   MEOWCODE_REPAIR_AGENT      the agent command (default meowcode-current; tests pass a fake)
import fs from "node:fs";
import path from "node:path";
import { REPO, log } from "../lib/run.js";
import { HOME, CURRENT, at } from "../lib/store.js";

const ATTEMPTS = 2;
const AGENT_TIMEOUT_MS = 45 * 60_000;
// what must be committed before a repair; what the fix may change
const CLEAN = ["customize", "tools", "test"];
const SCOPE = "customize/";

const FIX_SCHEMA = {
  type: "object",
  properties: {
    fixed: { type: "boolean" },
    subject: { type: "string" },
    body: { type: "string" },
    summary: { type: "string" },
  },
  required: ["fixed", "subject", "body", "summary"],
};
const REVIEW_SCHEMA = {
  type: "object",
  properties: { approve: { type: "boolean" }, reason: { type: "string" } },
  required: ["approve", "reason"],
};

const gitIn = (repo, args, opts = {}) => {
  const r = Bun.spawnSync(["git", "-C", repo, ...args], { stdin: opts.input ? new Blob([opts.input]) : "ignore", stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0 && !opts.allowFail) throw new Error(`git ${args[0]} failed: ${r.stderr.toString().trim().slice(-300)}`);
  return r.stdout.toString();
};

// whether a failed build is one repair may take on: a customize failure, not one in the overlay
// (lib/overlay.js), which repair never edits
export const repairable = (e) => e?.stage === "customize" && e.overlay !== true;

// why a repair can't run here, or null
export function cannotRepair(repo = REPO) {
  if (process.env.MEOWCODE_REPAIR === "off") return "MEOWCODE_REPAIR=off";
  if (!gitIn(repo, ["symbolic-ref", "-q", "HEAD"], { allowFail: true }).trim()) return "the repo is not on a branch";
  const dirty = gitIn(repo, ["status", "--porcelain", "--", ...CLEAN]).split("\n").filter(Boolean);
  if (dirty.length) return `uncommitted changes in ${[...new Set(dirty.map((l) => l.slice(3).split("/")[0]))].join(", ")}`;
  return null;
}

// every path `git status` reports, untracked files one by one
export const changedPaths = (repo = REPO) =>
  gitIn(repo, ["status", "--porcelain", "-uall"]).split("\n").filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ""));

// the patch ids the failure names (`patch <id>: ...` lines of customize's gate)
export const failingPatches = (failure) => [...new Set([...failure.matchAll(/^\s*patch ([\w-]+):/gm)].map((m) => m[1]))];

// the agent's commit message, held to the repo's style (lowercase, names too); a subject that
// misses it otherwise is replaced
export function commitMessage({ subject, body }, { version, ids }) {
  let s = String(subject ?? "").trim().toLowerCase();
  const ok = /^fix\(customize\): [^\n]+$/.test(s) && !s.endsWith(".") && s.length <= 72 && s.length >= 30;
  if (!ok) {
    log(`repair: subject out of style, replaced: ${JSON.stringify(subject)}`);
    s = `fix(customize): follow upstream ${version} in ${ids.join(" and ")}`;
    if (!ids.length || s.length > 72) s = `fix(customize): follow upstream ${version} in ${ids.length || "the"} patch${ids.length === 1 ? "" : "es"}`;
  }
  const text = String(body ?? "").replace(/\s+/g, " ").trim();
  return text ? `${s}\n\n${wrap(text, 72)}\n` : `${s}\n`;
}

function wrap(text, width) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join("\n");
}

// customize/ as the last commit has it
export function restore(repo = REPO) {
  gitIn(repo, ["checkout", "-q", "HEAD", "--", SCOPE]);
  gitIn(repo, ["clean", "-fdq", "--", SCOPE]);
}

// the attempt as one diff: changed files and new ones
export function attemptDiff(repo = REPO) {
  let diff = gitIn(repo, ["diff", "HEAD", "--", SCOPE]);
  for (const f of gitIn(repo, ["ls-files", "-o", "--exclude-standard", "--", SCOPE]).split("\n").filter(Boolean))
    diff += gitIn(repo, ["diff", "--no-index", "--", "/dev/null", f], { allowFail: true });
  return diff;
}

export function commitRepair(message, repo = REPO) {
  gitIn(repo, ["add", "-A", "--", SCOPE]);
  gitIn(repo, ["commit", "-q", "-F", "-"], { input: message });
  return gitIn(repo, ["rev-parse", "HEAD"]).trim();
}

// one headless run: the answer it gave as structured output, what it cost, its session (to resume it)
async function runAgent({ prompt, tools, schema, cwd, addDirs = [], tag }) {
  const cmd = process.env.MEOWCODE_REPAIR_AGENT ?? CURRENT;
  const args = ["-p", "--model", process.env.MEOWCODE_REPAIR_MODEL ?? "claude-opus-5-5", "--effort", "high",
    "--tools", tools.join(","), "--dangerously-skip-permissions", "--output-format", "json", "--json-schema", JSON.stringify(schema),
    "--max-budget-usd", process.env.MEOWCODE_REPAIR_BUDGET ?? "15", ...addDirs.flatMap((d) => ["--add-dir", d])];
  const env = { ...process.env, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? path.join(HOME, "config") };
  const proc = Bun.spawn([cmd, ...args], { cwd, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), AGENT_TIMEOUT_MS);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  let j = null;
  try { j = JSON.parse(out); } catch {}
  const answer = j && !j.is_error ? j.structured_output ?? null : null;
  const r = { answer, cost: j?.total_cost_usd ?? 0, session: j?.session_id, error: answer ? null : (j?.result ?? (err || out).trim().slice(-400)) };
  log(`repair: ${tag} ${answer ? "answered" : `failed: ${r.error}`}${r.session ? ` (session ${r.session})` : ""}, $${r.cost.toFixed(2)}`);
  return r;
}

const upstreamDiff = (named, repo) => {
  const rel = (() => { try { return JSON.parse(fs.readFileSync(path.join(named.dir, ".release.json"), "utf8")); } catch { return {}; } })();
  const from = rel.sources?.[0] ?? `${named.commit}~1`;
  return `git -C ${repo} diff ${from} ${named.commit} -- src/<file>`;
};

export function fixPrompt({ version, failure, named, scratch, previous, repo }) {
  return `Meowcode's update to upstream ${version} stopped at customize. This is what customize reported:

${failure}

Fix it the way it is fixed by hand: find what upstream changed under each failing anchor, change the patch to follow it, and rerun customize until every patch passes.

- The repo is ${repo}. Read README.md first ("Changing the fork" and "Writing a patch"): each patch in customize/patches/NN-<id>.js has apply(tree), which changes the tree, and assert(tree), which proves the change is there. Patch ids in the report map to those files.
- Upstream's new release, named but not customized, is ${named.dir}. Treat it as read-only. The upstream branch commits each release as src/, so this shows what changed in a file since the last release: ${upstreamDiff(named, repo)}
- Check your fix with: bun tools/fork/stages/customize.js ${named.dir} ${scratch}/src
  It prints a check or a cross for every patch and must end with "customize: N patches applied, brand clean".
${previous ? `\nAn earlier attempt passed customize, but a later gate stopped it. Fix this too:\n\n${previous}\n` : ""}
Rules:
- Change only files under customize/. Don't touch tools/, test/ or src/. Don't run git commands that change anything (commit, checkout, stash, reset, clean): the pipeline commits your fix after build, verify and a review pass.
- Keep what every patch does. When upstream renamed, moved or reworded what a patch anchors on, anchor on the new form, still on what upstream keeps (literals, property keys, structure) rather than minified names. When upstream added an argument or a field, keep it in what the patch writes. When upstream dropped text a patch removes, make that one removal conditional, and keep the assert proving the text is absent.
- Never loosen an assert beyond what upstream's change requires, never delete or disable a patch, never make one skip itself.
- If a patch's purpose can't be served any more (upstream removed what it changes), don't force it: answer fixed: false and say why in summary.
- Match the surrounding code, and keep each patch's header comment true to what it anchors on.

Answer with:
- fixed: whether customize now passes with every patch.
- subject: the commit subject, "fix(customize): " and then what the change does in plain words. All lowercase, imperative, no final period, 50 to 70 characters.
- body: one paragraph of plain sentences saying what upstream changed and what the patches do now. No lists, no headings, no trailers, no attribution.
- summary: two or three sentences for the update log.`;
}

export function reviewPrompt({ version, failure, named, diff, repo }) {
  return `An agent changed the fork's patches so that Meowcode's update to upstream ${version} gets past customize. Review the change before it is committed and installed. Read only; change nothing.

What customize reported before the change:

${failure}

The change (customize/ in ${repo}):

${diff}

Upstream's new release is ${named.dir}; what changed in a file since the last release: ${upstreamDiff(named, repo)}
The fork's rules for patches are in ${repo}/README.md ("Writing a patch").

Approve only if all of these hold:
- every change follows a real change in upstream's code (check the upstream diff for each);
- every patch still does all it did before: nothing it changed is now left unchanged, unless upstream itself no longer has it;
- no assert is loosened beyond what upstream's change requires, and no patch is deleted, disabled or made to skip itself;
- anchors still name what upstream keeps (literals, keys, structure) rather than minified names, and the header comments are still true.

Answer with approve, and reason: one to three sentences, naming the patch and line for any problem.`;
}

// After customize failed with `failure`: fix, gate (`gate()` throws on any failure, returns what
// produce returns), review, commit. Returns gate()'s result with what was repaired.
export async function repair({ version, named, failure, gate, onStage = () => {}, repo = REPO }) {
  const why = cannotRepair(repo);
  if (why) { log(`repair: not attempted (${why})`); throw new Error(failure); }
  const ids = failingPatches(failure);
  const before = new Set(changedPaths(repo));
  const scratch = at("work", `repair-${version}`);
  let previous = null, reason = "", cost = 0;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    onStage("repair");
    log(`repair: attempt ${attempt}/${ATTEMPTS} for ${ids.join(", ") || "customize"}`);
    fs.rmSync(scratch, { recursive: true, force: true });
    fs.mkdirSync(scratch, { recursive: true });
    const fix = await runAgent({ prompt: fixPrompt({ version, failure, named, scratch, previous, repo }), tools: ["Read", "Edit", "Write", "Grep", "Glob", "Bash"],
      schema: FIX_SCHEMA, cwd: repo, addDirs: [named.dir, scratch], tag: `fix ${attempt}` });
    cost += fix.cost;
    if (!fix.answer?.fixed) { reason = fix.answer?.summary || fix.error || "the agent did not fix it"; break; }
    const outside = changedPaths(repo).filter((p) => !before.has(p) && !p.startsWith(SCOPE));
    if (outside.length) { reason = `the fix changed files outside customize/: ${outside.join(", ")}`; break; }
    if (!changedPaths(repo).some((p) => p.startsWith(SCOPE))) { reason = "the agent reported a fix but changed nothing"; break; }
    log(`repair: ${fix.answer.summary}`);
    let result;
    try { result = await gate(); }
    catch (e) { previous = e.message; reason = `a gate failed after the fix: ${e.message.split("\n")[0]}`; continue; }
    onStage("repair");
    const diff = attemptDiff(repo);
    const snapshot = diff;
    const review = await runAgent({ prompt: reviewPrompt({ version, failure, named, diff, repo }), tools: ["Read", "Grep", "Glob", "Bash"],
      schema: REVIEW_SCHEMA, cwd: repo, addDirs: [named.dir], tag: "review" });
    cost += review.cost;
    if (attemptDiff(repo) !== snapshot) { reason = "the review changed the fix"; break; }
    if (!review.answer?.approve) { previous = `The review rejected the fix: ${review.answer?.reason ?? review.error}`; reason = previous; continue; }
    const commit = commitRepair(commitMessage(fix.answer, { version, ids }), repo);
    log(`repair: committed ${commit.slice(0, 10)} (${ids.join(", ")}), $${cost.toFixed(2)} in all`);
    return { ...result, repaired: { commit, patches: ids, summary: fix.answer.summary, cost } };
  }
  const saved = at("repairs", `${version}-${new Date().toISOString().replace(/[:.]/g, "-")}.diff`);
  const diff = attemptDiff(repo);
  if (diff) { fs.mkdirSync(path.dirname(saved), { recursive: true }); fs.writeFileSync(saved, diff); }
  restore(repo);
  log(`repair: gave up: ${reason}`);
  throw new Error(`${failure}\nrepair failed: ${reason}${diff ? ` (attempt saved: ${saved})` : ""}`);
}
