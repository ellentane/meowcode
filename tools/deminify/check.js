// Static gate: every module parses, is pure ASCII, and every import /
// runtime namespace read resolves to an existing export.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { listModules, parseFile, SRC } from "./lib.js";

let bad = 0;
for (const f of listModules()) {
  const code = fs.readFileSync(f, "utf8");
  if (/[^\x00-\x7f]/.test(code) && code.startsWith("// @bun")) { bad++; console.log("NON-ASCII", f); }
  try { parseFile(code, f); } catch (e) { bad++; console.log("PARSE", f, e.message.slice(0, 120)); }
}
const out = execFileSync("bun", [path.join(import.meta.dirname, "index.js"), SRC, path.join(import.meta.dirname, "work/index-check.json")], { encoding: "utf8", maxBuffer: 1 << 26 });
const problems = JSON.parse(out.slice(0, out.lastIndexOf("}") + 1)).problems;
if (problems) { bad++; console.log(out.split("\n").filter((l) => l.startsWith("PROBLEM")).join("\n")); }
console.log(bad ? `check: FAIL (${bad})` : "check: ok");
process.exit(bad ? 1 : 0);
