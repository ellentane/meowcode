// The overlay: private changes kept outside this repo, applied by customize as if they were in
// customize/. It has customize/'s layout:
//
//   patches/NN-*.js     patches, run in number order together with customize/patches
//   added/src/**        added files, copied into the tree with customize/added/src
//   test/               optional; carried in the build id, not run by verify
//
// Where: MEOWCODE_OVERLAY if set (`off` or empty: none), else ~/.local/share/meowcode/overlay if
// it exists. A directory with no patch and no added file is no overlay. The build id covers the
// overlay's files, so a changed overlay gives a new build. A failed overlay patch stops customize
// with the overlay named; repair never runs for it (repair only edits customize/).
import fs from "node:fs";
import path from "node:path";
import { HOME } from "./store.js";

export const DEFAULT_OVERLAY = path.join(HOME, "overlay");

// every file under `dir`, repo-style relative paths, sorted; .git is skipped
function filesUnder(dir, rel = "") {
  const abs = path.join(dir, rel);
  if (!fs.existsSync(abs)) return [];
  const out = [];
  for (const e of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.name === ".git" || e.name === "node_modules") continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

// { dir, source, patches, added } or null. `source` says how it was found ("MEOWCODE_OVERLAY" or
// "default"); `patches` are file names, `added` paths under added/src.
export function findOverlay(env = process.env, fallback = DEFAULT_OVERLAY) {
  const set = env.MEOWCODE_OVERLAY;
  let dir, source;
  if (set !== undefined) {
    if (set === "" || set === "off") return null;
    dir = path.resolve(set);
    source = "MEOWCODE_OVERLAY";
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`overlay: MEOWCODE_OVERLAY=${set} is not a directory`);
  } else {
    if (!fs.statSync(fallback, { throwIfNoEntry: false })?.isDirectory()) return null;
    dir = fallback;
    source = "default";
  }
  const patchDir = path.join(dir, "patches");
  const patches = fs.existsSync(patchDir) ? fs.readdirSync(patchDir).filter((f) => f.endsWith(".js")).sort() : [];
  const added = filesUnder(path.join(dir, "added/src"));
  if (!patches.length && !added.length) return null;
  return { dir, source, patches, added };
}

// one line for `bun fork status` and `doctor`
export function describeOverlay(env = process.env, fallback = DEFAULT_OVERLAY) {
  let ov;
  try { ov = findOverlay(env, fallback); } catch (e) { return `error: ${e.message}`; }
  if (!ov) return env.MEOWCODE_OVERLAY ? `none (MEOWCODE_OVERLAY=${env.MEOWCODE_OVERLAY})` : "none";
  return `${ov.dir} (${ov.source === "default" ? "default location" : "from MEOWCODE_OVERLAY"}): ${ov.patches.length} patch(es), ${ov.added.length} added file(s)`;
}

// feeds the overlay's files into a build-id hash; nothing at all without an overlay, so a build
// without one keeps the id it had before overlays existed
export function hashOverlay(h, ov) {
  if (!ov) return;
  h.update("overlay\0");
  for (const r of filesUnder(ov.dir)) h.update(`overlay/${r}`).update("\0").update(fs.readFileSync(path.join(ov.dir, r))).update("\0");
}

// An overlay patch is written like one in customize/patches and imports the patch helpers as
// "../../tools/fork/lib/patch.js". A copy two levels under the repo, next to a copy of the
// overlay's added/, resolves those imports as customize/'s own patches do. The copy lives only
// while the patches are imported (`load` gets the copied patch directory).
export async function withStagedPatches(ov, repo, load) {
  const stage = fs.mkdtempSync(path.join(repo, ".overlay-"));
  try {
    fs.cpSync(path.join(ov.dir, "patches"), path.join(stage, "patches"), { recursive: true });
    if (fs.existsSync(path.join(ov.dir, "added"))) fs.cpSync(path.join(ov.dir, "added"), path.join(stage, "added"), { recursive: true });
    return await load(path.join(stage, "patches"));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// an error that names the overlay and keeps repair away
export const overlayError = (message) => Object.assign(new Error(message), { overlay: true });
