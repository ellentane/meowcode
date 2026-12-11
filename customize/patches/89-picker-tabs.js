// Provider tabs in the /model picker: when another provider has rows (patch 80 adds them), the
// standalone picker lists one provider at a time, upstream's models first, with a strip of tabs
// under its heading that Tab and Shift+Tab step through. The tabs, their rows and their labels
// are meow-picker-tabs.js's; the state, the keys and the strip meow-picker-tabs-ui.js's. Three
// lines in the picker (the function holding "Select model"), each ending
// `// meowcode: picker-tabs <key>`, every name in them read from the shape around it:
//   hook   right after `let <x> = <memo>(() => { ... "Current model" ... })`, the rows with the
//          current and base model added: the tab state, and <x> narrowed to the shown tab's
//          rows. Everything after it (the "more models" row, search, the list, the effort
//          line, "use this session only") then works within that tab.
//   key    first in the picker's key handler (the FocusableBox's `onKeyDown: <fn>`): Tab and
//          Shift+Tab switch tabs while there are tabs, and fall through to upstream otherwise.
//   strip  the strip, as the element right after the heading `<h>(<Heading>, { children:
//          "Select model" })` in its box's children. Upstream writes the next element on the
//          heading's closing line, so this one line splits it: `}), (next...` becomes `}),`,
//          the strip's line and `(next...` on the line after.
// The hook keeps the rows as given (same array) unless the picker is the /model dialog and
// another provider has rows, so with no other provider signed in the picker is upstream's.
import { AnchorMissing, ensureImport, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "picker-tabs";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const NEEDLE = '"Select model"';
const TABS = "meowPickerTabs";
const UI = "meow-picker-tabs-ui.js";

const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
const childrenOf = (n) => {
  const out = [];
  for (const k in n) {
    if (NOT_CHILDREN.has(k)) continue;
    for (const child of Array.isArray(n[k]) ? n[k] : [n[k]]) if (child && typeof child === "object" && typeof child.type === "string") out.push(child);
  }
  return out;
};
// Every AST node under `node`, itself included, leaving out nested functions.
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"]);
function ownNodes(node) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (n !== node && FUNCTIONS.has(n.type)) continue;
    out.push(n);
    stack.push(...childrenOf(n));
  }
  return out;
}

const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const keyIs = (p, name) => p?.type === "ObjectProperty" && !p.computed && (id(p.key, name) || (p.key.type === "StringLiteral" && p.key.value === name));
const plainParam = (param) => (param?.type === "Identifier" ? param.name : param?.type === "AssignmentPattern" && param.left.type === "Identifier" ? param.left.name : null);
const letOf = (n) => (n?.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 ? n.declarations[0] : null);
const indentOf = (text, at) => text.slice(text.lastIndexOf("\n", at - 1) + 1).match(/^ */)[0];

function one(list, where, shape) {
  if (list.length !== 1) throw new AnchorMissing(`${where}: ${list.length} statements read \`${shape}\`, not one`);
  return list[0];
}

// The picker, its parts and the three edits.
async function shapes(tree) {
  const hit = await functionContaining(tree, NEEDLE);
  const file = hit.file;
  const text = tree.read(file);
  const ast = await parseModule(tree, file);
  const fn = ast.program.body.find((n) => n.type === "FunctionDeclaration" && n.start === hit.start)
    ?? ownNodes(ast.program).find((n) => n.type === "FunctionDeclaration" && n.start === hit.start);
  if (!fn) throw new AnchorMissing(`${file}: no function declaration at ${hit.name}`);
  const where = `${file}: ${hit.name} (holding ${NEEDLE})`;
  const body = fn.body.body;

  // ({ ..., isStandaloneCommand: <standalone>, ... })
  const props = fn.params[0]?.type === "ObjectPattern" ? fn.params[0].properties : [];
  const standaloneProp = one(props.filter((p) => keyIs(p, "isStandaloneCommand")), where, "({ isStandaloneCommand: <s> })");
  const standalone = plainParam(standaloneProp.value);
  if (!standalone) throw new AnchorMissing(`${where}: isStandaloneCommand is no longer a plain binding`);

  // let [<snap>] = <state>({ current, value, baseValue, ... });
  const snapDecl = one(body.filter((n) => {
    const d = letOf(n);
    const arg = d?.init?.type === "CallExpression" && d.init.arguments.length === 1 ? d.init.arguments[0] : null;
    return d?.id.type === "ArrayPattern" && d.id.elements.length === 1 && id(d.id.elements[0]) && arg?.type === "ObjectExpression"
      && ["current", "value", "baseValue"].every((k) => arg.properties.some((p) => keyIs(p, k)));
  }), where, "let [<snap>] = <state>({ current, value, baseValue, ... });");
  const snap = snapDecl.declarations[0].id.elements[0].name;

  // let <x> = <memo>(() => { ... "Current model" ... }, [...]);
  const rowsDecl = one(body.filter((n) => {
    const init = letOf(n)?.init;
    return id(letOf(n)?.id) && init?.type === "CallExpression" && init.arguments.length === 2 && init.arguments[0].type === "ArrowFunctionExpression"
      && init.arguments[1].type === "ArrayExpression" && text.slice(init.start, init.end).includes('"Current model"');
  }), where, 'let <x> = <memo>(() => { ... "Current model" ... }, [...]);');
  if (rowsDecl.start < snapDecl.end) throw new AnchorMissing(`${where}: the rows with the current model come before the snapshot`);
  const x = rowsDecl.declarations[0].id.name;
  const hookIndent = indentOf(text, rowsDecl.start);
  const hookLine = `let ${TABS} = usePickerTabs(${x}, ${snap}.value, ${standalone}); ${x} = ${TABS}.rows;`;
  const hookInsert = `\n${hookIndent}${hookLine} ${mark("hook")}`;
  const hook = { key: "hook", at: rowsDecl.end, remove: 0, insert: hookInsert, done: text.startsWith(`${hookInsert}\n`, rowsDecl.end) };

  // onKeyDown: <k>, with `function <k>(<e>) { ... }` in the picker's body
  const own = ownNodes(fn.body);
  const keyFns = own.filter((n) => keyIs(n, "onKeyDown") && id(n.value)).map((p) => body.find((s) => s.type === "FunctionDeclaration" && s.id?.name === p.value.name)).filter(Boolean);
  const keyFn = one(keyFns, where, "onKeyDown: <k> with function <k>(<e>) { ... } in the picker");
  const e = keyFn.params.length === 1 ? plainParam(keyFn.params[0]) : null;
  const [firstStatement] = keyFn.body.body;
  if (!e || !firstStatement) throw new AnchorMissing(`${where}: ${keyFn.id.name} no longer takes one plain event parameter and has a body`);
  const keyLineStart = text.lastIndexOf("\n", firstStatement.start - 1) + 1;
  const keyFull = `${indentOf(text, firstStatement.start)}if (${TABS}.onKeyDown(${e})) return; ${mark("key")}\n`;
  const key = { key: "key", at: keyLineStart, remove: 0, insert: keyFull, done: text.startsWith(keyFull, keyLineStart) };

  // [<h>(<Heading>, { children: "Select model" }), <next>, ...]
  const arrays = own.filter((n) => n.type === "ArrayExpression" && n.elements.some((el) => el?.type === "CallExpression" && el.arguments.length === 2
    && el.arguments[1].type === "ObjectExpression" && el.arguments[1].properties.length === 1 && keyIs(el.arguments[1].properties[0], "children")
    && el.arguments[1].properties[0].value.type === "StringLiteral" && el.arguments[1].properties[0].value.value === "Select model"));
  const array = one(arrays, where, '[<h>(<Heading>, { children: "Select model" }), ...]');
  const headingAt = array.elements.findIndex((el) => el?.type === "CallExpression" && text.slice(el.start, el.end).includes(NEEDLE));
  const heading = array.elements[headingAt];
  if (!array.elements[headingAt + 1]) throw new AnchorMissing(`${where}: nothing follows the "Select model" heading in its box`);
  const stripIndent = indentOf(text, heading.end);
  const stripText = `,\n${stripIndent}${TABS}.strip, ${mark("strip")}\n${stripIndent}`;
  const stripDone = text.startsWith(stripText, heading.end);
  if (!stripDone && !text.startsWith(", ", heading.end))
    throw new AnchorMissing(`${where}: the element after the "Select model" heading no longer follows it as \`, <next>\` on its closing line`);
  const strip = { key: "strip", at: heading.end, remove: 2, insert: stripText, done: stripDone };

  return { file, text, where, edits: [hook, key, strip] };
}

const occurrences = (text, needle) => text.split(needle).length - 1;
const importOf = (file) => `import { usePickerTabs } from "${specifier(file, UI)}";`;

export default {
  id: ID,
  description: "the /model picker lists one provider at a time, with a tab strip that Tab and Shift+Tab step through",
  async apply(tree) {
    const { file, text, edits } = await shapes(tree);
    let out = text;
    // later positions first, so earlier ones stay valid
    for (const { at, remove, insert, done, key } of [...edits].sort((a, b) => b.at - a.at)) {
      if (done || occurrences(text, `${mark(key)}\n`) > 0) continue;
      out = out.slice(0, at) + insert + out.slice(at + remove);
    }
    if (out !== text) tree.write(file, out);
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const { file, text, where, edits } = await shapes(tree);
    for (const { key, done, insert } of edits) {
      const marks = occurrences(text, `${mark(key)}\n`);
      if (marks !== 1) throw new AnchorMissing(`${file}: the picker-tabs ${key} line occurs ${marks} times, not once`);
      if (!done) throw new AnchorMissing(`${where}: the ${key} line is not in place, or no longer reads ${JSON.stringify(insert.trim())}`);
    }
    if (!text.includes(`\n${importOf(file)}\n`)) throw new AnchorMissing(`${file}: missing ${importOf(file)}`);
  },
};
