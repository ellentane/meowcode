// The one tree walker. "Code" = .js/.mjs/extensionless `cli` that is UTF-8 text; vendor blobs
// named *.min.js are zstd-compressed and are not code.
import fs from "node:fs";
import path from "node:path";

const ZSTD = [0x28, 0xb5, 0x2f, 0xfd];
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export const isZstd = (buf) => buf.length >= 4 && ZSTD.every((b, i) => buf[i] === b);

// every file under root (relative paths, sorted), skipping node_modules
export function walk(root) {
  const out = [];
  const rec = (dir) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== "node_modules") rec(rel); }
      else if (e.isFile()) out.push(rel);
    }
  };
  rec("");
  return out.sort();
}

const CODE_NAME = /\.m?js$/;
export const looksLikeCode = (rel) => CODE_NAME.test(rel) || path.basename(rel) === "cli";

// code files as [rel, text]; binary / compressed files are skipped
export function* codeFiles(root, files = walk(root)) {
  for (const rel of files) {
    if (!looksLikeCode(rel)) continue;
    const buf = fs.readFileSync(path.join(root, rel));
    if (isZstd(buf)) continue;
    let text;
    try { text = UTF8.decode(buf); } catch { continue; }
    yield [rel, text];
  }
}
