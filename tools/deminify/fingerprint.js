// Fingerprints a rename must leave byte-identical, in one plain walk of the AST (pre-order, in
// VISITOR_KEYS order: the order @babel/traverse visits in). traverse builds a NodePath for every
// node, which cost seconds per fingerprint on the multi-MB modules.
//   strings: every string-like constant (renames must not touch one; file-renaming passes map
//            path strings first)
//   props:   every name that is NOT a variable (member properties, object/class keys, labels).
//            Only the export-renaming step may change import/export specifier names and namespace
//            reads; those are excluded here and checked by index.js instead.
import * as t from "@babel/types";

const KEYS = t.VISITOR_KEYS;
const KEYED = new Set(["ObjectProperty", "ObjectMethod", "ClassProperty", "ClassMethod", "ClassAccessorProperty", "ClassPrivateProperty", "ClassPrivateMethod"]);
const keyName = (k) => (t.isIdentifier(k) ? "i:" + k.name : t.isStringLiteral(k) ? "s:" + k.value : t.isNumericLiteral(k) ? "n:" + k.value : t.isPrivateName(k) ? "#" + k.id.name : null);

export function fingerprints(ast) {
  const strings = [], props = [];
  const walk = (node) => {
    switch (node.type) {
      case "StringLiteral": strings.push("s:" + node.value); break;
      case "DirectiveLiteral": strings.push("d:" + node.value); break;
      case "TemplateElement": strings.push("t:" + node.value.cooked); break;
      case "RegExpLiteral": strings.push("r:" + node.pattern + "/" + node.flags); break;
      case "NumericLiteral": strings.push("n:" + node.value); break;
      case "BigIntLiteral": strings.push("b:" + node.value); break;
      case "MemberExpression": case "OptionalMemberExpression": if (!node.computed) props.push("m:" + node.property.name); break;
      case "LabeledStatement": props.push("l:" + node.label.name); break;
      default: if (KEYED.has(node.type) && !node.computed) props.push("k:" + keyName(node.key));
    }
    for (const k of KEYS[node.type] ?? []) {
      const v = node[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") walk(c); }
      else if (v && typeof v.type === "string") walk(v);
    }
  };
  walk(ast);
  return { strings, props };
}

export const stringFingerprint = (ast) => fingerprints(ast).strings;
export const propFingerprint = (ast) => fingerprints(ast).props;
