import "./support/openai-env.js";
// Every agent run is checked where it starts (patch 85, final review C1 and I1): startAgentRun, the
// one function a launch, a forked skill or command, an observer, a fork of /fork, /subtask or /btw,
// a teammate's turn and a rebuilt agent all start in, refuses a run whose model upstream's
// resolution switched to another provider, and a registry model subagents may not use, before the
// run's model facts are fetched, and a run that names a registry model with no committed docs facts
// (re-review risk 2). An observer it refuses says so once and is paired as denied, and its sidecar
// is marked only once its run may start (re-review n1). The lines are checked where they sit in the
// built tree, and startAgentRun runs as built, with the tree's own module and stand-ins for what it
// calls.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch, { runStart } from "../customize/patches/85-subagent-run-check.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { seedGoogle } from "./support/gemini-env.js";
import { SRC } from "./support/upstream.js";

const ID = "subagent-run-check";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
const OBSERVERS = "agent/subagents/observer-agents.js";
const SPAWNER = "agent/subagents/observer-spawner.js";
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

// startAgentRun, found as the patch finds it (by the option only its resolution is handed: from
// 2.1.337 the tree carries no reliable name for it), with its text and the locals its parameter
// object binds.
const found = present ? await runStart(treeFrom(SRC, [TRANSCRIPT])) : null;
const START = found?.name;
function startText() {
  const text = read(TRANSCRIPT);
  expect(found.file).toBe(TRANSCRIPT);
  const at = text.indexOf(`\nasync function ${START}({\n`);
  expect(at).toBeGreaterThan(0);
  const fnText = text.slice(at + 1, text.indexOf("\n}\n", at) + 2);
  const header = /^async function [\w$]+\(\{\n((?: {2}[^\n]*\n)*?)\}\) \{\n/.exec(fnText);
  expect(header).not.toBeNull();
  // `key: local`, or the shorthand `key` once upstream's naming gives the local the key's name
  const local = (key) => { const m = new RegExp(`^ {2}${key}(?:: ([\\w$]+))?,?$`, "m").exec(header[1]); return m ? (m[1] ?? key) : undefined; };
  const locals = Object.fromEntries(["agentDefinition", "model", "toolUseContext", "run", "onModelRestricted"].map((k) => [k, local(k)]));
  for (const [k, v] of Object.entries(locals)) expect(v, `the local ${k} binds`).toBeString();
  return { text, fnText, locals };
}

// startAgentRun as built: its own text, made into a function over stand-ins for the names it reads
// at module level, the tree's runRefusal and SubagentRefusal among them. The names the carry left
// minified are read from the function's own shape: the resolution (the call that gives the run's
// model), the facts call after the check, the display mapping `<map> = <isRaw>(<definition>) ? x => x : <display>`
// and the helpers its resolution options call.
function startAgentRunAsBuilt() {
  const { fnText } = startText();
  expect(fnText).toContain(lineOf("hold"));
  expect(fnText).toContain(lineOf("check"));
  const named = (re, what) => {
    const m = re.exec(fnText);
    expect(m, what).not.toBeNull();
    return m.slice(1);
  };
  const [gen] = named(/runRefusal\(([\w$]+),/, "the check's resolved model");
  const [resolver] = named(new RegExp(`^ {2}let ${gen} = ([\\w$]+)\\(`, "m"), "the resolution");
  const [facts] = named(new RegExp(`^ {2}return ([\\w$]+)\\((?:[\\w$]+\\(${gen}\\)|${gen}), \\{$`, "m"), "the facts call after the check");
  const [mapName, isRaw, , display] = named(/^ {2}let ([\w$]+) = ([\w$]+)\([\w$]+\) \? ([\w$]+) => \3 : ([\w$]+);$/m, "the display mapping");
  expect(fnText).toContain(`${mapName}(${gen})`);
  const [permissionWrap] = named(/getEffectiveToolPermissionContext\(([\w$]+)\(/, "the permission context's wrapper");
  const [inherited] = named(/inheritedModel: \(\) => ([\w$]+)\(/, "the inherited model");
  const [mayRunSmall] = named(/mayRunSmall: ([\w$]+)\(/, "the small-model flag");
  // `resolve(args)` stands for upstream's resolution: the model it gives, and the switches it reports,
  // each (asked, given, reason) as upstream's resolution calls its warning
  return ({ resolve, allowed = () => true, shown = (m) => m }) => {
    let calls = [];
    const stands = {
      waitForManagedPolicy: () => undefined,
      AbortError: class extends Error {},
      resolveRunModelContext: (ctx, teammate) => ({ model: ctx.loopModel, teammate }),
      getExploreAgentModel: (def) => def.model,
      getDefaultModel: () => "session-model",
      isBuiltinAgent: (def) => def.builtin === true,
      getEffectiveToolPermissionContext: () => ({ mode: "default" }),
      [permissionWrap]: (x) => x,
      [inherited]: () => "inherited-model",
      [mayRunSmall]: () => false,
      [isRaw]: (def) => def.fork === true,
      [display]: shown,
      [resolver]: (frontmatter, parent, tool, warn, source, options) => {
        const r = resolve({ frontmatter, parent, tool, source, options });
        for (const [from, given, reason] of r.switches ?? []) warn?.(from, given, reason);
        return r.model;
      },
      [facts]: (model) => {
        calls.push(["facts", model]);
        return { model };
      },
      isModelAllowed: (model) => allowed(model),
      runRefusal: guide.runRefusal,
      SubagentRefusal: guide.SubagentRefusal,
    };
    const fn = new Function(...Object.keys(stands), `return (${fnText});`)(...Object.values(stands));
    return async ({ run = "spawn", model, onModelRestricted = (...a) => calls.push(["warning", ...a]), definitionModel, main, definition = {} } = {}) => {
      calls = [];
      try {
        const facts = await fn({ agentDefinition: { agentType: "probe", model: definitionModel, ...definition }, model, toolUseContext: { loopModel: "parent-model", abortController: new AbortController(), rootToolSurface: { mainLoopModel: main } }, run, detached: true, onModelRestricted });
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
    const { text, locals } = startText();
    const hold = lineOf("hold"), check = lineOf("check");
    const [, warn] = /^ {2}let meowSwitches = \[\]; let meowWarn = ([\w$]+); \1 = \(\.\.\.meowArgs\) => \{ meowSwitches\.push\(meowArgs\); \}; /.exec(hold) ?? [];
    expect(warn).toBe(locals.onModelRestricted);
    const m = /^ {2}let meowWhy = ([\w$]+) === "resume" \? null : runRefusal\(([\w$]+), \{ switches: meowSwitches, allowed: isModelAllowed\(\2\), asked: \1 === "teammate_turn" \? undefined : \[(\([^\n]+?\)|[\w$]+), ([\w$]+\([\w$]+, [\w$.]+\))\], inWorkflowRun: \(([^\n]+?)\), main: ([\w$]+)\?\.rootToolSurface\?\.mainLoopModel \}\); if \(meowWhy !== null\) \{ throw new SubagentRefusal\(meowWhy\); \} for \(let meowArgs of meowSwitches\) meowWarn\?\.\(\.\.\.meowArgs\); /.exec(check);
    expect(m).not.toBeNull();
    const [, run, gen, askedModel, definition, inWorkflowRun, context] = m;
    expect(run).toBe(locals.run);
    expect(context).toBe(locals.toolUseContext);                          // ruling 135 (I2): the session's main loop model, from the run's own context
    // the run's own requested model, or (2.1.337) none for a built-in agent with a pinned effort, as the resolution is handed it
    const requested = askedModel.replace(/^\((.*)\)$/, "$1");
    expect(requested === locals.model || new RegExp(`^[^\\n]+ \\? undefined : ${locals.model.replace(/\$/g, "\\$")}$`).test(requested)).toBe(true);
    const modelContext = /^ {2}let ([\w$]+) = resolveRunModelContext\(/m.exec(text.slice(text.indexOf(`async function ${START}(`)))?.[1];
    expect(modelContext).toBeString();
    expect(definition).toBe(`getExploreAgentModel(${locals.agentDefinition}, ${modelContext}.model)`);
    const between = text.slice(text.indexOf(hold) + hold.length + 1, text.indexOf(check));
    // ruling 135 (I1): the check is told whether the run is a workflow run as the resolution was,
    // with the resolution's own expression (it calls nothing), so the workflow variable counts there only
    expect(between).toContain(`\n    inWorkflowRun: ${inWorkflowRun}`);
    expect(inWorkflowRun).not.toMatch(/[\w$]\s*\(/);                       // no call: repeating it is safe
    // `asked` is the resolution's own third and first arguments, in upstream's order of precedence; the
    // warning it is handed reaches the original handler (2.1.337: mapped for display, <warn> && ((a, b, c) => <warn>(a, <map>(b), c)))
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const resolution = new RegExp(`^ {2}let ${esc(gen)} = ([\\w$]+)\\(${esc(definition)}, [\\w$]+\\.model, ${esc(requested)}, (${esc(warn)}|${esc(warn)} && \\(\\(([\\w$]+), ([\\w$]+), ([\\w$]+)\\) => ${esc(warn)}\\(\\3, [\\w$]+\\(\\4\\), \\5\\)\\)), ${esc(run)} === "spawn" \\|\\| ${esc(run)} === "resume" \\? ${esc(run)} : undefined, \\{\\n(?: {4}[^\\n]*\\n)+ {2}\\}\\);\\n$`).exec(between);
    expect(resolution).not.toBeNull();
    // the call is upstream's resolution of the run's model (the logged one, over resolveSubagentModelLogged),
    // under its own name or the alias the transcript imports it as
    const resolver = new RegExp(`^import \\{[^\\n]*?\\b([\\w$]+) as ${esc(resolution[1])}\\b`, "m").exec(text)?.[1] ?? resolution[1];
    expect(read("meowcode-engine.js")).toMatch(new RegExp(`^function ${esc(resolver)}\\(([\\w$]+), ([\\w$]+), ([\\w$]+), ([\\w$]+), ([\\w$]+), ([\\w$]+)\\) \\{\\n  if \\(\\5 === undefined\\) \\{\\n    return resolveSubagentModelLogged\\(\\1, \\2, \\3, \\4, \\6\\);`, "m"));
    // right after the check, the run's facts are fetched for the model as displayed
    expect(text.slice(text.indexOf(check) + check.length + 1).split("\n")[0]).toMatch(new RegExp(`^ {2}return [\\w$]+\\((?:[\\w$]+\\(${esc(gen)}\\)|${esc(gen)}), \\{$`));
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
        if (!new RegExp(`(?<![\\w$.])${START.replace(/\$/g, "\\$")}\\(`).test(text) || r === TRANSCRIPT) continue;
        callers.push(r);
        // the one startAgentRun, imported from the transcript module
        const from = new RegExp(`^import \\{[^}]*(?<![\\w$])${START.replace(/\$/g, "\\$")}(?![\\w$])[^}]*\\} from "([^"]+)";$`, "m").exec(text)?.[1];
        expect(from && path.posix.join(path.posix.dirname(r), from), r).toBe(TRANSCRIPT);
        expect(text, r).not.toMatch(new RegExp(`function ${START.replace(/\$/g, "\\$")}\\(`));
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
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol", switches: [["opus", "gpt-6.2-sol", "parent_inherit"]] }) });
    expect(await start({ model: "opus" })).toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [] });
  });
  test("a switch within one provider goes on, its warning given before the facts", async () => {
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "claude-sonnet-5-5", switches: [["opus", "claude-sonnet-5-5", "family_step_down"]] }) });
    expect(await start({ model: "opus" })).toEqual({ facts: { model: "claude-sonnet-5-5" }, calls: [["warning", "opus", "claude-sonnet-5-5", "family_step_down"], ["facts", "claude-sonnet-5-5"]] });
  });
  // 2.1.337 maps the resolved model for display (upstream's: an alias to its concrete model, a registry id
  // as it is; a fork's own run is unmapped): the check judges the model the resolution gave, and the
  // warning and the facts see it mapped, as upstream's own did
  test("the check judges the resolved model, while the warning and the facts see it as mapped (a fork's own run unmapped)", async () => {
    const shown = (m) => (m === "sonnet" ? "claude-sonnet-5-5" : m);
    const mapped = startAgentRunAsBuilt()({ resolve: () => ({ model: "sonnet", switches: [["opus", "sonnet", "family_step_down"]] }), shown });
    expect(await mapped({ model: "opus" })).toEqual({ facts: { model: "claude-sonnet-5-5" }, calls: [["warning", "opus", "claude-sonnet-5-5", "family_step_down"], ["facts", "claude-sonnet-5-5"]] });
    expect(await mapped({ model: "opus", definition: { fork: true } })).toEqual({ facts: { model: "sonnet" }, calls: [["warning", "opus", "sonnet", "family_step_down"], ["facts", "sonnet"]] });
    // a refusal is made on the resolution's own model and pairs, mapped or not, and shows no warning
    const crossing = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol", switches: [["opus", "gpt-6.2-sol", "parent_inherit"]] }), shown });
    expect(await crossing({ model: "opus" })).toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [] });
    expect(await crossing({ model: "opus", definition: { fork: true } })).toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [] });
  });
  // the resolution is not handed the run's model for a built-in agent with a pinned effort, and the check asks as it does
  test("a built-in agent with a pinned effort asks for no model: the run's own is not a choice, one of its definition's is", async () => {
    seedOpenAI(configDir, { rows: [...ROWS, NEW_ROW] }); _resetRegistry();
    const seen = [];
    const start = startAgentRunAsBuilt()({ resolve: (args) => { seen.push(args.tool); return { model: "gpt-7-new" }; } });
    const pinned = { builtin: true, pinnedEffort: "high" };
    expect(await start({ model: "gpt-7-new", definition: pinned })).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
    expect(seen).toEqual([undefined]);
    expect(await start({ model: "gpt-7-new", definition: { builtin: true } })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    expect(await start({ model: "gpt-7-new", definition: { pinnedEffort: "high" } })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    expect(await start({ definitionModel: "gpt-7-new", definition: pinned })).toEqual({ refused: NO_FACTS("GPT-7-New"), calls: [] });
    // (the resolution was handed the run's model but for the pinned built-in agent)
    expect(seen).toEqual([undefined, "gpt-7-new", "gpt-7-new", undefined]);
  });
  test("I1: an observer, a forked skill or a fork on GPT with Subagent providers none is refused, whatever chose the model", async () => {
    providersNone();
    // the alias, the parent's model inherited (a fork, an observer with no model of its own): all GPT here
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol" }) });
    for (const model of [undefined, "inherit", "gpt"]) expect(await start({ model }), String(model)).toEqual({ refused: PROVIDER_OFF, calls: [] });
    // a teammate's turn too, which is handed no warning
    expect(await start({ run: "teammate_turn", model: "gpt", onModelRestricted: undefined })).toEqual({ refused: PROVIDER_OFF, calls: [] });
  });
  // Ruling 135 (I2): with Subagent providers unset, an inheriting run on Google goes on only while the
  // session's main loop model (its root tool surface's) is Google's too
  test("I2: an inheriting Gemini run is free of the unset list only on a Gemini main", async () => {
    seedGoogle(configDir); _resetRegistry();
    const NO_GOOGLE = "Google models are not allowed for subagents; Subagent providers in /config allows them.";
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gemini-4-neon" }) });
    for (const run of ["spawn", "teammate_turn"]) {
      expect(await start({ run, definitionModel: "inherit", main: "gemini-4-neon" }), run).toEqual({ facts: { model: "gemini-4-neon" }, calls: [["facts", "gemini-4-neon"]] });
      expect(await start({ run, definitionModel: "inherit", main: "claude-opus-5-5" }), run).toEqual({ refused: NO_GOOGLE, calls: [] });
    }
    // a run that names gemini is a choice, refused on any main
    expect(await start({ model: "gemini", main: "gemini-4-neon" })).toEqual({ refused: NO_GOOGLE, calls: [] });
  });
  test("a registry model the model settings don't allow is refused; one of ours is upstream's", async () => {
    const make = startAgentRunAsBuilt();
    expect(await make({ resolve: () => ({ model: "gpt-6.2-sol" }), allowed: () => false })({ model: "gpt" })).toEqual({ refused: NOT_ALLOWED("GPT-6.2-Sol"), calls: [] });
    providersNone();
    expect(await make({ resolve: () => ({ model: "claude-opus-5-5" }), allowed: () => false })({ model: "opus" })).toEqual({ facts: { model: "claude-opus-5-5" }, calls: [["facts", "claude-opus-5-5"]] });
  });
  test("a resume is left to its preparation (patch 84's guard): nothing refused here, its warnings handed on at once", async () => {
    providersNone();
    const start = startAgentRunAsBuilt()({ resolve: () => ({ model: "gpt-6.2-sol", switches: [["opus", "gpt-6.2-sol", "parent_inherit"]] }) });
    expect(await start({ run: "resume", model: "opus" })).toEqual({ facts: { model: "gpt-6.2-sol" }, calls: [["warning", "opus", "gpt-6.2-sol", "parent_inherit"], ["facts", "gpt-6.2-sol"]] });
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
    // a teammate's turn runs on the model its spawn resolved and clamped (the leader's when it
    // inherits): an inherited run, never refused for its facts (fix round 1)
    expect(await start({ run: "teammate_turn", model: "gpt-7-new", onModelRestricted: undefined })).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
    expect(await start({ run: "teammate_turn", model: "gpt-7-new", definitionModel: "gpt-7-new", onModelRestricted: undefined })).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
    // a resume is not checked here (patch 84's guard keeps it inherited: the agent already ran on it)
    expect(await start({ run: "resume", model: "gpt-7-new" })).toEqual({ facts: { model: "gpt-7-new" }, calls: [["facts", "gpt-7-new"]] });
  });

  // Re-review n1: a refused observer
  const observerLine = () => {
    const lines = read(OBSERVERS).split("\n").filter((l) => l.endsWith(`// meowcode: ${ID} observer`));
    expect(lines).toHaveLength(1);
    return lines[0];
  };
  test("n1: the observer line is first in the catch that drops a failed digest, with the delivery's own names", () => {
    const text = read(OBSERVERS);
    const line = observerLine();
    const m = /^( +)if \((\w+) instanceof SubagentRefusal\) \{ noticeObserverRefusal\((\w+), \2\.message\); \3\.state = "denied"; \3\.buffer\.length = 0; return; \} /.exec(line);
    expect(m).not.toBeNull();
    const [, ind, err, pairing] = m;
    const at = text.indexOf(`${line}\n`);
    expect(text.slice(0, at).split("\n").at(-2)).toBe(`${ind.slice(2)}} catch (${err}) {`);
    expect(text.slice(at + line.length + 1).split("\n").slice(0, 3)).toEqual([
      `${ind}logFeatureFailure("agent_observer_delivery", "delivery_failed");`,
      `${ind}logDebug(\`[agentObserver] delivery to \${${pairing}.observerTaskId} failed (batch dropped): \${getErrorMessage(${err})}\`);`,
      `${ind}return;`,
    ]);
    // upstream's own refusal there pairs the observer as denied the same way
    expect(text).toContain(`        ${pairing}.state = "denied";\n        ${pairing}.buffer.length = 0;\n        logFeatureCancelled("agent_observer_delivery", "gate_denied");\n`);
    for (const name of ["SubagentRefusal", "noticeObserverRefusal"]) expect(text).toMatch(new RegExp(`^import \\{ ${name} \\} from "\\.\\./\\.\\./meow-subagent-guide\\.js";$`, "m"));
  });
  test("n1: run as built, a refusal is shown once and pairs the observer as denied; any other failure falls through to upstream's", () => {
    const line = observerLine().trim();
    const [, err, pairing] = /^if \((\w+) instanceof SubagentRefusal\) \{ noticeObserverRefusal\((\w+),/.exec(line);
    guide._resetObserverNotices();
    const shown = [];
    const make = () => ({ observerAgentType: "watcher", state: "armed", buffer: [1, 2], armingToolUseContext: { appendSystemMessage: (m) => shown.push(m) } });
    const run = new Function(err, pairing, "SubagentRefusal", "noticeObserverRefusal", `${line}\nreturn "upstream";`);
    const p1 = make();
    expect(run(new guide.SubagentRefusal(PROVIDER_OFF), p1, guide.SubagentRefusal, guide.noticeObserverRefusal)).toBeUndefined();
    expect([p1.state, p1.buffer]).toEqual(["denied", []]);
    expect(shown.map((m) => [m.type, m.subtype, m.level, m.content])).toEqual([["system", "informational", "warning", `The watcher observer did not start: ${PROVIDER_OFF}`]]);
    // the same observer refused again for the same reason (a new pairing) is not shown again
    const p2 = make();
    run(new guide.SubagentRefusal(PROVIDER_OFF), p2, guide.SubagentRefusal, guide.noticeObserverRefusal);
    expect([p2.state, shown.length]).toEqual(["denied", 1]);
    // anything else is upstream's: the batch dropped, the pairing still armed
    const p3 = make();
    expect(run(new Error("network"), p3, guide.SubagentRefusal, guide.noticeObserverRefusal)).toBe("upstream");
    expect([p3.state, p3.buffer, shown.length]).toEqual(["armed", [1, 2], 1]);
    guide._resetObserverNotices();
  });
  test("n1: the observer's sidecar is marked right after startAgentRun, so a refused start leaves none", () => {
    const text = read(SPAWNER);
    const lines = text.split("\n").filter((l) => l.endsWith(`// meowcode: ${ID} marker`));
    expect(lines).toEqual(["    await markAgentAsObserver(observerTaskId, observerDefinition, toolUseContext.storageV5); // meowcode: subagent-run-check marker"]);
    // the one call, after the run's start and before its task is made
    expect(text.split("markAgentAsObserver(").length - 1).toBe(2); // the definition and the call
    const at = text.indexOf(lines[0]);
    const before = text.slice(0, at);
    const start = before.lastIndexOf(`    let u = await ${START}({\n`);
    expect(start).toBeGreaterThan(before.lastIndexOf("  async spawnFirstRun({"));
    expect(before.slice(start)).toMatch(new RegExp(`^ {4}let u = await ${START.replace(/\$/g, "\\$")}\\(\\{\\n(?: {6}[^\\n]*\\n)+ {4}\\}\\);\\n$`));
    expect(before.slice(start)).not.toContain("observerTaskId");
    expect(text.slice(at + lines[0].length + 1).split("\n")[0]).toBe("    let f = u.model;");
  });

  // the observer's marker line moved: taking the patch out puts it back where upstream had it,
  // before the run's task registry is read; every other line is dropped, with the imports only it used
  const unpatchText = (text, rel) => {
    const marked = new RegExp(`// meowcode: ${ID}(?: |$)`);
    let lines = text.split("\n");
    if (rel === SPAWNER) {
      const i = lines.findIndex((l) => marked.test(l));
      const original = lines[i].replace(` // meowcode: ${ID} marker`, "");
      lines.splice(i, 1);
      const j = lines.findIndex((l, k) => l === "    let {" && lines[k + 1] === "      taskRegistry");
      lines.splice(j, 0, original);
      return lines.join("\n");
    }
    const kept = lines.filter((l) => !marked.test(l));
    const keptText = kept.join("\n");
    const uses = (name, t) => t.match(new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`, "g"))?.length ?? 0;
    return kept.filter((l) => {
      const m = /^import \{ ([\w$]+) \} from "[^"]+";$/.exec(l);
      return !(m && uses(m[1], text) > 1 && uses(m[1], keptText) === 1);
    }).join("\n");
  };
  test("patch 85 puts its lines back exactly, and a second apply changes nothing", async () => {
    // the unpatched spawner is upstream's: the marker before the task registry is read
    const back = unpatchText(read(SPAWNER), SPAWNER).split("\n");
    const i = back.indexOf("    await markAgentAsObserver(observerTaskId, observerDefinition, toolUseContext.storageV5);");
    expect(back.slice(i - 3, i + 2)).toEqual(["    let session = toolUseContext.session.withProject({", "      cwd: getSafeCwd()", "    });", back[i], "    let {"]);
    await roundTrip(patch, { src: SRC, files: [TRANSCRIPT, RESUME, OBSERVERS, SPAWNER], patchId: ID, unpatch: unpatchText });
  }, 180000);
});
