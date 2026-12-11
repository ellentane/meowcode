// The other providers in /usage: under upstream's own usage in the Usage tab (the one /usage
// opens), a section for each other provider signed in, with its plan and a bar per usage window.
// The sections, their data and their drawing are meow-usage-ui.js's (and the modules it names).
// One line in the Usage tab's content, ending `// meowcode: usage-providers section`, every name
// in it read from the shape around it:
//   section  the last element of the tab's column, `<box>({ flexDirection: "column", gap: 1,
//            flexShrink: 0, children: [<cost>, <limits>] })` in the function that takes
//            `openedForCost` from its props: `providerUsageSection(<w>)`, <w> being the width the
//            function hands its limits (`maxWidth: <w>`). The array's closing line splits:
//            `[<cost>, <limits>]` becomes `[<cost>, <limits>,`, the section's line, and `]`.
// With no other provider signed in, providerUsageSection gives null, which draws nothing, so the
// tab is upstream's as it stands.
import { AnchorMissing, ensureImport, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "usage-providers";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const NEEDLE = "openedForCost";
const UI = "meow-usage-ui.js";
const CALL = "providerUsageSection";

const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
const childrenOf = (n) => {
  const out = [];
  for (const k in n) {
    if (NOT_CHILDREN.has(k)) continue;
    for (const child of Array.isArray(n[k]) ? n[k] : [n[k]]) if (child && typeof child === "object" && typeof child.type === "string") out.push(child);
  }
  return out;
};
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"]);
// Every node under `node`, itself included, leaving out nested functions.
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
// Every function declaration in the module, nested ones included.
function functionDeclarations(node) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (n.type === "FunctionDeclaration") out.push(n);
    stack.push(...childrenOf(n));
  }
  return out;
}

const id = (n) => n?.type === "Identifier";
const keyIs = (p, name) => p?.type === "ObjectProperty" && !p.computed && ((id(p.key) && p.key.name === name) || (p.key.type === "StringLiteral" && p.key.value === name));
const indentOf = (text, at) => text.slice(text.lastIndexOf("\n", at - 1) + 1).match(/^ */)[0];

// `let { openedForCost: <x> } = <props>` (or the same pattern as the function's parameter)
function takesOpenedForCost(fn, own) {
  const pattern = (p) => p?.type === "ObjectPattern" && p.properties.some((q) => keyIs(q, NEEDLE));
  if (pattern(fn.params[0])) return true;
  return own.some((n) => n.type === "VariableDeclarator" && pattern(n.id));
}

// { flexDirection: "column", gap: 1, flexShrink: 0, children: [<a>, <b>] }
function isTabColumn(n) {
  if (n.type !== "ObjectExpression" || n.properties.length !== 4) return false;
  const [dir, gap, shrink, children] = n.properties;
  return keyIs(dir, "flexDirection") && dir.value.type === "StringLiteral" && dir.value.value === "column"
    && keyIs(gap, "gap") && gap.value.type === "NumericLiteral" && gap.value.value === 1
    && keyIs(shrink, "flexShrink") && shrink.value.type === "NumericLiteral" && shrink.value.value === 0
    && keyIs(children, "children") && children.value.type === "ArrayExpression";
}

// The Usage tab's content function, its column and the one edit.
async function shapes(tree) {
  const hits = [];
  for (const file of tree.grepFiles(NEEDLE)) {
    const text = tree.read(file);
    const ast = await parseModule(tree, file);
    for (const fn of functionDeclarations(ast.program)) {
      if (!text.slice(fn.start, fn.end).includes(NEEDLE)) continue;
      const own = ownNodes(fn.body);
      if (!takesOpenedForCost(fn, own)) continue;
      const columns = own.filter(isTabColumn);
      if (columns.length) hits.push({ file, text, fn, own, columns });
    }
  }
  if (hits.length !== 1) {
    throw new AnchorMissing(`${hits.length} functions take ${NEEDLE} from their props and build a { flexDirection: "column", gap: 1, flexShrink: 0, children: [...] } column${hits.length ? `: ${hits.map((h) => `${h.file}:${h.fn.id?.name}`).join(", ")}` : ""}`);
  }
  const { file, text, fn, own, columns } = hits[0];
  const where = `${file}: ${fn.id?.name} (taking ${NEEDLE})`;
  if (columns.length !== 1) throw new AnchorMissing(`${where}: ${columns.length} columns read { flexDirection: "column", gap: 1, flexShrink: 0, children: [...] }, not one`);
  const array = columns[0].properties[3].value;

  // the width the function hands its limits: every `maxWidth: <w>` in it names the same <w>
  const widths = [...new Set(own.filter((n) => keyIs(n, "maxWidth") && id(n.value)).map((n) => n.value.name))];
  if (widths.length !== 1) throw new AnchorMissing(`${where}: ${widths.length} names are passed as maxWidth (${widths.join(", ")}), not one`);
  const width = widths[0];

  const line = `${CALL}(${width}) ${mark("section")}`;
  const indent = indentOf(text, array.start);
  const insert = `,\n${indent}${line}\n${indent}`;
  // patched: [<cost>, <limits>,\n<indent><line>\n<indent>]; else [<cost>, <limits>]
  const elements = array.elements;
  const last = elements[elements.length - 1];
  const done = elements.length === 3 && elements[2]?.type === "CallExpression" && id(elements[2].callee) && elements[2].callee.name === CALL
    && text.startsWith(`${line}\n${indent}]`, elements[2].start) && text.slice(elements[1].end, elements[2].start) === `,\n${indent}`;
  if (!done) {
    if (elements.length !== 2 || !elements.every((el) => id(el) || el?.type === "LogicalExpression" || el?.type === "CallExpression"))
      throw new AnchorMissing(`${where}: the column's children are no longer [<cost>, <limits>] (${elements.length} elements)`);
    if (text.slice(last.end, array.end) !== "]") throw new AnchorMissing(`${where}: the column's children no longer close right after the last one`);
  }
  return { file, text, where, at: last.end, insert, done, line };
}

const occurrences = (text, needle) => text.split(needle).length - 1;
const importOf = (file) => `import { ${CALL} } from "${specifier(file, UI)}";`;

export default {
  id: ID,
  description: "/usage shows the plan usage of every other provider signed in, under upstream's own",
  async apply(tree) {
    const { file, text, at, insert, done } = await shapes(tree);
    if (!done && occurrences(text, `${mark("section")}\n`) === 0) tree.write(file, text.slice(0, at) + insert + text.slice(at));
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const { file, text, where, done, line } = await shapes(tree);
    const marks = occurrences(text, `${mark("section")}\n`);
    if (marks !== 1) throw new AnchorMissing(`${file}: the usage-providers section line occurs ${marks} times, not once`);
    if (!done) throw new AnchorMissing(`${where}: the section line is not the column's last child, or no longer reads ${JSON.stringify(line)}`);
    if (!text.includes(`\n${importOf(file)}\n`)) throw new AnchorMissing(`${file}: missing ${importOf(file)}`);
  },
};
