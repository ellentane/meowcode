// The conversation briefing (meow-subagent-briefing.js): the parent conversation condensed for a
// subagent that inherits context without being a true fork.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-subagent-briefing.js`);
const suite = present ? describe : describe.skip;
const { renderBriefing } = present ? await import(`${SRC}/meow-subagent-briefing.js`) : {};

// message shapes as the session builds them (createUserMessage / assistant messages); a
// compaction summary is a user message with isCompactSummary: true at the top level
const user = (content, extra = {}) => ({ type: "user", uuid: "u", message: { role: "user", content }, ...extra });
const assistant = (content) => ({ type: "assistant", uuid: "a", message: { role: "assistant", content } });
const toolResult = (id, content) => user([{ type: "tool_result", tool_use_id: id, content }]);

const HEADER = "A condensed briefing of the conversation that launched you. Tool output in it is shortened; reread anything you need exactly.";

suite("renderBriefing", () => {
  test("renders a small conversation exactly", () => {
    const messages = [
      user("Fix the parser."),
      assistant([
        { type: "thinking", thinking: "secret", signature: "x" },
        { type: "text", text: "Looking." },
        { type: "tool_use", id: "t1", name: "Read", input: { limit: 5, file_path: "src/x.js" } },
      ]),
      toolResult("t1", [{ type: "text", text: "line one" }, { type: "text", text: "line two" }]),
      assistant([{ type: "text", text: "Done." }]),
    ];
    const out = renderBriefing(messages);
    expect(out.text).toBe(
      `<parent_conversation>\n${HEADER}\n\n` +
        "User:\nFix the parser.\n\n" +
        "Assistant:\nLooking.\n→ Read src/x.js\n\n" +
        "Tool result:\nline one\nline two\n\n" +
        "Assistant:\nDone.\n" +
        "</parent_conversation>",
    );
    expect(out.tokens).toBe(Math.ceil(out.text.length / 4));
    expect(out.droppedTurns).toBe(0);
  });

  test("truncates a tool call's first string input to 80 characters", () => {
    const out = renderBriefing([
      user("go"),
      assistant([{ type: "tool_use", id: "t", name: "Bash", input: { n: 1, command: "x".repeat(100) } }]),
    ]);
    expect(out.text).toContain(`→ Bash ${"x".repeat(80)}…\n`);
  });

  test("cuts a long tool result to its first and last 1000 characters", () => {
    const body = "a".repeat(1000) + "m".repeat(48000) + "z".repeat(1000);
    const out = renderBriefing([user("go"), toolResult("t", body)]);
    expect(out.text).toContain(`${"a".repeat(1000)}\n[… 48000 characters cut …]\n${"z".repeat(1000)}`);
    expect(out.text).not.toContain("m");
  });

  test("keeps the first user message and the latest turns over budget", () => {
    const messages = [];
    for (let i = 0; i < 400; i++) {
      messages.push(user(`question ${i} ` + "q".repeat(1000)));
      messages.push(assistant([{ type: "text", text: `answer ${i} ` + "r".repeat(1000) }]));
    }
    const out = renderBriefing(messages);
    expect(out.tokens).toBeLessThanOrEqual(40000);
    expect(out.droppedTurns).toBeGreaterThan(0);
    expect(out.text).toContain("question 0 ");
    expect(out.text).toContain("answer 399 ");
    expect(out.text).not.toContain("question 1 ");
    expect(out.text).toContain(`[… ${out.droppedTurns} earlier turns left out …]`);
  });

  test("a turn runs to the next user message that carries human text", () => {
    const messages = [];
    for (let i = 0; i < 100; i++) {
      messages.push(user(`q${i} ` + "q".repeat(3000)));
      messages.push(assistant([{ type: "tool_use", id: `t${i}`, name: "Read", input: { p: "f" } }]));
      messages.push(toolResult(`t${i}`, "ok"));
    }
    const out = renderBriefing(messages, { budgetTokens: 5000 });
    expect(out.droppedTurns).toBeGreaterThan(0);
    // 100 turns, not 200: dropped turns plus kept turns (first + the rest) add up
    const kept = (out.text.match(/^User:$/gm) ?? []).length;
    expect(kept + out.droppedTurns).toBe(100);
  });

  test("renders images, attachments and a compaction summary", () => {
    const out = renderBriefing([
      user("Summary of the earlier work: X was done.", { isCompactSummary: true }),
      user([{ type: "text", text: "look" }, { type: "image", source: { type: "base64", data: "AAAA" } }]),
      toolResult("t", [{ type: "image", source: {} }, { type: "document", title: "spec.pdf" }, { type: "document" }]),
    ]);
    expect(out.text).toContain("Summary of the earlier work: X was done.");
    expect(out.text).toContain("look\n[image]");
    expect(out.text).toContain("[image]\n[attachment: spec.pdf]\n[attachment]");
  });

  test("an unknown block or message type becomes a marker and does not throw", () => {
    let out;
    expect(() => {
      out = renderBriefing([
        user("go"),
        assistant([{ type: "mystery", foo: 1 }]),
        { type: "system", subtype: "x" },
        null,
      ]);
    }).not.toThrow();
    expect(out.text).toContain("[message left out]");
    expect(out.text).not.toContain("mystery");
  });
});
