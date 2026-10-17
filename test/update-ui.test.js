// /update's review dialog and chat messages (the parts that are plain functions: the layout of the
// notes, what a message says).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with /update's review is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-update.js`);
const suite = present ? describe : describe.skip;
const load = async (f) => (present ? import(`${SRC}/${f}`) : {});
const { wrapText, reviewLines } = await load("commands/update-command.js");
const { noteView, updateNote } = await load("meow-update.js");

const text = (segs) => segs.map((s) => s.text).join("");

suite("wrapping release notes", () => {
  test("words wrap at the width and `code` keeps its own colour", () => {
    const lines = wrapText("Added `/fold` to fold a long tool result", 14);
    expect(lines.map(text)).toEqual(["Added /fold to", "fold a long", "tool result"]);
    expect(lines[0].find((s) => s.text === "/fold").code).toBe(true);
    expect(lines[0].find((s) => s.text === "Added").code).toBe(false);
  });

  test("a word longer than the line is cut, not dropped", () => {
    expect(wrapText("x " + "a".repeat(25), 10).map(text)).toEqual(["x", "aaaaaaaaaa", "aaaaaaaaaa", "aaaaa"]);
  });
});

suite("the review list", () => {
  const notes = {
    from: "2.1.300", to: "2.1.302", missing: [],
    versions: [
      { version: "2.1.302", notes: [{ text: "Added `/fold`", kind: "new", where: null }, { text: "Fixed a crash", kind: "fixed", where: null }, { text: "Fixed the panel", kind: "fixed", where: "VS Code" }] },
      { version: "2.1.301", notes: [{ text: "Improved startup", kind: "improved", where: null }] },
    ],
    summary: { text: "Adds /fold.", highlights: [["2.1.302", 1]] },
  };
  test("summary first, then what is worth knowing, then every release by kind, other surfaces last", () => {
    const lines = reviewLines(notes, 60).map((l) => (l.prefix ?? "") + text(l.segs));
    expect(lines).toEqual([
      "Adds /fold.", "", "Worth knowing", "◆ Fixed a crash",
      "", "2.1.302", "New (1)", "+ Added /fold", "Fixed (1)", "• Fixed a crash",
      "", "2.1.301", "Improved (1)", "↑ Improved startup",
      "", "Not about the terminal (1)", "· VS Code: Fixed the panel",
    ]);
  });

  test("no summary and unpublished notes are said plainly", () => {
    const l = reviewLines({ ...notes, summary: null, summaryError: "offline", missing: ["2.1.303"] }, 80).map((x) => text(x.segs));
    expect(l[0]).toBe("2.1.303 has no release notes published yet; below is everything up to it.");
    expect(l[2]).toContain("No summary this time (offline)");
    expect(reviewLines({ ...notes, summary: null, versions: [], missing: ["2.1.303"] }, 80).map((x) => text(x.segs))).toEqual(["2.1.303 has no release notes published yet."]);
  });
});

suite("chat messages", () => {
  test("the first message follows the flow", () => {
    const info = { kind: "start", from: "2.1.301", to: "2.1.302" };
    expect(noteView(info, { phase: "checking", from: "2.1.301", to: "2.1.302" }).title).toBe("Checking what's new since 2.1.301");
    const up = noteView(info, { phase: "updating", from: "2.1.301", to: "2.1.302", startedAt: new Date().toISOString(), run: { step: 4, of: 6, stage: "build" } });
    expect(up.detail).toStartWith("4/6 building");
    expect(up.bar).toEqual({ done: 3, of: 6 });
    expect(up.activity).toBe("busy");
    // in another process (a resumed session) it is its saved text
    expect(noteView(info, null, "Checked for updates\nfrom 2.1.301")).toMatchObject({ title: "Checked for updates", detail: "from 2.1.301" });
  });

  test("only outcomes are saved with the conversation", () => {
    expect(updateNote({ flow: "f", kind: "start" }, "x").persist).toBe(false);
    expect("persist" in updateNote({ flow: "f", kind: "done", build: "abcd1234" }, "x")).toBe(false);
    expect(updateNote({ flow: "f", kind: "done", build: "abcd1234" }, "x").meowUpdate.build).toBe("abcd1234");
  });
});
