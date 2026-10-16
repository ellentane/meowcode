// Rebrand inside text assets: the .md/.txt files the code imports as text, and the zstd blobs
// it reads at runtime (skill docs, templates, code samples). The code-level rebrand can't see
// into them; before this, 23 shipped docs still said "Claude Code".
//
// Prose gets every text rule. Code samples carried as assets (`<name>.mjs-<hash>.txt.zst`,
// `.py`, ...) get only PHRASES, whose patterns can't touch an identifier.
import fs from "node:fs";
import path from "node:path";
import { walk, isZstd, looksLikeCode } from "./tree.js";
import { PHRASES, WORDS, RENAMES } from "../../../customize/rebrand.js";

const CODE_SAMPLE = /\.(?:m?js|cjs|tsx?|py|sh|json|ya?ml|toml)(?:-[0-9a-z]+)?\.txt(?:\.zst)?$|\.mjs$/;
const TEXT_ASSET = /\.(?:md|txt|html?)(?:\.zst)?$|\.zst$/;
const BRAND = /Claude Code|Clawd|clawd/g;

function rewrite(text, prose) {
  let t = text, n = 0;
  const swap = (from, to) => { const parts = t.split(from); if (parts.length > 1) { n += parts.length - 1; t = parts.join(to); } };
  for (const [from, to] of PHRASES) swap(from, to);
  if (!prose) return [t, n];
  for (const [from, to] of RENAMES) swap(from, to);
  for (const { re, to } of WORDS) { re.lastIndex = 0; t = t.replace(re, () => { n++; return to; }); }
  return [t, n];
}

function readAsset(file) {
  const buf = fs.readFileSync(file);
  const zst = isZstd(buf);
  return { zst, text: (zst ? Bun.zstdDecompressSync(buf) : buf).toString("utf8") };
}

// `tree`: the openTree the caller edits code through; .mjs assets are code files, so they are
// written through it to keep its copy current
export function rebrandAssets(root, { check = false, tree = null } = {}) {
  let files = 0, edits = 0;
  const left = [];
  for (const rel of walk(root)) {
    if (looksLikeCode(rel) && !rel.endsWith(".min.js") && !rel.endsWith(".mjs")) continue;
    if (!TEXT_ASSET.test(rel) && !rel.endsWith(".mjs")) continue;
    const file = path.join(root, rel);
    let a;
    try { a = readAsset(file); } catch { continue; }
    if (a.text.includes("�")) continue; // binary payload, not text
    if (rel.endsWith(".min.js")) continue; // vendored bundles (mermaid etc.): third-party code
    const prose = !CODE_SAMPLE.test(rel);
    const [next, n] = rewrite(a.text, prose);
    if (check) {
      const hits = prose ? (a.text.match(BRAND) ?? []).length : (a.text.match(/Claude Code/g) ?? []).length;
      if (hits) left.push(`${rel} (${hits})`);
      continue;
    }
    if (!n) continue;
    if (tree && !a.zst && looksLikeCode(rel)) tree.write(rel, next);
    else fs.writeFileSync(file, a.zst ? Bun.zstdCompressSync(Buffer.from(next, "utf8"), { level: 19 }) : Buffer.from(next, "utf8"));
    files++; edits += n;
  }
  return { files, edits, left };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const root = process.argv.slice(2).find((a) => !a.startsWith("--"));
  const r = rebrandAssets(path.resolve(root), { check });
  console.log(check ? (r.left.length ? `assets: brand left in ${r.left.length}: ${r.left.slice(0, 8).join(", ")}` : "assets: clean") : `assets: ${r.edits} edits in ${r.files} files`);
  process.exit(check && r.left.length ? 1 : 0);
}
