// Provider routing (spec sections 3 and 5): any model id the registry owns gets a stock SDK client
// whose fetch is the provider fetch (meow-provider-client.js), built before any Claude auth runs.
// The client factory (the one function that logs "[API:request] Creating client, ...") opens
// with a destructure of its one argument; the routing line goes in as the first statement after
// it, so it returns before the admin-settings wait, the OAuth refresh, the auth-token header and
// upstream's fetch wrapper. It builds the client with the class the factory's own final return
// uses, so the client is upstream's, not a second copy of the SDK.
//
// The assert also pins three facts the rest of the seam relies on:
//   - upstream's provider lookup stays untouched: its call sites are counted, so a release that
//     adds one fails here until the new site is classified (spec Appendix C). A call inside a
//     function that takes a parameter of that name calls the parameter, not upstream's lookup
//     (2.1.337's naming pass gave that name to mergeModelRowSettings' callback, which its one
//     caller fills with resolveModelIdentity); those are counted apart and pinned too, so a new
//     one is looked at before the build passes;
//   - every content block type upstream knows is in the seam's table (meow-provider-seam.js);
//   - the dynamic model-config fetch stays off: it builds a factory client with no model and
//     would send a registry id to Anthropic's models endpoint.
import { AnchorMissing, ensureImport, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";
import { BLOCK_TYPES } from "../added/src/meow-provider-seam.js";

const ID = "provider-routing";
const MARK = `// meowcode: ${ID} client`;
const NEEDLE = "[API:request] Creating client, ANTHROPIC_CUSTOM_HEADERS present: ";
// Written in two parts so this file never holds the call text it counts.
const PROVIDER_CALL = "getModelProvider" + "(";
export const GET_MODEL_PROVIDER_CALLS = 65;
export const SHADOWED_PROVIDER_CALLS = 1;
const PROVIDER_NAME = PROVIDER_CALL.slice(0, -1);
// a parameter list naming the lookup, ahead of a function body: only files that match are parsed
const PARAM_RE = new RegExp(`\\(([^()]*[,\\s])?${PROVIDER_NAME}\\b[^()]*\\)\\s*(\\{|=>)`);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const AUTH_STEPS = ["refreshOAuthTokensWithResult(", "applyAuthTokenHeader(", "createApiFetch("];
const KNOWN_BLOCKS = "KNOWN_CONTENT_BLOCK_TYPES = [";
const DYNAMIC_CONFIG = "function isDynamicModelConfigFetchEnabled()";
const DYNAMIC_CONFIG_OFF = /function isDynamicModelConfigFetchEnabled\(\) \{\s*return false;\s*\}/;
const FIELDS = ["model", "maxRetries", "querySource", "agentContext"];

export async function factoryOf(tree) {
  const { file, name } = await functionContaining(tree, NEEDLE);
  return { file, name };
}

// The factory's declaration node.
async function factoryNode(tree) {
  const hit = await functionContaining(tree, NEEDLE);
  const ast = await parseModule(tree, hit.file);
  const node = ast.program.body.map((n) => (n.type === "ExportNamedDeclaration" ? n.declaration : n)).find((n) => n?.type === "FunctionDeclaration" && n.start === hit.start);
  if (!node) throw new AnchorMissing(`${hit.file}: the client factory ${hit.name} is not a top-level function`);
  return { ...hit, node };
}

// The factory's shape: the locals its leading `let { ... } = <param>;` binds to the four fields,
// the SDK class its final `return new <Sdk>(<options>);` builds, and where the destructure ends.
async function shapeOf(tree) {
  const { file, name, node } = await factoryNode(tree);
  const where = `${file}: client factory ${name}`;
  const [param] = node.params;
  const [first] = node.body.body;
  const decl = first?.type === "VariableDeclaration" && first.declarations.length === 1 ? first.declarations[0] : null;
  if (!param || param.type !== "Identifier" || decl?.id.type !== "ObjectPattern" || decl.init?.type !== "Identifier" || decl.init.name !== param.name)
    throw new AnchorMissing(`${where} no longer opens with \`let { ... } = ${param?.name ?? "<param>"};\``);
  const locals = {};
  for (const prop of decl.id.properties) {
    if (prop.type !== "ObjectProperty" || prop.computed || prop.key.type !== "Identifier") continue;
    const value = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
    if (value.type === "Identifier") locals[prop.key.name] = value.name;
  }
  const missing = FIELDS.filter((f) => !locals[f]);
  if (missing.length) throw new AnchorMissing(`${where}: its leading destructure no longer binds ${missing.join(", ")}`);
  const last = node.body.body.at(-1);
  if (last?.type !== "ReturnStatement" || last.argument?.type !== "NewExpression" || last.argument.callee.type !== "Identifier")
    throw new AnchorMissing(`${where} no longer ends with \`return new <Sdk>(<options>);\``);
  const sdk = last.argument.callee.name;
  const line = `let meowProvider = foreignProviderOf(${locals.model}); if (meowProvider) return new ${sdk}(foreignClientOptions(meowProvider, { model: ${locals.model}, maxRetries: ${locals.maxRetries}, querySource: ${locals.querySource}, agentContext: ${locals.agentContext} })); ${MARK}`;
  const text = tree.read(file);
  const lineStart = text.lastIndexOf("\n", first.start) + 1;
  const indent = text.slice(lineStart, first.start);
  if (indent.trim()) throw new AnchorMissing(`${where}: its leading destructure does not start a line`);
  return { file, name, where, node, at: first.end, line, indent, imports: imports(file) };
}

// The occurrences of the call text, split into those that can reach upstream's lookup and those
// inside a function whose own parameter has the lookup's name (the call reaches the parameter).
export async function providerCalls(tree) {
  let calls = 0;
  const shadowed = [];
  for (const file of tree.grepFiles(PROVIDER_CALL)) {
    const text = tree.read(file);
    const total = text.split(PROVIDER_CALL).length - 1;
    calls += total;
    if (!PARAM_RE.test(text)) continue;
    const ast = await parseModule(tree, file);
    const ranges = [];
    const visit = (node) => {
      if (!node || typeof node.type !== "string") return;
      if (FUNCTIONS.has(node.type) && node.params.some((p) => (p.type === "AssignmentPattern" ? p.left : p).name === PROVIDER_NAME)) {
        ranges.push({ start: node.body.start, end: node.body.end, name: node.id?.name ?? node.key?.name ?? "<anonymous>" });
        return;
      }
      for (const k of Object.keys(node)) {
        if (k === "loc") continue;
        const v = node[k];
        if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === "string") visit(v);
      }
    };
    visit(ast.program);
    for (let at = text.indexOf(PROVIDER_CALL); at >= 0; at = text.indexOf(PROVIDER_CALL, at + 1)) {
      if (/[\w$.]/.test(text[at - 1] ?? "")) continue;
      const range = ranges.find((r) => r.start <= at && at < r.end);
      if (range) shadowed.push(`${file}:${range.name}`);
    }
  }
  return { calls: calls - shadowed.length, shadowed };
}

const imports = (file) => [
  `import { foreignProviderOf } from "${specifier(file, "meow-models.js")}";`,
  `import { foreignClientOptions } from "${specifier(file, "meow-provider-client.js")}";`,
];

export default {
  id: ID,
  description: "registry model ids get a client whose fetch is the provider fetch, before any Claude auth",
  async apply(tree) {
    const shape = await shapeOf(tree);
    const text = tree.read(shape.file);
    if (!text.includes(MARK)) tree.write(shape.file, text.slice(0, shape.at) + `\n${shape.indent}${shape.line}` + text.slice(shape.at));
    for (const statement of shape.imports) ensureImport(tree, shape.file, statement);
  },
  async assert(tree) {
    const shape = await shapeOf(tree);
    const text = tree.read(shape.file);
    const marks = text.split(MARK).length - 1;
    if (marks !== 1) throw new AnchorMissing(`${shape.file}: the provider routing line occurs ${marks} times, not once`);
    if (!text.startsWith(`\n${shape.indent}${shape.line}\n`, shape.at))
      throw new AnchorMissing(`${shape.where}: the provider routing line is not the first statement after its destructure, or no longer reads ${JSON.stringify(shape.line)}`);
    const body = text.slice(shape.node.start, shape.node.end);
    const at = body.indexOf(MARK);
    for (const step of AUTH_STEPS) {
      const stepAt = body.indexOf(step);
      if (stepAt < 0) throw new AnchorMissing(`${shape.where} no longer calls ${step}`);
      if (at > stepAt) throw new AnchorMissing(`${shape.where}: the provider routing line comes after ${step}`);
    }
    for (const statement of shape.imports) if (!text.includes(`\n${statement}\n`) && !text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${shape.file}: missing ${statement}`);

    const { calls, shadowed } = await providerCalls(tree);
    if (calls !== GET_MODEL_PROVIDER_CALLS)
      throw new AnchorMissing(`${PROVIDER_CALL} occurs ${calls} times, not ${GET_MODEL_PROVIDER_CALLS}: classify the new call sites (spec Appendix C) and update GET_MODEL_PROVIDER_CALLS`);
    if (shadowed.length !== SHADOWED_PROVIDER_CALLS)
      throw new AnchorMissing(`${PROVIDER_CALL} is called through a parameter of that name ${shadowed.length} times, not ${SHADOWED_PROVIDER_CALLS} (${shadowed.join(", ")}): check what each caller passes; a caller passing upstream's lookup is a call site to classify (spec Appendix C)`);

    const blocksFile = fileWith(tree, KNOWN_BLOCKS, "meowcode-engine.js");
    const list = new RegExp(`KNOWN_CONTENT_BLOCK_TYPES = \\[([^\\]]*)\\]`).exec(tree.read(blocksFile))?.[1];
    const items = list === undefined ? [] : list.split(",").map((s) => s.trim()).filter(Boolean);
    if (!items.length || items.some((s) => !/^"[^"\\]+"$/.test(s))) throw new AnchorMissing(`${blocksFile}: KNOWN_CONTENT_BLOCK_TYPES is no longer a list of string literals`);
    const unknown = items.map((s) => s.slice(1, -1)).filter((type) => !Object.keys(BLOCK_TYPES).includes(type));
    if (unknown.length) throw new AnchorMissing(`upstream knows content block types the seam does not: ${unknown.join(", ")} (add them to BLOCK_TYPES in meow-provider-seam.js)`);

    const engine = fileWith(tree, DYNAMIC_CONFIG, "meowcode-engine.js");
    if (!DYNAMIC_CONFIG_OFF.test(tree.read(engine))) throw new AnchorMissing("dynamic model-config fetch is on: guard waitForModelConfigFetch for registry ids");
  },
};
