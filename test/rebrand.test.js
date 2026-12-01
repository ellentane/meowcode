// The rebrand transform and overlay helpers that every update replays. These pin the
// exceptions down, because a rule that over-reaches breaks behaviour (a renamed path
// segment, header or lock-file token) and one that under-reaches leaks the stock brand.
import { afterAll, test, expect, describe } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyRebrand } from "../tools/fork/lib/rebrand.js";
import { openTree, swapSnippets, setObjectStrings, objectStringsDiffer } from "../tools/fork/lib/patch.js";

// every temp directory a test makes, removed once the file is done
const made = [];
const removeAll = () => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); };
afterAll(removeAll);

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rebrand-test-"));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const rebrand = async (code) => {
  const root = tree({ "m.js": code });
  await applyRebrand(root, { quiet: true });
  return read(root, "m.js");
};

describe("rebrand words", () => {
  test("bare Claude in text becomes Meow", async () => {
    expect(await rebrand('let m = `Claude requested permissions to read ${p}`;')).toBe('let m = `Meow requested permissions to read ${p}`;');
    expect(await rebrand('x("Ask Claude to fix it")')).toBe('x("Ask Meow to fix it")');
  });

  test("model names keep Claude", async () => {
    const code = 'let s = "Claude Opus 4 and Claude 5 family, Claude Fable 5.1";';
    expect(await rebrand(code)).toBe(code);
  });

  test("identifiers, header tokens and functional literals are untouched", async () => {
    const code = [
      "function getClaudeConfigDir() { return Claude; }",
      'let h = { "X-Claude-Code-Ide-Authorization": t, "X-Anthropic-Client": c };',
      'let p = path.join(appData, "Claude");',
      'let g = { groupLabel: "Anthropic" };',
      'let id = ["--id", "Anthropic.Meowcode"];',
    ].join("\n");
    expect(await rebrand(code)).toBe(code);
  });

  test("Anthropic the company becomes Meow", async () => {
    expect(await rebrand('let s = `ask Anthropic for a new URL`;')).toBe('let s = `ask Meow for a new URL`;');
  });

  test("launcher hints name meowcode, everything else claude stays", async () => {
    expect(await rebrand("let s = `\nResume this session with:\nclaude ${worktreeArg}--resume ${id}\n`;"))
      .toBe("let s = `\nResume this session with:\nmeowcode ${worktreeArg}--resume ${id}\n`;");
    expect(await rebrand('let s = "Run `claude doctor` to diagnose";')).toBe('let s = "Run `meowcode doctor` to diagnose";');
    const kept = 'let a = ["~/.claude", "claude.ai", "claude-opus-4", "claude", "@claude review"];';
    expect(await rebrand(kept)).toBe(kept);
  });

  test("a lock token parsed back by a regex keeps its pairing", async () => {
    // written as `claude ${type}` and read with /^claude (agent|session)/: renaming one side breaks it
    const code = "let r = `claude ${lockType} ${name}`;\nlet re = /^claude (?:agent|session) (.+)$/;";
    expect(await rebrand(code)).toBe(code);
  });

  test("clawd renames tree-wide, header line goes", async () => {
    const out = await rebrand("// @bun\n// (c) Anthropic PBC. All rights reserved. Use is subject to x.\n\n// Version: 1\nlet c = theme.clawd_body; var CLAWD_POSES = 1; s.lastClawdEntranceVersion;\n");
    expect(out).toBe("// @bun\n// Version: 1\nlet c = theme.meow_body; var MEOW_POSES = 1; s.lastMeowEntranceVersion;\n");
  });

  test("--check flags what is left", async () => {
    const root = tree({ "m.js": 'let s = "Claude Code says hi to Claude";' });
    expect((await applyRebrand(root, { check: true, quiet: true })).remaining.length).toBeGreaterThan(0);
    await applyRebrand(root, { quiet: true });
    expect((await applyRebrand(root, { check: true, quiet: true })).remaining).toEqual([]);
  });
});

describe("overlay helpers", () => {
  test("setObjectStrings sets by key and reports dropped keys", () => {
    const root = tree({ "t.js": 'var DARK = {\n  claude: "rgb(1,2,3)",\n  text: "rgb(9,9,9)"\n};\n' });
    const t = openTree(root);
    const { missing } = setObjectStrings(t, "DARK", { claude: "rgb(226,112,214)", gone: "x" });
    expect(missing).toEqual(["gone"]);
    expect(read(root, "t.js")).toContain('claude: "rgb(226,112,214)"');
    expect(objectStringsDiffer(t, "DARK", { claude: "rgb(226,112,214)", gone: "x" })).toEqual([]);
  });

  test("swapSnippets is idempotent and reports what upstream rewrote", () => {
    const pair = ['Install it at https://docs/x, then retry"', 'Install it, then retry the step"'];
    const root = tree({ "a.js": `x = "${pair[0]};\ny = "x";` });
    const t = openTree(root);
    expect(swapSnippets(t, [pair])).toEqual([]);
    expect(read(root, "a.js")).toContain(pair[1]);
    expect(swapSnippets(t, [pair])).toEqual([]); // already applied: distinctive new text present
    expect(swapSnippets(t, [["nowhere at all", '"']]).length).toBe(1); // short new text proves nothing
  });

  test("writes refuse raw non-ASCII into @bun modules (Bun reads them as Latin-1)", () => {
    const root = tree({ "b.js": "// @bun\nvar S = \"\\u273B\";\n" });
    const t = openTree(root);
    expect(() => t.write("b.js", "// @bun\nvar S = \"\u2721\";\n")).toThrow(/non-ASCII/);
    t.write("b.js", "// @bun\nvar S = \"\\u2721\";\n");
  });

  test("binary blobs named .js are never read as text", () => {
    const root = tree({});
    fs.writeFileSync(path.join(root, "x.min.js"), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xfe, 0x43, 0x6c, 0x61, 0x75, 0x64, 0x65]));
    expect(openTree(root).grepFiles("Claude")).toEqual([]);
  });
});
