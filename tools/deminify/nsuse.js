// How a runtime-loaded namespace (import.meta.require(x) / import(x)) is used.
//
// namespaceUse(path) -> { names, sites, opaque, kind }
//   names: export names read from the namespace
//   sites: the nodes that spell those names, for exports.js to rewrite:
//          { node: Identifier, role: "member" }            ns.name
//          { node: Identifier|StringLiteral, role: "key", prop: ObjectProperty }   { name: local }
//   opaque: the namespace escapes somewhere we cannot follow; the target's
//           export names must then stay as they are.
import { isImportMetaRequire } from "./lib.js";

const PROMISE_METHODS = new Set(["then", "catch", "finally"]);

function calleeName(n) {
  return n.type === "MemberExpression" && !n.computed && n.object.type === "Identifier"
    ? n.object.name + "." + n.property.name : null;
}

const res = (names, sites, opaque, kind) => ({ names, sites, opaque, kind });

export function namespaceUse(p) {
  let cur = p;
  if (cur.parentPath.isAwaitExpression()) cur = cur.parentPath;
  const parent = cur.parentPath;
  if (parent.isMemberExpression({ object: cur.node })) {
    if (parent.node.computed) return res([], [], true, parent.node.property.type === "StringLiteral" ? "member-str" : "member-computed");
    const prop = parent.node.property.name;
    if (prop === "then" && !isImportMetaRequire(p.node)) {
      const call = parent.parentPath;
      const fn = call.isCallExpression({ callee: parent.node }) ? call.get("arguments.0") : null;
      if (!fn?.isFunction()) return res([], [], true, "then-nonfn");
      const param = fn.get("params.0");
      if (!param?.node) return res([], [], false, "then-noparam");
      const r = patternUse(param);
      return { ...r, kind: "then-" + r.kind };
    }
    if ((prop === "catch" || prop === "finally") && !isImportMetaRequire(p.node)) {
      return parent.parentPath.parentPath.isExpressionStatement()
        ? res([], [], false, "side-effect-catch") : res([], [], true, "catch-chain");
    }
    return res([prop], [{ node: parent.node.property, role: "member" }], false, "member");
  }
  // const [{a}, b] = await Promise.all([import(x), import(y)])
  if (parent.isArrayExpression() && parent.parentPath.isCallExpression() && calleeName(parent.parentPath.node.callee) === "Promise.all") {
    const idx = parent.node.elements.indexOf(cur.node);
    let call = parent.parentPath;
    if (call.parentPath.isAwaitExpression()) call = call.parentPath;
    const decl = call.parentPath;
    const pat = decl.isVariableDeclarator({ init: call.node }) ? decl.get("id")
      : decl.isAssignmentExpression({ right: call.node }) ? decl.get("left") : null;
    if (pat?.isArrayPattern()) {
      const el = pat.get("elements." + idx);
      if (!el?.node) return res([], [], false, "all-skip");
      const r = patternUse(el);
      return { ...r, kind: "all-" + r.kind };
    }
    return res([], [], true, "all-escapes");
  }
  if (parent.isExpressionStatement() || (parent.isSequenceExpression() && parent.node.expressions.at(-1) !== cur.node)) {
    return res([], [], false, "side-effect");
  }
  let target = null;
  if (parent.isVariableDeclarator({ init: cur.node })) target = parent.get("id");
  else if (parent.isAssignmentExpression({ right: cur.node }) && parent.node.operator === "=") target = parent.get("left");
  if (target) return patternUse(target);
  return res([], [], true, "escapes:" + parent.node.type);
}

// Names read through a binding pattern that receives a namespace object.
function patternUse(target) {
  const names = [], sites = [];
  if (target?.isObjectPattern()) {
    for (const prop of target.node.properties) {
      if (prop.type !== "ObjectProperty" || prop.computed) return res(names, sites, true, "destructure-rest");
      names.push(prop.key.type === "Identifier" ? prop.key.name : prop.key.value);
      sites.push({ node: prop.key, role: "key", prop });
    }
    return res(names, sites, false, "destructure");
  }
  if (target?.isIdentifier()) {
    const binding = target.scope.getBinding(target.node.name);
    if (!binding) return res(names, sites, true, "assign-global");
    for (const ref of binding.referencePaths) {
      const rp = ref.parentPath;
      if (!rp.isMemberExpression({ object: ref.node })) return res(names, sites, true, "var-escapes");
      if (rp.node.computed) return res(names, sites, true, "var-computed");
      if (PROMISE_METHODS.has(rp.node.property.name)) return res(names, sites, true, "var-promise");
      names.push(rp.node.property.name);
      sites.push({ node: rp.node.property, role: "member" });
    }
    return res([...new Set(names)], sites, false, "var");
  }
  return res(names, sites, true, "pattern:" + target?.node?.type);
}
