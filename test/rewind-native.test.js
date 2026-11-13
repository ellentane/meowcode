import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

// The release gate supplies the compiled binary and its pyte environment.
// No model calls: the fixture is replayed and only local commands are entered.
test.skipIf(!process.env.MEOWCODE_REWIND_BIN)("compiled rewind survives typo, shutdown and resume without restoring files", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rewind-native-"));
  try {
    const config = path.join(root, "config"), work = path.join(root, "work");
    fs.mkdirSync(config); fs.mkdirSync(work);
    fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, hasSeenAutoDefaultNotice: true, theme: "dark", projects: { [work]: { hasTrustDialogAccepted: true } } }));
    const sessionId = randomUUID(), userId = randomUUID(), thoughtId = randomUUID(), answerId = randomUUID();
    const common = { sessionId, cwd: work, version: "2.1.322", isSidechain: false, timestamp: new Date().toISOString(), userType: "external" };
    const messages = [
      { ...common, type: "user", uuid: userId, parentUuid: null, origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text: "REWIND_KEEP_REQUEST_42" }] } },
      { ...common, type: "assistant", uuid: thoughtId, parentUuid: userId, message: { id: "msg_fixture", role: "assistant", model: "claude-opus-5-5", content: [{ type: "thinking", thinking: "Fixture", signature: "" }], stop_reason: null } },
      { ...common, type: "assistant", uuid: answerId, parentUuid: thoughtId, message: { id: "msg_fixture", role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "REWIND_REMOVE_REPLY_42" }], stop_reason: "end_turn" } },
    ];
    const logDir = path.join(config, "projects", work.replaceAll("/", "-"));
    fs.mkdirSync(logDir, { recursive: true });
    const log = path.join(logDir, `${sessionId}.jsonl`);
    fs.writeFileSync(log, messages.map(m => JSON.stringify(m)).join("\n") + "\n");
    fs.writeFileSync(path.join(work, "source.txt"), "UNCOMMITTED_WORK");
    const env = { ...process.env, CLAUDE_CONFIG_DIR: config, MEOWCODE_CAT: "off", ANTHROPIC_API_KEY: "" };
    for (const key of Object.keys(env)) if (/^(?:KITTY_|WEZTERM_|GHOSTTY_|ITERM_|TMUX|TERM_PROGRAM|CLAUDECODE$|CLAUDE_CODE_)/.test(key)) delete env[key];
    const python = process.env.MEOWCODE_REWIND_PYTHON || "python3";
    const harness = new URL("../scripts/pty-harness.py", import.meta.url).pathname;
    const run = (seconds, extra = []) => spawnSync(python, [harness, "--cols", "120", "--rows", "40", "--seconds", String(seconds), ...extra, "--", process.env.MEOWCODE_REWIND_BIN, "--safe-mode", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--tools", "", "--resume", sessionId], { cwd: work, env, encoding: "utf8", timeout: 22000, maxBuffer: 4 * 1024 * 1024 });
    const first = run(13, ["--snap", "2", "--keys", "3:/rewind typo\\r", "--keys", "7:/rewind last\\r"]);
    expect(first.status).toBe(0);
    expect(first.stderr).toContain("REWIND_REMOVE_REPLY_42");
    expect(first.stdout).toContain("Rewound the latest assistant response.");
    expect(first.stdout).toContain("REWIND_KEEP_REQUEST_42");
    expect(first.stdout).not.toContain("REWIND_REMOVE_REPLY_42");
    const resumed = run(7);
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toContain("REWIND_KEEP_REQUEST_42");
    expect(resumed.stdout).not.toContain("REWIND_REMOVE_REPLY_42");
    expect(fs.readFileSync(path.join(work, "source.txt"), "utf8")).toBe("UNCOMMITTED_WORK");
    const checkpoints = fs.readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(row => row.type === "last-prompt" && row.explicit);
    expect(checkpoints.at(-1)?.leafUuid).toBe(userId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 45000);
