// Spec section 7 carries a Google thought signature in an empty thinking block at one of two
// places: after a text turn's text, or before a call turn's first tool_use; a thought summary
// closes with the skip value. These cases pin, through the built binary and the fake provider
// (whose thinking(s, signature) step stands in for Google's), that upstream's transcript, resume
// and request normalization keep those blocks where the provider put them. Tasks 5 and 6 of plan
// 2 build on it.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>.
import "./support/provider-env.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { finish, startFakeProvider, text, thinking, tool } from "./support/fake-provider.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

const textOf = (message) => typeof message.content === "string" ? message.content
  : (Array.isArray(message.content) ? message.content : []).filter((b) => b?.type === "text").map((b) => b.text).join("\n");

// The first assistant message after the user message whose text contains userText.
function assistantAfter(messages, userText) {
  const at = messages.findIndex((m) => m.role === "user" && textOf(m).includes(userText));
  if (at < 0) throw new Error(`no user message containing ${JSON.stringify(userText)}`);
  const found = messages.slice(at + 1).find((m) => m.role === "assistant");
  if (!found) throw new Error(`no assistant message after ${JSON.stringify(userText)}`);
  return found;
}

// Every content block of the assistant lines in the session's transcript.
function transcriptBlocks(home, sessionId) {
  const projects = path.join(home.configDir, "projects");
  const file = fs.readdirSync(projects).map((dir) => path.join(projects, dir, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
  if (!file) throw new Error(`no transcript for ${sessionId} under ${projects}`);
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "assistant").flatMap((entry) => entry.message?.content ?? []);
}

describe.skipIf(!BIN)("signature carriers through the binary", () => {
  let fake, home, ENV;
  beforeAll(async () => {
    fake = await startFakeProvider();
    ENV = {
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-CARRIERKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
    };
  });
  beforeEach(() => {
    fake.reset();
    home = freshHome();
  });
  afterEach(() => home.cleanup());
  afterAll(async () => {
    await fake?.close();
  });

  test.skipIf(!BIN)("#36: an empty thinking block after the text survives storage and a resume, in place", async () => {
    fake.script("fake", { events: [...text("hello"), ...thinking("", "meow1:fake:end"), finish({ kind: "end_turn" })] });
    const r1 = await runMeowcode({ args: ["-p", "say hello", "--model", "fake-sol"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false });
    fake.script("fake", { events: [...text("again"), finish({ kind: "end_turn" })] });
    const r2 = await runMeowcode({ args: ["-p", "and again", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false });
    expect(fake.requests("fake").length).toBe(2);
    expect(assistantAfter(fake.requests("fake")[1].body.messages, "say hello").content).toEqual([
      { type: "text", text: "hello" }, { type: "thinking", thinking: "", signature: "meow1:fake:end" }]);
    expect(transcriptBlocks(home, r1.result.session_id)).toContainEqual({ type: "thinking", thinking: "", signature: "meow1:fake:end" });
  }, 60000);

  test.skipIf(!BIN)("#36: an empty thinking block before a tool_use survives the next request and a resume", async () => {
    fs.writeFileSync(path.join(home.cwd, "n.txt"), "N");
    fake.script("fake", { events: [...thinking("", "meow1:fake:call"), ...tool("toolu_fk_1", "Read", { file_path: path.join(home.cwd, "n.txt") }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("read"), finish({ kind: "end_turn" })] });
    const r1 = await runMeowcode({ args: ["-p", "read n.txt", "--model", "fake-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "read" });
    fake.script("fake", { events: [...text("more"), finish({ kind: "end_turn" })] });
    const r2 = await runMeowcode({ args: ["-p", "more", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false });
    const later = fake.requests("fake").slice(1);
    expect(later.length).toBe(2); // the tool result's request, then the resumed turn's
    for (const q of later) {
      const turn = assistantAfter(q.body.messages, "read n.txt");
      expect(turn.content.map((b) => b.type)).toEqual(["thinking", "tool_use"]);
      expect(turn.content[0]).toEqual({ type: "thinking", thinking: "", signature: "meow1:fake:call" });
    }
  }, 60000);

  test.skipIf(!BIN)("#36: a summary signed none, the text and an end carrier keep their order", async () => {
    fake.script("fake", { events: [...thinking("plan", "meow1:fake:none"), ...text("hi"), ...thinking("", "meow1:fake:end"), finish({ kind: "end_turn" })] });
    const r1 = await runMeowcode({ args: ["-p", "go", "--model", "fake-sol"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false });
    fake.script("fake", { events: [...text("ok"), finish({ kind: "end_turn" })] });
    const r2 = await runMeowcode({ args: ["-p", "next", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false });
    expect(fake.requests("fake").length).toBe(2);
    expect(assistantAfter(fake.requests("fake")[1].body.messages, "go").content.map((b) => [b.type, b.signature ?? null]))
      .toEqual([["thinking", "meow1:fake:none"], ["text", null], ["thinking", "meow1:fake:end"]]);
  }, 60000);
});
