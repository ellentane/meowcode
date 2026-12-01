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

// the text of `function name(...) { ... }` (async and generator forms too) or `var name = ...;` at
// the module's top level. A function's `import.meta.require(` becomes `meowRequire(`: `new
// Function` cannot parse `import.meta`, so a test that reaches such a call stands in for it.
function definitionOf(text, name) {
  const id = name.replace(/\$/g, "\\$");
  const fn = new RegExp(`\\n(?:async )?function\\*? ${id}\\(`).exec(text);
  if (fn) return { kind: "function", text: text.slice(fn.index + 1, text.indexOf("\n}\n", fn.index) + 2).replaceAll("import.meta.require(", "meowRequire(") };
  const head = new RegExp(`\\n(?:var|let|const) ${id} = `).exec(text);
  if (!head) return null;
  const rest = text.slice(head.index + head[0].length);
  // a value on one line; an object or array literal; any other value over several lines
  // (`passThroughValue(init(), e => {\n...\n});`), closed by the first line at the start of the
  // module that begins with a closing bracket and ends the statement
  const v = /^([^\n]*);\n/.exec(rest) ?? /^([{[]\n[\s\S]*?\n[}\]]);\n/.exec(rest) ?? /^([^\n]*\n[\s\S]*?\n[}\])][^\n]*?);\n/.exec(rest);
  return v ? { kind: "value", text: v[1] } : null;
}

// A module's text, its imports and its definitions, read once per process for each version of
// the file: a test links the 12 MB engine dozens of times, and each read and scan of it is garbage
// right after. Definitions are pure lookups in the text, so links share them.
const sources = new Map();
function sourceOf(file) {
  const st = fs.statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  let s = sources.get(file);
  if (s?.key !== key) {
    const text = fs.readFileSync(file, "utf8");
    s = { key, text, imports: importsOf(text), defs: new Map() };
    sources.set(file, s);
  }
  return s;
}

// link(SRC, "meowcode-engine.js", stands) -> { get(name), scope }: `get` returns upstream's binding
export async function link(src, rel, stands = {}) {
  const file = path.join(src, rel);
  const { text, imports, defs } = sourceOf(file);
  const modules = new Map();
  await Promise.all([...new Set([...imports.values()].map(([spec]) => spec))].map(async (spec) => {
    try { modules.set(spec, await import(spec.startsWith(".") ? path.resolve(path.dirname(file), spec) : spec)); } catch {}
  }));
  const made = new Map();
  // each name's definition, looked up once: an imported name is read on every access, and each
  // lookup would otherwise scan the module's text again
  const defOf = (name) => {
    if (!defs.has(name)) defs.set(name, definitionOf(text, name));
    return defs.get(name);
  };
  const resolve = (name) => {
    if (Object.hasOwn(stands, name)) return stands[name];
    if (name === "meowRequire") throw new ReferenceError(`${rel}: linked code calls import.meta.require; stand in for meowRequire`);
    if (made.has(name)) return made.get(name);
    const def = defOf(name);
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
