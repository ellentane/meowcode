import "./support/openai-env.js";
// Every agent run is checked where it starts (patch 85, final review C1 and I1): startAgentRun, the
// one function a launch, a forked skill or command, an observer, a fork of /fork, /subtask or /btw,
// a teammate's turn and a rebuilt agent all start in, refuses a run whose model upstream's
// resolution switched to another provider, and a registry model subagents may not use, before the
// run's model facts are fetched, and a run that names a registry model with no committed docs facts
// (re-review risk 2). The lines are checked where they sit in the built tree, and startAgentRun
// runs as built, with the tree's own module and stand-ins for what it calls.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/85-subagent-run-check.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { SRC } from "./support/upstream.js";

const ID = "subagent-run-check";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
const NO_FACTS = (name) => `${name} has no committed docs facts yet, so subagents can't use it.`;
const NEW_ROW = { ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" };
const PROVIDER_OFF = "OpenAI models are not allowed for subagents; Subagent providers in /config allows them.";
const NO_SWITCH = (asked, name) => `${asked} is not one of the allowed models, and a subagent does not switch to ${name} in its place; name an allowed model.`;
const NOT_ALLOWED = (name) => `${name} is not allowed by this session's model settings (availableModels or a managed policy); name another model.`;

const present = fs.existsSync(path.join(SRC, TRANSCRIPT)) && fs.existsSync(path.join(SRC, "meow-subagent-guide.js"));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const lineOf = (key) => {
  const lines = read(TRANSCRIPT).split("\n").filter((l) => l.endsWith(`// meowcode: ${ID} ${key}`));
  expect(lines, `the ${key} line`).toHaveLength(1);
  return lines[0];
};
const guide = present ? await import(path.join(SRC, "meow-subagent-guide.js")) : {};
const { _resetRegistry } = present ? await import(path.join(SRC, "meow-models.js")) : {};
const { normalizeSubagentSettings } = present ? await import(path.join(SRC, "meow-subagent-settings.js")) : {};

afterAll(() => removeTrees());

// startAgentRun as built: its own text, made into a function over stand-ins for the names it reads
// at module level, the tree's runRefusal and SubagentRefusal among them.
function startAgentRunAsBuilt() {
  const text = read(TRANSCRIPT);
  const at = text.indexOf("\nasync function startAgentRun({");
  expect(at).toBeGreaterThan(0);
  const fnText = text.slice(at + 1, text.indexOf("\n}\n", at) + 2);
  expect(fnText).toContain(lineOf("hold"));
  expect(fnText).toContain(lineOf("check"));
  // `resolve(args)` stands for upstream's resolution: the model it gives, and the switches it reports
  return ({ resolve, allowed = () => true }) => {
    let calls = [];
    const stands = {
      waitForManagedPolicy: () => undefined,
      AbortError: class extends Error {},
      resolveRunModelContext: (ctx, teammate) => ({ model: ctx.loopModel, teammate }),
      getExploreAgentModel: (def) => def.model,
      getPlanModeModel: () => "plan-model",
      getEffectiveToolPermissionContext: () => ({ mode: "default" }),
      rw: (x) => x,
      resolveSubagentModelLogged: (frontmatter, parent, tool, warn, source, options) => {
        const r = resolve({ frontmatter, parent, tool, source, options });
        for (const pair of r.switches ?? []) warn?.(...pair);
        return r.model;
      },
      isSameModelIdentity2: (model) => {
        calls.push(["facts", model]);
        return { model };
      },
      isModelAllowed: (model) => allowed(model),
      runRefusal: guide.runRefusal,
      SubagentRefusal: guide.SubagentRefusal,
    };
    const fn = new Function(...Object.keys(stands), `return (${fnText});`)(...Object.values(stands));
    return async ({ run = "spawn", model, onModelRestricted = (...a) => calls.push(["warning", ...a]), definitionModel } = {}) => {
      calls = [];
      try {
        const facts = await fn({ agentDefinition: { agentType: "probe", model: definitionModel }, model, toolUseContext: { loopModel: "parent-model", abortController: new AbortController() }, run, detached: true, onModelRestricted });
        return { facts, calls };
      } catch (e) {
        return { refused: e instanceof guide.SubagentRefusal ? e.message : e, calls };
      }
    };
  };
}

suite("every agent run is checked where it starts", () => {
  beforeEach(() => { seedOpenAI(configDir); _resetRegistry(); guide.setSubagentSettingsReader(() => normalizeSubagentSettings({})); });
  afterEach(() => { cleanProviders(); _resetRegistry(); guide.setSubagentSettingsReader(null); });
  const providersNone = () => guide.setSubagentSettingsReader(() => normalizeSubagentSettings({ subagentProviders: [] }));

  test("the hold sits right before the resolution and the check right after it, with startAgentRun's own names", () => {
    const text = read(TRANSCRIPT);
    const hold = lineOf("hold"), check = lineOf("check");
    const [, warn] = /^ {2}let meowSwitches = \[\]; let meowWarn = (\w+); \1 = \(\.\.\.meowArgs\) => \{ meowSwitches\.push\(meowArgs\); \}; /.exec(hold) ?? [];
    expect(warn).toBe("onModelRestricted");
    const m = /^ {2}let meowWhy = (\w+) === "resume" \? null : runRefusal\((\w+), \{ switches: meowSwitches, allowed: isModelAllowed\(\2\), asked: \[(\w+), (\w+\(\w+, [\w.]+\))\] \}\); if \(meowWhy !== null\) \{ throw new SubagentRefusal\(meowWhy\); \} for \(let meowArgs of meowSwitches\) meowWarn\?\.\(\.\.\.meowArgs\); /.exec(check);
    expect(m).not.toBeNull();
    const [, run, gen, requested, definition] = m;
    expect([requested, definition]).toEqual(["requestedModel", "getExploreAgentModel(agentDefinition, modelContext.model)"]);
    const between = text.slice(text.indexOf(hold) + hold.length + 1, text.indexOf(check));
    // `asked` is the resolution's own third and first arguments, in upstream's order of precedence
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(between).toMatch(new RegExp(`^ {2}let ${gen} = resolveSubagentModelLogged\\(${esc(definition)}, \\w+\\.model, ${requested}, ${warn}, ${run} === "spawn" \\|\\| ${run} === "resume" \\? ${run} : undefined, \\{\\n(?: {4}[^\\n]*\\n)+ {2}\\}\\);\\n$`));
    expect(text.slice(text.indexOf(check) + check.length + 1).split("\n")[0]).toBe(`  return isSameModelIdentity2(${gen}, {`);
    for (const name of ["runRefusal", "SubagentRefusal"]) expect(text).toMatch(new RegExp(`^import \\{ ${name} \\} from "[./]*meow-subagent-guide\\.js";$`, "m"));
    expect(text).toMatch(/^import \{[^}]*\bisModelAllowed\b[^}]*\} from "[./]*services\/api\/cloud\/cloud-provider-cache\.js";$/m);
    // the resume's preparation, which the check leaves to patch 84, passes "resume"
    expect(read(RESUME)).toMatch(/^ +run: \w+\.isResume \? "resume" : "rebuild",$/m);
  });

  // Every caller of startAgentRun is this function: the Agent tool, the resume, forked skills (both
  // ways) and commands, observers, /fork's forks, a teammate's turns and Workflow agents.
  test("every run in the tree starts through the patched startAgentRun", () => {
    const callers = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(SRC, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "vendor") walk(r); continue; }
        if (!e.name.endsWith(".js")) continue;
        const text = fs.readFileSync(path.join(SRC, r), "utf8");
        if (!/\bstartAgentRun\(/.test(text) || r === TRANSCRIPT) continue;
        callers.push(r);
        // the one startAgentRun, imported from the transcript module
        const from = new RegExp(`^import \\{[^}]*\\bstartAgentRun\\b[^}]*\\} from "([^"]+)";$`, "m").exec(text)?.[1];
        expect(from && path.posix.join(path.posix.dirname(r), from), r).toBe(TRANSCRIPT);
        expect(text, r).not.toMatch(/function startAgentRun\(/);
      }
    };
    walk("");
    expect(callers.sort()).toEqual([
      "agent/subagents/forked-skill-agent.js", "agent/subagents/observer-spawner.js", "agent/subagents/subagent-fork.js", RESUME,
      "agent/teams/in-process-agent-mailbox-poller.js", "agent/tools/agent-tool.js", "agent/workflows/workflow-execution-engine.js",
      "commands/dispatch/slash-command-dispatch.js", "skills/invocation/skill-plan-mode-tools.js",
    ]);
  });

  test("C1: a model of ours switched to the GPT parent's is refused before the facts are fetched, its warning never given", async () => {
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol", switches: [["opus", "gpt-6.2-sol"]] }) });
    expect(await start({ model: "opus" })).toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [] });
  });
  test("a switch within one provider goes on, its warning given before the facts", async () => {
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "claude-sonnet-5-5", switches: [["opus", "claude-sonnet-5-5"]] }) });
    expect(await start({ model: "opus" })).toEqual({ facts: { model: "claude-sonnet-5-5" }, calls: [["warning", "opus", "claude-sonnet-5-5"], ["facts", "claude-sonnet-5-5"]] });
  });
  test("I1: an observer, a forked skill or a fork on GPT with Subagent providers none is refused, whatever chose the model", async () => {
    providersNone();
    // the alias, the parent's model inherited (a fork, an observer with no model of its own): all GPT here
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol" }) });
    for (const model of [undefined, "inherit", "gpt"]) expect(await start({ model }), String(model)).toEqual({ refused: PROVIDER_OFF, calls: [] });
    // a teammate's turn too, which is handed no warning
    expect(await start({ run: "teammate_turn", model: "gpt", onModelRestricted: undefined })).toEqual({ refused: PROVIDER_OFF, calls: [] });
  });
  test("a registry model the model settings don't allow is refused; one of ours is upstream's", async () => {
    const make = startAgentRunAsBuilt();
    expect(await make({ resolve: () => ({ model: "gpt-6.2-sol" }), allowed: () => false })({ model: "gpt" })).toEqual({ refused: NOT_ALLOWED("GPT-6.2-Sol"), calls: [] });
    providersNone();
    expect(await make({ resolve: () => ({ model: "claude-opus-5-5" }), allowed: () => false })({ model: "opus" })).toEqual({ facts: { model: "claude-opus-5-5" }, calls: [["facts", "claude-opus-5-5"]] });
  });
  test("a resume is left to its preparation (patch 84's guard): nothing refused here, its warnings handed on at once", async () => {
    providersNone();
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol", switches: [["opus", "gpt-6.2-sol"]] }) });
    expect(await start({ run: "resume", model: "opus" })).toEqual({ facts: { model: "gpt-6.2-sol" }, calls: [["warning", "opus", "gpt-6.2-sol"], ["facts", "gpt-6.2-sol"]] });
    // a rebuilt agent is not a resume: its callers turn a refusal into their own
    expect(await start({ run: "rebuild", model: "opus" })).toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [] });
  });
  test("a listed GPT model that may run, runs", async () => {
    seedOpenAI(configDir, { rows: ROWS }); _resetRegistry();
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol" }) });
    expect(await start({ model: "gpt" })).toEqual({ facts: { model: "gpt-6.2-sol" }, calls: [["facts", "gpt-6.2-sol"]] });
  });

  // Re-review risk 2: the facts check for a model the run names, as on the Agent launch (ruling 12
  // keeps an inherited run on it)
  test("risk 2: a run that names a listed GPT id with no committed facts is refused; one that inherits it runs", async () => {
    seedOpenAI(configDir, { rows: [...ROWS, NEW_ROW] }); _resetRegistry();
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-7-new" }) });
    // named by the run (a skill's or command's model, the Agent tool's), or by its definition
    expect(await start({ model: "gpt-7-new" })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    expect(await start({ definitionModel: "gpt-7-new" })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    expect(await start({ model: "", definitionModel: "gpt-7-new" })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    // inherited: nothing named, or `inherit`, which wins over the definition's model as upstream has it
    for (const [model, definitionModel] of [[undefined, undefined], ["inherit", undefined], [undefined, "inherit"], ["inherit", "gpt-7-new"]]) {
      expect(await start({ model, definitionModel }), `${model} / ${definitionModel}`).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
    }
    // a model with its facts runs when named
    const named = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol" }) });
    expect(await named({ model: "gpt-6.2-sol" })).toEqual({ facts: { model: "gpt-6.2-sol" }, calls: [["facts", "gpt-6.2-sol"]] });
    // a resume is not checked here (patch 84's guard keeps it inherited: the agent already ran on it)
    expect(await start({ run: "resume", model: "gpt-7-new" })).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
  });

  test("patch 85 puts its lines back exactly, and a second apply changes nothing", async () => {
    await roundTrip(patch, { src: SRC, files: [TRANSCRIPT, RESUME], patchId: ID });
  }, 180000);
});
