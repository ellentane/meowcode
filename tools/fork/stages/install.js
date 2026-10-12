// install: point ~/.local/share/meowcode/meowcode-current (what the launcher runs) at a verified
// build, atomically. Builds are self-contained, so switching is a symlink flip, and so is a
// rollback. Open sessions keep the binary they started with.
//
//   install(id)   builds/<id>/meowcode becomes current; the previous one stays for rollback
//   rollback()    back to the previous build in the history
//   prune()       keep the current build and the two before it
import fs from "node:fs";
import path from "node:path";
import { CURRENT, at } from "../lib/store.js";
import { readState, updateState } from "../lib/state.js";
import { log } from "../lib/run.js";

export const buildBin = (id) => at("builds", id, "meowcode");

function pointCurrent(target) {
  const tmp = `${CURRENT}.${process.pid}.tmp`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, CURRENT); // rename(2) over the old link: no moment without a binary
}

export function install(id, version) {
  const bin = buildBin(id);
  if (!fs.existsSync(bin)) throw new Error(`no build ${id}`);
  pointCurrent(bin);
  const st = updateState((s) => ({
    installed: { id, version, at: new Date().toISOString() },
    history: [...(s.history ?? []).filter((x) => x !== id), id].slice(-10),
  }));
  log(`installed ${id}: ${CURRENT} -> ${bin}`);
  prune(st);
  return st.installed;
}

export function rollback() {
  const st = readState();
  const history = (st.history ?? []).filter((id) => fs.existsSync(buildBin(id)));
  const cur = st.installed?.id;
  const i = history.lastIndexOf(cur);
  const prev = i > 0 ? history[i - 1] : null;
  if (!prev) throw new Error("no earlier build to roll back to");
  pointCurrent(buildBin(prev));
  const version = prev.split("-")[0];
  updateState({ installed: { id: prev, version, at: new Date().toISOString() }, history: history.filter((x) => x !== cur) });
  log(`rolled back ${cur} -> ${prev}`);
  return { from: cur, to: prev };
}

export function prune(st = readState()) {
  const keep = new Set((st.history ?? []).slice(-3));
  if (st.installed?.id) keep.add(st.installed.id);
  const dir = at("builds");
  if (!fs.existsSync(dir)) return [];
  const removed = [];
  for (const id of fs.readdirSync(dir)) {
    if (keep.has(id)) continue;
    fs.rmSync(path.join(dir, id), { recursive: true, force: true });
    removed.push(id);
  }
  if (removed.length) log(`pruned builds: ${removed.join(", ")}`);
  return removed;
}
