// Token-sequence alignment shared by match.js and rebrand.js.
// align(a, as, ae, b, bs, be, out) pushes index pairs (i, j) of equal
// elements of a[as..ae) and b[bs..be): common prefix/suffix, then tokens
// unique in both ranges as anchors (longest increasing chain), then Myers
// inside the gaps. Elements are compared with ===, so callers pass interned
// numbers (or strings).

export const stats = { gaveUp: 0 };

function myers(a, as, ae, b, bs, be, maxD, out) {
  const n = ae - as, m = be - bs, off = maxD + 1, v = new Int32Array(2 * maxD + 3), trace = [];
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(off - d, off + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[as + x] === b[bs + y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) {
        let cx = n, cy = m;
        for (let e = d; e > 0; e--) {
          const pv = trace[e], ck = cx - cy, get = (kk) => pv[kk + e];
          const pk = ck === -e || (ck !== e && get(ck - 1) < get(ck + 1)) ? ck + 1 : ck - 1;
          const px = get(pk), py = px - pk, sx = pk === ck + 1 ? px : px + 1, sy = sx - ck;
          while (cx > sx && cy > sy) { cx--; cy--; out.push(as + cx, bs + cy); }
          cx = px; cy = py;
        }
        while (cx > 0 && cy > 0) { cx--; cy--; out.push(as + cx, bs + cy); }
        return true;
      }
    }
  }
  return false;
}

function lis(seq) { // longest chain increasing in seq[i][1]
  const tails = [], prev = new Array(seq.length);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (seq[tails[mid]][1] < seq[i][1]) lo = mid + 1; else hi = mid; }
    prev[i] = lo ? tails[lo - 1] : -1; tails[lo] = i;
  }
  const res = [];
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) res.push(seq[i]);
  return res.reverse();
}

export function align(a, as, ae, b, bs, be, out, depth = 0) {
  while (as < ae && bs < be && a[as] === b[bs]) out.push(as++, bs++);
  while (as < ae && bs < be && a[ae - 1] === b[be - 1]) out.push(--ae, --be);
  const n = ae - as, m = be - bs;
  if (!n || !m) return;
  if (n + m <= 4000 || depth > 8) { if (!myers(a, as, ae, b, bs, be, Math.min(n + m, 4000), out)) stats.gaveUp++; return; }
  const ca = new Map(), cb = new Map();
  for (let i = as; i < ae; i++) { const k = a[i]; ca.set(k, ca.has(k) ? -1 : i); }
  for (let j = bs; j < be; j++) { const k = b[j]; cb.set(k, cb.has(k) ? -1 : j); }
  const anchors = [];
  for (const [k, i] of ca) if (i >= 0) { const j = cb.get(k); if (j !== undefined && j >= 0) anchors.push([i, j]); }
  anchors.sort((x, y) => x[0] - y[0]);
  const chain = lis(anchors);
  if (!chain.length) { if (!myers(a, as, ae, b, bs, be, 4000, out)) stats.gaveUp++; return; }
  let pa = as, pb = bs;
  for (const [i, j] of chain) { align(a, pa, i, b, pb, j, out, depth + 1); out.push(i, j); pa = i + 1; pb = j + 1; }
  align(a, pa, ae, b, pb, be, out, depth + 1);
}
