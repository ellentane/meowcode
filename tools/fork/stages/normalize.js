// normalize: make a tree location-independent, with upstream's runtime semantics intact.
//
// Upstream's binary addresses everything as "/$bunfs/root/<path>". A tree may carry that
// prefix or an absolute checkout path standing in for it (the old setup.py form). This
// rewrites every occurrence by what the string is used for:
//
//   module specifiers (import/export/import()/require/import.meta.require)
//       -> relative ("./x.js", "../y/z.js"): the tree runs from anywhere, bundles from anywhere
//   text assets loaded with the bundler's require (.md/.txt/.mjs)
//       -> a static `import asset_x from "./x.md" with { type: "text" }`. Upstream's bundle
//          returned the file's text there; a runtime require from disk does not (Bun parses
//          .md as markdown -> {default: html}, .txt -> {default}, .mjs executes as code)
//   native addons (.node) loaded with the bundler's require
//       -> import.meta.require("./x.node"), relative to the calling module
//   anything else (asset paths read with fs, the hooks worker URL, zstd vendor blobs)
//       -> canonical "/$bunfs/root/<path>". A compiled binary embeds those files at exactly
//          that path (build stage); `fork dev` maps them to the tree on disk.
//
//   bun tools/fork/stages/normalize.js <root> [<prefix>]     (prefix default "/$bunfs/root")
import fs from "node:fs";
import path from "node:path";
import { walk, codeFiles } from "../lib/tree.js";

export const BUNFS = "/$bunfs/root";
const TEXT_ASSET = /\.(md|txt|mjs)$/;
const SPECIFIER_BEFORE = /(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\(|\bimport\.meta\.require\s*\()\s*$/;
const CALL_BEFORE = /([A-Za-z_$][\w$]*)\s*\(\s*$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const relSpec = (fromRel, targetRel) => {
  const r = path.posix.relative(path.posix.dirname(fromRel), targetRel);
  return r.startsWith("../") ? r : `./${r}`;
};
const assetBinding = (targetRel) => `asset_${path.posix.basename(targetRel).replace(/[^A-Za-z0-9]/g, "_")}`;

// where a module's own imports may go: after the leading comment header (keeps `// @bun` first)
function headerEnd(text) {
  const m = /^(?:#![^\n]*\n)?(?:[ \t]*(?:\/\/[^\n]*)?\n)*/.exec(text);
  return m ? m[0].length : 0;
}

export function normalizeFile(rel, text, prefix = BUNFS) {
  const re = new RegExp(`(["'\`])${escapeRe(prefix)}/([^"'\`\\n\\\\]*)\\1`, "g");
  const imports = new Map(); // binding -> spec
  const stats = { specifiers: 0, textAssets: 0, addons: 0, runtime: 0 };
  let out = "", at = 0, m;
  while ((m = re.exec(text))) {
    const [whole, q, target] = m;
    const before = text.slice(Math.max(0, m.index - 48), m.index);
    let start = m.index, repl;
    const call = CALL_BEFORE.exec(before);
    if (SPECIFIER_BEFORE.test(before)) {
      repl = `${q}${relSpec(rel, target)}${q}`;
      stats.specifiers++;
    } else if (call && TEXT_ASSET.test(target)) {
      const name = assetBinding(target);
      imports.set(name, relSpec(rel, target));
      start = m.index - call[0].length;
      // swallow the call's closing paren too
      const close = /^\s*\)/.exec(text.slice(m.index + whole.length));
      if (!close) throw new Error(`${rel}: text asset call without ")": ${call[1]}(${whole}`);
      repl = name;
      re.lastIndex = m.index + whole.length + close[0].length;
      out += text.slice(at, start) + repl;
      at = re.lastIndex;
      stats.textAssets++;
      continue;
    } else if (call && target.endsWith(".node")) {
      start = m.index - call[0].length;
      repl = `import.meta.require(${q}${relSpec(rel, target)}${q}`;
      stats.addons++;
    } else {
      if (prefix === BUNFS) continue; // already canonical
      repl = `${q}${BUNFS}/${target}${q}`;
      stats.runtime++;
    }
    out += text.slice(at, start) + repl;
    at = m.index + whole.length;
  }
  out += text.slice(at);
  if (imports.size) {
    const decl = [...imports].map(([name, spec]) => `import ${name} from "${spec}" with { type: "text" };\n`).join("");
    const h = headerEnd(out);
    out = out.slice(0, h) + decl + out.slice(h);
  }
  return [out, stats];
}

export function normalize(root, prefix = BUNFS) {
  const total = { files: 0, specifiers: 0, textAssets: 0, addons: 0, runtime: 0 };
  for (const [rel, text] of codeFiles(root, walk(root))) {
    if (!text.includes(prefix)) continue;
    const [next, s] = normalizeFile(rel, text, prefix);
    if (next === text) continue;
    fs.writeFileSync(path.join(root, rel), next);
    total.files++;
    for (const k of Object.keys(s)) total[k] += s[k];
  }
  return total;
}

if (import.meta.main) {
  const [root, prefix] = process.argv.slice(2);
  if (!root) { console.error("usage: normalize.js <root> [<prefix>]"); process.exit(2); }
  console.log(JSON.stringify(normalize(path.resolve(root), prefix ?? BUNFS)));
}
