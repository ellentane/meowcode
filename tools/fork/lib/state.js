// The store's small shared state (store/state.json), read by the CLI, the /update command and the
// statusline. Writes are atomic (temp file + rename) and serialized by a lock, so the TUI and a
// background update never lose each other's fields.
//
//   installed  {id, version, at}         what meowcode-current points at
//   history    [id, ...]                 installs, oldest first (rollback walks it back)
//   latest     {version, at}             last release check
//   run        {pid, label, stage, step, of, at} | absent
//   last       {ok, id?, error?, at, log}  how the last update ended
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
  const next = { ...readState(), ...(typeof patch === "function" ? patch(readState()) : patch) };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  writeJSON(STATE, next);
  return next;
});
