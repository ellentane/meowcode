// Deterministic name resolution shared by name.js (to build views and to
// publish a module's final names to its importers) and apply.js (to write
// code). Order: module-level names first (key order), then imports, then
// locals (key order); each rename takes the first collision-free suffix.
// `carried` (binding keys whose names came over from the previous release)
// go first within each group, so a new binding never takes a name an
// existing one already had; it gets the suffix instead.
import path from "node:path";
import { resolveSpec, SRC } from "./lib.js";

const byKey = (a, b) => a.key - b.key;
const carriedFirst = (carried) => carried ? (a, b) => (carried.has(b.key) - carried.has(a.key)) || a.key - b.key : byKey;

// Apply desired module-level names {orig: desired}; returns {orig: final}.
export function finalTopNames(model, desired, carried = null) {
  const final = {};
  const tops = model.binds.filter((b) => b.top && b.kind !== "module" && b.scope !== null).sort(carriedFirst(carried));
  for (const b of tops) {
    const want = desired[b.orig];
    final[b.orig] = want ? model.rename(b, want) : b.name;
  }
  return final;
}

// [binding, desired] for every import binding whose dependency has a final
// name for the imported export.
export function importDesired(model, mod, names, index, carried = null) {
  const out = [];
  const file = path.join(SRC, mod);
  for (const b of model.binds) {
    if (b.kind !== "module") continue;
    const spec = b.declNode;
    const decl = b.babel.path.parent;
    const target = resolveSpec(decl.source.value, file);
    if (!target) continue;
    const dep = path.relative(SRC, target);
    const depIndex = index.modules[dep];
    if (!depIndex) continue;
    let exported;
    if (spec.type === "ImportSpecifier") exported = spec.imported.name ?? spec.imported.value;
    else if (spec.type === "ImportDefaultSpecifier") exported = "default";
    else continue; // namespace import: keep
    const local = depIndex.exports[exported];
    const fin = local && names[dep]?.final?.[local];
    if (fin && fin !== b.name) out.push([b, fin]);
  }
  const order = carriedFirst(carried);
  return out.sort((a, b) => order(a[0], b[0]));
}

export function applyLocals(model, locals, carried = null) {
  const ls = model.binds.filter((b) => !b.top && b.scope !== null && locals[b.key]).sort(carriedFirst(carried));
  for (const b of ls) model.rename(b, locals[b.key]);
}
