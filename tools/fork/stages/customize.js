// customize: named upstream tree + customize/ -> the fork's source tree.
//
//   rebrand (code: exact -> header -> phrases -> renames -> words) -> rebrand assets
//   -> add customize/added -> patches (each applied, then asserted)
//
// Every patch runs even when one fails, so a release that moved one anchor reports exactly
// that patch. The result is checked: no brand terms in code or assets, every patch asserted.
//
//   bun tools/fork/stages/customize.js <named-tree> <out>
//   bun tools/fork/stages/customize.js --check <tree>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { applyRebrand } from "../lib/rebrand.js";
import { rebrandAssets } from "../lib/assets.js";
import { openTree, AnchorMissing } from "../lib/patch.js";
import { REPO, NODE_PATH, sh, log } from "../lib/run.js";

const { parse } = await import(path.join(NODE_PATH, "@babel/parser/lib/index.js"));
const PARSE = { sourceType: "module", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, plugins: ["jsx", "importAttributes", "explicitResourceManagement", "topLevelAwait"] };

const CUSTOMIZE = path.join(REPO, "customize");
const ADDED = path.join(CUSTOMIZE, "added/src");

export async function loadPatches() {
  const dir = path.join(CUSTOMIZE, "patches");
  const out = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort())
    out.push({ file: f, ...(await import(pathToFileURL(path.join(dir, f)).href)).default });
  return out;
}

function copyAdded(root) {
  const copied = [];
  const rec = (rel) => {
    for (const e of fs.readdirSync(path.join(ADDED, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { rec(r); continue; }
      fs.mkdirSync(path.dirname(path.join(root, r)), { recursive: true });
      fs.copyFileSync(path.join(ADDED, r), path.join(root, r));
      copied.push(r);
    }
  };
  rec("");
  return copied;
}

export async function runPatches(root, { check = false, written } = {}) {
  const tree = openTree(root);
  const results = [];
  for (const p of await loadPatches()) {
    try {
      if (!check) await p.apply(tree);
      await p.assert?.(tree);
      results.push({ id: p.id, ok: true, description: p.description });
    } catch (e) {
      results.push({ id: p.id, ok: false, why: e instanceof AnchorMissing ? `anchor missing: ${e.message}` : e.message });
    }
  }
  for (const f of tree.written) written?.add(f);
  return results;
}

// the gate: what verify and `fork diff` rely on
export async function checkTree(root) {
  const brand = applyRebrand(root, { check: true, quiet: true });
  const assets = rebrandAssets(root, { check: true });
  const patches = await runPatches(root, { check: true });
  const problems = [
    ...brand.remaining.map(([f, n]) => `brand: ${n}x ${f}`),
    ...assets.left.map((a) => `asset brand: ${a}`),
    ...patches.filter((p) => !p.ok).map((p) => `patch ${p.id}: ${p.why}`),
  ];
  return { ok: problems.length === 0, problems, patches };
}

export async function customize(named, out) {
  if (fs.existsSync(out)) fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (sh("cp", ["-a", "--reflink=auto", named, out], { allowFail: true }).status !== 0) fs.cpSync(named, out, { recursive: true });
  fs.rmSync(path.join(out, ".complete"), { force: true });
  applyRebrand(out, { quiet: false });
  const a = rebrandAssets(out);
  log(`assets: ${a.edits} edits in ${a.files} files`);
  const added = copyAdded(out);
  log(`added ${added.length} file(s): ${added.join(", ")}`);
  const written = new Set();
  const results = await runPatches(out, { written });
  for (const r of results) log(`  ${r.ok ? "✓" : "✗"} ${r.id}${r.ok ? "" : ` — ${r.why}`}`);
  // a patch that leaves a module unparseable must fail here, not in the bundler or at runtime
  const broken = [];
  for (const f of written) {
    try { parse(fs.readFileSync(path.join(out, f), "utf8"), PARSE); }
    catch (e) { broken.push(`${f}: ${e.message}`); }
  }
  if (broken.length) throw new Error(`customize: patches left ${broken.length} module(s) unparseable:\n  ${broken.join("\n  ")}`);
  const gate = await checkTree(out);
  if (!gate.ok) throw Object.assign(new Error(`customize: ${gate.problems.length} problem(s):\n  ${gate.problems.slice(0, 12).join("\n  ")}`), { gate });
  log(`customize: ${results.length} patches applied, brand clean (code + assets)`);
  return { results };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--check") {
    const g = await checkTree(path.resolve(args[1]));
    console.log(g.ok ? "clean" : g.problems.join("\n"));
    process.exit(g.ok ? 0 : 1);
  }
  const [named, out] = args;
  if (!named || !out) { console.error("usage: customize.js <named-tree> <out> | --check <tree>"); process.exit(2); }
  try { await customize(path.resolve(named), path.resolve(out)); }
  catch (e) { console.error(e.message); process.exit(1); }
}
