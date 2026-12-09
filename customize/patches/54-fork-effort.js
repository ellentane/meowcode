// A fork runs at its own effort and keeps the parent's prompt cache where the model allows it.
// Upstream drops a fork's effort input, and patch 52 wrote a clamped fork effort onto the agent
// definition, which moves the request's resolved effort, and on a model without per-message
// effort that rewrites every cached message. Instead:
//   - launch (agent tool): a fork's effort is the input (absolute, or a step from the parent's
//     with the relative variant), resolved for the model the way upstream resolves a subagent's,
//     then clamped by patch 52. When it differs from the parent's effort it is recorded as the
//     agent's own turn effort (meow-turn-effort.js, by agent id) and the agent definition is left
//     alone, so the fork's requests resolve the parent's effort and differ only by the marker;
//   - request (engine, where the per-turn effort of a request is set): for an agent with its own
//     turn effort, that effort, resolved the way the request resolves its own, becomes the
//     request's perTurnEffort, which attachOutputConfig turns into the effort marker at the start
//     of the agent's turn. Upstream then sends the last marker's level top-level too (since
//     2.1.312: the request's top-level effort is taken from the last marker, else the resolved
//     effort), which on a model with per-message effort leaves the cache in practice. This has to
//     hold for every request of the
//     agent, not only the first: getOutputConfigLevels gives the newest turn the request's own
//     perTurnEffort, so a request without it would put the parent's marker back. Where the
//     request can't carry the marker (no per-message effort beta, or supportsPerTurnEffort is
//     false for the model) the agent's effort is sent top-level instead and the fork pays one
//     cache write.
//   - a registry id (meow-models.js foreignProviderOf) never takes the marker, whatever the betas
//     and upstream's capability answer: its translator reads only the top-level effort, so its own
//     turn effort, a fork's included, always goes top-level (spec §3, the patch 54 row). Patch 74
//     reads the registry's effortPerRequest for the router;
//   - launch: a fork on a registry id whose effort is part of the cached prefix (effortPerRequest
//     false, meow-subagent-guide.js forkKeepsEffort: OpenAI) runs at its parent's effort, whatever
//     the input or the user's effort cap (subagentMaxEffort) would give, since its own effort would
//     re-send the parent's whole history uncached (final review I2). Its launch line notes it
//     (FORK_KEEPS_EFFORT) in place of the clamp's notes; a registry id that takes effort per
//     request keeps the fork's own effort;
//   - when the server rejects the per-message statements, the request strips every marker and
//     retries. Nothing is added there: the retry's top-level effort was taken from the last
//     marker before the markers went (upstream's own copy, below), so it already carries the
//     agent's effort, and the next requests, without the beta, send it top-level as above.
// Anchored on the per-turn effort expression, the request's effort resolution, the per-message
// effort beta (the one whose absence strips every marker on a retry), the fork's effort plumbing
// patch 52 wrote and the agent id, each matched inside its own function;
// every local the inserted code uses is captured there, and module-level names are checked to be
// bound at module level.
import path from "node:path";
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: a fork's own effort";
const MARK_REQ = "// meowcode: an agent's own turn effort";

// agent tool: all matched inside launchAgent (the function holding the effort input)
const RELATIVE_RE = /^ *let (\w+) = isSnappyPelicanEnabled\(\) && \((\w+) === "lower" \|\| \2 === "higher"\) \? \2 : undefined;\n *let (\w+) = \2 === "lower" \|\| \2 === "higher" \? undefined : \2;\n/m;
const CLAMP_RE = /^( *)let meowEffortClamp = /m;
const WRITE_RE = /^( *)if \(meowEffort !== meowEffortIn\) \{\n( *)selectedAgent = \{\n *\.\.\.selectedAgent,\n *effort: meowEffort\n *\};\n *if \(!(\w+)\) \{\n *effectiveEffort = meowEffort;\n *\}\n *\}\n/m;
const MODEL_RE = /let meowModelClamp = clampSubagentChoice\(\{ model: (\w+) \}/; // patch 52's, on the resolved model
const REMOTE_RE = /^ *let \{\n *effectiveIsolation,\n *(\w+),\n *shouldRunAsync\n *\} = resolveLaunchMode\(/m;
const CONTEXT_RE = /^ *let \w+ = getEffectiveToolPermissionContext\((\w+)\);\n/m;
const ID_RE = /^( *)let (\w+) = generateAnonId\(\);\n( *)let \w+ = (\w+)\.agentId;\n/m;
const TOOL_NAMES = ["stepEffortLevel", "getModelEffortLevel", "resolveSessionEffort", "setOwnTurnEffort", "forkKeepsEffort", "FORK_KEEPS_EFFORT"];
// a fork on a registry id that keys its effort with the history keeps its parent's (meow-subagent-guide.js)
const keepsLine = (fork, resolved) => `if (${fork} && meowParentEffort !== undefined && meowEffort !== meowParentEffort && forkKeepsEffort(${resolved})) { meowEffort = meowParentEffort; meowEffortClamp = { ...meowEffortClamp, effort: meowParentEffort, notes: [FORK_KEEPS_EFFORT] }; } ${MARK}`;
const KEEPS_RE = /^ *if \((\w+) && meowParentEffort !== undefined && meowEffort !== meowParentEffort && forkKeepsEffort\((\w+)\)\) \{ meowEffort = meowParentEffort; meowEffortClamp = \{ \.\.\.meowEffortClamp, effort: meowParentEffort, notes: \[FORK_KEEPS_EFFORT\] \}; \} \/\/ meowcode: a fork's own effort\n *let meowOwnEffort = \1 && /m;

// engine: all matched inside the request builder (the function holding the per-turn effort)
// (the betas list is the one the per-turn timestamp is gated on, a line or two below; upstream may
// add further conditions to that gate: `betas.includes(...) && <...> ? formatLocalDateTime(<now>, getSessionTimeZone())`)
const PER_TURN_RE = /^( *)let (\w+) = typeof (\w+) === "string" && !\((\w+)\.type === "disabled" && \4\.mechanical === true\) \? (\w+) : undefined;\n(?:[^\n]*\n)??( *)let \w+ = (\w+)\.includes\(\w+\)(?: && [^\n]*?)? \? formatLocalDateTime\([^\n]*?, getSessionTimeZone\(\)\)/m;
const PER_TURN_LINE_RE = /^( *)let (\w+) = typeof (\w+) === "string" && !\((\w+)\.type === "disabled" && \4\.mechanical === true\) \? (\w+) : undefined;\n/m;
// `carriedEffort` is a shorthand key there, so it names the binding unless renamed (`carriedEffort: x`);
// the resolved level is then capped by the model's ceiling for the query source
// (`let resolvedEffort = cap(level, ceiling());`), a line or two below
const RESOLVE_RE = (resolved) => new RegExp(`let (\\w+) = (\\w+)\\(\\(\\) => resolveEffortLevel\\((\\w+), (\\w+)\\.effortValue, \\{\\n *turnEffort: \\4\\.turnEffort,\\n *hookEffortValue: \\4\\.hookEffortValue,\\n *carriedEffort(?:: (\\w+))?\\n *\\}\\)\\);\\n(?:[^\\n]*\\n){0,3}? *let ${escapeRe(resolved)} = ([\\w$]+)\\(\\1, ([^\\n]*)\\);\\n`);
const BODY_MODEL_RE = (options) => new RegExp(`^ *let (\\w+) = \\w+ \\?\\? ${escapeRe(options)}\\.model;\\n`, "m"); // `let bodyModel = mintModel ?? modelOptions.model;`
// the per-message effort beta: the one whose absence strips every output_config on a retry
// (`!betas.includes(PER_MESSAGE_EFFORT_BETA) ? stripOutputConfig(...) : !betas.includes(PER_TURN_TIMING_BETA) ? stripEmptyOutputConfig(...)`)
const BETA_RE = /!(\w+)\.includes\((\w+)\) \? stripOutputConfig\(\w+\) : !\1\.includes\(\w+\) \? stripEmptyOutputConfig\(/;
// The top-level effort the request sends: upstream takes the last per-message marker's effort, else
// the resolved effort (`let top = wrap(() => lastMarkerOr(messages, resolvedEffort, l =>
// normalizeEffortForModel(l, model))); let sent = top;`), and applyEffortParam sends that copy. It
// is taken once, before any retry, so assigning the resolved effort later changes nothing sent.
const TOP_RE = (resolved) => new RegExp(`^ *let (\\w+) = [\\w$]+\\(\\(\\) => ([\\w$]+)\\((\\w+), ${escapeRe(resolved)}, (\\w+) => normalizeEffortForModel\\(\\4, \\w+\\)\\)\\);\\n *let (\\w+) = \\1;\\n`, "m");
const ENGINE_NAMES = ["resolveEffortLevel", "supportsEffort", "normalizeEffortLevel", "supportsPerTurnEffort", "resolveModelIdentity", "ownTurnEffort", "foreignProviderOf"];

// module-level names (imports, classes, functions) only; every local is captured
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

// [start, end) of the top-level function around `at`
function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}

// The request's test that the model takes the per-message effort marker, in the shape the tree's
// supportsPerTurnEffort takes: one object ({ model, canonical, ... }, from 2.1.328 on) or the model
// and its canonical id. Passing the model id where it takes an object makes the model undefined, and
// the request throws once an agent's own effort differs from the turn's.
function perTurnTakes(tree) {
  const files = tree.grepFiles("function supportsPerTurnEffort(");
  if (files.length !== 1) throw new AnchorMissing(`${files.length} modules define supportsPerTurnEffort, not one`);
  const def = /function supportsPerTurnEffort\((\{\n(?: +[^\n]*\n)*?\}\))?/.exec(tree.read(files[0]));
  if (!def) throw new AnchorMissing(`${files[0]}: supportsPerTurnEffort's parameters`);
  if (!def[1]) return { object: false, call: (m) => `supportsPerTurnEffort(${m}, resolveModelIdentity(${m}))` };
  if (!/^ +model,\n/m.test(def[1]) || !/^ +canonical(?::|,)/m.test(def[1])) throw new AnchorMissing(`${files[0]}: supportsPerTurnEffort takes an object without model and canonical`);
  return { object: true, call: (m) => `supportsPerTurnEffort({ model: ${m}, canonical: resolveModelIdentity(${m}) })` };
}

const toolFile = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
// (the per-turn timestamp, `? formatLocalDateTime(<now>, getSessionTimeZone())`: the clock read became
// a helper call in 2.1.337, `new Date()` before)
const engineFile = (tree) => fileWith(tree, "? formatLocalDateTime(", "meowcode-engine.js");
const toolImport = (file) => `import { setOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;
const guideImports = (file) => ["forkKeepsEffort", "FORK_KEEPS_EFFORT"].map((name) => `import { ${name} } from "${specifier(file, "meow-subagent-guide.js")}";`);
const engineImport = (file) => `import { ownTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;
const registryImport = (file) => `import { foreignProviderOf } from "${specifier(file, "meow-models.js")}";`;
// the request's test that it can carry the per-message marker: never for a registry id
const perMessageLine = (bodyModel, betas, beta, takes) => `let meowPerMessage = () => !foreignProviderOf(${bodyModel}) && ${betas}.includes(${beta}) && ${takes.call(bodyModel)};`;

function patchTool(tree) {
  const file = toolFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    const [a, b] = enclosing(text, text.search(RELATIVE_RE), file, "the effort input");
    let body = text.slice(a, b);
    const rel = body.match(RELATIVE_RE);
    const write = body.match(WRITE_RE);
    const model = body.match(MODEL_RE);
    const remote = body.match(REMOTE_RE);
    const ctx = body.match(CONTEXT_RE);
    const id = body.match(ID_RE);
    for (const [m, what] of [[rel, "the effort input (relative and absolute)"], [CLAMP_RE.exec(body), "patch 52's effort clamp"], [write, "patch 52's effort write-back"],
      [model, "patch 52's model clamp"], [remote, "the launch mode"], [ctx, "the tool use context"], [id, "the agent id"]]) {
      if (!m) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
    }
    const [, relative, , absolute] = rel;
    const fork = write[3];
    const resolved = model[1];
    const tuc = ctx[1];
    body = body
      .replace(CLAMP_RE, (m, i) => `${i}${MARK}: the effort input counts for a fork too; it differs from the parent's only by a
${i}// per-message marker (meow-turn-effort.js), so the request resolves the parent's effort and shares its cache
${i}let meowParentEffort = meowEffortIn;
${i}if (${fork} && !${remote[1]}) {
${i}  let meowWant = ${absolute} ?? (${relative} !== undefined && meowEffortIn !== undefined ? stepEffortLevel(${resolved}, meowEffortIn, ${relative} === "higher" ? 1 : -1) : undefined);
${i}  if (meowWant !== undefined) {
${i}    meowEffortIn = getModelEffortLevel(${resolved}, resolveSessionEffort(${tuc}.getAppState(), ${resolved}), meowWant);
${i}  }
${i}}
${m}`)
      .replace(WRITE_RE, (m, i) => `${m.replace("if (meowEffort !== meowEffortIn) {", `if (meowEffort !== meowEffortIn && !${fork}) {`)}${i}${keepsLine(fork, resolved)}
${i}let meowOwnEffort = ${fork} && meowEffort !== undefined && meowEffort !== meowParentEffort ? meowEffort : undefined; ${MARK}
`)
      .replace(ID_RE, (m, i, agentId) => `${m}${i}setOwnTurnEffort(${agentId}, meowOwnEffort); ${MARK}\n`);
    tree.write(file, text.slice(0, a) + body + text.slice(b));
  }
  ensureImport(tree, file, toolImport(file));
  for (const statement of guideImports(file)) ensureImport(tree, file, statement);
}

function patchEngine(tree) {
  const file = engineFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK_REQ)) {
    const [a, b] = enclosing(text, text.search(PER_TURN_RE), file, "the request's per-turn effort");
    let body = text.slice(a, b);
    const pt = body.match(PER_TURN_RE);
    const [, i, perTurn, resolvedEffort, , normalized, , betas] = pt;
    const res = body.match(RESOLVE_RE(resolvedEffort));
    if (!res) throw new AnchorMissing(`${file}: the request's effort resolution (resolveEffortLevel(..., effortValue, { turnEffort, hookEffortValue, carriedEffort }), then capped)`);
    const [, , wrap, model, options, carried = "carriedEffort", cap, ceiling] = res;
    const bm = body.match(BODY_MODEL_RE(options));
    if (!bm) throw new AnchorMissing(`${file}: the request's body model (let bodyModel = ... ?? ${options}.model)`);
    const bodyModel = bm[1];
    const beta = body.match(BETA_RE);
    if (!beta) throw new AnchorMissing(`${file}: the per-message effort beta (!betas.includes(...) ? stripOutputConfig(...) : ... stripEmptyOutputConfig(...))`);
    const perMessageBeta = beta[2];
    const block = `${i}${MARK_REQ} (meow-turn-effort.js): it goes in the per-message marker (upstream copies the
${i}// last marker's level top-level as well); without per-message effort it goes top-level only.
${i}// The helpers resolve another turn effort the way this request resolves its own (patch 74 uses
${i}// them for the effort router's level): hook effort and CLAUDE_CODE_EFFORT_LEVEL rank above
${i}// a turn effort, and the model's ceiling caps it. A registry id never carries the marker: its
${i}// translator reads only the top-level effort.
${i}let meowCeiling = () => ${ceiling};
${i}let meowResolveOwn = (meowTurnEffort) => ${cap}(${wrap}(() => resolveEffortLevel(${model}, ${options}.effortValue, {
${i}  turnEffort: meowTurnEffort,
${i}  hookEffortValue: ${options}.hookEffortValue,
${i}  carriedEffort: ${carried}
${i}})), meowCeiling());
${i}let meowLevelOf = (meowResolved) => ${wrap}(() => supportsEffort(${model}) && meowResolved !== undefined ? normalizeEffortLevel(meowResolved) : undefined);
${i}${perMessageLine(bodyModel, betas, perMessageBeta, perTurnTakes(tree))}
${i}let meowOwnEffort = ${perTurn} === undefined ? undefined : ownTurnEffort(${options}.agentId);
${i}if (meowOwnEffort !== undefined) {
${i}  let meowOwnResolved = meowResolveOwn(meowOwnEffort);
${i}  let meowOwnLevel = meowLevelOf(meowOwnResolved);
${i}  if (meowOwnLevel !== undefined && meowOwnLevel !== ${perTurn}) {
${i}    if (meowPerMessage()) {
${i}      ${perTurn} = meowOwnLevel;
${i}    } else {
${i}      ${resolvedEffort} = meowOwnResolved;
${i}      ${normalized} = meowOwnLevel;
${i}      ${perTurn} = meowOwnLevel;
${i}    }
${i}  }
${i}}
`;
    const first = pt[0].indexOf("\n") + 1; // after the per-turn effort line
    body = body.replace(pt[0], pt[0].slice(0, first) + block + pt[0].slice(first));
    tree.write(file, text.slice(0, a) + body + text.slice(b));
  }
  ensureImport(tree, file, engineImport(file));
  ensureImport(tree, file, registryImport(file));
}

// ---- names the request builder must not bind ---------------------------------------------------
// The inserted code calls module-level imports (foreignProviderOf here, registryEntry too in patch
// 74). A local of the same name anywhere in the request builder (a let, const or var, a parameter,
// a function, class or catch binding) could shadow the import where the code runs, and nothing
// else would see it: `moduleBound` only finds the import. So the builder's own text is parsed
// (one function, not the 12 MB module) and every binding in it is listed.
let babelParse;
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
// the identifiers a binding pattern declares
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "ObjectPattern") for (const q of p.properties) patternNames(q.type === "RestElement" ? q.argument : q.value, out);
  else if (p.type === "ArrayPattern") for (const q of p.elements) patternNames(q, out);
  else if (p.type === "AssignmentPattern") patternNames(p.left, out);
  else if (p.type === "RestElement") patternNames(p.argument, out);
  return out;
}
// every name `fnText` (one function declaration's source) binds anywhere inside it, its own
// parameters included
export async function bindingsIn(fnText, file, what) {
  babelParse ??= (await import(path.join(path.resolve(import.meta.dirname, "../../tools/deminify/node_modules"), "@babel/parser/lib/index.js"))).parse;
  let ast;
  try {
    ast = babelParse(fnText, { sourceType: "module", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true, plugins: ["jsx"] });
  } catch (e) {
    throw new AnchorMissing(`${file}: ${what} does not parse on its own (${e?.message ?? e})`);
  }
  const names = new Set();
  const stack = [ast.program];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== "string") continue;
    if (n.type === "VariableDeclarator") patternNames(n.id).forEach((x) => names.add(x));
    else if (/^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(n.type)) {
      if (n.id && n.type !== "ClassMethod" && n.type !== "ObjectMethod") names.add(n.id.name);
      for (const q of n.params) patternNames(q).forEach((x) => names.add(x));
    } else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") { if (n.id) names.add(n.id.name); }
    else if (n.type === "CatchClause") patternNames(n.param).forEach((x) => names.add(x));
    for (const k in n) {
      if (NOT_CHILDREN.has(k)) continue;
      const v = n[k];
      if (Array.isArray(v)) for (const c of v) stack.push(c);
      else if (v && typeof v === "object" && typeof v.type === "string") stack.push(v);
    }
  }
  return names;
}
// throws unless the function `fnText` leaves every one of `imports` to its module-level import
export async function assertNotShadowed(fnText, imports, file, what) {
  const bound = await bindingsIn(fnText, file, what);
  const clash = imports.filter((name) => bound.has(name));
  if (clash.length) throw new AnchorMissing(`${file}: ${what} binds ${clash.join(" and ")} itself, which shadows the import the inserted code calls`);
}

// ---- the request's effort, run -----------------------------------------------------------------
// The request builder's effort code as a customized tree has it: from the request's effort
// resolution (its carried effort first) through this patch's block, with whatever later patches
// insert before it (patch 74's router level). The assert below runs it with stand-ins for upstream's
// effort functions, test/router-wire.test.js with the tree's own, so both check what the code does
// with the request's locals rather than how it reads. `names` are the locals it was found with.
export function effortSlice(text, file = "meowcode-engine.js") {
  const at = text.indexOf(MARK_REQ);
  if (at < 0) throw new AnchorMissing(`${file}: no own turn effort block`);
  const [a, b] = enclosing(text, at, file, "the own turn effort");
  const body = text.slice(a, b);
  const line = PER_TURN_LINE_RE.exec(body);
  if (!line) throw new AnchorMissing(`${file}: the request's per-turn effort`);
  const [, i, perTurn, resolvedEffort, thinking, normalized] = line;
  const res = RESOLVE_RE(resolvedEffort).exec(body);
  if (!res) throw new AnchorMissing(`${file}: the request's effort resolution`);
  const [, , wrap, model, options, carried = "carriedEffort", cap] = res;
  const decl = [...body.slice(0, res.index).matchAll(new RegExp(`^ *let ${escapeRe(carried)} = `, "gm"))].at(-1);
  const start = decl ? decl.index : body.lastIndexOf("\n", res.index) + 1;
  const open = body.indexOf(`\n${i}if (meowOwnEffort !== undefined) {\n`, at - a);
  const close = open < 0 ? -1 : body.indexOf(`\n${i}}\n`, open + 1);
  if (close < 0) throw new AnchorMissing(`${file}: the end of the own turn effort block`);
  const beta = BETA_RE.exec(body);
  const bm = BODY_MODEL_RE(options).exec(body);
  if (!beta || !bm) throw new AnchorMissing(`${file}: the per-message effort beta or the body model`);
  return {
    code: body.slice(start, close + i.length + 3),
    names: { perTurn, resolvedEffort, normalized, thinking, wrap, model, options, cap, bodyModel: bm[1], betas: beta[1], beta: beta[2] },
  };
}

// Runs a slice with `scope` standing in for every name it reads from outside itself, and returns
// the request's per-turn, resolved and normalized effort after it, with any `extra` locals.
export function runEffortSlice({ code, names }, scope, extra = []) {
  const out = [["perTurn", names.perTurn], ["resolved", names.resolvedEffort], ["normalized", names.normalized], ...extra.map((n) => [n, n])];
  const ret = out.map(([k, v]) => `${k}: typeof ${v} === "undefined" ? undefined : ${v}`).join(", ");
  return new Function("scope", `with (scope) {\n${code}\nreturn { ${ret} };\n}`)(scope);
}

// A scope of `vars`; any other name the code reads is a function that returns undefined (the
// slice's bookkeeping: telemetry, conversation size, the prompt origin).
export const standIns = (vars) =>
  new Proxy(vars, {
    has: (t, k) => typeof k === "string" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : () => undefined),
    set: (t, k, v) => ((t[k] = v), true),
  });

// What the block does with the request: an agent's own effort goes in the marker where the request
// carries one and top-level where it doesn't; nothing changes without one or with thinking off.
function checkSlice(etext, engine) {
  const slice = effortSlice(etext, engine);
  const n = slice.names;
  const BETA = { header: "per-message-effort" };
  // `model` "r" is a registry id; any other is native
  const run = ({ own, perMessage = true, thinking = { type: "adaptive" }, model = "m" }) =>
    runEffortSlice(slice, standIns({
      [n.options]: { model, effortValue: "high", agentId: "a1", querySource: "agent:fork", agentContext: { agentId: "a1" } },
      [n.thinking]: thinking, [n.betas]: perMessage ? [BETA] : [], [n.beta]: BETA, [n.model]: model, [n.bodyModel]: model,
      [n.wrap]: (f) => f(), [n.cap]: (level) => level,
      resolveEffortLevel: (m, value, o = {}) => o.hookEffortValue ?? o.turnEffort ?? value,
      supportsEffort: () => true, normalizeEffortLevel: (l) => l, supportsPerTurnEffort: () => true, resolveModelIdentity: (m) => m,
      ownTurnEffort: (id) => (id === "a1" ? own : undefined),
      foreignProviderOf: (m) => (m === "r" ? "fake" : null),
    }));
  const cases = [
    [{ own: "low" }, { perTurn: "low", resolved: "high", normalized: "high" }, "an own effort with per-message effort goes in the marker only"],
    [{ own: "low", perMessage: false }, { perTurn: "low", resolved: "low", normalized: "low" }, "an own effort without per-message effort goes top-level"],
    [{ own: undefined }, { perTurn: "high", resolved: "high", normalized: "high" }, "a request without an own effort keeps its own"],
    [{ own: "low", thinking: { type: "disabled", mechanical: true } }, { perTurn: undefined, resolved: "high", normalized: "high" }, "with thinking off nothing is set"],
    [{ own: "low", model: "r" }, { perTurn: "low", resolved: "low", normalized: "low" }, "a registry id's own effort goes top-level, with per-message effort too"],
    [{ own: "low", model: "r", perMessage: false }, { perTurn: "low", resolved: "low", normalized: "low" }, "a registry id's own effort goes top-level"],
  ];
  for (const [input, want, what] of cases) {
    const got = run(input);
    for (const k of Object.keys(want)) if (got[k] !== want[k]) throw new AnchorMissing(`${engine}: the own turn effort block, run: ${what}, but ${k} is ${got[k]}, not ${want[k]}`);
  }
}

export default {
  id: "fork-effort",
  description: "a fork runs at its own effort through the per-message effort marker, keeping the parent's prompt cache on models with per-message effort",
  async apply(tree) {
    patchTool(tree);
    patchEngine(tree);
  },
  async assert(tree) {
    const file = toolFile(tree);
    const text = tree.read(file);
    for (const s of [toolImport(file), ...guideImports(file), "let meowParentEffort = meowEffortIn;", "setOwnTurnEffort("]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    // a fork that keys its effort with the history keeps its parent's: right before its own effort is
    // taken, for the fork flag that takes it and the model patch 52's clamp resolved
    const keeps = KEEPS_RE.exec(text);
    const resolved = MODEL_RE.exec(text)?.[1];
    if (!keeps || keeps[2] !== resolved || (text.match(/forkKeepsEffort\(/g) ?? []).length !== 1) throw new AnchorMissing(`${file}: a fork on a registry id that keys its effort with the history does not keep its parent's (\`${keepsLine("<fork>", resolved ?? "<model>")}\` right before its own effort)`);
    if (!/if \(meowEffort !== meowEffortIn && !\w+\) \{/.test(text)) throw new AnchorMissing(`${file}: a fork's effort is still written onto its agent definition`);
    if (text.indexOf("let meowOwnEffort =") < 0 || text.indexOf("let meowOwnEffort =") > text.indexOf("setOwnTurnEffort(")) throw new AnchorMissing(`${file}: the fork's own effort is recorded before it is known`);
    for (const name of TOOL_NAMES) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the fork effort uses it`);
    const engine = engineFile(tree);
    const etext = tree.read(engine);
    for (const s of [engineImport(engine), registryImport(engine), MARK_REQ, "ownTurnEffort(", "let meowCeiling = () => ", "let meowResolveOwn = (meowTurnEffort) => ", "let meowLevelOf = (meowResolved) => "]) {
      if (!etext.includes(s)) throw new AnchorMissing(`${engine}: missing ${s}`);
    }
    // the own effort is set after the per-turn effort and before the request is normalized with it
    const at = etext.indexOf(MARK_REQ);
    const set = etext.search(/let \w+ = typeof \w+ === "string" && !\(\w+\.type === "disabled" && \w+\.mechanical === true\) \? \w+ : undefined;\n/);
    const use = etext.indexOf("\n    perTurnEffort,\n", at);
    if (set < 0 || set > at || use < 0) throw new AnchorMissing(`${engine}: the own turn effort is not between the per-turn effort and its use`);
    // the top-level effort is the copy taken from the last marker, and nothing after it assigns the
    // resolved effort the copy fell back to (such an assignment would never reach the wire)
    const [ba, bb] = enclosing(etext, at, engine, "the own turn effort");
    const builder = etext.slice(ba, bb);
    const pt = builder.match(PER_TURN_LINE_RE); // the per-turn line alone: the own effort now follows it
    const top = pt && TOP_RE(pt[3]).exec(builder);
    if (!top) throw new AnchorMissing(`${engine}: the request's top-level effort (let top = ...(messages, resolvedEffort, l => normalizeEffortForModel(l, ...)); let sent = top;)`);
    if (!new RegExp(`applyEffortParam\\(${escapeRe(top[5])}, `).test(builder)) throw new AnchorMissing(`${engine}: applyEffortParam does not send ${top[5]}, the top-level copy of the last marker's effort`);
    const late = new RegExp(`^ *${escapeRe(pt[3])} = `, "m").exec(builder.slice(top.index));
    if (late) throw new AnchorMissing(`${engine}: the resolved effort ${pt[3]} is assigned after the top-level effort was taken from it, where it changes nothing sent`);
    checkSlice(etext, engine);
    await assertNotShadowed(builder, ["foreignProviderOf"], engine, "the request builder (the own turn effort's function)");
    const beta = etext.match(BETA_RE);
    if (!beta) throw new AnchorMissing(`${engine}: the per-message effort beta (!betas.includes(...) ? stripOutputConfig(...) : ... stripEmptyOutputConfig(...))`);
    for (const name of [...ENGINE_NAMES, beta[2]]) if (!moduleBound(etext, name)) throw new AnchorMissing(`${engine}: ${name} is not bound at module level where the own turn effort uses it`);
    // the marker test leaves registry ids out and calls supportsPerTurnEffort the way the tree
    // defines it, both on the request's body model
    const takes = perTurnTakes(tree);
    const n = effortSlice(etext, engine).names;
    const line = perMessageLine(n.bodyModel, n.betas, n.beta, takes);
    if (!builder.includes(`\n${pt[1]}${line}\n`)) throw new AnchorMissing(`${engine}: the own turn effort's marker test is not \`${line}\` (registry ids left out, supportsPerTurnEffort called ${takes.object ? "with { model, canonical }" : "with the model and its canonical id"}, as the tree defines it)`);
  },
};
