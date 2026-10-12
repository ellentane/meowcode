// Turn matches (match.js) against named trees into naming decisions for a new tree.
//
//   bun transfer.js <idxN> <namesOut> <report.json> <match.json>=<idxR> [<match.json>=<idxR> ...]
//
// Each R is a *named* tree (the previous release's `upstream` commit): a matched binding's name
// is simply the identifier text it has there, so no per-release bookkeeping is needed. Sources
// are tried in order; a binding takes the first confident name, and a real name beats a
// minified-looking one from an earlier source. Imports carry only their order (they take the
// exporter's final name in apply). Contested (<75% of votes) and unmatched bindings stay as they
// are, for the optional naming pass.
import fs from "node:fs";
import path from "node:path";

const [IN, OUT, REPORT, ...SOURCES] = process.argv.slice(2);
const J = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
const nf = (dir, rel) => path.join(dir, rel.replaceAll("/", "__") + ".json");
const minified = (name) => /^[A-Za-z_$][\w$]{0,2}$/.test(name);

const sources = SOURCES.map((s) => {
  const [match, idx] = s.split("=");
  const cache = new Map();
  return { files: J(match).files, idx: (rel) => { if (!cache.has(rel)) cache.set(rel, J(path.join(idx, rel + ".json"))); return cache.get(rel); } };
});
fs.mkdirSync(OUT, { recursive: true });

const rep = { modules: 0, carried: 0, filled: 0, contested: 0, unmapped: 0, imports: 0 };
const nrels = new Set(sources.flatMap((s) => Object.keys(s.files)));
for (const nrel of [...nrels].sort()) {
  const nidx = J(path.join(IN, nrel + ".json"));
  if (!nidx?.binds) continue;
  const chosen = new Map(); // nb -> {name, minified, src}
  const imports = new Set();
  let contested = 0;
  sources.forEach((src, si) => {
    for (const [nb, rrel, rb, v, tot] of src.files[nrel]?.binds ?? []) {
      const rbind = src.idx(rrel)?.binds[rb];
      if (!rbind) continue;
      const isContested = v !== tot && v / tot < 0.75;
      if (nidx.binds[nb][2] === "module") { if (!isContested) imports.add(nb); continue; }
      if (isContested) { if (si === 0) contested++; continue; }
      const name = rbind[1], prev = chosen.get(nb);
      if (!prev || (prev.minified && !minified(name))) chosen.set(nb, { name, minified: minified(name), src: si });
    }
  });
  const out = { top: {}, final: {}, locals: {}, done: {}, carried: [] };
  for (const [nb, { name, src }] of chosen) {
    const [nkey, nname, , ntop] = nidx.binds[nb];
    if (ntop) out.top[nname] = name; else out.locals[nkey] = name;
    out.carried.push(nkey);
    if (src === 0) rep.carried++; else rep.filled++;
  }
  for (const nb of imports) { out.carried.push(nidx.binds[nb][0]); rep.imports++; }
  for (let b = 0; b < nidx.binds.length; b++) if (!chosen.has(b) && !imports.has(b) && nidx.binds[b][2] !== "module") rep.unmapped++;
  rep.contested += contested;
  fs.writeFileSync(nf(OUT, nrel), JSON.stringify(out));
  rep.modules++;
}
fs.writeFileSync(REPORT, JSON.stringify(rep));
console.log(`transfer: ${rep.modules} modules, ${rep.carried} names carried, ${rep.filled} filled from later sources, ${rep.imports} imports ordered, ${rep.contested} contested, ${rep.unmapped} unnamed`);
