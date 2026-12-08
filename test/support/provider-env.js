// The first import of every providers-* test: the fake provider on, and a throwaway config
// directory, so no test writes into the real one.
//
// Why the cleanup is a watcher process: `bun test` fires neither `process` "exit" nor
// "beforeExit", and a module evaluated once registers an `afterAll` for the first test file
// that imports it only, so no in-process hook can remove a directory every file shares. A
// watcher waits for this process to end, then removes the directory (it also fires after a crash
// or Ctrl-C; temp-dir.js removeWhenGone). The directory therefore lives as long as the run and
// goes with it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeWhenGone } from "./temp-dir.js";

if (!process.env.MEOWCODE_FAKE_PROVIDER) process.env.MEOWCODE_FAKE_PROVIDER = "http://127.0.0.1:9";

export const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-providers-"));
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(path.join(configDir, "providers"), { recursive: true });
export const windowsFile = path.join(configDir, "providers", "windows.json");

// chmod first (removeWhenGone does): a test may have left providers/ read-only.
removeWhenGone(configDir);
