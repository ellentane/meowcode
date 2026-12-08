// A resumed agent stays on the registry model it ran on (controller ruling 104, D2; the owner's
// rule: nothing switches the model or provider silently). An agent's sidecar keeps the model as
// its launch asked for it ("model":"gpt", or none for an inheriting one), and a resume in a new
// process resolved that again: the gpt alias went to the new process's target, so a later list
// that dropped or reordered the agent's model moved it to another GPT model, uncached and unsaid.
// Four lines, each ending `// meowcode: subagent-model-pin <key>`:
//   record    the runner's sidecar write (runAgentQuery's persistAgentMetadata, which every run
//             makes: a launch, a resume's continuation, a workflow agent, a teammate) records the
//             registry id the run runs on and its provider (modelRecord, meow-subagent-guide.js:
//             `meowModel: { id, provider }`, nothing for a model of ours), right before its
//             `requestShape`. A continuation writes it again from the model it runs on, so it
//             survives every resume;
//   worktree  the worktree cleanup (clearWorktreeFromAgentMetadata) rebuilds the sidecar from the
//             launch's own fields, where the model is the one asked for: it carries the model
//             record, patch 53's fork cache key and patch 55's launch record over, beside its
//             parentAgentId carry (carriedRecords);
//   resume    the resume's preparation (the function that rebuilds a stopped agent for SendMessage
//             and the other resume routes), right where it has taken the model to hand the runner
//             from the sidecar: a resume that is not a fork's (a fork inherits its parent's loop
//             model, as upstream resumes it) or an observer's takes the recorded id
//             (resumedModel), which wins over the alias, the definition and the parent; an id no
//             longer listed refuses the resume with unlistedRefusal's text, before any request, the
//             way upstream's own resume refusals are made there (the refusal logged, the lock
//             released, ResumeAgentStateError);
//   teammate  an in-process teammate's resume (resumeInProcessTeammate) takes its model from the
//             same sidecar's `model`, which patch 52 already writes as the resolved id for a model
//             the teammate named (ruling 90), but not for one it inherited from its leader: the
//             recorded id wins there too, and an unlisted one refuses the resume.
// A sidecar from before this patch has no record, and its resume resolves the model as it always
// has (resumedModel gives null).
// Every name a line uses is read from the shape around it; module-level names are checked to be
// bound at module level.
import { AnchorMissing, ensureImport, escapeRe, fileWith, functionContaining, specifier } from "../../tools/fork/lib/patch.js";

const ID = "subagent-model-pin";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const MODULE = "meow-subagent-guide.js";

// the runner's sidecar write: `persistAgentMetadata(<id>, <continuation>, {\n  agentType: <def>.agentType,`
const META_NEEDLE = "persistAgentMetadata(";
const META_RE = /^( *)persistAgentMetadata\(\w+, \w+, \{\n( *)agentType: \w+\.agentType,\n/gm;
// the resume's model: `let <stored> = typeof <meta>?.model === "string" && !<deprecated>(<alias>(<meta>.model)) ? <meta>.model : undefined;`
// then `let <model> = <meta>?.isObserver ? undefined : <isFork> ? "inherit" : <stored>;`
// the worktree cleanup's rewrite, and its parentAgentId carry
const WORKTREE_NEEDLE = 'createUnreadableSidecarHandler("clearWorktreeFromAgentMetadata")';
const WORKTREE_META_RE = /^ *let (\w+) = await loadAgentMetadata\(/m;
const CARRY_RE = (meta) => new RegExp(`^( *)\\.\\.\\.\\(${escapeRe(meta)}\\?\\.parentAgentId && \\{\\n *parentAgentId: ${escapeRe(meta)}\\.parentAgentId\\n *\\}\\),\\n`, "m");
const RESUME_NEEDLE = '"observer_resume_sidecar_unconfirmed"';
const RESUME_MODEL_RE = /^( *)let (\w+) = typeof (\w+)\?\.model === "string" && ![\w$]+\([\w$]+\(\3\.model\)\) \? \3\.model : undefined;\n\1let (\w+) = \3\?\.isObserver \? undefined : (\w+) \? "inherit" : \2;\n/gm;
// upstream's refusal there: `<log>(<opts>.logsRefusals, "subagent_launch", "..."); <release>(); throw new ResumeAgentStateError(`
const REFUSAL_RE = /^( *)(\w+)\((\w+)\.logsRefusals, "subagent_launch", "observer_resume_sidecar_unconfirmed"\);\n\1(\w+)\(\);\n\1throw new ResumeAgentStateError\(/m;
const TEAMMATE_NEEDLE = "[resumeInProcessTeammate] spawn failed";

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);
const assigned = (text, name) => new RegExp(`(?<![\\w$.])${escapeRe(name)} =(?!=)`).test(text);

// [start, end) of the top-level function around `at`
function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}
// a top-level function's object-pattern parameter list, `function <name>({\n ...\n}) {`
const paramsOf = (fnText) => /^(?:async )?function\*? [\w$]+\(\{\n((?: +[^\n]*\n)*?)\}\) \{\n/.exec(fnText);
// the local a shorthand-or-renamed parameter `key` binds
const paramLocal = (params, key) => {
  const m = new RegExp(`^ +${escapeRe(key)}(?:: (\\w+))?,?$`, "m").exec(params);
  return m ? (m[1] ?? key) : null;
};

// record: the runner's sidecar keeps the registry id the run runs on
function recordShape(tree) {
  const hits = tree.grepFiles(META_NEEDLE).flatMap((file) => [...tree.read(file).matchAll(META_RE)].map((m) => ({ file, m })));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} calls read \`persistAgentMetadata(<id>, <continuation>, { agentType: <def>.agentType, ...\`, not one`);
  const [{ file, m }] = hits;
  const text = tree.read(file);
  const where = `${file}: the run around persistAgentMetadata`;
  const [a, b] = enclosing(text, m.index, file, "persistAgentMetadata");
  const fnText = text.slice(a, b);
  const params = paramsOf(fnText);
  const facts = params && paramLocal(params[1], "modelFacts");
  if (!facts) throw new AnchorMissing(`${where} no longer takes \`{ ..., modelFacts, ... }\``);
  if (assigned(fnText.slice(params[0].length), facts)) throw new AnchorMissing(`${where} assigns ${facts}: its model may not be the one the run runs on`);
  // the call's own `requestShape,` (its properties are indented like agentType), before the call ends
  const ind = m[2];
  const callAt = m.index;
  const end = text.indexOf(".storageV5).catch(", callAt);
  const prop = new RegExp(`^${escapeRe(ind)}requestShape,\\n`, "m");
  const rel = prop.exec(text.slice(callAt, end));
  if (end < 0 || !rel) throw new AnchorMissing(`${where}: the sidecar's own \`requestShape,\` property`);
  const at = callAt + rel.index;
  const line = `${ind}...modelRecord(${facts}.model), ${mark("record")}`;
  return {
    key: "record", file, at, line, done: text.slice(Math.max(0, at - line.length - 1), at) === `${line}\n`,
    imports: [`import { modelRecord } from "${specifier(file, MODULE)}";`], names: [],
  };
}

// worktree: the cleanup's rewrite of the sidecar keeps the records
async function worktreeShape(tree) {
  const fn = await functionContaining(tree, WORKTREE_NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const fnText = text.slice(fn.start, fn.end);
  const where = `${file}: ${fn.name} (holding ${WORKTREE_NEEDLE})`;
  const meta = WORKTREE_META_RE.exec(fnText)?.[1];
  const carry = meta && CARRY_RE(meta).exec(fnText);
  if (!carry) throw new AnchorMissing(`${where} no longer reads \`let <meta> = await loadAgentMetadata(...)\` and carries \`...(<meta>?.parentAgentId && { parentAgentId: <meta>.parentAgentId }),\``);
  const at = fn.start + carry.index + carry[0].length;
  const line = `${carry[1]}...carriedRecords(${meta}), ${mark("worktree")}`;
  return {
    key: "worktree", file, at, line, done: text.startsWith(`${line}\n`, at),
    imports: [`import { carriedRecords } from "${specifier(file, MODULE)}";`], names: [],
  };
}

// resume: the resume's preparation hands the runner the recorded id, or refuses
function resumeShape(tree) {
  const file = fileWith(tree, RESUME_NEEDLE, "agent/subagents/subagent-resume.js");
  const text = tree.read(file);
  const models = [...text.matchAll(RESUME_MODEL_RE)];
  if (models.length !== 1) throw new AnchorMissing(`${file}: ${models.length} resumes read the sidecar's model (\`let <stored> = typeof <meta>?.model === "string" && ... ; let <model> = <meta>?.isObserver ? undefined : <isFork> ? "inherit" : <stored>;\`), not one`);
  const [mm] = models;
  const [, ind, , meta, model, isFork] = mm;
  const [a, b] = enclosing(text, mm.index, file, "the resume's model");
  const fnText = text.slice(a, b);
  const where = `${file}: the resume's preparation`;
  const refusal = REFUSAL_RE.exec(fnText);
  if (!refusal || a + refusal.index > mm.index) throw new AnchorMissing(`${where}: upstream's refusal before the model (\`<log>(<opts>.logsRefusals, "subagent_launch", "observer_resume_sidecar_unconfirmed"); <release>(); throw new ResumeAgentStateError(\`)`);
  const [, , log, opts, release] = refusal;
  // the names are the preparation's own: the sidecar it hands back as `meta`, the fork flag as `isResumedFork`
  if (!new RegExp(`^ +meta: ${escapeRe(meta)},$`, "m").test(fnText) || !new RegExp(`^ +isResumedFork: ${escapeRe(isFork)},$`, "m").test(fnText)) throw new AnchorMissing(`${where} no longer hands back \`meta: ${meta}\` and \`isResumedFork: ${isFork}\``);
  if (!new RegExp(`^ +requestedModel: ${escapeRe(model)},$`, "m").test(fnText)) throw new AnchorMissing(`${where} no longer hands back \`requestedModel: ${model}\``);
  const at = mm.index + mm[0].length;
  const line = `${ind}let meowPin = ${isFork} || ${meta}?.isObserver ? null : resumedModel(${meta}); if (meowPin?.refuse !== undefined) { ${log}(${opts}.logsRefusals, "subagent_launch", "subagent_resume_model_not_listed"); ${release}(); throw new ResumeAgentStateError(meowPin.refuse); } if (meowPin) { ${model} = meowPin.model; } ${mark("resume")}`;
  return {
    key: "resume", file, at, line, done: text.startsWith(`${line}\n`, at),
    imports: [`import { resumedModel } from "${specifier(file, MODULE)}";`], names: ["ResumeAgentStateError"],
  };
}

// teammate: an in-process teammate's resume takes the recorded id as its sidecar's model, or refuses
async function teammateShape(tree) {
  const fn = await functionContaining(tree, TEAMMATE_NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const fnText = text.slice(fn.start, fn.end);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(TEAMMATE_NEEDLE)})`;
  const params = paramsOf(fnText);
  const meta = params && paramLocal(params[1], "meta");
  if (!meta) throw new AnchorMissing(`${where} no longer takes \`{ ..., meta, ... }\``);
  const body = fnText.slice(params[0].length);
  const line = `  let meowPin = resumedModel(${meta}); if (meowPin?.refuse !== undefined) { logFeatureFailure("swarm_in_process_resume", "model_not_listed"); throw new TelemetrySafeError(meowPin.refuse, "teammate resume refused: its model is no longer listed"); } if (meowPin) { ${meta} = { ...${meta}, model: meowPin.model }; } ${mark("teammate")}`;
  const done = body.startsWith(`${line}\n`);
  // it spawns and starts the teammate on the sidecar's model, and nothing else assigns the sidecar
  const reads = body.match(new RegExp(`(?<![\\w$.])${escapeRe(meta)}\\.model\\b`, "g"))?.length ?? 0;
  if (reads < 3 || assigned(done ? body.slice(line.length + 1) : body, meta)) throw new AnchorMissing(`${where} no longer reads its model from ${meta}.model alone (${reads} reads)`);
  return {
    key: "teammate", file, at: fn.start + params[0].length, line, done,
    imports: [`import { resumedModel } from "${specifier(file, MODULE)}";`], names: ["TelemetrySafeError", "logFeatureFailure"],
  };
}

async function shapes(tree) {
  return [recordShape(tree), await worktreeShape(tree), resumeShape(tree), await teammateShape(tree)];
}

export default {
  id: ID,
  description: "a resumed agent stays on the registry model it ran on; one no longer listed is refused, never switched",
  async apply(tree) {
    const all = await shapes(tree);
    const byFile = new Map();
    for (const s of all) if (!s.done) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
    for (const [file, edits] of byFile) {
      let text = tree.read(file);
      for (const e of edits.sort((x, y) => y.at - x.at)) text = text.slice(0, e.at) + `${e.line}\n` + text.slice(e.at);
      tree.write(file, text);
    }
    for (const s of all) for (const statement of s.imports) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const all = await shapes(tree);
    const perFile = new Map();
    for (const s of all) {
      if (!s.done) throw new AnchorMissing(`${s.file}: ${s.key}: missing \`${s.line.trim()}\` in its place`);
      const text = tree.read(s.file);
      for (const statement of s.imports) if (!text.includes(`\n${statement}\n`) && !text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
      for (const name of s.names) if (!moduleBound(text, name)) throw new AnchorMissing(`${s.file}: ${name} is not bound at module level`);
      perFile.set(s.file, (perFile.get(s.file) ?? 0) + 1);
    }
    for (const [file, n] of perFile) {
      const found = tree.read(file).split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)).length;
      if (found !== n) throw new AnchorMissing(`${file}: ${found} lines carry the ${ID} mark, not ${n}`);
    }
  },
};
