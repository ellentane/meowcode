import "./support/openai-env.js";
// A resumed agent stays on the registry model it ran on (patch 84, controller ruling 104 D2): the
// runner's sidecar records the id, the worktree cleanup's rewrite of the sidecar keeps it, and the resume of a subagent (SendMessage and the other resume
// routes) and of an in-process teammate takes it, or refuses with the not-listed text, before any
// request. The lines are checked where they sit in the built tree and run as built, with the
// tree's own resumedModel.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/84-subagent-model-pin.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { SRC } from "./support/upstream.js";

const ID = "subagent-model-pin";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
const SEND = "tools/messaging/send-message.js";
const FILES = [TRANSCRIPT, RESUME, SEND];
const NOT_LISTED = (id) => `${id} is not on your ChatGPT plan's model list; /openai models shows the models you can use.`;

const present = fs.existsSync(path.join(SRC, RESUME)) && fs.existsSync(path.join(SRC, "meow-subagent-guide.js"));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const marked = (rel, key) => read(rel).split("\n").filter((l) => l.endsWith(`// meowcode: ${ID} ${key}`));
const lineOf = (rel, key) => {
  const lines = marked(rel, key);
  expect(lines, `${rel}: the ${key} line`).toHaveLength(1);
  return lines[0];
};
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// the tree's module, absent from a tree built before this task
const guide = present ? await import(path.join(SRC, "meow-subagent-guide.js")) : {};
const { _resetRegistry } = present ? await import(path.join(SRC, "meow-models.js")) : {};
const newProcess = (rows) => { seedOpenAI(configDir, { rows }); _resetRegistry(); };

afterAll(() => removeTrees());

suite("a resumed agent stays on its registry model", () => {
  beforeEach(() => newProcess(ROWS));
  afterEach(() => { cleanProviders(); _resetRegistry(); });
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
    expect(text.slice(text.indexOf(line) + line.length + 1).split("\n")[0]).toMatch(/^ *requestShape,$/);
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
    expect(guide.resumedModel(written)).toEqual({ model: "gpt-6.2-sol" });
  });

  // the resume line run as built: the sidecar's model the resume would hand the runner, given the recorded one
  const resumeRun = () => {
    const text = read(RESUME);
    const line = lineOf(RESUME, "resume");
    const [, isFork, meta, log, opts, release, model] = /^ *let meowPin = (\w+) \|\| (\w+)\?\.isObserver \? null : resumedModel\(\2\); if \(meowPin\?\.refuse !== undefined\) \{ (\w+)\((\w+)\.logsRefusals, "subagent_launch", "subagent_resume_model_not_listed"\); (\w+)\(\); throw new ResumeAgentStateError\(meowPin\.refuse\); \} if \(meowPin\) \{ (\w+) = meowPin\.model; \} /.exec(line);
    // right after the two lines that take the model from the sidecar, read with the same names
    const before = text.slice(0, text.indexOf(line)).split("\n").slice(-3, -1);
    expect(before[1]).toBe(`${/^ */.exec(line)[0]}let ${model} = ${meta}?.isObserver ? undefined : ${isFork} ? "inherit" : ${/let (\w+) = /.exec(before[0])[1]};`);
    expect(before[0]).toMatch(new RegExp(`^ *let \\w+ = typeof ${esc(meta)}\\?\\.model === "string" && `));
    class ResumeAgentStateError extends Error {}
    return (sidecarMeta, { fork = false, start } = {}) => {
      const calls = [];
      const fn = new Function(isFork, meta, log, opts, release, "resumedModel", "ResumeAgentStateError", "start", `let ${model} = start; ${line}\nreturn ${model};`);
      try {
        return { model: fn(fork, sidecarMeta, (...a) => calls.push(["log", ...a]), { logsRefusals: true }, () => calls.push(["release"]), guide.resumedModel, ResumeAgentStateError, start), calls };
      } catch (e) {
        return { refused: e instanceof ResumeAgentStateError ? e.message : e, calls };
      }
    };
  };

  test("a resume hands the runner the recorded id, whatever the alias resolves to now", () => {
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
  test("a fork, an observer and a sidecar with no record resume as upstream does", () => {
    const run = resumeRun();
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1]]);
    expect(run(saved, { fork: true, start: "inherit" })).toEqual({ model: "inherit", calls: [] });
    expect(run({ ...saved, isObserver: true }, { start: undefined })).toEqual({ model: undefined, calls: [] });
    // from before the record existed: the alias re-resolves, as it did
    expect(run({ agentType: "general-purpose", model: "gpt" }, { start: "gpt" })).toEqual({ model: "gpt", calls: [] });
    // an agent that ran on a model of ours
    expect(run(sidecar("claude-opus-5-5", { model: "opus" }), { start: "opus" })).toEqual({ model: "opus", calls: [] });
  });

  // the teammate line run as built: the sidecar the resume goes on with
  const teammateRun = () => {
    const text = read(SEND);
    const line = lineOf(SEND, "teammate");
    const [, meta] = /^ {2}let meowPin = resumedModel\((\w+)\); if \(meowPin\?\.refuse !== undefined\) \{ logFeatureFailure\("swarm_in_process_resume", "model_not_listed"\); throw new TelemetrySafeError\(meowPin\.refuse, "teammate resume refused: its model is no longer listed"\); \} if \(meowPin\) \{ \1 = \{ \.\.\.\1, model: meowPin\.model \}; \} /.exec(line);
    // the first statement of the teammate's resume, which takes `meta` and then reads its model
    const head = text.slice(0, text.indexOf(line));
    expect(head).toMatch(new RegExp(`\\nasync function resumeInProcessTeammate\\(\\{\\n(?: +\\w+,\\n)*? +${esc(meta)},\\n(?: +\\w+,?\\n)*\\}\\) \\{\\n$`));
    const after = text.slice(text.indexOf(line), text.indexOf("[resumeInProcessTeammate] spawn failed"));
    expect(after).toContain(`let requestedModel = typeof ${meta}.model === "string" ? ${meta}.model : undefined;`);
    class TelemetrySafeError extends Error { constructor(m, t) { super(m); this.telemetryMessage = t; } }
    return (sidecarMeta) => {
      const calls = [];
      const fn = new Function(meta, "resumedModel", "logFeatureFailure", "TelemetrySafeError", `${line}\nreturn ${meta};`);
      try {
        return { meta: fn(sidecarMeta, guide.resumedModel, (...a) => calls.push(a), TelemetrySafeError), calls };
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
    // no record: the sidecar as it was
    const old = { taskKind: "in_process_teammate", name: "helper", model: "gpt-6.2-sol" };
    expect(run(old)).toEqual({ meta: old, calls: [] });
  });

  test("each file has exactly its line, and the module is imported from the guide", () => {
    for (const [rel, keys] of [[TRANSCRIPT, ["record", "worktree"]], [RESUME, ["resume"]], [SEND, ["teammate"]]]) {
      expect(read(rel).split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)), rel).toHaveLength(keys.length);
      for (const key of keys) expect(marked(rel, key), `${rel} ${key}`).toHaveLength(1);
    }
    for (const rel of [RESUME, SEND]) expect(read(rel), rel).toMatch(/^import \{ resumedModel \} from "[./]*meow-subagent-guide\.js";$/m);
    expect(read(TRANSCRIPT)).toMatch(/^import \{ carriedRecords \} from "[./]*meow-subagent-guide\.js";$/m);
  });

  test("patch 84 puts its lines back exactly, and a second apply changes nothing", async () => {
    await roundTrip(patch, { src: SRC, files: FILES, patchId: ID });
  }, 120000);
});
