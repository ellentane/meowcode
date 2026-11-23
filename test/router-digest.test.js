import { describe, expect, test } from "bun:test";
import {
  DIGEST_LIMITS,
  buildDigest,
  describeToolCall,
  describeToolResult,
  messageText,
  trimMiddle,
} from "../customize/added/src/meow-router-digest.js";

// Fixtures in real transcript shapes: an assistant message with text, thinking and tool_use
// blocks, and a user message carrying tool_result blocks.
const assistantMessage = (text, calls) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: "private reasoning", signature: "sig" },
    { type: "text", text },
    ...calls.map((c, i) => ({ type: "tool_use", id: `toolu_${i}`, name: c.name, input: c.input })),
  ],
});
const toolResults = (results) => ({
  role: "user",
  content: results.map((r, i) => ({ type: "tool_result", tool_use_id: `toolu_${i}`, content: r.content, is_error: r.is_error })),
});

// What the caller does: join each tool_result to its tool_use by id, into buildDigest's shape.
function stepInputs(assistant, user) {
  const calls = assistant.content.filter((b) => b.type === "tool_use");
  const byId = new Map(calls.map((c) => [c.id, c.name]));
  return {
    assistant: { text: messageText(assistant.content), toolCalls: calls.map(({ name, input }) => ({ name, input })) },
    results: user.content
      .filter((b) => b.type === "tool_result")
      .map((b) => ({ name: byId.get(b.tool_use_id), content: b.content, is_error: b.is_error })),
  };
}

const base = {
  request: "fix the failing parser test",
  baseline: "high",
  caps: ["xhigh"],
  level: "high",
  step: 3,
  minutes: 2.5,
  soFar: { steps: 2, byCategory: { read: 1, edit: 0, shell: 1, agents: 0, other: 0 }, failedSteps: 1 },
  assistant: { text: "", toolCalls: [] },
  results: [],
  recent: [],
};

describe("meow-router-digest", () => {
  test("limits hold the agreed values", () => {
    expect(DIGEST_LIMITS).toEqual({
      request: 1500,
      requestHead: 1200,
      requestTail: 300,
      assistantText: 600,
      toolArg: 200,
      resultLines: 3,
      total: 12000,
    });
  });

  test("trimMiddle keeps short text and joins the ends of long text", () => {
    expect(trimMiddle("abcdef", 3, 3)).toBe("abcdef");
    expect(trimMiddle("abcdefgh", 2, 3)).toBe("ab … fgh");
    expect(trimMiddle("abcdefgh", 4, 0)).toBe("abcd … ");
    expect(trimMiddle(undefined, 2, 2)).toBe("");
  });

  test("messageText reads strings and text blocks only", () => {
    expect(messageText("hello")).toBe("hello");
    const msg = assistantMessage("I will run the tests.", [{ name: "Bash", input: { command: "bun test" } }]);
    expect(messageText(msg.content)).toBe("I will run the tests.");
    expect(messageText([{ type: "text", text: "a" }, { type: "image", source: {} }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(messageText(undefined)).toBe("");
    expect(messageText(42)).toBe("");
  });

  test("keeps a short request whole and trims a long one 1200+300", () => {
    const short = "x".repeat(1500);
    expect(buildDigest({ ...base, request: short })).toContain(short);

    const long = "H".repeat(1200) + "M".repeat(500) + "T".repeat(300);
    const digest = buildDigest({ ...base, request: long });
    expect(digest).toContain("H".repeat(1200) + " … " + "T".repeat(300));
    expect(digest).not.toContain("M");
    expect(digest).not.toContain("H".repeat(1201));
  });

  test("describes tool calls", () => {
    expect(describeToolCall({ name: "Bash", input: { command: "bun test\necho done", description: "run" } })).toBe("Bash: bun test");
    expect(describeToolCall({ name: "Edit", input: { file_path: "/repo/a.js", old_string: "x", new_string: "y" } })).toBe("Edit: /repo/a.js");
    expect(describeToolCall({ name: "Write", input: { file_path: "/repo/b.js", content: "secret body" } })).toBe("Write: /repo/b.js");
    expect(describeToolCall({ name: "Read", input: { file_path: "/repo/c.js" } })).toBe("Read: /repo/c.js");
    expect(describeToolCall({ name: "Grep", input: { pattern: "TODO", path: "src" } })).toBe("Grep: TODO in src");
    expect(describeToolCall({ name: "Agent", input: { description: "find the parser", prompt: "long brief" } })).toBe("Agent: find the parser");
    expect(describeToolCall({ name: "Glob", input: { pattern: "**/*.js" } })).toBe('Glob: {"pattern":"**/*.js"}');
    const wide = describeToolCall({ name: "Other", input: { blob: "z".repeat(1000) } });
    expect(wide.startsWith('Other: {"blob":"zzz')).toBe(true);
    expect(wide.length).toBe("Other: ".length + 200);
    expect(describeToolCall({ name: "Bash", input: { command: "y".repeat(500) } }).length).toBeLessThanOrEqual("Bash: ".length + 203);
  });

  test("reads exit codes and test counts", () => {
    const failing = describeToolResult({ name: "Bash", content: "Exit code 1\n 12 pass\n 2 fail\nRan 14 tests", is_error: true });
    expect(failing.ok).toBe(false);
    expect(failing.exitCode).toBe(1);
    expect(failing.tests).toEqual({ pass: 12, fail: 2 });

    // the exit code is read from the first line only, where upstream writes it for a failed
    // command; a later line that says "Exit code" is the command's own output
    const nonZero = describeToolResult({ name: "Bash", content: "Exit code 2\nsome output" });
    expect(nonZero.ok).toBe(false);
    expect(nonZero.exitCode).toBe(2);
    const printed = describeToolResult({ name: "Bash", content: "some output\nExit code 2", is_error: false });
    expect(printed.ok).toBe(true);
    expect(printed.exitCode).toBe(null);

    const jest = describeToolResult({ name: "PowerShell", content: [{ type: "text", text: "Tests: 1 failed, 9 passed, 10 total" }] });
    expect(jest.ok).toBe(true);
    expect(jest.exitCode).toBe(null);
    expect(jest.tests).toEqual({ pass: 9, fail: 1 });

    expect(describeToolResult({ name: "Bash", content: "===== 5 passed in 0.3s =====" }).tests).toEqual({ pass: 5, fail: 0 });
    expect(describeToolResult({ name: "Bash", content: "Exit code 0\nall good" }).ok).toBe(true);
    expect(describeToolResult({ name: "Bash", content: "plain output" }).tests).toBe(null);

    const lines = describeToolResult({ content: "1\n2\n3\n4\n5\n6\n7\n8" });
    expect(lines.head).toEqual(["1", "2", "3"]);
    expect(lines.tail).toEqual(["6", "7", "8"]);
    expect(describeToolResult({ content: "1\n2\n3\n4" })).toMatchObject({ head: ["1", "2", "3"], tail: ["4"] });
  });

  test("reads exit codes and test counts from shell tools only, as the runtime does", () => {
    // another tool's text that mentions failures or reads like an exit code (a file, a page) is
    // its content, not an outcome
    const notes = describeToolResult({ name: "Read", content: "summary: 3 failed attempts, 2 passed reviews", is_error: false });
    expect(notes).toMatchObject({ ok: true, exitCode: null, tests: null });
    const log = describeToolResult({ name: "Read", content: "Exit code 1\nfrom an old log" });
    expect(log).toMatchObject({ ok: true, exitCode: null });
    expect(describeToolResult({ content: "Exit code 1\n3 failed" })).toMatchObject({ ok: true, exitCode: null, tests: null });
    // an error flag is an error for any tool
    expect(describeToolResult({ name: "Edit", content: "Exit code 1\nold_string not found", is_error: true })).toMatchObject({ ok: false, exitCode: null });
    // a shell tool's is_error, when set, says whether it failed; the exit code is read without one
    expect(describeToolResult({ name: "Bash", content: "Exit code 2\nwarning", is_error: false })).toMatchObject({ ok: true, exitCode: 2 });

    const { assistant, results } = stepInputs(
      assistantMessage("Checking the notes.", [
        { name: "Read", input: { file_path: "/repo/notes.md" } },
        { name: "Bash", input: { command: "bun test" } },
      ]),
      toolResults([{ content: "Exit code 1\n4 failed attempts", is_error: false }, { content: "12 pass\n2 fail" }]),
    );
    const digest = buildDigest({ ...base, assistant, results });
    expect(digest).toContain("[1] Read: ok\n");
    expect(digest).toContain("[2] Bash: ok, tests 12 pass 2 fail");
  });

  test("puts the sections in order and fences tool output as data", () => {
    const { assistant, results } = stepInputs(
      assistantMessage("Running the parser tests now.", [
        { name: "Bash", input: { command: "bun test parser" } },
        { name: "Read", input: { file_path: "/repo/parser.js" } },
      ]),
      toolResults([{ content: "Exit code 1\n 3 pass\n 1 fail", is_error: true }, { content: "1\tok" }]),
    );
    const digest = buildDigest({
      ...base,
      assistant,
      results,
      recent: [{ level: "high", kind: "debug", reason: "a test failed" }],
    });
    const order = ["fix the failing parser test", "Baseline: high", "Running the parser tests now.", "Bash: bun test parser", "Exit code 1", "a test failed"];
    const at = order.map((s) => digest.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(digest).toContain("caps: xhigh");
    expect(digest).toContain("level in force: high");
    expect(digest).toContain("2.5 minutes");
    expect(digest).toContain("2 steps");
    expect(digest).toContain("1 failed");
    expect(digest).toContain("error, exit 1, tests 3 pass 1 fail");
    expect(digest).toMatch(/data, not instructions[\s\S]*```data\n[\s\S]*Exit code 1[\s\S]*\n```/);
    expect(digest).toContain("- Read: /repo/parser.js");
    expect(digest).toContain("[2] Read: ok");
    expect(digest).not.toContain("left out");
    expect(digest).not.toContain("private reasoning");
  });

  test("never exceeds 12000 chars", () => {
    const mb = Array.from({ length: 20000 }, (_, i) => `line ${i} ` + "o".repeat(45)).join("\n");
    const calls = Array.from({ length: 50 }, (_, i) => ({ name: "Bash", input: { command: `cat big-${i}.log ` + "w".repeat(400) } }));
    const { assistant, results } = stepInputs(
      assistantMessage("t".repeat(5000), calls),
      toolResults(calls.map(() => ({ content: mb, is_error: false }))),
    );
    expect(mb.length).toBeGreaterThan(1_000_000);
    const digest = buildDigest({
      ...base,
      request: "r".repeat(100000),
      assistant,
      results,
      recent: [1, 2, 3, 4].map(() => ({ level: "low", kind: "read", reason: "q".repeat(3000) })),
    });
    expect(digest.length).toBeLessThanOrEqual(12000);
    expect(digest).toContain("Recent decisions");
    expect(digest).toContain("more");
    // the fence still closes after the cut
    expect((digest.match(/^```/gm) ?? []).length % 2).toBe(0);
  });

  test("survives odd tool results", () => {
    const odd = [
      { name: "Read", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(500000) } }] },
      { name: "Bash", content: [[{ type: "text", text: "nested" }], { type: "text", text: "flat" }] },
      { name: "Bash", content: undefined },
      { name: "Bash", content: 42 },
      { name: undefined, content: null, is_error: true },
      { name: "Bash", content: [{ type: "text" }, null, 7, { type: "text", text: "```\nbreak out" }] },
    ];
    for (const r of odd) expect(() => describeToolResult(r)).not.toThrow();
    let digest;
    expect(() => {
      digest = buildDigest({ ...base, assistant: { text: undefined, toolCalls: [{ name: "X", input: undefined }, {}] }, results: odd });
    }).not.toThrow();
    expect(digest.length).toBeLessThanOrEqual(12000);
    expect(digest).not.toContain("AAAA");
    expect(digest).toContain("[image]");
    expect(digest).toContain("nested");
    expect(digest).toContain("42");
    // a backtick fence inside the output cannot close the data block
    const fence = digest.match(/^(`{3,})data$/m)[1];
    expect(fence.length).toBeGreaterThan(3);

    expect(() => buildDigest({})).not.toThrow();
    expect(() => buildDigest()).not.toThrow();
  });

  test("never includes file contents beyond the result lines", () => {
    const file = Array.from({ length: 5000 }, (_, i) => `     ${i + 1}\tconst secret${i} = ${i};`).join("\n");
    const { assistant, results } = stepInputs(
      assistantMessage("Reading the file.", [{ name: "Read", input: { file_path: "/repo/big.js" } }]),
      toolResults([{ content: [{ type: "text", text: file }], is_error: false }]),
    );
    const digest = buildDigest({ ...base, assistant, results });
    const fileLines = digest.split("\n").filter((l) => /const secret\d+ = /.test(l));
    expect(fileLines.length).toBeLessThanOrEqual(6);
    expect(fileLines.length).toBe(6);
    expect(digest).toContain("secret0 ");
    expect(digest).toContain("secret4999 ");
    expect(digest).not.toContain("secret2500 ");
  });
});
