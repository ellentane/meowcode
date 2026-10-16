// Transfer bindings from a reference tree R to a new tree N (both indexed by idx.js).
//   bun match.js <idxR> <idxN> <out.json>
// 1. Statements whose name-free hash is unique in both trees pair directly;
//    each N file then gets affinity to the R files its paired code came from.
// 2. Repeated hashes, then literal-insensitive hashes, pair inside those files.
// 3. Changed statements pair by declared binding (learned from references so
//    far), by position between paired neighbours, or (large ones) by content,
//    then align token by token (unique-token anchors, then Myers inside the gaps).
// 4. Every aligned bound token votes N binding -> R binding; bindings are
//    assigned one to one, strongest votes first.
// Output: {files: {nRel: {rel: rRel, cover, binds: [[nb, rRel, rb, votes, total, rName, rTop]]}}, stats}
import fs from "node:fs";
import path from "node:path";
import { align, stats as alignStats } from "./align.js";

// RCHUNKS (optional): {path in R: original chunk name} (.chunks.json of a named tree)
const [IR, IN, OUT, RCHUNKS] = process.argv.slice(2);
const t0 = Date.now();
const log = (...a) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

function loadIndex(dir) {
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".json")) files.push(p); } };
  walk(dir);
  return files.sort().map((p, fi) => {
    const x = JSON.parse(fs.readFileSync(p, "utf8"));
    if (x.error) return { rel: x.rel, fi, binds: [], stmts: [], tk: new Int32Array(0), tb: new Int32Array(0) };
    return { rel: x.rel, fi, binds: x.binds, tk: Int32Array.from(x.tk), tb: Int32Array.from(x.tb),
      stmts: x.stmts.map(([h, hn, s, e, a, b, decl], i) => ({ h, hn, bytes: e - s, a, b, decl, i, fi, pair: null })) };
  });
}
const R = loadIndex(IR), N = loadIndex(IN);
log(`loaded R ${R.length} files, N ${N.length} files`);
const SH = 2 ** 21;
const id = (fi, b) => fi * SH + b;

// --- 1. globally unique exact pairs
const group = (T, k) => { const m = new Map(); for (const f of T) for (const s of f.stmts) { const l = m.get(s[k]); if (l) l.push(s); else m.set(s[k], [s]); } return m; };
const RH = group(R, "h"), NH = group(N, "h"), RHN = group(R, "hn");
const usedR = new Set();
const pair = (n, r, how) => { n.pair = r; n.how = how; usedR.add(r); };
for (const [h, ns] of NH) { const rs = RH.get(h); if (ns.length === 1 && rs?.length === 1) pair(ns[0], rs[0], "exact"); }

// file affinity: R files ranked by bytes of N's paired code
// Bun names chunks by content hash, so a chunk that did not change keeps its file name (across
// releases, and always within one): an R file with the same, unique basename is a fallback
// affinity for files whose code alone can't decide (`function $0() { return true; }`).
const base = (rel) => rel.slice(rel.lastIndexOf("/") + 1);
const rChunk = RCHUNKS && fs.existsSync(RCHUNKS) ? JSON.parse(fs.readFileSync(RCHUNKS, "utf8")) : {};
const rByName = new Map();
for (const f of R) { const b = rChunk[f.rel] ?? base(f.rel); rByName.set(b, rByName.has(b) ? -1 : f.fi); }
const affinity = (f) => {
  const c = new Map();
  for (const s of f.stmts) if (s.pair) c.set(s.pair.fi, (c.get(s.pair.fi) ?? 0) + s.bytes);
  const out = [...c.entries()].sort((a, b) => b[1] - a[1]).map(([fi]) => fi);
  const same = /^chunk-[a-z0-9]+\.js$/.test(base(f.rel)) ? rByName.get(base(f.rel)) : undefined;
  if (same !== undefined && same >= 0 && !out.includes(same)) out.push(same);
  return out;
};
// --- votes (unique pairs first: they are the context the ambiguous pairs are judged by)
const votes = new Map();
const vote = (nid, rid, w) => { let m = votes.get(nid); if (!m) votes.set(nid, (m = new Map())); m.set(rid, (m.get(rid) ?? 0) + w); };
const alignSame = (nf, s, rf, r) => {
  for (let k = 0; k < s.b - s.a; k++) { const nb = nf.tb[s.a + k], rb = rf.tb[r.a + k]; if (nb >= 0 && rb >= 0) vote(id(nf.fi, nb), id(rf.fi, rb), 2); }
};
const best = (nid) => { const m = votes.get(nid); if (!m) return null; let bo = null, bv = 0; for (const [o, v] of m) if (v > bv) { bo = o; bv = v; } return bo; };
for (const f of N) for (const s of f.stmts) if (s.pair) alignSame(f, s, R[s.pair.fi], s.pair);

// --- 2. repeated hashes and literal-only changes, inside affine files
// Same-shape statements (`function $0(){return $1()||$2()}`) are told apart by what their
// bound tokens already map to: a candidate whose callees/neighbours agree with the votes so
// far wins; one that contradicts them loses. A tie between candidates that bind names is
// left for the position pass (paired neighbours), never broken by file order: that is how
// areBetasEnabledForProvider once inherited isAutoMemoryDisabled.
const hasBound = (f, s) => { for (let k = s.a; k < s.b; k++) if (f.tb[k] >= 0) return true; return false; };
const context = (nf, s, rf, r) => {
  let score = 0;
  const n = Math.min(s.b - s.a, r.b - r.a);
  for (let k = 0; k < n; k++) {
    const nb = nf.tb[s.a + k], rb = rf.tb[r.a + k];
    if (nb < 0 || rb < 0) continue;
    const b = best(id(nf.fi, nb));
    if (b == null) continue;
    score += b === id(rf.fi, rb) ? 1 : -1;
  }
  return score;
};
for (let pass = 0; pass < 3; pass++) {
  let got = 0;
  for (const [key, how] of [["h", "exact"], ["hn", "literal"]]) {
    const RM = key === "h" ? RH : RHN;
    for (const f of N) {
      const aff = affinity(f);
      const rank = new Map(aff.map((fi, i) => [fi, i]));
      for (const s of f.stmts) {
        if (s.pair) continue;
        const cands = (RM.get(s[key]) ?? []).filter((r) => !usedR.has(r));
        if (!cands.length) continue;
        const inAff = cands.filter((r) => rank.has(r.fi)).sort((a, b) => rank.get(a.fi) - rank.get(b.fi) || a.i - b.i);
        let pick = null;
        if (cands.length === 1 && (key === "h" || (NH.get(s.h)?.length ?? 0) === 1)) pick = cands[0];
        else if (inAff.length === 1) pick = inAff[0];
        else if (inAff.length > 1) {
          if (!hasBound(f, s)) pick = inAff[0]; // nothing named here: order is harmless
          else {
            const scored = inAff.slice(0, 24).map((r) => [context(f, s, R[r.fi], r), r]).sort((a, b) => b[0] - a[0]);
            if (scored[0][0] > 0 && scored[0][0] > scored[1][0]) pick = scored[0][1];
          }
        }
        if (!pick) continue;
        pair(s, pick, how);
        alignSame(f, s, R[pick.fi], pick);
        got++;
      }
    }
  }
  if (!got) break;
}
log("statement pairing (exact/literal) done");

// --- 3. alignment of changed statements
const alignPair = (nf, s, rf, r) => {
  const out = [];
  align(nf.tk, s.a, s.b, rf.tk, r.a, r.b, out);
  for (let k = 0; k < out.length; k += 2) { const nb = nf.tb[out[k]], rb = rf.tb[out[k + 1]]; if (nb >= 0 && rb >= 0) vote(id(nf.fi, nb), id(rf.fi, rb), 1); }
};

const declOf = new Map(); for (const f of R) for (const s of f.stmts) for (const d of s.decl) declOf.set(id(f.fi, d), s);
const bags = new WeakMap(); // statement -> its unbound token keys (a bag: order and names ignored)
const keyBag = (f, s) => { let m = bags.get(s); if (m) return m; m = new Map(); for (let k = s.a; k < s.b; k++) if (f.tb[k] < 0) m.set(f.tk[k], (m.get(f.tk[k]) ?? 0) + 1); bags.set(s, m); return m; };
const jacc = (x, y) => { let i = 0, u = 0; for (const [k, v] of x) { const w = y.get(k) ?? 0; i += Math.min(v, w); u += Math.max(v, w); } for (const [k, w] of y) if (!x.has(k)) u += w; return u ? i / u : 0; };
const take = (f, s, r, how) => { pair(s, r, how); alignPair(f, s, R[r.fi], r); };
// c) below: a bag of tokens says little about a short statement (syntax dominates it), so only
// statements of 2 KB and more pair by content
const CONTENT_MIN = 2000;
for (let pass = 0; pass < 3; pass++) {
  let got = 0;
  for (const f of N) {
    for (const s of f.stmts) { // a) by declared binding
      if (s.pair) continue;
      for (const d of s.decl) { const ob = best(id(f.fi, d)); const r = ob != null && declOf.get(ob); if (r && !usedR.has(r)) { take(f, s, r, "decl"); got++; break; } }
    }
    const st = f.stmts;
    for (let i = 0; i < st.length; i++) { // b) by position between paired neighbours
      const s = st[i];
      if (s.pair) continue;
      let p = i - 1; while (p >= 0 && !st[p].pair) p--;
      let q = i + 1; while (q < st.length && !st[q].pair) q++;
      const before = p >= 0 ? st[p].pair : null, after = q < st.length ? st[q].pair : null;
      const rfi = before?.fi ?? after?.fi;
      if (rfi == null) continue;
      const list = R[rfi].stmts;
      const lo = before && before.fi === rfi ? before.i + 1 : 0, hi = after && after.fi === rfi ? after.i : list.length;
      if (hi - lo > 200 || hi <= lo) continue;
      const ks = keyBag(f, s);
      let bo = null, bj = 0.3;
      for (let j = lo; j < hi; j++) { const r = list[j]; if (usedR.has(r)) continue; const v = jacc(ks, keyBag(R[rfi], r)); if (v > bj) { bj = v; bo = r; } }
      if (bo) { take(f, s, bo, "position"); got++; }
    }
    // c) by content. A vendored CommonJS module is one top-level statement (`var x = C(function
    // (exports) {...})`, up to ~70 KB); a library upgrade changes a whole run of them, too long
    // for b)'s neighbour window, so none paired and none of their bindings were named. A large
    // statement pairs with the unused statement of similar size in the files its code came from
    // whose bag of tokens is clearly the most alike (not merely the best of several look-alikes).
    const aff = affinity(f).slice(0, 3);
    for (const s of st) {
      if (s.pair || s.bytes < CONTENT_MIN) continue;
      const ks = keyBag(f, s);
      let bo = null, bj = 0, second = 0;
      for (const rfi of aff) for (const r of R[rfi].stmts) {
        if (usedR.has(r) || r.bytes < s.bytes / 2 || r.bytes > s.bytes * 2) continue;
        const v = jacc(ks, keyBag(R[rfi], r));
        if (v > bj) { second = bj; bj = v; bo = r; } else if (v > second) second = v;
      }
      if (bo && bj >= 0.6 && bj - second >= 0.1) { take(f, s, bo, "content"); got++; }
    }
  }
  log(`changed-statement pass ${pass}: ${got} paired`);
  if (!got) break;
}

// --- 4. one-to-one assignment, strongest first
const cand = [];
for (const [nid, m] of votes) { let tot = 0; for (const v of m.values()) tot += v; for (const [rid, v] of m) cand.push([v, nid, rid, tot]); }
cand.sort((x, y) => y[0] - x[0] || y[0] / y[3] - x[0] / x[3]);
const assigned = new Map(), takenR = new Set();
for (const [v, nid, rid, tot] of cand) { if (assigned.has(nid) || takenR.has(rid)) continue; assigned.set(nid, [rid, v, tot]); takenR.add(rid); }

// --- output
const files = {}, st = { bindings: 0, mapped: 0, lowConf: 0, stmts: 0, bytes: 0, how: {}, howBytes: {}, unpaired: 0, unpairedBytes: 0, gaveUp: alignStats.gaveUp };
for (const f of N) {
  const aff = affinity(f);
  const cover = new Map();
  for (const s of f.stmts) if (s.pair) cover.set(s.pair.fi, (cover.get(s.pair.fi) ?? 0) + s.bytes);
  const bytes = f.stmts.reduce((a, s) => a + s.bytes, 0);
  const binds = [];
  for (let b = 0; b < f.binds.length; b++) {
    const a = assigned.get(id(f.fi, b));
    st.bindings++;
    if (!a) continue;
    st.mapped++;
    if (a[1] / a[2] < 0.6) st.lowConf++;
    const rf = R[Math.floor(a[0] / SH)], rb = a[0] % SH;
    binds.push([b, rf.rel, rb, a[1], a[2], rf.binds[rb]?.[1], rf.binds[rb]?.[3]]);
  }
  for (const s of f.stmts) {
    st.stmts++; st.bytes += s.bytes;
    if (s.pair) { st.how[s.how] = (st.how[s.how] ?? 0) + 1; st.howBytes[s.how] = (st.howBytes[s.how] ?? 0) + s.bytes; }
    else { st.unpaired++; st.unpairedBytes += s.bytes; }
  }
  const changed = f.stmts.filter((s) => s.pair && (s.how === "decl" || s.how === "position")).map((s) => [s.i, R[s.pair.fi].rel, s.pair.i, s.how]);
  const added = f.stmts.filter((s) => !s.pair).map((s) => s.i);
  // bytes of each R file's code this N file took over (placement: an R location goes to the N
  // file holding most of *its* code, not to whichever small file is wholly made of it)
  const rbytes = [...cover.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([fi, b]) => [R[fi].rel, b, R[fi].stmts.reduce((a, s) => a + s.bytes, 0)]);
  files[f.rel] = { rel: aff.length ? R[aff[0]].rel : null, cover: aff.length ? (cover.get(aff[0]) / (bytes || 1)) : 0, others: aff.slice(1, 4).map((fi) => R[fi].rel), rbytes, binds, changed, added };
}
const removed = {};
for (const f of R) { const r = f.stmts.filter((s) => !usedR.has(s)).map((s) => s.i); if (r.length) removed[f.rel] = r; }
fs.writeFileSync(OUT, JSON.stringify({ files, removed, stats: st }));
log(`bindings ${st.bindings}, mapped ${st.mapped} (${(100 * st.mapped / st.bindings).toFixed(2)}%), low-confidence ${st.lowConf}, unpaired stmts ${st.unpaired} (${(st.unpairedBytes / 1e6).toFixed(2)} MB of ${(st.bytes / 1e6).toFixed(1)}), align gave up ${alignStats.gaveUp}`);
log("pairs by kind:", JSON.stringify(st.how));
