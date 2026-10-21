// A running local subagent's footer row shows its model, its effort and its purpose instead of
// its live activity (TaskRow, ui/screens/main-session.js):
//   ○ Explore  Opus 5.5 ◐ medium  Map Agent tool internals      1m 55s · ↓ 161.7k tokens
//   - the text after the agent type is the task's `description` (collapsed to one line), not
//     `progress.summary`, for local_agent tasks only (teammate, remote and workflow rows keep
//     upstream's text);
//   - a segment in the subtle (dim) colour sits between the agent type and that text: the model's
//     display name (getModelName, an alias without one is capitalised), the effort icon and the
//     level, from `task.model` and `task.effort` (patch 52 records the clamped values). No effort
//     shows the model only. The segment is a box that does not shrink and the description box
//     truncates, so a narrow terminal cuts the description first.
// Every upstream local the inserted code uses is captured from TaskRow's own text; the module-level
// names (getModelName, getEffortIcon, collapseWhitespace) are checked to be bound at module level.
import { specifier, ensureImport, functionContaining, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: model, effort and purpose";
const MODULE_NAMES = ["getModelName", "getEffortIcon", "collapseWhitespace"];
const SUMMARY_RE = /^( *)summaryText = (collapseWhitespace\(task\.progress\?\.summary \?\? ""\)) \|\| (collapseWhitespace\(task\.description\));\n/m;
const TASK_RE = /^ *let \{\n *task(?:: (\w+))?,\n/m;
// the description box: its box and text components, dim and bold flags
const DESC_RE = /^( *)let (\w+);\n *if \([^\n]*\) \{\n *\2 = jsx\((\w+), \{\n *flexGrow: 1,\n *width: 0,\n *paddingLeft: 2,\n *children: jsx\((\w+), \{\n *dimColor: (\w+),\n *bold: (\w+),/m;
const LET_RE = /^( *)let taskRowElement;\n/m;
const ROW_RE = /^( *)taskRowElement = jsxs\(\w+, \{\n( *)onClick: \w+,\n *onMouseEnter: \w+,\n *onMouseLeave: \w+,\n *children: \[(\w+), (\w+), (\w+), (\w+)\]\n/m;
const ROW_CHILDREN = /children: \[(\w+), (\w+), meowFooterModelBox, (\w+), (\w+)\]/;

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const find = (tree) => functionContaining(tree, 'task.progress?.summary ?? ""');
const importOf = (file) => `import { footerModelEffort } from "${specifier(file, "meow-subagent-footer.js")}";`;

export default {
  id: "agent-footer-row",
  description: "a local subagent's footer row shows its model, effort and description (purpose) instead of its live activity",
  async apply(tree) {
    const fn = await find(tree);
    const text = tree.read(fn.file);
    let body = text.slice(fn.start, fn.end);
    if (!body.includes(MARK)) {
      const summary = SUMMARY_RE.exec(body);
      const task = TASK_RE.exec(body);
      const desc = DESC_RE.exec(body);
      const row = ROW_RE.exec(body);
      const declare = LET_RE.exec(body);
      for (const [m, what] of [[summary, "the summary text (progress?.summary, description)"], [task, "the task prop"], [desc, "the description box"], [row, "the row's children"], [declare, "the row element's declaration"]]) {
        if (!m) throw new AnchorMissing(`${fn.file}: ${fn.name}: ${what}`);
      }
      for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${fn.file}: ${n} is not bound at module level`);
      const taskVar = task[1] ?? "task";
      const [, , descVar, boxC, textC] = desc;
      const [, , , c1, c2, c3, c4] = row;
      const di = declare[1];
      if (c3 !== descVar) throw new AnchorMissing(`${fn.file}: ${fn.name}: the description box is not the row's third child`);
      const si = summary[1];
      body = body
        .replace(SUMMARY_RE, () => `${si}summaryText = ${taskVar}.type === "local_agent" ? ${summary[3]} || ${summary[2]} : ${summary[2]} || ${summary[3]}; ${MARK}: the purpose, not the activity\n`)
        .replace(LET_RE, (m) => `${di}${MARK}: the model and effort, in the subtle colour; it does not shrink, the description does
${di}let meowFooterModelBox = null;
${di}if (${taskVar}.type === "local_agent") {
${di}  let meowFooterText = footerModelEffort({ model: ${taskVar}.model, effort: ${taskVar}.effort, displayName: ${taskVar}.model ? getModelName(${taskVar}.model) : undefined, icon: ${taskVar}.effort ? getEffortIcon(${taskVar}.effort) : "" });
${di}  if (meowFooterText) {
${di}    meowFooterModelBox = jsx(${boxC}, {
${di}      flexShrink: 0,
${di}      paddingLeft: 2,
${di}      children: jsx(${textC}, {
${di}        dimColor: true,
${di}        wrap: "truncate",
${di}        children: meowFooterText
${di}      })
${di}    });
${di}  }
${di}}
${m}`)
        .replace(ROW_RE, (m) => m.replace(`children: [${c1}, ${c2}, ${c3}, ${c4}]`, `children: [${c1}, ${c2}, meowFooterModelBox, ${c3}, ${c4}]`));
      tree.write(fn.file, text.slice(0, fn.start) + body + text.slice(fn.end));
    }
    ensureImport(tree, fn.file, importOf(fn.file));
  },
  async assert(tree) {
    const fn = await find(tree);
    const text = tree.read(fn.file);
    const body = text.slice(fn.start, fn.end);
    if (!body.includes(MARK)) throw new AnchorMissing(`${fn.file}: ${fn.name} has no ${MARK}`);
    if (!/summaryText = (\w+)\.type === "local_agent" \? collapseWhitespace\(\1\.description\) \|\|/.test(body)) throw new AnchorMissing(`${fn.file}: a local agent's row does not show the description`);
    if (!/footerModelEffort\(\{ model: (\w+)\.model, effort: \1\.effort, displayName: \1\.model \? getModelName\(\1\.model\)/.test(body)) throw new AnchorMissing(`${fn.file}: the footer segment is not built from the task's model and effort`);
    if (!ROW_CHILDREN.test(body)) throw new AnchorMissing(`${fn.file}: the model box is not between the agent type and the description`);
    if (!/meowFooterModelBox = jsx\(\w+, \{\n *flexShrink: 0,[^]*?dimColor: true,/.test(body)) throw new AnchorMissing(`${fn.file}: the model box shrinks or is not dim`);
    if (!text.includes(importOf(fn.file))) throw new AnchorMissing(`${fn.file}: missing the footer import`);
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${fn.file}: ${n} is not bound at module level`);
  },
};
