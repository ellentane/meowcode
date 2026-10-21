// The subagent guide in the Agent tool's description. buildAgentToolDescription builds the
// description's opening (the tool summary and the pointer to the agent list); GUIDE_TEXT
// (customize/added/src/meow-subagent-guide.js) goes right after it, ahead of the rest. The
// sentence steering the model to "lower" and "higher" effort for parallel work goes: the guide
// names the levels now. Anchored on the "When to fork" heading that function builds and on the
// statement that assembles the opening.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent guide";
const NOTE_RE = /let parallelEffortNote = isSnappyPelicanEnabled\(\) \? '[^\n]*' : "";/;
const NOTE_TO = `let parallelEffortNote = ""; ${MARK}: no relative-effort advice`;
// the statement that assembles the opening ends with the `${subagentBudgetNote}` tail
// the two other places that advise `effort: "lower"` behind the same flag (a conditional that yields "")
const COST_RE = /isSnappyPelicanEnabled\(\) \? ' Several at once is also where `effort: "lower"` pays[^\n]*?' : ""/;
const DELEGATE_RE = /\$\{isSnappyPelicanEnabled\(\) \? ' \(fan-out is where the tokens add up, so give each independent lookup[^\n]*?' : ""\}/;
const OPENING_RE = /(  let agentToolDescription = leanRewriteEnabled \?[\s\S]*?\n\$\{subagentBudgetNote\}`\}`;\n)(  if \(isCoordinator\) \{)/;

const importOf = (file) => `import { GUIDE_TEXT } from "${specifier(file, "meow-subagent-guide.js")}";`;
const target = (tree) => fileWith(tree, "## When to fork", "meowcode-engine.js");

export default {
  id: "agent-guide",
  description: "Agent tool description carries the subagent guide; relative-effort advice removed",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      if (!NOTE_RE.test(text)) throw new AnchorMissing(`${file}: the relative-effort sentence in buildAgentToolDescription`);
      const m = OPENING_RE.exec(text);
      if (!m) throw new AnchorMissing(`${file}: the statement that builds the Agent tool description's opening`);
      if (!COST_RE.test(text) || !DELEGATE_RE.test(text)) throw new AnchorMissing(`${file}: the "lower" effort advice in the delegation guidance`);
      text = text.replace(NOTE_RE, NOTE_TO).replace(COST_RE, `""`).replace(DELEGATE_RE, "");
      const m2 = OPENING_RE.exec(text);
      const at = m2.index + m2[1].length;
      text = text.slice(0, at) + `  agentToolDescription += "\\n\\n" + GUIDE_TEXT; ${MARK}\n` + text.slice(at);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (COST_RE.test(text) || DELEGATE_RE.test(text) || text.includes("give each independent lookup") || text.includes("if you have decomposed to independent lookups")) throw new AnchorMissing(`${file}: relative-effort advice is still there`);
    if (NOTE_RE.test(text) || text.includes("When you fan work out in parallel, give each independent lookup")) throw new AnchorMissing(`${file}: the relative-effort sentence is still there`);
    if (!/agentToolDescription \+= "\\n\\n" \+ GUIDE_TEXT;/.test(text)) throw new AnchorMissing(`${file}: the guide is not added to the description`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: guide import missing`);
  },
};
