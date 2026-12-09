// Provider capabilities (spec section 8): upstream's capability lookups answer from the registry
// for a registry id, instead of treating an unknown id as a newer Claude.
//
// The catalog adds, guards say no. One line registers every registry entry in upstream's baked
// model catalog index right after the index is built, under the id and its [1m] form; that gives
// the display name, knowledge cutoff, output limits, image limits, effort levels and default,
// adaptive thinking, and makes the id "known". A catalog entry can only add a capability: a
// missing one falls back to the first-party answer (yes), and a known id's default window is the
// standard one. So every lookup whose foreign answer is "no" or a registry value gets a guard as
// its function's first statement: when the registry owns the function's first argument (an id or
// upstream's model-facts object), it returns foreignAnswer(<key>) from meow-models.js.
//
// The assert also pins the key set of the object getModelCapabilities returns: a capability
// upstream adds fails the build here until the registry's answer is decided, instead of
// silently defaulting to the first-party behaviour.
import { AnchorMissing, ensureImport, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-capabilities";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const CATALOG_NEEDLE = "state.bakedCatalog = ";
const CAPABILITIES_NEEDLE = "acceptsMidConversationSystemMessages: ";

// One row per guarded lookup: the key foreignAnswer answers, and a needle that resolves to exactly
// one function in the built tree, the added modules included (so the xhigh row pins the env
// lookup, as the max row does: the bare capability string also occurs in meow-models.js).
export const GUARDS = [
  // grouped by the file each lives in (engine, cpc, tool search, effort, read tool): patch.js keeps
  // only the last few parses, so a pass over the rows parses each module once
  { key: "promptCaching", needle: "env2.DISABLE_PROMPT_CACHING_HAIKU" },
  { key: "midConversationSystem", needle: '"mid_conversation_system")' },
  { key: "contextWindow", needle: "?.context1mBeta ?? " },
  { key: "interleavedThinking", needle: '"interleaved_thinking"' },
  { key: "rejectsDisabledThinking", needle: '"rejects_disabled_thinking", model);' },
  { key: "structuredOutputs", needle: 'return !isModelBefore(canonicalModel, "claude-opus-4-1") && ' },
  { key: "contextManagement", needle: '"context_management", model);' },
  { key: "bytesPerToken", needle: "KNOWN_CLAUDE_MODEL_IDS.has(" },
  { key: "costUsd", needle: "calculateModelCost(getModelCostsForUsage(model, usage), usage)) * pricing.multiplier;" },
  { key: "betas", needle: "dropLongContextBetaWhenUnsupported(model, refusedBetas.size === 0" },
  { key: "toolSearchModel", needle: "let unsupportedModels = getUnsupportedToolSearchModels();" },
  { key: "toolSearch", needle: '"tengu_swift_pelican"' },
  { key: "maxEffort", needle: 'getEnvEffortCapability("max_effort"' },
  { key: "xhighEffort", needle: 'getEnvEffortCapability("xhigh_effort"' },
  { key: "pdf", needle: "LEGACY_CLAUDE_MODELS)" },
];

// The key paths of the object getModelCapabilities returns, as of 2.1.337 (nested object
// literals as dotted paths). The test's snapshot holds the registry's answer for each.
// skipsSummaryScratchpad (2.1.337, the "no_summary_scratchpad" capability) needs no guard: a
// registry entry has no such capability and no prompt bundle, so it reads false, and a registry
// model's compaction keeps upstream's full summary prompt, as any model without a bundle does.
export const CAPABILITY_KEYS = [
  "model", "modelContextWindow", "modelContextWindowWithoutContext1m", "maxOutputTokens", "canonical", "settingsKey",
  "longContextWindowWithoutOptIn", "optsInTo1m", "apiContextWindowWithoutOptIn", "servedWindow", "servedDefaultAutoCompactWindow",
  "recognized", "bytesPerToken", "clientDataAutoCompactWindow", "clientData",
  "thinking.supported", "thinking.alwaysOn", "thinking.rejectsDisabled", "thinking.capsEffortWhenDisabled",
  "acceptsTemperature", "acceptsForcedToolChoice", "acceptsStructuredOutputs", "skipsSummaryScratchpad", "identity", "servedRefusalRoutes",
  "capabilities.acceptsMidConversationSystemMessages", "capabilities.acceptsToolAdditions", "capabilities.getsToolLoadedText",
  "capabilities.acceptsPerTurnEffort", "capabilities.supportsEffort",
];

const imports = (file, names) => names.map((name) => `import { ${name} } from "${specifier(file, "meow-models.js")}";`);
const GUARD_IMPORTS = ["foreignProviderOf", "foreignAnswer"];
const CATALOG_IMPORTS = ["addForeignEntries"];

// Every AST node under `node`, depth first.
function* walk(node) {
  if (!node || typeof node.type !== "string") return;
  yield node;
  for (const [k, v] of Object.entries(node)) {
    if (k === "loc") continue;
    if (Array.isArray(v)) for (const child of v) yield* walk(child);
    else if (v && typeof v.type === "string") yield* walk(v);
  }
}

// The declaration functionContaining found, as an AST node.
async function declarationOf(tree, needle) {
  const hit = await functionContaining(tree, needle);
  const ast = await parseModule(tree, hit.file);
  // descend only into nodes whose range holds the declaration
  let node = null;
  const visit = (n) => {
    if (node || !n || typeof n.type !== "string" || n.start > hit.start || n.end < hit.end) return;
    if (n.type === "FunctionDeclaration" && n.start === hit.start) return void (node = n);
    for (const [k, v] of Object.entries(n)) if (k !== "loc") (Array.isArray(v) ? v : [v]).forEach(visit);
  };
  visit(ast.program);
  if (!node) throw new AnchorMissing(`${hit.file}: no function declaration at ${hit.name}`);
  return { ...hit, node, where: `${hit.file}: ${hit.name} (holding ${JSON.stringify(needle)})` };
}

// Where a line goes that starts at `start`: the line's start and its indentation.
function lineAt(text, start, where) {
  const lineStart = text.lastIndexOf("\n", start) + 1;
  const indent = text.slice(lineStart, start);
  if (indent.trim()) throw new AnchorMissing(`${where}: the statement does not start a line`);
  return { lineStart, indent };
}

// A guard: the function's first parameter, its first statement, and the line that goes before it.
async function guardShape(tree, { key, needle }) {
  const { file, node, where } = await declarationOf(tree, needle);
  const [param] = node.params;
  const p = param?.type === "Identifier" ? param : param?.type === "AssignmentPattern" && param.left.type === "Identifier" ? param.left : null;
  if (!p) throw new AnchorMissing(`${where} no longer takes the model as a plain first parameter`);
  const [first] = node.body.body;
  if (!first) throw new AnchorMissing(`${where} has an empty body`);
  const text = tree.read(file);
  const { lineStart, indent } = lineAt(text, first.start, where);
  const line = `if (foreignProviderOf(${p.name})) return foreignAnswer("${key}", ${p.name}); ${mark(key)}`;
  const done = text.startsWith(`${indent}${line}\n`, lineStart);
  const present = text.slice(node.start, node.end).includes(`${mark(key)}\n`);
  return { key, file, where, edit: { at: lineStart, insert: `${indent}${line}\n` }, done, present, text };
}

// The catalog line: right after `<state>.bakedCatalog = <index>(<catalog>);`.
async function catalogShape(tree) {
  const { file, node, where } = await declarationOf(tree, CATALOG_NEEDLE);
  const hits = [...walk(node.body)].filter((n) => {
    if (n.type !== "ExpressionStatement") return false;
    const e = n.expression;
    return e.type === "AssignmentExpression" && e.operator === "=" && e.left.type === "MemberExpression" && !e.left.computed && e.left.object.type === "Identifier"
      && e.left.property.type === "Identifier" && e.left.property.name === "bakedCatalog" && e.right.type === "CallExpression" && e.right.callee.type === "Identifier"
      && e.right.arguments.length === 1 && e.right.arguments[0].type === "Identifier";
  });
  if (hits.length !== 1) throw new AnchorMissing(`${where}: ${hits.length} statements read \`<state>.bakedCatalog = <index>(<catalog>);\`, not one`);
  const [statement] = hits;
  const text = tree.read(file);
  const { indent } = lineAt(text, statement.start, where);
  const line = `addForeignEntries(${statement.expression.left.object.name}.bakedCatalog); ${mark("catalog")}`;
  const done = text.startsWith(`\n${indent}${line}\n`, statement.end);
  const present = text.slice(node.start, node.end).includes(`${mark("catalog")}\n`);
  return { key: "catalog", file, where, edit: { at: statement.end, insert: `\n${indent}${line}` }, done, present, text };
}

// The key paths of the object literal getModelCapabilities returns.
async function capabilityKeys(tree) {
  const { node, where } = await declarationOf(tree, CAPABILITIES_NEEDLE);
  const returns = node.body.body.filter((n) => n.type === "ReturnStatement" && n.argument?.type === "ObjectExpression");
  if (returns.length !== 1) throw new AnchorMissing(`${where} no longer returns one object literal`);
  const paths = [];
  const visit = (object, prefix) => {
    for (const prop of object.properties) {
      // a feature compiled off leaves an empty spread behind (`...{}`, 2.1.337): it adds no key
      if (prop.type === "SpreadElement" && prop.argument.type === "ObjectExpression" && prop.argument.properties.length === 0) continue;
      const name = prop.type === "ObjectProperty" && !prop.computed ? (prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "StringLiteral" ? prop.key.value : null) : null;
      if (name === null) throw new AnchorMissing(`${where}: its returned object has a spread or computed key`);
      if (prop.value.type === "ObjectExpression") visit(prop.value, `${prefix}${name}.`);
      else paths.push(`${prefix}${name}`);
    }
  };
  visit(returns[0].argument, "");
  return paths;
}

async function shapes(tree) {
  const out = [];
  for (const guard of GUARDS) out.push(await guardShape(tree, guard));
  out.push(await catalogShape(tree));
  return out;
}

const count = (text, needle) => text.split(needle).length - 1;

export default {
  id: ID,
  description: "registry model ids: catalog entries for what they support, guards for what they do not",
  async apply(tree) {
    const all = await shapes(tree);
    const files = [...new Set(all.map((s) => s.file))];
    for (const file of files) {
      // later positions first, so earlier ones stay valid
      const edits = all.filter((s) => s.file === file && !s.done && !s.present).map((s) => s.edit).sort((a, b) => b.at - a.at);
      let text = tree.read(file);
      for (const { at, insert } of edits) text = text.slice(0, at) + insert + text.slice(at);
      if (edits.length) tree.write(file, text);
    }
    for (const s of all) for (const statement of imports(s.file, s.key === "catalog" ? CATALOG_IMPORTS : GUARD_IMPORTS)) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const keys = await capabilityKeys(tree);
    const changed = [...keys.filter((k) => !CAPABILITY_KEYS.includes(k)), ...CAPABILITY_KEYS.filter((k) => !keys.includes(k))];
    if (changed.length) throw new AnchorMissing(`getModelCapabilities gained or lost ${changed.join(", ")}: decide the registry's answer, then update CAPABILITY_KEYS and the snapshot`);

    for (const s of await shapes(tree)) {
      const marks = count(s.text, `${mark(s.key)}\n`);
      if (marks !== 1) throw new AnchorMissing(`${s.file}: the provider-capabilities ${s.key} line occurs ${marks} times, not once`);
      if (!s.done)
        throw new AnchorMissing(s.key === "catalog" ? `${s.where}: the catalog line does not follow the index statement` : `${s.where}: the ${s.key} guard is not its first statement, or no longer reads ${JSON.stringify(s.edit.insert.trim())}`);
      for (const statement of imports(s.file, s.key === "catalog" ? CATALOG_IMPORTS : GUARD_IMPORTS))
        if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    }
  },
};
