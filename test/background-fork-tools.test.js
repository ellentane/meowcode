import "./support/openai-env.js";
// A background session on a registry model that continues a copied session keeps that session's
// task tools (patch 86, final review I3, ruling 110 (b)): upstream's task-tool switch
// (areTodoToolsEnabled) turns them on for every background session, and a /fork with the agent view
// open on GPT then re-sent the whole copied history uncached. A fresh background session on GPT (a
// new agent-view session, a background job) keeps upstream's rule (re-review n2, ruling 111). The
// gate is checked where it sits in the built tree and the switch runs as built, with the tree's own
// modules and stand-ins for what it reads.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/86-background-fork-tools.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { SRC } from "./support/upstream.js";

const ID = "background-fork-tools";
const ENGINE = "meowcode-engine.js";
const GATE = "  if (isBackgroundSessionContext() && backgroundTaskTools(getMainLoopCanonical) || getTodoToolsOptIn()) { // meowcode: background-fork-tools gate";
const UPSTREAM = "  if (isBackgroundSessionContext() || getTodoToolsOptIn()) {";

const present = fs.existsSync(path.join(SRC, ENGINE));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
// the tree's module, absent from a tree built before this fix (its cases then fail)
const tools = fs.existsSync(path.join(SRC, "meow-background-tools.js")) ? await import(path.join(SRC, "meow-background-tools.js")) : {};
const { _resetRegistry } = present ? await import(path.join(SRC, "meow-models.js")) : {};
// the record a resume keeps of the session a copied session continues (patch 53)
const keys = present ? await import(path.join(SRC, "meow-cache-key-id.js")) : {};
const session = present ? (await import(path.join(SRC, "vendor/lodash/is-equal.js"))).currentSessionId : () => "";
// this process's session continues another's conversation (a /fork's background session), or not
const copied = () => keys.keyForkedSession(session(), "the-copied-session");
const fresh = () => keys._resetSessionKeys();

afterAll(() => removeTrees());

// The switch as built: its own text, made into a function over stand-ins for what it reads at
// module level (the tree's backgroundTaskTools among them).
function switchAsBuilt() {
  const text = read(ENGINE);
  const at = text.indexOf("\nfunction areTodoToolsEnabled() {\n");
  expect(at).toBeGreaterThan(0);
  const fnText = text.slice(at + 1, text.indexOf("\n}\n", at) + 2);
  expect(fnText.split("\n")[1]).toBe(GATE);
  return ({ background, optIn = false, model, supported = [], env = {} }) => new Function(
    "isBackgroundSessionContext", "getTodoToolsOptIn", "getMainLoopCanonical", "isApplicationInferenceProfile", "supportsTodoToolsModel", "env2", "backgroundTaskTools",
    `${fnText}\nreturn areTodoToolsEnabled();`,
  )(() => background, () => optIn, () => model, (m) => m.includes("application-inference-profile"), (m) => supported.includes(m), env, tools.backgroundTaskTools);
}

suite("a background session on a registry model keeps the copied session's task tools", () => {
  beforeEach(() => { seedOpenAI(configDir); _resetRegistry(); copied(); });
  afterEach(() => { cleanProviders(); _resetRegistry(); fresh(); });

  test("the gate is the switch's first test, with the switch's own names", () => {
    const text = read(ENGINE);
    expect(text.split(`${GATE}\n`).length).toBe(2);
    expect(text).not.toContain(`\n${UPSTREAM}\n`);
    expect(text).toMatch(/^import \{ backgroundTaskTools \} from "\.\/meow-background-tools\.js";$/m);
    // the switch decides by the model its next statement reads, and ends with the env override
    const at = text.indexOf(`${GATE}\n`);
    expect(text.slice(at + GATE.length + 1).split("\n").slice(0, 4)).toEqual(["    return true;", "  }", "  let mainLoopModel = getMainLoopCanonical();", "  if (mainLoopModel === undefined || isApplicationInferenceProfile(mainLoopModel) || supportsTodoToolsModel(mainLoopModel)) {"]);
  });

  test("on a registry model a background session that continues a copied session gets the foreground rule, as the copied session did", () => {
    const run = switchAsBuilt();
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(false);                    // the GPT session it copied had none
    expect(run({ background: false, model: "gpt-6.2-sol" })).toBe(false);                   // the foreground session: the same
    // the user's opt-in, or the env, gives them to both alike
    expect(run({ background: true, model: "gpt-6.2-sol", optIn: true })).toBe(true);
    expect(run({ background: true, model: "gpt-6.2-sol", env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: true } })).toBe(true);
  });

  test("n2: a fresh background session on a registry model keeps upstream's background rule", () => {
    fresh();
    const run = switchAsBuilt();
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(true);                     // a new agent-view session, a background job
    expect(run({ background: true, model: "gpt" })).toBe(true);
    expect(run({ background: false, model: "gpt-6.2-sol" })).toBe(false);                   // a foreground session is upstream's foreground rule
    // the record is read on every call: the resume that copies the session makes it after the first read
    copied();
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(false);
    expect(keys.continuesAnotherSession()).toBe(true);
    fresh();
    expect(keys.continuesAnotherSession()).toBe(false);
    // a session that resumes a conversation of its own is not a copy
    keys.keyResumedSession([{ type: "assistant", sessionId: session() }]);
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(true);
    // one whose conversation was sent in another session is
    keys.keyResumedSession([{ type: "user", sessionId: "x" }, { type: "assistant", sessionId: session(), requestSessionId: "the-origin" }]);
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(false);
  });

  test("on a model of ours upstream's background rule holds exactly", () => {
    const run = switchAsBuilt();
    expect(run({ background: true, model: "claude-opus-5-5" })).toBe(true);
    expect(run({ background: true, model: "claude-opus-5-5", supported: [] })).toBe(true);
    expect(run({ background: false, model: "claude-opus-5-5", supported: ["claude-opus-5-5"] })).toBe(true);
    expect(run({ background: false, model: "my-model", supported: [] })).toBe(false);
  });

  test("decided on every call from the session's current model: the default read before the resume restores the copied model decides nothing", () => {
    const run = switchAsBuilt();
    // before the resume has restored the copied session's model the switch reads the default one
    expect(run({ background: true, model: "claude-opus-5-5" })).toBe(true);
    expect(run({ background: true, model: "gpt-6.2-sol" })).toBe(false);
    expect(run({ background: true, model: undefined })).toBe(true);
    // a later move to one of ours gives upstream's rule back, and a move to GPT takes it away again
    expect(run({ background: true, model: "claude-opus-5-5" })).toBe(true);
    expect(run({ background: true, model: "gpt-6-luna" })).toBe(false);
  });

  test("backgroundTaskTools: a reader that fails, or junk, is upstream's rule", () => {
    const { backgroundTaskTools } = tools;
    expect(backgroundTaskTools(() => { throw new Error("gone"); })).toBe(true);
    expect(backgroundTaskTools(() => "")).toBe(true);
    expect(backgroundTaskTools(() => 7)).toBe(true);
    expect(backgroundTaskTools(() => "gpt")).toBe(false);                                   // the alias is a registry model too
    expect(backgroundTaskTools(() => "claude-opus-5-5")).toBe(true);
    expect(backgroundTaskTools(() => "fake-sol")).toBe(false);                              // any registry model
    expect(backgroundTaskTools(() => "opus[1m]")).toBe(true);
    // a session that started fresh: upstream's rule whatever the model, and the model is not read
    fresh();
    expect(backgroundTaskTools(() => "gpt-6.2-sol")).toBe(true);
    expect(backgroundTaskTools(() => { throw new Error("not read"); })).toBe(true);
  });

  // the gate rewrites upstream's line: putting it back is undoing that rewrite and the import only it uses
  const unpatch = (text) => text.replace(`${GATE}\n`, `${UPSTREAM}\n`).replace(/^import \{ backgroundTaskTools \} from "[^"]+";\n/m, "");
  test("patch 86 puts its line back exactly, and a second apply changes nothing", async () => {
    expect(unpatch(read(ENGINE))).not.toBe(read(ENGINE));
    await roundTrip(patch, { src: SRC, files: [ENGINE, "services/api/cloud/cloud-provider-cache.js"], patchId: ID, unpatch: (text, rel) => (rel === ENGINE ? unpatch(text) : text) });
  }, 180000);
});
