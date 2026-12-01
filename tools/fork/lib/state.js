// The store's small shared state (store/state.json), read by the CLI, the /update command and the
// statusline. Writes are atomic (temp file + rename) and serialized by a lock, so the TUI and a
// background update never lose each other's fields.
//
//   installed  {id, version, at}         what meowcode-current points at
//   history    [id, ...]                 installs, oldest first (rollback walks it back)
//   latest     {version, at}             last release check
//   run        {pid, label, stage, step, of, at} | absent
//   last       {ok, id?, error?, at, log}  how the last update ended
//   verified   {id: {at, tests}}         builds that passed verify (the last few), with the hash of
//                                        the test suite they passed (lib/suite.js)
//   drilled    {id: at}                  builds whose drill passed (the last few): not drilled again
import fs from "node:fs";
import path from "node:path";
import { at } from "./store.js";
import { readJSON, writeJSON } from "./run.js";

export const STATE = at("state.json");
const LOCK = at("state.lock");

function withLock(fn) {
  fs.mkdirSync(path.dirname(LOCK), { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" }); break; }
    catch {
      const pid = Number(fs.readFileSync(LOCK, "utf8") || 0);
      let alive = false; try { process.kill(pid, 0); alive = pid > 0; } catch {}
      if (!alive || i > 200) { fs.rmSync(LOCK, { force: true }); continue; }
      Bun.sleepSync(10);
    }
  }
  try { return fn(); } finally { fs.rmSync(LOCK, { force: true }); }
}

export const readState = () => readJSON(STATE, {});
export const updateState = (patch) => withLock(() => {
  const cur = readState();
  const next = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  writeJSON(STATE, next);
  return next;
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

// One pipeline run at a time (update, build, the naming pass): the check and the claim happen
// under the state lock, so two runs started together can't both get in. Released on exit.
// `preempt`: labels of runs this one stops and replaces (an update doesn't wait for the background
// naming pass of the release before it: its answers are cached, so a later pass picks them up).
export function claimRun(fields = {}, { preempt = [] } = {}) {
  const holder = readState().run;
  if (holder?.pid && holder.pid !== process.pid && alive(holder.pid) && preempt.some((p) => (holder.label ?? "").split(" ")[0] === p)) {
    try { process.kill(holder.pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 300 && alive(holder.pid); i++) Bun.sleepSync(50);
  }
  updateState((s) => {
    if (s.run?.pid && s.run.pid !== process.pid && alive(s.run.pid)) throw new Error(`${s.run.label ?? "an update"} is already running (pid ${s.run.pid})`);
    return { run: { pid: process.pid, at: new Date().toISOString(), ...fields } };
  });
  process.on("exit", releaseRun);
}
export function releaseRun() {
  try { if (readState().run?.pid === process.pid) updateState({ run: undefined }); } catch {}
}
