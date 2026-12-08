// Auto mode runs a registry model's calls as yolo while yolo is turned on (meow-auto-yolo.js says
// when; controller ruling 77). Two lines:
//   mark   the permission check (computeToolPermissionDecision) passes the context it checks with
//          through autoAsYolo right after building it: a call made by a registry model, in a
//          session that would decide it in auto mode, with yolo turned on, goes on with a copy of
//          the context marked `meowAutoYolo: true`; any other call keeps the context it had
//   view   upstream's per-call rewrite of the tool permission context (the function every reader
//          of the effective context ends in, getEffectiveToolPermissionContext's last step, which
//          already turns an auto-mode context into the mode a call was requested in) gives a marked
//          context bypass mode, after its own rewrites and only while those leave it in auto mode
//          with bypass available and not restricted
// So every mode-dependent branch of that one check, and of upstream's inner check it runs, sees
// bypass mode, and the call is decided as yolo decides it: patch 47's guard and every check
// upstream keeps in bypass mode. The session's mode in the app state stays auto.
// Each line ends `// meowcode: foreign-auto-yolo <key>`; every name in it is read from the shape
// around it.
import { AnchorMissing, ensureImport, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "foreign-auto-yolo";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const KEY = "meowAutoYolo"; // YOLO_KEY in meow-auto-yolo.js
const MODULE = "meow-auto-yolo.js";

// the permission check, as patch 77 finds it: the top-level statement holding this text
const PERMISSION_NEEDLE = "the server-side classifier does not run for this session (";
// upstream's rewrite of an auto-mode context into the mode its call was requested in
const AUTO_REWRITE_NEEDLE = '.mode !== "auto" || ';
const AUTO_REWRITE_NEEDLE_2 = ".forPromptShellCommand === true || ";

const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"]);
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);

// Every node under `node` (itself included); `skip` leaves a node and its children out.
function nodesUnder(node, skip = () => false) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== "string" || skip(n)) continue;
    out.push(n);
    for (const k in n) {
      if (NOT_CHILDREN.has(k)) continue;
      const v = n[k];
      if (Array.isArray(v)) for (const child of v) stack.push(child);
      else if (v && typeof v === "object" && typeof v.type === "string") stack.push(v);
    }
  }
  return out;
}

// Where a statement starting at `start` sits: its line's start and indentation.
function lineAt(text, start, where) {
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const indent = text.slice(lineStart, start);
  if (indent.trim()) throw new AnchorMissing(`${where}: the statement does not start a line`);
  return { lineStart, indent };
}

const plainParam = (p) => (p?.type === "Identifier" ? p.name : p?.type === "AssignmentPattern" && p.left.type === "Identifier" ? p.left.name : null);
// a call `<name>(...)` with `args` arguments
const callOf = (n, args) => n?.type === "CallExpression" && n.callee.type === "Identifier" && n.arguments.length === args;
const isMarked = (text, statement, key) => text.slice(statement.end, text.indexOf("\n", statement.end)) === ` ${mark(key)}`;

// The rewrite chain in the module of upstream's effective-context reader: the auto-mode rewrite
// (the function holding both needles), the one top-level function that returns a chain of
// rewrites over (<options>, <context>) with it innermost or inside, and the exported names of the
// functions that call that chain (the effective-context reader).
async function viewShape(tree) {
  const auto = await functionContaining(tree, AUTO_REWRITE_NEEDLE_2);
  const file = auto.file;
  const text = tree.read(file);
  if (!text.slice(auto.start, auto.end).includes(AUTO_REWRITE_NEEDLE)) throw new AnchorMissing(`${file}: ${auto.name} (holding ${JSON.stringify(AUTO_REWRITE_NEEDLE_2)}) no longer reads ${JSON.stringify(AUTO_REWRITE_NEEDLE)}`);
  const ast = await parseModule(tree, file);
  const decls = ast.program.body.filter((n) => n.type === "FunctionDeclaration");
  // `return <a>(<o>, <b>(<o>, ... <auto>(<o>, <t>) ...));`, this patch's line aside
  const chains = decls.filter((fn) => {
    const [o, t] = fn.params.map(plainParam);
    if (fn.params.length !== 2 || !o || !t) return false;
    const body = fn.body.body.filter((s) => !isMarked(text, s, "view"));
    if (body.length !== 1 || body[0].type !== "ReturnStatement") return false;
    let n = body[0].argument;
    let reaches = false;
    while (callOf(n, 2) && id(n.arguments[0], o)) {
      if (id(n.callee, auto.name)) reaches = true;
      if (id(n.arguments[1], t)) return reaches;
      n = n.arguments[1];
    }
    return false;
  });
  const where = `${file}: the rewrites of the effective permission context (around ${auto.name})`;
  if (chains.length !== 1) throw new AnchorMissing(`${where}: ${chains.length} functions read \`return <a>(<o>, ...${auto.name}(<o>, <t>)...);\`, not one`);
  const [node] = chains;
  const name = node.id.name;
  const [o, t] = node.params.map(plainParam);
  // the effective-context readers: top-level functions that call the chain, by their exported names
  const callers = decls.filter((fn) => fn !== node && nodesUnder(fn.body).some((n) => callOf(n, 2) && id(n.callee, name))).map((fn) => fn.id.name);
  const exported = new Map();
  for (const n of ast.program.body)
    if (n.type === "ExportNamedDeclaration" && !n.source) for (const s of n.specifiers) if (s.type === "ExportSpecifier" && callers.includes(s.local.name)) exported.set(s.exported.name ?? s.exported.value, s.local.name);
  if (!exported.size) throw new AnchorMissing(`${where}: no exported function reads the effective context through ${name}`);
  const [statement] = node.body.body;
  const { lineStart, indent } = lineAt(text, statement.start, where);
  const line = `${indent}if (${o}?.${KEY} === true) { let meowAuto = ${name}({ ...${o}, ${KEY}: false }, ${t}); return meowAuto?.mode === "auto" && meowAuto.isBypassPermissionsModeAvailable === true && meowAuto.restricted !== true ? { ...meowAuto, mode: "bypassPermissions" } : meowAuto; } ${mark("view")}\n`;
  return {
    key: "view", file, text, where: `${file}: ${name}`,
    edit: { at: lineStart, insert: line }, done: text.startsWith(line, lineStart), present: text.slice(node.start, node.end).includes(`${mark("view")}\n`),
    readers: exported, imports: [],
  };
}

// In the permission check, `var <check> = async (<tool>, <input>, <ctx>, ...) => { let <enriched> =
// { ...<ctx>, ..., permissionModeAtRequest: ... }; ...`: the line goes right after that statement
// and passes the context through autoAsYolo with <eff>, the effective-context reader the check
// reads `<eff>(<enriched>)` with (imported from the module the view line is in).
async function markShape(tree, view) {
  const file = fileWith(tree, PERMISSION_NEEDLE, "meowcode-engine.js");
  const text = tree.read(file);
  const ast = await parseModule(tree, file);
  const at = text.indexOf(PERMISSION_NEEDLE);
  if (text.indexOf(PERMISSION_NEEDLE, at + 1) >= 0) throw new AnchorMissing(`${file}: ${JSON.stringify(PERMISSION_NEEDLE)} occurs more than once`);
  const where = `${file}: the permission check (holding ${JSON.stringify(PERMISSION_NEEDLE)})`;
  const top = ast.program.body.find((n) => n.start <= at && at <= n.end);
  const fn = top?.type === "VariableDeclaration" && top.declarations.length === 1 ? top.declarations[0].init : null;
  if (fn?.type !== "ArrowFunctionExpression" || !fn.async || fn.body.type !== "BlockStatement") throw new AnchorMissing(`${where} is no longer \`var <check> = async (...) => { ... }\``);
  const ctx = plainParam(fn.params[2]);
  const [first] = fn.body.body;
  const d = first?.type === "VariableDeclaration" && first.kind === "let" && first.declarations.length === 1 ? first.declarations[0] : null;
  const props = d?.init?.type === "ObjectExpression" ? d.init.properties : [];
  if (!ctx || !id(d?.id) || props[0]?.type !== "SpreadElement" || !id(props[0].argument, ctx) || !props.some((p) => p.type === "ObjectProperty" && !p.computed && id(p.key, "permissionModeAtRequest")))
    throw new AnchorMissing(`${where} no longer starts with \`let <enriched> = { ...${ctx ?? "<ctx>"}, ..., permissionModeAtRequest: ... };\``);
  const enriched = d.id.name;
  // the effective-context reader: the local name the view module's export is imported under
  const imports = new Map();
  const viewSpec = specifier(file, view.file);
  for (const n of ast.program.body)
    if (n.type === "ImportDeclaration" && n.source.value === viewSpec)
      for (const s of n.specifiers) if (s.type === "ImportSpecifier" && view.readers.has(s.imported.name ?? s.imported.value)) imports.set(s.local.name, s.imported.name ?? s.imported.value);
  // nested functions are the check's own (upstream's callbacks): read them all
  const reads = new Set(nodesUnder(fn.body).filter((n) => callOf(n, 1) && id(n.arguments[0], enriched) && imports.has(n.callee.name)).map((n) => n.callee.name));
  if (reads.size !== 1) throw new AnchorMissing(`${where}: ${reads.size} effective-context readers from ${view.file} read \`<eff>(${enriched})\`, not one`);
  const [eff] = reads;
  const { indent } = lineAt(text, first.start, where);
  const insert = `\n${indent}${enriched} = autoAsYolo(${enriched}, ${eff}); ${mark("mark")}`;
  return {
    key: "mark", file, text, where,
    edit: { at: first.end, insert }, done: text.startsWith(`${insert}\n`, first.end), present: text.slice(fn.start, fn.end).includes(`${mark("mark")}\n`),
    imports: [`import { autoAsYolo } from "${specifier(file, MODULE)}";`],
  };
}

async function shapes(tree) {
  const view = await viewShape(tree);
  return [view, await markShape(tree, view)];
}

const occurrences = (text, needle) => text.split(needle).length - 1;

export default {
  id: ID,
  description: "auto mode decides a registry model's calls as yolo while yolo is turned on",
  async apply(tree) {
    for (const s of await shapes(tree)) {
      if (!s.done && !s.present) {
        const text = tree.read(s.file);
        tree.write(s.file, text.slice(0, s.edit.at) + s.edit.insert + text.slice(s.edit.at));
      }
      for (const statement of s.imports) ensureImport(tree, s.file, statement);
    }
  },
  async assert(tree) {
    for (const s of await shapes(tree)) {
      const marks = occurrences(s.text, `${mark(s.key)}\n`);
      if (marks !== 1) throw new AnchorMissing(`${s.file}: the ${ID} ${s.key} line occurs ${marks} times, not once`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      for (const statement of s.imports)
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    }
  },
};
