// Provider helpers (spec section 3, "Calls outside the main loop"): upstream's helper calls that
// use the main model stay on the first-party models when the main model is a registry id.
//   web-search          WebSearch's model choice takes the acting model (meow-acting-model.js) when
//                       a registry model made the call, never Haiku: its inner request goes to that
//                       model's provider, whose translator runs the provider's own search
//                       (meow-provider-search.js); a first-party call keeps upstream's choice
//   web-search-error    and when that search fails, its error names the provider and the model
//                       before the provider's reason (searchFailure); it never falls back
//   advisor             the advisor is off when the main model or the advisor model is a registry id
//   classifier          the auto-mode classifier runs on the foreignClassifierModel setting,
//                       resolved to a full id (classifierModelId in meow-subagent-settings.js)
//   server-role         a tool call made by a registry model gets no API-side verdict: upstream's
//                       per-call role refinement returns "off" for it, so its actions go to the
//                       local classifier, main loop and subagents alike (the model is the one on
//                       the assistant message that made the call)
//   server-queue        and the permission check does not wait in the API-only queue for it
//   local-check         upstream's switch that turns its own local classifier off (in favour of the
//                       API-side one) stays off while the main loop model is a registry id, and
//                       while the classifier judges a call a registry model made (a subagent's)
//   classifier-setting  CLAUDE_CODE_AUTO_MODE_MODEL (and the server-configured classifier model)
//                       ignore a registry id
// The call's own model (meow-acting-model.js; controller rulings 23 and 24): the switch is
// session-wide and the classifier's model choice sees no call, so the permission check names the
// call's model to the classifier and the classifier judges inside a scope that holds it:
//   acting-gate         the permission check adds the model of the loop that made the call
//                       (actingModelOf its tool use context) to the local classifier's options
//   acting-scope        the classifier runs a call a registry model made inside that scope; the
//                       classifier and local-check lines read it (judgesForeignCall), so the call
//                       is judged on foreignClassifierModel by the local classifier
//   delegated-check     a delegated session's classifier picks from its allowed check models: a
//                       registry id is never one, so a registry default is passed over
//   delegated-default   where any model may check as long as it is the session default (a
//   delegated-any       self-hosted delegated session), a registry default goes through the
//                       foreignClassifierModel rule (classifierDefault) and the swapped default is
//                       the model that may check; elsewhere the default stays as it is, since it
//                       also tells upstream whether to take the check models' 1M variants. A
//                       first-party default stays even for a registry call: it is served
//   small-fast-model    ANTHROPIC_SMALL_FAST_MODEL ignores a registry id
//   forks               prompt_suggestion, resume_cache_warm, auto_dream and away_summary return
//                       nothing, before their first request (foreignForkOff in meow-models.js)
//   server-review       the API-side review of a finished subagent's work (2.1.337) skips a
//                       registry model's work as upstream skips another provider's ("partner_model"),
//                       before its count_tokens probe: the local classifier reviews it instead, on a
//                       first-party model, and a probe answered locally never turns the review off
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
// the permission check's local classifier call names its site
const GATE_NEEDLE = 'localClassifierSite: "gate",';
// a delegated session's classifier model: the first allowed check model not cooling down
const DELEGATED_NEEDLE = ">= MODEL_NOT_SERVED_COOLDOWN_MS";
// the API-side review of a subagent's work, by the reason it gives for another provider's model
const REVIEW_NEEDLE = '"partner_model"';
const ACTING = "meow-acting-model.js";
const ACTING_KEY = "meowActingModel"; // ACTING_KEY in meow-acting-model.js

const importOf = (file, name, module) => `import { ${name} } from "${specifier(file, module)}";`;
const IMPORTS = {
  "web-search": [["foreignProviderOf", "meow-models.js"], ["actingModelOf", ACTING]],
  "web-search-error": [["searchFailure", "meow-provider-search.js"], ["actingModelOf", ACTING]],
  advisor: [["foreignProviderOf", "meow-models.js"]],
  classifier: [["foreignProviderOf", "meow-models.js"], ["readSubagentSettings", "meow-subagent-settings.js"], ["classifierModelId", "meow-subagent-settings.js"], ["judgesForeignCall", ACTING]],
  "server-role": [["foreignProviderOf", "meow-models.js"]],
  "server-queue": [["foreignProviderOf", "meow-models.js"]],
  "local-check": [["readsForeignModel", "meow-models.js"], ["judgesForeignCall", ACTING]],
  "acting-gate": [["actingModelOf", ACTING]],
  "acting-scope": [["needsJudgingScope", ACTING], ["judgeInScope", ACTING]],
  "delegated-default": [["classifierDefault", ACTING]],
  "delegated-check": [["foreignProviderOf", "meow-models.js"]],
  "delegated-any": [["swapsClassifierDefault", ACTING], ["classifierDefault", ACTING]],
  "classifier-setting": [["foreignProviderOf", "meow-models.js"]],
  "small-fast-model": [["foreignProviderOf", "meow-models.js"]],
  forks: [["foreignForkOff", "meow-models.js"]],
  "server-review": [["foreignProviderOf", "meow-models.js"]],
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

// The throw that ends WebSearch's inner request when it gave an API error and no result:
// `throw new <E>(<apiError>, "web-search-side-query-api-error");`, on a line of its own.
const SEARCH_ERROR_SHAPE = /^([ \t]*)throw new [\w$]+\(([\w$]+), "web-search-side-query-api-error"\);$/gm;

// The web-search line goes right after the arrow's `let <z> = ...;` line, and names the tool's
// context from the arrow's `<context>.loopModel()`. The web-search-error line goes right before
// the throw, which must come later in the same call: after the arrow, with `let <apiError> = null;`
// and the context's use between the two.
function webSearchShapes(tree) {
  const file = fileWith(tree, WEB_SEARCH_NEEDLE, "agent/tasks/task-registry.js");
  const text = tree.read(file);
  const m = webSearchMatch(text, file);
  const [, indent, , patched, , loop] = m;
  const ctx = /^([\w$]+)\.loopModel\(\)$/.exec(loop.trim())?.[1];
  if (!ctx) throw new AnchorMissing(`${file}: WebSearch's model choice takes \`${loop.trim()}\`, not \`<context>.loopModel()\``);
  const line = `${indent}if (foreignProviderOf(actingModelOf(${ctx})) !== null) return { useHaiku: false, model: actingModelOf(${ctx}) }; ${mark("web-search")}\n`;
  // right after the `let <z> = ...;` line
  const at = m.index + m[0].indexOf("\n", m[0].indexOf(WEB_SEARCH_NEEDLE)) + 1;
  const choice = { key: "web-search", file, text, where: `${file}: WebSearch's model choice`, edit: { at, insert: line }, done: patched === line, present: patched !== "" };

  const throws = [...text.matchAll(SEARCH_ERROR_SHAPE)];
  const where = `${file}: WebSearch's API error throw`;
  if (throws.length !== 1) throw new AnchorMissing(`${where}: ${throws.length} lines read \`throw new <E>(<apiError>, "web-search-side-query-api-error");\`, not one`);
  const [t] = throws;
  const [, tIndent, err] = t;
  const between = text.slice(m.index + m[0].length, t.index);
  if (t.index < m.index || !between.includes(`let ${err} = null;`) || !between.includes(`${ctx}.`)) {
    throw new AnchorMissing(`${where}: it does not follow the model choice with \`let ${err} = null;\` and ${ctx} in between`);
  }
  const errLine = `${tIndent}${err} = searchFailure(actingModelOf(${ctx}), ${err}); ${mark("web-search-error")}\n`;
  const previous = text.lastIndexOf("\n", t.index - 2) + 1; // the start of the line before the throw
  const before = text.slice(previous, t.index);
  const failure = {
    key: "web-search-error", file, text, where, edit: { at: t.index, insert: errLine },
    done: before === errLine, present: before.endsWith(`${mark("web-search-error")}\n`),
  };
  return [choice, failure];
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
  const full = `${indent}if (foreignProviderOf(${dm}) || judgesForeignCall()) return { value: ${alias}(classifierModelId(readSubagentSettings().foreignClassifierModel)), src: "default" }; ${mark("classifier")}\n`;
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

// The subagent review's provider test, `if (<provider>(<model>) !== "firstParty") { return
// <skip>("partner_model"); }` (in its try block): the line goes right before it.
async function serverReviewShape(tree) {
  const fn = await declarationOf(tree, REVIEW_NEEDLE);
  const { node, text, where } = fn;
  const hits = nodesUnder(node.body, (n) => FUNCTIONS.has(n.type)).filter((n) => {
    if (n.type !== "IfStatement" || n.alternate || n.test.type !== "BinaryExpression" || n.test.operator !== "!==") return false;
    const { left, right } = n.test;
    const ret = n.consequent.type === "BlockStatement" && n.consequent.body.length === 1 ? n.consequent.body[0] : null;
    const skip = ret?.type === "ReturnStatement" ? ret.argument : null;
    return left.type === "CallExpression" && left.callee.type === "Identifier" && left.arguments.length === 1 && id(left.arguments[0])
      && right.type === "StringLiteral" && right.value === "firstParty"
      && skip?.type === "CallExpression" && skip.callee.type === "Identifier" && skip.arguments.length === 1 && skip.arguments[0].type === "StringLiteral" && skip.arguments[0].value === "partner_model";
  });
  if (hits.length !== 1) throw new AnchorMissing(`${where}: ${hits.length} statements read \`if (<provider>(<model>) !== "firstParty") { return <skip>("partner_model"); }\`, not one`);
  const [test] = hits;
  const model = test.test.left.arguments[0].name;
  const skip = test.consequent.body[0].argument.callee.name;
  const { lineStart, indent } = lineAt(text, test.start, where);
  const full = `${indent}if (foreignProviderOf(${model})) return ${skip}("partner_model"); ${mark("server-review")}\n`;
  return { key: "server-review", file: fn.file, text, where, edit: { at: lineStart, insert: full }, done: text.slice(lineStart - full.length, lineStart) === full, present: present(text, node, "server-review") };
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
// upstream holds the permission check in a top-level `var <name> = async (...) => { ... }`, not a
// function declaration: the top-level statement holding the needle, and every node under it (one
// walk, shared by the server-queue and acting-gate shapes)
async function permissionCheck(tree) {
  const file = fileWith(tree, PERMISSION_NEEDLE, "meowcode-engine.js");
  const text = tree.read(file);
  const ast = await parseModule(tree, file);
  const at = text.indexOf(PERMISSION_NEEDLE);
  if (text.indexOf(PERMISSION_NEEDLE, at + 1) >= 0) throw new AnchorMissing(`${file}: ${JSON.stringify(PERMISSION_NEEDLE)} occurs more than once`);
  const top = ast.program.body.find((n) => n.start <= at && at <= n.end);
  const where = `${file}: the permission check (holding ${JSON.stringify(PERMISSION_NEEDLE)})`;
  return { file, text, ast, top, where, all: nodesUnder(top) };
}

async function queueShape(check, refiner) {
  // the innermost function holding the statements below (all four must share it)
  const { file, text, where, all } = check;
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

// In the permission check, the local classifier's call `<judge>(..., { localClassifierSite: "gate",
// ..., agentId: <ctx>.agentId, ... })`: the line goes in as the options' first property, naming
// the model of the loop that made the call. Also gives the classifier's name and its argument
// count (the options come last), for the acting-scope shape.
function gateShape(check) {
  const { file, text, where, all } = check;
  const prop = (obj, key) => obj.properties.find((p) => p.type === "ObjectProperty" && !p.computed && id(p.key, key));
  const calls = all.filter((n) => {
    const opts = n.type === "CallExpression" ? n.arguments.at(-1) : null;
    const site = opts?.type === "ObjectExpression" ? prop(opts, "localClassifierSite") : null;
    return site?.value.type === "StringLiteral" && site.value.value === "gate";
  });
  if (calls.length !== 1) throw new AnchorMissing(`${where}: ${calls.length} calls pass \`{ ${GATE_NEEDLE} ... }\`, not one`);
  const [call] = calls;
  const opts = call.arguments.at(-1);
  const agent = prop(opts, "agentId")?.value;
  if (call.callee.type !== "Identifier" || agent?.type !== "MemberExpression" || agent.computed || agent.object.type !== "Identifier" || !id(agent.property, "agentId"))
    throw new AnchorMissing(`${where}: the local classifier call no longer reads \`<judge>(..., { ${GATE_NEEDLE} ..., agentId: <ctx>.agentId })\``);
  const site = prop(opts, "localClassifierSite");
  if (opts.properties[0] !== site && !(opts.properties[0].type === "ObjectProperty" && id(opts.properties[0].key, ACTING_KEY) && opts.properties[1] === site))
    throw new AnchorMissing(`${where}: localClassifierSite is no longer the local classifier options' first property`);
  const { lineStart, indent } = lineAt(text, site.start, where);
  const full = `${indent}${ACTING_KEY}: actingModelOf(${agent.object.name}), ${mark("acting-gate")}\n`;
  const shape = { key: "acting-gate", file, text, where, edit: { at: lineStart, insert: full }, done: text.slice(lineStart - full.length, lineStart) === full, present: text.slice(opts.start, opts.end).includes(`${mark("acting-gate")}\n`) };
  return { ...shape, judge: call.callee.name, arity: call.arguments.length };
}

// The classifier the gate calls, `async function <judge>(<a>, ..., <options>)` in the same module:
// its first statement re-enters it inside a scope holding the call's model, when that call needs
// one (needsJudgingScope).
async function scopeShape(tree, { file, judge, arity }) {
  const ast = await parseModule(tree, file);
  const text = tree.read(file);
  const decls = ast.program.body.filter((n) => n.type === "FunctionDeclaration" && id(n.id, judge));
  if (decls.length !== 1) throw new AnchorMissing(`${file}: ${decls.length} top-level declarations of the local classifier ${judge}, not one`);
  const [node] = decls;
  const where = `${file}: ${judge} (the local classifier the permission check calls)`;
  const params = node.params.map((p) => (p.type === "Identifier" ? p.name : null));
  if (!node.async || params.length !== arity || params.some((p) => !p)) throw new AnchorMissing(`${where} is no longer an async function of ${arity} plain parameters`);
  const opts = params.at(-1);
  return first("acting-scope", { file, node, text, where }, `if (needsJudgingScope(${opts})) return judgeInScope(${opts}, () => ${judge}(${params.join(", ")}));`);
}

// The local-check switch: a function whose body holds one top-level try; the line is that try
// block's first statement. readsForeignModel swallows a throw from the getter, so a failed read
// leaves the switch to upstream's own logic below, never to its catch.
async function localCheckShape(tree) {
  const fn = await declarationOf(tree, LOCAL_SWITCH_NEEDLE);
  const tries = fn.node.body.body.filter((n) => n.type === "TryStatement");
  if (tries.length !== 1) throw new AnchorMissing(`${fn.where}: ${tries.length} top-level try statements, not one`);
  const getter = fileWith(tree, MAIN_MODEL_NEEDLE, "services/api/cloud/cloud-provider-cache.js");
  const shape = first("local-check", { ...fn, node: { ...tries[0].block, start: fn.node.start, end: fn.node.end, body: tries[0].block } }, "if (readsForeignModel(getMainLoopModel) || judgesForeignCall()) return false;");
  return { ...shape, extraImports: [`import { getMainLoopModel } from "${specifier(fn.file, getter)}";`] };
}

// A top-level function declaration of `file` by name.
async function declarationNamed(tree, file, name, what) {
  const ast = await parseModule(tree, file);
  const decls = ast.program.body.filter((n) => n.type === "FunctionDeclaration" && id(n.id, name));
  if (decls.length !== 1) throw new AnchorMissing(`${file}: ${decls.length} top-level declarations of ${name} (${what}), not one`);
  return { file, node: decls[0], text: tree.read(file), name, where: `${file}: ${name} (${what})` };
}

// Whether `statement` is the line this patch inserted under `key` (the marker trails it).
const marked = (text, statement, key) => text.slice(statement.end, text.indexOf("\n", statement.end)) === ` ${mark(key)}`;

// `return <callee>(<args>);` as a function's only statement: the call, or null.
const onlyReturn = (node) => (node.body.body.length === 1 && node.body.body[0].type === "ReturnStatement" && node.body.body[0].argument?.type === "CallExpression" ? node.body.body[0].argument : null);
const callOf = (n, args) => n?.type === "CallExpression" && n.callee.type === "Identifier" && n.arguments.length === args;

// A delegated session's classifier model and the check behind it, each name read from the one
// before: `function <pick>() { let <dm> = getDefaultModel(); ... return [..., <dm>, ...].find(c =>
// ... && <sel>(c)); }`, `function <sel>(<m>) { return <isCheck>(<m>) && isModelSelectable(<m>); }`,
// `function <isCheck>(<m>) { return <named>(<norm>(<m>)); }` and `function <named>(<n>) { if
// (<any>() && <strip>(<n>) === <strip>(<norm>(getDefaultModel()))) return true; ... }`.
async function delegatedShapes(tree) {
  const pick = await declarationOf(tree, DELEGATED_NEEDLE);
  const dmDecl = statementOf(pick, (n) => {
    const d = letOf(n);
    return !!d && callOf(d.init, 0) && id(d.init.callee, "getDefaultModel");
  }, "let <dm> = getDefaultModel();");
  const dm = dmDecl.declarations[0].id.name;
  const last = pick.node.body.body.at(-1);
  const find = last?.type === "ReturnStatement" ? last.argument : null;
  const arrow = find?.type === "CallExpression" && find.callee.type === "MemberExpression" && id(find.callee.property, "find") && find.callee.object.type === "ArrayExpression" ? find.arguments[0] : null;
  const c = arrow?.type === "ArrowFunctionExpression" && arrow.params.length === 1 ? plainParam(arrow.params[0]) : null;
  const test = arrow?.body.type === "LogicalExpression" && arrow.body.operator === "&&" ? arrow.body.right : null;
  if (!c || !callOf(test, 1) || !id(test.arguments[0], c) || !find.callee.object.elements.some((e) => id(e, dm)))
    throw new AnchorMissing(`${pick.where} no longer ends with \`return [..., ${dm}, ...].find(<c> => ... && <sel>(<c>));\``);
  const sel = await declarationNamed(tree, pick.file, test.callee.name, "whether a model may check a delegated session's actions");
  const m = plainParam(sel.node.params[0]);
  const selBody = sel.node.body.body.filter((s) => !marked(sel.text, s, "delegated-check"));
  const both = selBody.length === 1 && selBody[0].type === "ReturnStatement" ? selBody[0].argument : null;
  if (!m || sel.node.params.length !== 1 || both?.type !== "LogicalExpression" || both.operator !== "&&" || !callOf(both.left, 1) || !id(both.left.arguments[0], m) || !callOf(both.right, 1) || !id(both.right.callee, "isModelSelectable") || !id(both.right.arguments[0], m))
    throw new AnchorMissing(`${sel.where} no longer reads \`return <isCheck>(<m>) && isModelSelectable(<m>);\``);
  const isCheck = await declarationNamed(tree, pick.file, both.left.callee.name, "whether a model is an allowed check model");
  const outer = onlyReturn(isCheck.node);
  const im = plainParam(isCheck.node.params[0]);
  if (!im || !callOf(outer, 1) || !callOf(outer.arguments[0], 1) || !id(outer.arguments[0].arguments[0], im))
    throw new AnchorMissing(`${isCheck.where} no longer reads \`return <named>(<norm>(<m>));\``);
  const norm = outer.arguments[0].callee.name;
  const named = await declarationNamed(tree, pick.file, outer.callee.name, "whether a normalized model name is an allowed check model");
  const n = plainParam(named.node.params[0]);
  // upstream's own first statement (the line goes in before it)
  const [anyIf] = named.node.body.body.filter((s) => !marked(named.text, s, "delegated-any"));
  const t = anyIf?.type === "IfStatement" ? anyIf.test : null;
  const eq = t?.type === "LogicalExpression" && t.operator === "&&" ? t.right : null;
  const strip = callOf(eq?.left, 1) ? eq.left.callee.name : null;
  const ok = !!n && callOf(t?.left, 0) && eq?.type === "BinaryExpression" && eq.operator === "===" && !!strip && id(eq.left.arguments[0], n)
    && callOf(eq.right, 1) && id(eq.right.callee, strip) && callOf(eq.right.arguments[0], 1) && id(eq.right.arguments[0].callee, norm)
    && callOf(eq.right.arguments[0].arguments[0], 0) && id(eq.right.arguments[0].arguments[0].callee, "getDefaultModel");
  if (!ok) throw new AnchorMissing(`${named.where} no longer starts with \`if (<any>() && <strip>(<n>) === <strip>(${norm}(getDefaultModel())))\``);
  const any = t.left.callee.name;
  return [
    after("delegated-default", pick, dmDecl, `if (${any}()) ${dm} = classifierDefault(${dm});`),
    first("delegated-check", sel, `if (foreignProviderOf(${m})) return false;`),
    first("delegated-any", named, `if (${any}() && swapsClassifierDefault(getDefaultModel()) && ${strip}(${n}) === ${strip}(${norm}(classifierDefault(getDefaultModel())))) return true;`),
  ];
}

async function shapes(tree) {
  // grouped by file (patch.js keeps only the last few parses)
  const role = await roleShape(tree);
  const check = await permissionCheck(tree);
  const gate = gateShape(check);
  return [
    ...webSearchShapes(tree), await advisorShape(tree), await classifierShape(tree), await settingShape(tree), await forksShape(tree), role, await queueShape(check, role.refiner), gate, await scopeShape(tree, gate),
    await smallFastShape(tree), await localCheckShape(tree), ...(await delegatedShapes(tree)), await serverReviewShape(tree),
  ];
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
