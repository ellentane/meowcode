import "./support/openai-env.js";
// A resumed agent stays on the registry model it ran on and never crosses providers (patch 84,
// controller rulings 104 D2 and 105): the runner's sidecar records the model and its provider, the
// worktree cleanup's rewrite keeps the records, and the resume of a subagent (SendMessage and the
// other resume routes, forks included) and of an in-process teammate takes a registry id and checks
// the provider of the model its resolution gives, refusing before any request. The lines are
// checked where they sit in the built tree and run as built, with the tree's own module.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/84-subagent-model-pin.js";
import { runStart } from "../customize/patches/85-subagent-run-check.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
import { cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { seedGoogle } from "./support/gemini-env.js";
import { SRC } from "./support/upstream.js";

const ID = "subagent-model-pin";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
const SEND = "tools/messaging/send-message.js";
const FILES = [TRANSCRIPT, RESUME, SEND];
// what the patch reads besides the files it edits: upstream's resolver and the plan-mode model's modules
const READS = ["meowcode-engine.js", "services/api/cloud/cloud-provider-cache.js", "agent/permissions/permission-mode.js"];
const NOT_LISTED = (id) => `${id} is not on your ChatGPT plan's model list; /openai models shows the models you can use.`;
const CROSS = (ran, now) => `it ran on ${ran} and would now run on ${now}, a model of another provider; a resumed agent never switches provider, so start a new agent instead`;
const PROVIDER_OFF = "OpenAI models are not allowed for subagents; Subagent providers in /config allows them.";
const NO_GOOGLE = "Google models are not allowed for subagents; Subagent providers in /config allows them.";
const NOT_ALLOWED = (name) => `${name} is not allowed by this session's model settings (availableModels or a managed policy); name another model.`;
const NO_SWITCH = (asked, name) => `${asked} is not one of the allowed models, and a subagent does not switch to ${name} in its place; name an allowed model.`;
const HOLD = "heldCalls(meowHeld, ";

const present = fs.existsSync(path.join(SRC, RESUME)) && fs.existsSync(path.join(SRC, "meow-subagent-guide.js"));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
// startAgentRun, found as patch 85 finds it (from 2.1.337 the tree's own name for it is unrelated to it);
// the resume's module imports it under that name
const START = present ? (await runStart(treeFrom(SRC, [TRANSCRIPT]))).name : null;
const startRe = present ? START.replace(/\$/g, "\\$") : "";
// upstream's resolveSubagentModel(frontmatterModel, parentModel, toolModel, report, options), as patch 84 finds it
// (by its shape: the five-parameter function opening with the inherited model's fallback; 2.1.337 names it
// resolveSubagentModelLogged, and the teammate guard imports it as resolveSubagentModel)
const resolverName = () => {
  const hits = [...read("meowcode-engine.js").matchAll(/^function ([\w$]+)\(([\w$]+), ([\w$]+), ([\w$]+), ([\w$]+), ([\w$]+)\) \{\n  let [\w$]+ = \(\) => \6\?\.inheritedModel\?\.\(\) \?\? \3;\n/gm)];
  expect(hits).toHaveLength(1);
  return hits[0][1];
};
const marked = (rel, key) => read(rel).split("\n").filter((l) => l.endsWith(`// meowcode: ${ID} ${key}`));
const lineOf = (rel, key) => {
  const lines = marked(rel, key);
  expect(lines, `${rel}: the ${key} line`).toHaveLength(1);
  return lines[0];
};
const code = (line) => line.slice(0, line.lastIndexOf(" // meowcode: "));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const after = (text, line) => text.slice(text.indexOf(line) + line.length + 1);
// the tree's module, absent from a tree built before this task
const guide = present ? await import(path.join(SRC, "meow-subagent-guide.js")) : {};
const { _resetRegistry } = present ? await import(path.join(SRC, "meow-models.js")) : {};
const { normalizeSubagentSettings } = present ? await import(path.join(SRC, "meow-subagent-settings.js")) : {};
// the owner's subagent settings as the tree's guide reads them
const subagentSettings = (value) => guide.setSubagentSettingsReader(() => normalizeSubagentSettings(value));
const newProcess = (rows) => { seedOpenAI(configDir, { rows }); _resetRegistry(); };

afterAll(() => removeTrees());

suite("a resumed agent stays on its registry model and its provider", () => {
  beforeEach(() => { newProcess(ROWS); subagentSettings({}); });
  afterEach(() => { cleanProviders(); _resetRegistry(); guide.setSubagentSettingsReader(null); });
  // a sidecar as the run at the launch wrote it, read back through JSON
  const sidecar = (id, more = {}) => JSON.parse(JSON.stringify({ agentType: "general-purpose", model: "gpt", ...more, ...guide.modelRecord(id) }));

  test("the runner's sidecar records the model the run runs on, right before its requestShape", () => {
    const text = read(TRANSCRIPT);
    const line = lineOf(TRANSCRIPT, "record");
    const [, facts] = /^ *\.\.\.modelRecord\((\w+)\.model\), /.exec(line);
    // it is the runner's own modelFacts parameter, and the sidecar write's own property
    expect(text).toMatch(new RegExp(`^async function\\* \\w+\\(\\{\\n(?: +[^\\n]*\\n)*? +modelFacts${facts === "modelFacts" ? "" : `: ${esc(facts)}`},\\n`, "m"));
    const call = text.lastIndexOf("persistAgentMetadata(", text.indexOf(line));
    const end = text.indexOf(".storageV5).catch(", call);
    expect(text.slice(call, end)).toContain(`${line}\n`);
    expect(after(text, line).split("\n")[0]).toMatch(/^ *requestShape,$/);
    // nothing spread after it can name the model differently: the launch record and upstream's extra metadata carry no meowModel
    expect(text.slice(text.indexOf(line), end)).toMatch(/^ *\.\.\.extraMetadata,\n *\.\.\.meowSidecar /m);
    expect(text).toMatch(/^import \{ modelRecord \} from "[./]*meow-subagent-guide\.js";$/m);
  });

  // the worktree cleanup's rewrite of the sidecar, run as built: what it writes from the old sidecar
  test("the worktree cleanup keeps the model record, the fork's cache key and the launch record (fix round 1)", () => {
    const text = read(TRANSCRIPT);
    const line = lineOf(TRANSCRIPT, "worktree");
    const [, meta] = /^ *\.\.\.carriedRecords\((\w+)\), /.exec(line);
    const fnAt = text.lastIndexOf("\nasync function clearWorktreeFromAgentMetadata(", text.indexOf(line));
    const fn = text.slice(fnAt, text.indexOf("\n}\n", fnAt));
    expect(fn).toContain(line);
    expect(fn).toMatch(new RegExp(`let ${esc(meta)} = await loadAgentMetadata\\(`));
    // right after its parentAgentId carry, inside the object it writes from spawnMetadata
    expect(text.slice(0, text.indexOf(line)).split("\n").slice(-4, -1).join("\n")).toMatch(new RegExp(`\\.\\.\\.\\(${esc(meta)}\\?\\.parentAgentId && \\{\\n *parentAgentId: ${esc(meta)}\\.parentAgentId\\n *\\}\\),$`));
    expect(fn).toMatch(/await \w+\(agentId, \{\n *\.\.\.spawnMetadata,\n/);
    expect(text).toMatch(/^import \{ carriedRecords \} from "[./]*meow-subagent-guide\.js";$/m);
    // the rewrite as built: the launch's fields (its model is the one asked for), then the carries
    const literal = fn.slice(fn.indexOf("{\n    ...spawnMetadata,"), fn.indexOf("worktreeCleanlyRemoved: true") + "worktreeCleanlyRemoved: true\n  }".length);
    const rewrite = new Function("spawnMetadata", meta, "restoredCwd", "ae2", "carriedRecords", `return ${literal};`);
    const old = { agentType: "general-purpose", model: "gpt", parentAgentId: "p1", meowCacheKey: "sess-1", meowLaunch: { model: "gpt-6.2-sol", effort: "low", toolNames: [], today: "2026-12-08" }, ...guide.modelRecord("gpt-6.2-sol") };
    const written = rewrite({ agentType: "general-purpose", model: "gpt", description: "ask" }, old, undefined, () => false, guide.carriedRecords);
    expect(written).toEqual({ agentType: "general-purpose", model: "gpt", description: "ask", parentAgentId: "p1", meowModel: { id: "gpt-6.2-sol", provider: "openai" }, meowCacheKey: "sess-1", meowLaunch: old.meowLaunch, worktreeCleanlyRemoved: true });
    // and its resume stays on the id, not on the alias's new target
    newProcess([ROWS[1], ROWS[0]]);
    expect(guide.resumedModel(written)).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
  });

  // the resume, hold and guard lines run as built: what the resume hands the runner, or how it refuses
  const resumeRun = () => {
    const text = read(RESUME);
    const line = lineOf(RESUME, "resume");
    const guardLine = lineOf(RESUME, "guard");
    const m = /^ *let meowPin = (\w+)\?\.isObserver \? null : resumedModel\(\1\); if \(meowPin === null && !\1\?\.isObserver && legacyRecord\(\1\)\) \{ logDebug\("[^"]*"\); \} if \(!(\w+) && meowPin\?\.refuse !== undefined\) \{ (\w+)\((\w+)\.logsRefusals, "subagent_launch", "subagent_resume_model_not_listed"\); (\w+)\(\); throw new ResumeAgentStateError\(meowPin\.refuse\); \} if \(!\2 && meowPin\?\.model !== undefined\) \{ (\w+) = meowPin\.model; \} if \(!\2 && meowPin\?\.provider === "native" && typeof \1\?\.model !== "string"\) \{ \6 = meowPin\.id; \} let meowHeld = \[\]; /.exec(line);
    expect(m).not.toBeNull();
    const [, meta, isFork, log, opts, release, model] = m;
    // right after the two lines that take the model from the sidecar, read with the same names
    const before = text.slice(0, text.indexOf(line)).split("\n").slice(-3, -1);
    expect(before[1]).toBe(`${/^ */.exec(line)[0]}let ${model} = ${meta}?.isObserver ? undefined : ${isFork} ? "inherit" : ${/let (\w+) = /.exec(before[0])[1]};`);
    expect(before[0]).toMatch(new RegExp(`^ *let \\w+ = typeof ${esc(meta)}\\?\\.model === "string" && `));
    // the resolution comes next: startAgentRun for that model, its warning held; the guard right after it
    const between = text.slice(text.indexOf(line) + line.length, text.indexOf(guardLine));
    const run = new RegExp(`\\n( *)let (\\w+) = await ${startRe}\\(\\{\\n((?:\\1 +[^\\n]*\\n)*?)\\1\\}\\);\\n$`).exec(between);
    expect(run).not.toBeNull();
    const [, , facts, args] = run;
    expect(args).toMatch(new RegExp(`^ +model: ${esc(model)},$`, "m"));
    expect(args.trimEnd().split("\n").at(-1)).toMatch(new RegExp(`^ +onModelRestricted: ${esc(HOLD)}.*\\)$`));
    expect(between.split(`${START}(`).length).toBe(2);                           // no other resolution in between
    expect(text).toMatch(new RegExp(`^import \\{[^}]*(?<![\\w$])${startRe}(?![\\w$])[^}]*\\} from "\\.\\./remote/turn-stream-transcript\\.js";$`, "m"));
    const g = /^ *let meowCross = resumeChange\((\w+), (\w+)\.model, (\w+), \1\?\.isObserver === true\); if \(meowCross !== null\) \{ (\w+)\((\w+)\.logsRefusals, "subagent_launch", meowCross\.kind === "model" \? "subagent_resume_model_changed" : "subagent_resume_provider_changed"\); (\w+)\(\); throw new ResumeAgentStateError\(meowCross\.message\); \} let meowWhy = runRefusal\(\2\.model, \{ switches: meowHeld\.map\(\(meowCall\) => meowCall\.args\), allowed: isModelAllowed\(\2\.model\), main: (\w+)\.rootToolSurface\?\.mainLoopModel \}\); if \(meowWhy !== null\) \{ \4\(\5\.logsRefusals, "subagent_launch", "subagent_resume_model_refused"\); \6\(\); throw new ResumeAgentStateError\(meowWhy\); \} for \(let meowCall of meowHeld\) meowCall\(\); /.exec(guardLine);
    expect(g && [g[1], g[2], g[3], g[4], g[5], g[6]]).toEqual([meta, facts, isFork, log, opts, release]);
    // ruling 135 (I2): the check is told the session's main loop model, from the context the
    // resolution was handed (`toolUseContext: <ctx>` or `<flag> ? <ctx> : <ctx with layers>`)
    const ctx = g[7];
    expect(args).toMatch(new RegExp(`^ +toolUseContext: (?:[\\w$.]+ \\? )?${esc(ctx)}\\b`, "m"));
    class ResumeAgentStateError extends Error {}
    // `resolve(model)` stands for upstream's resolution: the model it gives, and a restricted-model
    // warning it may give (`switch`, the asked and the given model it reports); `allowed(model)` for
    // upstream's allowlist answer
    return (sidecarMeta, { fork = false, start, resolve = (x) => ({ model: x }), allowed = () => true, main } = {}) => {
      const calls = [];
      const body = `let ${model} = start; ${code(line)}
let ${facts} = (() => { let r = resolve(${model}); let warn = ${HOLD}() => calls.push(["warning", r.warning])); if (r.warning) warn(...(r.switch ?? [])); return { model: r.model }; })();
${code(guardLine)}
return ${model};`;
      const fn = new Function(isFork, meta, log, opts, release, ctx, "resumedModel", "legacyRecord", "resumeChange", "heldCalls", "runRefusal", "isModelAllowed", "logDebug", "ResumeAgentStateError", "start", "resolve", "calls", body);
      try {
        return { model: fn(fork, sidecarMeta, (...a) => calls.push(["log", ...a]), { logsRefusals: true }, () => calls.push(["release"]), { rootToolSurface: { mainLoopModel: main } }, guide.resumedModel, guide.legacyRecord, guide.resumeChange, guide.heldCalls, guide.runRefusal, allowed, (t) => calls.push(["debug", t]), ResumeAgentStateError, start, resolve, calls), calls };
      } catch (e) {
        return { refused: e instanceof ResumeAgentStateError ? e.message : e, calls };
      }
    };
  };

  test("a resume hands the runner the recorded registry id, whatever the alias resolves to now", () => {
    const run = resumeRun();
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1], ROWS[0]]);
    expect(run(saved, { start: "gpt" })).toEqual({ model: "gpt-6.2-sol", calls: [] });
    // an inheriting agent too: its parent's model in this process is not the one it ran on
    expect(run({ ...saved, model: undefined }, { start: undefined })).toEqual({ model: "gpt-6.2-sol", calls: [] });
  });
  test("a recorded id no longer listed refuses the resume, logged and with the lock released, before anything runs", () => {
    const run = resumeRun();
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1]]);
    expect(run(saved, { start: "gpt" })).toEqual({ refused: NOT_LISTED("gpt-6.2-sol"), calls: [["log", true, "subagent_launch", "subagent_resume_model_not_listed"], ["release"]] });
  });
  test("a resolution that lands on another provider refuses the resume, forks included, and holds back its warning (ruling 105)", () => {
    const run = resumeRun();
    const refused = (ran, now) => ({ refused: CROSS(ran, now), calls: [["log", true, "subagent_launch", "subagent_resume_provider_changed"], ["release"]] });
    // a subagent that inherited one of our models, its parent now on GPT
    expect(run(sidecar("claude-sonnet-5-5", { model: undefined }), { start: undefined, resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual(refused("claude-sonnet-5-5", "gpt-6.2-sol"));
    // a fork of a GPT parent, the parent now on one of ours
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "claude-opus-5-5" }) })).toEqual(refused("gpt-6.2-sol", "claude-opus-5-5"));
    // a model of ours not allowed now, which upstream's resolution replaced with the parent's GPT model: no warning shown
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: () => ({ model: "gpt-6.2-sol", warning: "opus -> gpt-6.2-sol" }) })).toEqual(refused("claude-opus-5-5", "gpt-6.2-sol"));
  });
  test("within one provider the resolution stands, and a held warning is given once the provider is checked", () => {
    const run = resumeRun();
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: () => ({ model: "claude-sonnet-5-5", warning: "opus -> sonnet" }) }))
      .toEqual({ model: "opus", calls: [["warning", "opus -> sonnet"]] });
    // a fork of a GPT parent still on its model: it resumes on it
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual({ model: "inherit", calls: [] });
    // a fork of one of our models whose parent moved to another of ours: upstream's resolution stands (ruling 105)
    expect(run(sidecar("claude-opus-5-5", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "claude-sonnet-5-5", warning: "w" }) })).toEqual({ model: "inherit", calls: [["warning", "w"]] });
    // a subagent that is no fork, its pin resolved as pinned
    expect(run(sidecar("gpt-6.2-sol"), { start: "gpt" })).toEqual({ model: "gpt-6.2-sol", calls: [] });
  });
  test("a pinned agent whose resolution gives another id of its provider is refused, as under the forced env (ruling 108)", () => {
    const run = resumeRun();
    // CLAUDE_CODE_SUBAGENT_MODEL_FORCE drops the tool model: the pinned gpt-6.2-sol resolves to the env's gpt-6-luna
    const forced = () => ({ model: "gpt-6-luna", warning: "w" });
    expect(run(sidecar("gpt-6.2-sol"), { start: "gpt", resolve: forced })).toEqual({ refused: "it ran on gpt-6.2-sol and would now run on gpt-6-luna; a resumed agent never switches model, so start a new agent instead", calls: [["log", true, "subagent_launch", "subagent_resume_model_changed"], ["release"]] });
    // the forced model being the pinned one is no change
    expect(run(sidecar("gpt-6.2-sol"), { start: "gpt", resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual({ model: "gpt-6.2-sol", calls: [] });
    // our models keep upstream's resolution within them, the forced env included
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: () => ({ model: "claude-haiku-5-5" }) })).toEqual({ model: "opus", calls: [] });
  });
  test("a fork that ran on a registry id is refused on any other id of that provider (ruling 107)", () => {
    const run = resumeRun();
    const MOVED = (ran, now) => `it ran on ${ran} and would now run on ${now}, its parent's model now; a resumed fork never switches model, so start a new agent instead`;
    const refused = (ran, now) => ({ refused: MOVED(ran, now), calls: [["log", true, "subagent_launch", "subagent_resume_model_changed"], ["release"]] });
    // its GPT parent now on another listed GPT model, with a held warning that is never shown
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6-luna", warning: "w" }) })).toEqual(refused("gpt-6.2-sol", "gpt-6-luna"));
    // the same with its recorded id no longer listed: still the model text, not a resume elsewhere
    newProcess([ROWS[1]]);
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6-luna" }) })).toEqual(refused("gpt-6.2-sol", "gpt-6-luna"));
    // on its own id, no longer listed: refused at the resume with the not-listed text (final review I1), not mid-run by the fetch
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6.2-sol" }) }))
      .toEqual({ refused: NOT_LISTED("gpt-6.2-sol"), calls: [["log", true, "subagent_launch", "subagent_resume_model_refused"], ["release"]] });
    // listed: the id as written differently is the same id
    newProcess(ROWS);
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "GPT-6.2-Sol" }) })).toEqual({ model: "inherit", calls: [] });
  });
  test("an observer whose resume would land on another provider is refused like an observer delivery (ruling 108)", () => {
    const run = resumeRun();
    const refused = (ran, now) => ({ refused: CROSS(ran, now), calls: [["log", true, "subagent_launch", "subagent_resume_provider_changed"], ["release"]] });
    expect(run({ ...sidecar("gpt-6.2-sol"), isObserver: true }, { start: undefined, resolve: () => ({ model: "claude-opus-5-5", warning: "w" }) })).toEqual(refused("gpt-6.2-sol", "claude-opus-5-5"));
    expect(run({ ...sidecar("claude-opus-5-5"), isObserver: true }, { start: undefined, resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual(refused("claude-opus-5-5", "gpt-6.2-sol"));
    // within our models, as upstream has it, its held warning given
    expect(run({ ...sidecar("claude-opus-5-5"), isObserver: true }, { start: undefined, resolve: () => ({ model: "claude-sonnet-5-5", warning: "w" }) })).toEqual({ model: undefined, calls: [["warning", "w"]] });
  });
  test("a model of ours with no model in its sidecar resumes on the recorded id, not on its GPT parent's (ruling 108)", () => {
    const run = resumeRun();
    // the worktree cleanup's rewrite, or upstream's record switched off, leaves no `model`: upstream would inherit the parent's GPT model
    const parentIsGpt = (asked) => ({ model: asked ?? "gpt-6.2-sol" });
    expect(run(sidecar("claude-opus-5-5", { model: undefined }), { start: undefined, resolve: parentIsGpt })).toEqual({ model: "claude-opus-5-5", calls: [] });
    // with a model in the sidecar, upstream's own resolution of it stands
    expect(run(sidecar("claude-opus-5-5", { model: "claude-opus-5-5" }), { start: "claude-opus-5-5", resolve: parentIsGpt })).toEqual({ model: "claude-opus-5-5", calls: [] });
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: () => ({ model: "claude-opus-5-5" }) })).toEqual({ model: "opus", calls: [] });
    // a fork still asks for its parent's model ("inherit"), and is refused when that is GPT
    expect(run(sidecar("claude-opus-5-5", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6.2-sol" }) }).refused).toBe(CROSS("claude-opus-5-5", "gpt-6.2-sol"));
  });
  test("an observer and a sidecar with no record resume as upstream does; a legacy one is logged", () => {
    const run = resumeRun();
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1]]);
    // an observer is never pinned: it resumes on upstream's model within its provider, another GPT id included
    expect(run({ ...saved, isObserver: true }, { start: undefined, resolve: () => ({ model: "gpt-6-luna" }) })).toEqual({ model: undefined, calls: [] });
    // from before the record existed: the alias re-resolves and the provider is not checked, as before
    expect(run({ agentType: "general-purpose", model: "gpt" }, { start: "gpt", resolve: () => ({ model: "claude-opus-5-5" }) })).toEqual({ model: "gpt", calls: [] });
    // one that has the launch record but no model record (the installed build's): resumed as before, and logged
    const legacy = run({ agentType: "general-purpose", model: "gpt", meowLaunch: { model: "gpt-6.2-sol" } }, { start: "gpt", resolve: () => ({ model: "gpt-6-luna" }) });
    expect(legacy.model).toBe("gpt");
    expect(legacy.calls).toHaveLength(1);
    expect(legacy.calls[0][0]).toBe("debug");
    expect(legacy.calls[0][1]).toContain("launch record but no model record");
  });

  // Final review I1 and minor 1: a resume gets the checks every run gets where it starts (runRefusal)
  test("a resume on GPT is refused once Subagent providers is none, the model settings refuse it, or it is signed out (I1)", () => {
    const run = resumeRun();
    const refused = (why) => ({ refused: why, calls: [["log", true, "subagent_launch", "subagent_resume_model_refused"], ["release"]] });
    subagentSettings({ subagentProviders: [] });
    expect(run(sidecar("gpt-6.2-sol"), { start: "gpt" })).toEqual(refused(PROVIDER_OFF));
    // a fork and an observer on GPT too (each passed its own checks first)
    expect(run(sidecar("gpt-6.2-sol", { model: undefined }), { fork: true, start: "inherit", resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual(refused(PROVIDER_OFF));
    expect(run({ ...sidecar("gpt-6.2-sol"), isObserver: true }, { start: undefined, resolve: () => ({ model: "gpt-6.2-sol" }) })).toEqual(refused(PROVIDER_OFF));
    subagentSettings({});
    // minor 1: availableModels without the id refuses at the resume, not mid-run
    expect(run(sidecar("gpt-6.2-sol"), { start: "gpt", allowed: (m) => m !== "gpt-6.2-sol" })).toEqual(refused(NOT_ALLOWED("GPT-6.2-Sol")));
    subagentSettings({ subagentProviders: ["openai"] });
    seedOpenAI(configDir, { signedIn: false }); _resetRegistry();
    const out = run(sidecar("gpt-6.2-sol"), { start: "gpt" });
    expect(out.refused).toContain("GPT models need `/openai login`");
    expect(out.calls).toEqual([["log", true, "subagent_launch", "subagent_resume_model_refused"], ["release"]]);
  });
  // Ruling 135 (I2): under an unset Subagent providers, an agent that ran model-less on a Gemini main
  // resumes only while the session's main model is still Gemini's; after /model to Claude its resume
  // is refused before any request, as an in-process teammate's is.
  test("I2: a resumed Gemini agent is free of the unset list only while the main model is Gemini's", () => {
    seedGoogle(configDir); _resetRegistry(); subagentSettings({});
    const run = resumeRun();
    const agent = sidecar("gemini-4-neon", { model: undefined });
    expect(run(agent, { start: undefined, main: "gemini-4-neon" })).toEqual({ model: "gemini-4-neon", calls: [] });
    for (const main of ["claude-opus-5-5", undefined]) {
      expect(run(agent, { start: undefined, main }), String(main)).toEqual({ refused: NO_GOOGLE, calls: [["log", true, "subagent_launch", "subagent_resume_model_refused"], ["release"]] });
    }
    // a teammate that inherited a Gemini leader
    const team = teammateRun();
    const mate = sidecar("gemini-4-neon", { taskKind: "in_process_teammate", name: "helper", model: undefined });
    expect(team(mate, { leader: "gemini-4-neon" })).toEqual({ meta: { ...mate, model: "gemini-4-neon" }, calls: [] });
    expect(team(mate, { leader: "claude-opus-5-5" })).toEqual({ refused: [NO_GOOGLE, "teammate resume refused: its model can't run"], calls: [["swarm_in_process_resume", "model_refused"]] });
  });
  test("a resume with no record whose resolution switched a model of ours to GPT is refused, its warning never given (C1)", () => {
    const run = resumeRun();
    const switched = () => ({ model: "gpt-6.2-sol", warning: "opus -> gpt-6.2-sol", switch: ["opus", "gpt-6.2-sol"] });
    expect(run({ agentType: "general-purpose", model: "opus" }, { start: "opus", resolve: switched }))
      .toEqual({ refused: NO_SWITCH("opus", "GPT-6.2-Sol"), calls: [["log", true, "subagent_launch", "subagent_resume_model_refused"], ["release"]] });
    // a recorded one is refused by the provider check first, as before
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: switched }).refused).toBe(CROSS("claude-opus-5-5", "gpt-6.2-sol"));
    // a switch within our models goes on, its warning given
    expect(run({ agentType: "general-purpose", model: "opus" }, { start: "opus", resolve: () => ({ model: "claude-sonnet-5-5", warning: "w", switch: ["opus", "claude-sonnet-5-5"] }) }))
      .toEqual({ model: "opus", calls: [["warning", "w"]] });
  });
  test("a resume on a model of ours is never refused by those checks", () => {
    const run = resumeRun();
    subagentSettings({ subagentProviders: [] });
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus", resolve: () => ({ model: "claude-opus-5-5" }), allowed: () => false })).toEqual({ model: "opus", calls: [] });
  });

  // the teammate lines run as built: the sidecar the resume goes on with, or its refusal
  const teammateRun = () => {
    const text = read(SEND);
    const line = lineOf(SEND, "teammate");
    const guardLine = lineOf(SEND, "teammate-guard");
    const [, meta] = /^ {2}let meowPin = resumedModel\((\w+)\); if \(meowPin\?\.refuse !== undefined\) \{ logFeatureFailure\("swarm_in_process_resume", "model_not_listed"\); throw new TelemetrySafeError\(meowPin\.refuse, "teammate resume refused: its model is no longer listed"\); \} if \(meowPin\?\.model !== undefined\) \{ \1 = \{ \.\.\.\1, model: meowPin\.model \}; \} if \(meowPin\?\.provider === "native" && typeof \1\.model !== "string"\) \{ \1 = \{ \.\.\.\1, model: meowPin\.id \}; \} /.exec(line);
    // the first statement of the teammate's resume, which takes `meta` and then reads its model
    const head = text.slice(0, text.indexOf(line));
    expect(head).toMatch(new RegExp(`\\nasync function resumeInProcessTeammate\\(\\{\\n(?: +\\w+,\\n)*? +${esc(meta)},\\n(?: +\\w+,?\\n)*\\}\\) \\{\\n$`));
    // the guard: right before the model the resume hands on, resolved as the teammate's runner will
    expect(after(text, guardLine).split("\n")[0]).toBe(`  let requestedModel = typeof ${meta}.model === "string" ? ${meta}.model : undefined;`);
    const g = /^ *let meowTeamSwitches = \[\]; let meowTeamModel = resolveSubagentModel\((\w+)\?\.model, (\w+)\.rootToolSurface\.mainLoopModel, (\w+)\.model, \(\.\.\.meowArgs\) => \{ meowTeamSwitches\.push\(meowArgs\); \}, \{ inheritedModel: \(\) => getPlanModeModel\(\{ permissionMode: \((.+?)\) \?\? getEffectiveToolPermissionContext\(\2\)\.mode, setting: \2\.rootToolSurface\.getPlanModeSetting\?\.\(\), mainLoopModel: \2\.rootToolSurface\.mainLoopModel \}\) \}\); let meowCross = resumeChange\(\3, meowTeamModel\); if \(meowCross !== null\) \{ logFeatureFailure\("swarm_in_process_resume", meowCross\.kind === "model" \? "model_changed" : "provider_changed"\); throw new TelemetrySafeError\(meowCross\.message, meowCross\.kind === "model" \? "teammate resume refused: its model changed" : "teammate resume refused: its provider changed"\); \} let meowWhy = runRefusal\(meowTeamModel, \{ switches: meowTeamSwitches, allowed: isModelAllowed\(meowTeamModel\), main: \2\.rootToolSurface\.mainLoopModel \}\); if \(meowWhy !== null\) \{ logFeatureFailure\("swarm_in_process_resume", "model_refused"\); throw new TelemetrySafeError\(meowWhy, "teammate resume refused: its model can't run"\); \} /.exec(guardLine);
    expect(g?.[3]).toBe(meta);
    const [, def, tuc, , ownMode] = g;
    // the teammate's own permission mode is upstream's, as it spawns the teammate with it
    expect(text.slice(text.indexOf(guardLine))).toMatch(new RegExp(`spawnInProcessTeammate\\(\\{\\n(?: +[^\\n]*\\n)*? +permissionMode: ${esc(ownMode)},\\n`));
    expect(ownMode).toContain(`${meta}.permissionMode`);
    const start = text.slice(text.indexOf(guardLine), text.indexOf("[resumeInProcessTeammate] spawn failed") + 20000);
    expect(start).toMatch(new RegExp(`startInProcessTeammate\\(\\{\\n(?: +[^\\n]*\\n)*? +${def === "agentDefinition" ? "agentDefinition" : `agentDefinition: ${esc(def)}`},\\n +model: ${esc(meta)}\\.model,\\n`));
    class TelemetrySafeError extends Error { constructor(m, t) { super(m); this.telemetryMessage = t; } }
    // `resolve(frontmatter, parent, tool, cb, options)` stands for upstream's resolveSubagentModel (it
    // reports a switch through `cb`); the plan-mode model stands in as opus in plan mode, else the
    // main loop model; `allowed(model)` for upstream's allowlist answer
    const planMode = ({ permissionMode, mainLoopModel }) => (permissionMode === "plan" ? "claude-opus-5-5" : mainLoopModel);
    return (sidecarMeta, { leader = "claude-opus-5-5", definitionModel, leaderMode = "default", resolve = (f, p, t) => t ?? f ?? p, allowed = () => true } = {}) => {
      const calls = [];
      const ctx = { rootToolSurface: { mainLoopModel: leader, getPlanModeSetting: () => undefined } };
      const fn = new Function(meta, def, tuc, "resumedModel", "resumeChange", "runRefusal", "isModelAllowed", "resolveSubagentModel", "getPlanModeModel", "getEffectiveToolPermissionContext", "logFeatureFailure", "TelemetrySafeError", "VALID_PERMISSION_MODES",
        `${code(line)}\n${code(guardLine)}\nreturn ${meta};`);
      try {
        return { meta: fn(sidecarMeta, { model: definitionModel }, ctx, guide.resumedModel, guide.resumeChange, guide.runRefusal, allowed, resolve, planMode, () => ({ mode: leaderMode }), (...a) => calls.push(a), TelemetrySafeError, ["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"]), calls };
      } catch (e) {
        return { refused: e instanceof TelemetrySafeError ? [e.message, e.telemetryMessage] : e, calls };
      }
    };
  };

  test("a teammate resumes on the recorded id, or is refused when it is no longer listed", () => {
    const run = teammateRun();
    const saved = sidecar("gpt-6.2-sol", { taskKind: "in_process_teammate", name: "helper", model: undefined });
    newProcess([ROWS[1], ROWS[0]]);
    expect(run(saved)).toEqual({ meta: { ...saved, model: "gpt-6.2-sol" }, calls: [] });
    newProcess([ROWS[1]]);
    expect(run(saved)).toEqual({ refused: [NOT_LISTED("gpt-6.2-sol"), "teammate resume refused: its model is no longer listed"], calls: [["swarm_in_process_resume", "model_not_listed"]] });
    // a model of ours with no model in the sidecar: the recorded id, so it does not follow a GPT leader (ruling 108)
    const ours = sidecar("claude-sonnet-5-5", { taskKind: "in_process_teammate", name: "helper", model: undefined });
    expect(run(ours, { leader: "gpt-6.2-sol" })).toEqual({ meta: { ...ours, model: "claude-sonnet-5-5" }, calls: [] });
    // a pinned teammate whose resolution gives another GPT id (a forced env model): refused (ruling 108)
    newProcess(ROWS);
    expect(run(saved, { resolve: () => "gpt-6-luna" })).toEqual({ refused: ["it ran on gpt-6.2-sol and would now run on gpt-6-luna; a resumed agent never switches model, so start a new agent instead", "teammate resume refused: its model changed"], calls: [["swarm_in_process_resume", "model_changed"]] });
    // no record: the sidecar as it was
    const old = { taskKind: "in_process_teammate", name: "helper", model: "gpt-6.2-sol" };
    expect(run(old)).toEqual({ meta: old, calls: [] });
  });
  test("a teammate whose model would land on another provider is refused (ruling 105)", () => {
    const run = teammateRun();
    const refused = (ran, now) => ({ refused: [CROSS(ran, now), "teammate resume refused: its provider changed"], calls: [["swarm_in_process_resume", "provider_changed"]] });
    // it inherited its leader's model of ours, which upstream recorded as its model; the leader is now on GPT
    const ours = sidecar("claude-sonnet-5-5", { taskKind: "in_process_teammate", name: "helper", model: "claude-sonnet-5-5" });
    expect(run(ours, { leader: "gpt-6.2-sol" })).toEqual({ meta: ours, calls: [] });
    // a resolution that inherits anyway (here: the sidecar's model taken as inherit) lands on the GPT leader: refused
    expect(run({ ...ours, model: "inherit" }, { leader: "gpt-6.2-sol", resolve: (f, p, t) => (t === "inherit" ? p : t) })).toEqual(refused("claude-sonnet-5-5", "gpt-6.2-sol"));
    // the same leader still on one of ours: upstream's resolution stands
    expect(run(ours, { leader: "claude-opus-5-5" })).toEqual({ meta: ours, calls: [] });
    // a named model of ours, the definition's or the sidecar's, is resolved as named
    expect(run({ ...ours, model: "sonnet" }, { leader: "gpt-6.2-sol" })).toEqual({ meta: { ...ours, model: "sonnet" }, calls: [] });
    // the resolver's answer is what is checked: a fallback to the GPT leader is refused
    expect(run({ ...ours, model: "opus" }, { leader: "gpt-6.2-sol", resolve: (f, p) => p })).toEqual(refused("claude-sonnet-5-5", "gpt-6.2-sol"));
  });

  test("a teammate's inherited model is resolved in its own permission mode, else its leader's (ruling 108)", () => {
    const run = teammateRun();
    // inheriting (the sidecar says inherit): upstream resolves the plan-mode model of the teammate's mode
    const inherits = (f, p, t, cb, o) => (t === "inherit" ? o.inheritedModel() : t ?? f ?? p);
    const ours = sidecar("claude-opus-5-5", { taskKind: "in_process_teammate", name: "helper", model: "inherit" });
    // its own plan mode gives our plan-mode model, whatever the leader's mode: same provider
    expect(run({ ...ours, permissionMode: "plan" }, { leader: "gpt-6.2-sol", resolve: inherits })).toEqual({ meta: { ...ours, permissionMode: "plan" }, calls: [] });
    // no mode of its own: the leader's (here plan) decides; the leader's default mode gives the GPT leader: refused
    expect(run(ours, { leader: "gpt-6.2-sol", leaderMode: "plan", resolve: inherits })).toEqual({ meta: ours, calls: [] });
    expect(run(ours, { leader: "gpt-6.2-sol", resolve: inherits }).calls).toEqual([["swarm_in_process_resume", "provider_changed"]]);
    // a mode upstream would not spawn it in (bypassPermissions) counts as none, as upstream reads it
    expect(run({ ...ours, permissionMode: "bypassPermissions" }, { leader: "gpt-6.2-sol", resolve: inherits }).calls).toEqual([["swarm_in_process_resume", "provider_changed"]]);
  });

  test("a teammate on GPT is refused at its resume once Subagent providers is none or the model settings refuse it (I1)", () => {
    const run = teammateRun();
    const saved = sidecar("gpt-6.2-sol", { taskKind: "in_process_teammate", name: "helper", model: undefined });
    const refused = (why) => ({ refused: [why, "teammate resume refused: its model can't run"], calls: [["swarm_in_process_resume", "model_refused"]] });
    subagentSettings({ subagentProviders: [] });
    expect(run(saved)).toEqual(refused(PROVIDER_OFF));
    subagentSettings({});
    expect(run(saved, { allowed: (m) => m !== "gpt-6.2-sol" })).toEqual(refused(NOT_ALLOWED("GPT-6.2-Sol")));
    // no record: a model of ours the resolution switched to the GPT leader's is refused (C1)
    const old = { taskKind: "in_process_teammate", name: "helper", model: "opus" };
    const switching = (f, p, t, cb) => { cb?.(t, p); return p; };
    expect(run(old, { leader: "gpt-6.2-sol", resolve: switching })).toEqual(refused(NO_SWITCH("opus", "GPT-6.2-Sol")));
    // a model of ours is never refused by those checks
    subagentSettings({ subagentProviders: [] });
    expect(run(old, { allowed: () => false })).toEqual({ meta: old, calls: [] });
  });

  test("each file has exactly its lines, and the module is imported from the guide", () => {
    for (const [rel, keys] of [[TRANSCRIPT, ["record", "worktree"]], [RESUME, ["resume", "guard"]], [SEND, ["teammate", "teammate-guard"]]]) {
      expect(read(rel).split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)), rel).toHaveLength(keys.length);
      for (const key of keys) expect(marked(rel, key), `${rel} ${key}`).toHaveLength(1);
    }
    expect(read(RESUME).split(HOLD).length).toBe(2);
    for (const [rel, names] of [[RESUME, ["resumedModel", "legacyRecord", "heldCalls", "resumeChange", "runRefusal"]], [SEND, ["resumedModel", "resumeChange", "runRefusal"]], [TRANSCRIPT, ["modelRecord", "carriedRecords"]]]) {
      for (const name of names) expect(read(rel), `${rel} ${name}`).toMatch(new RegExp(`^import \\{ ${name} \\} from "[./]*meow-subagent-guide\\.js";$`, "m"));
    }
    const resolver = resolverName();
    expect(read(SEND)).toMatch(new RegExp(`^import \\{ ${resolver === "resolveSubagentModel" ? resolver : `${resolver.replace(/\$/g, "\\$")} as resolveSubagentModel`} \\} from "[./]*meowcode-engine\\.js";$`, "m"));
    expect(read(SEND)).toMatch(/^import \{ getPlanModeModel \} from "[./]*services\/api\/cloud\/cloud-provider-cache\.js";$/m);
    expect(read(SEND)).toMatch(/^import \{ isModelAllowed \} from "[./]*services\/api\/cloud\/cloud-provider-cache\.js";$/m);
    expect(read(RESUME)).toMatch(/^import \{[^}]*\bisModelAllowed\b[^}]*\} from "[^"]+";$/m);
  });

  // the hold wraps upstream's own line, which removing marked lines can't undo: it is unwrapped,
  // then the marked lines and the imports only they used go
  const OWN_IMPORTS = ["modelRecord", "carriedRecords", "resumedModel", "legacyRecord", "heldCalls", "resumeChange", "runRefusal", "resolveSubagentModel", "getPlanModeModel", "isModelAllowed"];
  const unpatch = (text) => {
    let out = text.split("\n").map((l) => (l.includes(`onModelRestricted: ${HOLD}`) ? l.replace(HOLD, "").replace(/\)$/, "") : l)).filter((l) => !l.includes(`// meowcode: ${ID} `)).join("\n");
    for (const name of OWN_IMPORTS) {
      const imp = new RegExp(`^import \\{ ${name} \\} from "[^"]+";\\n`, "m");
      const uses = (t) => t.match(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, "g"))?.length ?? 0;
      if (imp.test(out) && uses(out) === 1 && uses(text) > 1) out = out.replace(imp, "");
    }
    return out;
  };
  test("patch 84 puts its lines back exactly, and a second apply changes nothing", async () => {
    await roundTrip(patch, { src: SRC, files: [...FILES, ...READS], patchId: ID, unpatch: (text, rel) => (FILES.includes(rel) ? unpatch(text) : text) });
  }, 180000);
});
