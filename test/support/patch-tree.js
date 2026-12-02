// Patch round trips on the files a build produced. A provider patch marks every line it inserts
// with `// meowcode: <patch id> <key>` and adds one-binding imports, so taking it out again is
// mechanical: drop the marked lines, then the imports nothing uses any more. Applying the patch
// to that copy must give the built text back (imports compared as a set: a later patch's
// `ensureImport` puts its import above an earlier one's), and applying it twice changes nothing.
//
// Temp trees live under one directory per test process. A round trip removes its own trees and
// drops their parses; a test file that makes trees with treeFrom removes them with
// `afterAll(removeTrees)`. A watcher process removes the directory once the process ends, for a
// run that crashed or was stopped (see provider-env.js for why no in-process hook can do it).
import { expect } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AnchorMissing, dropParses, escapeRe, openTree } from "../../tools/fork/lib/patch.js";

let base = null;
const roots = [];
function tempRoot() {
  if (!base) {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-patch-tree-"));
    const reaper = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; rm -rf "$2"';
    try {
      const child = spawn("sh", ["-c", reaper, "sh", String(process.pid), base], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } catch {}
  }
  const root = fs.mkdtempSync(path.join(base, "tree-"));
  roots.push(root);
  return root;
}

// Remove `trees` (default: every tree made so far) and the parses of their files.
export function removeTrees(trees = null) {
  const gone = trees ? trees.map((t) => t.root) : roots.slice();
  for (const root of gone) {
    fs.rmSync(root, { recursive: true, force: true });
    if (roots.includes(root)) roots.splice(roots.indexOf(root), 1);
  }
  dropParses();
}

// A tree holding copies of `files` (relative to `src`), or of the given texts when `files` maps
// each path to its text.
export function treeFrom(src, files) {
  const root = tempRoot();
  const entries = Array.isArray(files) ? files.map((rel) => [rel, fs.readFileSync(path.join(src, rel), "utf8")]) : Object.entries(files);
  for (const [rel, text] of entries) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return openTree(root);
}

const IMPORT_LINE = /^import .* from "[^"]+";$/;

// Equal once each text's top-level single-line imports are sorted.
export function sameCode(a, b) {
  const norm = (text) => {
    const lines = text.split("\n");
    const imports = lines.filter((l) => IMPORT_LINE.test(l)).sort();
    return [...imports, "\0", ...lines.filter((l) => !IMPORT_LINE.test(l))].join("\n");
  };
  return norm(a) === norm(b);
}

// Take patch `patchId` out of `files`: its marked lines, then each one-binding import whose name
// no longer occurs anywhere else in the file. An import upstream already left unused (2.1.330
// has some) stays: only a name the marked lines used counts as no longer occurring.
export function unpatch(tree, files, patchId) {
  const marker = new RegExp(`// meowcode: ${escapeRe(patchId)}(?: |$)`);
  for (const rel of files) {
    const before = tree.read(rel);
    let lines = before.split("\n").filter((l) => !marker.test(l));
    const kept = lines.join("\n");
    // occurrences of `name` as a whole identifier; its own import line accounts for one
    const uses = (name, text) => text.match(new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, "g"))?.length ?? 0;
    const unused = (line) => {
      const m = /^import \{ ([\w$]+) \} from "[^"]+";$/.exec(line);
      return !!m && uses(m[1], before) > 1 && uses(m[1], kept) === 1;
    };
    lines = lines.filter((l) => !unused(l));
    const after = lines.join("\n");
    if (after !== before) tree.write(rel, after);
  }
}

// The round trip every provider patch's test runs on the built tree. `custom(text, file)`, when
// given, takes the patch out of each file's text in place of the marker-line removal: for a patch
// whose insertions sit inside lines upstream owns (patch 81 adds a name to upstream's command list,
// one line the marker removal would delete whole).
export async function roundTrip(patch, { src, files, patchId, unpatch: custom = null }) {
  const built = Object.fromEntries(files.map((rel) => [rel, fs.readFileSync(path.join(src, rel), "utf8")]));
  const tree = treeFrom(src, files);
  const trees = [tree];
  try {
    if (custom) for (const rel of files) tree.write(rel, custom(tree.read(rel), rel));
    else unpatch(tree, files, patchId);
    const unpatched = Object.fromEntries(files.map((rel) => [rel, tree.read(rel)]));
    expect(files.some((rel) => unpatched[rel] !== built[rel]), `${patchId}: no line of it was found in the built files`).toBe(true);

    let err = null;
    try {
      const without = treeFrom(src, unpatched);
      trees.push(without);
      await patch.assert(without);
    } catch (e) {
      err = e;
    }
    expect(err, `${patchId}: assert on the files without it`).toBeInstanceOf(AnchorMissing);

    await patch.apply(tree);
    for (const rel of files) expect(sameCode(tree.read(rel), built[rel]), `${patchId}: apply rebuilds ${rel}`).toBe(true);
    await patch.assert(tree);

    const once = Object.fromEntries(files.map((rel) => [rel, tree.read(rel)]));
    await patch.apply(tree);
    for (const rel of files) expect(tree.read(rel) === once[rel], `${patchId}: a second apply changes ${rel}`).toBe(true);
  } finally {
    removeTrees(trees);
  }
}
