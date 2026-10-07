// Property-name fingerprint: every name that is NOT a variable (member
// properties, object/class keys, labels) in source order. Local renaming must
// leave it byte-identical; only the export-renaming step may change the
// import/export specifier names and namespace reads, which are excluded here
// and checked by index.js instead.
import * as t from "@babel/types";
import { traverse } from "./lib.js";

export function propFingerprint(ast) {
  const out = [];
  const key = (k) => (t.isIdentifier(k) ? "i:" + k.name : t.isStringLiteral(k) ? "s:" + k.value : t.isNumericLiteral(k) ? "n:" + k.value : t.isPrivateName(k) ? "#" + k.id.name : null);
  traverse(ast, {
    MemberExpression(p) { if (!p.node.computed) out.push("m:" + p.node.property.name); },
    OptionalMemberExpression(p) { if (!p.node.computed) out.push("m:" + p.node.property.name); },
    "ObjectProperty|ObjectMethod|ClassProperty|ClassMethod|ClassAccessorProperty|ClassPrivateProperty|ClassPrivateMethod"(p) {
      if (!p.node.computed) out.push("k:" + key(p.node.key));
    },
    LabeledStatement(p) { out.push("l:" + p.node.label.name); },
  });
  return out;
}
