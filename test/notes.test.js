// notes: upstream's changelog between two releases, as /update's review dialog shows it.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseChangelog, classify, releaseNotes, summaryPrompt } from "../tools/fork/stages/notes.js";

// every call gets this directory: the store's own notes/ must never see a test's changelog
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-notes-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const CHANGELOG = `# Changelog

## 2.1.303

- Added \`/fold\` to fold a long tool result
- [VSCode] Fixed the panel losing focus

## 2.1.302

- Fixed Claude Code dropping a queued prompt
  - Fixed nested detail
- Windows: Fixed paths with spaces
- Improved startup time
- Changed \`claude -p\` to start in default mode

## 2.1.301

- Added something already installed
`;
const fakeFetch = (text) => async () => new Response(text);

describe("changelog", () => {
  test("sections become versions with their bullets, nested ones included", () => {
    const m = parseChangelog(CHANGELOG);
    expect([...m.keys()]).toEqual(["2.1.303", "2.1.302", "2.1.301"]);
    expect(m.get("2.1.302")).toHaveLength(5);
  });

  test("a note says what it is and where it applies, in the fork's words", () => {
    expect(classify("[VSCode] Fixed the panel losing focus")).toEqual({ text: "Fixed the panel losing focus", kind: "fixed", where: "VS Code" });
    expect(classify("Windows: Fixed paths with spaces")).toEqual({ text: "Fixed paths with spaces", kind: "fixed", where: "Windows" });
    expect(classify("Fixed Claude Code dropping a queued prompt").text).toBe("Fixed Meowcode dropping a queued prompt");
    expect(classify("Changed `claude -p` to start in default mode")).toEqual({ text: "Changed `meowcode -p` to start in default mode", kind: "changed", where: null });
    expect(classify("Improved startup time").kind).toBe("improved");
    expect(classify("The help screen lists aliases").kind).toBe("other");
  });
});

describe("release range", () => {
  test("takes the releases after the installed one up to the target, newest first, and summarizes once", async () => {
    let asked = 0;
    const ask = async (prompt) => { asked++; expect(prompt).toContain("1. Added `/fold`"); return { summary: "Adds /fold.", highlights: [1, 3, 99] }; };
    const n = await releaseNotes("2.1.301", "2.1.303", { ask, fetchImpl: fakeFetch(CHANGELOG), dir });
    expect(n.versions.map((v) => v.version)).toEqual(["2.1.303", "2.1.302"]);
    expect(n.missing).toEqual([]);
    expect(n.summary.text).toBe("Adds /fold.");
    // numbered 1.. across releases, mapped back to [release, index]; out-of-range numbers dropped
    expect(n.summary.highlights).toEqual([["2.1.303", 0], ["2.1.302", 0]]);
    const again = await releaseNotes("2.1.301", "2.1.303", { ask, fetchImpl: fakeFetch(CHANGELOG), dir });
    expect(again.summary.cached).toBe(true);
    expect(asked).toBe(1);
  });

  test("a release without published notes is reported, and a failed summary still gives the notes", async () => {
    const n = await releaseNotes("2.1.302", "2.1.304", { ask: async () => { throw new Error("offline"); }, fetchImpl: fakeFetch(CHANGELOG), model: "other", dir });
    expect(n.missing).toEqual(["2.1.304"]);
    expect(n.versions.map((v) => v.version)).toEqual(["2.1.303"]);
    expect(n.summary).toBe(null);
    expect(n.summaryError).toBe("offline");
  });

  test("the prompt asks for plain, specific writing", () => {
    const p = summaryPrompt("1", "2", "1. Fixed x");
    expect(p).toContain("No hype");
    expect(p).toContain("Linux");
  });
});
