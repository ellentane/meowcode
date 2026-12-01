// build: compile a normalized tree into one self-contained, relocatable binary.
//
// The binary embeds every runtime file at the exact "/$bunfs/root/<path>" the code names, the
// way upstream's own binary does: assets and zstd vendor blobs as `type: "file"` imports
// (asset naming keeps their tree path), JS files named at runtime (the hooks worker) as extra
// entrypoints, native addons through static require. Nothing is read from disk at runtime, so
// a build can be verified in one place and installed (or rolled back to) from anywhere.
//
//   bun tools/fork/stages/build.js <normalized-tree> <outfile> [<build-id>]
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { walk, codeFiles, isZstd } from "../lib/tree.js";
import { BUNFS } from "./normalize.js";

const RUNTIME = new RegExp(`["'\`]${BUNFS.replace(/[$/]/g, "\\$&")}/([^"'\`\\n\\\\]+)["'\`]`, "g");

// copy-on-write when the filesystem allows it (btrfs/xfs): a 100 MB tree in well under a second
function copyTree(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  const r = spawnSync("cp", ["-a", "--reflink=auto", from, to]);
  if (r.status !== 0) fs.cpSync(from, to, { recursive: true });
}

export function stage(tree, dir) {
  copyTree(tree, dir);
  const files = walk(dir);
  const targets = new Set();
  let requires = 0;
  for (const [rel, text] of codeFiles(dir, files)) {
    for (const m of text.matchAll(RUNTIME)) targets.add(m[1]);
    // the bundler follows require() statically but not import.meta.require(); without this the
    // required modules load as a second, disk-backed module graph (duplicate singletons)
    if (text.includes("import.meta.require(")) {
      const next = text.replaceAll("import.meta.require(", "require(");
      requires += (text.length - next.length) / "import.meta.".length;
      fs.writeFileSync(path.join(dir, rel), next);
    }
  }
  const present = new Set(files);
  const entrypoints = [], embedded = [], missing = [];
  for (const t of [...targets].sort()) {
    if (!present.has(t)) { missing.push(t); continue; }
    const buf = fs.readFileSync(path.join(dir, t));
    if (/\.m?js$/.test(t) && !isZstd(buf)) entrypoints.push(t);
    else embedded.push(t);
  }
  const embed = embedded.map((t, i) => `import f${i} from "./${t}" with { type: "file" };`).join("\n");
  fs.writeFileSync(path.join(dir, "__embed.js"), `${embed}\nexport default [${embedded.map((_, i) => `f${i}`).join(", ")}];\n`);
  // the bundler misdetects an extensionless entry; entry.js = cli + the embed manifest
  fs.writeFileSync(path.join(dir, "entry.js"), fs.readFileSync(path.join(dir, "cli"), "latin1") + '\nimport "./__embed.js";\n', "latin1");
  return { requires, entrypoints, embedded, missing };
}

// `bytecode: false` skips the bytecode step (about 51 of 55 s, and 0.9 GB of the peak); such a
// binary parses its source at every start, so only the drill's throwaway binary is built that way
export function compile(dir, entrypoints, outfile, { buildId, bytecode = true } = {}) {
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const tmp = path.join(path.dirname(outfile), `.${path.basename(outfile)}.tmp`);
  // bytecode, as upstream's own binary ships (its modules start `// @bun @bytecode`): parsing the
  // whole program as source took ~0.9 s at every start, bytecode ~0.05 s. The code is ESM, and
  // Bun only compiles ESM to bytecode when told the format.
  const args = ["build", "entry.js", ...entrypoints, "--compile", "--target=bun", "--format=esm", ...(bytecode ? ["--bytecode"] : []), "--root", ".",
    "--asset-naming", "[dir]/[name].[ext]", "--entry-naming", "[dir]/[name].[ext]", "--outfile", tmp,
    ...(buildId ? ["--define", `MEOWCODE_BUILD_ID=${JSON.stringify(buildId)}`] : [])];
  const r = spawnSync("bun", args, { cwd: dir, encoding: "utf8", maxBuffer: 1 << 26 });
  if (r.status !== 0) { fs.rmSync(tmp, { force: true }); throw new Error(`bun build failed:\n${(r.stderr || r.stdout).trim().split("\n").slice(-15).join("\n")}`); }
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, outfile);
  return outfile;
}

export function build(tree, outfile, { stageDir, buildId, bytecode = true } = {}) {
  const dir = stageDir ?? path.join(path.dirname(outfile), ".stage");
  const s = stage(tree, dir);
  if (s.missing.length) throw new Error(`runtime paths name files the tree lacks: ${s.missing.slice(0, 5).join(", ")}`);
  compile(dir, s.entrypoints, outfile, { buildId, bytecode });
  fs.rmSync(dir, { recursive: true, force: true });
  return { outfile, ...s, entrypoints: s.entrypoints.length, embedded: s.embedded.length };
}

if (import.meta.main) {
  const [tree, outfile, buildId] = process.argv.slice(2);
  if (!tree || !outfile) { console.error("usage: build.js <normalized-tree> <outfile>"); process.exit(2); }
  const t0 = Date.now();
  const r = build(path.resolve(tree), path.resolve(outfile), { buildId });
  console.log(JSON.stringify({ ...r, missing: r.missing.length, seconds: (Date.now() - t0) / 1000 }));
}
