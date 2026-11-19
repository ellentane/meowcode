// Upstream can load its native addons (clipboard-napi.node, audio-capture.node), behind a flag,
// from the copy its binary embeds: one loader reads `/$bunfs/root/${name}` and dlopens it
// through an unnamed file. The build embeds every file the code reads at the "/$bunfs/root/..."
// path the code names, but it can only see a path written out in full: one built from the name
// is no file to embed, and the build stops on it ("runtime paths name files the tree lacks:
// ${name}"). Here the loader names, in full, each addon its callers pass it
// (`{ "clipboard-napi.node": "/$bunfs/root/clipboard-napi.node", ... }[name]`), so the build
// embeds them where the loader reads them. A name no caller passes reads nothing and throws, as a
// file missing from the binary did, and the callers fall back as before. Anchored by the template
// literal (`/$bunfs/root/${`), the loader being the function around it, and the ".node" literals
// it is called with, found through the imports of its module, never by (carried) binding names.
import path from "node:path";
import { escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const ROOT = "/$bunfs/root/";
const MARK = "/* meowcode: the addons named for the build */";
// the path built from the name: `/$bunfs/root/${<name>}`
const TEMPLATE_RE = new RegExp(`\`${escapeRe(ROOT)}\\$\\{([\\w$]+)\\}\``);
// the path once named: `{ "<file>": "/$bunfs/root/<file>", ... }[<name>] /* meowcode ... */`
const NAMED_RE = new RegExp(`\\{[^{}\\n]*\\}\\[([\\w$]+)\\] ${escapeRe(MARK)}`);
const IMPORT_RE = /^import \{([^}]*)\} from "(\.\.?\/[^"]+)";$/gm;

// the loader: the one module building the path, the function around it and the name it takes
function loader(tree) {
  const files = [...new Set([...tree.grepFiles(`\`${ROOT}\${`), ...tree.grepFiles(MARK)])];
  if (files.length !== 1) throw new AnchorMissing(`${files.length} modules load an addon from \`${ROOT}\${name}\`, not one`);
  const [file] = files;
  const text = tree.read(file);
  const site = TEMPLATE_RE.exec(text) ?? NAMED_RE.exec(text);
  if (!site) throw new AnchorMissing(`${file}: the addon's path (\`${ROOT}\${name}\`)`);
  const head = [...text.slice(0, site.index).matchAll(/^function ([\w$]+)\(([\w$]+)\) \{\n/gm)].at(-1);
  if (!head || head[2] !== site[1] || text.slice(head.index, site.index).includes("\n}\n"))
    throw new AnchorMissing(`${file}: the addon's path is not built in a function f(name) from its name`);
  return { file, text, site, name: head[1] };
}

// the files the loader is called with: `<loader>("<file>.node")` in its module and wherever it is
// imported (under whatever local name); a call with anything but a literal can't be named
function addons(tree, file, name) {
  const found = new Set();
  for (const rel of tree.files()) {
    const text = tree.read(rel);
    const locals = rel === file ? [name] : [];
    for (const m of text.matchAll(IMPORT_RE)) {
      if (path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[2])) !== file) continue;
      for (const part of m[1].split(",")) {
        const [imported, local = imported] = part.trim().split(/\s+as\s+/);
        if (imported === name) locals.push(local);
      }
    }
    for (const local of locals) {
      const calls = [...text.matchAll(new RegExp(`(?<![\\w$.])(?<!function )${escapeRe(local)}\\(`, "g"))].length;
      const named = [...text.matchAll(new RegExp(`(?<![\\w$.])${escapeRe(local)}\\("([\\w.-]+\\.node)"\\)`, "g"))].map((m) => m[1]);
      if (named.length !== calls) throw new AnchorMissing(`${rel}: ${calls - named.length} calls of the addon loader ${local} without a "<file>.node" literal`);
      for (const n of named) found.add(n);
    }
  }
  if (!found.size) throw new AnchorMissing(`${file}: no caller loads an addon through ${name}("<file>.node")`);
  for (const n of found) if (!tree.exists(n)) throw new AnchorMissing(`${file}: ${n}, loaded through ${name}, is not in the tree`);
  return [...found].sort();
}

const named = (files, param) => `{ ${files.map((f) => `${JSON.stringify(f)}: ${JSON.stringify(ROOT + f)}`).join(", ")} }[${param}] ${MARK}`;

export default {
  id: "embedded-addons",
  description: "the embedded-addon loader names each addon's path in full, so the build embeds it",
  apply(tree) {
    const { file, text, site, name } = loader(tree);
    const next = text.slice(0, site.index) + named(addons(tree, file, name), site[1]) + text.slice(site.index + site[0].length);
    if (next !== text) tree.write(file, next);
  },
  assert(tree) {
    const left = tree.grepFiles(`\`${ROOT}\${`);
    if (left.length) throw new AnchorMissing(`a path built from a name under ${ROOT} is left in ${left.join(", ")}`);
    const { file, text, site, name } = loader(tree);
    const want = named(addons(tree, file, name), site[1]);
    if (!text.includes(want)) throw new AnchorMissing(`${file}: ${name} does not name its addons (${want})`);
  },
};
