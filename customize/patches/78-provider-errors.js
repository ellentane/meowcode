// Provider errors (spec section 11): a terminal provider failure reaches upstream marked with
// `meow_provider` (an HTTP 422, or an `error` event once the stream has started). Upstream shows
// it as the provider's own message, does not send the request again, and never falls back
// across providers (decision 6: no silent fallback).
//   format        formatApiErrorResult turns a marked error into an API error message holding
//                 the provider's message verbatim, before upstream's misleading texts
//   stream        the stream-failure path stops on a marked error before it counts as a server
//                 error (a marked in-stream `api_error` would otherwise be retried, re-sent
//                 without streaming, or sent to the fallback model), and on an in-stream overflow
//                 the seam marks with its overflow marker (it would otherwise be re-sent without
//                 streaming and overflow again); the error goes on to the outer catch, which
//                 retries only a RetryError, and an overflow's prompt-too-long text compacts there
//                 as a 400's does
//   chain         buildAvailabilityFallbackChain gives a registry primary model no fallbacks
//   chain-claude  and drops registry ids from a Claude primary model's fallbacks
//   config        getFallbackModelConfig gives no fallback when either model is a registry id
//                 (a 422 meets upstream's last-resort fallback whenever one is set)
//   can-fallback  canFallbackToModel says no when either model is a registry id
//   retry-hooks   the request's retry decision returns before its chain of retry hooks for a
//                 marked error: a hook would otherwise take the provider's refusal for one of
//                 upstream's own (the server classifier's probe sends a 422 on a request that
//                 carried its beta once more without it, and turns the server check off for the
//                 rest of the session)
//   fold-timeout  the timeout upstream gives a request it sends without streaming (the function
//                 the non-streaming fallback's first statement calls) is handed to the provider
//                 fetch as the engine loads, so a folded reply gives up before upstream cuts it
//                 and sends it again; a top-level line right after that function
// Each is one inserted line ending `// meowcode: provider-errors <key>`, anchored by the shape of
// the statement it goes before or after; every name in it is read from that shape. Every line
// is inert for an id the registry does not own.
import { AnchorMissing, ensureImport, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-errors";
const mark = (key) => `// meowcode: ${ID} ${key}`;

const FORMAT_NEEDLE = "A mod's http.fetch hook stopped this request";
const STREAM_NEEDLE = "let isServerError = isOverloadedError(error)";
const CHAIN_NEEDLE = "setConfiguredModels(filteredFallbackModels);";
const CONFIG_NEEDLE = "if (getModelAccessFallbackState().configured.has(";
const CAN_FALLBACK_NEEDLE = 'return isProviderBaseUrlDefault("vertex") && getVertexRegionForModel(model) === getVertexRegionForModel(fallbackModel);';
// the request's retry decision: `for (let <hook> of <hooks>) { let <v> = await <hook>(<err>, <mode>);
// if (<v>) { if (!<v>.startsWith("retry:")) ...`
const RETRY_NEEDLE = '.startsWith("retry:")';
const FOLD_NEEDLE = "Non-streaming fallback: parsed a JSON body served under a non-JSON content-type";

const IMPORTS = {
  format: [["isMarkedProviderError", "meow-provider-seam.js"], ["markedProviderMessage", "meow-provider-seam.js"]],
  stream: [["isMarkedProviderError", "meow-provider-seam.js"], ["isProviderOverflowError", "meow-provider-seam.js"]],
  chain: [["foreignProviderOf", "meow-models.js"]],
  "chain-claude": [["foreignProviderOf", "meow-models.js"]],
  config: [["foreignProviderOf", "meow-models.js"]],
  "can-fallback": [["foreignProviderOf", "meow-models.js"]],
  "retry-hooks": [["isMarkedProviderError", "meow-provider-seam.js"]],
  "fold-timeout": [["useUpstreamApiTimeout", "meow-provider-fetch.js"]],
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
// through the nodes that hold it (sibling ranges never overlap), so a multi-MB module costs one
// path, not a walk.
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

// A line that goes in right before `statement`.
function before(key, { file, node, text, where }, statement, line) {
  const { lineStart, indent } = lineAt(text, statement.start, where);
  const full = `${indent}${line} ${mark(key)}\n`;
  return { key, file, text, where, edit: { at: lineStart, insert: full }, done: text.slice(lineStart - full.length, lineStart) === full, present: present(text, node, key) };
}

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

// The function's two leading parameters, plain: (model, fallback model).
function twoModels(fn) {
  const [model, fallback] = fn.node.params.map(plainParam);
  if (!model || !fallback) throw new AnchorMissing(`${fn.where} no longer takes the model and the fallback model as its first two plain parameters`);
  return [model, fallback];
}

// formatApiErrorResult(error, ...): the line goes first, building its message with the callee of
// the function's first `return <make>({ ... })`.
async function formatShape(tree) {
  const fn = await declarationOf(tree, FORMAT_NEEDLE);
  const err = plainParam(fn.node.params[0]);
  if (!err) throw new AnchorMissing(`${fn.where} no longer takes the error as a plain first parameter`);
  const returns = ownNodes(fn.node.body).filter((n) => n.type === "ReturnStatement" && n.argument?.type === "CallExpression" && n.argument.callee.type === "Identifier"
    && n.argument.arguments.length === 1 && n.argument.arguments[0].type === "ObjectExpression");
  if (!returns.length) throw new AnchorMissing(`${fn.where} has no \`return <make>({ ... })\``);
  const make = returns.reduce((a, b) => (b.start < a.start ? b : a)).argument.callee.name;
  return first("format", fn, `if (isMarkedProviderError(${err})) return ${make}({ content: markedProviderMessage(${err}), error: "unknown", apiError: "meow_provider" });`);
}

// The stream-failure path: `let isServerError = isOverloadedError(<err>) || ...;`, right after a
// block that ends `yield* <finish>({ responseUnfinished: true }); throw <err>;`. The line goes
// between them and ends the stream the same way, for a marked error or a marked overflow.
async function streamShape(tree) {
  const fn = await declarationOf(tree, STREAM_NEEDLE);
  const { node, text, where } = fn;
  const own = text.slice(node.start, node.end);
  if (occurrences(own, STREAM_NEEDLE) !== 1) throw new AnchorMissing(`${where}: ${JSON.stringify(STREAM_NEEDLE)} occurs ${occurrences(own, STREAM_NEEDLE)} times, not once`);
  const at = node.start + own.indexOf(STREAM_NEEDLE);
  const path = pathTo(node, at, at + STREAM_NEEDLE.length);
  const i = path.findLastIndex((n) => n.type === "VariableDeclaration" && n.start === at);
  const block = path[i - 1];
  if (i < 1 || block.type !== "BlockStatement") throw new AnchorMissing(`${where}: \`${STREAM_NEEDLE}\` is no longer a statement of a block`);
  const statement = path[i];
  // the leftmost operand of the `||` chain
  let head = statement.declarations[0].init;
  while (head?.type === "LogicalExpression") head = head.left;
  const err = head?.type === "CallExpression" && id(head.callee, "isOverloadedError") && id(head.arguments[0]) ? head.arguments[0].name : null;
  if (!err) throw new AnchorMissing(`${where}: the server-error test no longer starts with isOverloadedError(<err>)`);
  // the statement before it, past the stream line itself once it is in
  let k = block.body.indexOf(statement) - 1;
  if (k >= 0 && text.startsWith(` ${mark("stream")}\n`, block.body[k].end)) k -= 1;
  const prev = block.body[k];
  const tail = prev?.type === "IfStatement" && prev.consequent.type === "BlockStatement" ? prev.consequent.body.slice(-2) : [];
  const [yieldStep, throwStep] = tail;
  const yielded = yieldStep?.type === "ExpressionStatement" && yieldStep.expression.type === "YieldExpression" && yieldStep.expression.delegate ? yieldStep.expression.argument : null;
  const finishes = yielded?.type === "CallExpression" && id(yielded.callee) && yielded.arguments.length === 1 && yielded.arguments[0].type === "ObjectExpression"
    && yielded.arguments[0].properties.length === 1 && id(yielded.arguments[0].properties[0].key, "responseUnfinished") && yielded.arguments[0].properties[0].value.type === "BooleanLiteral"
    && yielded.arguments[0].properties[0].value.value === true;
  if (!finishes || throwStep?.type !== "ThrowStatement" || !id(throwStep.argument, err))
    throw new AnchorMissing(`${where}: the block before the server-error test no longer ends \`yield* <finish>({ responseUnfinished: true }); throw ${err};\``);
  return before("stream", fn, statement, `if (isMarkedProviderError(${err}) || isProviderOverflowError(${err})) { yield* ${yielded.callee.name}({ responseUnfinished: true }); throw ${err}; }`);
}

// The retry decision's hook loop: the one `for (let <hook> of <hooks>)` statement whose body holds
// RETRY_NEEDLE, opening with `let <v> = await <hook>(<err>, ...);`. The line goes right before
// the loop and returns, as a hook loop that finds no retry returns, for a marked <err>.
async function retryHooksShape(tree) {
  const file = fileWith(tree, RETRY_NEEDLE, "meowcode-engine.js");
  const text = tree.read(file);
  const where = `${file}: the retry hook loop (holding ${JSON.stringify(RETRY_NEEDLE)})`;
  if (occurrences(text, RETRY_NEEDLE) !== 1) throw new AnchorMissing(`${where}: it occurs ${occurrences(text, RETRY_NEEDLE)} times, not once`);
  const at = text.indexOf(RETRY_NEEDLE);
  const ast = await parseModule(tree, file);
  const path = pathTo(ast.program, at, at + RETRY_NEEDLE.length);
  const loop = path.findLast((n) => n.type === "ForOfStatement");
  const fn = path.findLast((n) => FUNCTIONS.has(n.type) && (!loop || n.start < loop.start));
  const hook = loop?.left.type === "VariableDeclaration" && loop.left.declarations.length === 1 && id(loop.left.declarations[0].id) ? loop.left.declarations[0].id.name : null;
  const [opening] = loop?.body.type === "BlockStatement" ? loop.body.body : [];
  const call = opening?.type === "VariableDeclaration" && opening.declarations.length === 1 && opening.declarations[0].init?.type === "AwaitExpression" ? opening.declarations[0].init.argument : null;
  const err = call?.type === "CallExpression" && id(call.callee, hook ?? undefined) && id(call.arguments[0]) ? call.arguments[0].name : null;
  if (!fn || !hook || !err) throw new AnchorMissing(`${where}: no longer \`for (let <hook> of <hooks>) { let <v> = await <hook>(<err>, ...); ... }\` inside a function`);
  return before("retry-hooks", { file, node: fn, text, where }, loop, `if (isMarkedProviderError(${err})) return;`);
}

// buildAvailabilityFallbackChain(primary, fallbacks): the chain line goes first; the chain-claude
// line right after `let <f> = filterFallbackModels(...);`.
async function chainShapes(tree) {
  const fn = await declarationOf(tree, CHAIN_NEEDLE);
  const primary = plainParam(fn.node.params[0]);
  if (!primary) throw new AnchorMissing(`${fn.where} no longer takes the primary model as a plain first parameter`);
  const filters = fn.node.body.body.filter((n) => n.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 && id(n.declarations[0].id)
    && n.declarations[0].init?.type === "CallExpression" && id(n.declarations[0].init.callee, "filterFallbackModels"));
  if (filters.length !== 1) throw new AnchorMissing(`${fn.where}: ${filters.length} statements read \`let <f> = filterFallbackModels(...);\`, not one`);
  const f = filters[0].declarations[0].id.name;
  return [first("chain", fn, `if (foreignProviderOf(${primary})) return [${primary}];`), after("chain-claude", fn, filters[0], `${f} = ${f}.filter((m) => !foreignProviderOf(m));`)];
}

async function configShape(tree) {
  const fn = await declarationOf(tree, CONFIG_NEEDLE);
  const [model, fallback] = twoModels(fn);
  return first("config", fn, `if (foreignProviderOf(${model}) || foreignProviderOf(${fallback})) return {};`);
}

async function canFallbackShape(tree) {
  const fn = await declarationOf(tree, CAN_FALLBACK_NEEDLE);
  const [model, fallback] = twoModels(fn);
  return first("can-fallback", fn, `if (foreignProviderOf(${model}) || foreignProviderOf(${fallback})) return false;`);
}

// The non-streaming fallback opens with `let <t> = <timeout>();` and sends its request with
// `timeout: <t>`. The line goes in at the top level right after <timeout>'s declaration, so it
// runs as the module loads and hands over upstream's own function, read on every request.
async function foldTimeoutShape(tree) {
  const fn = await declarationOf(tree, FOLD_NEEDLE);
  const [statement] = fn.node.body.body;
  const decl = statement?.type === "VariableDeclaration" && statement.declarations.length === 1 ? statement.declarations[0] : null;
  const init = decl?.init;
  if (!id(decl?.id) || init?.type !== "CallExpression" || !id(init.callee) || init.arguments.length !== 0)
    throw new AnchorMissing(`${fn.where} no longer opens with \`let <timeout> = <getTimeout>();\``);
  const local = decl.id.name, name = init.callee.name;
  // the request is sent from a closure inside the function, so nested functions count here
  const all = [], stack = [fn.node.body];
  while (stack.length) {
    const n = stack.pop();
    all.push(n);
    stack.push(...childrenOf(n));
  }
  const passes = all.some((n) => n.type === "ObjectProperty" && id(n.key, "timeout") && id(n.value, local));
  if (!passes) throw new AnchorMissing(`${fn.where} no longer sends its request with \`timeout: ${local}\``);
  const ast = await parseModule(tree, fn.file);
  const target = ast.program.body.map((n) => (n.type === "ExportNamedDeclaration" ? n.declaration : n)).find((n) => n?.type === "FunctionDeclaration" && id(n.id, name));
  if (!target) throw new AnchorMissing(`${fn.file}: ${name}, the timeout ${fn.name} reads, is not a top-level function of the same file`);
  return after("fold-timeout", { file: fn.file, node: ast.program, text: fn.text, where: `${fn.file}: ${name}` }, target, `useUpstreamApiTimeout(${name});`);
}

async function shapes(tree) {
  // grouped by file (patch.js keeps only the last few parses): engine, then cpc
  return [await formatShape(tree), await streamShape(tree), await retryHooksShape(tree), await foldTimeoutShape(tree), await canFallbackShape(tree), ...(await chainShapes(tree)), await configShape(tree)];
}

const importsFor = (s) => IMPORTS[s.key].map(([name, module]) => `import { ${name} } from "${specifier(s.file, module)}";`);

export default {
  id: ID,
  description: "marked provider errors print verbatim, are not re-sent, and never fall back across providers",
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
    for (const s of await shapes(tree)) {
      const marks = occurrences(s.text, `${mark(s.key)}\n`);
      if (marks !== 1) throw new AnchorMissing(`${s.file}: the provider-errors ${s.key} line occurs ${marks} times, not once`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      for (const statement of importsFor(s))
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    }
  },
};
