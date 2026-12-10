// The subagent guide in the Agent tool's description. buildAgentToolDescription builds the
// description's opening (the tool summary and the pointer to the agent list); agentGuideText()
// (customize/added/src/meow-subagent-guide.js: the guide, with the GPT entry while the session
// offers it) goes right after it, ahead of the rest. The
// sentence steering the model to "lower" and "higher" effort for parallel work goes: the guide
// names the levels now. The sentences saying that any agent but a fork starts with none of your
// context are made true again: `inherit_context` gives any agent the conversation. Anchored on
// the "When to fork" heading that function builds, on the statement that assembles the opening,
// and on the literal sentences rewritten (each found exactly once).
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent guide";
const NOTE_RE = /let parallelEffortNote = isSnappyPelicanEnabled\(\) \? '[^\n]*' : "";/;
const NOTE_TO = `let parallelEffortNote = ""; ${MARK}: no relative-effort advice`;
// the statement that assembles the opening (one template since 2.1.328, before it a lean-rewrite
// conditional) ends with the `${subagentBudgetNote}` tail, right before the coordinator's return
// the two other places that advise `effort: "lower"` behind the same flag (a conditional that yields "");
// the second, in the lean delegation guidance, is gone from 2.1.310 on and is removed only where it is left
const COST_RE = /isSnappyPelicanEnabled\(\) \? ' Several at once is also where `effort: "lower"` pays[^\n]*?' : ""/;
const DELEGATE_RE = /\$\{isSnappyPelicanEnabled\(\) \? ' \(fan-out is where the tokens add up, so give each independent lookup[^\n]*?' : ""\}/;
const OPENING_RE = /(  let agentToolDescription = [\s\S]*?\n\$\{subagentBudgetNote\}`\}`;\n)(  if \(isCoordinator\) \{)/;

// [upstream's words, what they become]; each must occur exactly once. TOOL stands for the local
// that holds the Agent tool's name, read from the sentence that says an agent cannot be continued.
const FRESH = [
  ['"Any agent other than a fork starts with zero context. "', '"Any agent other than a fork starts with zero context unless you set `inherit_context`. "'],
  ['"any other type \\u2014 or omitting it \\u2014 starts a fresh agent (general-purpose by default)."', '"any other type \\u2014 or omitting it \\u2014 starts a fresh agent (general-purpose by default) unless you set `inherit_context`."'],
  ["`any other type starts a fresh agent. ${agentTypeRequirement}`", "`any other type starts a fresh agent unless you set \\`inherit_context\\`. ${agentTypeRequirement}`"],
  ["`A previously spawned agent cannot be continued from here; every ${TOOL} call starts fresh`", "`A previously spawned agent cannot be continued from here; every ${TOOL} call starts a new agent, without your conversation unless you set \\`inherit_context\\``"],
  ["a new ${TOOL} call starts fresh` : freshAgentOnlyNote}", "a new ${TOOL} call starts a new agent, without your conversation unless you set \\`inherit_context\\`` : freshAgentOnlyNote}"],
  [`' (except subagent_type: "fork")' : ""}, so the prompt must be self-contained.`, `' (except subagent_type: "fork")' : ""}, so unless you set \\\`inherit_context\\\` the prompt must be self-contained.`],
];
// the local's name changes with upstream's naming (AGENT_TOOL_NAME, then AGENT_TOOL_NAME2 in 2.1.337)
const TOOL_RE = /`A previously spawned agent cannot be continued from here; every \$\{([\w$]+)\} call starts (?:fresh|a new agent, without your conversation)/g;
function freshPairs(file, text) {
  const names = new Set([...text.matchAll(TOOL_RE)].map((m) => m[1]));
  if (names.size !== 1) throw new AnchorMissing(`${file}: ${names.size} names for the Agent tool in the sentence saying an agent cannot be continued`);
  const [name] = names;
  return FRESH.map((pair) => pair.map((s) => s.replaceAll("${TOOL}", () => `\${${name}}`)));
}
const count = (text, s) => text.split(s).length - 1;

const importOf = (file) => `import { agentGuideText } from "${specifier(file, "meow-subagent-guide.js")}";`;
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
      if (!COST_RE.test(text)) throw new AnchorMissing(`${file}: the "lower" effort advice in the delegation guidance`);
      const fresh = freshPairs(file, text);
      for (const [from] of fresh) if (count(text, from) !== 1) throw new AnchorMissing(`${file}: ${count(text, from)} times: ${from}`);
      text = text.replace(NOTE_RE, NOTE_TO).replace(COST_RE, `""`).replace(DELEGATE_RE, "");
      for (const [from, to] of fresh) text = text.replace(from, () => to);
      const m2 = OPENING_RE.exec(text);
      const at = m2.index + m2[1].length;
      text = text.slice(0, at) + `  agentToolDescription += "\\n\\n" + agentGuideText(); ${MARK}\n` + text.slice(at);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (COST_RE.test(text) || DELEGATE_RE.test(text) || text.includes("give each independent lookup") || text.includes("if you have decomposed to independent lookups")) throw new AnchorMissing(`${file}: relative-effort advice is still there`);
    if (NOTE_RE.test(text) || text.includes("When you fan work out in parallel, give each independent lookup")) throw new AnchorMissing(`${file}: the relative-effort sentence is still there`);
    if (!/agentToolDescription \+= "\\n\\n" \+ agentGuideText\(\);/.test(text)) throw new AnchorMissing(`${file}: the guide is not added to the description`);
    if (/\bGUIDE_TEXT\b/.test(text)) throw new AnchorMissing(`${file}: GUIDE_TEXT is still used`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: guide import missing`);
    for (const [from, to] of freshPairs(file, text)) if (count(text, from) !== 0 || count(text, to) !== 1) throw new AnchorMissing(`${file}: the description still says a non-fork agent has no context: ${from}`);
  },
};
