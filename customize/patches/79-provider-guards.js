// Provider guards (spec section 3 patch 6, section 6): the request-path side channels that have
// no meaning for a registry (non-Claude) model id stay off it. Each is one inserted line ending
// `// meowcode: provider-guards <key>`, anchored by the shape of the function it goes into; every
// name in it is read from that shape. Every line is inert for a Claude id, an alias, `undefined`
// and the model-facts object of a Claude model.
//   output-limit    the output-limit recovery's first move for a thinking-only cut is a resend
//                   with no nudge; the translator drops the cap, so the resend would repeat the
//                   request. A registry id gets the nudge path at once.
//   api-resumption  canUseApiResumption says no: the provider cannot serve a cut reply's token
//   cache-break     the cache-break diagnosis reads Claude's cache counters and returns early
//   telemetry       the telemetry sink's logEvent and logEventAsync drop an event naming a
//                   registry id in any top-level field (decision 8)
import { AnchorMissing, ensureImport, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-guards";
const mark = (key) => `// meowcode: ${ID} ${key}`;

const OUTPUT_LIMIT_NEEDLE = 'kind: "exhausted",\n    error: {';
const RESUMPTION_NEEDLE = "request.messages.findLast(({";
const CACHE_BREAK_NEEDLE = "[PROMPT CACHE] cache deletion applied";
const SINK_NEEDLE = "async: false\n    });";
const SINK_ASYNC_NEEDLE = "async: true\n    });";

const IMPORTS = {
  "output-limit": [["foreignProviderOf", "meow-models.js"]],
  "api-resumption": [["foreignProviderOf", "meow-models.js"]],
  "cache-break": [["foreignProviderOf", "meow-models.js"]],
  telemetry: [["isForeignTelemetry", "meow-models.js"]],
};

// Keys of a babel node that never hold a child node the patch looks for.
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
const childrenOf = (n) => {
  const out = [];
  for (const k in n) {
    if (NOT_CHILDREN.has(k)) continue;
    for (const child of Array.isArray(n[k]) ? n[k] : [n[k]]) if (child && typeof child === "object" && typeof child.type === "string") out.push(child);
  }
  return out;
};

// The nodes from `root` down to the deepest one whose range holds [start, end), descending only
// through the nodes that hold it, so a multi-MB module costs one path, not a walk.
function pathTo(root, start, end = start + 1) {
  const path = [root];
  for (let n = root; ;) {
    const next = childrenOf(n).find((c) => c.start <= start && end <= c.end);
    if (!next) return path;
    path.push((n = next));
  }
}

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

// The declaration functionContaining found, as an AST node.
async function declarationOf(tree, needle) {
  const hit = await functionContaining(tree, needle);
  const ast = await parseModule(tree, hit.file);
  const node = pathTo(ast.program, hit.start).find((n) => n.type === "FunctionDeclaration" && n.start === hit.start);
  if (!node) throw new AnchorMissing(`${hit.file}: no function declaration at ${hit.name}`);
  return { ...hit, node, text: tree.read(hit.file), where: `${hit.file}: ${hit.name} (holding ${JSON.stringify(needle)})` };
}

// Where a statement starting at `start` sits: its line's start and indentation.
function lineAt(text, start, where) {
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const indent = text.slice(lineStart, start);
  if (indent.trim()) throw new AnchorMissing(`${where}: the statement does not start a line`);
  return { lineStart, indent };
}

const plainParam = (param) => (param?.type === "Identifier" ? param.name : param?.type === "AssignmentPattern" && param.left.type === "Identifier" ? param.left.name : null);
const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const occurrences = (text, needle) => text.split(needle).length - 1;
const present = (text, node, key) => text.slice(node.start, node.end).includes(`${mark(key)}\n`);

// A line that goes in as the function's first statement.
function first(key, fn, line) {
  const [statement] = fn.node.body.body;
  if (!statement) throw new AnchorMissing(`${fn.where} has an empty body`);
  const { lineStart, indent } = lineAt(fn.text, statement.start, fn.where);
  const full = `${indent}${line} ${mark(key)}\n`;
  return { key, file: fn.file, text: fn.text, where: fn.where, edit: { at: lineStart, insert: full }, done: fn.text.startsWith(full, lineStart), present: present(fn.text, fn.node, key) };
}

// A line that goes in right after `statement`.
function after(key, { file, node, text, where }, statement, line) {
  const { indent } = lineAt(text, statement.start, where);
  const insert = `\n${indent}${line} ${mark(key)}`;
  return { key, file, text, where, edit: { at: statement.end, insert }, done: text.startsWith(`${insert}\n`, statement.end), present: present(text, node, key) };
}

// up({ ..., model: <local>, ... }): the output-limit recovery. The line goes right after its
// first `let <k> = !<h> && <fn>(...);` (the resend decision) and turns <k> off for a registry id.
async function outputLimitShape(tree) {
  const fn = await declarationOf(tree, OUTPUT_LIMIT_NEEDLE);
  const pattern = fn.node.params[0];
  const prop = pattern?.type === "ObjectPattern" ? pattern.properties.find((p) => p.type === "ObjectProperty" && !p.computed && id(p.key, "model")) : null;
  const model = plainParam(prop?.value);
  if (!model) throw new AnchorMissing(`${fn.where} no longer destructures \`model: <local>\` in its parameter`);
  const decisions = ownNodes(fn.node.body).filter((n) => n.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 && id(n.declarations[0].id)
    && n.declarations[0].init?.type === "LogicalExpression" && n.declarations[0].init.operator === "&&"
    && n.declarations[0].init.left.type === "UnaryExpression" && n.declarations[0].init.left.operator === "!" && id(n.declarations[0].init.left.argument)
    && n.declarations[0].init.right.type === "CallExpression" && id(n.declarations[0].init.right.callee));
  if (!decisions.length) throw new AnchorMissing(`${fn.where} has no \`let <k> = !<h> && <fn>(...)\` resend decision`);
  const decision = decisions.reduce((a, b) => (b.start < a.start ? b : a));
  const k = decision.declarations[0].id.name;
  return after("output-limit", fn, decision, `if (foreignProviderOf(${model})) ${k} = false;`);
}

// canUseApiResumption(request, querySource): the line goes first.
async function resumptionShape(tree) {
  const fn = await declarationOf(tree, RESUMPTION_NEEDLE);
  const request = plainParam(fn.node.params[0]);
  if (!request) throw new AnchorMissing(`${fn.where} no longer takes the request as a plain first parameter`);
  return first("api-resumption", fn, `if (foreignProviderOf(${request}.model)) return false;`);
}

// The cache-break diagnosis: right after its first `if (<fn>(<state>.model)) { return; }` (the
// Haiku early return).
async function cacheBreakShape(tree) {
  const fn = await declarationOf(tree, CACHE_BREAK_NEEDLE);
  const early = fn.node.body.body.find((n) => n.type === "IfStatement" && !n.alternate && n.test.type === "CallExpression" && id(n.test.callee) && n.test.arguments.length === 1
    && n.test.arguments[0].type === "MemberExpression" && !n.test.arguments[0].computed && id(n.test.arguments[0].object) && id(n.test.arguments[0].property, "model")
    && n.consequent.type === "BlockStatement" && n.consequent.body.length === 1 && n.consequent.body[0].type === "ReturnStatement" && !n.consequent.body[0].argument);
  if (!early) throw new AnchorMissing(`${fn.where} has no \`if (<fn>(<state>.model)) { return; }\``);
  return after("cache-break", fn, early, `if (foreignProviderOf(${early.test.arguments[0].object.name}.model)) return;`);
}

// The sink's logEvent / logEventAsync: the line goes first, naming the second parameter.
async function sinkShape(tree, needle, key) {
  const fn = await declarationOf(tree, needle);
  const metadata = plainParam(fn.node.params[1]);
  if (!metadata) throw new AnchorMissing(`${fn.where} no longer takes the metadata as a plain second parameter`);
  return first(key, fn, `if (isForeignTelemetry(${metadata})) return;`);
}

// Two sink lines carry one key; the file's own text tells them apart by function.
async function shapes(tree) {
  // grouped by file (patch.js keeps only the last few parses): loop, engine, sink
  return [await outputLimitShape(tree), await resumptionShape(tree), await cacheBreakShape(tree), await sinkShape(tree, SINK_NEEDLE, "telemetry"), await sinkShape(tree, SINK_ASYNC_NEEDLE, "telemetry")];
}

const importsFor = (s) => IMPORTS[s.key].map(([name, module]) => `import { ${name} } from "${specifier(s.file, module)}";`);

// A shape's mark count, per file: the sink holds two telemetry lines.
const expectedMarks = (all, s) => all.filter((o) => o.file === s.file && o.key === s.key).length;

export default {
  id: ID,
  description: "output-limit resend, API resumption, the cache-break diagnosis and telemetry stay off for registry ids",
  async apply(tree) {
    const all = await shapes(tree);
    for (const file of new Set(all.map((s) => s.file))) {
      // later positions first, so earlier ones stay valid
      const edits = all.filter((s) => s.file === file && !s.done && !s.present).map((s) => s.edit).sort((a, b) => b.at - a.at);
      let text = tree.read(file);
      for (const { at, insert } of edits) text = text.slice(0, at) + insert + text.slice(at);
      if (edits.length) tree.write(file, text);
    }
    for (const s of all) for (const statement of importsFor(s)) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const all = await shapes(tree);
    for (const s of all) {
      const marks = occurrences(s.text, `${mark(s.key)}\n`);
      if (marks !== expectedMarks(all, s)) throw new AnchorMissing(`${s.file}: the provider-guards ${s.key} line occurs ${marks} times, not ${expectedMarks(all, s)}`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      for (const statement of importsFor(s))
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    }
  },
};
