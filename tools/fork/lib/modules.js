// Program modules of a tree, by the same rule as tools/deminify/lib.js listModules:
// every .js/.mjs (recursive, no node_modules), plus the extensionless entry `cli`,
// minus vendored *.min.js bundles. Prints paths relative to the root, largest last.
//   bun modules.js <root>
import fs from "node:fs";
import path from "node:path";
export function listModules(root) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); }
      else if ((/\.(m?js)$/.test(e.name) || (d === root && e.name === "cli")) && !/\.min\.js$/.test(e.name)) out.push(path.relative(root, p));
    }
  };
  walk(root);
  return out.sort();
}
if (import.meta.main) {
  const root = path.resolve(process.argv[2]);
  const mods = listModules(root).map((r) => [fs.statSync(path.join(root, r)).size, r]).sort((a, b) => a[0] - b[0]);
  console.log(mods.map(([s, r]) => `${s} ${r}`).join("\n"));
}
