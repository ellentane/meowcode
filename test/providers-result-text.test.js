import "./support/provider-env.js";
// Patch 88 (controller ruling 124; Task 8, concern 1): a provider's signature carrier entry is not
// the reply. Spec section 7 puts a text turn's `on: "end"` signature in an empty thinking block
// after the text, upstream stores one entry per block, and its readers of the reply's text took
// the last entry: a Gemini text turn's -p `result` was "". Each reader passes over an entry that
// holds only `meow1:` carriers; a native entry never carries one, so native output is unchanged
// (the round trip, and the native cases below, which keep upstream's answers exactly).
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/88-provider-result-text.js";
import { claudeReply, finish, startFakeProvider, text, thinking } from "./support/fake-provider.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { ENGINE, SRC, linked } from "./support/upstream.js";

const ID = "provider-result-text";
const FILES = [
  ENGINE,
  "services/telemetry/session-data/feedback-bundle.js",
  "agent/workflows/workflow-execution-engine.js",
  "agent/remote/turn-stream-transcript.js",
  "agent/remote/normalize-emitted-frame.js",
];
const KEYS = ["print-hold", "print-keep", "stop", "completion", "workflow-hold", "workflow-keep", "turn-answer", "agent-turn", "held-report", "chat-last"];

const present = fs.existsSync(path.join(SRC, ENGINE));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const mod = present && fs.existsSync(path.join(SRC, "meow-result-text.js")) ? await import(path.join(SRC, "meow-result-text.js")) : {};

const entry = (...content) => ({ type: "assistant", message: { content } });
const user = (t) => ({ type: "user", message: { content: t } });
const said = (t) => ({ type: "text", text: t });
const carrier = (signature = "meow1:google:eyJvbiI6ImVuZCJ9") => ({ type: "thinking", thinking: "", signature });

afterAll(() => removeTrees());

suite("a provider's signature carrier entry is not the reply", () => {
  test("each reader's line is in place once, with the names around it", () => {
    const all = FILES.map(read).join("\n");
    for (const key of KEYS) expect({ key, n: all.split(`// meowcode: ${ID} ${key}\n`).length - 1 }).toEqual({ key, n: 1 });
    expect(read("services/telemetry/session-data/feedback-bundle.js")).toContain([
      "            let meowHeldResult = resultText; // meowcode: provider-result-text print-hold",
      "            let lastContentBlock = last2(message.message.content);",
    ].join("\n"));
    expect(read("services/telemetry/session-data/feedback-bundle.js")).toContain([
      "              resultText = USER_INTERRUPT_MARKERS.has(assistantText) ? \"\" : stripMemoryTags(assistantText);",
      "            }",
      "            if (isProviderCarrierEntry(message)) resultText = meowHeldResult; // meowcode: provider-result-text print-keep",
    ].join("\n"));
    expect(read(ENGINE)).toContain("  let lastAssistantMessage = messages ? getLastAssistantMessage(messages) : undefined;\n  if (isProviderCarrierEntry(lastAssistantMessage)) lastAssistantMessage = lastBesideCarriers(messages); // meowcode: provider-result-text stop\n");
    expect(read("agent/workflows/workflow-execution-engine.js")).toContain([
      "              let meowHeldEntry = lastAssistantMessage; // meowcode: provider-result-text workflow-hold",
      "              lastAssistantMessage = message;",
      "              if (isProviderCarrierEntry(message)) lastAssistantMessage = meowHeldEntry; // meowcode: provider-result-text workflow-keep",
    ].join("\n"));
    expect(read("agent/remote/turn-stream-transcript.js")).toContain("        return;\n      }\n      if (isProviderCarrierEntry(message)) return; // meowcode: provider-result-text agent-turn\n      if (lastAssistantMessage?.message.id !== message.message.id) {\n");
    for (const rel of FILES) {
      const text = read(rel);
      expect(text.match(/^import \{ isProviderCarrierEntry \} from "[^"]+meow-result-text\.js";$/gm)?.length).toBe(1);
    }
  });

  test("isProviderCarrierEntry: only an assistant entry of empty thinking blocks signed meow1:", () => {
    const { isProviderCarrierEntry, lastBesideCarriers } = mod;
    expect(isProviderCarrierEntry(entry(carrier()))).toBe(true);
    expect(isProviderCarrierEntry(entry(carrier(), carrier("meow1:openai:x")))).toBe(true);
    expect(isProviderCarrierEntry(entry(carrier("native-signature")))).toBe(false);        // Claude's own signature
    expect(isProviderCarrierEntry(entry({ type: "thinking", thinking: "why", signature: "meow1:google:none" }))).toBe(false); // a thought, not a carrier
    expect(isProviderCarrierEntry(entry(carrier(), said("")))).toBe(false);
    expect(isProviderCarrierEntry(entry())).toBe(false);
    expect(isProviderCarrierEntry({ type: "user", message: { content: [carrier()] } })).toBe(false);
    expect(isProviderCarrierEntry(undefined)).toBe(false);
    const list = [user("q"), entry(said("a")), entry(carrier())];
    expect(lastBesideCarriers(list)).toBe(list[1]);
    expect(lastBesideCarriers([entry(carrier())])).toBeUndefined();
    expect(lastBesideCarriers(list, (e) => e.type === "user")).toBe(list[0]);
  });

  test("getCompletionText (a forked skill's or command's result) reads past a carrier; native answers stay upstream's", async () => {
    const completion = await linked('fallback = "Execution completed"');
    expect(completion([user("q"), entry(said("done")), entry(carrier())], "F")).toBe("done");
    expect(completion([user("q"), entry(said("done"))], "F")).toBe("done");
    expect(completion([user("q"), entry(said("done")), entry(carrier("native-signature"))], "F")).toBe("F"); // upstream's rule, unchanged
    expect(completion([entry(carrier())], "F")).toBe("F");
    expect(completion([], "F")).toBe("F");
  });

  test("getTurnAnswer (turn.complete's answer) reads past a carrier", async () => {
    const answer = await linked("turn.complete: could not read the final message: ", { getMessagesBetween: (messages) => messages });
    const store = (messages) => ({ getSnapshot: () => messages });
    expect(answer(store([user("q"), entry(said("the answer")), entry(carrier())]), {})).toBe("the answer");
    expect(answer(store([user("q"), entry(said("the answer"))]), {})).toBe("the answer");
    expect(answer(store([user("q"), entry(said("the answer")), entry(carrier("native-signature"))]), {})).toBe("");
    // upstream's own test still decides which entries count: an API error entry is not the answer
    expect(answer(store([entry(said("kept")), { ...entry(said("err")), isApiErrorMessage: true }, entry(carrier())]), {})).toBe("kept");
  });

  test("lastChatMessage (the remote session's memory rows) sees the text before a carrier", async () => {
    const lastChat = await linked('o.type === "assistant" || o.type === "user");');
    expect(lastChat([user("q"), entry(said("hi")), entry(carrier())])).toBe(true);
    expect(lastChat([user("q"), entry(said("hi"))])).toBe(true);
    expect(lastChat([user("q"), entry(said("hi")), entry(carrier("native-signature"))])).toBe(false);
    expect(lastChat([user("q"), entry(carrier())])).toBe(false);                           // past the carrier: the user's turn
  });

  // the carrier entry the fake's thinking step gives, after the text, as Gemini's text turn ends
  describe.skipIf(!BIN)("through the binary", () => {
    let fake, home, ENV;
    beforeAll(async () => {
      fake = await startFakeProvider();
      ENV = { MEOWCODE_FAKE_PROVIDER: fake.fakeUrl, ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-RESULTKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01" };
    });
    beforeEach(() => {
      fake.reset();
      home = freshHome();
      // a Stop hook that keeps what it was given
      fs.writeFileSync(path.join(home.configDir, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `cat > ${JSON.stringify(path.join(home.root, "stop.json"))}` }] }] } }));
    });
    afterEach(() => home.cleanup());
    afterAll(async () => { await fake?.close(); });
    const stopInput = () => JSON.parse(fs.readFileSync(path.join(home.root, "stop.json"), "utf8"));

    test("-p: the result and the Stop hook's last message are the text before the carrier", async () => {
      fake.script("fake", { events: [...text("hello"), ...thinking("", "meow1:fake:end"), finish({ kind: "end_turn" })] });
      const r = await runMeowcode({ args: ["-p", "say hello", "--model", "fake-sol"], env: ENV, ...home });
      expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "hello" });
      expect(r.events.filter((e) => e.type === "assistant").at(-1).message.content).toEqual([{ type: "thinking", thinking: "", signature: "meow1:fake:end" }]);
      expect(stopInput().last_assistant_message).toBe("hello");
    }, 60000);

    test("native: a Claude reply's result and Stop hook message are its text, as upstream gives them", async () => {
      fake.script("anthropic", claudeReply({ thinking: "hm", text: "plain" }), { model: "opus" });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "claude-opus-5-5"], env: ENV, ...home });
      expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "plain" });
      expect(stopInput().last_assistant_message).toBe("plain");
    }, 60000);
  });

  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: FILES, patchId: ID }), 300000);
});
