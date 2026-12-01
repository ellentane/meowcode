// drill: prove the fork survives upstream moving the files it touches.
//
// Upstream re-chunks its bundle between releases and the carry places files where their code
// went, so any file a patch edits, or an added file imports, can turn up somewhere else. On a
// copy of the current upstream tree, every such file is moved to another directory (with every
// reference rewritten, as such a release would have it); the copy must then customize, compile
// and start. A patch or import that relies on a path fails here, not in an update.
//
//   bun fork drill     (`bun fork build` runs it after verifying)
import fs from "node:fs";
import path from "node:path";
import { DEMINIFY, sh, log, writeJSON } from "../lib/run.js";
import { at } from "../lib/store.js";
import { commitTree } from "./names.js";
import { customizeApart } from "./customize.js";
import { build } from "./build.js";

export async function drill(ref = "upstream") {
  const dir = at("work", "drill");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    const named = await commitTree(ref);
    log("drill: customize as is, to learn what the fork touches");
    const { touched } = await customizeApart(named, path.join(dir, "first"));
    fs.rmSync(path.join(dir, "first"), { recursive: true, force: true });
    // every touched file goes somewhere else, one level deeper (its relative imports change too);
    // the entry is the one file whose name the build fixes
    const moves = Object.fromEntries(touched.filter((f) => f !== "cli").map((f) => [f, `drill/moved/${f.replaceAll("/", "--")}`]));
    const tree = path.join(dir, "named");
    if (sh("cp", ["-a", "--reflink=auto", named, tree], { allowFail: true }).status !== 0) fs.cpSync(named, tree, { recursive: true });
    writeJSON(path.join(dir, "moves.json"), moves);
    log(`drill: moving ${Object.keys(moves).length} file(s): ${Object.keys(moves).join(", ")}`);
    sh("bun", [path.join(DEMINIFY, "move.js"), path.join(dir, "moves.json")], { env: { DEMINIFY_SRC: tree, DEMINIFY_WORK: path.join(dir, "work") } });
    log("drill: customize, build and start the moved tree");
    await customizeApart(tree, path.join(dir, "custom"));
    const bin = path.join(dir, "bin", "meowcode");
    build(path.join(dir, "custom"), bin, { buildId: "drill" });
    const v = sh(bin, ["--version"], { allowFail: true, timeout: 60_000, cwd: dir });
    if (v.status !== 0 || !/\(Meowcode drill\)/.test(v.stdout)) throw new Error(`drill: the binary built from the moved tree doesn't start: ${(v.stderr || v.stdout).trim().slice(-300)}`);
    log(`drill: ok, patches and imports found everything in its new place (${Object.keys(moves).length} files moved)`);
    return { moved: Object.keys(moves) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { await drill(process.argv[2]); }
  catch (e) { console.error(e.message); process.exit(1); }
}
