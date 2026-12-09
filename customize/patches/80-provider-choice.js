// Provider choice (spec section 4; section 3 patch 3): upstream's model choice answers from the
// registry. Each is one inserted line ending `// meowcode: provider-choice <key>`, anchored by
// the shape of the statement it goes before or after; every name in it is read from that shape.
// Every line is inert for an id the registry does not own.
//   alias             the alias switch: `gpt` (any case, with or without [1m]) resolves to its
//                     target, read from the registry on every call (never kept here)
//   validate          validateModel answers a registry id or alias from the registry (signed in,
//                     listed) instead of a server probe, after the empty-name and allowlist checks
//   picker            the /model picker gains one row per listed model of each provider signed in
//                     at start, after upstream's own rows and before its disabled ones
//   haiku-default     getDefaultHaikuModel, where it would fall to the main model, takes the Haiku
//                     default instead when the main model is a registry id
//   haiku-or-default  getHaikuModelOrDefault, normalizeHaikuModel and getAllowedModelOrDefault keep
//   haiku-normalize   the helper's own model where they would fall to a registry main model
//   haiku-allowed
//   cost              /cost prints a registry id's usage as plan-billed, not as a dollar cost
//   subagent          resolveSubagentModel never swaps a registry id for a permitted model or the
//                     parent's: a refused registry id is resolved and kept, so it fails with its
//                     provider's own line
//   access            the access fallback's host models (the session's models after a refusal from
//                     2.1.337, the accessFallbackModels flag setting before) give no host model to
//                     a request on a registry id and never offer a registry id as one (the access
//                     fallback bypasses the fallback chain's own guards)
// The Haiku lines sit only on the path that returns the main model, with that path's own
// condition repeated in front: the main model getter reads the settings, and a line at function
// entry would add that read to every helper call, some made before config reads are allowed.
import { AnchorMissing, ensureImport, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-choice";
const mark = (key) => `// meowcode: ${ID} ${key}`;

const CPC = "services/api/cloud/cloud-provider-cache.js";
const VALIDATION = "services/api/model-catalog/model-validation.js";
const PICKER = "sessions/get-enabled-model-options.js";
const ENGINE = "meowcode-engine.js";
// The files the patch writes (for tests).
export const CHOICE_FILES = [CPC, VALIDATION, PICKER, ENGINE];

const ALIAS_NEEDLE = "return getBestModel();";
const VALIDATE_NEEDLE = '"Model name cannot be empty"';
const PICKER_NEEDLE = "model-error-overrides picker hint failed: ";
const HAIKU_NEEDLE = "let smallFastModel = env.ANTHROPIC_SMALL_FAST_MODEL;";
const ALLOWED_NEEDLE = "[deniedModels] helper request for ";
const COST_NEEDLE = '"Usage by model:"';
const SUBAGENT_NEEDLE = '? "family_step_down" : "parent_inherit"';
const ACCESS_NEEDLE = '"tengu_mossy_crown"';
// patch 77's line in getDefaultHaikuModel, which this patch must leave as it is
const SMALL_FAST_MARK = "// meowcode: provider-helpers small-fast-model";

const IMPORTS = {
  alias: [["isForeignAlias", "meow-models.js"], ["aliasTarget", "meow-models.js"]],
  validate: [["foreignProviderOf", "meow-models.js"], ["foreignValidation", "meow-provider-choice.js"]],
  picker: [["foreignPickerRows", "meow-provider-choice.js"]],
  "haiku-default": [["foreignProviderOf", "meow-models.js"]],
  "haiku-or-default": [["foreignProviderOf", "meow-models.js"]],
  "haiku-normalize": [["foreignProviderOf", "meow-models.js"]],
  "haiku-allowed": [["foreignProviderOf", "meow-models.js"]],
  cost: [["foreignProviderOf", "meow-models.js"], ["foreignCostLabel", "meow-provider-choice.js"]],
  subagent: [["foreignProviderOf", "meow-models.js"]],
  access: [["foreignProviderOf", "meow-models.js"]],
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

// The nodes from `root` down to the deepest one whose range holds `start`, descending only through
// the nodes that hold it (sibling ranges never overlap), so a multi-MB module costs one path.
function pathTo(root, start) {
  const path = [root];
  for (let n = root; ;) {
    const next = childrenOf(n).find((c) => c.start <= start && start < c.end);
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

const describeFn = (file, name, how) => `${file}: ${name} (${how})`;

// The declaration functionContaining found, as an AST node.
async function declarationOf(tree, needle) {
  const hit = await functionContaining(tree, needle);
  const ast = await parseModule(tree, hit.file);
  const node = pathTo(ast.program, hit.start).find((n) => n.type === "FunctionDeclaration" && n.start === hit.start);
  if (!node) throw new AnchorMissing(`${hit.file}: no function declaration at ${hit.name}`);
  return { file: hit.file, name: hit.name, node, text: tree.read(hit.file), where: describeFn(hit.file, hit.name, `holding ${JSON.stringify(needle)}`) };
}

// The one top-level function declaration named `name` in `file`.
async function declarationNamed(tree, file, name) {
  const ast = await parseModule(tree, file);
  const hits = ast.program.body.filter((n) => n.type === "FunctionDeclaration" && n.id?.name === name);
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} top-level functions named ${name}, not one`);
  return { file, name, node: hits[0], text: tree.read(file), where: describeFn(file, name, "by name") };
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
// `<callee>()` with no arguments: the callee's name, or null.
const bareCall = (n) => (n?.type === "CallExpression" && id(n.callee) && n.arguments.length === 0 ? n.callee.name : null);
// `<callee>(<arg>)` with one plain argument named `arg`: the callee's name, or null.
const callOn = (n, arg) => (n?.type === "CallExpression" && id(n.callee) && n.arguments.length === 1 && id(n.arguments[0], arg) ? n.callee.name : null);
// `let <name> = <init>;` with one declarator: the declarator, or null.
const letOf = (n) => (n?.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 && n.declarations[0].id.type === "Identifier" ? n.declarations[0] : null);
const present = (text, node, key) => text.slice(node.start, node.end).includes(`${mark(key)}\n`);

function one(list, where, shape) {
  if (list.length !== 1) throw new AnchorMissing(`${where}: ${list.length} statements read \`${shape}\`, not one`);
  return list[0];
}

// A line that goes in right before `statement`.
function before(key, { file, node, text, where }, statement, line) {
  const { lineStart, indent } = lineAt(text, statement.start, where);
  const full = `${indent}${line} ${mark(key)}\n`;
  return { key, file, text, where, edit: { at: lineStart, insert: full }, done: text.slice(lineStart - full.length, lineStart) === full, present: present(text, node, key) };
}

// A line that goes in as the first statement of `block`.
function first(key, { file, node, text, where }, block, line) {
  const [statement] = block.body;
  if (!statement) throw new AnchorMissing(`${where}: the body is empty`);
  const { lineStart, indent } = lineAt(text, statement.start, where);
  const full = `${indent}${line} ${mark(key)}\n`;
  return { key, file, text, where, edit: { at: lineStart, insert: full }, done: text.startsWith(full, lineStart), present: present(text, node, key) };
}

// A line that goes in right after `statement`.
function after(key, { file, node, text, where }, statement, line) {
  const { indent } = lineAt(text, statement.start, where);
  const insert = `\n${indent}${line} ${mark(key)}`;
  return { key, file, text, where, edit: { at: statement.end, insert }, done: text.startsWith(`${insert}\n`, statement.end), present: present(text, node, key) };
}

// resolveModelAlias's switch: right after `let <h> = <g> ? <strip>(<o>).trim() : <o>;`.
async function aliasShape(tree) {
  const fn = await declarationOf(tree, ALIAS_NEEDLE);
  const decl = one(fn.node.body.body.filter((n) => {
    const e = letOf(n)?.init;
    return e?.type === "ConditionalExpression" && id(e.test) && id(e.alternate)
      && e.consequent.type === "CallExpression" && e.consequent.arguments.length === 0 && e.consequent.callee.type === "MemberExpression" && id(e.consequent.callee.property, "trim")
      && callOn(e.consequent.callee.object, e.alternate.name) !== null;
  }), fn.where, "let <h> = <g> ? <strip>(<o>).trim() : <o>;");
  const h = decl.declarations[0].id.name;
  return after("alias", fn, decl, `if (isForeignAlias(${h})) return aliasTarget(${h}) ?? ${h};`);
}

// validateModel: right before `if (!<options>.forceServerProbe) {`, the trimmed name being the
// function's `let <t> = <p1>.trim();`.
async function validateShape(tree) {
  const fn = await declarationOf(tree, VALIDATE_NEEDLE);
  const [p1, options] = fn.node.params.map(plainParam);
  if (!p1 || !options) throw new AnchorMissing(`${fn.where} no longer takes the model name and the options as two plain parameters`);
  const body = fn.node.body.body;
  const trimmed = one(body.filter((n) => {
    const e = letOf(n)?.init;
    return e?.type === "CallExpression" && e.arguments.length === 0 && e.callee.type === "MemberExpression" && id(e.callee.object, p1) && id(e.callee.property, "trim");
  }), fn.where, `let <t> = ${p1}.trim();`);
  const probe = one(body.filter((n) => n.type === "IfStatement" && n.test.type === "UnaryExpression" && n.test.operator === "!"
    && n.test.argument.type === "MemberExpression" && !n.test.argument.computed && id(n.test.argument.object, options) && id(n.test.argument.property, "forceServerProbe")), fn.where, `if (!${options}.forceServerProbe) {`);
  if (probe.start < trimmed.end) throw new AnchorMissing(`${fn.where}: the forceServerProbe check comes before the name is trimmed`);
  const t = trimmed.declarations[0].id.name;
  return before("validate", fn, probe, `if (foreignProviderOf(${t})) return foreignValidation(${t});`);
}

// buildModelPickerOptions: right before `let <d> = <o>.filter(option => option.disabled === true);`,
// <o> being one of the function's own `let` bindings.
async function pickerShape(tree) {
  const fn = await declarationOf(tree, PICKER_NEEDLE);
  const body = fn.node.body.body;
  const disabled = one(body.filter((n) => {
    const e = letOf(n)?.init;
    const arrow = e?.arguments?.[0];
    const x = plainParam(arrow?.params?.[0]);
    return e?.type === "CallExpression" && e.callee.type === "MemberExpression" && id(e.callee.object) && id(e.callee.property, "filter") && e.arguments.length === 1
      && arrow?.type === "ArrowFunctionExpression" && arrow.params.length === 1 && !!x && arrow.body.type === "BinaryExpression" && arrow.body.operator === "==="
      && arrow.body.left.type === "MemberExpression" && id(arrow.body.left.object, x) && id(arrow.body.left.property, "disabled")
      && arrow.body.right.type === "BooleanLiteral" && arrow.body.right.value === true;
  }), fn.where, "let <d> = <o>.filter(option => option.disabled === true);");
  const o = disabled.declarations[0].init.callee.object.name;
  one(body.filter((n) => letOf(n)?.id.name === o), fn.where, `let ${o} = ...;`);
  return before("picker", fn, disabled, `${o} = [...${o}, ...foreignPickerRows(${o})];`);
}

// The Haiku functions. getDefaultHaikuModel names the other three and the main model getter:
//   if (!<override>()) { ...; return <main>(); }        the fallback to the main model
//   if (<v> !== undefined) { return <norm>(<id>(<v>)); }  normalizeHaikuModel
//   return ... : <orDefault>(<haiku2>());               getHaikuModelOrDefault, the Haiku default
async function haikuShapes(tree) {
  const fn = await declarationOf(tree, HAIKU_NEEDLE);
  const body = fn.node.body.body;
  const fallback = one(body.filter((n) => n.type === "IfStatement" && !n.alternate && n.test.type === "UnaryExpression" && n.test.operator === "!" && bareCall(n.test.argument)
    && n.consequent.type === "BlockStatement" && n.consequent.body.at(-1)?.type === "ReturnStatement" && bareCall(n.consequent.body.at(-1).argument)), fn.where, "if (!<override>()) { ...; return <main>(); }");
  const fallbackReturn = fallback.consequent.body.at(-1);
  const main = bareCall(fallbackReturn.argument);
  const last = body.at(-1);
  const alt = last?.type === "ReturnStatement" && last.argument?.type === "ConditionalExpression" ? last.argument.alternate : null;
  const orDefault = alt?.type === "CallExpression" && id(alt.callee) && alt.arguments.length === 1 ? alt.callee.name : null;
  const haiku2 = orDefault && bareCall(alt.arguments[0]);
  if (!haiku2) throw new AnchorMissing(`${fn.where} no longer ends with \`return ... : <orDefault>(<haiku2>());\``);
  const smallFast = one(body.filter((n) => {
    const e = letOf(n)?.init;
    return e?.type === "MemberExpression" && !e.computed && id(e.object) && id(e.property, "ANTHROPIC_SMALL_FAST_MODEL");
  }), fn.where, "let <v> = <env>.ANTHROPIC_SMALL_FAST_MODEL;");
  const v = smallFast.declarations[0].id.name;
  const normIf = one(body.filter((n) => n.type === "IfStatement" && n.consequent.type === "BlockStatement" && n.consequent.body.length === 1 && n.consequent.body[0].type === "ReturnStatement"
    && n.consequent.body[0].argument?.type === "CallExpression" && id(n.consequent.body[0].argument.callee) && n.consequent.body[0].argument.arguments.length === 1
    && callOn(n.consequent.body[0].argument.arguments[0], v) !== null), fn.where, `if (...) { return <norm>(<id>(${v})); }`);
  const norm = normIf.consequent.body[0].argument.callee.name;

  // `return <denied>(<p1>) ? <main>() : <p1>;` as the function's last statement: the line goes
  // right before it, repeating its condition.
  const deniedOrMain = async (key, name) => {
    const f = await declarationNamed(tree, fn.file, name);
    const p1 = plainParam(f.node.params[0]);
    const ret = f.node.body.body.at(-1);
    const e = ret?.type === "ReturnStatement" ? ret.argument : null;
    const denied = e?.type === "ConditionalExpression" ? callOn(e.test, p1) : null;
    if (!p1 || !denied || bareCall(e.consequent) !== main || !id(e.alternate, p1))
      throw new AnchorMissing(`${f.where} no longer ends with \`return <denied>(${p1}) ? ${main}() : ${p1};\``);
    return before(key, f, ret, `if (${denied}(${p1}) && foreignProviderOf(${main}())) return ${p1};`);
  };

  // getAllowedModelOrDefault: right before `let <d> = <main>();`, which follows its early return
  const allowedFn = await declarationOf(tree, ALLOWED_NEEDLE);
  const p1 = plainParam(allowedFn.node.params[0]);
  if (!p1) throw new AnchorMissing(`${allowedFn.where} no longer takes the model as a plain first parameter`);
  const allowedBody = allowedFn.node.body.body;
  const dm = one(allowedBody.filter((n) => bareCall(letOf(n)?.init) === main), allowedFn.where, `let <d> = ${main}();`);
  const early = allowedBody.slice(0, allowedBody.indexOf(dm)).some((n) => n.type === "IfStatement" && n.consequent.type === "BlockStatement" && n.consequent.body.some((s) => s.type === "ReturnStatement" && id(s.argument, p1)));
  if (!early) throw new AnchorMissing(`${allowedFn.where}: no \`if (...) { return ${p1}; }\` before \`let <d> = ${main}();\``);

  const shapes = [
    before("haiku-default", fn, fallbackReturn, `if (foreignProviderOf(${main}())) return ${haiku2}();`),
    await deniedOrMain("haiku-or-default", orDefault),
    await deniedOrMain("haiku-normalize", norm),
    before("haiku-allowed", allowedFn, dm, `if (foreignProviderOf(${main}())) return ${p1};`),
  ];
  // patch 77's line, when there, must still read as it wrote it
  const { indent } = lineAt(fn.text, smallFast.start, fn.where);
  shapes[0].smallFast = { has: fn.text.slice(fn.node.start, fn.node.end).includes(SMALL_FAST_MARK), line: `\n${indent}if (foreignProviderOf(${v})) ${v} = undefined; ${SMALL_FAST_MARK}\n`, at: smallFast.end };
  return shapes;
}

// formatUsageByModel: right after the loop's `` let <f2> = `  ${<fmt>(<u>)} (${<fc>(<u>.costUSD)})`; ``,
// in `for (let [<m>, <u>] of ...)`.
async function costShape(tree) {
  const fn = await declarationOf(tree, COST_NEEDLE);
  const hits = [];
  for (const loop of fn.node.body.body) {
    const left = loop.type === "ForOfStatement" && loop.left.type === "VariableDeclaration" && loop.left.kind === "let" && loop.left.declarations.length === 1 ? loop.left.declarations[0].id : null;
    if (left?.type !== "ArrayPattern" || left.elements.length !== 2 || loop.body.type !== "BlockStatement") continue;
    const [mNode, uNode] = left.elements;
    if (!id(mNode) || !id(uNode)) continue;
    for (const n of loop.body.body) {
      const e = letOf(n)?.init;
      if (e?.type !== "TemplateLiteral" || e.expressions.length !== 2) continue;
      const fmt = callOn(e.expressions[0], uNode.name);
      const cost = e.expressions[1];
      const fc = cost.type === "CallExpression" && id(cost.callee) && cost.arguments.length === 1 && cost.arguments[0].type === "MemberExpression"
        && id(cost.arguments[0].object, uNode.name) && id(cost.arguments[0].property, "costUSD") ? cost.callee.name : null;
      const quasis = e.quasis.map((q) => q.value.raw);
      if (fmt && fc && JSON.stringify(quasis) === JSON.stringify(["  ", " (", ")"])) hits.push({ n, m: mNode.name, u: uNode.name, fmt });
    }
  }
  const { n, m, u, fmt } = one(hits, fn.where, "for (let [<m>, <u>] of ...) { let <f2> = `  ${<fmt>(<u>)} (${<fc>(<u>.costUSD)})`; ... }");
  const f2 = n.declarations[0].id.name;
  return after("cost", fn, n, `if (foreignProviderOf(${m})) ${f2} = \`  \${${fmt}(${u})} (\${foreignCostLabel(${m})})\`;`);
}

// resolveSubagentModel: first inside `let <rd> = (<req>, <newest>, <orig> = <req>) => { ... }`,
// resolving with the callee of that arrow's own `<strip>(<resolve>(<orig>))`.
async function subagentShape(tree) {
  const fn = await declarationOf(tree, SUBAGENT_NEEDLE);
  const decl = one(fn.node.body.body.filter((n) => {
    const a = letOf(n)?.init;
    return a?.type === "ArrowFunctionExpression" && a.params.length === 3 && id(a.params[0]) && id(a.params[1]) && a.params[2].type === "AssignmentPattern"
      && id(a.params[2].left) && id(a.params[2].right, a.params[0].name) && a.body.type === "BlockStatement";
  }), fn.where, "let <rd> = (<req>, <newest>, <orig> = <req>) => { ... };");
  const arrow = decl.declarations[0].init;
  const orig = arrow.params[2].left.name;
  const resolves = new Set(ownNodes(arrow.body).filter((n) => n.type === "CallExpression" && id(n.callee) && n.arguments.length === 1 && callOn(n.arguments[0], orig) !== null)
    .map((n) => n.arguments[0].callee.name));
  if (resolves.size !== 1) throw new AnchorMissing(`${fn.where}: ${resolves.size} callees read \`<strip>(<resolve>(${orig}))\` in the arrow, not one`);
  const [resolve] = resolves;
  return first("subagent", fn, arrow.body, `if (foreignProviderOf(${orig})) return ${resolve}(${orig});`);
}

// resolveAccessFallbackModel(<chain>, <index>, <current>, <hosts> = []): right after its
// `let <hm> = <hosts>.length > 0 && <gate>(<current>) ? <hosts> : [];`, the host models for this
// request, <gate> being the host models' first-party gate (the function holding the
// "tengu_mossy_crown" flag). Until 2.1.330 the gate and the list lived in one function,
// getHostModelFallbackInfo(<index>, <current>), whose `let <hm> = ... ? <config>.models : [];` the
// line followed.
async function accessShape(tree) {
  const gate = await declarationOf(tree, ACCESS_NEEDLE);
  const fn = await declarationOf(tree, `&& ${gate.name}(`);
  const where = `${fn.where}, the host models of ${gate.name}`;
  const hits = fn.node.body.body.flatMap((n) => {
    const d = letOf(n);
    const e = d?.init;
    const test = e?.type === "ConditionalExpression" && e.test.type === "LogicalExpression" && e.test.operator === "&&" ? e.test : null;
    const current = test && test.right.type === "CallExpression" && id(test.right.callee, gate.name) && test.right.arguments.length === 1 && id(test.right.arguments[0]) ? test.right.arguments[0].name : null;
    const hosts = current && id(e.consequent) ? e.consequent.name : null;
    return hosts && e.alternate.type === "ArrayExpression" && e.alternate.elements.length === 0 && fn.node.params.map(plainParam).includes(current) ? [{ n, current }] : [];
  });
  const { n, current } = one(hits, where, `let <hm> = <hosts>.length > 0 && ${gate.name}(<current>) ? <hosts> : [];`);
  const hm = n.declarations[0].id.name;
  return after("access", { ...fn, where }, n, `${hm} = foreignProviderOf(${current}) ? [] : ${hm}.filter((m) => !foreignProviderOf(m));`);
}

async function shapes(tree) {
  // grouped by file (patch.js keeps only the last few parses)
  return [await aliasShape(tree), ...(await haikuShapes(tree)), await validateShape(tree), await pickerShape(tree), await costShape(tree), await subagentShape(tree), await accessShape(tree)];
}

const occurrences = (text, needle) => text.split(needle).length - 1;
const importsFor = (s) => IMPORTS[s.key].map(([name, module]) => `import { ${name} } from "${specifier(s.file, module)}";`);

export default {
  id: ID,
  description: "model choice answers from the registry: the gpt alias, /model, the picker, helper fallbacks, /cost and subagents",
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
      if (marks !== 1) throw new AnchorMissing(`${s.file}: the provider-choice ${s.key} line occurs ${marks} times, not once`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      for (const statement of importsFor(s))
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
      if (s.smallFast?.has && (occurrences(s.text, SMALL_FAST_MARK) !== 1 || !s.text.startsWith(s.smallFast.line, s.smallFast.at)))
        throw new AnchorMissing(`${s.where}: patch 77's small-fast-model line is no longer ${JSON.stringify(s.smallFast.line.trim())} right after the ANTHROPIC_SMALL_FAST_MODEL read`);
    }
  },
};
