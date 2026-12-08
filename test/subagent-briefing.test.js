// The conversation briefing (meow-subagent-briefing.js): the parent conversation condensed for a
// subagent that inherits context without being a true fork.
import "./support/provider-env.js";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-subagent-briefing.js`);
const suite = present ? describe : describe.skip;
const { renderBriefing, chooseContextPath, hasBriefing, TEAMMATE_BRIEFING_TOKENS } = present ? await import(`${SRC}/meow-subagent-briefing.js`) : {};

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

  test("a session's harness messages are left out silently and files are named", () => {
    // shaped like a real session: the human's "hi", then what the harness adds around it
    const attachment = (a) => ({ type: "attachment", uuid: "x", attachment: a });
    const meta = (text) => user(text, { isMeta: true });
    const messages = [
      user("hi"),
      attachment({ type: "skill_listing", content: "..." }),
      attachment({ type: "deferred_tools_delta", added: ["X"] }),
      attachment({ type: "hook_success", content: "hook said ok" }),
      attachment({ type: "hook_additional_context", content: ["extra"] }),
      attachment({ type: "nested_memory", path: "/p/CLAUDE.md", content: {} }),
      attachment({ type: "todo_reminder", content: [] }),
      attachment({ type: "date", content: "2026-10-21" }),
      { type: "system", subtype: "informational", content: "note" },
      { type: "system", subtype: "compact_boundary" },
      { type: "progress", data: { type: "hook_progress" } },
      { type: "progress", data: { type: "bash_progress" } },
      attachment({ type: "file", filename: "/p/src/x.js", displayPath: "src/x.js", content: { type: "text" } }),
      attachment({ type: "mcp_instructions_delta" }),
      meta("<system-reminder>be nice</system-reminder>"),
      meta([{ type: "text", text: "Base directory for this skill: /s\n# Skill body" }]),
      assistant([{ type: "text", text: "Hello." }]),
      user("Run the tests."),
      assistant([{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cd /p &&\n  bun test \\\n    --bail" } }]),
      toolResult("t1", "ok"),
      meta("<system-reminder>todo list is empty</system-reminder>"),
      assistant([{ type: "text", text: "All green." }]),
    ];
    const out = renderBriefing(messages);
    expect(out.text).not.toContain("[message left out]");
    expect(out.text).not.toContain("system-reminder");
    expect(out.text).not.toContain("Skill body");
    expect(out.text).not.toContain("hook said ok");
    expect(out.text).toContain("User:\nhi\n\n[attachment: src/x.js]\n\nAssistant:\nHello.");
    expect(out.text).toContain("→ Bash cd /p && bun test \\ --bail\n");
    // two turns: "hi" and "Run the tests."
    expect((out.text.match(/^User:$/gm) ?? []).length).toBe(2);
    const over = renderBriefing([...messages, ...Array.from({ length: 40 }, (_, i) => user(`q${i} ` + "q".repeat(3000)))], { budgetTokens: 5000 });
    const kept = (over.text.match(/^User:$/gm) ?? []).length;
    expect(kept + over.droppedTurns).toBe(42);
  });

  test("what the user typed while a turn ran is kept, inside that turn", () => {
    const attachment = (a) => ({ type: "attachment", uuid: "x", attachment: a });
    const messages = [
      user("Fix the parser."),
      assistant([{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "src/x.js" } }]),
      toolResult("t1", "code"),
      // the user's own words, typed mid-turn: a string, and as content blocks
      attachment({ type: "queued_command", prompt: "actually, keep the old API", commandMode: "prompt", origin: { kind: "human" } }),
      attachment({ type: "queued_command", prompt: [{ type: "text", text: "and add a test" }, { type: "image" }] }),
      // not the user's: a task notification, a meta prompt, one from another origin
      attachment({ type: "queued_command", prompt: "task t9 finished", commandMode: "task-notification" }),
      attachment({ type: "queued_command", prompt: "hidden", isMeta: true }),
      attachment({ type: "queued_command", prompt: "from a teammate", origin: { kind: "peer" } }),
      attachment({ type: "queued_command", prompt: "" }),
      assistant([{ type: "text", text: "Kept the old API." }]),
    ];
    const out = renderBriefing(messages);
    expect(out.text).toContain("User (while the turn ran):\nactually, keep the old API");
    expect(out.text).toContain("User (while the turn ran):\nand add a test");
    for (const s of ["task t9 finished", "hidden", "from a teammate", "[message left out]"]) expect(out.text).not.toContain(s);
    // still one turn: the queued input belongs to the turn it arrived in
    expect((out.text.match(/^User:$/gm) ?? []).length).toBe(1);
  });

  test("a teammate's briefing budget is the smaller one", () => {
    expect(TEAMMATE_BRIEFING_TOKENS).toBe(8000);
    const messages = Array.from({ length: 30 }, (_, i) => user(`q${i} ` + "q".repeat(3000)));
    expect(renderBriefing(messages, { budgetTokens: TEAMMATE_BRIEFING_TOKENS }).tokens).toBeLessThanOrEqual(8000);
  });

  test("a compaction summary marked meta still starts a turn", () => {
    const out = renderBriefing([user("SUMMARY of the work", { isMeta: true, isCompactSummary: true }), assistant([{ type: "text", text: "ok" }])]);
    expect(out.text).toContain("User:\nSUMMARY of the work");
  });

  test("a pasted image attachment and unnamed file attachments", () => {
    const out = renderBriefing([user("look"), { type: "attachment", attachment: { type: "image" } }, { type: "attachment", attachment: { type: "at_mention_reference", mentions: ["a.js", "b.js"] } }, { type: "attachment", attachment: { type: "directory" } }]);
    expect(out.text).toContain("[image]\n\n[attachment: a.js, b.js]\n\n[attachment: directory]");
  });

  test("messages before the first user turn join it, so a summary stays first over budget", () => {
    const messages = [{ type: "system", subtype: "compact_boundary" }, user("SUMMARY-TEXT of earlier work", { isCompactSummary: true })];
    for (let i = 0; i < 60; i++) {
      messages.push(user(`q${i} ` + "q".repeat(3000)));
      messages.push(assistant([{ type: "text", text: "r".repeat(3000) }]));
    }
    const out = renderBriefing(messages, { budgetTokens: 5000 });
    expect(out.text).toContain("SUMMARY-TEXT");
    expect(out.text).toContain("q59 ");
    expect(out.tokens).toBeLessThanOrEqual(5000);
    expect(out.droppedTurns).toBeGreaterThan(0);
  });

  test("a huge first message is cut to its head and the briefing stays within budget", () => {
    const messages = [user("HEAD-OF-FIRST " + "f".repeat(400000)), assistant([{ type: "text", text: "ok" }]), user("latest question"), assistant([{ type: "text", text: "latest answer" }])];
    const out = renderBriefing(messages);
    expect(out.tokens).toBeLessThanOrEqual(40000);
    expect(out.text).toContain("HEAD-OF-FIRST ");
    expect(out.text).toContain("latest question");
    expect(out.text).toContain("latest answer");
    expect(out.text).toMatch(/characters left out/);
    expect(renderBriefing([user("x".repeat(500000))]).tokens).toBeLessThanOrEqual(40000);
  });

  test("a huge latest turn keeps its human message and its most recent steps", () => {
    const messages = [user("first prompt"), assistant([{ type: "text", text: "sure" }]), user("second prompt")];
    for (let i = 0; i < 150; i++) {
      messages.push(assistant([{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `step ${i}` } }]));
      messages.push(toolResult(`t${i}`, `${i}:` + "w".repeat(4000) + `END-${i}`));
    }
    const out = renderBriefing(messages);
    expect(out.tokens).toBeLessThanOrEqual(40000);
    expect(out.text).toContain("first prompt");
    expect(out.text).toContain("second prompt");
    expect(out.text).toContain("END-149");
    expect(out.text).toContain("earlier steps left out");
    expect(out.text).not.toContain("END-0");
  });
});

suite("chooseContextPath", () => {
  const parent = "claude-sonnet-5-5";

  test("no inherit_context is a fresh context", () => {
    expect(chooseContextPath({ inheritContext: false })).toBe("fresh");
    expect(chooseContextPath({ subagentType: "general-purpose", model: parent, parentModel: parent })).toBe("fresh");
  });

  test("general-purpose on the parent's model forks", () => {
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: parent, parentModel: parent })).toBe("fork");
    expect(chooseContextPath({ inheritContext: true, model: parent, parentModel: parent })).toBe("fork"); // no type is general-purpose
  });

  test("general-purpose on another model gets a briefing", () => {
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "claude-haiku-5-5", parentModel: parent })).toBe("briefing");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "opus", parentModel: parent })).toBe("briefing");
  });

  test("models are compared by family, not by id", () => {
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "sonnet", parentModel: "claude-sonnet-5-5" })).toBe("fork");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "claude-opus-5-5[1m]", parentModel: "opus" })).toBe("fork");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "claude-opus-5-5", parentModel: "claude-opus-5-5[1m]" })).toBe("fork");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "haiku", parentModel: "claude-sonnet-5-5" })).toBe("briefing");
  });

  test("models of no known family match only by id", () => {
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "local-llm", parentModel: "local-llm" })).toBe("fork");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "local-llm", parentModel: "other-llm" })).toBe("briefing");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: "local-llm", parentModel: parent })).toBe("briefing");
  });

  // the fork path keeps the parent's cache key (patch 53), so it must only ever run the parent's model
  test("same model for registry ids is the same id", () => {
    const pathOf = (model, parentModel) => chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model, parentModel });
    expect(pathOf("gpt-6.2-sol", "GPT-6.2-SOL")).toBe("fork");
    expect(pathOf("gpt-6.2-sol", "claude-opus-5-5")).toBe("briefing");
    expect(pathOf("claude-opus-5-5", "gpt-6.2-sol")).toBe("briefing");
  });

  test("any other agent type gets a briefing", () => {
    expect(chooseContextPath({ subagentType: "Explore", inheritContext: true })).toBe("briefing");
    expect(chooseContextPath({ subagentType: "Explore", inheritContext: true, model: parent, parentModel: parent })).toBe("briefing");
    expect(chooseContextPath({ subagentType: "code-reviewer", inheritContext: true, model: parent, parentModel: parent })).toBe("briefing");
  });

  test("fork is general-purpose with the conversation", () => {
    expect(chooseContextPath({ subagentType: "fork" })).toBe("fork");
    expect(chooseContextPath({ subagentType: "fork", model: parent, parentModel: parent })).toBe("fork");
    expect(chooseContextPath({ subagentType: "fork", model: "haiku", parentModel: parent })).toBe("briefing"); // e.g. capped
  });

  test("remote agents can't inherit the conversation", () => {
    const refusal = { refuse: "inherit_context is not available for remote agents" };
    expect(chooseContextPath({ inheritContext: true, isolation: "remote" })).toEqual(refusal);
    expect(chooseContextPath({ inheritContext: true, subagentType: "Explore", isolation: "remote" })).toEqual(refusal);
    expect(chooseContextPath({ subagentType: "fork", isolation: "remote" })).toEqual(refusal);
    expect(chooseContextPath({ inheritContext: false, isolation: "remote" })).toBe("fresh");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: parent, parentModel: parent, isolation: "worktree" })).toBe("fork");
  });

  test("a caller that inherited context passes it on only as a briefing", () => {
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: parent, parentModel: parent, callerInherited: true })).toBe("briefing");
    expect(chooseContextPath({ inheritContext: true, subagentType: "general-purpose", model: parent, parentModel: parent, callerInherited: true, callerIsFork: true })).toBe("briefing");
    expect(chooseContextPath({ inheritContext: true, subagentType: "Explore", callerInherited: true, callerIsFork: true })).toBe("briefing");
    expect(chooseContextPath({ subagentType: "fork", callerInherited: true })).toBe("briefing"); // a briefed caller, not a fork
    expect(chooseContextPath({ inheritContext: false, callerInherited: true })).toBe("fresh");
  });

  test("a fork launched from inside a fork is refused, as upstream refuses it", () => {
    const refusal = { refuse: "Fork is not available inside a forked worker. Complete your task directly using your tools.", forkInFork: true };
    expect(chooseContextPath({ subagentType: "fork", callerInherited: true, callerIsFork: true })).toEqual(refusal);
    expect(chooseContextPath({ subagentType: "fork", inheritContext: true, callerIsFork: true, model: parent, parentModel: parent })).toEqual(refusal);
    expect(chooseContextPath({ subagentType: "fork", callerIsFork: true, isolation: "remote" })).toEqual({ refuse: "inherit_context is not available for remote agents" });
  });
});

suite("hasBriefing", () => {
  test("finds a conversation that started from a briefing", () => {
    const briefed = renderBriefing([user("what file?"), assistant([{ type: "text", text: "src/x.js" }])]).text + "\n\nDo the task";
    expect(hasBriefing([user(briefed)])).toBe(true);
    expect(hasBriefing([user([{ type: "text", text: briefed }])])).toBe(true);
    expect(hasBriefing([user("hello"), assistant([{ type: "text", text: "hi" }]), user(briefed)])).toBe(true);
  });

  test("a plain conversation, or one that only mentions the tag, has none", () => {
    expect(hasBriefing([user("hello"), assistant([{ type: "text", text: "hi" }])])).toBe(false);
    expect(hasBriefing([user("what is <parent_conversation> for?")])).toBe(false);
    expect(hasBriefing([assistant([{ type: "text", text: renderBriefing([user("x")]).text }])])).toBe(false);
    expect(hasBriefing(undefined)).toBe(false);
  });
});
