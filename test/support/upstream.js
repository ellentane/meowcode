// Upstream's functions from a built tree (MEOWCODE_SRC), linked with upstream-link.js. The one
// leaf an unknown model id reaches that reads the session's config is the auto-compact windows
// cache (cpc:24465-24469); every link here stands in for it, so a test can call upstream's model
// lookups without a session.
import path from "node:path";
import { functionContaining, openTree } from "../../tools/fork/lib/patch.js";
import { link } from "../upstream-link.js";

export const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../../src", import.meta.url).pathname);
export const ENGINE = "meowcode-engine.js";
export const CPC = "services/api/cloud/cloud-provider-cache.js";
export const CATALOG = "services/api/model-catalog/baked-model-catalog.js";

const withLeaf = (stands) => ({ getAutoCompactWindowsCache: () => null, ...stands });

export const engineLink = (stands = {}) => link(SRC, ENGINE, withLeaf(stands));
export const cpcLink = (stands = {}) => link(SRC, CPC, withLeaf(stands));

// Upstream's catalog index is built once per process, and `bun test` runs every file in one
// process: a file that ran before the fake provider was on leaves an index without the fake's
// entries. Drop the tree's registry memo and the built index, so the next lookup rebuilds both
// with the registry as this process now has it.
export async function freshCatalog() {
  (await import(path.join(SRC, "meow-models.js")))._resetRegistry();
  (await import(path.join(SRC, CATALOG))).getModelCatalogState().bakedCatalog = undefined;
}

// The function holding `needle` in the built tree, linked from its own file. The tree doesn't
// change during a run, so it is opened (every code file read, ~124 MB) once per process, and each
// needle is looked up once.
let srcTree = null;
const found = new Map();
export async function linked(needle, stands = {}) {
  srcTree ??= openTree(SRC);
  if (!found.has(needle)) found.set(needle, await functionContaining(srcTree, needle));
  const { file, name } = found.get(needle);
  return (await link(SRC, file, withLeaf(stands))).get(name);
}

// Dotted key paths in insertion order, descending into `thinking` and `capabilities` only:
// `identity` and `servedWindow` hold objects at run time that are values, not capabilities.
export function keyPaths(obj) {
  const out = [];
  for (const [key, value] of Object.entries(obj)) {
    if ((key === "thinking" || key === "capabilities") && value && typeof value === "object") for (const inner of Object.keys(value)) out.push(`${key}.${inner}`);
    else out.push(key);
  }
  return out;
}
