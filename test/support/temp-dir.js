// Whether a path lands under the system's temp directory: the check every guard that keeps tests
// off the owner's real config directory uses (preload.js, openai-env.js).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// realpath of the nearest existing ancestor plus the rest, so a path that is not there yet (or a
// symlink into the real config) is judged by where it would really land.
export function resolved(p) {
  const rest = [];
  let cur = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync(cur), ...rest.reverse()); } catch {}
    const up = path.dirname(cur);
    if (up === cur) return path.join(cur, ...rest.reverse());
    rest.push(path.basename(cur));
    cur = up;
  }
}
export const underTemp = (p) => resolved(p).startsWith(fs.realpathSync(os.tmpdir()) + path.sep);
