// A resumed agent stays on the registry model it ran on (controller ruling 104, D2), and no resume
// crosses providers (ruling 105); the owner's rule: nothing switches the model or provider
// silently. An agent's sidecar keeps the model as its launch asked for it ("model":"gpt", or none
// for an inheriting one), and a resume in a new process resolved that again: the gpt alias went to
// the new process's target, and an inheriting agent to its parent's model, whatever provider that
// now is.
// Each inserted line ends `// meowcode: subagent-model-pin <key>`; one upstream line is wrapped
// (hold). Every name a line uses is read from the shape around it; module-level names are checked
// to be bound at module level.
//   record    the runner's sidecar write (runAgentQuery's persistAgentMetadata, which every run
//             makes: a launch, a resume's continuation, a workflow agent, a teammate) records the
//             model the run runs on and its provider (modelRecord, meow-subagent-guide.js:
//             `meowModel: { id, provider }`, the provider "native" for a model of ours), right
//             before its `requestShape`. A continuation writes it again from the model it runs
//             on, so it survives every resume;
//   worktree  the worktree cleanup (clearWorktreeFromAgentMetadata) rebuilds the sidecar from the
//             launch's own fields, where the model is the one asked for: it carries the model
//             record, patch 53's fork cache key and patch 55's launch record over, beside its
//             parentAgentId carry (carriedRecords);
//   resume    the resume's preparation (the function that rebuilds a stopped agent for SendMessage
//             and the other resume routes), right where it has taken the model to hand the runner
//             from the sidecar: a resume that is not a fork's (a fork inherits its parent's loop
//             model, as upstream resumes it) or an observer's takes a recorded registry id
//             (resumedModel), which wins over the alias, the definition and the parent; one no
//             longer listed refuses the resume with unlistedRefusal's text, before any request, the
//             way upstream's own resume refusals are made there (the refusal logged, the lock
//             released, ResumeAgentStateError). A model of ours keeps upstream's resolution,
//             except that a sidecar with no `model` to resolve (the worktree cleanup's rewrite, or
//             upstream's record of a resolved model switched off) resumes on the recorded id
//             rather than on the parent's model (ruling 108). A
//             sidecar with the launch record but no model record (an earlier build wrote it) is
//             logged and resumes as before;
//   hold      the resume's model resolution (startAgentRun) gets its restricted-model warning
//             through heldCalls: a warning it gives is held until the provider is checked, so a
//             refused resume never shows one;
//   guard     right after that resolution: a model of another provider than the recorded one
//             (resumeChange) refuses the resume the same way, logged as subagent_resume_provider_changed, forks included (a fork whose
//             parent moved provider would send its whole history uncached to another vendor);
//             an agent that ran on a registry id is also refused on any other id (ruling 107: a
//             fork's parent on a newer GPT model; ruling 108: any agent, as under
//             CLAUDE_CODE_SUBAGENT_MODEL_FORCE, which drops the pinned model; a silent switch, and
//             uncached), logged as subagent_resume_model_changed. Then the checks every run gets
//             where it starts (runRefusal, which patch 85 leaves to this line for a resume, final
//             review I1): a held warning whose switch crosses providers, and a registry model that
//             subagents may not use, that the model settings don't allow (isModelAllowed) or that is
//             not signed in now, refuse it the same way, logged as subagent_resume_model_refused.
//             The check is told the session's main loop model (the resolution's context's
//             rootToolSurface.mainLoopModel, ruling 135): an unset Subagent providers frees the
//             resume only on that model's provider, so a Gemini agent resumed after /model to
//             a model of ours is refused. The teammate-guard tells it the leader's main loop
//             model alike.
//             Otherwise the held warnings are given. An observer is checked too, for the provider
//             only (never pinned, and within one provider it resumes as upstream has it), and
//             refused the way upstream refuses an observer delivery there (ResumeAgentStateError);
//   teammate  an in-process teammate's resume (resumeInProcessTeammate) takes its model from the
//             same sidecar's `model`, which patch 52 already writes as the resolved id for a model
//             the teammate named (ruling 90), but not for one it inherited from its leader: a
//             recorded registry id wins there too, and an unlisted one refuses the resume; a model of
//             ours with no `model` in the sidecar resumes on the recorded id, as above. This
//             line runs before upstream's own diskless check, so in a diskless session an unlisted
//             model is what the refusal names;
//   teammate-guard  the teammate resolves its model on each turn of its runner (startAgentRun with
//             run "teammate_turn": the leader's main loop model as its parent, the definition's
//             model as its frontmatter, the sidecar's model as its tool model); the resume never
//             reaches the guard above (spawnResumedAgent runs only the spawn hooks), so before it
//             goes on the teammate's model is resolved that way with upstream's resolveSubagentModel
//             (an inherited model in the teammate's own permission mode, as upstream spawns it, else
//             the leader's)
//             and checked with resumeChange (a registry id against its recorded id too), then with
//             runRefusal (the switches that resolution reports, the provider, the allowlist, the
//             sign-in), each refused like the teammate line.
//             Upstream's resolveSubagentModel writes a debug warning for a model of ours the
//             settings don't allow as it resolves it (logDisallowedSubagentModel), so a teammate
//             resume that goes on writes it twice: here and again on the runner's first turn.
//             Left as it is (m4): a second identical debug line, no change in behaviour.
// A sidecar from before this patch has no record: its resume resolves the model as it always has.
import { AnchorMissing, ensureImport, escapeRe, fileWith, functionContaining, specifier } from "../../tools/fork/lib/patch.js";
import { runStart } from "./85-subagent-run-check.js";

const ID = "subagent-model-pin";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const MODULE = "meow-subagent-guide.js";
const HOLD = "heldCalls(meowHeld, ";

// the runner's sidecar write: `persistAgentMetadata(<id>, <continuation>, {\n  agentType: <def>.agentType,`
const META_NEEDLE = "persistAgentMetadata(";
const META_RE = /^( *)persistAgentMetadata\(\w+, \w+, \{\n( *)agentType: \w+\.agentType,\n/gm;
// the worktree cleanup's rewrite, and its parentAgentId carry
const WORKTREE_NEEDLE = 'createUnreadableSidecarHandler("clearWorktreeFromAgentMetadata")';
const WORKTREE_META_RE = /^ *let (\w+) = await loadAgentMetadata\(/m;
const CARRY_RE = (meta) => new RegExp(`^( *)\\.\\.\\.\\(${escapeRe(meta)}\\?\\.parentAgentId && \\{\\n *parentAgentId: ${escapeRe(meta)}\\.parentAgentId\\n *\\}\\),\\n`, "m");
// the resume's model: `let <stored> = typeof <meta>?.model === "string" && !<deprecated>(<alias>(<meta>.model)) ? <meta>.model : undefined;`
// then `let <model> = <meta>?.isObserver ? undefined : <isFork> ? "inherit" : <stored>;`
const RESUME_NEEDLE = '"observer_resume_sidecar_unconfirmed"';
const RESUME_MODEL_RE = /^( *)let (\w+) = typeof (\w+)\?\.model === "string" && ![\w$]+\([\w$]+\(\3\.model\)\) \? \3\.model : undefined;\n\1let (\w+) = \3\?\.isObserver \? undefined : (\w+) \? "inherit" : \2;\n/gm;
// upstream's refusal there: `<log>(<opts>.logsRefusals, "subagent_launch", "..."); <release>(); throw new ResumeAgentStateError(`
const REFUSAL_RE = /^( *)(\w+)\((\w+)\.logsRefusals, "subagent_launch", "observer_resume_sidecar_unconfirmed"\);\n\1(\w+)\(\);\n\1throw new ResumeAgentStateError\(/m;
// the resolution of the model: `let <facts> = await startAgentRun({\n ... model: <model>, ... onModelRestricted: <expr>\n});`,
// startAgentRun as the resume's module imports it (patch 85 finds it by its shape: 2.1.337 carried
// another name onto it)
const RUN_RE = (start) => new RegExp(`^( *)let (\\w+) = await ${escapeRe(start)}\\(\\{\\n((?:\\1 +[^\\n]*\\n)*?)\\1\\}\\);\\n`, "m");
const RESTRICTED_RE = /^( *)onModelRestricted: ([^\n]*)\n$/;
const TEAMMATE_NEEDLE = "[resumeInProcessTeammate] spawn failed";

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);
const assigned = (text, name) => new RegExp(`(?<![\\w$.])${escapeRe(name)} =(?!=)`).test(text);
const imp = (file, names) => `import { ${names} } from "${specifier(file, MODULE)}";`;

// upstream's subagent model resolution, resolveSubagentModel(frontmatterModel, parentModel, toolModel,
// report, options), by its shape rather than its name (2.1.337 carried another name onto it, and
// split its core out): the one five-parameter function opening with the inherited model's fallback,
// `let <inherit> = () => <options>?.inheritedModel?.() ?? <parent>;`. Imported as resolveSubagentModel.
const RESOLVER_RE = /^function ([\w$]+)\(([\w$]+), ([\w$]+), ([\w$]+), ([\w$]+), ([\w$]+)\) \{\n  let [\w$]+ = \(\) => \6\?\.inheritedModel\?\.\(\) \?\? \3;\n/gm;
function resolverImport(tree, file) {
  const hits = tree.grepFiles("?.inheritedModel?.() ?? ").flatMap((f) => [...tree.read(f).matchAll(RESOLVER_RE)].map((m) => [f, m[1]]));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} functions resolveSubagentModel(frontmatterModel, parentModel, toolModel, report, options) opening with options?.inheritedModel?.() ?? parentModel, not one`);
  const [[at, name]] = hits;
  if (!new RegExp(`^export \\{[^}]*(?<![\\w$])${escapeRe(name)}(?![\\w$])[^}]*\\}`, "m").test(tree.read(at))) throw new AnchorMissing(`${at}: the subagent model resolution ${name} is not exported`);
  return `import { ${name === "resolveSubagentModel" ? name : `${name} as resolveSubagentModel`} } from "${specifier(file, at)}";`;
}

// the module whose getPlanModeModel takes the plan-mode inputs ({ permissionMode, setting,
// mainLoopModel }) and hands them straight to getPlanModeModelWithWarning (as patch 52 finds it)
function planModeFile(tree) {
  const own = /^function getPlanModeModel\(([\w$]+)\) \{\n(?: +[^\n]*\n)*? *\} = getPlanModeModelWithWarning\(\1\);\n/m;
  const files = tree.grepFiles("function getPlanModeModel(").filter((f) => own.test(tree.read(f)));
  if (files.length !== 1) throw new AnchorMissing(`${files.length} modules define getPlanModeModel(inputs) over getPlanModeModelWithWarning(inputs), not one`);
  return files[0];
}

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
// an edit inserting `line` at the line start `at` (done when the text there already is `line`)
const insert = (text, at, line) => ({ at, line, done: text.startsWith(`${line}\n`, at) });
// an edit inserting `line` before the line that starts at `at` (done when the line above it is `line`)
const before = (text, at, line) => ({ at, line, done: text.slice(Math.max(0, at - line.length - 1), at) === `${line}\n` });

// record: the runner's sidecar keeps the model the run runs on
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
  const end = text.indexOf(".storageV5).catch(", m.index);
  const rel = new RegExp(`^${escapeRe(ind)}requestShape,\\n`, "m").exec(text.slice(m.index, end));
  if (end < 0 || !rel) throw new AnchorMissing(`${where}: the sidecar's own \`requestShape,\` property`);
  const at = m.index + rel.index;
  const line = `${ind}...modelRecord(${facts}.model), ${mark("record")}`;
  return {
    key: "record", file, edits: [{ at, line, done: text.slice(Math.max(0, at - line.length - 1), at) === `${line}\n` }],
    imports: [imp(file, "modelRecord")], names: [],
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
  return {
    key: "worktree", file, edits: [insert(text, at, `${carry[1]}...carriedRecords(${meta}), ${mark("worktree")}`)],
    imports: [imp(file, "carriedRecords")], names: [],
  };
}

// the local name `file` imports startAgentRun under (from the module patch 85 finds it in)
async function startAgentRunIn(tree, file) {
  const { file: at, name } = await runStart(tree);
  const spec = escapeRe(specifier(file, at));
  const m = new RegExp(`^import \\{([^}]*)\\} from "${spec}";$`, "m").exec(tree.read(file));
  const local = m?.[1].split(",").map((s) => s.trim().split(/\s+as\s+/)).find(([imported]) => imported === name);
  if (!local) throw new AnchorMissing(`${file} does not import startAgentRun (${name}) from ${at}`);
  return local[1] ?? local[0];
}

// resume, hold and guard: the resume's preparation
async function resumeShape(tree) {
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
  const resumeAt = mm.index + mm[0].length;
  const resumeLine = `${ind}let meowPin = ${meta}?.isObserver ? null : resumedModel(${meta}); if (meowPin === null && !${meta}?.isObserver && legacyRecord(${meta})) { logDebug("[meow-resume] the agent's sidecar has a launch record but no model record (an earlier build wrote it): its model resolves as before"); } if (!${isFork} && meowPin?.refuse !== undefined) { ${log}(${opts}.logsRefusals, "subagent_launch", "subagent_resume_model_not_listed"); ${release}(); throw new ResumeAgentStateError(meowPin.refuse); } if (!${isFork} && meowPin?.model !== undefined) { ${model} = meowPin.model; } if (!${isFork} && meowPin?.provider === "native" && typeof ${meta}?.model !== "string") { ${model} = meowPin.id; } let meowHeld = []; ${mark("resume")}`;
  const resume = insert(text, resumeAt, resumeLine);
  // the resolution right after: the first startAgentRun past the model, for that model, its warning last
  const tail = text.slice(resumeAt);
  const run = RUN_RE(await startAgentRunIn(tree, file)).exec(tail);
  if (!run || run.index > tail.indexOf("\n}\n")) throw new AnchorMissing(`${where}: the model's resolution (\`let <facts> = await startAgentRun({ ... });\`) after the model`);
  const [, rind, facts, args] = run;
  if (!new RegExp(`^ +model: ${escapeRe(model)},$`, "m").test(args)) throw new AnchorMissing(`${where}: startAgentRun is not handed \`model: ${model}\``);
  // the context the resolution is handed (`toolUseContext: <ctx>,` or `<flag> ? <ctx> : <ctx with layers>`):
  // its root tool surface names the session's main loop model, which the check needs (ruling 135)
  const ctx = /^ +toolUseContext: (?:[\w$.]+ \? )?([\w$]+)\b/m.exec(args)?.[1];
  if (!ctx) throw new AnchorMissing(`${where}: startAgentRun is not handed \`toolUseContext: <ctx>\` or \`toolUseContext: <flag> ? <ctx> : ...\``);
  const lastLine = args.slice(args.lastIndexOf("\n", args.length - 2) + 1);
  const restricted = RESTRICTED_RE.exec(lastLine);
  if (!restricted) throw new AnchorMissing(`${where}: startAgentRun's last argument is not \`onModelRestricted: <handler>\``);
  const [, hind, handler] = restricted;
  const held = handler.startsWith(HOLD);
  if (held && !handler.endsWith(")")) throw new AnchorMissing(`${where}: a broken hold of the restricted-model warning`);
  const holdAt = resumeAt + run.index + run[0].length - `${rind}});\n`.length - lastLine.length;
  const hold = { at: holdAt, replace: lastLine.length, line: `${hind}onModelRestricted: ${HOLD}${handler})`, done: held };
  const guardAt = resumeAt + run.index + run[0].length;
  const guard = insert(text, guardAt, `${rind}let meowCross = resumeChange(${meta}, ${facts}.model, ${isFork}, ${meta}?.isObserver === true); if (meowCross !== null) { ${log}(${opts}.logsRefusals, "subagent_launch", meowCross.kind === "model" ? "subagent_resume_model_changed" : "subagent_resume_provider_changed"); ${release}(); throw new ResumeAgentStateError(meowCross.message); } let meowWhy = runRefusal(${facts}.model, { switches: meowHeld.map((meowCall) => meowCall.args), allowed: isModelAllowed(${facts}.model), main: ${ctx}.rootToolSurface?.mainLoopModel }); if (meowWhy !== null) { ${log}(${opts}.logsRefusals, "subagent_launch", "subagent_resume_model_refused"); ${release}(); throw new ResumeAgentStateError(meowWhy); } for (let meowCall of meowHeld) meowCall(); ${mark("guard")}`);
  // upstream's allowlist check, imported from the plan-mode module where the resume's module no
  // longer binds it itself (2.1.337)
  const allowImport = `import { isModelAllowed } from "${specifier(file, planModeFile(tree))}";`;
  const upstreamAllows = moduleBound(text.replace(`${allowImport}\n`, ""), "isModelAllowed");
  return {
    key: "resume", file, edits: [resume, hold, guard],
    imports: [imp(file, "resumedModel"), imp(file, "legacyRecord"), imp(file, "heldCalls"), imp(file, "resumeChange"), imp(file, "runRefusal"), ...(upstreamAllows ? [] : [allowImport])],
    names: ["ResumeAgentStateError", "logDebug", "isModelAllowed"],
  };
}

// teammate and teammate-guard: an in-process teammate's resume
async function teammateShape(tree) {
  const fn = await functionContaining(tree, TEAMMATE_NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const fnText = text.slice(fn.start, fn.end);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(TEAMMATE_NEEDLE)})`;
  const params = paramsOf(fnText);
  const meta = params && paramLocal(params[1], "meta");
  const tuc = params && paramLocal(params[1], "toolUseContext");
  if (!meta || !tuc) throw new AnchorMissing(`${where} no longer takes \`{ ..., meta, ..., toolUseContext }\``);
  const body = fnText.slice(params[0].length);
  const line = `  let meowPin = resumedModel(${meta}); if (meowPin?.refuse !== undefined) { logFeatureFailure("swarm_in_process_resume", "model_not_listed"); throw new TelemetrySafeError(meowPin.refuse, "teammate resume refused: its model is no longer listed"); } if (meowPin?.model !== undefined) { ${meta} = { ...${meta}, model: meowPin.model }; } if (meowPin?.provider === "native" && typeof ${meta}.model !== "string") { ${meta} = { ...${meta}, model: meowPin.id }; } ${mark("teammate")}`;
  const done = body.startsWith(`${line}\n`);
  // it spawns and starts the teammate on the sidecar's model, and nothing else assigns the sidecar
  const reads = body.match(new RegExp(`(?<![\\w$.])${escapeRe(meta)}\\.model\\b`, "g"))?.length ?? 0;
  if (reads < 3 || assigned(done ? body.slice(line.length + 1) : body, meta)) throw new AnchorMissing(`${where} no longer reads its model from ${meta}.model alone (${reads} reads)`);
  // the teammate's runner is started with the definition it resolves its frontmatter model from
  const start = /^( *)startInProcessTeammate\(\{\n((?:\1 +[^\n]*\n)*?)\1\}\);\n/m.exec(body);
  const def = start && /^ +agentDefinition(?:: (\w+))?,$/m.exec(start[2]);
  if (!def || !new RegExp(`^ +model: ${escapeRe(meta)}\\.model,$`, "m").test(start[2])) throw new AnchorMissing(`${where}: startInProcessTeammate is not started with \`agentDefinition\` and \`model: ${meta}.model\``);
  const definition = def[1] ?? "agentDefinition";
  const requested = new RegExp(`^( *)let \\w+ = typeof ${escapeRe(meta)}\\.model === "string" \\? ${escapeRe(meta)}\\.model : undefined;\\n`, "m").exec(body);
  if (!requested || requested.index > start.index) throw new AnchorMissing(`${where}: \`let <requested> = typeof ${meta}.model === "string" ? ${meta}.model : undefined;\` before the teammate starts`);
  // the teammate's own permission mode, as upstream spawns it (`permissionMode: <expr>,` in spawnInProcessTeammate's
  // call, undefined when the leader's applies): its runner resolves an inherited model in that mode
  const spawn = /^( *)let \{\n *spawnInProcessTeammate\n *\} = [^\n]*\n(?:[^\n]*\n)*?\1let \w+ = await spawnInProcessTeammate\(\{\n((?:\1 +[^\n]*\n)*?)\1\}, \w+\);\n/m.exec(body);
  const mode = spawn && /^ +permissionMode: ([^\n]*),$/m.exec(spawn[2]);
  if (!mode || !mode[1].includes(`${meta}.permissionMode`)) throw new AnchorMissing(`${where}: spawnInProcessTeammate is not spawned with \`permissionMode: <${meta}.permissionMode, as upstream reads it>\``);
  const root = `${tuc}.rootToolSurface`;
  const guardLine = `${requested[1]}let meowTeamSwitches = []; let meowTeamModel = resolveSubagentModel(${definition}?.model, ${root}.mainLoopModel, ${meta}.model, (...meowArgs) => { meowTeamSwitches.push(meowArgs); }, { inheritedModel: () => getPlanModeModel({ permissionMode: (${mode[1]}) ?? getEffectiveToolPermissionContext(${tuc}).mode, setting: ${root}.getPlanModeSetting?.(), mainLoopModel: ${root}.mainLoopModel }) }); let meowCross = resumeChange(${meta}, meowTeamModel); if (meowCross !== null) { logFeatureFailure("swarm_in_process_resume", meowCross.kind === "model" ? "model_changed" : "provider_changed"); throw new TelemetrySafeError(meowCross.message, meowCross.kind === "model" ? "teammate resume refused: its model changed" : "teammate resume refused: its provider changed"); } let meowWhy = runRefusal(meowTeamModel, { switches: meowTeamSwitches, allowed: isModelAllowed(meowTeamModel), main: ${root}.mainLoopModel }); if (meowWhy !== null) { logFeatureFailure("swarm_in_process_resume", "model_refused"); throw new TelemetrySafeError(meowWhy, "teammate resume refused: its model can't run"); } ${mark("teammate-guard")}`;
  const bodyAt = fn.start + params[0].length;
  const planFile = planModeFile(tree);
  // the plan-mode module also defines and exports upstream's allowlist check
  const planText = tree.read(planFile);
  if (!/^function isModelAllowed\(/m.test(planText) || !/^export \{[^}]*\bisModelAllowed\b[^}]*\}/m.test(planText)) throw new AnchorMissing(`${planFile} no longer defines and exports isModelAllowed`);
  return {
    key: "teammate", file,
    edits: [{ at: bodyAt, line, done }, before(text, bodyAt + requested.index, guardLine)],
    imports: [imp(file, "resumedModel"), imp(file, "resumeChange"), imp(file, "runRefusal"),
      resolverImport(tree, file),
      `import { getPlanModeModel } from "${specifier(file, planFile)}";`,
      `import { isModelAllowed } from "${specifier(file, planFile)}";`],
    names: ["TelemetrySafeError", "logFeatureFailure", "getEffectiveToolPermissionContext"],
  };
}

async function shapes(tree) {
  return [recordShape(tree), await worktreeShape(tree), await resumeShape(tree), await teammateShape(tree)];
}

export default {
  id: ID,
  description: "a resumed agent stays on the registry model it ran on and never crosses providers; one it can't run on is refused, never switched",
  async apply(tree) {
    const all = await shapes(tree);
    const byFile = new Map();
    for (const s of all) for (const e of s.edits) if (!e.done) byFile.set(s.file, [...(byFile.get(s.file) ?? []), e]);
    for (const [file, edits] of byFile) {
      let text = tree.read(file);
      for (const e of edits.sort((x, y) => y.at - x.at)) text = text.slice(0, e.at) + `${e.line}\n` + text.slice(e.at + (e.replace ?? 0));
      tree.write(file, text);
    }
    for (const s of all) for (const statement of s.imports) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const all = await shapes(tree);
    const perFile = new Map();
    for (const s of all) {
      for (const e of s.edits) if (!e.done) throw new AnchorMissing(`${s.file}: ${s.key}: missing \`${e.line.trim()}\` in its place`);
      const text = tree.read(s.file);
      for (const statement of s.imports) if (!text.includes(`\n${statement}\n`) && !text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
      for (const name of s.names) if (!moduleBound(text, name)) throw new AnchorMissing(`${s.file}: ${name} is not bound at module level`);
      perFile.set(s.file, (perFile.get(s.file) ?? 0) + s.edits.filter((e) => e.line.includes(`// meowcode: ${ID} `)).length);
    }
    for (const [file, n] of perFile) {
      const found = tree.read(file).split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)).length;
      if (found !== n) throw new AnchorMissing(`${file}: ${found} lines carry the ${ID} mark, not ${n}`);
    }
  },
};
