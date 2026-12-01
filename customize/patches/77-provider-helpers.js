// Provider helpers (spec section 3, "Calls outside the main loop"): upstream's helper calls that
// use the main model stay on the first-party models when the main model is a registry id.
//   web-search          WebSearch's model choice takes Haiku, as its feature flag would
//   advisor             the advisor is off when the main model or the advisor model is a registry id
//   classifier          the auto-mode classifier runs on the foreignClassifierModel setting,
//                       resolved to a full id (classifierModelId in meow-subagent-settings.js)
//   server-role         a tool call made by a registry model gets no API-side verdict: upstream's
//                       per-call role refinement returns "off" for it, so its actions go to the
//                       local classifier, main loop and subagents alike (the model is the one on
//                       the assistant message that made the call)
//   server-queue        and the permission check does not wait in the API-only queue for it
//   local-check         upstream's switch that turns its own local classifier off (in favour of the
//                       API-side one) stays off while the main loop model is a registry id; it is
//                       session-wide and sees no call, so it reads the main loop model
//   classifier-setting  CLAUDE_CODE_AUTO_MODE_MODEL (and the server-configured classifier model)
//                       ignore a registry id
//   small-fast-model    ANTHROPIC_SMALL_FAST_MODEL ignores a registry id
//   forks               prompt_suggestion, resume_cache_warm, auto_dream and away_summary return
//                       nothing, before their first request (foreignForkOff in meow-models.js)
// Each is one inserted line ending `// meowcode: provider-helpers <key>`, anchored by the shape of
// the statement it goes before or after; every name in it is read from that shape.
import { AnchorMissing, ensureImport, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-helpers";
const mark = (key) => `// meowcode: ${ID} ${key}`;

const WEB_SEARCH_NEEDLE = 'getFeatureValue("tengu_plum_vx3", false)';
const ADVISOR_NEEDLE = "return advisorModel !== undefined && isAdvisorToolAvailable() && supportsAdvisor(baseModel) ? advisorModel : undefined;";
const CLASSIFIER_NEEDLE = '"env:shadowed"';
const PROBE = '.externalSonnet5Probe !== "demoted"';
const SETTING_NEEDLE = "getSelectableConfiguredModel(model, configKey)";
const SMALL_FAST_NEEDLE = "let smallFastModel = env.ANTHROPIC_SMALL_FAST_MODEL;";
const FORKS_NEEDLE = "forkContextMessages,\n    advisorModel,";
// the per-call role refinement: (role, assistant message, tool use id, context) -> role
const ROLE_NEEDLE = '.resumedScriptCall === undefined) {\n    return "off";\n  }\n  return ';
const PERMISSION_NEEDLE = "the server-side classifier does not run for this session (";
const LOCAL_SWITCH_NEEDLE = 'others: ["direct", "all", "direct_and_handoffs", "all_and_handoffs"]';
// the session's main loop model getter, an upstream module found by its declaration (it moves)
const MAIN_MODEL_NEEDLE = "\nfunction getMainLoopModel() {\n";

const importOf = (file, name, module) => `import { ${name} } from "${specifier(file, module)}";`;
const IMPORTS = {
  "web-search": [["foreignProviderOf", "meow-models.js"]],
  advisor: [["foreignProviderOf", "meow-models.js"]],
  classifier: [["foreignProviderOf", "meow-models.js"], ["readSubagentSettings", "meow-subagent-settings.js"], ["classifierModelId", "meow-subagent-settings.js"]],
  "server-role": [["foreignProviderOf", "meow-models.js"]],
  "server-queue": [["foreignProviderOf", "meow-models.js"]],
  "local-check": [["readsForeignModel", "meow-models.js"]],
  "classifier-setting": [["foreignProviderOf", "meow-models.js"]],
  "small-fast-model": [["foreignProviderOf", "meow-models.js"]],
  forks: [["foreignForkOff", "meow-models.js"]],
};

// WebSearch's model-choice arrow: `() => { let <z> = getFeatureValue(...); return { useHaiku:
// <z>, model: <z> ? <haiku>() : <loop> }; }`, with the web-search line between the two when
// patched. Groups: indent, z, the patched line, haiku, loop.
const WEB_SEARCH_SHAPE = new RegExp(
  String.raw`\(\) => \{\n([ \t]*)let ([\w$]+) = getFeatureValue\("tengu_plum_vx3", false\);\n` +
    String.raw`((?:\1[^\n]*// meowcode: provider-helpers web-search\n)?)` +
    String.raw`\1return \{\n\1  useHaiku: \2,\n\1  model: \2 \? ([\w$]+)\(\) : ([^\n]+)\n\1\};\n[ \t]*\}`,
  "g",
);

function webSearchMatch(text, where) {
  const hits = [...text.matchAll(WEB_SEARCH_SHAPE)];
  if (hits.length !== 1) throw new AnchorMissing(`${where}: ${hits.length} arrows read \`() => { let <z> = ${WEB_SEARCH_NEEDLE}; return { useHaiku: <z>, model: <z> ? <haiku>() : <loop> }; }\`, not one`);
  return hits[0];
}

// The source of WebSearch's model-choice arrow, for tests.
export function webSearchChoice(text) {
  return webSearchMatch(text, "WebSearch")[0];
}

function webSearchShape(tree) {
  const file = fileWith(tree, WEB_SEARCH_NEEDLE, "agent/tasks/task-registry.js");
  const text = tree.read(file);
  const m = webSearchMatch(text, file);
  const [, indent, z, patched, , loop] = m;
  const line = `${indent}${z} ||= foreignProviderOf(${loop}) !== null; ${mark("web-search")}\n`;
  // right after the `let <z> = ...;` line
  const at = m.index + m[0].indexOf("\n", m[0].indexOf(WEB_SEARCH_NEEDLE)) + 1;
  return { key: "web-search", file, text, where: `${file}: WebSearch's model choice`, edit: { at, insert: line }, done: patched === line, present: patched !== "" };
}

// Keys of a babel node that never hold a child node the patch looks for.
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);

// Every AST node under `node`, itself included, in no set order; `skip` leaves out a node and its
// children. An explicit stack: callers pass one function, never a whole module.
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

// The function declaration starting at `start`, reached by descending only through the nodes whose
// range holds it (sibling ranges never overlap), so a multi-MB module costs one path, not a walk.
function declarationAt(program, start) {
  let n = program;
  descend: while (n) {
    if (n.type === "FunctionDeclaration" && n.start === start) return n;
    for (const k in n) {
      if (NOT_CHILDREN.has(k)) continue;
      const v = n[k];
      for (const child of Array.isArray(v) ? v : [v])
        if (child && typeof child === "object" && typeof child.type === "string" && child.start <= start && start < child.end) {
          n = child;
          continue descend;
        }
    }
    return null;
  }
  return null;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod"]);

// The declaration functionContaining found, as an AST node.
async function declarationOf(tree, needle) {
  const hit = await functionContaining(tree, needle);
  const ast = await parseModule(tree, hit.file);
  const node = declarationAt(ast.program, hit.start);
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
const present = (text, node, key) => text.slice(node.start, node.end).includes(`${mark(key)}\n`);

// A line that goes in as the function's first statement.
function first(key, { file, node, text, where }, line) {
  const [statement] = node.body.body;
  if (!statement) throw new AnchorMissing(`${where} has an empty body`);
  const { lineStart, indent } = lineAt(text, statement.start, where);
  const full = `${indent}${line} ${mark(key)}\n`;
  return { key, file, text, where, edit: { at: lineStart, insert: full }, done: text.startsWith(full, lineStart), present: present(text, node, key) };
}

// A line that goes in right after `statement` (an existing statement of the function).
function after(key, { file, node, text, where }, statement, line) {
  const { indent } = lineAt(text, statement.start, where);
  const insert = `\n${indent}${line} ${mark(key)}`;
  return { key, file, text, where, edit: { at: statement.end, insert }, done: text.startsWith(`${insert}\n`, statement.end), present: present(text, node, key) };
}

// The one top-level statement of the function matching `test`, or AnchorMissing naming `shape`.
function statementOf({ node, where }, test, shape) {
  const hits = node.body.body.filter(test);
  if (hits.length !== 1) throw new AnchorMissing(`${where}: ${hits.length} statements read \`${shape}\`, not one`);
  return hits[0];
}

// `let <name> = <init>;` with one declarator: the declarator, or null.
const letOf = (n) => (n.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 && n.declarations[0].id.type === "Identifier" ? n.declarations[0] : null);

async function advisorShape(tree) {
  const fn = await declarationOf(tree, ADVISOR_NEEDLE);
  const [p1, p2] = fn.node.params.map(plainParam);
  if (!p1 || !p2 || fn.node.params.length !== 2) throw new AnchorMissing(`${fn.where} no longer takes the advisor model and the base model as two plain parameters`);
  return first("advisor", fn, `if (foreignProviderOf(${p1}) || foreignProviderOf(${p2})) return undefined;`);
}

async function classifierShape(tree) {
  const fn = await declarationOf(tree, CLASSIFIER_NEEDLE);
  const { node, text, where } = fn;
  const dmDecl = statementOf(fn, (n) => {
    const d = letOf(n);
    return !!d && d.init?.type === "CallExpression" && id(d.init.callee, "getDefaultModel") && d.init.arguments.length === 0;
  }, "let <dm> = getDefaultModel();");
  const dm = dmDecl.declarations[0].id.name;
  const last = node.body.body.at(-1);
  const value = last?.type === "ReturnStatement" && last.argument?.type === "ObjectExpression"
    ? last.argument.properties.find((p) => p.type === "ObjectProperty" && !p.computed && id(p.key, "value"))?.value : null;
  if (value?.type !== "CallExpression" || value.callee.type !== "Identifier" || value.arguments.length !== 1 || !id(value.arguments[0], dm))
    throw new AnchorMissing(`${where} no longer ends with \`return { value: <alias>(${dm}), ... };\``);
  const alias = value.callee.name;
  const probe = statementOf(fn, (n) => text.slice(n.start, n.end).includes(PROBE), `<statement holding ${PROBE}>`);
  if (probe.start < dmDecl.end) throw new AnchorMissing(`${where}: the ${PROBE} statement comes before \`let ${dm} = getDefaultModel();\``);
  const { lineStart, indent } = lineAt(text, probe.start, where);
  const full = `${indent}if (foreignProviderOf(${dm})) return { value: ${alias}(classifierModelId(readSubagentSettings().foreignClassifierModel)), src: "default" }; ${mark("classifier")}\n`;
  return { key: "classifier", file: fn.file, text, where, edit: { at: lineStart, insert: full }, done: text.slice(lineStart - full.length, lineStart) === full, present: present(text, node, "classifier") };
}

async function settingShape(tree) {
  const fn = await declarationOf(tree, SETTING_NEEDLE);
  const p1 = plainParam(fn.node.params[0]);
  if (!p1) throw new AnchorMissing(`${fn.where} no longer takes the model as a plain first parameter`);
  return first("classifier-setting", fn, `if (foreignProviderOf(${p1})) return;`);
}

async function smallFastShape(tree) {
  const fn = await declarationOf(tree, SMALL_FAST_NEEDLE);
  const statement = statementOf(fn, (n) => {
    const d = letOf(n);
    return !!d && d.init?.type === "MemberExpression" && !d.init.computed && d.init.object.type === "Identifier" && id(d.init.property, "ANTHROPIC_SMALL_FAST_MODEL");
  }, "let <v> = <env>.ANTHROPIC_SMALL_FAST_MODEL;");
  const v = statement.declarations[0].id.name;
  return after("small-fast-model", fn, statement, `if (foreignProviderOf(${v})) ${v} = undefined;`);
}

async function forksShape(tree) {
  const fn = await declarationOf(tree, FORKS_NEEDLE);
  const { node, where } = fn;
  const [param] = node.params;
  const labelProp = param?.type === "ObjectPattern" ? param.properties.find((p) => p.type === "ObjectProperty" && !p.computed && id(p.key, "forkLabel")) : null;
  const label = labelProp && plainParam(labelProp.value);
  if (!label) throw new AnchorMissing(`${where} no longer binds forkLabel in its parameter destructure`);
  const usage = statementOf(fn, (n) => {
    const d = letOf(n);
    return !!d && d.init?.type === "ObjectExpression" && d.init.properties.length === 1 && d.init.properties[0].type === "SpreadElement" && id(d.init.properties[0].argument, "DEFAULT_USAGE");
  }, "let <tu> = { ...DEFAULT_USAGE };");
  const loop = statementOf(fn, (n) => {
    const d = letOf(n);
    const e = d?.init;
    return !!e && e.type === "LogicalExpression" && e.operator === "??" && e.left.type === "Identifier" && e.right.type === "MemberExpression" && !e.right.computed
      && e.right.object.type === "Identifier" && id(e.right.property, "loopModel");
  }, "let <lm> = <fm> ?? <ctx>.loopModel;");
  if (usage.end > loop.start) throw new AnchorMissing(`${where}: \`let <tu> = { ...DEFAULT_USAGE };\` no longer comes before the loop model`);
  const shape = after("forks", fn, loop, `if (foreignForkOff(${label}, ${loop.declarations[0].id.name})) return { messages: [], totalUsage: ${usage.declarations[0].id.name} };`);
  // the first await the function itself runs (nested functions are not its own)
  const awaits = nodesUnder(node.body, (n) => FUNCTIONS.has(n.type)).filter((n) => n.type === "AwaitExpression" || (n.type === "ForOfStatement" && n.await));
  shape.firstAwait = awaits.length ? Math.min(...awaits.map((n) => n.start)) : Infinity;
  return shape;
}

async function roleShape(tree) {
  const fn = await declarationOf(tree, ROLE_NEEDLE);
  const params = fn.node.params.map(plainParam);
  if (params.length !== 4 || params.some((p) => !p)) throw new AnchorMissing(`${fn.where} no longer takes (role, message, tool use id, context) as four plain parameters`);
  return { ...first("server-role", fn, `if (foreignProviderOf(${params[1]}?.message?.model)) return "off";`), refiner: fn.name };
}

// In the permission check: `let <role> = getServerClassifierRole(<ctx>.mode);`, the call's own
// role `let <mode> = <refiner>(..., <msg>, <id>, <ctx>);`, and the API-only queue switches
// `let <mr> = <epe>(<ctx>.mode, <role>, ...) || ...;` and `let <co> = <a> ? <epe>(<ctx>.mode, <role>) : <mr>;`.
// The line goes right after the last: those two would otherwise leave a call without an API
// verdict waiting for one that never comes.
async function queueShape(tree, refiner) {
  // upstream holds the check in a top-level `var <name> = async (...) => { ... }`, not a function
  // declaration: take the top-level statement holding the needle, then the innermost function
  // holding the statements below (all four must share it)
  const file = fileWith(tree, PERMISSION_NEEDLE, "meowcode-engine.js");
  const text = tree.read(file);
  const ast = await parseModule(tree, file);
  const at = text.indexOf(PERMISSION_NEEDLE);
  if (text.indexOf(PERMISSION_NEEDLE, at + 1) >= 0) throw new AnchorMissing(`${file}: ${JSON.stringify(PERMISSION_NEEDLE)} occurs more than once`);
  const top = ast.program.body.find((n) => n.start <= at && at <= n.end);
  const where = `${file}: the permission check (holding ${JSON.stringify(PERMISSION_NEEDLE)})`;
  const all = nodesUnder(top);
  const functions = all.filter((n) => FUNCTIONS.has(n.type));
  const innermost = (n) => functions.filter((f) => f.start <= n.start && n.end <= f.end).reduce((a, b) => (b.start >= a.start ? b : a));
  const declarators = all.filter((n) => n.type === "VariableDeclaration" && n.kind === "let" && n.declarations.length === 1 && n.declarations[0].id.type === "Identifier");
  const init = (d) => d.declarations[0].init;
  const one = (list, shape) => {
    if (list.length !== 1) throw new AnchorMissing(`${where}: ${list.length} statements read \`${shape}\`, not one`);
    return list[0];
  };
  const roleDecl = one(declarators.filter((d) => init(d)?.type === "CallExpression" && id(init(d).callee, "getServerClassifierRole") && init(d).arguments.length === 1 && init(d).arguments[0].type === "MemberExpression" && id(init(d).arguments[0].property, "mode")), "let <role> = getServerClassifierRole(<ctx>.mode);");
  const role = roleDecl.declarations[0].id.name;
  const modeDecl = one(declarators.filter((d) => init(d)?.type === "CallExpression" && id(init(d).callee, refiner) && init(d).arguments.length === 4 && init(d).arguments[1].type === "Identifier"), `let <mode> = ${refiner}(<role>, <msg>, <id>, <ctx>);`);
  const msg = init(modeDecl).arguments[1].name;
  const coDecl = one(declarators.filter((d) => {
    const e = init(d);
    return e?.type === "ConditionalExpression" && e.consequent.type === "CallExpression" && e.consequent.callee.type === "Identifier" && e.consequent.arguments.length === 2
      && e.consequent.arguments[0].type === "MemberExpression" && id(e.consequent.arguments[0].property, "mode") && id(e.consequent.arguments[1], role) && e.alternate.type === "Identifier";
  }), `let <co> = <a> ? <epe>(<ctx>.mode, ${role}) : <mr>;`);
  const epe = init(coDecl).consequent.callee.name;
  const mr = init(coDecl).alternate.name;
  const mrDecl = one(declarators.filter((d) => d.declarations[0].id.name === mr), `let ${mr} = ...;`);
  const head = init(mrDecl)?.type === "LogicalExpression" ? init(mrDecl).left : init(mrDecl);
  if (head?.type !== "CallExpression" || !id(head.callee, epe) || !id(head.arguments[1], role)) throw new AnchorMissing(`${where}: \`let ${mr}\` no longer starts with ${epe}(<ctx>.mode, ${role}, ...)`);
  if (!(roleDecl.end <= modeDecl.start && modeDecl.end <= mrDecl.start && mrDecl.end <= coDecl.start)) throw new AnchorMissing(`${where}: the role, call role and queue statements are out of order`);
  const node = innermost(roleDecl);
  if ([modeDecl, mrDecl, coDecl].some((d) => innermost(d) !== node)) throw new AnchorMissing(`${where}: the role, call role and queue statements are no longer in one function`);
  return after("server-queue", { file, node, text, where }, coDecl, `if (foreignProviderOf(${msg}?.message?.model)) ${mr} = ${coDecl.declarations[0].id.name} = false;`);
}

// The local-check switch: a function whose body holds one top-level try; the line is that try
// block's first statement. readsForeignModel swallows a throw from the getter, so a failed read
// leaves the switch to upstream's own logic below, never to its catch.
async function localCheckShape(tree) {
  const fn = await declarationOf(tree, LOCAL_SWITCH_NEEDLE);
  const tries = fn.node.body.body.filter((n) => n.type === "TryStatement");
  if (tries.length !== 1) throw new AnchorMissing(`${fn.where}: ${tries.length} top-level try statements, not one`);
  const getter = fileWith(tree, MAIN_MODEL_NEEDLE, "services/api/cloud/cloud-provider-cache.js");
  const shape = first("local-check", { ...fn, node: { ...tries[0].block, start: fn.node.start, end: fn.node.end, body: tries[0].block } }, "if (readsForeignModel(getMainLoopModel)) return false;");
  return { ...shape, extraImports: [`import { getMainLoopModel } from "${specifier(fn.file, getter)}";`] };
}

async function shapes(tree) {
  // grouped by file (patch.js keeps only the last few parses)
  const role = await roleShape(tree);
  return [webSearchShape(tree), await advisorShape(tree), await classifierShape(tree), await settingShape(tree), await forksShape(tree), role, await queueShape(tree, role.refiner), await smallFastShape(tree), await localCheckShape(tree)];
}

const occurrences = (text, needle) => text.split(needle).length - 1;
const importsFor = (s) => [...IMPORTS[s.key].map(([name, module]) => importOf(s.file, name, module)), ...(s.extraImports ?? [])];

export default {
  id: ID,
  description: "helper calls stay on first-party models when the main model is a registry id",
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
      if (marks !== 1) throw new AnchorMissing(`${s.file}: the provider-helpers ${s.key} line occurs ${marks} times, not once`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      if (s.key === "forks" && s.edit.at > s.firstAwait) throw new AnchorMissing(`${s.where}: the forks line comes after the function's first await`);
      for (const statement of importsFor(s))
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    }
  },
};
