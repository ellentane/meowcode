// A subagent prompt is checked against the guide before anything launches. At the top of
// launchAgent (agent tool), before any spawn, task or telemetry:
//   - checkSubagentPrompt (meow-subagent-lint.js) gets the prompt, whether the launch asks for the
//     conversation (`inherit_context`, or the `fork` type), the model as the caller named it, the
//     description, and the "Subagent prompt check" mode, read at call time;
//   - a failing prompt throws AgentPreconditionError carrying the message, which is how the tool
//     already turns a precondition into a tool error the model sees (the tool has no
//     validateInput hook); nothing has launched;
//   - the notes (advisory, or in warn mode the problems) go on the launch line, after the
//     clamp notes patch 52 puts there.
// Only Agent tool calls reach launchAgent (AgentTool.call is its one caller); a Workflow script's
// agent() runs through workflow-execution-engine.js and is not checked.
// Every launchAgent local the inserted code uses is captured from an anchor in that function.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: prompt check";

// all matched inside launchAgent
const INPUT_RE = /^ *let \{\n *subagent_type: (\w+),\n(?: *[\w$]+(?:: [\w$]+)?,\n)*? *[\w$]+(?:: [\w$]+)?\n *\} = (\w+);\n/m;
const MODEL_RE = /^( *)let (\w+) = (\w+)\.model;\n/m;
const DESC_RE = /^ *let \{\n *prompt(?:: (\w+))?,\n *description(?:: (\w+))?,\n/m;
const LINE_RE = /(let meowLaunchLine = launchLine\(\{[^\n]*notes: \[\.\.\.meowModelClamp\.notes, \.\.\.meowEffortClamp\.notes)(\] \}\);\n)/;

const MODULE_NAMES = ["normalizeAgentType", "FORK_AGENT_TYPE", "AgentPreconditionError", "readSubagentSettings"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

const importOf = (file) => [
  `import { checkSubagentPrompt } from "${specifier(file, "meow-subagent-lint.js")}";`,
  `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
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
      for (const s of importOf(file)) ensureImport(tree, file, s);
      text = tree.read(file);
      const [a, b] = launchSpan(text, file);
      let body = text.slice(a, b);
      const input = INPUT_RE.exec(body);
      const model = MODEL_RE.exec(body);
      const desc = DESC_RE.exec(body);
      if (!input) throw new AnchorMissing(`${file}: launchAgent's input destructuring (subagent_type)`);
      if (!model) throw new AnchorMissing(`${file}: launchAgent's \`let model = <input>.model\``);
      if (!desc) throw new AnchorMissing(`${file}: launchAgent's prompt and description`);
      if (!LINE_RE.test(body)) throw new AnchorMissing(`${file}: the launch line`);
      for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
      const [, i, , inputVar] = model;
      const [, subagentType] = input;
      body = body.replace(MODEL_RE, (m) => `${m}${i}${MARK}
${i}let meowPromptCheck = checkSubagentPrompt({
${i}  prompt: ${inputVar}.prompt,
${i}  inheritContext: ${inputVar}.inherit_context === true || ${subagentType} !== undefined && normalizeAgentType(${subagentType}) === FORK_AGENT_TYPE,
${i}  model: ${inputVar}.model,
${i}  description: ${inputVar}.description,
${i}  mode: readSubagentSettings().promptCheck
${i}});
${i}if (!meowPromptCheck.ok) {
${i}  throw new AgentPreconditionError(meowPromptCheck.message);
${i}}
`).replace(LINE_RE, (m, head, tail) => `${head}, ...meowPromptCheck.notes${tail}`);
      tree.write(file, text.slice(0, a) + body + text.slice(b));
    }
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const [a, b] = launchSpan(text, file);
    const body = text.slice(a, b);
    if ((body.match(/checkSubagentPrompt\(/g) ?? []).length !== 1) throw new AnchorMissing(`${file}: the prompt check is not run once in launchAgent`);
    if (!/if \(!meowPromptCheck\.ok\) \{\n *throw new AgentPreconditionError\(meowPromptCheck\.message\);/.test(body)) throw new AnchorMissing(`${file}: a failing check does not throw`);
    if (!/\.\.\.meowEffortClamp\.notes, \.\.\.meowPromptCheck\.notes\]/.test(body)) throw new AnchorMissing(`${file}: the notes are not on the launch line`);
    if (body.indexOf("meowPromptCheck = ") > body.indexOf("launchStartedAt")) throw new AnchorMissing(`${file}: the check runs after launch has started`);
    for (const s of importOf(file)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
  },
};
