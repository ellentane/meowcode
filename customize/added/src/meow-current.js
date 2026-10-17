// The build new Meowcode sessions start: ~/.local/share/meowcode/meowcode-current, the link
// `bun fork update` repoints when it installs a release (the launcher runs it). Upstream relaunches
// "the installed version" for /restart and friends; for a fork build that is this link, not the
// running binary's own path (an older build once an update has installed).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MEOWCODE_CURRENT = path.join(os.homedir(), ".local/share/meowcode/meowcode-current");

// null when not running a fork build (from source) or when nothing is installed
export function meowcodeCurrent() {
  if (typeof MEOWCODE_BUILD_ID !== "string") return null;
  try { fs.accessSync(MEOWCODE_CURRENT, fs.constants.X_OK); return MEOWCODE_CURRENT; } catch { return null; }
}

// /restart: in an interactive terminal with an installed build to restart on
export function canRestartOnCurrent() {
  return Boolean(process.stdout.isTTY && process.stdin.isTTY) && meowcodeCurrent() !== null;
}
