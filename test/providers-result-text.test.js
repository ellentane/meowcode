import "./support/provider-env.js";
// Patch 88 (controller rulings 124 and 127; Task 8, concern 1): a provider's signature carrier
// entry is not the reply. Spec section 7 puts a text turn's `on: "end"` signature in an empty
// thinking block after the text, upstream stores one entry per block, and its readers of the
// reply's text took the last entry: a Gemini text turn's -p `result` was "". Each reader passes
// over an entry that holds only `meow1:` carriers to the entry of the same response (the same
// `message.id`) before it. A response that is only carriers (GPT's empty reasoning item) has
// none, and the reader keeps upstream's answer, never an earlier turn's (ruling 127, I1). A native
// entry never carries a `meow1:` signature, so native output is unchanged: the round trip, and
// the native cases below, each run against the same sequence with a native signature.
// Every reader is run as built: the ones that are functions of their own are linked, and the ones
// inside a loop or a component run as their built lines with stand-ins for the names around them.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/88-provider-result-text.js";
import { claudeReply, finish, startFakeProvider, text, thinking } from "./support/fake-provider.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { ENGINE, SRC, engineLink, linked } from "./support/upstream.js";

const ID = "provider-result-text";
const PRINT = "services/telemetry/session-data/feedback-bundle.js";
const WORKFLOW = "agent/workflows/workflow-execution-engine.js";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const SESSION = "ui/screens/main-session.js";
const FILES = [ENGINE, PRINT, WORKFLOW, TRANSCRIPT, "agent/remote/normalize-emitted-frame.js", SESSION];
const KEYS = ["print-hold", "print-keep", "stop", "completion", "workflow-hold", "workflow-keep", "turn-answer", "agent-turn", "held-report", "chat-last", "spinner"];

const present = fs.existsSync(path.join(SRC, ENGINE));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
// Readers whose locals upstream's 2.1.337 build leaves minified are found by shape, as the patch
// finds them, and the tests take the names from the match.
const N = "[\\w$]+";
// runStopHooks: the last assistant entry, past a carrier, and the text the hooks get
const STOP = new RegExp(`\\n  let (${N}) = (${N}) \\? getLastAssistantMessage\\(\\2\\) : undefined;\\n  if \\(isProviderCarrierEntry\\(\\1\\)\\) \\1 = lastBesideCarriers\\(\\2, \\1\\); // meowcode: ${ID} stop\\n  let (${N}) = \\1 \\? joinTextBlocks\\(\\1\\.message\\.content, \`\\n\`\\)\\.trim\\(\\) \\|\\| undefined : undefined;\\n`);
// the spinner's gate: the entry, the user-or-assistant test, the gate, and the two component values it reads
const SPINNER = new RegExp(`\\n    let (${N}) = messages\\.findLast\\((${N})\\);\\n    if \\(isProviderCarrierEntry\\(\\1\\)\\) \\1 = lastBesideCarriers\\(messages, \\1, \\2\\); // meowcode: ${ID} spinner\\n    (${N}) = focused\\.isMain && (${N}) && \\1\\?\\.type === "assistant" && \\1\\.message\\.content\\.at\\(-1\\)\\?\\.type === "text" && Date\\.parse\\(\\1\\.timestamp\\) >= (${N});\\n`);
const mod = present && fs.existsSync(path.join(SRC, "meow-result-text.js")) ? await import(path.join(SRC, "meow-result-text.js")) : {};

const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const entry = (id, ...content) => ({ type: "assistant", uuid: `${id}-${content.map((b) => b.type).join("-")}`, timestamp: "2026-12-08T10:00:00.000Z", message: { id, content, usage: USAGE } });
const user = (t) => ({ type: "user", message: { content: t } });
const said = (t) => ({ type: "text", text: t });
const GOOGLE = "meow1:google:eyJvbiI6ImVuZCJ9";
const carrier = (signature = GOOGLE) => ({ type: "thinking", thinking: "", signature });
// the sequence with its carriers signed as a native thinking block is: upstream's answer for it
const nativeOf = (list) => list.map((e) => (e.type === "assistant" ? { ...e, message: { ...e.message, content: e.message.content.map((b) => (b.type === "thinking" ? { ...b, signature: "native-sig" } : b)) } } : e));

// The three shapes every reader is run on: a carrier after its response's text, a response that
// is only a carrier (GPT's empty reasoning item) after an earlier turn's text, and a native reply.
const withCarrier = () => [user("q"), entry("msg_a", said("the answer")), entry("msg_a", carrier())];
const carrierOnly = () => [user("q1"), entry("msg_a", said("earlier turn")), user("q2"), entry("msg_b", carrier("meow1:openai:x"))];
const native = () => [user("q"), entry("msg_a", said("the answer"))];

afterAll(() => removeTrees());

// The built lines of `rel` from the one holding `first` through the one holding `last`, run with
// `stands` for every name they read, returning `ret`.
function asBuilt(rel, first, last, ret) {
  const lines = read(rel).split("\n");
  const a = lines.findIndex((l) => l.includes(first));
  const b = lines.findIndex((l, i) => i >= a && l.includes(last));
  expect(a).toBeGreaterThanOrEqual(0);
  expect(b).toBeGreaterThanOrEqual(a);
  const body = lines.slice(a, b + 1).join("\n");
  // eslint-disable-next-line no-new-func
  const run = new Function("stands", `with (stands) {\n${body}\nreturn ${ret};\n}`);
  return (stands) => run({ ...mod, ...stands });
}

suite("a provider's signature carrier entry is not the reply", () => {
  test("each reader's line is in place once, with the names around it", () => {
    const all = FILES.map(read).join("\n");
    for (const key of KEYS) expect({ key, n: all.split(`// meowcode: ${ID} ${key}\n`).length - 1 }).toEqual({ key, n: 1 });
    expect(read(PRINT)).toContain([
      "            let meowHeldResult = resultText; // meowcode: provider-result-text print-hold",
      "            let lastContentBlock = message.message.content?.at?.(-1);",
    ].join("\n"));
    expect(read(PRINT)).toContain([
      "              resultText = USER_INTERRUPT_MARKERS.has(assistantText) ? \"\" : stripMemoryTags(assistantText);",
      "            }",
      "            if (isProviderCarrierEntry(message) && lastBesideCarriers(turnMessages, message) !== message) resultText = meowHeldResult; // meowcode: provider-result-text print-keep",
    ].join("\n"));
    // (the reader's locals are minified in 2.1.337: found by the shape, the names backreferenced)
    expect(read(ENGINE)).toMatch(STOP);
    expect(read(WORKFLOW)).toContain([
      "              let meowHeldEntry = lastAssistantMessage; // meowcode: provider-result-text workflow-hold",
      "              lastAssistantMessage = message;",
      "              if (isProviderCarrierEntry(message) && meowHeldEntry?.message.id === message.message.id) lastAssistantMessage = meowHeldEntry; // meowcode: provider-result-text workflow-keep",
    ].join("\n"));
    expect(read(TRANSCRIPT)).toContain("        return;\n      }\n      if (isProviderCarrierEntry(message) && lastAssistantMessage?.message.id === message.message.id) return; // meowcode: provider-result-text agent-turn\n      if (lastAssistantMessage?.message.id !== message.message.id) {\n");
    // m1: the spinner's gate reads the last user or assistant entry past a carrier of its response
    expect(read(SESSION)).toMatch(SPINNER);
    for (const rel of FILES) expect(read(rel).match(/^import \{ isProviderCarrierEntry \} from "[^"]+meow-result-text\.js";$/gm)?.length).toBe(1);
  });

  test("isProviderCarrierEntry: only an assistant entry of empty thinking blocks signed meow1:", () => {
    const { isProviderCarrierEntry } = mod;
    expect(isProviderCarrierEntry(entry("m", carrier()))).toBe(true);
    expect(isProviderCarrierEntry(entry("m", carrier(), carrier("meow1:openai:x")))).toBe(true);
    expect(isProviderCarrierEntry(entry("m", carrier("native-signature")))).toBe(false);   // Claude's own signature
    expect(isProviderCarrierEntry(entry("m", { type: "thinking", thinking: "why", signature: "meow1:google:none" }))).toBe(false); // a thought, not a carrier
    expect(isProviderCarrierEntry(entry("m", carrier(), said("")))).toBe(false);
    expect(isProviderCarrierEntry(entry("m"))).toBe(false);
    expect(isProviderCarrierEntry({ type: "user", message: { content: [carrier()] } })).toBe(false);
    expect(isProviderCarrierEntry(undefined)).toBe(false);
  });

  test("lastBesideCarriers passes over a carrier only to an entry of its own response", () => {
    const { lastBesideCarriers } = mod;
    const list = withCarrier();
    expect(lastBesideCarriers(list, list[2])).toBe(list[1]);
    expect(lastBesideCarriers(list, list[1])).toBe(list[1]);                               // not a carrier: itself
    expect(lastBesideCarriers(list, undefined)).toBeUndefined();
    const only = carrierOnly();
    expect(lastBesideCarriers(only, only[3])).toBe(only[3]);                               // no entry of its response: itself
    expect(lastBesideCarriers(only, only[3], (e) => e.type === "user" || e.type === "assistant")).toBe(only[3]);
    const twice = [...withCarrier(), entry("msg_a", carrier())];
    expect(lastBesideCarriers(twice, twice[3])).toBe(twice[1]);
    const noId = [user("q"), { ...entry(undefined, said("t")) }, { ...entry(undefined, carrier()) }];
    expect(lastBesideCarriers(noId, noId[2])).toBe(noId[2]);
    // a later carrier's search starts before it: an entry after it is never taken
    const after = [entry("msg_a", carrier()), entry("msg_a", said("later"))];
    expect(lastBesideCarriers(after, after[0])).toBe(after[0]);
  });

  test("print loop: the -p result is the response's text past its carrier, and upstream's for a carrier-only response", () => {
    const print = asBuilt(PRINT, "let meowHeldResult", "provider-result-text print-keep", "resultText");
    const run = (messages) => {
      // the loop as it sees each message: a user message resets the result, an assistant entry is pushed then read
      let resultText = "";
      const turnMessages = [];
      for (const message of messages) {
        turnMessages.push(message);
        if (message.type === "user") { resultText = ""; continue; }
        resultText = print({ message, resultText, turnMessages, isApiError: false, apiErrorText2: "", USER_INTERRUPT_MARKERS: new Set(["[Request interrupted by user]"]), stripMemoryTags: (t) => t, last2: (a) => a.at(-1) });
      }
      return resultText;
    };
    expect(run(withCarrier())).toBe("the answer");
    expect(run(nativeOf(withCarrier()))).toBe("");                                          // upstream's
    expect(run(carrierOnly())).toBe(run(nativeOf(carrierOnly())));
    expect(run(carrierOnly())).toBe("");
    expect(run(native())).toBe("the answer");
  });

  test("Stop and SubagentStop: last_assistant_message", async () => {
    const linkedEngine = await engineLink();
    const { joinTextBlocks, getLastAssistantMessage } = Object.fromEntries(["joinTextBlocks", "getLastAssistantMessage"].map((n) => [n, linkedEngine.get(n)]));
    const [, entryName, messagesName, textName] = STOP.exec(read(ENGINE));
    const stop = asBuilt(ENGINE, `let ${entryName} = ${messagesName} ? getLastAssistantMessage(${messagesName}) : undefined;`, ".trim() || undefined : undefined;", textName);
    const run = (messages) => stop({ [messagesName]: messages, joinTextBlocks, getLastAssistantMessage });
    expect(run(withCarrier())).toBe("the answer");
    expect(run(nativeOf(withCarrier()))).toBeUndefined();
    expect(run(carrierOnly())).toBeUndefined();                                             // not the earlier turn's reply
    expect(run(nativeOf(carrierOnly()))).toBeUndefined();
    expect(run(native())).toBe("the answer");
  });

  test("getCompletionText (a forked skill's or command's result)", async () => {
    const completion = await linked('fallback = "Execution completed"');
    expect(completion(withCarrier(), "F")).toBe("the answer");
    expect(completion(nativeOf(withCarrier()), "F")).toBe("F");                             // upstream's rule, unchanged
    expect(completion(carrierOnly(), "F")).toBe("F");
    expect(completion(nativeOf(carrierOnly()), "F")).toBe("F");
    expect(completion(native(), "F")).toBe("the answer");
    expect(completion([], "F")).toBe("F");
  });

  test("a workflow agent's last assistant entry", () => {
    const keep = asBuilt(WORKFLOW, "let meowHeldEntry", "provider-result-text workflow-keep", "lastAssistantMessage");
    const run = (messages) => {
      let lastAssistantMessage;
      for (const message of messages) if (message.type === "assistant") lastAssistantMessage = keep({ message, lastAssistantMessage });
      return lastAssistantMessage;
    };
    const list = withCarrier();
    expect(run(list)).toBe(list[1]);
    const nat = nativeOf(withCarrier());
    expect(run(nat)).toBe(nat[2]);
    const only = carrierOnly();
    expect(run(only)).toBe(only[3]);                                                       // its own response: stopReason and usage are its own
    expect(run(native())).toEqual(native()[1]);
  });

  test("getTurnAnswer (turn.complete's answer)", async () => {
    // from 2.1.337 it reads the turn's messages itself (its caller slices the transcript)
    const answer = await linked("turn.complete: could not read the final message: ");
    const run = (messages) => answer(messages);
    expect(run(withCarrier())).toBe("the answer");
    expect(run(nativeOf(withCarrier()))).toBe("");
    expect(run(carrierOnly())).toBe("");
    expect(run(nativeOf(carrierOnly()))).toBe("");
    expect(run(native())).toBe("the answer");
    // upstream's own test still decides which entries count: an API error entry is not the answer
    expect(run([entry("msg_a", said("kept")), { ...entry("msg_a", said("err")), isApiErrorMessage: true }, entry("msg_a", carrier())])).toBe("kept");
  });

  test("the agent turn tracker: the answer and the usage agent.turn.complete reports", async () => {
    let event;
    const tracker = await linked("ended: endTurn,", {
      hasTurnHooks: () => true, bindTurn: () => {}, releaseTurn: () => {}, turnIndex: { forget: () => {} }, waitForTurnStart: async () => {},
      createHookDispatcher: () => ({ turn: { start: async () => {} } }), emitAgentTurnComplete: (e) => { event = e; },
    });
    const run = (messages) => {
      event = undefined;
      const t = tracker("prompt", "agent-1", new AbortController().signal, undefined, undefined, undefined);
      for (const m of messages) t.saw(m);
      t.ended({ isAborted: false, hasFailed: false });
      return { answer: event.answer, usage: event.usage };
    };
    const twoResponses = (list) => list.map((e) => (e.type === "assistant" && e.message.id === "msg_b" ? { ...e, message: { ...e.message, usage: { ...USAGE, output_tokens: 7 } } } : e));
    expect(run(withCarrier())).toEqual({ answer: "the answer", usage: run(native()).usage });
    expect(run(nativeOf(withCarrier())).answer).toBe("");
    // a carrier-only response is upstream's: its usage is counted, its answer is its own
    expect(run(twoResponses(carrierOnly()))).toEqual(run(twoResponses(nativeOf(carrierOnly()))));
    expect(run(twoResponses(carrierOnly())).answer).toBe("");
    expect(run(twoResponses(carrierOnly())).usage).not.toEqual(run(native()).usage);
    expect(run(native()).answer).toBe("the answer");
  });

  test("reviewHeldAgentReport: the reply whose text is redacted", async () => {
    const getLastAssistantMessage = (await engineLink()).get("getLastAssistantMessage");
    const held = asBuilt(TRANSCRIPT, "let lastAssistantMessage = agentContext && getLastAssistantMessage(agentContext.messages);", "provider-result-text held-report", "lastAssistantMessage");
    const run = (messages) => held({ agentContext: { messages }, getLastAssistantMessage });
    const list = withCarrier();
    expect(run(list)).toBe(list[1]);
    const only = carrierOnly();
    expect(run(only)).toBe(only[3]);
    const nat = native();
    expect(run(nat)).toBe(nat[1]);
  });

  test("lastChatMessage (the remote session's memory rows)", async () => {
    const lastChat = await linked('o.type === "assistant" || o.type === "user");');
    expect(lastChat(withCarrier())).toBe(true);
    expect(lastChat(nativeOf(withCarrier()))).toBe(false);
    expect(lastChat(carrierOnly())).toBe(false);                                            // not the earlier turn's text
    expect(lastChat(nativeOf(carrierOnly()))).toBe(false);
    expect(lastChat(native())).toBe(true);
  });

  test("m1: the spinner's after-reply-text gate", () => {
    const [, last, isUserOrAssistant, gate, mainFlag, since] = SPINNER.exec(read(SESSION));
    const spinner = asBuilt(SESSION, `let ${last} = messages.findLast(${isUserOrAssistant});`, `${gate} = focused.isMain`, gate);
    const userOrAssistant = (e) => e.type === "user" || e.type === "assistant";
    // the gate is in the stands too, so the built assignment lands there and not on a global
    const run = (messages) => spinner({ messages, focused: { isMain: true }, [mainFlag]: true, [since]: 0, [isUserOrAssistant]: userOrAssistant, [gate]: undefined });
    expect(run(withCarrier())).toBe(true);
    expect(run(nativeOf(withCarrier()))).toBe(false);
    expect(run(carrierOnly())).toBe(false);
    expect(run(native())).toBe(true);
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
