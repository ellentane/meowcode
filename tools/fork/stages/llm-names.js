// `bun fork names`: name what carry-over left unnamed, then rebuild.
//
// Carry-over is deterministic, so rerunning the release's own carry (same version, same source
// commits, recorded in its .release.json) reproduces exactly the bindings it could not name;
// this run adds name.js for those, commits the result as the branch's next commit, and installs
// a build of it. LLM answers are cached in the store, so an interrupted run resumes for free.
// Exits non-zero, committing nothing, if a window failed (a rerun retries it) or if more than 2%
// of what carry-over left is still unnamed (something is wrong); a few the model gave no usable
// name for, even when asked again, keep their minified names and are counted in the commit. It
// holds the run
// lock like an update (the statusline shows it) and commits only onto the head it named: a
// release carried in the meantime makes it obsolete, not a commit on top of the newer tree.
//
//   bun fork names [--model claude:claude-haiku-5-5] [--from <commit>,<commit>]
import fs from "node:fs";
import path from "node:path";
import { git, log, readJSON, sh, REPO } from "../lib/run.js";
import { at } from "../lib/store.js";
import { commitDir } from "../lib/git.js";
import { claimRun, releaseRun, updateState } from "../lib/state.js";
import { carry, commitTree, pristine, indexOf, adopt } from "./names.js";

const BRANCH = "upstream";
const opt = (args, k) => { const i = args.indexOf(`--${k}`); return i < 0 ? null : args[i + 1]; };

// bindings the names files leave without a name (the idx of the pristine tree lists them all);
// modules with a direct eval are skipped: their bindings can never be renamed
async function unnamed(version, work) {
  const tree = await pristine(version), idx = await indexOf(tree);
  let n = 0;
  const walk = (d, rel = "") => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { walk(path.join(d, e.name), r); continue; }
      if (!e.name.endsWith(".json") || e.name === ".complete") continue;
      const x = readJSON(path.join(d, e.name));
      if (!x?.binds || /\beval\(/.test(fs.readFileSync(path.join(tree, x.rel), "utf8"))) continue;
      const names = readJSON(path.join(work, "names", x.rel.replaceAll("/", "__") + ".json"), { top: {}, locals: {} });
      for (const [key, name, kind, top] of x.binds) {
        if (kind === "module") continue;
        if (top ? !names.top?.[name] : !names.locals?.[String(key)]) n++;
      }
    }
  };
  walk(idx);
  return n;
}

export async function nameRest(args) {
  const model = opt(args, "model") ?? process.env.MEOWCODE_NAMES_MODEL ?? "claude:claude-haiku-5-5";
  claimRun({ label: "names", stage: "names", step: 1, of: 2 });
  const headSha = git(["rev-parse", BRANCH]);
  const head = await commitTree(headSha);
  const rel = readJSON(path.join(head, ".release.json"), {});
  const version = rel.version;
  const from = (opt(args, "from")?.split(",") ?? rel.sources ?? []).filter(Boolean);
  if (!version || !from.length) throw new Error(`${BRANCH} head doesn't record the commits it was carried from; pass --from <commit>[,<commit>]`);
  updateState((s) => ({ run: { ...s.run, label: `names ${version}`, stageAt: new Date().toISOString() } }));
  const out = at("trees", version, `named-llm-${Date.now()}`);
  let named = null;
  try {
    const sources = [];
    for (const c of from) sources.push(await commitTree(c));
    await carry(version, sources, { out, llm: { model } });
    const left = await unnamed(version, `${out}.meta`);
    const asked = readJSON(path.join(`${out}.meta`, "transfer.json"), {}).unmapped ?? 0;
    if (left > Math.max(20, asked * 0.02)) throw new Error(`${left} of ${asked} binding(s) still unnamed; rerun to retry, answers so far are cached`);
    if (left) log(`${left} of ${asked} binding(s) got no usable name from the model and keep their minified names`);
    fs.writeFileSync(path.join(out, ".release.json"), JSON.stringify({ ...rel, sources: from, named: { model, at: new Date().toISOString() } }) + "\n");
    const commit = commitDir(out, { branch: BRANCH, parent: headSha, message: `upstream ${version}: name the bindings carry-over left unnamed (${model})${left ? `; ${left} of ${asked} kept their minified names` : ""}` });
    log(`${BRANCH} ${version} named: ${commit.slice(0, 10)}`);
    named = adopt(out, commit);
  } finally {
    if (!named) { fs.rmSync(`${out}.meta`, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
  }
  // the next release is matched against this tree: index it now, at this pass's idle priority,
  // instead of during that update
  await indexOf(named);
  releaseRun();
  // the new names change the build; install it like any update
  const r = sh("bun", [path.join(REPO, "tools/fork/cli.js"), "update", version, "--notify"], { inherit: true, allowFail: true });
  if (r.status !== 0) throw new Error("named, but the rebuild failed; see `bun fork status`");
}
