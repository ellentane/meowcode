// Every subagent launch is held to the user's caps, and the Agent tool's result says what the
// agent got. In launchAgent (agent tool), after upstream has resolved model and effort the way it
// always does:
//   - the resolved model goes through clampSubagentChoice (capped to subagentMaxModel); the
//     capped alias replaces both the resolved model and the model handed to the runner, which
//     resolves it again;
//   - the effort that run config resolved goes through it too (max -> xhigh, then
//     subagentMaxEffort), and is written back to the agent definition and the runner's effort;
//   - the clamped model and the resolved effort are put on the task (`task.model`, `task.effort`)
//     of both the background and the foreground task creators, which gain an `effort` argument;
//   - `launchLine(...)` rides on the launch result (`data.launchLine`) and is appended on its own
//     line to both the async launch text and the completed text.
// The env overrides win over the caps and are applied by upstream inside the resolution:
// CLAUDE_CODE_SUBAGENT_MODEL_FORCE makes the resolved model the forced one (so the model clamp is
// skipped), CLAUDE_CODE_EFFORT_LEVEL sets the effort (so the effort clamp is skipped).
// Anchored on the shape of the code around the resolution, never on its binding names: every
// launchAgent local the inserted code uses is captured from launchAgent's own text, and the
// module-level names (env, isCoordinatorModeEnabled, getEffortLevelFromEnvironment) are checked
// to be bound at module level. A task creator's `model:` is matched inside that call only.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent caps";
const MARK_TASK = "// meowcode: effort of the task";

// all matched inside launchAgent, every local captured
const MODEL_RE = /^( *)let (\w+) = (\w+) \? "inherit" : \w+;\n( *)let (\w+) = resolveSubagentModel\([^\n]*\);\n/m;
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
const MODULE_NAMES = ["env", "isCoordinatorModeEnabled", "getEffortLevelFromEnvironment", "clampSubagentChoice", "launchLine", "readSubagentSettings", "getModelEffortLevel", "resolveSessionEffort", "getPermissionLayerEffort"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const ASYNC_BG_RE = /^( *)status: "async_launched",\n( *)agentId: backgroundTask\.agentId,\n/m;
const ASYNC_FG_RE = /^( *)status: "async_launched",\n( *)agentId: taskId,\n/m;
const DONE_RE = /^( *)status: "completed",\n( *)prompt: agentPrompt,\n( *)\.\.\.agentResult,\n/m;
const SCHEMA_DONE_RE = /^( *)status: literal\("completed"\),\n( *)prompt: string2\(\),\n/m;
const SCHEMA_ASYNC_RE = /^( *)status: literal\("async_launched"\),\n/m;
const TEXT_ASYNC_RE = /let launchMessage = `\$\{launchNotice\}\n\$\{launchDetails\}\$\{result\.sharesCwd \? `\n\$\{SHARED_WORKING_DIRECTORY_WARNING\}` : ""\}`;\n/;
const TEXT_READONLY_RE = /(if \(result\.agentType && READ_ONLY_AGENT_TYPES\.has\(result\.agentType\) && !worktreeInfo\) \{\s*return \{\s*tool_use_id: toolUseId,\s*type: "tool_result",\s*content: )formattedContent(\n)/;
const TEXT_FOOTER_RE = /(let usageFooter = `agentId: [^]*?duration_ms: \$\{result\.totalDurationMs\}<\/usage>`;\n)/;

const importOf = (file, tree) => [
  `import { clampSubagentChoice, launchLine } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { getModelEffortLevel, resolveSessionEffort } from "${specifier(file, fileWith(tree, "function getModelEffortLevel(", "agent/models/permission-effort-config.js"))}";`,
  `import { getPermissionLayerEffort } from "${specifier(file, fileWith(tree, "function getPermissionLayerEffort(", "agent/permissions/permission-mode.js"))}";`,
  `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
];

const toolFile = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
const engineFile = (tree) => fileWith(tree, "function createBackgroundedLocalAgentTask(", "meowcode-engine.js");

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
      ]) {
        if (!re.test(text)) throw new AnchorMissing(`${file}: ${what}`);
      }
      const [a, b] = launchSpan(text, file);
      let body = text.slice(a, b);
      for (const [re, what] of [
        [MODEL_RE, "the model resolution (isAvailableForkAgent ? \"inherit\", resolveSubagentModel)"], [EFFORT_RE, "the effective effort and the run config's agent definition"],
        [REMOTE_RE, "the launch mode (isRemoteLaunch)"], [CONTEXT_RE, "the tool use context"],
        [CALL_RE(BG_CREATOR), "the background task creation's model"], [CALL_RE(FG_CREATOR), "the foreground task creation's model"],
        [ASYNC_BG_RE, "the background launch result"], [ASYNC_FG_RE, "the backgrounded-later launch result"], [DONE_RE, "the completed result"],
      ]) {
        if (!re.test(body)) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
      }
      const resolved = MODEL_RE.exec(body)[5];
      const [, , effective, , , selected, runConfig] = EFFORT_RE.exec(body);
      const isRemote = REMOTE_RE.exec(body)[1];
      const tuc = CONTEXT_RE.exec(body)[1];
      body = body
        // 1. the model: clamp what upstream resolved; the forced model (env) is not ours to cap
        .replace(MODEL_RE, (m, i1, req, forkFlag, i2, res) => `${m}${i2}${MARK}
${i2}let meowCaps = readSubagentSettings();
${i2}let meowModelClamp = clampSubagentChoice({ model: ${res} }, { maxModel: env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || (isCoordinatorModeEnabled() && env.CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL) ? undefined : meowCaps.maxModel });
${i2}if (meowModelClamp.model !== ${res}) {
${i2}  ${res} = meowModelClamp.model;
${i2}  ${req} = meowModelClamp.model;
${i2}}
`)
        // 2. the effort, once the run config has resolved it, and the launch line
        .replace(EFFORT_RE, (m, i1, eff, forkFlag, i2) => `${m}${i2}${MARK}
${i2}let meowEffortIn = ${runConfig}?.subagentEffort ?? ${eff};
${i2}if (meowEffortIn === undefined && !${isRemote} && ${runConfig} === undefined) {
${i2}  // a fork gets no run config by default and inherits the session's effort: resolve it the way resolveSubagentRunConfig does
${i2}  meowEffortIn = getModelEffortLevel(${resolved}, resolveSessionEffort(${tuc}.getAppState(), ${resolved}), ${selected}.effort ?? getPermissionLayerEffort(${tuc}.permissionLayers));
${i2}}
${i2}let meowEffortClamp = getEffortLevelFromEnvironment() !== undefined ? { effort: meowEffortIn, notes: [] } : clampSubagentChoice({ effort: meowEffortIn }, { maxEffort: meowCaps.maxEffort });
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
${i2}let meowLaunchLine = launchLine({ model: ${resolved}, effort: meowEffort ?? "inherited", context: ${forkFlag} ? "fork" : "fresh", notes: [...meowModelClamp.notes, ...meowEffortClamp.notes] });
`)
        // 3. the task creators get the effort, as a property of their own call
        .replace(CALL_RE(BG_CREATOR), (m, ind) => `${m}${ind}  effort: meowEffort,\n`)
        .replace(CALL_RE(FG_CREATOR), (m, ind) => `${m}${ind}  effort: meowEffort,\n`)
        // 4. the line rides on the results
        .replace(ASYNC_BG_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`)
        .replace(ASYNC_FG_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`)
        .replace(DONE_RE, (m, i1, i2) => `${m}${i2}launchLine: meowLaunchLine,\n`);
      text = text.slice(0, a) + body + text.slice(b);
      text = text
        .replace(SCHEMA_DONE_RE, (m, i1) => `${m}${i1}launchLine: string2().optional(),\n`)
        .replace(SCHEMA_ASYNC_RE, (m, i1) => `${m}${i1}launchLine: string2().optional(),\n`)
        // 5. and are appended, on a line of their own, at the end of the text
        .replace(TEXT_ASYNC_RE, (m) => `${m}      if (result.launchLine) {\n        launchMessage += \`\\n\${result.launchLine}\`;\n      }\n`)
        .replace(TEXT_READONLY_RE, (m, head, nl) => `${head}result.launchLine ? [...formattedContent, {\n            type: "text",\n            text: result.launchLine\n          }] : formattedContent${nl}`)
        .replace(TEXT_FOOTER_RE, (m) => `${m}      if (result.launchLine) {\n        usageFooter += \`\\n\${result.launchLine}\`;\n      }\n`);
      tree.write(file, text);
    }
    for (const s of importOf(file, tree)) ensureImport(tree, file, s);

    const engine = engineFile(tree);
    let etext = tree.read(engine);
    if (!etext.includes(MARK_TASK)) {
      etext = patchCreator(etext, "createBackgroundedLocalAgentTask", engine, {
        destructure: /(\n  model,\n)/,
        assign: /(\n    )effort: selectedAgent\.effort,\n/,
      });
      etext = patchCreator(etext, "createForegroundLocalAgentTaskRecord", engine, {
        destructure: /(\n  model,\n)/,
        assign: /(\n    )effort: selectedAgent\.effort,\n/,
      });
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
    if (!/^ *let meowModelClamp = clampSubagentChoice\(\{ model: \w+ \}/m.test(text)) throw new AnchorMissing(`${file}: the model clamp is missing`);
    if (!/^ *let meowEffortClamp = [^\n]*clampSubagentChoice\(\{ effort: meowEffortIn \}/m.test(text)) throw new AnchorMissing(`${file}: the effort clamp is missing`);
    if ((text.match(/effort: meowEffort,\n/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the task effort is not passed to both task creators`);
    for (const name of [BG_CREATOR, FG_CREATOR]) {
      const call = CALL_BODY_RE(name).exec(text);
      if (!call || !new RegExp(`^${escapeRe(call[1])}  effort: meowEffort,$`, "m").test(call[2])) throw new AnchorMissing(`${file}: ${name}'s own call does not get the effort`);
    }
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
    if ((text.match(/launchLine\(/g) ?? []).length !== 1 || (text.match(/launchLine: meowLaunchLine/g) ?? []).length !== 3) throw new AnchorMissing(`${file}: the launch line is not built once and put on the three results`);
    if ((text.match(/result\.launchLine/g) ?? []).length < 6) throw new AnchorMissing(`${file}: the launch line is not appended on both result paths`);
    for (const s of importOf(file, tree)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    const engine = engineFile(tree);
    const etext = tree.read(engine);
    if ((etext.match(/effort: effort \?\? selectedAgent\.effort,/g) ?? []).length !== 2) throw new AnchorMissing(`${engine}: the task creators do not record the resolved effort`);
  },
};
