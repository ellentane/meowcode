// Binding model + capture-safe renaming for one module.
//
// Babel's scope analysis runs once, on the unmodified AST. Every binding
// gets a stable key (offset of its declaring identifier in the source) and
// the list of identifier nodes that name it. Renames then mutate those nodes
// directly; Babel's own scope tables are never consulted again, so they may
// go stale. Unresolved names become per-name "global" pseudo-bindings so the
// capture checks also cover globals.
//
// A rename of binding B (declared in scope S) to N is refused when
//   1. another binding of S is already called N, or
//   2. a binding Y called N lives in a scope strictly inside S and some
//      occurrence of B sits inside Y's scope (B's reference would bind to Y),
//   3. a binding X called N lives outside S (or is a global) and some
//      occurrence of X sits inside S (it would bind to B).
import * as t from "@babel/types";
import { parseFile, traverse } from "./lib.js";

export const RESERVED = new Set(`break case catch class const continue debugger default delete do else enum
export extends false finally for function if import in instanceof new null return super switch this throw
true try typeof var void while with yield let static implements interface package private protected public
await async of get set arguments eval undefined NaN Infinity globalThis window self global process console
Bun require module exports __dirname __filename Buffer setTimeout clearTimeout setInterval clearInterval
setImmediate clearImmediate queueMicrotask structuredClone fetch Request Response Headers URL URLSearchParams
TextEncoder TextDecoder AbortController AbortSignal Event EventTarget Error TypeError RangeError SyntaxError
ReferenceError AggregateError Promise Symbol Object Array String Number Boolean Function Map Set WeakMap
WeakSet WeakRef Proxy Reflect JSON Math Date RegExp BigInt Intl ArrayBuffer SharedArrayBuffer DataView
Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array Float32Array Float64Array BigInt64Array
BigUint64Array Uint8ClampedArray Atomics WebAssembly performance navigator crypto atob btoa escape unescape
encodeURI decodeURI encodeURIComponent decodeURIComponent isNaN isFinite parseInt parseFloat Blob File
FormData ReadableStream WritableStream TransformStream WebSocket Worker MessageChannel MessagePort
BroadcastChannel FinalizationRegistry Iterator constructor prototype __proto__ toString valueOf`.split(/\s+/));

export const isIdent = (s) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) && !RESERVED.has(s);

// Identifier positions that are names of something other than a variable.
function isNameOccurrence(path) {
  const { node, parent, key } = path;
  if (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) return !(key === "property" && !parent.computed);
  if (t.isObjectProperty(parent) || t.isObjectMethod(parent) || t.isClassProperty(parent) || t.isClassMethod(parent)
    || t.isClassAccessorProperty(parent) || t.isClassPrivateProperty(parent)) {
    if (key === "key") return parent.computed;
    return true;
  }
  if (t.isLabeledStatement(parent) || t.isBreakStatement(parent) || t.isContinueStatement(parent)) return false;
  if (t.isMetaProperty(parent)) return false;
  if (t.isImportSpecifier(parent) && key === "imported") return false;
  if ((t.isExportSpecifier(parent) || t.isExportNamespaceSpecifier(parent)) && key === "exported") return false;
  if (t.isImportAttribute(parent) && key === "key") return false;
  if (t.isPrivateName(parent)) return false;
  return node.type === "Identifier";
}

export class ModuleModel {
  constructor(code, file) {
    this.file = file;
    this.code = code;
    this.ast = parseFile(code, file);
    this.binds = [];          // all Bind records
    this.byKey = new Map();   // key -> Bind
    this.byName = new Map();  // current name -> Set<Bind>
    this.globals = new Map(); // name -> pseudo Bind (scope null)
    this.program = null;
    const babelToBind = new Map();
    const frozenScopes = new Set();
    const self = this;

    const add = (b) => {
      this.binds.push(b);
      if (b.key != null) this.byKey.set(b.key, b);
      this.index(b);
      return b;
    };
    traverse(this.ast, {
      Program(p) { self.program = p.scope; },
      Scope(p) {
        for (const [name, binding] of Object.entries(p.scope.bindings)) {
          if (babelToBind.has(binding)) continue;
          const id = binding.identifier;
          const b = add({
            key: id.start, name, orig: name, scope: binding.scope, kind: binding.kind,
            top: binding.scope === self.program, occ: [], frozen: false, babel: binding,
            declNode: binding.path.node,
          });
          babelToBind.set(binding, b);
        }
      },
      CallExpression(p) { // direct eval sees every enclosing binding by name
        if (t.isIdentifier(p.node.callee, { name: "eval" }) && !p.scope.getBinding("eval")) {
          for (let s = p.scope; s; s = s.parent) frozenScopes.add(s);
        }
      },
    });
    // Second pass: every name occurrence -> its binding (resolved before any mutation).
    traverse(this.ast, {
      Identifier(p) {
        if (!isNameOccurrence(p)) return;
        const name = p.node.name;
        const binding = p.scope.getBinding(name);
        let b = binding && babelToBind.get(binding);
        if (!b) {
          b = self.globals.get(name);
          if (!b) {
            b = { key: null, name, orig: name, scope: null, kind: "global", top: false, occ: [], frozen: true };
            self.globals.set(name, b);
            self.index(b);
            self.binds.push(b);
          }
        }
        b.occ.push({ node: p.node, scope: p.scope, parent: p.parent, parentKey: p.key, grand: p.parentPath?.parent });
      },
    });
    for (const b of this.binds) if (b.scope && frozenScopes.has(b.scope)) b.frozen = true;
  }

  index(b) {
    let s = this.byName.get(b.name);
    if (!s) this.byName.set(b.name, (s = new Set()));
    s.add(b);
  }

  // Is scope `a` equal to or nested inside scope `s`? (s === null: global)
  static within(a, s) {
    if (s === null) return true;
    for (let x = a; x; x = x.parent) if (x === s) return true;
    return false;
  }

  canRename(b, N) {
    if (!isIdent(N) || b.frozen) return false;
    if (N === b.name) return true;
    const S = b.scope;
    for (const other of this.byName.get(N) ?? []) {
      if (other === b) continue;
      const Y = other.scope;
      if (Y === S) return false; // 1
      if (Y && Y !== S && ModuleModel.within(Y, S)) {
        // 2: Y strictly inside S; does any occurrence of b sit inside Y?
        for (const o of b.occ) if (ModuleModel.within(o.scope, Y)) return false;
      } else {
        // 3: Y outside S (ancestor, unrelated, or global); does any of its occurrences sit inside S?
        for (const o of other.occ) if (ModuleModel.within(o.scope, S)) return false;
      }
    }
    return true;
  }

  // Rename to `desired`, or desired2, desired3, ... whichever is first safe.
  rename(b, desired) {
    if (b.frozen || b.scope === null) return b.name;
    if (!isIdent(desired)) return b.name;
    let N = desired;
    for (let i = 2; !this.canRename(b, N); i++) N = desired + i;
    this.setName(b, N);
    return N;
  }

  setName(b, N) {
    if (N === b.name) return;
    this.byName.get(b.name)?.delete(b);
    b.name = N;
    this.index(b);
    for (const o of b.occ) {
      o.node.name = N;
      const par = o.parent;
      // shorthand `{ x }` / `{ x = 1 }`: key keeps the property name
      if (t.isObjectProperty(par) && par.shorthand && o.parentKey === "value") par.shorthand = false;
      if (t.isAssignmentPattern(par) && t.isObjectProperty(o.grand) && o.grand.shorthand) o.grand.shorthand = false;
    }
  }
}
