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
// The zod builders are the ones the schema already calls, read from its own fields (string from
// `subagent_type`, enum from `isolation`, boolean from `run_in_background`): 2.1.337 builds it with
// a second zod copy whose exports are minified.
import { fileWith, specifier, ensureImport, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent context, model and effort";
const INHERIT = (z) => `inherit_context: ${z.boolean}().optional().describe("Start the agent with this conversation. See Choosing a subagent."),`;

const SUBAGENT_DESCRIBE = '"The type of specialized agent to use for this task"';
const SUBAGENT_RE = /^( *)subagent_type: [\w$]+\(\)\.optional\(\)\.describe\("The type of specialized agent to use for this task"\),\n/m;
const MODEL_RE = /^( *)model: [\w$]+\(([^\n]*?)\)\.optional\(\)\.describe\(`Optional model override for this agent\.[^\n]*\n/m;
const EFFORT_RE = /^( *)effort: [\w$]+\(EFFORT_LEVELS\)\.optional\(\)\.describe\("Reasoning effort for this agent\. Set this ONLY when[^\n]*\n/m;
const RELATIVE_RE = /effort: ([\w$]+)\(\[\.\.\.RELATIVE_EFFORT_LEVELS, \.\.\.EFFORT_LEVELS\]\)\.optional\(\)\.describe\('Reasoning effort for this agent\. "lower" or "higher"[^\n]*\)\n/;

// the zod builders the schema calls, by the fields that use them
function zodOf(text, file) {
  const read = (re, what) => {
    const m = re.exec(text);
    if (!m) throw new AnchorMissing(`${file}: the Agent schema's ${what}`);
    return m[1];
  };
  return {
    string: read(/subagent_type: ([\w$]+)\(\)\.optional\(\)\.describe\("The type of specialized agent/, "subagent_type input (its string builder)"),
    enum: read(/isolation: ([\w$]+)\(\["worktree", "remote"\]\)\.optional\(\)\.describe\(/, "isolation input (its enum builder)"),
    boolean: read(/run_in_background: ([\w$]+)\(\)\.optional\(\)\.describe\(/, "run_in_background input (its boolean builder)"),
  };
}

const MODEL_TO = "describe(agentModelParamText())";
const imports = (file) => [
  `import { EFFORTS, EFFORT_PARAM_TEXT } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { agentModelEnum } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { agentModelParamText } from "${specifier(file, "meow-subagent-guide.js")}";`,
];
const target = (tree) => fileWith(tree, SUBAGENT_DESCRIBE, "agent/tools/agent-tool.js");

export default {
  id: "agent-schema",
  description: "Agent tool: inherit_context input, effort without max, model and effort described by the subagent guide",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      const z = zodOf(text, file);
      for (const [re, what] of [[SUBAGENT_RE, "subagent_type"], [MODEL_RE, "model"], [EFFORT_RE, "effort"], [RELATIVE_RE, "relative effort"]]) {
        if (!re.test(text)) throw new AnchorMissing(`${file}: the ${what} input of the Agent schema`);
      }
      text = text
        .replace(SUBAGENT_RE, (m, ind) => `${m}${ind}${MARK}\n${ind}${INHERIT(z)}\n`)
        .replace(MODEL_RE, (m, ind, list) => `${ind}model: ${z.enum}([...${list}, ...agentModelEnum()]).optional().${MODEL_TO},\n`)
        .replace(EFFORT_RE, (m, ind) => `${ind}effort: ${z.enum}(EFFORTS).optional().describe(EFFORT_PARAM_TEXT),\n`)
        .replace(RELATIVE_RE, (m, en) => `effort: ${en}([...RELATIVE_EFFORT_LEVELS, ...EFFORTS]).optional().describe(EFFORT_PARAM_TEXT)\n`);
      tree.write(file, text);
    }
    for (const statement of imports(file)) ensureImport(tree, file, statement);
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const z = zodOf(text, file);
    if (text.includes("Set this ONLY when the user")) throw new AnchorMissing(`${file}: the old effort description is still there`);
    if (text.includes("Optional model override for this agent")) throw new AnchorMissing(`${file}: the old model description is still there`);
    for (const s of [INHERIT(z), `effort: ${z.enum}(EFFORTS).optional().describe(EFFORT_PARAM_TEXT)`, "([...RELATIVE_EFFORT_LEVELS, ...EFFORTS]).optional().describe(EFFORT_PARAM_TEXT)", ...imports(file)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (!new RegExp(`model: ${escapeRe(z.enum)}\\(\\[\\.\\.\\.[^\\n]*?, \\.\\.\\.agentModelEnum\\(\\)\\]\\)\\.optional\\(\\)\\.describe\\(agentModelParamText\\(\\)\\)`).test(text)) throw new AnchorMissing(`${file}: missing model: <enum>([...<list>, ...agentModelEnum()]).optional().describe(agentModelParamText())`);
    if (text.includes("describe(MODEL_PARAM_TEXT)") || /\bMODEL_PARAM_TEXT\b/.test(text)) throw new AnchorMissing(`${file}: the Agent schema still uses MODEL_PARAM_TEXT`);
    if (text.includes("...EFFORT_LEVELS]")) throw new AnchorMissing(`${file}: the relative effort enum still takes the shared list`);
  },
};

