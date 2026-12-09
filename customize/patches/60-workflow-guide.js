// The workflow-authoring skill's reference (what the skill loads, and what the Workflow tool's own
// description carries when the skill is not offered) ends with the subagent guide's model and
// effort sections (MODEL_EFFORT_GUIDE_TEXT, meow-subagent-guide.js) under
// "## Choosing model and effort per agent", so scripts choose per phase, for example a Haiku sweep
// and an Opus verifier (spec §5). The reference is code, not a bundled asset: the skill's prompt
// is a function returning the text of another one, a template literal (or, from 2.1.337, handing
// it on to the one that builds it from its arguments); the section is
// interpolated at its end, so the text itself stays in the added file (it is not ASCII, and the
// reference's module is one Bun reads as Latin-1).
// Found from the skill's description ("Reference for writing a ${WORKFLOW} tool script (script API
// and gotchas, ...)"), through the functions its prompt calls, each named by the code it is in.
import { fileWith, specifier, ensureImport, functionContaining, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "## Choosing model and effort per agent";
const SKILL = "tool script (script API and gotchas, resume, quality patterns, worked examples)";
const PROMPT_RE = /async getPromptForCommand\(\) \{\n *return (\w+)\(\);\n/;
const CONTENT_RE = (name) => new RegExp(`function ${escapeRe(name)}\\(\\) \\{\\n *return \\[\\{\\n *type: "text",\\n *text: (\\w+)\\(\\)\\n`);
const importOf = (file) => `import { MODEL_EFFORT_GUIDE_TEXT } from "${specifier(file, "meow-subagent-guide.js")}";`;

// the reference function: its file and the index of the backtick that closes its text
async function reference(tree) {
  const skill = fileWith(tree, SKILL, "skills/workflow/workflow-authoring-skill.js");
  const stext = tree.read(skill);
  const prompt = PROMPT_RE.exec(stext);
  const content = prompt && CONTENT_RE(prompt[1]).exec(stext);
  if (!content) throw new AnchorMissing(`${skill}: the skill's prompt (getPromptForCommand -> [{ type: "text", text: <reference>() }])`);
  let name = content[1];
  let file = fileWith(tree, `function ${name}() {`, "agent/workflows/workflow-guidance.js");
  let fn = await functionContaining(tree, `function ${name}() {`);
  if (fn.file !== file || fn.name !== name) throw new AnchorMissing(`${file}: function ${name}`);
  let text = tree.read(file);
  let body = text.slice(fn.bodyStart, fn.bodyEnd);
  // (from 2.1.337 the reference function hands its text on: `return <reference>(<args>);`)
  const handed = /^\s*return ([\w$]+)\([^\n]*\);\s*$/.exec(body);
  if (handed) {
    name = handed[1];
    file = fileWith(tree, `function ${name}(`, file);
    fn = await functionContaining(tree, `function ${name}(`);
    if (fn.file !== file || fn.name !== name) throw new AnchorMissing(`${file}: function ${name}`);
    text = tree.read(file);
    body = text.slice(fn.bodyStart, fn.bodyEnd);
  }
  const ret = /\n *return `# /.exec(body);
  const close = body.lastIndexOf("`;\n");
  if (!ret || close < ret.index) throw new AnchorMissing(`${file}: ${name} does not return its text as one template literal`);
  return { file, name, text, close: fn.bodyStart + close };
}

export default {
  id: "workflow-guide",
  description: "the workflow-authoring reference ends with the subagent guide's model and effort sections",
  async apply(tree) {
    const ref = await reference(tree);
    if (!ref.text.slice(0, ref.close).endsWith("${MODEL_EFFORT_GUIDE_TEXT}")) {
      tree.write(ref.file, `${ref.text.slice(0, ref.close)}\n\n${MARK}\n\n\${MODEL_EFFORT_GUIDE_TEXT}${ref.text.slice(ref.close)}`);
    }
    ensureImport(tree, ref.file, importOf(ref.file));
  },
  async assert(tree) {
    const ref = await reference(tree);
    if (!ref.text.slice(0, ref.close).endsWith(`\n\n${MARK}\n\n\${MODEL_EFFORT_GUIDE_TEXT}`)) throw new AnchorMissing(`${ref.file}: ${ref.name} does not end with the model and effort guide`);
    if (ref.text.split(MARK).length !== 2) throw new AnchorMissing(`${ref.file}: the model and effort heading is there more than once`);
    if (!ref.text.includes(importOf(ref.file))) throw new AnchorMissing(`${ref.file}: missing ${importOf(ref.file)}`);
  },
};
