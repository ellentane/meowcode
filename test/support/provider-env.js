// The first import of every providers-* test: the fake provider on, and a throwaway config
// directory, so no test writes into the real one.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

if (!process.env.MEOWCODE_FAKE_PROVIDER) process.env.MEOWCODE_FAKE_PROVIDER = "http://127.0.0.1:9";

export const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-providers-"));
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(path.join(configDir, "providers"), { recursive: true });
export const windowsFile = path.join(configDir, "providers", "windows.json");

process.on("exit", () => {
  try {
    fs.chmodSync(path.join(configDir, "providers"), 0o700); // a test may have left it read-only
  } catch {}
  try {
    fs.rmSync(configDir, { recursive: true, force: true });
  } catch {}
});
