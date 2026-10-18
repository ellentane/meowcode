// Yolo mode in the permission check (meow-yolo-gate.js): what it does with the decision bypass
// mode was about to make.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with yolo mode is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-yolo-gate.js`);
const suite = present ? describe : describe.skip;
const { yoloDecision } = present ? await import(`${SRC}/meow-yolo-gate.js`) : {};

const bash = { name: "Bash" };
const removal = (circuitBreaker = "dangerousRemoval") => ({ behavior: "ask", message: "Dangerous rm operation", decisionReason: { type: "safetyCheck", reason: "x", circuitBreaker } });

suite("yolo mode's gate", () => {
  test("a command that wrecks the machine is denied, with the reason for the model", () => {
    const d = yoloDecision(bash, { command: "rm -rf ~" }, { behavior: "passthrough" });
    expect(d.behavior).toBe("deny");
    expect(d.message).toStartWith("Yolo mode blocked this command: it deletes your home directory.");
    expect(yoloDecision({ name: "Monitor" }, { command: "dd if=/dev/zero of=/dev/sda" }, undefined).behavior).toBe("deny");
  });

  test("anything else is left to bypass mode, which allows it", () => {
    expect(yoloDecision(bash, { command: "rm -rf node_modules" }, { behavior: "passthrough" })).toBe(null);
    expect(yoloDecision({ name: "Write" }, { file_path: "/etc/x", content: "rm -rf /" }, { behavior: "passthrough" })).toBe(null);
  });

  test("upstream's dangerous-removal question is answered by the guard", () => {
    const d = yoloDecision(bash, { command: 'rm -rf "$OUT"' }, removal());
    expect(d).toMatchObject({ behavior: "allow", updatedInput: { command: 'rm -rf "$OUT"' }, decisionReason: { type: "mode", mode: "bypassPermissions" } });
    // also when it comes from one subcommand of several
    const nested = { behavior: "ask", decisionReason: { type: "subcommandResults", reasons: new Map([["rm -rf $X", removal()], ["ls", { behavior: "allow" }]]) } };
    expect(yoloDecision(bash, { command: "ls; rm -rf $X" }, nested).behavior).toBe("allow");
  });

  test("upstream's other hard stops stay as they are", () => {
    expect(yoloDecision(bash, { command: "cat /etc/hosts" }, removal("outsideReadsBlocked"))).toBe(null);
    const both = { behavior: "ask", decisionReason: { type: "subcommandResults", reasons: new Map([["a", removal()], ["b", removal("restrictedMode")]]) } };
    expect(yoloDecision(bash, { command: "a; b" }, both)).toBe(null);
  });
});
