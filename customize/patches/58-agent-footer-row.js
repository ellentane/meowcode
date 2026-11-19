// A running local subagent's footer row shows its model, its effort and its purpose instead of
// its live activity (TaskRow, ui/screens/main-session.js):
//   ○ Explore  Opus 5.5 ◐ medium  Map Agent tool internals      1m 55s · ↓ 161.7k tokens
//   - the text after the agent type is the task's `description` (collapsed to one line), not
//     `progress.summary`, for local_agent tasks only (teammate, remote and workflow rows keep
//     upstream's text, and so does a held task, whose text upstream builds ahead of the choice);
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
// upstream's own cases ahead of the summary (`<held> ? <its text> : `) are kept as they are
const SUMMARY_RE = /^( *)summaryText = ((?:[\w$]+ \? [^\n]* : )?)(collapseWhitespace\(task\.progress\?\.summary \?\? ""\)) \|\| (collapseWhitespace\(task\.description\));\n/m;
const TASK_RE = /^ *let \{\n *task(?:: (\w+))?,\n/m;
// the row: its declaration and memo guard, around the function that lays out its children
// (`let <row>;\nif (<deps>) {\n<row> = <arg> => jsxs(<Fragment>, {\nchildren: [<agent type box>, ...`)
const GUARD_RE = /^( *)let (\w+);\n\1if \(([^\n]*)\) \{\n( *)\2 = \w+ => jsxs\(\w+, \{\n *children: \[/m;
// the description box, the row's second child: its box and text components
const DESC_RE = /^( *)\}\), jsx\((\w+), \{\n *flexGrow: 1,\n *width: 0,\n *paddingLeft: 2,\n *children: jsx\((\w+), \{\n/m;
const CACHE_RE = /let \$ = ([\w$]+)\((\d+)\);/; // the compiler's memo cache hook, imported as c, c2, ...
const ROW_CHILDREN = /^ *\}\), meowFooterModelBox, jsx\(\w+, \{\n *flexGrow: 1,\n *width: 0,\n *paddingLeft: 2,\n/m;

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
      const cache = CACHE_RE.exec(body);
      const guard = GUARD_RE.exec(body);
      for (const [m, what] of [[summary, "the summary text (progress?.summary, description)"], [task, "the task prop"], [desc, "the description box"], [cache, "the memo cache size c(N)"], [guard, "the row's declaration and memo guard (let row; if (...) { row = x => jsxs(Fragment, { children: [...)"]]) {
        if (!m) throw new AnchorMissing(`${fn.file}: ${fn.name}: ${what}`);
      }
      for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${fn.file}: ${n} is not bound at module level`);
      const taskVar = task[1] ?? "task";
      const [, , boxC, textC] = desc;
      const [, di, rowVar, , bi] = guard;
      const slot = Number(cache[2]); // the first free slot; the cache grows by one
      // the description box is a child of the row, the one after the agent type's box
      const children = guard.index + guard[0].length;
      if (desc.index < children || body.slice(children, desc.index).includes(`\n${di}}`) || /^ *\}\), jsx\(/m.test(body.slice(children, desc.index))) throw new AnchorMissing(`${fn.file}: ${fn.name}: the description box is not the row's second child`);
      const si = summary[1];
      body = body
        .replace(SUMMARY_RE, () => `${si}summaryText = ${summary[2]}${taskVar}.type === "local_agent" ? ${summary[4]} || ${summary[3]} : ${summary[3]} || ${summary[4]}; ${MARK}: the purpose, not the activity\n`)
        .replace(GUARD_RE, (m, gi, row, cond) => `${di}${MARK}: the model and effort text, outside the memo guard so the guard can compare it
${di}let meowFooterText = ${taskVar}.type === "local_agent" ? footerModelEffort({ model: ${taskVar}.model, effort: ${taskVar}.effort, displayName: ${taskVar}.model ? getModelName(${taskVar}.model) : undefined, icon: ${taskVar}.effort ? getEffortIcon(${taskVar}.effort) : "" }) : "";
${di}let meowFooterModelBox = null;
${di}let ${row};
${gi}if (${cond} || $[${slot}] !== meowFooterText) {
${bi}${MARK}: a changed text builds a new row
${bi}$[${slot}] = meowFooterText;
${bi}if (meowFooterText) {
${bi}  meowFooterModelBox = jsx(${boxC}, {
${bi}    flexShrink: 0,
${bi}    paddingLeft: 2,
${bi}    children: jsx(${textC}, {
${bi}      dimColor: true,
${bi}      wrap: "truncate",
${bi}      children: meowFooterText
${bi}    })
${bi}  });
${bi}}
${m.slice(m.indexOf(`\n${bi}${rowVar} = `) + 1)}`)
        .replace(DESC_RE, (m, i) => m.replace(`${i}}), jsx(`, `${i}}), meowFooterModelBox, jsx(`))
        .replace(CACHE_RE, () => `let $ = ${cache[1]}(${slot + 1});`);
      tree.write(fn.file, text.slice(0, fn.start) + body + text.slice(fn.end));
    }
    ensureImport(tree, fn.file, importOf(fn.file));
  },
  async assert(tree) {
    const fn = await find(tree);
    const text = tree.read(fn.file);
    const body = text.slice(fn.start, fn.end);
    if (!body.includes(MARK)) throw new AnchorMissing(`${fn.file}: ${fn.name} has no ${MARK}`);
    if (!/summaryText = (?:[\w$]+ \? [^\n]* : )?(\w+)\.type === "local_agent" \? collapseWhitespace\(\1\.description\) \|\|/.test(body)) throw new AnchorMissing(`${fn.file}: a local agent's row does not show the description`);
    if (!/footerModelEffort\(\{ model: (\w+)\.model, effort: \1\.effort, displayName: \1\.model \? getModelName\(\1\.model\)/.test(body)) throw new AnchorMissing(`${fn.file}: the footer segment is not built from the task's model and effort`);
    if (!ROW_CHILDREN.test(body)) throw new AnchorMissing(`${fn.file}: the model box is not between the agent type and the description`);
    const size = CACHE_RE.exec(body);
    const stored = /\|\| \$\[(\d+)\] !== meowFooterText\) \{\n *\/\/ [^\n]*\n *\$\[\1\] = meowFooterText;/.exec(body);
    if (!stored) throw new AnchorMissing(`${fn.file}: the memo guard does not compare and store the footer text`);
    if (!size || Number(size[2]) !== Number(stored[1]) + 1) throw new AnchorMissing(`${fn.file}: the cache is not one slot larger than the footer text's slot`);
    if (body.indexOf("let meowFooterText") > body.indexOf(stored[0])) throw new AnchorMissing(`${fn.file}: the footer text is computed after the guard`);
    if (!/meowFooterModelBox = jsx\(\w+, \{\n *flexShrink: 0,[^]*?dimColor: true,/.test(body)) throw new AnchorMissing(`${fn.file}: the model box shrinks or is not dim`);
    if (!text.includes(importOf(fn.file))) throw new AnchorMissing(`${fn.file}: missing the footer import`);
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${fn.file}: ${n} is not bound at module level`);
  },
};
