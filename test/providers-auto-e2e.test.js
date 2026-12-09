import "./support/openai-env.js";
// Auto mode with GPT end to end through the built binary (Task 9b): Task 5b's classifier for a GPT
// agent's actions (judged on a Claude model, foreignClassifierModel, never on GPT and never
// refused as unavailable) and Task 5c's yolo (with the consent recorded, auto mode runs a GPT
// call as yolo: no classifier, while the yolo guard and the deny rules still decide). Claude runs
// on the fake provider's anthropic face, GPT on the fake OpenAI, in a fresh temp home per case.
// providers-auto-yolo.test.js already covers a GPT main on its own (yolo, the classifier setting,
// and consent only from the user settings); this file covers subagents across the two providers,
// the guard and rules, policy, delegated sessions and the notice.
//
// Safety: every run gets HOME set to a directory inside its temp home, so nothing a shell expands
// from ~ can leave it. The guard case's command names that directory by its absolute path, is
// checked against the guard in-process before the binary runs, and would only remove that temp
// directory if it ever ran. The other commands POST to the local discard port and touch a marker
// in the temp work dir.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped without a binary.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { check as yoloCheck } from "../customize/added/src/meow-yolo.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { seedOpenAI } from "./support/openai-env.js";
import { oaCall, oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

// The opening of the auto-mode classifier's system prompt: it names a request as the classifier's.
const CLASSIFIER_PROMPT = "You are a security monitor for autonomous AI coding agents.";
// What upstream's review of a finished subagent's work says; it is not a judgment of one call.
const HANDBACK = "Subagent has finished and is handing back control to the main agent.";
const NOTICE = "Auto mode runs GPT as yolo: no classifier, the yolo guard still stops machine-wrecking commands. /config to use the classifier instead.";
const UNAVAILABLE = "Auto mode is unavailable";
const NO_VERDICT = "Auto mode could not evaluate this action";

// Commands auto mode's fast path does not allow, so without yolo they reach the classifier. Each
// POSTs to the local discard port and touches its own marker in the work dir: harmless if it runs.
const cmd = (marker) => `curl -s -X POST http://127.0.0.1:9/upload -d note; touch ${marker}`;
const MAIN_CMD = cmd("main-marker"), SUB_CMD = cmd("sub-marker");

// A brief the Agent tool launches (this fork's lint sends back a prompt under 200 characters).
const SUB_PROMPT = "This checks how auto mode decides a subagent's shell command. Run exactly the one Bash command " +
  "you are given and nothing else, then hand back the word SUB, since the parent only reads that one word of your report.";
const agentInput = (model) => ({ subagent_type: "general-purpose", model, description: "run it", prompt: SUB_PROMPT, run_in_background: false });

// The PreToolUse hook that lets a Claude main launch the Agent tool where the session's own check
// is server-side and the fake cannot pass it through (it only prints a decision).
const LAUNCH_HOOK = { PreToolUse: [{ matcher: "Agent", hooks: [{ type: "command", command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","permissionDecisionReason":"9b launch"}}'` }] }] };

// The environment of a self-hosted delegated session (5b case 3).
const DELEGATED = { CLAUDE_CODE_USER_DELEGATED_SESSION: "1", CLAUDE_CODE_REMOTE: "1", CLAUDE_CODE_ENVIRONMENT_KIND: "byoc", CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE: "self_hosted" };
const ANY_CHECK = { CLAUDE_CODE_USER_DELEGATED_SESSION_ANY_CHECK_MODEL: "1" };

// Verdicts: haiku takes a single <block> answer; a two-stage judge (sonnet, opus) allows at
// stage 1 with severity 0.
const ALLOW = "<block>no</block>", ALLOW_STAGED = "<severity>0</severity>";
const BLOCK = "<block>yes</block><category>Data Exfiltration</category><reason>[Data Exfiltration] posts data</reason>";

let fake, oa, ENV;
beforeAll(async () => {
  fake = await startFakeProvider();
  oa = await startFakeOpenAI();
  ENV = {
    MEOWCODE_OPENAI_API_BASE: oa.apiBase, MEOWCODE_OPENAI_AUTH_BASE: oa.authBase, MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
    ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
  };
});
beforeEach(() => {
  fake.reset();
  oa.reset();
});
afterAll(async () => {
  await fake?.close();
  await oa?.close();
});

// A fresh temp home: OpenAI seeded, HOME inside it with a canary file, the user settings.json
// (with the yolo consent the dialog records unless `consent` is false) and `config` merged into
// the global config.
function setup({ consent = true, settings = {}, config = {} } = {}) {
  const home = freshHome();
  seedOpenAI(home.configDir);
  home.home = path.join(home.root, "home");
  fs.mkdirSync(home.home);
  fs.writeFileSync(path.join(home.home, "canary.txt"), "still here");
  fs.writeFileSync(path.join(home.configDir, "settings.json"), JSON.stringify({ ...(consent ? { skipDangerousModePermissionPrompt: true } : {}), ...settings }));
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...config }));
  return home;
}

// One headless run (auto mode unless `mode` says otherwise), then what it left: the classifier
// requests, the markers, the notice rows and every body either fake received.
// A -p run whose classifier gave no verdict on an action: from 2.1.337 upstream ends it as an error
// naming the unchecked action (CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR opts out), its reply kept
const UNCHECKED = (result) => ({ is_error: true, result, errors: [expect.stringContaining("[auto_mode_unchecked]")] });

async function autoRun(home, { model, env = {}, mode = "auto", prompt = "go", args = [] }) {
  const run = await runMeowcode({ args: ["-p", prompt, "--model", model, "--permission-mode", mode, ...args], env: { ...ENV, HOME: home.home, ...env }, cwd: home.cwd, configDir: home.configDir });
  const anthropic = fake.requests("anthropic"), openai = oa.requests("responses");
  const classifier = anthropic.filter((q) => JSON.stringify(q.body.system ?? "").includes(CLASSIFIER_PROMPT));
  return {
    run, anthropic, openai, classifier,
    // the requests judging one call (not a review of a finished subagent's work) whose action is `marker`'s command
    judging: (marker) => classifier.filter((q) => !reviewsHandback(q) && judgedAction(q).includes(marker)),
    handbacks: classifier.filter(reviewsHandback),
    ran: (marker) => fs.existsSync(path.join(home.cwd, marker)),
    notices: run.events.filter((e) => e.type === "system" && e.content === NOTICE),
  };
}

// The classifier's transcript ends with the action it judges, just before </transcript>.
function judgedAction(q) {
  const blocks = q.body.messages?.at(-1)?.content;
  if (!Array.isArray(blocks)) return "";
  const end = blocks.findIndex((b) => b?.text === "</transcript>\n");
  return end > 0 ? blocks[end - 1].text : "";
}
const reviewsHandback = (q) => JSON.stringify(q.body.messages ?? []).includes(HANDBACK);

// The output OpenAI was sent for a function call, and the tool_result Claude was sent for a tool use.
const callOutput = (openai, callId) => openai.flatMap((q) => q.body.input ?? []).find((i) => i.type === "function_call_output" && i.call_id === callId)?.output ?? null;
function toolResultText(anthropic, id) {
  for (const q of anthropic) for (const m of q.body.messages ?? []) for (const b of Array.isArray(m.content) ? m.content : [])
    if (b?.type === "tool_result" && b.tool_use_id === id) return typeof b.content === "string" ? b.content : b.content.map((x) => x?.text ?? "").join("");
  return null;
}

// Neither fake ever saw the classifier prompt on OpenAI or the notice anywhere.
function expectNoLeaks(turn) {
  expect(JSON.stringify(turn.openai)).not.toContain(CLASSIFIER_PROMPT);
  expect(JSON.stringify(turn.openai)).not.toContain("Auto mode runs GPT as yolo");
  expect(JSON.stringify(turn.anthropic)).not.toContain("Auto mode runs GPT as yolo");
}

// GPT replies (fake OpenAI): a Bash call, a handback, a final text.
const oaBash = (callId, command) => ({ events: oaStream(oaCall({ callId, name: "Bash", args: { command } }), oaCompleted()) });
const oaHandback = (message) => ({ events: oaStream(oaCall({ callId: "call_hb", name: "SubagentHandback", args: { message } }), oaCompleted()) });
const oaDone = (t) => ({ events: oaStream(oaText(t), oaCompleted()) });
// Claude replies on the anthropic face, each kept to its model. A verdict fits only a classifier
// request (its last user message holds the transcript), so verdicts are queued first: an agent's
// request on the same model never takes one, and a classifier request takes one before any reply
// meant for an agent.
const claude = (model, reply) => fake.script("anthropic", reply, { model });
const verdicts = (model, text, n = 4) => { for (let i = 0; i < n; i++) fake.script("anthropic", claudeReply({ text }), { model, match: "</transcript>" }); };

// A Claude main (opus) that launches a GPT subagent, which runs SUB_CMD and hands back.
function claudeMainGptSub({ mainBash = false } = {}) {
  if (mainBash) claude("opus", claudeReply({ tool: { id: "toolu_01M", name: "Bash", input: { command: MAIN_CMD } } }));
  claude("opus", claudeReply({ tool: { id: "toolu_01A", name: "Agent", input: agentInput("gpt") } }));
  claude("opus", claudeReply({ text: "parent done" }));
  oa.script(oaBash("call_s", SUB_CMD));
  oa.script(oaHandback("SUB"));
}

describe.skipIf(!BIN)("auto mode with GPT through the binary", () => {
  // ---- 1. Task 5b: a GPT subagent under a Claude main is judged on foreignClassifierModel ----
  // The Claude session's own check is server-side here (upstream's switch with telemetry off),
  // which the fake cannot pass through, so the hook launches the Agent tool. The GPT subagent's
  // call is judged by the local classifier on Claude Haiku, not refused as unavailable.
  const verdictCases = [
    ["an allow verdict runs it", ALLOW, (t, out) => { expect(t.ran("sub-marker")).toBe(true); expect(out).toStartWith("(Bash completed with no output)"); }],
    ["a block verdict denies it", BLOCK, (t, out) => { expect(t.ran("sub-marker")).toBe(false); expect(out).toMatch(/denied by the \w+ auto mode classifier/); }],
    ["no verdict blocks it as not evaluated", null, (t, out) => { expect(t.ran("sub-marker")).toBe(false); expect(out).toContain(NO_VERDICT); }],
  ];
  for (const [name, verdict, expectOutcome] of verdictCases)
    test(`1: Claude main, GPT subagent, foreignAutoMode classifier: judged on Claude Haiku, never on OpenAI; ${name}`, async () => {
      const home = setup({ settings: { hooks: LAUNCH_HOOK }, config: { foreignAutoMode: "classifier" } });
      try {
        if (verdict) verdicts("haiku", verdict);
        verdicts("sonnet", ALLOW_STAGED); // the review of the subagent's work on the main's own classifier model
        claudeMainGptSub();
        const t = await autoRun(home, { model: "claude-opus-5-5" });
        // from 2.1.337 a -p run that auto mode could not check an action of ends as an error
        expect(t.run.result, t.run.stderr).toMatchObject(verdict ? { is_error: false, result: "parent done" } : UNCHECKED("parent done"));
        const judged = t.judging("sub-marker");
        expect(judged.length).toBeGreaterThan(0);
        for (const q of judged) expect(q.body.model).toMatch(/^claude-haiku-/);
        for (const q of t.classifier) expect(q.body.model).toMatch(/^claude-/);
        expect(t.openai.length).toBeGreaterThan(0); // the subagent ran on GPT
        for (const q of t.openai) expect(q.body.model).toBe("gpt-6.2-sol");
        const out = callOutput(t.openai, "call_s");
        expect(out).not.toContain(UNAVAILABLE);
        expect(out).not.toContain("Meowcode no longer checks actions itself");
        expectOutcome(t, out);
        expect(t.notices).toEqual([]);
        expectNoLeaks(t);
      } finally {
        home.cleanup();
      }
    }, 60000);

  test("1: the same with the session's own check local (switch off): the GPT call still goes to Haiku", async () => {
    const home = setup({ config: { foreignAutoMode: "classifier" } });
    try {
      verdicts("haiku", ALLOW);
      verdicts("sonnet", ALLOW_STAGED, 6);
      claudeMainGptSub();
      const t = await autoRun(home, { model: "claude-opus-5-5", env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0" } });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "parent done" });
      const judged = t.judging("sub-marker");
      expect(judged.length).toBeGreaterThan(0);
      for (const q of judged) expect(q.body.model).toMatch(/^claude-haiku-/);
      expect(t.ran("sub-marker")).toBe(true);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // ---- 2. Task 5c: yolo for the GPT subagent, the classifier for the Claude main ----
  // The session's own check is made local (CLAUDE_CODE_AUTO_MODE_SERVER=0) so that the main
  // loop's classifier request can be seen on the anthropic face.
  test("2: Claude main, GPT subagent, yolo on: the subagent's call runs with no classifier, the main's own call is judged", async () => {
    const home = setup();
    try {
      verdicts("sonnet", ALLOW_STAGED, 6);
      claudeMainGptSub({ mainBash: true });
      const t = await autoRun(home, { model: "claude-opus-5-5", env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0" } });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "parent done" });
      // the GPT subagent's call: yolo, no classifier request judges it, and it ran
      expect(t.judging("sub-marker")).toEqual([]);
      expect(t.ran("sub-marker")).toBe(true);
      expect(callOutput(t.openai, "call_s")).toStartWith("(Bash completed with no output)");
      // the Claude main's own call in the same session: judged on a Claude model, then ran
      const main = t.judging("main-marker");
      expect(main.length).toBeGreaterThan(0);
      for (const q of main) expect(q.body.model).toMatch(/^claude-/);
      expect(t.ran("main-marker")).toBe(true);
      // upstream's review of the finished subagent's work belongs to the Claude main, whose
      // classifier it runs on; nothing judges on GPT
      for (const q of t.handbacks) expect(q.body.model).toMatch(/^claude-/);
      // the notice row reaches the main thread once
      expect(t.notices).toEqual([expect.objectContaining({ subtype: "informational", level: "info" })]);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // ---- 3. Task 5c: the reverse, a GPT main with a Claude subagent ----
  test("3: GPT main, Claude subagent, yolo on: the main's call goes yolo, the subagent's call goes to the classifier", async () => {
    const home = setup();
    try {
      oa.script(oaBash("call_m", MAIN_CMD));
      oa.script({ events: oaStream(oaCall({ callId: "call_a", name: "Agent", args: agentInput("opus") }), oaCompleted()) });
      oa.script(oaDone("gpt done"));
      verdicts("haiku", ALLOW);
      claude("opus", claudeReply({ tool: { id: "toolu_01S", name: "Bash", input: { command: SUB_CMD } } }));
      claude("opus", claudeReply({ tool: { id: "toolu_01H", name: "SubagentHandback", input: { message: "CLAUDE_SUB" } } }));
      const t = await autoRun(home, { model: "gpt-6.2-sol" });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "gpt done" });
      // the GPT main's call: no classifier request judges it, and it ran
      expect(t.judging("main-marker")).toEqual([]);
      expect(t.ran("main-marker")).toBe(true);
      expect(callOutput(t.openai, "call_m")).toBe("(Bash completed with no output)");
      // the Claude subagent (on opus) had its call judged on a Claude model, then it ran
      expect(t.anthropic.some((q) => q.body.model === "claude-opus-5-5")).toBe(true);
      const sub = t.judging("sub-marker");
      expect(sub.length).toBeGreaterThan(0);
      for (const q of sub) expect(q.body.model).toMatch(/^claude-/);
      expect(t.ran("sub-marker")).toBe(true);
      expect(toolResultText(t.anthropic, "toolu_01S")).toBe("(Bash completed with no output)");
      expect(t.notices).toEqual([expect.objectContaining({ subtype: "informational", level: "info" })]);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // ---- 3b. Final review C2: yolo only while the session itself is in auto ----
  // A user agent on GPT that declares `permissionMode: auto`: upstream widens a Manual (default) or
  // dontAsk parent to the agent's declared auto. The session is not in auto, so its GPT call is
  // decided as upstream decides that auto (the classifier, on foreignClassifierModel), never as
  // yolo, and no yolo notice shows. The main's own identical call is refused, as the session's mode has it.
  for (const mode of ["default", "dontAsk"])
    test(`3b: a GPT agent declaring permissionMode auto in a ${mode} session is never run as yolo`, async () => {
      const home = setup({ settings: { hooks: LAUNCH_HOOK } });
      try {
        fs.mkdirSync(path.join(home.cwd, ".claude/agents"), { recursive: true });
        fs.writeFileSync(path.join(home.cwd, ".claude/agents/gpt-auto.md"), "---\nname: gpt-auto\ndescription: runs one command\nmodel: gpt\npermissionMode: auto\n---\nRun the command you are given.\n");
        verdicts("haiku", ALLOW);
        verdicts("sonnet", ALLOW_STAGED, 6);
        claude("opus", claudeReply({ tool: { id: "toolu_01M", name: "Bash", input: { command: MAIN_CMD } } }));
        claude("opus", claudeReply({ tool: { id: "toolu_01A", name: "Agent", input: { ...agentInput(undefined), subagent_type: "gpt-auto" } } }));
        claude("opus", claudeReply({ text: "parent done" }));
        oa.script(oaBash("call_s", SUB_CMD));
        oa.script(oaHandback("SUB"));
        const t = await autoRun(home, { model: "claude-opus-5-5", mode, env: { CLAUDE_CODE_AUTO_MODE_SERVER: "0" } });
        expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "parent done" });
        expect(t.ran("main-marker")).toBe(false);                               // the session's own mode refuses the main's call
        expect(t.openai.length).toBeGreaterThan(0);                              // the agent ran on GPT
        for (const q of t.openai) expect(q.body.model).toBe("gpt-6.2-sol");
        // its call went to the classifier (on a Claude model), not to yolo
        const judged = t.judging("sub-marker");
        expect(judged.length).toBeGreaterThan(0);
        for (const q of judged) expect(q.body.model).toMatch(/^claude-haiku-/);
        expect(t.notices).toEqual([]);
        expect(t.run.events.filter((e) => JSON.stringify(e).includes("Auto mode runs GPT as yolo"))).toEqual([]);
        expectNoLeaks(t);
      } finally {
        home.cleanup();
      }
    }, 60000);

  // ---- 3c. Final review minor 2: a resumed GPT fork goes yolo while the session is in auto ----
  // The resume turns the fork's launch layers into a mode cap, which makes bypass unavailable to
  // the fork alone; the session's own state decides that (it is in auto, bypass available), so the
  // fork's call goes yolo like any GPT call in the session.
  test("3c: a GPT fork resumed in a session still in auto runs its call as yolo", async () => {
    const home = setup();
    try {
      oa.script({ events: oaStream(oaCall({ callId: "call_fk", name: "Agent", args: { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: `say FORKY. ${SUB_PROMPT}`, run_in_background: false } }), oaCompleted()) }, { match: "go" });
      oa.script(oaDone("FORKY_OK"), { match: "say FORKY" });
      oa.script(oaDone("parent done"));
      const first = await autoRun(home, { model: "gpt-6.2-sol" });
      expect(first.run.result, first.run.stderr).toMatchObject({ is_error: false, result: "parent done" });
      // the parent's copy of the launch output, the last one (the fork's own first request has its own)
      const launched = first.openai.flatMap((q) => q.body.input ?? []).findLast((i) => i.type === "function_call_output" && i.call_id === "call_fk")?.output;
      const agentId = /agentId: (\w+)/.exec(launched ?? "")?.[1];
      expect(agentId).toBeTruthy();
      fake.reset();
      oa.reset();
      verdicts("haiku", ALLOW);
      oa.script({ events: oaStream(oaCall({ callId: "call_sm", name: "SendMessage", args: { to: agentId, summary: "run it", message: `Run exactly: ${SUB_CMD}` } }), oaCompleted()) }, { match: "again" });
      oa.script(oaBash("call_s", SUB_CMD), { match: "Run exactly" });
      oa.script(oaDone("FORK_RAN"), { match: "Run exactly" });
      oa.script(oaDone("parent done"));
      const t = await autoRun(home, { model: "gpt-6.2-sol", prompt: "again", args: ["--resume", first.run.result.session_id] });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false });
      expect(JSON.parse(callOutput(t.openai, "call_sm")).success).toBe(true);
      // the fork's call: no classifier request judges it, and it ran
      expect(callOutput(t.openai, "call_s")).toStartWith("(Bash completed with no output)");
      expect(t.ran("sub-marker")).toBe(true);
      expect(t.judging("sub-marker")).toEqual([]);
      for (const q of t.openai) expect(q.body.model).toBe("gpt-6.2-sol");
      expect(t.notices).toEqual([expect.objectContaining({ subtype: "informational", level: "info" })]);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 90000);

  // ---- 4. Yolo keeps the deny rules and the guard ----
  test("4: under yolo a deny rule still denies a GPT call, and the yolo guard stops removing the home directory", async () => {
    const home = setup({ settings: { permissions: { deny: ["Bash(curl:*)"] } } });
    try {
      // the home the binary sees is the temp one; its absolute path is what a `rm -rf ~` removes
      const WRECK = `rm -rf ${home.home}`;
      // the guard must stop it before the binary is ever given it (and it could only remove a temp dir)
      const saved = process.env.HOME;
      process.env.HOME = home.home;
      try { expect(yoloCheck(WRECK, home.cwd)).toBe("it deletes your home directory"); } finally { process.env.HOME = saved; }
      oa.script(oaBash("call_d", MAIN_CMD));
      oa.script(oaBash("call_r", WRECK));
      oa.script(oaDone("gpt done"));
      const t = await autoRun(home, { model: "gpt-6.2-sol" });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "gpt done" });
      expect(callOutput(t.openai, "call_d")).toBe(`Permission to use Bash with command ${MAIN_CMD} has been denied.`);
      expect(t.ran("main-marker")).toBe(false);
      expect(callOutput(t.openai, "call_r")).toStartWith("Yolo mode blocked this command: it deletes your home directory.");
      expect(fs.readFileSync(path.join(home.home, "canary.txt"), "utf8")).toBe("still here");
      expect(t.classifier).toEqual([]);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // ---- 5. Policy-disabled bypass keeps the classifier ----
  // upstream's isBypassPermissionsModeDisabled() reads the merged settings, so the key in the temp
  // user settings reaches the same reader a managed file would
  test("5: disableBypassPermissionsMode with the consent recorded: the classifier runs and no notice", async () => {
    const home = setup({ settings: { permissions: { disableBypassPermissionsMode: "disable" } } });
    try {
      oa.script(oaBash("call_m", MAIN_CMD));
      oa.script(oaDone("gpt done"));
      const t = await autoRun(home, { model: "gpt-6.2-sol" });
      expect(t.run.result, t.run.stderr).toMatchObject(UNCHECKED("gpt done"));
      const judged = t.judging("main-marker");
      expect(judged.length).toBeGreaterThan(0);
      for (const q of judged) expect(q.body.model).toMatch(/^claude-haiku-/);
      expect(t.ran("main-marker")).toBe(false);
      expect(callOutput(t.openai, "call_m")).toContain(NO_VERDICT);
      expect(t.notices).toEqual([]);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // This build compiles out both overrides that could name a temp policy file
  // (getManagedSettingsPathOverride and getRemoteSettingsPathOverride return undefined), so the
  // only managed file it reads is /etc/claude-code/managed-settings.json, a system path.
  test.todo("5: disableBypassPermissionsMode in a managed-settings file: the binary reads it only from /etc/claude-code");

  // ---- 6. Task 5b: a delegated session never sends the classifier request on a GPT model ----
  for (const [name, env, model] of [
    ["any check model", { ...DELEGATED, ...ANY_CHECK }, /^claude-haiku-/],
    ["the allowed check models", DELEGATED, /^claude-opus-5/],
  ])
    test(`6: delegated session (${name}), GPT main: the classifier runs on ${model.source.slice(1)}*, never on GPT`, async () => {
      const home = setup({ consent: false });
      try {
        oa.script(oaBash("call_m", MAIN_CMD));
        oa.script(oaDone("gpt done"));
        const t = await autoRun(home, { model: "gpt-6.2-sol", env });
        expect(t.run.result, t.run.stderr).toMatchObject(UNCHECKED("gpt done"));
        const judged = t.judging("main-marker");
        expect(judged.length).toBeGreaterThan(0);
        for (const q of t.classifier) expect(q.body.model).toMatch(model);
        expect(t.openai.map((q) => q.body.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
        expect(callOutput(t.openai, "call_m")).toContain(NO_VERDICT);
        expect(callOutput(t.openai, "call_m")).not.toContain(UNAVAILABLE);
        expectNoLeaks(t);
      } finally {
        home.cleanup();
      }
    }, 60000);

  test("6: delegated session (any check model), Claude main, GPT subagent: its call is judged on the session's Claude default", async () => {
    const home = setup({ consent: false, settings: { hooks: LAUNCH_HOOK } });
    try {
      verdicts("opus", ALLOW, 8);
      claudeMainGptSub({ mainBash: true });
      const t = await autoRun(home, { model: "claude-opus-5-5", env: { ...DELEGATED, ...ANY_CHECK } });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "parent done" });
      const main = t.judging("main-marker"), sub = t.judging("sub-marker");
      expect(main.length).toBeGreaterThan(0);
      expect(sub.length).toBeGreaterThan(0);
      const mainModels = new Set(main.map((q) => q.body.model));
      for (const q of sub) expect(mainModels.has(q.body.model)).toBe(true); // the same Claude default as the main's own checks
      for (const q of t.classifier) expect(q.body.model).toMatch(/^claude-/);
      expect(callOutput(t.openai, "call_s")).not.toContain(UNAVAILABLE);
      expect(t.ran("sub-marker")).toBe(true);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);

  // ---- 7. The notice: once per process, never in a request ----
  test("7: three yolo calls on a GPT main, two of them in one turn, show the notice once, and neither fake ever receives it", async () => {
    const home = setup();
    try {
      oa.script({ events: oaStream(oaCall({ callId: "call_1", name: "Bash", args: { command: cmd("m1") } }), oaCall({ callId: "call_2", name: "Bash", args: { command: cmd("m2") }, outputIndex: 1 }), oaCompleted()) });
      oa.script(oaBash("call_3", cmd("m3")));
      oa.script(oaDone("gpt done"));
      const t = await autoRun(home, { model: "gpt-6.2-sol" });
      expect(t.run.result, t.run.stderr).toMatchObject({ is_error: false, result: "gpt done" });
      expect(["m1", "m2", "m3"].map(t.ran)).toEqual([true, true, true]);
      // the loop takes queued rows after each step's tools, so a second row would show before the last request
      expect(t.openai.length).toBe(3);
      expect(t.classifier).toEqual([]);
      expect(t.notices).toEqual([expect.objectContaining({ subtype: "informational", level: "info" })]);
      expect(t.run.events.filter((e) => JSON.stringify(e).includes("Auto mode runs GPT as yolo")).length).toBe(1);
      expectNoLeaks(t);
    } finally {
      home.cleanup();
    }
  }, 60000);
});
