// Runs upstream's own functions from a built tree, including ones its modules don't export: a
// function is taken from its module's text and evaluated with every name it reads resolved the
// way its module resolves it (its own functions and constants, then its imports, loaded for
// real), except the names a test stands in for. Tests use it where upstream's code reads the
// session's config, which a test process can't open: those leaves are stood in for, and
// everything between them and the test is upstream's.
import fs from "node:fs";
import path from "node:path";

// local -> [specifier, exported name], from `import { a, b as c } from "./x.js";`
function importsOf(text) {
  const out = new Map();
  for (const m of text.matchAll(/^import \{([^}]*)\} from "([^"]+)";$/gm))
    for (const part of m[1].split(",")) {
      const p = part.trim();
      if (!p) continue;
      const [name, local = name] = p.split(/\s+as\s+/);
      out.set(local, [m[2], name]);
    }
  return out;
}

// the text of `function name(...) { ... }` or `var name = ...;` at the module's top level (a value
// on one line, or an object or array literal over several, closed at the start of a line)
function definitionOf(text, name) {
  for (const head of [`\nfunction ${name}(`, `\nasync function ${name}(`]) {
    const at = text.indexOf(head);
    if (at >= 0) return { kind: "function", text: text.slice(at + 1, text.indexOf("\n}\n", at) + 2) };
  }
  const id = name.replace(/\$/g, "\\$");
  const v = new RegExp(`\\n(?:var|let|const) ${id} = ([^\\n]*);\\n`).exec(text) ?? new RegExp(`\\n(?:var|let|const) ${id} = ([{[]\\n[\\s\\S]*?\\n[}\\]]);\\n`).exec(text);
  return v ? { kind: "value", text: v[1] } : null;
}

// link(SRC, "meowcode-engine.js", stands) -> { get(name), scope }: `get` returns upstream's binding
export async function link(src, rel, stands = {}) {
  const file = path.join(src, rel);
  const text = fs.readFileSync(file, "utf8");
  const imports = importsOf(text);
  const modules = new Map();
  await Promise.all([...new Set([...imports.values()].map(([spec]) => spec))].map(async (spec) => {
    try { modules.set(spec, await import(spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : spec)); } catch {}
  }));
  const made = new Map();
  const resolve = (name) => {
    if (Object.hasOwn(stands, name)) return stands[name];
    if (made.has(name)) return made.get(name);
    const def = definitionOf(text, name);
    if (def) {
      const value = new Function("scope", `with (scope) { return (${def.text}); }`)(scope);
      made.set(name, value);
      return value;
    }
    if (imports.has(name)) {
      const [spec, exported] = imports.get(name);
      const mod = modules.get(spec);
      if (mod && exported in mod) return mod[exported];
    }
    throw new ReferenceError(`${rel}: ${name} is neither stood in for, defined there, nor imported`);
  };
  const scope = new Proxy({}, {
    has: (_, k) => typeof k === "string" && (Object.hasOwn(stands, k) || !(k in globalThis)),
    get: (_, k) => (k === Symbol.unscopables ? undefined : resolve(k)),
  });
  return { get: resolve, scope };
}
