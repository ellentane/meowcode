// A subagent prompt is checked against the guide before anything launches, in the Agent tool's
// input validation (validateInput, which wrapTool forwards and the engine calls before the
// permission check, PreToolUse hooks and telemetry):
//   - `async validateInput(input, context)` is added to the object AgentTool.create() returns,
//     next to checkPermissions. checkSubagentPrompt (meow-subagent-lint.js) gets the prompt,
//     whether the launch asks for the conversation (`inherit_context`, or the `fork` type), the
//     model as the caller named it, the description, the "Subagent prompt check" mode (read at
//     call time) and the tool-use id, so a call that the engine validates twice counts once;
//     a failing prompt returns {result:false, message, errorCode}, which the engine turns into
//     an is_error tool result; nothing has launched, asked for permission or fired a hook;
//   - at the top of launchAgent the same check is asked again with the same id, which only reads
//     the verdict back (it does not touch the loop guard), so the advisory notes (in warn mode
//     the problems) go on the launch line after the clamp notes patch 52 puts there.
// Only Agent tool calls reach either place (AgentTool is the one caller of launchAgent); a
// Workflow script's agent() runs through workflow-execution-engine.js and is not checked.
// Every local the inserted code uses is captured from an anchor in the function it goes into.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: prompt check";
const MARK_VALIDATE = "// meowcode: prompt check in input validation";

// matched inside launchAgent
const MODEL_RE = /^( *)let (\w+) = (\w+)\.model;\n/m;
const DESC_RE = /^ *let \{\n *prompt(?:: (\w+))?,\n *description(?:: (\w+))?,\n/m;
const CONTEXT_RE = /^ *let \w+ = getEffectiveToolPermissionContext\((\w+)\);\n/m; // the tool use context
const PERMS_RE = /^( *)async checkPermissions\((\w+), (\w+)\) \{\n/m;
const LINE_RE = /(let meowLaunchLine = launchLine\(\{[^\n]*notes: \[\.\.\.meowModelClamp\.notes, \.\.\.meowEffortClamp\.notes)(\] \}\);\n)/;
const TEAM_LINE_RE = /(let meowTeamLaunchLine = launchLine\(\{[^\n]*notes: \[\.\.\.meowTeamNotes)(\] \}\);\n)/;

const MODULE_NAMES = ["normalizeAgentType", "FORK_AGENT_TYPE", "readSubagentSettings"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

// upstream's agent type normalizer, normalizeAgentType(type) (`return <s>(<type>).toLowerCase()
// .replace(/[\p{White_Space}\p{Pd}_]+/gu, "")`), found by that body: 2.1.337 moved it into a chunk
// under a minified name. Imported as normalizeAgentType unless the module binds that name already.
const NORMALIZE_RE = /^function ([\w$]+)\(([\w$]+)\) \{\n  return [\w$]+\(\2\)\.toLowerCase\(\)\.replace\(\/\[\\p\{White_Space\}\\p\{Pd\}_\]\+\/gu, ""\);\n\}\n/gm;
function normalizerImport(tree, file) {
  if (moduleBound(tree.read(file), "normalizeAgentType")) return [];
  const hits = tree.grepFiles("[\\p{White_Space}\\p{Pd}_]+/gu").flatMap((f) => [...tree.read(f).matchAll(NORMALIZE_RE)]
    .filter((m) => new RegExp(`^export \\{[^}]*(?<![\\w$])${m[1].replace(/\$/g, "\\$")}(?![\\w$])[^}]*\\}`, "m").test(tree.read(f))).map((m) => [f, m[1]]));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} modules export the agent type normalizer (normalizeAgentType: ...toLowerCase().replace(/[\\p{White_Space}\\p{Pd}_]+/gu, "")), not one`);
  const [[at, name]] = hits;
  return [`import { ${name === "normalizeAgentType" ? name : `${name} as normalizeAgentType`} } from "${specifier(file, at)}";`];
}

const importOf = (file, tree) => [
  `import { checkSubagentPrompt } from "${specifier(file, "meow-subagent-lint.js")}";`,
  `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
  ...normalizerImport(tree, file),
];
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");

// [start, end) of launchAgent
function launchSpan(text, file) {
  const start = text.indexOf("async function launchAgent(");
  const end = start < 0 ? -1 : text.indexOf("\n}\n", start);
  if (end < 0) throw new AnchorMissing(`${file}: function launchAgent`);
  return [start, end + 3];
}

export default {
  id: "subagent-lint",
  description: "a subagent prompt that breaks the guide is sent back to the model before anything launches; the advisory notes ride on the launch line",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      for (const s of importOf(file, tree)) ensureImport(tree, file, s);
      text = tree.read(file);
      const [a, b] = launchSpan(text, file);
      let body = text.slice(a, b);
      const model = MODEL_RE.exec(body);
      const desc = DESC_RE.exec(body);
      if (!model) throw new AnchorMissing(`${file}: launchAgent's \`let model = <input>.model\``);
      if (!desc) throw new AnchorMissing(`${file}: launchAgent's prompt and description`);
      const ctx = CONTEXT_RE.exec(body);
      if (!ctx) throw new AnchorMissing(`${file}: launchAgent's tool use context (getEffectiveToolPermissionContext(...))`);
      const tuc = ctx[1];
      if (!LINE_RE.test(body)) throw new AnchorMissing(`${file}: the launch line`);
      if (!TEAM_LINE_RE.test(body)) throw new AnchorMissing(`${file}: the teammate launch line`);
      for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
      const [, i, , inputVar] = model;
      // the same question, asked the same way in both places
      const ask = (ind, inp, id) => `checkSubagentPrompt({
${ind}  callId: ${id},
${ind}  prompt: ${inp}.prompt,
${ind}  inheritContext: ${inp}.inherit_context === true || ${inp}.subagent_type !== undefined && normalizeAgentType(${inp}.subagent_type) === FORK_AGENT_TYPE,
${ind}  model: ${inp}.model,
${ind}  description: ${inp}.description,
${ind}  mode: readSubagentSettings().promptCheck
${ind}})`;
      body = body.replace(MODEL_RE, (m) => `${m}${i}${MARK}
${i}// the verdict validateInput already reached for this call; read back for its notes
${i}let meowPromptCheck = ${ask(i, inputVar, `${tuc}.toolUseId ?? JSON.stringify(${inputVar})`)};
`).replace(LINE_RE, (m, head, tail) => `${head}, ...meowPromptCheck.notes${tail}`)
        .replace(TEAM_LINE_RE, (m, head, tail) => `${head}, ...meowPromptCheck.notes${tail}`);
      tree.write(file, text.slice(0, a) + body + text.slice(b));
      text = tree.read(file);
      const perms = PERMS_RE.exec(text);
      if (!perms) throw new AnchorMissing(`${file}: the Agent tool's checkPermissions`);
      const [pm, pi, inVar, ctxVar] = perms;
      text = text.replace(PERMS_RE, () => `${pi}${MARK_VALIDATE}
${pi}async validateInput(${inVar}, ${ctxVar}) {
${pi}  let meowPromptCheck = ${ask(pi + "  ", inVar, `${ctxVar}?.toolUseId ?? JSON.stringify(${inVar})`)};
${pi}  if (!meowPromptCheck.ok) {
${pi}    return {
${pi}      result: false,
${pi}      message: meowPromptCheck.message,
${pi}      errorCode: 1
${pi}    };
${pi}  }
${pi}  return {
${pi}    result: true
${pi}  };
${pi}},
${pm}`);
      tree.write(file, text);
    }
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const [a, b] = launchSpan(text, file);
    const body = text.slice(a, b);
    if ((text.match(/checkSubagentPrompt\(/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the prompt check is not asked in validateInput and launchAgent`);
    if (!/async validateInput\((\w+), (\w+)\) \{\n *let meowPromptCheck = checkSubagentPrompt\(\{\n *callId: \2\?\.toolUseId \?\? JSON\.stringify\(\1\),/.test(text)) throw new AnchorMissing(`${file}: validateInput does not run the check with the tool-use id`);
    if (!/if \(!meowPromptCheck\.ok\) \{\n *return \{\n *result: false,\n *message: meowPromptCheck\.message,\n *errorCode: 1/.test(text)) throw new AnchorMissing(`${file}: a failing check does not fail validation`);
    if (text.indexOf("async validateInput(") > text.indexOf("async checkPermissions(")) throw new AnchorMissing(`${file}: validateInput is not next to checkPermissions`);
    if (/throw new AgentPreconditionError\(meowPromptCheck/.test(body)) throw new AnchorMissing(`${file}: launchAgent still throws the check's message`);
    const tuc = CONTEXT_RE.exec(body)?.[1];
    if (!tuc || !new RegExp(`callId: ${tuc}\\.toolUseId \\?\\? JSON\\.stringify\\(\\w+\\),`).test(body)) throw new AnchorMissing(`${file}: launchAgent does not read the verdict back by the tool-use id`);
    if (!/\.\.\.meowTeamNotes, \.\.\.meowPromptCheck\.notes\]/.test(body)) throw new AnchorMissing(`${file}: the notes are not on the teammate launch line`);
    if (!/\.\.\.meowEffortClamp\.notes, \.\.\.meowPromptCheck\.notes\]/.test(body)) throw new AnchorMissing(`${file}: the notes are not on the launch line`);
    if (body.indexOf("meowPromptCheck = ") > body.indexOf("launchStartedAt")) throw new AnchorMissing(`${file}: the notes are read after launch has started`);
    for (const s of importOf(file, tree)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
  },
};
