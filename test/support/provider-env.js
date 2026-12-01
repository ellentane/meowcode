// The first import of every providers-* test: the fake provider on, and a throwaway config
// directory, so no test writes into the real one.
//
// Why the cleanup is a watcher process: `bun test` fires neither `process` "exit" nor
// "beforeExit", and a module evaluated once registers an `afterAll` for the first test file
// that imports it only, so no in-process hook can remove a directory every file shares. A
// detached shell waits for this process to end, then removes the directory (it also fires
// after a crash or Ctrl-C). The directory therefore lives as long as the run and goes with it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.MEOWCODE_FAKE_PROVIDER) process.env.MEOWCODE_FAKE_PROVIDER = "http://127.0.0.1:9";

export const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-providers-"));
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(path.join(configDir, "providers"), { recursive: true });
export const windowsFile = path.join(configDir, "providers", "windows.json");

// chmod first: a test may have left providers/ read-only.
const reaper = 'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; chmod -R u+rwx "$2"; rm -rf "$2"';
try {
  const child = spawn("sh", ["-c", reaper, "sh", String(process.pid), configDir], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
} catch {}
