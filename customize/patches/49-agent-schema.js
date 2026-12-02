// The Agent tool's input schema: an `inherit_context` flag, an effort enum without `max`, and the
// model and effort descriptions from customize/added/src/meow-subagent-guide.js. Edits, all in
// the agent tool's schema (the shared effort constant /effort uses for the main session is left
// alone; only this schema stops using it):
//   - `inherit_context?: boolean` right after `subagent_type`;
//   - `model` (its model list inline or a constant) also takes the foreign aliases the session
//     offers (agentModelEnum: `gpt` while GPT subagents are allowed) and is described by
//     agentModelParamText(); `effort` by EFFORT_PARAM_TEXT (the old "Set this ONLY when the
//     user ..." text, the coordinator variant and the fork note go). The schema is built once,
//     lazily, so the offering it reads is the session's;
//   - `effort` takes EFFORTS (low, medium, high, xhigh); the relative variant takes
//     `lower`/`higher` plus the same list.
// Found by upstream's own describe texts; lines are matched whole so the text inside can change.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent context, model and effort";
const INHERIT = 'inherit_context: boolean2().optional().describe("Start the agent with this conversation. See Choosing a subagent."),';

const SUBAGENT_RE = /^( *)subagent_type: string2\(\)\.optional\(\)\.describe\("The type of specialized agent to use for this task"\),\n/m;
const MODEL_RE = /^( *)model: enumSchema\(([^\n]*?)\)\.optional\(\)\.describe\(`Optional model override for this agent\.[^\n]*\n/m;
const EFFORT_RE = /^( *)effort: enumSchema\(EFFORT_LEVELS\)\.optional\(\)\.describe\("Reasoning effort for this agent\. Set this ONLY when[^\n]*\n/m;
const RELATIVE_RE = /effort: enumSchema\(\[\.\.\.RELATIVE_EFFORT_LEVELS, \.\.\.EFFORT_LEVELS\]\)\.optional\(\)\.describe\('Reasoning effort for this agent\. "lower" or "higher"[^\n]*\)\n/;

const MODEL_TO = "describe(agentModelParamText())";
const imports = (file) => [
  `import { EFFORTS, EFFORT_PARAM_TEXT } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { agentModelEnum } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { agentModelParamText } from "${specifier(file, "meow-subagent-guide.js")}";`,
];
const target = (tree) => fileWith(tree, "isolation: enumSchema([\"worktree\", \"remote\"])", "agent/tools/agent-tool.js");

export default {
  id: "agent-schema",
  description: "Agent tool: inherit_context input, effort without max, model and effort described by the subagent guide",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      for (const [re, what] of [[SUBAGENT_RE, "subagent_type"], [MODEL_RE, "model"], [EFFORT_RE, "effort"], [RELATIVE_RE, "relative effort"]]) {
        if (!re.test(text)) throw new AnchorMissing(`${file}: the ${what} input of the Agent schema`);
      }
      text = text
        .replace(SUBAGENT_RE, (m, ind) => `${m}${ind}${MARK}\n${ind}${INHERIT}\n`)
        .replace(MODEL_RE, (m, ind, list) => `${ind}model: enumSchema([...${list}, ...agentModelEnum()]).optional().${MODEL_TO},\n`)
        .replace(EFFORT_RE, (m, ind) => `${ind}effort: enumSchema(EFFORTS).optional().describe(EFFORT_PARAM_TEXT),\n`)
        .replace(RELATIVE_RE, "effort: enumSchema([...RELATIVE_EFFORT_LEVELS, ...EFFORTS]).optional().describe(EFFORT_PARAM_TEXT)\n");
      tree.write(file, text);
    }
    for (const statement of imports(file)) ensureImport(tree, file, statement);
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (text.includes("Set this ONLY when the user")) throw new AnchorMissing(`${file}: the old effort description is still there`);
    if (text.includes("Optional model override for this agent")) throw new AnchorMissing(`${file}: the old model description is still there`);
    for (const s of [INHERIT, "effort: enumSchema(EFFORTS).optional().describe(EFFORT_PARAM_TEXT)", "enumSchema([...RELATIVE_EFFORT_LEVELS, ...EFFORTS])", ...imports(file)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (!/model: enumSchema\(\[\.\.\.[^\n]*?, \.\.\.agentModelEnum\(\)\]\)\.optional\(\)\.describe\(agentModelParamText\(\)\)/.test(text)) throw new AnchorMissing(`${file}: missing model: enumSchema([...<list>, ...agentModelEnum()]).optional().describe(agentModelParamText())`);
    if (text.includes("describe(MODEL_PARAM_TEXT)") || /\bMODEL_PARAM_TEXT\b/.test(text)) throw new AnchorMissing(`${file}: the Agent schema still uses MODEL_PARAM_TEXT`);
    if (text.includes("...EFFORT_LEVELS]")) throw new AnchorMissing(`${file}: the relative effort enum still takes the shared list`);
  },
};

