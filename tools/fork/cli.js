// bun fork <command>: the fork's whole update pipeline.
//
//   status                 installed build, latest release, what is running
//   latest [--notes]       check the newest release (a few bytes); --notes also readies its notes
//   notes [<from> <to>]    what changed upstream since the installed release (--json for /update)
//   skip <version>         don't offer this release again (the statusline stops showing it)
//   update [<version>]     fetch -> names (-> guide) -> customize (-> repair) -> build -> verify -> install
//   build                  customize + build + verify the current upstream tree, then drill; no install
//   drill                  move every file the fork touches; it must still customize, build, start
//   rollback               back to the previous build (instant)
//   dev [args...]          generate src/ and run it from source
//   diff                   edits in src/ that the pipeline would not reproduce
//   names                  name what carry-over left unnamed (LLM, background; slow)
//   names <version>        only the names stage of an update: the named tree, on the upstream branch
//   names --export-map <v> [--from <ref>]  write tools/fork/names-maps/<v>.json from the named tree
//   guide                  regenerate the subagent guide's model entries and the gpt and gemini docs facts from the docs
//   gc [--apply]           list (or delete) store data nothing needs anymore
//   doctor                 launcher, updater, store health
//   smoke providers        by hand: live GPT and Gemini checks (--provider openai|google, --bin <path>): tool turn, image, resume,
//                          compaction, and the cache parity with Codex and with agy
//
// One update runs at a time (a lock); progress goes to state.json for /update and the statusline.
import fs from "node:fs";
import path from "node:path";
import { REPO, DEMINIFY, sh, git, log, readJSON, writeJSON } from "./lib/run.js";
import { STORE, HOME, CURRENT, at } from "./lib/store.js";
import { suiteHash, reuseDecision } from "./lib/suite.js";
import { describeOverlay } from "./lib/overlay.js";
import { forkHash } from "./lib/build-id.js";
import { readState, updateState, claimRun, releaseRun } from "./lib/state.js";
import { commitDir, show } from "./lib/git.js";
import { latest, fetchRelease } from "./stages/fetch.js";
import { carry, commitTree, adopt } from "./stages/names.js";
import { hasMap, mapFile, fromMap, exportMap } from "./stages/names-map.js";
import { customizeApart, checkTree } from "./stages/customize.js";
import { build } from "./stages/build.js";
import { verify } from "./stages/verify.js";
import { repair, repairable } from "./stages/repair.js";
import { install, rollback, buildBin, prune } from "./stages/install.js";
import { normalize, BUNFS } from "./stages/normalize.js";
import { releaseNotes, formatNotes } from "./stages/notes.js";
import { releaseModelsIn } from "./stages/guide.js";
import { SOURCES as GUIDE_SOURCES, guidesForUpdate, settleGuides, refreshGuides } from "./stages/guides.js";

const BRANCH = "upstream";
const SRC = path.join(REPO, "src");
const STAGES = ["fetch", "names", "customize", "build", "verify", "install"];
const cmp = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };

// ---- identity -------------------------------------------------------------------
// (the build id's hash: lib/build-id.js)
// the release a named tree holds
function treeVersion(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, ".release.json"), "utf8")).version; } catch {}
  return /\/\/ Version: (\d+\.\d+\.\d+)/.exec(fs.readFileSync(path.join(dir, "cli"), "utf8"))?.[1];
}

// ---- progress ---------------------------------------------------------------------
// a repair runs as part of customize (stages/repair.js), and the bar keeps its six steps
const STEP_OF = { repair: "customize" };
function stage(name, label) {
  const step = STAGES.indexOf(STEP_OF[name] ?? name) + 1;
  updateState((s) => ({ run: { ...(s.run ?? {}), pid: process.pid, label, stage: name, step, of: STAGES.length, stageAt: new Date().toISOString() } }));
  log(`── ${step}/${STAGES.length} ${name}`);
}

function lockRun(label, opts) {
  claimRun({ label }, opts);
  updateState({ repo: REPO });
}

// Hyprland draws its own popups (works without a notification daemon); elsewhere notify-send.
function notify(title, body, urgent = false) {
  const h = sh("hyprctl", ["-i", "0", "notify", urgent ? "3" : "5", urgent ? "30000" : "15000", "rgb(e270d6)", `${title}: ${body}`], { allowFail: true, timeout: 10_000 });
  if (h.status !== 0 || !/^ok/.test(h.stdout)) sh("notify-send", ["-a", "Meowcode", "-u", urgent ? "critical" : "normal", title, body], { allowFail: true, timeout: 10_000 });
}

// ---- src/ (generated) ---------------------------------------------------------------
// src/ is the readable copy of what the installed build was made from. Anything edited there that
// generation does not reproduce is saved as a diff before src/ is replaced: never lost, never
// blocking. Make it permanent by moving it into customize/.
function driftDiff() {
  const last = at("src-last");
  if (!fs.existsSync(last) || !fs.existsSync(SRC)) return "";
  const r = sh("diff", ["-ruN", "--exclude=node_modules", last, SRC], { allowFail: true, cwd: REPO });
  return r.status === 1 ? r.stdout.replaceAll(last, "a/src").replaceAll(SRC, "b/src") : "";
}

function copyTree(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  if (sh("cp", ["-a", "--reflink=auto", from, to], { allowFail: true }).status !== 0) fs.cpSync(from, to, { recursive: true });
}

function syncSrc(tree) {
  const drift = driftDiff();
  let saved = null;
  if (drift) {
    saved = at("drift", `${new Date().toISOString().replace(/[:.]/g, "-")}.diff`);
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.writeFileSync(saved, drift);
    log(`src/ had edits generation doesn't reproduce: saved to ${saved}`);
  }
  const next = `${SRC}.next`, old = `${SRC}.old`;
  copyTree(tree, next);
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(SRC)) fs.renameSync(SRC, old);
  fs.renameSync(next, SRC);
  fs.rmSync(old, { recursive: true, force: true });
  copyTree(tree, at("src-last"));
  return saved;
}

// ---- pipeline -------------------------------------------------------------------------
// The named tree for `version`, committed on the local upstream branch:
//   1. the branch head, if it already holds that release;
//   2. else the committed names map's replay (tools/fork/names-maps/<v>.json), as the branch's
//      next commit, or its first one in a clone that has no branch (the branch is never
//      published, the map is);
//   3. else carried from the branch head (names from the previous release, no model).
// The branch wins over the map: the map is exported from it (`bun fork names --export-map`),
// and a naming pass commits to the branch first, so the branch is never older than its map.
// The map wins over a carry, which would name less (a carry leaves what is new unnamed).
async function namedTree(version) {
  const source = git(["rev-parse", "-q", "--verify", `refs/heads/${BRANCH}`], { allowFail: true }) || null;
  const head = source && await commitTree(source);
  const have = head && treeVersion(head);
  if (have === version) return { dir: head, commit: source, carried: false };
  if (have && cmp(version, have) < 0) throw new Error(`${BRANCH} is at ${have}, newer than ${version}`);
  if (hasMap(version)) {
    const dir = await fromMap(version);
    const commit = commitDir(dir, { branch: BRANCH, parent: source ?? "", message: `upstream ${version}: named from the names map` });
    log(`${BRANCH} ${version} committed: ${commit.slice(0, 10)}`);
    return { dir: adopt(dir, commit), commit, carried: false };
  }
  if (!source) throw new Error(`no names for ${version}: there is no ${BRANCH} branch to carry them from, and no map at ${path.relative(REPO, mapFile(version))}`);
  const dir = await carry(version, [head]);
  // the sources make the carry reproducible: `bun fork names` reruns it with naming added
  fs.writeFileSync(path.join(dir, ".release.json"), JSON.stringify({ version, from: have, sources: [source] }) + "\n");
  const commit = commitDir(dir, { branch: BRANCH, parent: source, message: `upstream ${version}: pristine release, names carried from ${have}` });
  log(`${BRANCH} ${version} committed: ${commit.slice(0, 10)}`);
  return { dir: adopt(dir, commit), commit, carried: true };
}

// The steps that change the repo on their own, by asking a model or the vendors' docs: regenerating
// the subagent guide and repairing a failing patch. They are for whoever maintains the fork, so a
// clone runs neither unless its git config says `meowcode.maintainer = true`.
function maintainer(repo = REPO) {
  return sh("git", ["-C", repo, "config", "--bool", "meowcode.maintainer"], { allowFail: true }).stdout.trim() === "true";
}

// `repair`: a customize that fails is handed to stages/repair.js, which fixes customize/, has
// this build, verify and drill the fix, and commits it (update only: `build` is for your edits)
// `guide`: regenerate the subagent guide's model entries and the GPT and Gemini docs facts for the release
// first (update only: `build` stays offline), so the build describes the models the release
// knows; each file is committed once the build is verified, and put back if it fails (settleGuides)
async function produce(version, { label, repair: mayRepair = false, guide = false }) {
  stage("names", label);
  const named = await namedTree(version);
  const regenerated = guide ? await guidesForUpdate(named.dir, version) : null;
  try {
    const r = await make(version, named, label);
    settleGuides(regenerated, { ok: true, version });
    return r;
  } catch (e) {
    settleGuides(regenerated, { ok: false, version });
    if (!mayRepair || !repairable(e)) {
      if (mayRepair && e.overlay) log("repair: not run, the failure is in the overlay");
      throw e;
    }
    const { drill } = await import("./stages/drill.js");
    const gate = async () => {
      const r = await make(version, named, label);
      stage("verify", label);
      await drill(BRANCH, r);
      return r;
    };
    return await repair({ version, named, failure: e.message, gate, onStage: (s) => stage(s, label) });
  }
}

// `touched`: the upstream files the fork depends on finding (customize's list), kept next to the
// tree, so the drill moves them without customizing the unmoved tree again
// A verified build is reused only with its tree (installing copies it to src/) and its list, and
// verified again when the test suite changed since (lib/suite.js): the id doesn't cover test/.
async function make(version, named, label) {
  const id = `${version}-${forkHash(named.commit)}`;
  const bin = buildBin(id);
  const tree = at("work", id, "src");
  const touchedFile = at("work", id, "touched.json");
  const tests = suiteHash();
  const need = reuseDecision({ verified: readState().verified?.[id], artifacts: fs.existsSync(bin) && fs.existsSync(tree) && fs.existsSync(touchedFile), tests });
  const verifyNow = () => {
    stage("verify", label);
    const checks = verify(bin, { version, buildId: id.split("-")[1], tree });
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) throw Object.assign(new Error(`verify failed: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`), { checks });
    updateState((s) => ({ verified: { ...Object.fromEntries(Object.entries(s.verified ?? {}).filter(([k]) => k !== id).slice(-5)), [id]: { at: new Date().toISOString(), tests } } }));
  };
  if (need === "build") {
    stage("customize", label);
    let touched;
    try { ({ touched } = await customizeApart(named.dir, tree)); }
    catch (e) { throw Object.assign(e, { stage: "customize" }); }
    writeJSON(touchedFile, touched);
    stage("build", label);
    build(tree, bin, { buildId: id.split("-")[1] });
    verifyNow();
  } else if (need === "tests") {
    log(`build ${id} already verified, but the tests changed since: verifying it again`);
    verifyNow();
  } else log(`build ${id} already verified`);
  return { id, bin, tree, touched: readJSON(touchedFile), carried: named.carried };
}

// after a new release was carried: name what carry-over could not, at idle priority, in the
// background (it rebuilds and installs when done). MEOWCODE_NAMES=off turns this off.
function startNamesPass() {
  if (process.env.MEOWCODE_NAMES === "off") return;
  releaseRun(); // the pass takes the run lock itself
  const out = fs.openSync(at("names.log"), "a");
  const child = Bun.spawn(["nice", "-n", "19", "bun", path.join(REPO, "tools/fork/cli.js"), "names"], { cwd: REPO, stdio: ["ignore", out, out] });
  child.unref();
  log(`naming pass started in the background (pid ${child.pid}, log ${at("names.log")})`);
}

async function cmdUpdate(args) {
  const quiet = args.includes("--notify");
  const want = args.find((a) => /^\d+\.\d+\.\d+$/.test(a));
  lockRun("update", { preempt: ["names"] });
  let version;
  try {
    stage("fetch", "update");
    // only a real check moves `latest`: installing an older release by hand must not hide a newer one
    if (want) version = want;
    else { version = await latest(); updateState({ latest: { version, at: new Date().toISOString() } }); }
    await fetchRelease(version);
    const label = `update ${version}`;
    const upkeep = maintainer();
    if (!upkeep) log("maintainer steps off: the committed subagent guide is used and a failing patch is not repaired (git config meowcode.maintainer true turns them on)");
    const { id, tree, carried, repaired } = await produce(version, { label, repair: upkeep, guide: upkeep });
    const st = readState();
    // a repair made a new build, so it never ends here
    if (st.installed?.id === id && fs.realpathSync(CURRENT) === buildBin(id) && !args.includes("--force")) {
      log(`already on ${id}`);
      updateState({ last: { ok: true, id, at: new Date().toISOString(), note: "up to date" } });
      return;
    }
    stage("install", label);
    install(id, version);
    const drift = syncSrc(tree);
    const fixed = repaired && { commit: repaired.commit, patches: repaired.patches, summary: repaired.summary };
    updateState({ last: { ok: true, id, drift, repaired: fixed, at: new Date().toISOString() } });
    const fixNote = fixed ? ` Fixed ${fixed.patches.join(", ") || "customize"} for it (commit ${fixed.commit.slice(0, 8)}).` : "";
    console.log(`installed ${id}${drift ? ` (src/ edits saved: ${drift})` : ""}.${fixNote} New sessions use it; restart open ones to switch.`);
    if (quiet) notify(`Meowcode ${version} installed`, `Build ${id}.${fixNote} New sessions use it; restart open ones to switch.${drift ? " Your src/ edits were saved as a diff." : ""}`);
    if (carried) startNamesPass();
  } catch (e) {
    updateState({ last: { ok: false, error: e.message.slice(0, 600), version, stage: readState().run?.stage, at: new Date().toISOString() } });
    if (quiet) notify(`Meowcode update${version ? ` to ${version}` : ""} failed`, e.message.slice(0, 240), true);
    throw e;
  }
}

// `names <version>`: the update's names stage alone (lock, no build). `names --export-map <v>`:
// the map of the named tree of <v>, from the upstream branch head or --from <ref>. Without a
// version: the naming pass (LLM).
async function cmdNames(args) {
  const opt = (k) => { const i = args.indexOf(`--${k}`); return i < 0 ? null : args[i + 1]; };
  const exp = opt("export-map");
  if (exp) {
    const ref = opt("from") ?? BRANCH;
    const named = await commitTree(ref);
    if (treeVersion(named) !== exp) throw new Error(`${ref} holds ${treeVersion(named)}, not ${exp}; pass --from <commit>`);
    console.log(await exportMap(exp, named));
    return;
  }
  const version = args.find((a) => /^\d+\.\d+\.\d+$/.test(a));
  if (version) {
    lockRun(`names ${version}`);
    await fetchRelease(version);
    const r = await namedTree(version);
    console.log(`${version}: ${r.dir} (${BRANCH} ${r.commit.slice(0, 10)})`);
    return;
  }
  const { nameRest } = await import("./stages/llm-names.js");
  await nameRest(args);
}

// `build` is what you run after changing customize/: it also drills, so a patch that only works
// while upstream keeps a file where it is fails now, not in some later update
async function cmdBuild() {
  lockRun("build");
  const version = treeVersion(await commitTree(BRANCH));
  const r = await produce(version, { label: `build ${version}` });
  console.log(`verified ${r.id}: ${r.bin}`);
  const { drill } = await import("./stages/drill.js");
  await drill(BRANCH, r);
  console.log(`  install it with: bun fork update ${version} --force`);
}

// the guide's model entries for the release the upstream branch holds and the GPT and Gemini docs facts,
// from the docs, one line per source; the advice comes from the cache unless the docs changed
async function cmdGuide() {
  const models = releaseModelsIn(await commitTree(BRANCH));
  log(`release models: ${models.map((m) => m.id).join(", ")}`);
  const failed = [];
  for (const r of await refreshGuides(models, { force: true })) {
    const rel = path.relative(REPO, r.file), { label } = GUIDE_SOURCES.find((s) => s.provider === r.provider);
    if (r.status === "failed") { failed.push(`${label}: ${r.why} (${rel} kept as it was)`); console.log(`${label}: failed, ${rel} kept as it was`); continue; }
    for (const u of r.urls ?? []) log(`  read ${u}`);
    for (const e of r.entries ?? []) log(`  ${e.family}: ${e.name} (${e.id}) ${e.price}${e.advice ? "" : ", facts only (no prompting guide)"}`);
    console.log(`${label}: ${r.status === "written" ? "wrote" : "unchanged:"} ${rel} (model step $${r.cost.toFixed(2)})`);
  }
  if (failed.length) throw new Error(`guide: ${failed.join("; ")}`);
}

async function cmdLatest(args) {
  const v = await latest();
  const st = updateState({ latest: { version: v, at: new Date().toISOString() } });
  console.log(v);
  // a new release: write its notes and summary now, so /update opens on them without waiting
  if (args.includes("--notes") && st.installed && cmp(v, st.installed.version) > 0) await releaseNotes(st.installed.version, v).catch(() => {});
}

// /update reads --json; from and to default to the installed release and the latest one
async function cmdNotes(args) {
  const st = readState();
  const [from = st.installed?.version, to = st.latest?.version ?? await latest()] = args.filter((a) => /^\d+\.\d+\.\d+$/.test(a));
  const n = await releaseNotes(from, to, { summary: !args.includes("--no-summary") });
  console.log(args.includes("--json") ? JSON.stringify(n) : formatNotes(n));
}

function cmdSkip(args) {
  const v = args.find((a) => /^\d+\.\d+\.\d+$/.test(a));
  if (!v) throw new Error("usage: bun fork skip <version>");
  updateState({ skipped: v });
  console.log(`skipping ${v}: /update still offers it; a newer release shows up as usual`);
}

function cmdStatus() {
  const st = readState();
  const cur = (() => { try { return fs.realpathSync(CURRENT); } catch { return null; } })();
  const lines = [`installed  ${st.installed ? `${st.installed.id} (${st.installed.at})` : "none"}`];
  if (cur && st.installed && cur !== buildBin(st.installed.id)) lines.push(`  warning: ${CURRENT} points at ${cur}`);
  lines.push(`latest     ${st.latest ? `${st.latest.version} (checked ${st.latest.at})` : "unknown (bun fork latest)"}`);
  if (st.run?.pid) lines.push(`running    ${st.run.label ?? "update"}: ${st.run.step ?? "?"}/${st.run.of ?? STAGES.length} ${st.run.stage ?? ""} (pid ${st.run.pid})`);
  lines.push(`overlay    ${describeOverlay()}`);
  if (st.last) lines.push(`last       ${st.last.ok ? `ok ${st.last.id ?? ""} ${st.last.note ?? ""}` : `FAILED at ${st.last.stage}: ${st.last.error}`}`);
  const older = (st.history ?? []).slice(0, -1).reverse();
  if (older.length) lines.push(`rollback   ${older[0]}${older.length > 1 ? ` (+${older.length - 1} older)` : ""}`);
  console.log(lines.join("\n"));
}

// run the generated tree from source: /$bunfs/root paths mapped onto a disposable copy
function cmdDev(args) {
  const dev = at("dev");
  copyTree(SRC, dev);
  normalize(dev, BUNFS); // already canonical: a no-op that validates the tree
  for (const f of sh("grep", ["-rlF", `${BUNFS}/`, dev], { allowFail: true }).stdout.split("\n").filter(Boolean)) {
    const t = fs.readFileSync(f, "latin1");
    fs.writeFileSync(f, t.replaceAll(`${BUNFS}/`, `${dev}/`), "latin1");
  }
  const r = Bun.spawnSync(["bun", path.join(dev, "cli"), ...args], { stdio: ["inherit", "inherit", "inherit"] });
  process.exitCode = r.exitCode;
}

function cmdDiff() {
  const d = driftDiff();
  if (!d) { console.log("src/ matches what the pipeline generated"); return; }
  process.stdout.write(d);
  process.exitCode = 1;
}

function cmdDoctor() {
  const issues = [], ok = [];
  const launcher = path.join(path.dirname(HOME), "..", "bin", "meowcode");
  try {
    const target = fs.realpathSync(CURRENT);
    (target.startsWith(at("builds")) ? ok : issues).push(`meowcode-current -> ${target}`);
  } catch { issues.push(`${CURRENT} is missing`); }
  try { (fs.readFileSync(launcher, "utf8").includes("meowcode-current") ? ok : issues).push(`launcher ${launcher} ${fs.readFileSync(launcher, "utf8").includes("meowcode-current") ? "runs meowcode-current" : "does not run meowcode-current"}`); }
  catch { issues.push(`launcher ${launcher} not found`); }
  const st = readState();
  if (st.installed) {
    const v = sh(CURRENT, ["--version"], { allowFail: true, timeout: 30_000 }).stdout.trim();
    (v.includes(st.installed.id.split("-")[1]) ? ok : issues).push(`current binary reports ${JSON.stringify(v)}`);
  }
  // the build runs ripgrep from PATH (stock Bun can't be it): Grep, Glob and file search need it
  const rg = sh("sh", ["-c", "command -v rg"], { allowFail: true }).stdout.trim();
  (rg ? ok : issues).push(rg ? `ripgrep ${rg}` : "ripgrep (rg) is not on PATH: Grep, Glob and @-file search won't work; install ripgrep");
  for (const [tool, why] of [["curl", "downloads releases"], ["objcopy", "reads the code out of a release (binutils)"]]) {
    const where = sh("sh", ["-c", `command -v ${tool}`], { allowFail: true }).stdout.trim();
    (where ? ok : issues).push(where ? `${tool} ${where}` : `${tool} is not on PATH: it ${why}; install it`);
  }
  const overlay = describeOverlay();
  (overlay.startsWith("error:") ? issues : ok).push(`overlay ${overlay}`);
  const du = sh("du", ["-sh", STORE], { allowFail: true }).stdout.split("\t")[0];
  ok.push(`store ${STORE}: ${du}`);
  for (const l of ok) console.log(`  ✓ ${l}`);
  for (const l of issues) console.log(`  ✗ ${l}`);
  process.exitCode = issues.length ? 1 : 0;
}

// what the pipeline no longer needs: superseded trees/work, old releases, the old pipeline's store
function cmdGc(args) {
  const apply = args.includes("--apply");
  const st = readState();
  // every build still in builds/ keeps its tree: installing it copies that tree to src/
  const built = fs.existsSync(at("builds")) ? fs.readdirSync(at("builds")) : [];
  const keepIds = new Set([...(st.history ?? []).slice(-3), st.installed?.id, ...built].filter(Boolean));
  const keepVersions = new Set([...keepIds].map((id) => id.split("-")[0]));
  const head = (() => { try { return git(["rev-parse", BRANCH]).slice(0, 12); } catch { return ""; } })();
  const headVersion = head && fs.existsSync(at("trees", `git-${head}`)) ? treeVersion(at("trees", `git-${head}`)) : null;
  const cand = [];
  const consider = (p, why) => { if (fs.existsSync(p)) cand.push([p, why]); };
  for (const id of fs.existsSync(at("work")) ? fs.readdirSync(at("work")) : []) if (!keepIds.has(id)) consider(at("work", id), "work tree of a build no longer kept");
  for (const t of fs.existsSync(at("trees")) ? fs.readdirSync(at("trees")) : []) {
    if (t.startsWith("git-") && !t.startsWith(`git-${head}`) && !t.endsWith(".idx")) consider(at("trees", t), "named tree of an old upstream commit");
    if (t.startsWith("git-") && t.endsWith(".idx") && !t.startsWith(`git-${head}`)) consider(at("trees", t), "index of an old upstream commit");
    if (/^\d+\.\d+\.\d+$/.test(t) && !keepVersions.has(t)) consider(at("trees", t), "trees of a release not installed");
    else if (/^\d+\.\d+\.\d+$/.test(t)) {
      // a carried tree is adopted as its commit's tree once committed; older runs left copies
      for (const d of fs.readdirSync(at("trees", t))) {
        if (d.endsWith(".meta") || d.endsWith(".tmp")) consider(at("trees", t, d), "scratch of a finished carry");
        else if (/^named/.test(d) && headVersion && cmp(t, headVersion) <= 0) consider(at("trees", t, d), `a named tree ${BRANCH} already holds`);
      }
    }
  }
  for (const v of fs.existsSync(at("releases")) ? fs.readdirSync(at("releases")) : []) if (!keepVersions.has(v) && v !== st.latest?.version) consider(at("releases", v), "release binary not needed");
  consider(path.join(HOME, "upstream"), "the old pipeline's store (tools/upstream), incl. its worktree");
  consider(path.join(REPO, "build"), "the old build output (build/meowcode, tsrc, .prev-* copies)");
  consider(path.join(DEMINIFY, "work"), "scratch of the one-time deminify phases (nothing reads it)");
  consider(path.join(DEMINIFY, "snap"), "snapshots of the one-time deminify phases");
  for (const f of fs.readdirSync(HOME)) if (/^meowcode-\d/.test(f)) consider(path.join(HOME, f), "a hand-copied old binary");
  consider(at("dev"), "the last `bun fork dev` copy");
  if (!cand.length) { console.log("nothing to collect"); return; }
  let total = 0;
  for (const [p, why] of cand) {
    const kb = Number(sh("du", ["-sk", p], { allowFail: true }).stdout.split("\t")[0]) || 0;
    total += kb;
    console.log(`${apply ? "removing" : "would remove"} ${(kb / 1024).toFixed(0).padStart(6)} MB  ${p}  (${why})`);
    if (apply) fs.rmSync(p, { recursive: true, force: true });
  }
  if (apply) git(["worktree", "prune"], { allowFail: true }); // the old pipeline's worktree lived in its store
  console.log(`${apply ? "freed" : "total"} ${(total / 1024 / 1024).toFixed(2)} GB${apply ? "" : " — run `bun fork gc --apply` to delete"}`);
}

const [cmd = "status", ...args] = process.argv.slice(2);
try {
  if (cmd === "status") cmdStatus();
  else if (cmd === "latest") await cmdLatest(args);
  else if (cmd === "notes") await cmdNotes(args);
  else if (cmd === "skip") cmdSkip(args);
  else if (cmd === "update") await cmdUpdate(args);
  else if (cmd === "build") await cmdBuild();
  else if (cmd === "drill") { lockRun("drill"); const { drill } = await import("./stages/drill.js"); await drill(BRANCH); }
  else if (cmd === "rollback") { const r = rollback(); console.log(`rolled back ${r.from} -> ${r.to}. New sessions use it.`); }
  else if (cmd === "dev") cmdDev(args);
  else if (cmd === "diff") cmdDiff();
  else if (cmd === "guide") await cmdGuide();
  else if (cmd === "names") await cmdNames(args);
  else if (cmd === "gc") cmdGc(args);
  else if (cmd === "doctor") cmdDoctor();
  else if (cmd === "smoke") {
    if (args[0] !== "providers") { console.error("usage: bun fork smoke providers [--provider openai|google] [--bin <path>] [--tree <dir>] [--model <id>] [--effort <level>] [--skip-codex]"); process.exit(2); }
    const { smokeProviders } = await import("./stages/smoke.js");
    process.exitCode = await smokeProviders(args);
  }
  else if (cmd === "check") { const g = await checkTree(SRC); console.log(g.ok ? "src/ is clean" : g.problems.join("\n")); process.exitCode = g.ok ? 0 : 1; }
  else { console.error("usage: bun fork status|latest [--notes]|notes [<from> <to>] [--json]|skip <v>|update [<v>]|build|drill|rollback|dev|diff|names [<v> | --export-map <v>]|guide|gc [--apply]|doctor|smoke providers|check"); process.exit(2); }
} catch (e) {
  console.error(`fork: ${e.message}`);
  process.exit(1);
}
