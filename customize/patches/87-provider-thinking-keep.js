// No thinking signed by one provider is kept for a request to another (spec section 3 patch 8,
// section 11 "Switching provider mid-session"; ruling 112). normalizeMessagesForApi hands the
// session's foreign-thinking retention to filterModelIncompatibleMessages. On the first-party
// route that retention is `all` (resolveForeignThinkingKeep), and shouldKeepModelIncompatibleMessage
// then keeps every entry whose `message.model` is a string, so a switch back to Claude sent a
// Gemini or OpenAI turn's thinking, with its `meow1:` signature, to Anthropic. Anthropic rejects
// it, and upstream strips all thinking and retries: a wasted request on every switch.
// One inserted line, the function's first statement (before its `switch`):
//   guard  `if (foreignProviderOf(<entry>.message.model) !== foreignProviderOf(<model>)) return false;`
//          (meow-models.js): an entry from another provider than the request's is never kept.
//          Between two models of one provider upstream's rule stands; for a native session both
//          sides are null and nothing changes.
// The line ends `// meowcode: provider-thinking-keep guard`; `<entry>` and `<model>` are the
// function's first two parameters, read from its shape. foreignProviderOf is already imported into
// the engine by earlier provider patches, so the import is a no-op there; the assert checks it is
// present exactly once.
import { AnchorMissing, ensureImport, escapeRe, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-thinking-keep";
const MARK = `// meowcode: ${ID} guard`;
const MODULE = "meow-models.js";
// the `upgrade` retention's case: unique in 2.1.330, inside shouldKeepModelIncompatibleMessage
const NEEDLE = "return isModelUpgrade(entry.message.model, model);";

const id = (n) => n?.type === "Identifier";

async function shape(tree) {
  const fn = await functionContaining(tree, NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(NEEDLE)})`;
  const ast = await parseModule(tree, file);
  const node = ast.program.body.find((n) => n.type === "FunctionDeclaration" && n.start === fn.start);
  const [entry, model] = node?.params ?? [];
  if (!id(entry) || !id(model) || node.params.length !== 3) throw new AnchorMissing(`${where} no longer takes \`(<entry>, <model>, <retentionMode>)\``);
  const want = `if (foreignProviderOf(${entry.name}.message.model) !== foreignProviderOf(${model.name})) return false; ${MARK}`;
  const body = node.body.body;
  // `switch (<retentionMode>) { ... }`, upstream's first statement, or our guard then the switch
  const first = body[0];
  const done = first?.type === "IfStatement" && text.slice(first.start, text.indexOf("\n", first.start)) === want;
  const sw = done ? body[1] : first;
  if (sw?.type !== "SwitchStatement" || !id(sw.discriminant) || sw.discriminant.name !== node.params[2].name) throw new AnchorMissing(`${where} no longer starts with \`switch (${node.params[2].name ?? "<retentionMode>"})\``);
  if (body.length !== (done ? 2 : 1)) throw new AnchorMissing(`${where} holds more than its switch${done ? " and the guard" : ""}`);
  const lineStart = text.lastIndexOf("\n", sw.start) + 1;
  const indent = text.slice(lineStart, sw.start);
  if (!/^ *$/.test(indent)) throw new AnchorMissing(`${where}: the switch does not start a line of its own`);
  if (done && text.slice(text.lastIndexOf("\n", first.start) + 1, first.start) !== indent) throw new AnchorMissing(`${where}: the guard is not indented as the switch`);
  return { file, text, where, lineStart, line: `${indent}${want}\n`, done, statement: `import { foreignProviderOf } from "${specifier(file, MODULE)}";` };
}

export default {
  id: ID,
  description: "a thinking block signed by one provider is never kept for a request to another",
  async apply(tree) {
    const s = await shape(tree);
    if (!s.done) tree.write(s.file, s.text.slice(0, s.lineStart) + s.line + s.text.slice(s.lineStart));
    ensureImport(tree, s.file, s.statement);
  },
  async assert(tree) {
    const s = await shape(tree);
    if (!s.done) throw new AnchorMissing(`${s.where}: the guard is not its first statement`);
    const marks = s.text.split(`${MARK}\n`).length - 1;
    if (marks !== 1) throw new AnchorMissing(`${s.file}: the ${ID} guard occurs ${marks} times, not once`);
    const imports = s.text.match(new RegExp(`^${escapeRe(s.statement)}$`, "gm"))?.length ?? 0;
    if (imports !== 1) throw new AnchorMissing(`${s.file}: ${s.statement} occurs ${imports} times, not once`);
  },
};
