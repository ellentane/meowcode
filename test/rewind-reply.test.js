import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findLatestReplyStart, parseRewindArgument, rewindLatestReply } from "../customize/added/src/meow-rewind-reply.js";

const human = (id, text = "Task") => ({ type: "user", uuid: id, origin: { kind: "human" }, message: { role: "user", content: [{ type: "text", text }] } });
const assistant = (id, response, content) => ({ type: "assistant", uuid: id, message: { id: response, role: "assistant", content } });
const text = value => ({ type: "text", text: value });
const thinking = { type: "thinking", thinking: "retained privately", signature: "signed" };
const isHuman = m => m.type === "user" && m.origin?.kind === "human" && !m.isMeta && !m.isCompactSummary && !m.isVisibleInTranscriptOnly;
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rewind-reply-test-"));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

describe("explicit reply rewind", () => {
  test("bare command keeps picker; only explicit last/reply selects shortcut", () => {
    expect(parseRewindArgument()).toBe("picker");
    expect(parseRewindArgument("  ")).toBe("picker");
    expect(parseRewindArgument(" last ")).toBe("reply");
    expect(parseRewindArgument("reply")).toBe("reply");
    expect(parseRewindArgument("latest-ish")).toBe("invalid");
  });

  test("selects all streamed blocks of the latest visible response after compaction", () => {
    const summary = { ...human("summary"), isCompactSummary: true };
    const rows = [human("request"), summary, assistant("thought", "r1", [thinking]), assistant("answer", "r1", [text("I won't continue.")]), assistant("unfinished", "r2", [thinking]), { type: "user", uuid: "interrupt", message: { content: [text("[Request interrupted by user]")] } }];
    expect(findLatestReplyStart(rows, isHuman)?.uuid).toBe("thought");
  });

  test("does not rewind through a newer real user request or queued human steering", () => {
    const rows = [human("u1"), assistant("a1", "r1", [text("Answer")])];
    expect(findLatestReplyStart([...rows, human("u2")], isHuman)).toBeNull();
    expect(findLatestReplyStart([...rows, { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "New request" } }], isHuman)).toBeNull();
  });

  test("local command echoes do not become newer model requests", () => {
    const rows = [human("u"), assistant("a", "r", [text("Answer")])];
    const command = human("cmd", "<command-name>/rewind</command-name>\n<command-args>typo</command-args>");
    expect(findLatestReplyStart([...rows, command, { type: "system", subtype: "local_command", content: "Usage" }], isHuman)?.uuid).toBe("a");
    expect(findLatestReplyStart([...rows, command, { type: "user", localCommandOutput: "stdout", message: { content: "<local-command-stdout>Done</local-command-stdout>" } }], isHuman)?.uuid).toBe("a");
    expect(findLatestReplyStart([...rows, command], isHuman)).toBeNull();
  });

  test("does not merge provider ids across human or compact boundaries", () => {
    const rows = [human("u1"), assistant("old", "reused", [text("Old")]), human("u2"), assistant("new", "reused", [text("New")])];
    expect(findLatestReplyStart(rows, isHuman)?.uuid).toBe("new");
    expect(findLatestReplyStart([assistant("old", "reused", [text("Old")]), { type: "system", subtype: "compact_boundary" }, assistant("new", "reused", [text("New")])], isHuman)?.uuid).toBe("new");
  });

  test("empty or thinking-only history has no visible reply to remove", () => {
    expect(findLatestReplyStart([], isHuman)).toBeNull();
    expect(findLatestReplyStart([human("u"), assistant("a", "r", [thinking])], isHuman)).toBeNull();
  });

  test("native rewind keeps files and persists the retained conversation head", async () => {
    const request = human("u");
    let rows = [request, assistant("think", "r", [thinking]), assistant("a", "r", [text("Reply")])];
    const file = path.join(directory, "source.txt");
    const checkpoint = path.join(directory, "checkpoint.json");
    fs.writeFileSync(file, "uncommitted source edits");
    const controller = { conversationOrigin: "local", transcript: { getSnapshot: () => rows }, rewindConversationTo(target) { rows = rows.slice(0, rows.findIndex(m => m.uuid === target.uuid)); }, restoreCode() { fs.writeFileSync(file, "old checkpoint"); } };
    const turn = { cancel() { rows = [...rows, { type: "user", uuid: "cancel", message: { content: [text("[Request interrupted by user]")] } }]; } };
    expect(await rewindLatestReply(controller, turn, isHuman, async leaf => fs.writeFileSync(checkpoint, JSON.stringify({ leaf })), rows => rows)).toContain("Working files");
    expect(rows).toEqual([request]);
    expect(fs.readFileSync(file, "utf8")).toBe("uncommitted source edits");
    expect(JSON.parse(fs.readFileSync(checkpoint, "utf8"))).toEqual({ leaf: "u" });
  });

  test("pins a retained persisted row rather than a virtual tool result", async () => {
    let rows = [human("u"), { type: "user", uuid: "virtual", persist: false, message: { content: [{ type: "tool_result", tool_use_id: "repl", content: "result" }] } }, assistant("a", "r", [text("Reply")])];
    let leaf;
    const controller = { conversationOrigin: "local", transcript: { getSnapshot: () => rows }, rewindConversationTo(target) { rows = rows.slice(0, rows.findIndex(m => m.uuid === target.uuid)); } };
    await rewindLatestReply(controller, { cancel() {} }, isHuman, async value => { leaf = value; }, retained => retained.filter(row => row.persist !== false));
    expect(leaf).toBe("u");
  });

  test("no-op or unsupported sessions leave the conversation intact", async () => {
    const rows = [human("u")];
    const controller = { conversationOrigin: "local", transcript: { getSnapshot: () => rows }, rewindConversationTo() { throw Error("no target"); } };
    const turn = { cancel() { throw Error("nothing to cancel"); } };
    expect(await rewindLatestReply(controller, turn, isHuman, async () => {}, rows => rows)).toContain("No assistant reply");
    controller.conversationOrigin = "remote";
    expect(await rewindLatestReply(controller, turn, isHuman, async () => {}, rows => rows)).toContain("not available");
    expect(rows).toHaveLength(1);
  });
});
