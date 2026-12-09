import "./support/gemini-env.js";
// The Agent tool's `gemini`, end to end through the built binary (Plan 2 Task 12): a Claude parent
// offers gemini in its Agent tool under spec section 12's conditions and runs a Gemini subagent on
// the google face of the fake provider, and a forked skill that names a listed Gemini id with no
// committed docs facts is refused before any Google request. Claude's calls go to the fake's
// anthropic face; nothing reaches a real provider.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped where there is no binary.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { GOOGLE_ROWS, geminiHome, geminiReply, isGenerate, seedGoogle } from "./support/gemini-env.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

const PARENT_PROMPT = "delegate this";
const NO_FACTS = (name) => `${name} has no committed docs facts yet, so subagents can't use it.`;
// A brief the prompt check (meow-subagent-lint.js) lets through: 200 characters or more, with a deliverable.
const brief = (word) => `This checks which model a subagent runs on across providers, for an end-to-end test of the launch. ` +
  `Nothing needs reading or changing here: answer with the word ${word} and nothing else, since the parent only reads that one word of your reply.`;

const agentTool = (q) => q.body.tools.find((t) => t.name === "Agent");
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
const setGlobalConfig = (home, patch) => {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
};

describe.skipIf(!BIN)("gemini subagents through the binary", () => {
  let fake, home, ENV;
  beforeAll(async () => { fake = await startFakeProvider(); });
  beforeEach(async () => {
    fake.reset();
    home = freshHome();
    const { env } = await geminiHome(home, fake);
    ENV = {
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
      ...env,
    };
    setGlobalConfig(home, { subagentProviders: ["google"] });
  });
  afterEach(() => home.cleanup());
  afterAll(async () => { await fake?.close(); });

  const generates = () => fake.requests("google").filter(isGenerate);
  const claudeParent = async (tool, { after = ["parent done"] } = {}) => {
    fake.script("anthropic", claudeReply({ tool }), { model: "opus" });
    for (const text of after) fake.script("anthropic", claudeReply({ text }), { model: "opus" });
    return runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", "claude-opus-5-5"], env: ENV, ...home, timeoutMs: 45000 });
  };

  test("a Claude parent runs a gemini subagent", async () => {
    fake.script("google", geminiReply([{ text: "SUB_OK" }, { text: "", thoughtSignature: "SIG-S" }]));
    const r = await claudeParent({ id: "toolu_01G", name: "Agent", input: { subagent_type: "general-purpose", model: "gemini", description: "ask", prompt: brief("SUB"), run_in_background: false } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    const first = fake.requests("anthropic").find((q) => /opus/.test(q.body.model));
    const schema = agentTool(first).input_schema.properties.model;
    expect(schema.enum).toContain("gemini");
    expect(schema.description).toMatch(/\bgemini: /);
    expect(agentTool(first).description).toContain("**gemini:");
    expect(agentTool(first).description).not.toMatch(/\bGPT\b/);                 // a Gemini-only offering states no GPT rule
    expect(agentTool(first).description).toContain("On Gemini a fork also keeps your effort");
    expect(generates().map((q) => q.body.model)).toEqual([expect.stringMatching(/^gemini-4-neon-(low|medium|high|xhigh)$/)]);   // the gemini target, at whatever effort the launch resolved
    expect(JSON.stringify(fake.requests("anthropic").at(-1).body.messages)).toContain("SUB_OK");
  }, 60000);

  test("gemini is not offered while subagentProviders is left at its default", async () => {
    setGlobalConfig(home, { subagentProviders: undefined });
    const r = await claudeParent({ id: "toolu_01D", name: "Agent", input: { subagent_type: "general-purpose", description: "ask", prompt: brief("SUB"), run_in_background: false } }, { after: ["SUB_OK", "parent done"] });
    expect(r.result?.result, r.stderr).toBeString();
    const first = fake.requests("anthropic").find((q) => /opus/.test(q.body.model));
    expect(agentTool(first).input_schema.properties.model.enum).not.toContain("gemini");
    expect(agentTool(first).description).not.toContain("**gemini:");
    expect(generates()).toEqual([]);
  }, 60000);

  // Re-review m16 (rulings 111 and 112): a skill that names a listed Gemini id with no committed docs
  // facts is an explicit choice, refused as the Agent launch refuses it, before any Google request.
  test("a forked skill naming a fact-less listed Gemini id is refused with the no-facts text", async () => {
    const NEW = { ...GOOGLE_ROWS[0], id: "gemini-9-new", displayName: "Gemini 9 New" };
    seedGoogle(home.configDir, { rows: [...GOOGLE_ROWS, NEW] });
    const dir = path.join(home.cwd, ".claude/skills/probe");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: probe\ndescription: answers one word for a model test\ncontext: fork\nmodel: ${NEW.id}\n---\nAnswer with the word SKILL_OK and nothing else.\n`);
    fake.script("google", geminiReply([{ text: "SKILL_OK" }, { text: "", thoughtSignature: "SIG-K" }]));
    const r = await claudeParent({ id: "toolu_01RF", name: "Skill", input: { skill: "probe" } });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(fake.requests("google")).toEqual([]);                                // 0 Google requests, of any kind
    const result = toolResultIn(fake.requests("anthropic"), "toolu_01RF");
    expect(result.text).toContain(NO_FACTS(NEW.displayName));
    expect(result.isError).toBe(true);
  }, 60000);
});

// Ruling 133 (final review C1): Subagent providers applies to a run that inherits the session's own
// main model only once the owner has saved a list. Left at its default, a Gemini main's own fork and
// a model-less forked skill run on Gemini; a saved list, [] ("none") included, still refuses them
// (ruling 111). The google face is FIFO: the parent's call, the run's reply, the parent's answer.
describe.skipIf(!BIN)("a Gemini main's inheriting runs through the binary (ruling 133)", () => {
  let fake, home, ENV;
  const REFUSED = "Google models are not allowed for subagents; Subagent providers in /config allows them.";
  beforeAll(async () => { fake = await startFakeProvider(); });
  beforeEach(async () => {
    fake.reset();
    home = freshHome();
    const { env } = await geminiHome(home, fake);
    ENV = { MEOWCODE_FAKE_PROVIDER: fake.fakeUrl, ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: "sk-ant-SEAMKEY", MEOWCODE_PROVIDER_TIME_SCALE: "0.01", ...env };
  });
  afterEach(() => home.cleanup());
  afterAll(async () => { await fake?.close(); });

  const generates = () => fake.requests("google").filter(isGenerate);
  // The functionResponse the parent's last request carries for `id`, as JSON text.
  const responseFor = (id) => {
    const parts = (generates().at(-1)?.body.request.contents ?? []).flatMap((c) => c.parts);
    const part = parts.find((p) => p.functionResponse?.id === id);
    return part ? JSON.stringify(part.functionResponse.response) : null;
  };
  const geminiParent = (call, runReply) => {
    fake.script("google", geminiReply([{ functionCall: call, thoughtSignature: "SIG-P" }, { text: "" }]));
    if (runReply) fake.script("google", geminiReply([{ text: runReply }, { text: "", thoughtSignature: "SIG-R" }]));
    fake.script("google", geminiReply([{ text: "parent done" }, { text: "", thoughtSignature: "SIG-D" }]));
    return runMeowcode({ args: ["-p", PARENT_PROMPT, "--model", "gemini-4-neon"], env: ENV, ...home, timeoutMs: 45000 });
  };
  const forkCall = { id: "call_fork", name: "Agent", args: { subagent_type: "fork", description: "fork", prompt: brief("FORK"), run_in_background: false } };
  const skillCall = { id: "call_skill", name: "Skill", args: { skill: "probe" } };
  const writeSkill = () => {
    const dir = path.join(home.cwd, ".claude/skills/probe");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: probe\ndescription: answers one word for a model test\ncontext: fork\n---\nAnswer with the word SKILL_OK and nothing else.\n");
  };

  test("its Agent fork runs on Gemini with Subagent providers at its default", async () => {
    const r = await geminiParent(forkCall, "FORK_OK");
    expect(responseFor("call_fork"), r.stderr).not.toContain(REFUSED);
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(generates().length).toBe(3);
    expect(generates()[1].body.model).toBe(generates()[0].body.model);           // the fork inherits the parent's wire id
    expect(responseFor("call_fork")).toContain("FORK_OK");
  }, 60000);

  test("its model-less forked skill runs on Gemini with Subagent providers at its default", async () => {
    writeSkill();
    const r = await geminiParent(skillCall, "SKILL_OK");
    expect(responseFor("call_skill"), r.stderr).not.toContain(REFUSED);
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(generates().length).toBe(3);
    expect(responseFor("call_skill")).toContain("SKILL_OK");
  }, 60000);

  // Ruling 135 (I2): the unset list frees only runs on the session's own main model's provider. An
  // agent that ran model-less on a Gemini main is refused when it is resumed in a session whose main
  // model is now Claude's, before any Google request.
  test("a model-less agent of a Gemini main is refused on resume once the main model is Claude", async () => {
    const agentCall = { id: "call_agent", name: "Agent", args: { subagent_type: "general-purpose", description: "ask", prompt: brief("FIRST"), run_in_background: false } };
    const r1 = await geminiParent(agentCall, "FIRST_OK");
    expect(r1.result?.result, r1.stderr).toBe("parent done");
    expect(generates().length).toBe(3);
    const agentId = /agentId: (\w+)/.exec(responseFor("call_agent") ?? "")?.[1];
    expect(agentId, responseFor("call_agent")).toBeTruthy();
    fake.reset();
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01R", name: "SendMessage", input: { to: agentId, summary: "one more answer", message: "Answer AGAIN_OK now." } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "waiting" }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "parent done" }), { model: "opus" });
    const r2 = await runMeowcode({ args: ["-p", "again", "--resume", r1.result.session_id, "--model", "claude-opus-5-5"], env: ENV, ...home, timeoutMs: 45000 });
    expect(r2.result?.is_error, r2.stderr).toBe(false);
    expect(generates()).toEqual([]);                                          // 0 Google requests
    const sent = toolResultIn(fake.requests("anthropic"), "toolu_01R");
    expect(JSON.parse(sent.text)).toEqual({ success: false, message: `Agent "${agentId}" could not be resumed: ${REFUSED}` });
  }, 90000);

  test("a saved empty list still refuses both, before any Google request of theirs", async () => {
    setGlobalConfig(home, { subagentProviders: [] });
    writeSkill();
    const fork = await geminiParent(forkCall);
    expect(fork.result?.result, fork.stderr).toBe("parent done");
    expect(generates().length).toBe(2);
    expect(responseFor("call_fork")).toContain(REFUSED);
    fake.reset();
    const skill = await geminiParent(skillCall);
    expect(skill.result?.result, skill.stderr).toBe("parent done");
    expect(generates().length).toBe(2);
    expect(responseFor("call_skill")).toContain(REFUSED);
  }, 90000);
});
