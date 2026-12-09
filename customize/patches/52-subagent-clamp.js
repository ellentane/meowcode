// Every subagent launch is held to the user's caps, and the Agent tool's result says what the
// agent got. In launchAgent (agent tool), after upstream has resolved model and effort the way it
// always does:
//   - the resolved model goes through clampSubagentChoice (capped to subagentMaxModel); a capped
//     model is the cap's alias, which becomes the model handed to the runner, and the resolved
//     model and the model facts handed to the runner are that alias resolved by upstream's own
//     resolution call, repeated as written with the alias (the allowlist, the provider and
//     region), so what the task records is what runs; the launch line shows the family alias;
//   - the effort that run config resolved goes through it too (max -> xhigh, then
//     subagentMaxEffort), and is written back to the agent definition and the runner's effort;
//     run config has already fitted an effort the model lacks to its levels (getModelEffortLevel),
//     so the launch line's notes are those of the effort the launch asked for (the tool's, else the
//     definition's) when its clamp gives the same level, as a teammate's are; the effort sent is
//     the one run config resolved, clamped;
//   - the clamped model and the resolved effort are put on the task (`task.model`, `task.effort`)
//     of both the background and the foreground task creators, which gain an `effort` argument;
//   - `launchLine(...)` rides on the launch result (`data.launchLine`) and is appended on its own
//     line to both the async launch text and the completed text;
//   - a teammate (the Agent tool with a `name` in a team) returns before all of that: its model
//     (the spawn hook's, else the definition's inherit cap) is resolved the way upstream resolves
//     a subagent's (resolveSubagentModel, imported from the engine, with no teammate model under
//     CLAUDE_CODE_SUBAGENT_MODEL_FORCE, as spawn-teammate drops it, an inherited model being the
//     plan-mode model for the permission mode, getPlanModeModel, as upstream's runner gives it)
//     and capped, a capped one spawning with the cap's alias as a tool-given model, and a
//     registry id it names (the gpt alias included) spawning as the id the clamp checked;
//     the efforts that path carries go through the effort clamp: the spawn's own `effort` (the
//     Agent tool's absolute effort input, which a teammate runs at first) and the definition's
//     (an in-process teammate falls back to it). Its result gets a launch line too, built once
//     the spawn has resolved the model.
// A model clamp of a launch (the main path's and the teammate's) also refuses a launch that must not
// run (SubagentRefusal, the tool's error before anything starts): it is told the model the launch
// asked for, as upstream's resolution takes it (the workflow env model in a workflow run; under
// CLAUDE_CODE_SUBAGENT_MODEL_FORCE the env's CLAUDE_CODE_SUBAGENT_MODEL, an inherit call still
// inheriting; else the tool's, else the definition's, else CLAUDE_CODE_SUBAGENT_MODEL), that the
// agent inherits its parent's model only when none of those names one, and upstream's allowlist
// answer for the resolved model (isModelAllowed). Every effort clamp is given the resolved model,
// so the effort is fitted to its levels, and refuses nothing.
// The env overrides win over the caps and are applied by upstream inside the resolution:
// CLAUDE_CODE_SUBAGENT_MODEL_FORCE makes the resolved model the forced one (so the cap is skipped;
// every refusal still applies), CLAUDE_CODE_EFFORT_LEVEL sets the effort (so the effort clamp is
// skipped).
// Anchored on the shape of the code around the resolution, never on its binding names: every
// launchAgent local the inserted code uses is captured from launchAgent's own text, and the
// module-level names (env, isCoordinatorModeEnabled, getEffortLevelFromEnvironment, getPlanModeModel,
// isModelAllowed, ...) are checked to be bound at module level. A task creator's `model:` is matched inside that call only.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent caps";
const MARK_TASK = "// meowcode: effort of the task";

// all matched inside launchAgent, every local captured
// `let requestedModel2 = isFork ? "inherit" : requestedModel;`, then (past the spawn hook's run)
// `let modelFacts = await <resolve>({\n ...\n model: requestedModel2,\n ...\n});` and
// `let resolvedModel = modelFacts.model;`
const MODEL_RE = /^( *)let (\w+) = (\w+) \? "inherit" : \w+;\n(?:\1[^\n]*\n)*?\1let (\w+) = await (\w+)\(\{\n((?:\1 +[^\n]*\n)*?)\1\}\);\n\1let (\w+) = \4\.model;\n/m;
// the resolution call is for the requested model: `model: <requested>,` among its own arguments
const callFor = (args, req) => new RegExp(`^ +model: ${escapeRe(req)},$`, "m").test(args);
// the teammate branch: its parent model (the context's loop model), the spawn call (model,
// modelSource, effort, agentDefinition), its result
const TEAM_PARENT_RE = /^ *let (\w+) = (?:getMainLoopModel\(\w+\)|\w+\.loopModel);\n *let \w+ = \w+ \?\? createTeammateAgentDefinition\(/m;
const TEAM_CALL_RE = /^( *)let \w+ = await spawnTeammate\(\{\n((?:\1 +[^\n]*\n)*?)\1\}, \w+, \w+\);\n/m;
const TEAM_MODEL_RE = /^( *)model: ([^\n]*),\n *modelSource: ([^\n]*),\n/m;
const TEAM_EFFORT_RE = /^( *)effort: ([^\n]*),\n/m;
const TEAM_DEF_RE = /^( *)agentDefinition: (\w+),\n/m;
const TEAM_DATA_RE = /^( *)let (\w+) = \{\n\1  status: "teammate_spawned",\n(?:\1 +[^\n]*\n)*?\1\};\n/m;
// (upstream may follow it with conditional notes: `${<result>.<flag> ? `...` : ""}`)
const TEXT_TEAM_RE = /(agent_id: \$\{(\w+)\.agent_id\}\nname: \$\{\2\.name\}\nThe agent is now running and will receive instructions via mailbox\.(?:\$\{\2\.\w+ \? `[^`]*` : ""\})*)`/;
const PERMISSION_RE = /^ *let (\w+) = getEffectiveToolPermissionContext\((\w+)\);\n *let (\w+) = \1\.mode;\n/m;
// `let effectiveEffort = isFork ? undefined : ...;` then `selectedAgent = runConfig?.agentDefinition ?? selectedAgent;`
const EFFORT_RE = /^( *)let (\w+) = (\w+) \? undefined : [^\n]*;\n( *)(\w+) = (\w+)\?\.agentDefinition \?\? \5;\n/m;
const REMOTE_RE = /^ *let \{\n *effectiveIsolation,\n *(\w+),\n *shouldRunAsync\n *\} = resolveLaunchMode\(/m;
const CONTEXT_RE = /^ *let \w+ = getEffectiveToolPermissionContext\((\w+)\);\n/m;
// a task creator's call: the lines inside it are indented deeper than the call; `model:` is one of
// its own properties (two spaces in), never a line past its closing `})`
const CALL_RE = (name) => new RegExp(`^( *)\\S[^\\n]*\\b${name}\\(\\{\\n((?:\\1 +[^\\n]*\\n)*?)\\1  model: (\\w+),\\n`, "m");
const CALL_BODY_RE = (name) => new RegExp(`^( *)\\S[^\\n]*\\b${name}\\(\\{\\n((?:\\1 +[^\\n]*\\n)*)\\1\\}\\);\\n`, "m");
const BG_CREATOR = "createBackgroundedLocalAgentTask";
const FG_CREATOR = "createForegroundLocalAgentTask";
const MODULE_NAMES = ["env", "isCoordinatorModeEnabled", "getEffortLevelFromEnvironment", "resolveSubagentModel", "clampSubagentChoice", "launchLine", "modelFamily", "readSubagentSettings", "getModelEffortLevel", "resolveSessionEffort", "getPermissionLayerEffort", "getPlanModeModel", "isModelAllowed", "getWorkflowSubagentModelOverride", "foreignProviderOf"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const ASYNC_BG_RE = /^( *)status: "async_launched",\n( *)agentId: backgroundTask\.agentId,\n/m;
const ASYNC_FG_RE = /^( *)status: "async_launched",\n( *)agentId: taskId,\n/m;
const DONE_RE = /^( *)status: "completed",\n( *)prompt: agentPrompt,\n( *)\.\.\.agentResult,\n/m;
// (the zod builders as the schema calls them: 2.1.337 builds it with a zod copy whose exports are
// minified, so the string builder is read from the completed schema's `prompt`)
const SCHEMA_DONE_RE = /^( *)status: [\w$]+\("completed"\),\n( *)prompt: ([\w$]+)\(\),\n/m;
const SCHEMA_ASYNC_RE = /^( *)status: [\w$]+\("async_launched"\),\n/m;
const TEXT_ASYNC_RE = /let launchMessage = `\$\{launchNotice\}\n\$\{launchDetails\}\$\{result\.sharesCwd \? `\n\$\{SHARED_WORKING_DIRECTORY_WARNING\}` : ""\}`;\n/;
// (upstream may add further conditions after the worktree's, like `&& !<inPlace note>`)
const TEXT_READONLY_RE = /(if \(result\.agentType && READ_ONLY_AGENT_TYPES\.has\(result\.agentType\) && !worktreeInfo(?: && !\w+)*\) \{\s*return \{\s*tool_use_id: toolUseId,\s*type: "tool_result",\s*content: )formattedContent(\n)/;
// (upstream may open it with a note: `${<inPlace note>}agentId: ...`)
const TEXT_FOOTER_RE = /(let usageFooter = `(?:\$\{\w+\})?agentId: [^]*?duration_ms: \$\{result\.totalDurationMs\}<\/usage>`;\n)/;

// the module whose getPlanModeModel takes the plan-mode inputs ({ permissionMode, setting,
// mainLoopModel }) and hands them straight to getPlanModeModelWithWarning; from 2.1.330 another
// module has a getPlanModeModel(context) that builds them from a tool context
function planModeFile(tree) {
  const own = /^function getPlanModeModel\(([\w$]+)\) \{\n(?: +[^\n]*\n)*? *\} = getPlanModeModelWithWarning\(\1\);\n/m;
  const files = tree.grepFiles("function getPlanModeModel(").filter((f) => own.test(tree.read(f)));
  if (files.length !== 1) throw new AnchorMissing(`${files.length} modules define getPlanModeModel(inputs) over getPlanModeModelWithWarning(inputs), not one`);
  return files[0];
}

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

const importOf = (file, tree) => [
  `import { clampSubagentChoice, launchLine, modelFamily } from "${specifier(file, "meow-subagent-guide.js")}";`,
  resolverImport(tree, file),
  // patch 53's import, the same statement, so ensureImport adds nothing twice
  `import { getPlanModeModel } from "${specifier(file, planModeFile(tree))}";`,
  `import { getModelEffortLevel, resolveSessionEffort } from "${specifier(file, fileWith(tree, "function getModelEffortLevel(", "agent/models/permission-effort-config.js"))}";`,
  `import { getPermissionLayerEffort } from "${specifier(file, fileWith(tree, "function getPermissionLayerEffort(", "agent/permissions/permission-mode.js"))}";`,
  `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
  // upstream's allowlist check (patches 53 and 59 import the same statement) and its workflow env model
  `import { isModelAllowed } from "${specifier(file, fileWith(tree, "function isModelAllowed(model, options) {", "services/api/cloud/cloud-provider-cache.js"))}";`,
  `import { getWorkflowSubagentModelOverride } from "${specifier(file, fileWith(tree, "function getWorkflowSubagentModelOverride(", "platform/get-workflow-subagent-model-override.js"))}";`,
  // a teammate's registry id is spawned as the clamp saw it
  `import { foreignProviderOf } from "${specifier(file, "meow-models.js")}";`,
];

const toolFile = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
// the task creators: the background one (in its own module from 2.1.337) and the foreground one with
// the record it hands its arguments to
const bgFile = (tree) => fileWith(tree, "function createBackgroundedLocalAgentTask(", "notify-background-agent.js");
const engineFile = (tree) => fileWith(tree, "function createForegroundLocalAgentTaskRecord(", "meowcode-engine.js");
const CREATOR_EDIT = { destructure: /(\n  model,\n)/, assign: /(\n    )effort: selectedAgent\.effort,\n/ };

// [start, end) of launchAgent
function launchSpan(text, file) {
  const start = text.indexOf("async function launchAgent(");
  const end = start < 0 ? -1 : text.indexOf("\n}\n", start);
  if (end < 0) throw new AnchorMissing(`${file}: function launchAgent`);
  return [start, end + 3];
}

// the text of `function <name>(` up to its closing brace at column 0
function functionSpan(text, name, file) {
  const start = text.indexOf(`function ${name}(`);
  const end = start < 0 ? -1 : text.indexOf("\n}\n", start);
  if (end < 0) throw new AnchorMissing(`${file}: function ${name}`);
  return [start, end + 3];
}

function patchCreator(text, name, file, { destructure, assign }) {
  const [a, b] = functionSpan(text, name, file);
  let body = text.slice(a, b);
  for (const [re, what] of [[destructure, "its model argument"], [assign, "its task effort"]]) {
    if (!re.test(body)) throw new AnchorMissing(`${file}: ${name}: ${what}`);
  }
  body = body.replace(destructure, "$1  effort,\n").replace(assign, `$1effort: effort ?? selectedAgent.effort, ${MARK_TASK}\n`);
  return text.slice(0, a) + body + text.slice(b);
}

export default {
  id: "subagent-clamp",
  description: "subagent launches are clamped to the user's model and effort caps; the task records the resolved effort; the Agent result carries a launch line",
  async apply(tree) {
    const file = toolFile(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      for (const s of importOf(file, tree)) ensureImport(tree, file, s);
      text = tree.read(file);
      for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
      for (const [re, what] of [
        [SCHEMA_DONE_RE, "the completed result schema"], [SCHEMA_ASYNC_RE, "the async result schema"],
        [TEXT_ASYNC_RE, "the async launch text"], [TEXT_READONLY_RE, "the read-only completed text"], [TEXT_FOOTER_RE, "the usage footer"],
        [TEXT_TEAM_RE, "the teammate spawn text"],
      ]) {
        if (!re.test(text)) throw new AnchorMissing(`${file}: ${what}`);
      }
      const [a, b] = launchSpan(text, file);
      let body = text.slice(a, b);
      for (const [re, what] of [
        [MODEL_RE, "the model resolution (isAvailableForkAgent ? \"inherit\", let facts = await resolve({ ... }); let model = facts.model;)"], [EFFORT_RE, "the effective effort and the run config's agent definition"],
        [REMOTE_RE, "the launch mode (isRemoteLaunch)"], [CONTEXT_RE, "the tool use context"],
        [CALL_RE(BG_CREATOR), "the background task creation's model"], [CALL_RE(FG_CREATOR), "the foreground task creation's model"],
        [ASYNC_BG_RE, "the background launch result"], [ASYNC_FG_RE, "the backgrounded-later launch result"], [DONE_RE, "the completed result"],
        [PERMISSION_RE, "the permission mode"], [TEAM_PARENT_RE, "the teammate's parent model"], [TEAM_CALL_RE, "the teammate spawn (spawnTeammate)"], [TEAM_DATA_RE, "the teammate result"],
      ]) {
        if (!re.test(body)) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
      }
      const teamCall = TEAM_CALL_RE.exec(body);
      const teamModel = TEAM_MODEL_RE.exec(teamCall[2]);
      const teamEffort = TEAM_EFFORT_RE.exec(teamCall[2]);
      const teamDef = TEAM_DEF_RE.exec(teamCall[2]);
      if (!teamModel || !teamEffort || !teamDef) throw new AnchorMissing(`${file}: launchAgent: the teammate spawn's model, modelSource, effort and agentDefinition`);
      if (teamCall.index > TEAM_DATA_RE.exec(body).index || TEAM_PARENT_RE.exec(body).index > teamCall.index) throw new AnchorMissing(`${file}: launchAgent: the teammate branch is not parent model, spawn, result`);
      const modelSite = MODEL_RE.exec(body);
      if (!callFor(modelSite[6], modelSite[2])) throw new AnchorMissing(`${file}: launchAgent: the model resolution is not for the requested model (model: ${modelSite[2]},)`);
      const resolved = modelSite[7];
      const [, , effective, , , selected, runConfig] = EFFORT_RE.exec(body);
      const isRemote = REMOTE_RE.exec(body)[1];
      const tuc = CONTEXT_RE.exec(body)[1];
      const permissionMode = PERMISSION_RE.exec(body)[3];
      const teamParent = TEAM_PARENT_RE.exec(body)[1];
      const forced = `env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || (isCoordinatorModeEnabled() && env.CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL)`;
      // 0. a teammate: its model, its spawn's effort and its definition's, before it spawns; its launch line, once it has
      const ti = teamCall[1];
      const teamBlock = `${ti}${MARK}: a teammate's model, its spawn's effort and its definition's
${ti}let meowTeamCaps = readSubagentSettings();
${ti}let meowTeamModelIn = ${teamModel[2]};
${ti}let meowTeamModel = meowTeamModelIn;
${ti}let meowTeamShown;
${ti}let meowTeamNotes = [];
${ti}// the forced env model is checked too, and only skips the cap. Resolved and asked for as spawn-teammate takes it:
${ti}// under the forced env it drops the teammate's model, inherit included, so the env's model runs; else the
${ti}// teammate's, else the env's
${ti}let meowTeamResolved = resolveSubagentModel(undefined, ${teamParent}, env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ? undefined : meowTeamModelIn, undefined, {
${ti}  inheritedModel: () => getPlanModeModel({ permissionMode: ${permissionMode}, setting: ${tuc}.options.getPlanModeSetting?.(), mainLoopModel: ${teamParent} })
${ti}});
${ti}let meowTeamRequested = env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ? env.CLAUDE_CODE_SUBAGENT_MODEL : meowTeamModelIn ?? env.CLAUDE_CODE_SUBAGENT_MODEL;
${ti}let meowTeamClamp = clampSubagentChoice({ model: meowTeamResolved }, { maxModel: ${forced} ? undefined : meowTeamCaps.maxModel }, { inherited: !meowTeamRequested || meowTeamRequested === "inherit", requested: meowTeamRequested, allowed: isModelAllowed(meowTeamResolved) });
${ti}meowTeamNotes.push(...meowTeamClamp.notes);
${ti}if (meowTeamClamp.model !== meowTeamResolved) {
${ti}  meowTeamModel = meowTeamClamp.model;
${ti}  meowTeamShown = meowTeamClamp.model;
${ti}} else if (meowTeamModelIn !== undefined && meowTeamModelIn !== "inherit" && foreignProviderOf(meowTeamResolved) !== null) {
${ti}  // spawned on the id the clamp checked: the teammate's own resolution and allowlist check see the same string
${ti}  // (an alias such as gpt would fail the allowlist there and fall back to the leader's model)
${ti}  meowTeamModel = meowTeamResolved;
${ti}}
${ti}let meowTeamDefinition = ${teamDef[2]};
${ti}let meowTeamSpawnEffort = ${teamEffort[2]};
${ti}if (getEffortLevelFromEnvironment() === undefined) {
${ti}  if (meowTeamSpawnEffort !== undefined) {
${ti}    let meowTeamSpawnClamp = clampSubagentChoice({ model: meowTeamResolved, effort: meowTeamSpawnEffort }, { maxEffort: meowTeamCaps.maxEffort }, { refuse: false });
${ti}    meowTeamNotes.push(...meowTeamSpawnClamp.notes);
${ti}    meowTeamSpawnEffort = meowTeamSpawnClamp.effort;
${ti}  }
${ti}  if (meowTeamDefinition?.effort !== undefined) {
${ti}    let meowTeamEffortClamp = clampSubagentChoice({ model: meowTeamResolved, effort: meowTeamDefinition.effort }, { maxEffort: meowTeamCaps.maxEffort }, { refuse: false });
${ti}    if (meowTeamSpawnEffort === undefined) {
${ti}      meowTeamNotes.push(...meowTeamEffortClamp.notes);
${ti}    }
${ti}    if (meowTeamEffortClamp.effort !== meowTeamDefinition.effort) {
${ti}      meowTeamDefinition = {
${ti}        ...meowTeamDefinition,
${ti}        effort: meowTeamEffortClamp.effort
${ti}      };
${ti}    }
${ti}  }
${ti}}
${ti}let meowTeamEffort = meowTeamSpawnEffort ?? meowTeamDefinition?.effort;
`;
      const teamArgs = teamCall[2]
        .replace(TEAM_MODEL_RE, (m, i, expr, source) => `${i}model: meowTeamModel,\n${i}modelSource: meowTeamShown !== undefined ? "tool" : ${source},\n`)
        .replace(TEAM_EFFORT_RE, (m, i) => `${i}effort: meowTeamSpawnEffort,\n`)
        .replace(TEAM_DEF_RE, (m, i) => `${i}agentDefinition: meowTeamDefinition,\n`);
      body = body
        .replace(TEAM_CALL_RE, (m) => teamBlock + m.replace(teamCall[2], () => teamArgs))
        .replace(TEAM_DATA_RE, (m, i, data) => `${m}${i}// meowcode: the teammate launch line's context is fresh until the briefing exists
${i}let meowTeamLaunchLine = launchLine({ model: meowTeamShown ?? ${data}.resolvedModel, effort: meowTeamEffort ?? "inherited", context: "fresh", notes: [...meowTeamNotes] });
${i}${data}.launchLine = meowTeamLaunchLine;
`)
        // 1. the model: clamp what upstream resolved; the forced model (env) is not ours to cap. The
        // model asked for is the one upstream's resolution takes: a workflow run's env model, else
        // under the forced env the env's model (an inherit call still inherits), else the run's,
        // the definition's, the env's; the launch inherits only when none names a model. A launch
        // that must not run is refused here. A capped model is resolved by upstream's resolution
        // call again, with the alias the runner is handed, and the runner gets those model facts
        .replace(MODEL_RE, (m, i, req, forkFlag, facts, resolve, args, res) => `${m}${i}${MARK}
${i}let meowCaps = readSubagentSettings();
${i}let meowRequested = (${tuc}.spawnedByWorkflowRunId !== undefined ? getWorkflowSubagentModelOverride() : undefined) ?? (env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE ? ${req} === "inherit" ? "inherit" : env.CLAUDE_CODE_SUBAGENT_MODEL : ${req} ?? ${selected}.model ?? env.CLAUDE_CODE_SUBAGENT_MODEL);
${i}let meowModelClamp = clampSubagentChoice({ model: ${res} }, { maxModel: ${forced} ? undefined : meowCaps.maxModel }, { inherited: !meowRequested || meowRequested === "inherit", requested: meowRequested, allowed: isModelAllowed(${res}) });
${i}let meowModelShown = ${res};
${i}if (meowModelClamp.model !== ${res}) {
${i}  ${req} = meowModelClamp.model;
${i}  ${facts} = await ${resolve}({
${args.replace(/^/gm, "  ")}${i}  });
${i}  ${res} = ${facts}.model;
${i}  meowModelShown = modelFamily(${res}) ?? ${res};
${i}}
`)
        // 2. the effort, once the run config has resolved it, and the launch line
        .replace(EFFORT_RE, (m, i1, eff, forkFlag, i2) => `${m}${i2}${MARK}
${i2}let meowEffortIn = ${runConfig}?.subagentEffort ?? ${eff};
${i2}// the effort the launch asked for (the tool's, else the definition's), before the run config fitted it to the model
${i2}let meowEffortAsked = ${forkFlag} ? undefined : ${selected}.effort;
${i2}if (meowEffortIn === undefined && !${isRemote} && ${runConfig} === undefined) {
${i2}  // a fork gets no run config by default and inherits the session's effort: resolve it the way resolveSubagentRunConfig does
${i2}  meowEffortIn = getModelEffortLevel(${resolved}, resolveSessionEffort(${tuc}.getAppState(), ${resolved}), ${selected}.effort ?? getPermissionLayerEffort(${tuc}.permissionLayers));
${i2}}
${i2}let meowEffortClamp = getEffortLevelFromEnvironment() !== undefined ? { effort: meowEffortIn, notes: [] } : clampSubagentChoice({ model: ${resolved}, effort: meowEffortIn }, { maxEffort: meowCaps.maxEffort }, { refuse: false });
${i2}// the run config already lowered an effort the model lacks (getModelEffortLevel), so the clamp above had nothing to
${i2}// say: the notes are those of the effort asked for, as a teammate's are, when that gives the same level
${i2}if (meowEffortAsked !== undefined && meowEffortAsked !== meowEffortIn && getEffortLevelFromEnvironment() === undefined) {
${i2}  let meowAskedClamp = clampSubagentChoice({ model: ${resolved}, effort: meowEffortAsked }, { maxEffort: meowCaps.maxEffort }, { refuse: false });
${i2}  if (meowAskedClamp.effort === meowEffortClamp.effort) {
${i2}    meowEffortClamp = meowAskedClamp;
${i2}  }
${i2}}
${i2}let meowEffort = meowEffortClamp.effort;
${i2}if (meowEffort !== meowEffortIn) {
${i2}  ${selected} = {
${i2}    ...${selected},
${i2}    effort: meowEffort
${i2}  };
${i2}  if (!${forkFlag}) {
${i2}    ${eff} = meowEffort;
${i2}  }
${i2}}
${i2}// meowcode: the launch line's context is the fork flag until the briefing exists
${i2}let meowLaunchLine = launchLine({ model: meowModelShown, effort: meowEffort ?? "inherited", context: ${forkFlag} ? "fork" : "fresh", notes: [...meowModelClamp.notes, ...meowEffortClamp.notes] });
`)
        // 3. the task creators get the effort, as a property of their own call
        .replace(CALL_RE(BG_CREATOR), (m, ind) => `${m}${ind}  effort: meowEffort,\n`)
        .replace(CALL_RE(FG_CREATOR), (m, ind) => `${m}${ind}  effort: meowEffort,\n`)
        // 4. the line rides on the results
        .replace(ASYNC_BG_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`)
        .replace(ASYNC_FG_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`)
        .replace(DONE_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`);
      text = text.slice(0, a) + body + text.slice(b);
      const str = SCHEMA_DONE_RE.exec(text)[3];
      text = text
        .replace(SCHEMA_DONE_RE, (m, i1) => `${m}${i1}launchLine: ${str}().optional(),\n`)
        .replace(SCHEMA_ASYNC_RE, (m, i1) => `${m}${i1}launchLine: ${str}().optional(),\n`)
        // 5. and are appended, on a line of their own, at the end of the text
        .replace(TEXT_ASYNC_RE, (m) => `${m}      if (result.launchLine) {\n        launchMessage += \`\\n\${result.launchLine}\`;\n      }\n`)
        .replace(TEXT_READONLY_RE, (m, head, nl) => `${head}result.launchLine ? [...formattedContent, {\n            type: "text",\n            text: result.launchLine\n          }] : formattedContent${nl}`)
        .replace(TEXT_FOOTER_RE, (m) => `${m}      if (result.launchLine) {\n        usageFooter += \`\\n\${result.launchLine}\`;\n      }\n`)
        .replace(TEXT_TEAM_RE, (m, head, r) => `${head}\${${r}.launchLine ? \`\\n\${${r}.launchLine}\` : ""}\``);
      tree.write(file, text);
    }
    for (const s of importOf(file, tree)) ensureImport(tree, file, s);

    const bg = bgFile(tree);
    let btext = tree.read(bg);
    if (!btext.slice(...functionSpan(btext, "createBackgroundedLocalAgentTask", bg)).includes(MARK_TASK)) {
      btext = patchCreator(btext, "createBackgroundedLocalAgentTask", bg, CREATOR_EDIT);
      tree.write(bg, btext);
    }
    const engine = engineFile(tree);
    let etext = tree.read(engine);
    if (!etext.slice(...functionSpan(etext, "createForegroundLocalAgentTaskRecord", engine)).includes(MARK_TASK)) {
      etext = patchCreator(etext, "createForegroundLocalAgentTaskRecord", engine, CREATOR_EDIT);
      // the foreground creator hands its arguments on to the record
      const [a, b] = functionSpan(etext, "createForegroundLocalAgentTask", engine);
      let fg = etext.slice(a, b);
      if (!/(\n  model,\n)/.test(fg) || !/(\n      model,\n      selectedAgent,\n)/.test(fg)) throw new AnchorMissing(`${engine}: createForegroundLocalAgentTask arguments`);
      fg = fg.replace(/(\n  model,\n)/, "$1  effort,\n").replace(/(\n      model,\n)(      selectedAgent,\n)/, "$1      effort,\n$2");
      etext = etext.slice(0, a) + fg + etext.slice(b);
      tree.write(engine, etext);
    }
  },
  async assert(tree) {
    const file = toolFile(tree);
    const text = tree.read(file);
    // patch 52's own lines (patch 53 clamps a model too, in a line of its own)
    const modelClamp = /^ *let meowModelClamp = clampSubagentChoice\(\{ model: (\w+) \}, \{ maxModel: [^\n]*\}, \{ inherited: !meowRequested \|\| meowRequested === "inherit", requested: meowRequested, allowed: isModelAllowed\(\1\) \}\);\n/m.exec(text);
    if (!modelClamp) throw new AnchorMissing(`${file}: the model clamp is missing, or lacks what it refuses on (inherited, requested, allowed)`);
    // the model asked for: a workflow run's env model; under the forced env the env's (an inherit call inherits); else the call's chain
    if (!/^ *let meowRequested = \(\w+\.spawnedByWorkflowRunId !== undefined \? getWorkflowSubagentModelOverride\(\) : undefined\) \?\? \(env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE \? (\w+) === "inherit" \? "inherit" : env\.CLAUDE_CODE_SUBAGENT_MODEL : \1 \?\? \w+\.model \?\? env\.CLAUDE_CODE_SUBAGENT_MODEL\);\n *let meowModelClamp = /m.test(text)) throw new AnchorMissing(`${file}: the model clamp is not told the model asked for`);
    // every effort clamp gets the resolved model and refuses nothing: the main one and the teammate's two
    if (!new RegExp(`^ *let meowEffortClamp = [^\\n]*clampSubagentChoice\\(\\{ model: ${modelClamp[1]}, effort: meowEffortIn \\}, \\{ maxEffort: meowCaps\\.maxEffort \\}, \\{ refuse: false \\}\\);$`, "m").test(text)) throw new AnchorMissing(`${file}: the effort clamp is missing, or is not given the resolved model`);
    if ((text.match(/clampSubagentChoice\(\{ (?:model: \w+, )?effort: /g) ?? []).length !== 4 || (text.match(/clampSubagentChoice\(\{ model: \w+, effort: [^\n]*\}, \{ maxEffort: \w+\.maxEffort \}, \{ refuse: false \}\)/g) ?? []).length !== 4) throw new AnchorMissing(`${file}: not every effort clamp is given the model and refuses nothing`);
    // the launch line's notes are the asked effort's when its clamp gives the level the run config's does
    if (!new RegExp(`^ *let meowEffortAsked = \\w+ \\? undefined : \\w+\\.effort;\\n(?:[^\\n]*\\n)*? *let meowEffortClamp = [^\\n]*\\n(?: *//[^\\n]*\\n)* *if \\(meowEffortAsked !== undefined && meowEffortAsked !== meowEffortIn && getEffortLevelFromEnvironment\\(\\) === undefined\\) \\{\\n *let meowAskedClamp = clampSubagentChoice\\(\\{ model: ${modelClamp[1]}, effort: meowEffortAsked \\}, \\{ maxEffort: meowCaps\\.maxEffort \\}, \\{ refuse: false \\}\\);\\n *if \\(meowAskedClamp\\.effort === meowEffortClamp\\.effort\\) \\{\\n *meowEffortClamp = meowAskedClamp;\\n *\\}\\n *\\}\\n *let meowEffort = meowEffortClamp\\.effort;\\n`, "m").test(text)) throw new AnchorMissing(`${file}: the launch line's effort note is not the effort asked for`);
    if ((text.match(/effort: meowEffort,\n/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the task effort is not passed to both task creators`);
    for (const name of [BG_CREATOR, FG_CREATOR]) {
      const call = CALL_BODY_RE(name).exec(text);
      if (!call || !new RegExp(`^${escapeRe(call[1])}  effort: meowEffort,$`, "m").test(call[2])) throw new AnchorMissing(`${file}: ${name}'s own call does not get the effort`);
    }
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
    if ((text.match(/launchLine\(/g) ?? []).length !== 2 || (text.match(/launchLine: meowLaunchLine/g) ?? []).length !== 3) throw new AnchorMissing(`${file}: the launch line is not built once and put on the three results, and once for a teammate`);
    if ((text.match(/result\.launchLine/g) ?? []).length < 6) throw new AnchorMissing(`${file}: the launch line is not appended on both result paths`);
    if (!/\$\{\w+\.launchLine \? `\\n\$\{\w+\.launchLine\}` : ""\}`/.test(text)) throw new AnchorMissing(`${file}: the teammate text does not carry its launch line`);
    // a capped model is resolved again, and the line shows its family
    if (!/^ *(\w+) = await \w+\(\{\n(?: [^\n]*\n)*? *\}\);\n *(\w+) = \1\.model;\n *meowModelShown = modelFamily\(\2\) \?\? \2;\n/m.test(text) || !text.includes("launchLine({ model: meowModelShown,")) throw new AnchorMissing(`${file}: a capped model is not resolved again`);
    // the teammate: capped before it spawns, with the capped model, effort and definition
    const [a, b] = launchSpan(text, file);
    const body = text.slice(a, b);
    const team = TEAM_CALL_RE.exec(body);
    if (!team || !/^ *model: meowTeamModel,\n *modelSource: meowTeamShown !== undefined \? "tool" : /m.test(team[2]) || !/^ *effort: meowTeamSpawnEffort,\n/m.test(team[2]) || !/^ *agentDefinition: meowTeamDefinition,\n/m.test(team[2]) || body.indexOf("let meowTeamDefinition = ") > team.index) throw new AnchorMissing(`${file}: the teammate does not spawn with the capped model, effort and definition`);
    if (!/let meowTeamResolved = resolveSubagentModel\(undefined, (\w+), env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE \? undefined : meowTeamModelIn, undefined, \{\n *inheritedModel: \(\) => getPlanModeModel\(\{ permissionMode: \w+, setting: \w+\.options\.getPlanModeSetting\?\.\(\), mainLoopModel: \1 \}\)\n/.test(body)) throw new AnchorMissing(`${file}: the teammate's model is not resolved with the plan-mode model for an inherited one`);
    // resolved and checked whatever the env (not in a block), so its efforts can be fitted to it
    const teamIn = /^( *)let meowTeamModelIn = /m.exec(body);
    if (!teamIn || !new RegExp(`^${teamIn[1]}let meowTeamResolved = `, "m").test(body)) throw new AnchorMissing(`${file}: the teammate's resolved model is not kept beside its model`);
    if (!/^ *let meowTeamRequested = env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE \? env\.CLAUDE_CODE_SUBAGENT_MODEL : meowTeamModelIn \?\? env\.CLAUDE_CODE_SUBAGENT_MODEL;\n *let meowTeamClamp = clampSubagentChoice\(\{ model: meowTeamResolved \}, \{ maxModel: [^\n]* \? undefined : meowTeamCaps\.maxModel \}, \{ inherited: !meowTeamRequested \|\| meowTeamRequested === "inherit", requested: meowTeamRequested, allowed: isModelAllowed\(meowTeamResolved\) \}\);$/m.test(body)) throw new AnchorMissing(`${file}: the teammate's model clamp lacks what it refuses on (inherited, requested, allowed)`);
    // a registry id the teammate asked for spawns as the id the clamp checked, not as the alias it named
    if (!/^ *\} else if \(meowTeamModelIn !== undefined && meowTeamModelIn !== "inherit" && foreignProviderOf\(meowTeamResolved\) !== null\) \{\n(?: *\/\/[^\n]*\n)* *meowTeamModel = meowTeamResolved;\n/m.test(body)) throw new AnchorMissing(`${file}: a gpt teammate is not spawned on the id the clamp checked`);
    if ((body.match(/clampSubagentChoice\(\{ model: meowTeamResolved, effort: /g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the teammate's two effort clamps are not given its resolved model`);
    if (body.indexOf("let meowTeamLaunchLine = launchLine(") < team.index) throw new AnchorMissing(`${file}: the teammate's launch line is built before it spawns`);
    for (const s of importOf(file, tree)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    for (const [at, name] of [[bgFile(tree), "createBackgroundedLocalAgentTask"], [engineFile(tree), "createForegroundLocalAgentTaskRecord"]]) {
      const t = tree.read(at);
      if (!t.slice(...functionSpan(t, name, at)).includes("effort: effort ?? selectedAgent.effort,")) throw new AnchorMissing(`${at}: ${name} does not record the resolved effort`);
    }
  },
};
