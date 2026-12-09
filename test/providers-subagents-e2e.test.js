import "./support/openai-env.js";
// Subagents across two providers, end to end through the built binary (Plan 1c Task 9a): a Claude
// parent runs a GPT subagent and a GPT parent a Claude one, each on its own cache key; the Agent
// tool's model enum and texts follow the owner's subagentProviders and the sign-in from the first
// request on; and every launch the clamp refuses (meow-subagent-guide.js refusalOf) says why, as
// the parent's tool result, before any request reaches either fake. Claude's calls go to the fake
// provider's anthropic face, OpenAI's to fake-openai.js; nothing reaches a real provider.
// Agent launches and Workflow agents run headless (-p). A teammate needs the session's team, which
// upstream makes only in an interactive start (startup-initialization: !isNonInteractive()), so the
// teammate cases drive the TUI through scripts/pty-harness.py (pyte; the fork's venv has it).
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped where there is no
// binary (and the teammate cases where there is no python with pyte).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { writeModelCache } from "../customize/added/src/meow-openai-models.js";
import { SALT_FILE, deriveCacheKey } from "../customize/added/src/meow-provider-cache-key.js";
import { STORE } from "../tools/fork/lib/store.js";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { CLIENT, ROWS, seedOpenAI } from "./support/openai-env.js";
import { oaCall, oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import { BIN, baseEnv, freshHome, runMeowcode } from "./support/run-meowcode.js";

// Ruling 26 (I9): the key a provider sees for an upstream session or agent id, under the salt the
// binary made in this home's config directory. Never compared with a raw id.
const providerKey = (home, id) => deriveCacheKey(fs.readFileSync(path.join(home.configDir, "providers", SALT_FILE), "utf8").trim(), id);

// The exact refusal texts, as meow-subagent-guide.js (refusalOf) and meow-models.js
// (unlistedRefusal) write them for the seeded account.
const PROVIDER_OFF = "OpenAI models are not allowed for subagents; Subagent providers in /config allows them.";
const NOT_ALLOWED = (name) => `${name} is not allowed by this session's model settings (availableModels or a managed policy); name another model.`;
const NO_SWITCH = (asked, name) => `${asked} is not one of the allowed models, and a subagent does not switch to ${name} in its place; name an allowed model.`;
const NOT_LISTED = (id) => `${id} is not on your ChatGPT plan's model list; /openai models shows the models you can use.`;
const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
const NO_FACTS = (name) => `${name} has no committed docs facts yet, so subagents can't use it.`;
const OURS = ["sonnet", "opus", "haiku", "fable"];
const SOL = ROWS[0]; // the seeded list's first row: the gpt alias's target
const LUNA = ROWS[1];

// A brief the prompt check (meow-subagent-lint.js) lets through: 200 characters or more, with a
// deliverable. `word` is what the subagent is scripted to answer.
const brief = (word) => `This checks which model a subagent runs on across providers, for an end-to-end test of the launch. ` +
  `Nothing needs reading or changing here: answer with the word ${word} and nothing else, since the parent only reads that one word of your reply.`;
const PARENT_PROMPT = "delegate this";

// The Agent tool as each wire carries it: Anthropic's tools list, or OpenAI's meowcode namespace.
const agentTool = (q) => q.body.tools.find((t) => t.name === "Agent");
const oaAgentTool = (q) => q.body.tools.flatMap((t) => (t.type === "namespace" ? t.tools : [t])).find((t) => t.name === "Agent");
// Whether the Agent tool offers gpt, by each text the model reads: the enum, the parameter's text
// and the tool's guide (its description).
const offersGpt = (tool, schema) => ({
  enum: schema.properties.model.enum.includes("gpt"),
  param: /\bgpt: /.test(schema.properties.model.description),
  guide: tool.description.includes("**gpt:"),
});
const anthropicOffer = (q) => offersGpt(agentTool(q), agentTool(q).input_schema);
const openaiOffer = (q) => offersGpt(oaAgentTool(q), oaAgentTool(q).parameters);
const ALL_OFFER = { enum: true, param: true, guide: true };
const NONE_OFFER = { enum: false, param: false, guide: false };

// The tool_result a Claude parent got for `id`, from the last request that carries it.
function toolResultIn(requests, id) {
  for (const q of [...requests].reverse()) {
    for (const m of q.body.messages ?? []) {
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type !== "tool_result" || b.tool_use_id !== id) continue;
        const text = typeof b.content === "string" ? b.content : b.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
        return { text, isError: b.is_error === true };
      }
    }
  }
  return null;
}
// The output a GPT parent got for its call `callId`.
function callOutputIn(requests, callId) {
  for (const q of [...requests].reverse()) {
    const item = (q.body.input ?? []).find((i) => i.type === "function_call_output" && i.call_id === callId);
    if (item) return typeof item.output === "string" ? item.output : JSON.stringify(item.output);
  }
  return null;
}
// The agent id an Agent tool result names ("agentId: <id>").
const agentIdIn = (text) => /agentId: (\w+)/.exec(text ?? "")?.[1];
// The <result> of the task notification for `toolUseId`, as a Claude parent received it.
function notificationResult(requests, toolUseId) {
  for (const q of requests) {
    for (const m of q.body.messages ?? []) {
      const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content ?? [];
      for (const b of blocks) {
        const hit = b.type === "text" && new RegExp(`<tool-use-id>${toolUseId}</tool-use-id>[\\s\\S]*?<result>([\\s\\S]*?)</result>`).exec(b.text);
        if (hit) return hit[1];
      }
    }
  }
  return null;
}
// The first user message's text: the parent's own prompt, or a subagent's brief.
const firstUserText = (q) => JSON.stringify(q.body.messages?.[0]?.content ?? q.body.input?.find((i) => i.role === "user")?.content ?? "");
// the TUI's session-title request (2.1.337) quotes the prompt inside `<session>`: a helper call, not the parent
const isTitle = (q) => firstUserText(q).includes(JSON.stringify("<session>\n").slice(0, -1));
const isParent = (q) => firstUserText(q).includes(PARENT_PROMPT) && !isTitle(q);

const setGlobalConfig = (home, patch) => {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
};
const userSettings = (home, settings) => fs.writeFileSync(path.join(home.configDir, "settings.json"), JSON.stringify(settings));
const customAgent = (home, name, model) => {
  fs.mkdirSync(path.join(home.cwd, ".claude/agents"), { recursive: true });
  const line = model === undefined ? "" : `model: ${model}\n`;
  fs.writeFileSync(path.join(home.cwd, `.claude/agents/${name}.md`), `---\nname: ${name}\ndescription: helps with test launches\n${line}---\nAnswer briefly.\n`);
};
const modelsFile = (home) => path.join(home.configDir, "providers", "openai-models.json");
// A subagent's sidecar (subagents/agent-<id>.meta.json), the one file of that name under the home's projects.
const sidecarFile = (home, agentId) => {
  const files = fs.readdirSync(path.join(home.configDir, "projects"), { recursive: true }).filter((f) => path.basename(String(f)) === `agent-${agentId}.meta.json`);
  expect(files).toHaveLength(1);
  return path.join(home.configDir, "projects", String(files[0]));
};

// A workflow whose one agent reports how its launch went, as the script's result.
const workflowScript = (options) => "export const meta = { name: 'probe', description: 'launch one agent' }\n" +
  `try { const out = await agent(${JSON.stringify(brief("WF_OK"))}, ${JSON.stringify(options)}); return 'RAN ' + String(out) } ` +
  "catch (e) { return 'REJECTED ' + e.message }";

// The interactive binary under the pty harness, async (the fakes answer from this event loop). It
// ends once the screen shows every `until` text, or after `seconds`.
const PY = (() => {
  for (const py of [process.env.MEOWCODE_REWIND_PYTHON, path.join(STORE, "venv/bin/python3")]) {
    if (py && fs.existsSync(py) && Bun.spawnSync([py, "-c", "import pyte"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) return py;
  }
  return null;
})();
const HARNESS = new URL("../scripts/pty-harness.py", import.meta.url).pathname;
// HOME is the case's temp root unless `env` names one, as runMeowcode has it.
async function runTui({ args, env = {}, cwd, configDir, root, seconds = 25, until = [] }) {
  const argv = [PY, HARNESS, "--cols", "120", "--rows", "40", "--seconds", String(seconds), ...until.flatMap((t) => ["--until", t]), "--", BIN, ...args];
  const proc = Bun.spawn(argv, { cwd, env: { ...baseEnv(configDir), ...(root !== undefined && { HOME: root }), ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [screen, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { screen, stderr, status, shown: until.every((t) => screen.includes(t)) };
}

describe.skipIf(!BIN)("subagents across providers through the binary", () => {
  let fake, oa, home, ENV;
  beforeAll(async () => {
    fake = await startFakeProvider();
    oa = await startFakeOpenAI();
    ENV = {
      MEOWCODE_OPENAI_API_BASE: oa.apiBase,
      MEOWCODE_OPENAI_AUTH_BASE: oa.authBase,
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
    };
  });
  beforeEach(() => {
    fake.reset();
    oa.reset();
    home = freshHome();
    seedOpenAI(home.configDir);
  });
  afterEach(() => home.cleanup());
  afterAll(async () => {
    await fake?.close();
    await oa?.close();
  });

  // A Claude parent's run whose first reply is `tool` (an Agent or Workflow call) and whose later
  // replies are plain text; returns the run.
  async function claudeParent(tool, { model = "opus", id = "claude-opus-5-5", env = {}, args = [], after = ["parent done"] } = {}) {
    fake.script("anthropic", claudeReply({ tool }), { model });
    for (const text of after) fake.script("anthropic", claudeReply({ text }), { model });
    return runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", id, ...args], env: { ...ENV, ...env }, ...home, timeoutMs: 45000 });
  }
  // For a refused launch: the parent got `text` as its tool result (an error), and no request
  // other than the parent's reached either fake.
  function expectRefusedClaudeSide(r, toolId, text, parentModel = "claude-opus-5-5") {
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(toolResultIn(fake.requests("anthropic"), toolId)).toEqual({ text, isError: true });
    expect(oa.requests("responses")).toEqual([]);
    const anthropic = fake.requests("anthropic");
    expect(anthropic.map((q) => [q.body.model, isParent(q)])).toEqual(anthropic.map(() => [parentModel, true]));
  }

  // ---- The plan's cases (task-9-plan-text.md Step 1, the fork key cases left to 9c) ----

  test.skipIf(!BIN)("a Claude parent offers gpt and runs a gpt subagent on its own key", async () => {
    oa.script({ events: oaStream(oaText("SUB_OK"), oaCompleted()) });
    const r = await claudeParent({ id: "toolu_01G", name: "Agent", input: { subagent_type: "general-purpose", model: "gpt", description: "ask", prompt: brief("SUB_OK"), run_in_background: false } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const first = fake.requests("anthropic").find((q) => /opus/.test(q.body.model));
    expect(agentTool(first).input_schema.properties.model.enum).toEqual([...OURS, "gpt"]);
    expect(agentTool(first).description).toMatch(/\n- \*\*gpt: GPT-[^*]+ \(ChatGPT plan\)\.\*\* /);
    const sub = oa.requests("responses");
    expect(sub.length).toBe(1);
    expect(sub[0].body.model).toBe(SOL.id); // the gpt target the seeded list gives
    const result = toolResultIn(fake.requests("anthropic"), "toolu_01G");
    expect(result.text).toContain("\n  SUB_OK\n");
    expect(result.text).toContain(`model: ${SOL.id} · effort: low · context: fresh`);
    const agentId = agentIdIn(result.text);
    expect(agentId).toBeTruthy();
    expect([sub[0].headers["session-id"], sub[0].body.prompt_cache_key]).toEqual([providerKey(home, agentId), providerKey(home, agentId)]);
    expect(sub[0].headers["session-id"]).not.toBe(providerKey(home, r.result.session_id));
    expect(JSON.stringify(fake.requests("anthropic").at(-1).body.messages)).toContain("SUB_OK");
  }, 60000);

  test.skipIf(!BIN)("a GPT parent runs a Claude subagent", async () => {
    oa.script({ events: oaStream(oaCall({ callId: "call_ag", name: "Agent", args: { subagent_type: "general-purpose", model: "haiku", description: "ask", prompt: brief("CLAUDE_SUB"), run_in_background: false } }), oaCompleted()) });
    fake.script("anthropic", claudeReply({ text: "CLAUDE_SUB" }), { model: "haiku" });
    oa.script({ events: oaStream(oaText("gpt done"), oaCompleted({ input: 4000, cached: 3500 })) });
    const r = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", SOL.id], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("gpt done");
    const output = callOutputIn(oa.requests("responses"), "call_ag");
    expect(output).toContain("\n  CLAUDE_SUB\n");
    expect(output).toContain("model: claude-haiku-5-5 · effort: medium · context: fresh");
    expect(fake.requests("anthropic").map((q) => q.body.model)).toEqual(["claude-haiku-5-5"]);
    const key = providerKey(home, r.result.session_id); // the parent's requests stay on the session's key
    expect(oa.requests("responses").map((q) => [q.body.model, q.headers["session-id"], q.body.prompt_cache_key])).toEqual([[SOL.id, key, key], [SOL.id, key, key]]);
  }, 60000);

  test.skipIf(!BIN)("a fork on a GPT main model with no committed facts runs (Ruling 12)", async () => {
    const NEW = { ...SOL, id: "gpt-7-new", displayName: "GPT-7-New" };
    seedOpenAI(home.configDir, { rows: [NEW] });
    oa.script({ events: oaStream(oaCall({ callId: "call_fk7", name: "Agent", args: { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: `say FORK7. ${brief("FORK7_OK")}`, run_in_background: false } }), oaCompleted()) }, { match: PARENT_PROMPT });
    oa.script({ events: oaStream(oaText("FORK7_OK"), oaCompleted()) }, { match: "say FORK7" });
    oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
    const r = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", NEW.id], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const requests = oa.requests("responses");
    expect(requests.map((q) => q.body.model)).toEqual([NEW.id, NEW.id, NEW.id]);
    expect(requests.filter((q) => JSON.stringify(q.body.input.at(-1)).includes("say FORK7")).length).toBe(1); // the fork ran
    expect(callOutputIn(requests, "call_fk7")).toContain("FORK7_OK");
  }, 60000);

  test.skipIf(!BIN)("the first schema build already carries the owner's subagentProviders", async () => { // M10: the schema is memoized
    setGlobalConfig(home, { subagentProviders: [] });
    fake.script("anthropic", claudeReply({ text: "ok" }), { model: "opus" });
    await runMeowcode({ args: ["-p", "hi", "--model", "claude-opus-5-5"], env: ENV, ...home });
    const q = fake.requests("anthropic").find((x) => /opus/.test(x.body.model));
    expect(agentTool(q).input_schema.properties.model.enum).toEqual(OURS);
    expect(anthropicOffer(q)).toEqual(NONE_OFFER);
  }, 60000);

  test.skipIf(!BIN)("not signed in at start: no gpt in the enum or the guide", async () => {
    seedOpenAI(home.configDir, { signedIn: false });
    fake.script("anthropic", claudeReply({ text: "ok" }), { model: "opus" });
    await runMeowcode({ args: ["-p", "hi", "--model", "claude-opus-5-5"], env: ENV, ...home });
    const q = fake.requests("anthropic").find((x) => /opus/.test(x.body.model));
    expect(agentTool(q).input_schema.properties.model.enum).toEqual(OURS);
    expect(agentTool(q).description).not.toContain("**gpt:");
    expect(anthropicOffer(q)).toEqual(NONE_OFFER);
  }, 60000);

  test.skipIf(!BIN)("a refused GPT agent says why and runs nowhere", async () => { // Review Focus 3
    setGlobalConfig(home, { subagentProviders: [] });
    customAgent(home, "gpt-helper", SOL.id);
    const r = await claudeParent({ id: "toolu_01R", name: "Agent", input: { subagent_type: "gpt-helper", description: "ask", prompt: brief("R"), run_in_background: false } });
    expectRefusedClaudeSide(r, "toolu_01R", PROVIDER_OFF);
    expect(fake.requests("anthropic").length).toBe(2); // no Claude run took its place
  }, 60000);

  // Review Focus 4, split in two: the request's effort (passes) and the launch line's note (fails).
  async function fittedLaunch() {
    seedOpenAI(home.configDir, { rows: [{ ...SOL, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" }] });
    oa.script({ events: oaStream(oaText("E_OK"), oaCompleted()) });
    const r = await claudeParent({ id: "toolu_01E", name: "Agent", input: { subagent_type: "general-purpose", model: "gpt", effort: "xhigh", description: "ask", prompt: brief("E_OK"), run_in_background: false } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    return toolResultIn(fake.requests("anthropic"), "toolu_01E").text;
  }

  test.skipIf(!BIN)("a GPT subagent's effort is fitted to its model's levels", async () => { // Review Focus 4
    const launched = await fittedLaunch();
    expect(oa.requests("responses").map((q) => [q.body.model, q.body.reasoning.effort])).toEqual([[SOL.id, "high"]]);
    expect(launched).toContain(`model: ${SOL.id} · effort: high`);
  }, 60000);

  // Ruling 104, D1 (was test.failing): upstream's run config (run-agent-spawn-hook.js VAr:
  // getModelEffortLevel) lowers xhigh to high before the clamp in agent-tool.js sees it, so patch 52
  // takes the note from the effort asked for, as the teammate path does (the fix round 2 teammate
  // case below), and still sends high.
  test.skipIf(!BIN)("a GPT subagent's launch line says xhigh is not one of its model's levels", async () => {
    const launched = await fittedLaunch();
    expect(oa.requests("responses").map((q) => [q.body.model, q.body.reasoning.effort])).toEqual([[SOL.id, "high"]]);
    expect(JSON.stringify(fake.requests("anthropic").at(-1).body.messages)).toContain(`effort xhigh is not one of ${SOL.displayName}'s levels`);
    expect(launched).toContain(`model: ${SOL.id} · effort: high (effort xhigh is not one of ${SOL.displayName}'s levels) · context: fresh`);
  }, 60000);

  // Task 5's effort fitting, second half: SendMessage's effort on a running GPT agent is fitted to
  // the same levels, and the agent's next request carries it.
  test.skipIf(!BIN)("SendMessage effort xhigh to a running GPT agent whose levels top out at high: effort now: high", async () => {
    seedOpenAI(home.configDir, { rows: [{ ...SOL, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" }] });
    // the agent's first reply is held, so it is still running when the SendMessage arrives
    oa.script({ raw: [oaStream(), { sleep: 2000 }, oaText("BG_OK") + oaCompleted()] });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01S", name: "Agent", input: { subagent_type: "general-purpose", model: "gpt", name: "worker", description: "ask", prompt: brief("BG_OK"), run_in_background: true } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01M", name: "SendMessage", input: { to: "worker", summary: "raise the effort", message: "Also answer BG_TWO after that.", effort: "xhigh" } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "waiting" }), { model: "opus" });
    const r = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", "claude-opus-5-5"], env: ENV, ...home, timeoutMs: 45000 });
    expect(r.result?.is_error, r.stderr).toBe(false);
    const sent = toolResultIn(fake.requests("anthropic"), "toolu_01M");
    expect(sent.isError).toBe(false);
    expect(sent.text).toContain("effort now: high");
    expect(sent.text).not.toContain("effort now: xhigh");
    const sub = oa.requests("responses");
    expect(sub.length).toBe(2); // the first turn and the one the message woke
    expect(JSON.stringify(sub[1].body.input.at(-1))).toContain("Also answer BG_TWO after that.");
    expect(sub.map((q) => [q.body.model, q.body.reasoning.effort])).toEqual([[SOL.id, "medium"], [SOL.id, "high"]]);
  }, 60000);

  // ---- Task 5's carried cases (task-5-report.md, the later sections winning) ----

  // B3: upstream's allowlist answer (availableModels) refuses a GPT subagent.
  test.skipIf(!BIN)("B3: availableModels without the gpt target refuses an Agent launch on gpt", async () => {
    userSettings(home, { availableModels: ["sonnet"] });
    const r = await claudeParent({ id: "toolu_01B3", name: "Agent", input: { subagent_type: "general-purpose", model: "gpt", description: "ask", prompt: brief("B3"), run_in_background: false } }, { model: "sonnet", id: "claude-sonnet-5-5" });
    expectRefusedClaudeSide(r, "toolu_01B3", NOT_ALLOWED(SOL.displayName), "claude-sonnet-5-5");
  }, 60000);

  test.skipIf(!BIN)("B3: availableModels without the gpt target makes a Workflow's agent() on gpt reject", async () => {
    userSettings(home, { availableModels: ["sonnet"] });
    const r = await claudeParent({ id: "toolu_01W3", name: "Workflow", input: { script: workflowScript({ model: "gpt", label: "b3" }) } },
      { model: "sonnet", id: "claude-sonnet-5-5", args: ["--allowedTools", "Workflow"], after: ["waiting", "parent done"] });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(notificationResult(fake.requests("anthropic"), "toolu_01W3")).toBe(JSON.stringify(`REJECTED ${NOT_ALLOWED(SOL.displayName)}`));
    expect(oa.requests("responses")).toEqual([]);
    expect(fake.requests("anthropic").every(isParent)).toBe(true);
  }, 60000);

  // B4: a GPT parent asks for a model of ours that the allowlist refuses. Upstream would inherit
  // the parent's model in its place; the clamp refuses instead, from each source of the request.
  for (const [source, setup, input] of [
    ["the tool's model", () => {}, { model: "opus" }],
    ["the definition's model", (h) => customAgent(h, "opus-helper", "opus"), { subagent_type: "opus-helper" }],
    ["CLAUDE_CODE_SUBAGENT_MODEL", () => ({ CLAUDE_CODE_SUBAGENT_MODEL: "opus" }), {}],
    ["CLAUDE_CODE_SUBAGENT_MODEL under the force env", () => ({ CLAUDE_CODE_SUBAGENT_MODEL: "opus", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" }), {}],
  ]) {
    test.skipIf(!BIN)(`B4: opus from ${source}, not allowed, is refused on a GPT parent with no switch to GPT`, async () => {
      userSettings(home, { availableModels: [SOL.id, "sonnet"] });
      const env = setup(home) ?? {};
      oa.script({ events: oaStream(oaCall({ callId: "call_b4", name: "Agent", args: { subagent_type: "general-purpose", description: "ask", prompt: brief("B4"), run_in_background: false, ...input } }), oaCompleted()) });
      oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
      const r = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", SOL.id], env: { ...ENV, ...env }, ...home });
      expect(r.result?.result, r.stderr).toBe("parent done");
      expect(callOutputIn(oa.requests("responses"), "call_b4")).toBe(NO_SWITCH("opus", SOL.displayName));
      expect(fake.requests("anthropic")).toEqual([]);
      const key = providerKey(home, r.result.session_id);
      expect(oa.requests("responses").map((q) => [q.body.model, q.headers["session-id"], isParent(q)])).toEqual([[SOL.id, key, true], [SOL.id, key, true]]);
    }, 60000);
  }

  // I5: an id the account's list doesn't hold, or an alias with no target, is refused at launch.
  test.skipIf(!BIN)("I5: a custom agent on a facts-backed id the list lacks is refused with the not-listed text", async () => {
    customAgent(home, "old-helper", "gpt-6.1-sol");
    const r = await claudeParent({ id: "toolu_01I5", name: "Agent", input: { subagent_type: "old-helper", description: "ask", prompt: brief("I5"), run_in_background: false } });
    expectRefusedClaudeSide(r, "toolu_01I5", NOT_LISTED("gpt-6.1-sol"));
  }, 60000);

  test.skipIf(!BIN)("I5: with no model cache, gpt has no target and gets the no-list text, not the login line", async () => {
    fs.rmSync(modelsFile(home));
    customAgent(home, "alias-helper", "gpt"); // the enum offers no gpt with no list, so the definition names it
    const r = await claudeParent({ id: "toolu_01NL", name: "Agent", input: { subagent_type: "alias-helper", description: "ask", prompt: brief("NL"), run_in_background: false } });
    expectRefusedClaudeSide(r, "toolu_01NL", NO_LIST);
    expect(agentTool(fake.requests("anthropic")[0]).input_schema.properties.model.enum).toEqual(OURS);
  }, 60000);

  // Ruling 89 (m18): under the force env the provider refusals still apply.
  test.skipIf(!BIN)("ruling 89: a forced env GPT model is refused when subagentProviders is empty", async () => {
    setGlobalConfig(home, { subagentProviders: [] });
    const env = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: SOL.id };
    const r = await claudeParent({ id: "toolu_01F", name: "Agent", input: { subagent_type: "general-purpose", description: "ask", prompt: brief("F"), run_in_background: false } }, { env });
    expectRefusedClaudeSide(r, "toolu_01F", PROVIDER_OFF);
  }, 60000);

  test.skipIf(!BIN)("ruling 89: a forced env GPT model makes a Workflow's agent() reject when subagentProviders is empty", async () => {
    setGlobalConfig(home, { subagentProviders: [] });
    const env = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: SOL.id };
    const r = await claudeParent({ id: "toolu_01WF", name: "Workflow", input: { script: workflowScript({ label: "forced" }) } },
      { env, args: ["--allowedTools", "Workflow"], after: ["waiting", "parent done"] });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(notificationResult(fake.requests("anthropic"), "toolu_01WF")).toBe(JSON.stringify(`REJECTED ${PROVIDER_OFF}`));
    expect(oa.requests("responses")).toEqual([]);
    expect(fake.requests("anthropic").every(isParent)).toBe(true);
  }, 60000);

  // Fix round 1: a model set by CLAUDE_CODE_SUBAGENT_MODEL is not inherited, so a fact-less one is refused.
  test.skipIf(!BIN)("CLAUDE_CODE_SUBAGENT_MODEL naming a fact-less listed GPT id is refused with the no-facts text", async () => {
    const NEW = { ...SOL, id: "gpt-7-new", displayName: "GPT-7-New" };
    seedOpenAI(home.configDir, { rows: [SOL, NEW] });
    const r = await claudeParent({ id: "toolu_01NF", name: "Agent", input: { subagent_type: "general-purpose", description: "ask", prompt: brief("NF"), run_in_background: false } },
      { env: { CLAUDE_CODE_SUBAGENT_MODEL: NEW.id } });
    expectRefusedClaudeSide(r, "toolu_01NF", NO_FACTS(NEW.displayName));
  }, 60000);

  // ---- Final review C1 and I1: the check where every run starts (patch 85) ----

  // A skill that runs forked on `model`; it answers SKILL_OK.
  const forkedSkill = (h, name, model) => {
    const dir = path.join(h.cwd, ".claude/skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: answers one word for a model test\ncontext: fork\nmodel: ${model}\n---\nAnswer with the word SKILL_OK and nothing else.\n`);
  };

  // C1: upstream inherits a GPT parent's model for a skill model the allowlist refuses; the run is
  // refused before any request instead of moving to GPT.
  test.skipIf(!BIN)("C1: a forked skill naming opus, not allowed, is refused on a GPT parent with no switch to GPT", async () => {
    userSettings(home, { availableModels: [SOL.id, "sonnet"] });
    forkedSkill(home, "probe", "opus");
    oa.script({ events: oaStream(oaCall({ callId: "call_sk", name: "Skill", args: { skill: "probe" } }), oaCompleted()) }, { match: PARENT_PROMPT });
    oa.script({ events: oaStream(oaText("SKILL_OK"), oaCompleted()) }, { match: "SKILL_OK" });
    oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
    const r = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", SOL.id], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const requests = oa.requests("responses");
    expect(requests.map((q) => [q.body.model, isParent(q)])).toEqual([[SOL.id, true], [SOL.id, true]]);
    expect(fake.requests("anthropic")).toEqual([]);
    // the skill loader hands the run its model already resolved, so the text names the full id
    expect(callOutputIn(requests, "call_sk")).toContain(NO_SWITCH("claude-opus-5-5", SOL.displayName));
    expect(callOutputIn(requests, "call_sk")).not.toContain("SKILL_OK");
  }, 60000);

  // I1: "Subagent providers: none" holds for a forked skill too.
  test.skipIf(!BIN)("I1: a forked skill on gpt is refused when subagentProviders is empty", async () => {
    setGlobalConfig(home, { subagentProviders: [] });
    forkedSkill(home, "probe", "gpt");
    oa.script({ events: oaStream(oaText("SKILL_OK"), oaCompleted()) });
    const r = await claudeParent({ id: "toolu_01SK", name: "Skill", input: { skill: "probe" } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(oa.requests("responses")).toEqual([]);
    const anthropic = fake.requests("anthropic");
    expect(anthropic.map((q) => [q.body.model, isParent(q)])).toEqual(anthropic.map(() => ["claude-opus-5-5", true]));
    const result = toolResultIn(anthropic, "toolu_01SK");
    expect(result.text).toContain(PROVIDER_OFF);
    expect(result.isError).toBe(true);
  }, 60000);

  // Re-review risk 2 (ruling 111): a skill that names a listed GPT id with no committed docs facts
  // is an explicit choice, refused as the Agent launch refuses it, before any request.
  test.skipIf(!BIN)("risk 2: a forked skill naming a fact-less listed GPT id is refused with the no-facts text", async () => {
    const NEW = { ...SOL, id: "gpt-7-new", displayName: "GPT-7-New" };
    seedOpenAI(home.configDir, { rows: [SOL, NEW] });
    forkedSkill(home, "probe", NEW.id);
    oa.script({ events: oaStream(oaText("SKILL_OK"), oaCompleted()) });
    const r = await claudeParent({ id: "toolu_01RF", name: "Skill", input: { skill: "probe" } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(oa.requests("responses")).toEqual([]);
    const anthropic = fake.requests("anthropic");
    expect(anthropic.map((q) => [q.body.model, isParent(q)])).toEqual(anthropic.map(() => ["claude-opus-5-5", true]));
    const result = toolResultIn(anthropic, "toolu_01RF");
    expect(result.text).toContain(NO_FACTS(NEW.displayName));
    expect(result.isError).toBe(true);
  }, 60000);

  // ---- Ruling 88: the start-up order ----

  // The first request's Agent tool already agrees, in all three texts, with the settings and the
  // sign-in: the enum, the parameter text and the guide offer gpt together or not at all. The
  // no-cache session is one whose first request goes out before any model list was ever read.
  for (const [setup, prep, offer] of [
    ["signed in, default providers", () => {}, ALL_OFFER],
    ["subagentProviders [openai]", (h) => setGlobalConfig(h, { subagentProviders: ["openai"] }), ALL_OFFER],
    ["subagentProviders []", (h) => setGlobalConfig(h, { subagentProviders: [] }), NONE_OFFER],
    ["signed out", (h) => seedOpenAI(h.configDir, { signedIn: false }), NONE_OFFER],
    ["no model list read yet", (h) => fs.rmSync(modelsFile(h)), NONE_OFFER],
  ]) {
    test.skipIf(!BIN)(`ruling 88: the first request's Agent tool agrees with the start-up state (${setup})`, async () => {
      prep(home);
      fake.script("anthropic", claudeReply({ text: "ok" }), { model: "opus" });
      const r = await runMeowcode({ args: ["-p", "hi", "--model", "claude-opus-5-5"], env: ENV, ...home });
      expect(r.result?.is_error, r.stderr).toBe(false);
      expect(anthropicOffer(fake.requests("anthropic")[0])).toEqual(offer);
    }, 60000);
  }

  test.skipIf(!BIN)("ruling 88: a GPT parent's first request agrees too (subagentProviders [] and the default)", async () => {
    setGlobalConfig(home, { subagentProviders: [] });
    const r1 = await runMeowcode({ args: ["-p", "hi", "--model", SOL.id], env: ENV, ...home });
    expect(r1.result?.is_error, r1.stderr).toBe(false);
    expect(openaiOffer(oa.requests("responses")[0])).toEqual(NONE_OFFER);
    oa.reset();
    setGlobalConfig(home, { subagentProviders: null });
    const r2 = await runMeowcode({ args: ["-p", "hi", "--model", SOL.id], env: ENV, ...home });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    expect(openaiOffer(oa.requests("responses")[0])).toEqual(ALL_OFFER);
  }, 60000);

  // ---- Task 0's ownership ledger and the alias ----

  // Modelled on the two ledger cases in providers-openai-e2e.test.js: a gpt subagent ran on the
  // alias's target; a later list changes; the parent resumes that agent with SendMessage in a
  // resumed session. `edit(meta)` may change the agent's sidecar between the runs, and `between()`
  // anything else in the home; `input` adds to the Agent call's. Returns the resumed run's OpenAI
  // requests and the parent's requests.
  async function resumeGptAgentAfter(rows, { edit = null, between = null, input = {}, env = {} } = {}) {
    oa.script({ events: oaStream(oaText("FIRST_OK"), oaCompleted()) });
    const r1 = await claudeParent({ id: "toolu_01L", name: "Agent", input: { subagent_type: "general-purpose", model: "gpt", description: "ask", prompt: brief("FIRST_OK"), run_in_background: false, ...input } });
    expect(r1.result?.result, r1.stderr).toBe("parent done");
    expect(oa.requests("responses").map((q) => q.body.model)).toEqual([SOL.id]);
    const agentId = agentIdIn(toolResultIn(fake.requests("anthropic"), "toolu_01L").text);
    expect(agentId).toBeTruthy();
    // the sidecar keeps the call's alias and, beside it, the id the agent ran on (patch 84)
    const metaFile = sidecarFile(home, agentId);
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    expect([meta.model, meta.meowModel]).toEqual(["gpt", { id: SOL.id, provider: "openai" }]);
    const before = meta;
    if (edit) fs.writeFileSync(metaFile, JSON.stringify(edit(meta)));
    writeModelCache(CLIENT, rows, { nowS: Math.floor(Date.now() / 1000), file: modelsFile(home) });
    between?.();
    fake.reset();
    oa.reset();
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01L2", name: "SendMessage", input: { to: agentId, summary: "one more answer", message: "Answer AGAIN_OK now." } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "waiting" }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "parent done" }), { model: "opus" });
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id, "--model", "claude-opus-5-5"], env: { ...ENV, ...env }, ...home, timeoutMs: 45000 });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    expect(fake.requests("anthropic").every((q) => q.body.model === "claude-opus-5-5")).toBe(true);
    return { sub: oa.requests("responses"), parent: fake.requests("anthropic"), sent: toolResultIn(fake.requests("anthropic"), "toolu_01L2"), agentId, metaFile, before };
  }

  // Ruling 104, D2 (was test.failing): the resume takes the id the sidecar recorded (patch 84), so a
  // target the new list drops refuses the resume with the not-listed text, before any request.
  test.skipIf(!BIN)("a GPT subagent whose gpt target a later list drops is refused on resume, never switched", async () => {
    const { sub, parent, sent, agentId } = await resumeGptAgentAfter([LUNA]);
    expect(sub).toEqual([]); // neither the dropped target nor the new first model
    expect(JSON.stringify(parent.map((q) => q.body.messages))).toContain(JSON.stringify(NOT_LISTED(SOL.id)).slice(1, -1));
    // SendMessage's own result is the refusal, in upstream's shape for a resume that failed
    expect(JSON.parse(sent.text)).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: ${NOT_LISTED(SOL.id)}` });
  }, 90000);

  // The same with the target still listed: the alias's new target does not take the agent over,
  // and the continuation records the id again.
  test.skipIf(!BIN)("a resumed GPT subagent stays on the id it ran on when a later list puts another model first", async () => {
    const { sub, metaFile } = await resumeGptAgentAfter([LUNA, SOL]);
    expect(sub.map((q) => q.body.model)).toEqual([SOL.id]);
    expect(JSON.stringify(sub[0].body.input)).toContain("Answer AGAIN_OK now.");
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).meowModel).toEqual({ id: SOL.id, provider: "openai" });
  }, 90000);

  // A sidecar from before patch 84 has no record: its resume resolves the call's alias as it always
  // has (the brief keeps that behaviour), so the new first model runs.
  test.skipIf(!BIN)("a sidecar written before the model record resumes as before: the alias re-resolves", async () => {
    const { sub, metaFile } = await resumeGptAgentAfter([LUNA, SOL], { edit: ({ meowModel, ...rest }) => rest });
    expect(sub.map((q) => q.body.model)).toEqual([LUNA.id]);
    // and from then on it has the record of the model it now runs on
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).meowModel).toEqual({ id: LUNA.id, provider: "openai" });
  }, 90000);

  // Ruling 108 (m2): under CLAUDE_CODE_SUBAGENT_MODEL_FORCE upstream drops the pinned model and
  // resolves the env's, another listed GPT model: the resume is refused, not moved to it.
  test.skipIf(!BIN)("ruling 108: a resumed GPT subagent is refused when a forced env model is another GPT model", async () => {
    const { sub, sent, agentId } = await resumeGptAgentAfter(ROWS, { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: LUNA.id } });
    expect(sub).toEqual([]);
    expect(JSON.parse(sent.text)).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: it ran on ${SOL.id} and would now run on ${LUNA.id}; a resumed agent never switches model, so start a new agent instead` });
  }, 90000);

  // Final review I1 and minor 1: a resume gets the checks a launch gets (patch 84's guard, with
  // patch 85's refusals): the provider, the allowlist and the sign-in, before any request.
  const couldNotResume = (agentId, why) => ({ success: false, message: `Agent "${agentId}" could not be resumed: ${why}` });
  test.skipIf(!BIN)("I1: a resumed GPT subagent is refused once subagentProviders is empty", async () => {
    const { sub, sent, agentId } = await resumeGptAgentAfter(ROWS, { between: () => setGlobalConfig(home, { subagentProviders: [] }) });
    expect(sub).toEqual([]);
    expect(JSON.parse(sent.text)).toEqual(couldNotResume(agentId, PROVIDER_OFF));
  }, 90000);

  test.skipIf(!BIN)("minor 1: a resumed GPT subagent whose id availableModels now excludes is refused at the resume", async () => {
    const { sub, sent, agentId } = await resumeGptAgentAfter(ROWS, { between: () => userSettings(home, { availableModels: ["opus"] }) });
    expect(sub).toEqual([]);
    expect(JSON.parse(sent.text)).toEqual(couldNotResume(agentId, NOT_ALLOWED(SOL.displayName)));
  }, 90000);

  // OpenAI kept as a subagent provider: the default list drops it with the sign-in
  test.skipIf(!BIN)("I1: a resumed GPT subagent is refused when OpenAI is signed out now", async () => {
    const { sub, sent, agentId } = await resumeGptAgentAfter(ROWS, { between: () => { seedOpenAI(home.configDir, { signedIn: false }); setGlobalConfig(home, { subagentProviders: ["openai"] }); } });
    expect(sub).toEqual([]);
    const { success, message } = JSON.parse(sent.text);
    expect(success).toBe(false);
    expect(message).toStartWith(`Agent "${agentId}" could not be resumed: GPT models need \`/openai login\``);
  }, 90000);

  // Fix round 1 (critical): the worktree cleanup rebuilds the sidecar from the launch's fields, where
  // the model is the "gpt" asked for; it keeps the model record, so the resume stays on the id.
  test.skipIf(!BIN)("a worktree agent's sidecar keeps its model record through the cleanup, and its resume stays on the id", async () => {
    const git = (...args) => Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: home.cwd, env: { ...baseEnv(home.configDir), HOME: home.root } });
    expect(git("init", "-q").exitCode).toBe(0);
    expect(git("commit", "-q", "--allow-empty", "-m", "base").exitCode).toBe(0);
    const { sub, metaFile, before } = await resumeGptAgentAfter([LUNA, SOL], { input: { isolation: "worktree" } });
    expect(before.worktreeCleanlyRemoved).toBe(true);                         // the cleanup rewrote the sidecar
    expect(sub.map((q) => q.body.model)).toEqual([SOL.id]);
    expect(JSON.parse(fs.readFileSync(metaFile, "utf8")).meowModel).toEqual({ id: SOL.id, provider: "openai" });
  }, 90000);

  // Ruling 105: a resume never crosses providers. The agent's record names the provider it ran on;
  // a resume whose resolution (inherit, a fork's parent) lands on another provider's model is
  // refused before any request, naming both models.
  const CROSS = (ran, now) => `it ran on ${ran} and would now run on ${now}, a model of another provider; a resumed agent never switches provider, so start a new agent instead`;

  // An inheriting subagent: upstream records the model it resolved at the launch as the sidecar's
  // `model` (persistAgentMetadata's "rl" spread), and its resume resolves that model, so a parent
  // resumed on GPT does not take it over by itself: it stays on the model of ours it ran on, with
  // no request to OpenAI for it. But once that model is no longer allowed (availableModels),
  // upstream's resolution falls back to the parent's model, now GPT: patch 84's guard refuses the
  // resume before any request, naming both models.
  async function inheritedThenGptParent(settings, edit = null) {
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01I", name: "Agent", input: { subagent_type: "general-purpose", description: "ask", prompt: brief("INH_OK"), run_in_background: false } } }), { model: "opus", match: PARENT_PROMPT });
    fake.script("anthropic", claudeReply({ text: "INH_OK" }), { model: "opus", match: "INH_OK" });
    fake.script("anthropic", claudeReply({ text: "parent done" }), { model: "opus" });
    const r1 = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", "claude-opus-5-5"], env: ENV, ...home, timeoutMs: 45000 });
    expect(r1.result?.result, r1.stderr).toBe("parent done");
    const agentId = agentIdIn(toolResultIn(fake.requests("anthropic"), "toolu_01I").text);
    expect(fake.requests("anthropic").filter((q) => !isParent(q)).map((q) => q.body.model)).toEqual(["claude-opus-5-5"]);  // it inherited opus
    const meta = JSON.parse(fs.readFileSync(sidecarFile(home, agentId), "utf8"));
    expect([meta.model, meta.meowModel]).toEqual(["claude-opus-5-5", { id: "claude-opus-5-5", provider: "native" }]);
    if (settings) userSettings(home, settings);
    if (edit) fs.writeFileSync(sidecarFile(home, agentId), JSON.stringify(edit(meta)));
    fake.reset();
    oa.reset();
    oa.script({ events: oaStream(oaCall({ callId: "call_sm", name: "SendMessage", args: { to: agentId, summary: "one more answer", message: "Answer AGAIN_OK now." } }), oaCompleted()) });
    fake.script("anthropic", claudeReply({ text: "AGAIN_OK" }), { model: "opus" });
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id, "--model", SOL.id], env: ENV, ...home, timeoutMs: 45000 });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    const requests = oa.requests("responses");
    expect(requests.every(isParent)).toBe(true);                                 // OpenAI saw only the parent
    return { agentId, sub: fake.requests("anthropic"), sent: JSON.parse(callOutputIn(requests, "call_sm")) };
  }

  test.skipIf(!BIN)("ruling 105: a subagent that inherited a model of ours stays on it when its resumed parent is on GPT", async () => {
    const { sub, sent } = await inheritedThenGptParent();
    expect(sub.map((q) => q.body.model)).toEqual(["claude-opus-5-5"]);          // the model it ran on, not the parent's GPT model
    expect(JSON.stringify(sub[0].body.messages.at(-1))).toContain("Answer AGAIN_OK now.");
    expect(sent.success).toBe(true);
  }, 90000);

  // Ruling 108 (m1): a sidecar that lost upstream's record of the resolved model (the worktree
  // cleanup's rewrite, or the record switched off) would make the resume inherit the GPT parent's
  // model; it resumes on the recorded model of ours instead, not refused and not moved.
  test.skipIf(!BIN)("ruling 108: a subagent of ours whose sidecar has no model stays on it when its resumed parent is on GPT", async () => {
    const { sub, sent } = await inheritedThenGptParent(null, ({ model, ...rest }) => rest);
    expect(sub.map((q) => q.body.model)).toEqual(["claude-opus-5-5"]);
    expect(JSON.stringify(sub[0].body.messages.at(-1))).toContain("Answer AGAIN_OK now.");
    expect(sent.success).toBe(true);
  }, 90000);

  test.skipIf(!BIN)("ruling 105: a subagent whose model of ours would fall back to its resumed GPT parent's is refused", async () => {
    const { agentId, sub, sent } = await inheritedThenGptParent({ availableModels: [SOL.id] });
    expect(sub).toEqual([]);                                                     // neither the model it ran on nor any other
    expect(sent).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: ${CROSS("claude-opus-5-5", SOL.id)}` });
  }, 90000);

  test.skipIf(!BIN)("ruling 105: a fork of a GPT parent is refused when its resumed parent is on a model of ours", async () => {
    oa.script({ events: oaStream(oaCall({ callId: "call_fk", name: "Agent", args: { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: `say FORK9. ${brief("FORK9_OK")}`, run_in_background: false } }), oaCompleted()) }, { match: PARENT_PROMPT });
    oa.script({ events: oaStream(oaText("FORK9_OK"), oaCompleted()) }, { match: "say FORK9" });
    oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
    const r1 = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", SOL.id], env: ENV, ...home, timeoutMs: 45000 });
    expect(r1.result?.result, r1.stderr).toBe("parent done");
    const output = callOutputIn(oa.requests("responses"), "call_fk");
    expect(output).toContain("context: fork");
    const agentId = agentIdIn(output);
    expect(JSON.parse(fs.readFileSync(sidecarFile(home, agentId), "utf8")).meowModel).toEqual({ id: SOL.id, provider: "openai" });
    fake.reset();
    oa.reset();
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01F2", name: "SendMessage", input: { to: agentId, summary: "one more answer", message: "Answer AGAIN_OK now." } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "parent done" }), { model: "opus" });
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id, "--model", "claude-opus-5-5"], env: ENV, ...home, timeoutMs: 45000 });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    expect(oa.requests("responses")).toEqual([]);                                // not its GPT model, not the parent's
    const parent = fake.requests("anthropic");
    expect(parent.map((q) => [q.body.model, isParent(q)])).toEqual(parent.map(() => ["claude-opus-5-5", true]));
    expect(JSON.parse(toolResultIn(parent, "toolu_01F2").text)).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: ${CROSS(SOL.id, "claude-opus-5-5")}` });
  }, 90000);

  // Ruling 107: a GPT fork resumes on the GPT model it ran on only. Its parent's session resumed on
  // another listed GPT model would move it silently (and uncached), so the resume is refused before
  // any request for the fork.
  test.skipIf(!BIN)("ruling 107: a GPT fork is refused when its resumed parent is on another GPT model", async () => {
    oa.script({ events: oaStream(oaCall({ callId: "call_fk", name: "Agent", args: { subagent_type: "general-purpose", inherit_context: true, description: "fork", prompt: `say FORK8. ${brief("FORK8_OK")}`, run_in_background: false } }), oaCompleted()) }, { match: PARENT_PROMPT });
    oa.script({ events: oaStream(oaText("FORK8_OK"), oaCompleted()) }, { match: "say FORK8" });
    oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
    const r1 = await runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", SOL.id], env: ENV, ...home, timeoutMs: 45000 });
    expect(r1.result?.result, r1.stderr).toBe("parent done");
    const output = callOutputIn(oa.requests("responses"), "call_fk");
    expect(output).toContain("context: fork");
    const agentId = agentIdIn(output);
    expect(JSON.parse(fs.readFileSync(sidecarFile(home, agentId), "utf8")).meowModel).toEqual({ id: SOL.id, provider: "openai" });
    fake.reset();
    oa.reset();
    oa.script({ events: oaStream(oaCall({ callId: "call_sm", name: "SendMessage", args: { to: agentId, summary: "one more answer", message: "Answer AGAIN_OK now." } }), oaCompleted()) });
    oa.script({ events: oaStream(oaText("parent done"), oaCompleted()) });
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id, "--model", LUNA.id], env: ENV, ...home, timeoutMs: 45000 });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    expect(fake.requests("anthropic")).toEqual([]);
    const requests = oa.requests("responses");
    expect(requests.every(isParent)).toBe(true);                                 // no request for the fork, on either GPT model
    expect(requests.map((q) => q.body.model)).toEqual(requests.map(() => LUNA.id));
    expect(JSON.parse(callOutputIn(requests, "call_sm"))).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: it ran on ${SOL.id} and would now run on ${LUNA.id}, its parent's model now; a resumed fork never switches model, so start a new agent instead` });
  }, 90000);

  // ---- Teammates, in the TUI ----

  describe.skipIf(!PY)("teammates in an interactive session", () => {
    const TEAM_ENV = { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" };
    // The TUI asks once about a custom API key; the test key is approved up front.
    const approveKey = () => setGlobalConfig(home, { customApiKeyResponses: { approved: ["sk-ant-SEAMKEY"], rejected: [] } });
    // From 2.1.337 the TUI asks for the session's title with the first prompt inside `<session>`,
    // so its reply is scripted first: a reply matched on the prompt would otherwise answer the title.
    const scriptTitle = () => fake.script("anthropic", claudeReply({ text: '{"title":"Delegate"}' }), { match: "<session>\n" });
    // A Claude leader's session: the leader's first reply spawns the teammate `name`, its next says
    // SPAWNED; anything after that (the teammate's idle message) gets the fake's "ok".
    async function leader(input, { model = "sonnet", id = "claude-sonnet-5-5", env = {}, until = ["SPAWNED"] } = {}) {
      approveKey();
      scriptTitle();
      fake.script("anthropic", claudeReply({ tool: { id: "toolu_01TM", name: "Agent", input: { name: "helper", description: "ask", prompt: brief("TEAM_OK"), ...input } } }), { model, match: PARENT_PROMPT });
      fake.script("anthropic", claudeReply({ text: "SPAWNED" }), { model });
      const r = await runTui({ args: ["--model", id, "--permission-mode", "default", PARENT_PROMPT], env: { ...ENV, ...TEAM_ENV, ...env }, ...home, until });
      expect(r.shown, `${r.screen}\n${r.stderr}`).toBe(true);
      return r;
    }
    const leaderRequests = () => fake.requests("anthropic").filter(isParent);

    test.skipIf(!BIN)("fix round 1: a teammate on gpt with availableModels [gpt-6.2-sol, sonnet] runs on gpt-6.2-sol", async () => {
      userSettings(home, { availableModels: [SOL.id, "sonnet"] });
      customAgent(home, "mate");
      oa.script({ events: oaStream(oaText("TEAM_OK"), oaCompleted()) });
      await leader({ subagent_type: "mate", model: "gpt" }, { until: ["SPAWNED", "Teammate @helper finished"] });
      const spawned = toolResultIn(leaderRequests(), "toolu_01TM");
      expect(spawned.isError).toBe(false);
      expect(spawned.text).toContain(`model: ${SOL.id} · effort: inherited · context: fresh`);
      expect(oa.requests("responses").map((q) => q.body.model)).toEqual([SOL.id]);
      expect(fake.requests("anthropic").filter((q) => !isTitle(q)).every(isParent)).toBe(true); // the leader's model never ran the teammate
      expect(anthropicOffer(leaderRequests()[0])).toEqual(ALL_OFFER); // ruling 88, interactive start
    }, 60000);

    test.skipIf(!BIN)("B3: availableModels without the gpt target refuses a teammate on gpt", async () => {
      userSettings(home, { availableModels: ["sonnet"] });
      customAgent(home, "mate");
      await leader({ subagent_type: "mate", model: "gpt" });
      expect(toolResultIn(leaderRequests(), "toolu_01TM")).toEqual({ text: NOT_ALLOWED(SOL.displayName), isError: true });
      expect(oa.requests("responses")).toEqual([]);
      expect(fake.requests("anthropic").filter((q) => !isTitle(q)).every(isParent)).toBe(true);
      expect(anthropicOffer(leaderRequests()[0])).toEqual(ALL_OFFER); // the allowlist does not change the offer
    }, 60000);

    // Ruling 88 in an interactive start, where the TUI builds tools before the first prompt: the
    // first request agrees with subagentProviders [], and, with no model list on disk yet, its three
    // texts agree with one another whichever way the start-up went.
    async function firstInteractiveRequest() {
      approveKey();
      scriptTitle();
      fake.script("anthropic", claudeReply({ text: "READY" }), { match: PARENT_PROMPT });
      const r = await runTui({ args: ["--model", "claude-sonnet-5-5", "--permission-mode", "default", PARENT_PROMPT], env: { ...ENV, ...TEAM_ENV }, ...home, until: ["READY"] });
      expect(r.shown, `${r.screen}\n${r.stderr}`).toBe(true);
      return leaderRequests()[0];
    }

    test.skipIf(!BIN)("ruling 88: an interactive start with subagentProviders [] offers no gpt in its first request", async () => {
      setGlobalConfig(home, { subagentProviders: [] });
      expect(anthropicOffer(await firstInteractiveRequest())).toEqual(NONE_OFFER);
    }, 60000);

    test.skipIf(!BIN)("ruling 88: an interactive start with no model list yet: the first request's texts agree", async () => {
      fs.rmSync(modelsFile(home));
      const offer = anthropicOffer(await firstInteractiveRequest());
      expect([ALL_OFFER, NONE_OFFER]).toContainEqual(offer);
    }, 60000);

    // Fix round 2: an inherit teammate under the force env is checked and fitted as the env's model.
    // (Under CLAUDE_CODE_SUBAGENT_MODEL_FORCE upstream drops the Agent tool's model parameter, so
    // these two cases have no enum to check for ruling 88.)
    test.skipIf(!BIN)("fix round 2: an inherit teammate under a forced GPT env model is refused when OpenAI is not a subagent provider", async () => {
      setGlobalConfig(home, { subagentProviders: [] });
      customAgent(home, "mate", "inherit");
      await leader({ subagent_type: "mate" }, { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: SOL.id } });
      expect(toolResultIn(leaderRequests(), "toolu_01TM")).toEqual({ text: PROVIDER_OFF, isError: true });
      expect(oa.requests("responses")).toEqual([]);
      expect(fake.requests("anthropic").filter((q) => !isTitle(q)).every(isParent)).toBe(true);
    }, 60000);

    test.skipIf(!BIN)("fix round 2: with OpenAI allowed, that teammate runs on the GPT model with xhigh fitted to high", async () => {
      const capped = { ...SOL, effortLevels: ["low", "medium", "high"], defaultEffort: "medium" };
      seedOpenAI(home.configDir, { rows: [capped] });
      customAgent(home, "mate", "inherit");
      oa.script({ events: oaStream(oaText("TEAM_OK"), oaCompleted()) });
      await leader({ subagent_type: "mate", effort: "xhigh" }, { env: { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: SOL.id }, until: ["SPAWNED", "Teammate @helper finished"] });
      const spawned = toolResultIn(leaderRequests(), "toolu_01TM");
      expect(spawned.isError).toBe(false);
      expect(spawned.text).toContain(`effort xhigh is not one of ${SOL.displayName}'s levels`);
      expect(oa.requests("responses").map((q) => [q.body.model, q.body.reasoning.effort])).toEqual([[SOL.id, "high"]]);
      expect(fake.requests("anthropic").filter((q) => !isTitle(q)).every(isParent)).toBe(true);
    }, 60000);

    // Ruling 105, a teammate: it inherited its leader's model of ours, which upstream records as its
    // sidecar's model, so a leader resumed on GPT alone does not move it. But once that model is no
    // longer allowed (availableModels), upstream's resolution falls back to the leader's model, now
    // GPT: the resume is refused before any request rather than moved to another provider. HOME is
    // the temp root, so nothing reads the owner's home.
    test.skipIf(!BIN)("ruling 105: a teammate whose model of ours would fall back to its resumed GPT leader's is refused", async () => {
      const HOME_ENV = { HOME: home.root };
      customAgent(home, "mate");
      fake.script("anthropic", claudeReply({ text: "TEAM_OK" }), { model: "sonnet", match: "TEAM_OK" });
      await leader({ subagent_type: "mate" }, { env: HOME_ENV, until: ["SPAWNED", "Teammate @helper finished"] });
      expect(toolResultIn(leaderRequests(), "toolu_01TM").text).toContain("model: claude-sonnet-5-5 · effort: inherited · context: fresh");
      expect(fake.requests("anthropic").filter((q) => !isParent(q)).map((q) => q.body.model)).toContain("claude-sonnet-5-5");
      // the teammate's sidecar records the model of ours it ran on
      const projects = path.join(home.configDir, "projects");
      const files = fs.readdirSync(projects, { recursive: true }).map(String);
      const metas = files.filter((f) => /agent-.+\.meta\.json$/.test(path.basename(f))).map((f) => ({ id: path.basename(f).slice(6, -10), ...JSON.parse(fs.readFileSync(path.join(projects, f), "utf8")) })).filter((m) => m.taskKind === "in_process_teammate");
      expect(metas.map((m) => m.meowModel)).toEqual([{ id: "claude-sonnet-5-5", provider: "native" }]);
      expect(metas[0].model).toBe("claude-sonnet-5-5");                              // upstream's record of the model it inherited
      const teammateId = metas[0].id;
      const [session] = files.filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(path.basename(f))).map((f) => path.basename(f, ".jsonl"));
      expect(session).toBeTruthy();
      fake.reset();
      oa.reset();
      userSettings(home, { availableModels: [SOL.id] });
      oa.script({ events: oaStream(oaCall({ callId: "call_tm", name: "SendMessage", args: { to: teammateId, summary: "one more answer", message: "Answer AGAIN_OK now." } }), oaCompleted()) }, { match: "again" });
      oa.script({ events: oaStream(oaText("RESUMED_DONE"), oaCompleted()) });
      const r = await runTui({ args: ["--resume", session, "--model", SOL.id, "--permission-mode", "default", "again"], env: { ...ENV, ...TEAM_ENV, ...HOME_ENV }, ...home, until: ["RESUMED_DONE"] });
      expect(r.shown, `${r.screen}\n${r.stderr}`).toBe(true);
      expect(fake.requests("anthropic")).toEqual([]);                              // the teammate never ran, on either provider
      const requests = oa.requests("responses");
      expect(requests.every(isParent)).toBe(true);
      expect(requests.map((q) => q.body.model)).toEqual(requests.map(() => SOL.id));
      expect(JSON.parse(callOutputIn(requests, "call_tm"))).toEqual({ success: false, message: `Failed to resume teammate "${teammateId}": ${CROSS("claude-sonnet-5-5", SOL.id)}` });
    }, 90000);
  });
});
