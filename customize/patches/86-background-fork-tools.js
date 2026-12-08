// A background session on a registry model keeps the tool set of the session it copied (final
// review I3, D3; ruling 110 (b)). `/fork` with the agent view open starts a background session on
// the copied conversation, and upstream's task-tool switch (areTodoToolsEnabled) turns the task
// tools on for every background session, where a foreground session gets them by its model, which
// no registry model is. So a GPT /fork's first request added TaskCreate, TaskGet, TaskList and
// TaskUpdate ahead of the whole copied history and re-sent it uncached, though it kept the right
// cache key. One line, the switch's first test, rewritten in place:
//   gate   `if (<background>() || <optIn>()) {` becomes
//          `if (<background>() && backgroundTaskTools(<mainLoopCanonical>) || <optIn>()) {`
//          (meow-background-tools.js): while a session that continues a copied session runs on a
//          registry model the background rule gives way and the foreground rule decides, as it did
//          for the copied session; on a model of ours, and in a fresh background session (a new
//          agent-view session, a background job), nothing changes (ruling 111). The user's opt-in
//          still turns the tools on.
// The line ends `// meowcode: background-fork-tools gate`; every name is read from the switch's own
// shape: the background test (checked to be upstream's isBackgroundSession check), the opt-in, and
// the main loop model reader the switch's next statement calls.
import { AnchorMissing, ensureImport, escapeRe, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "background-fork-tools";
const MARK = `// meowcode: ${ID} gate`;
const MODULE = "meow-background-tools.js";
// the task-tool switch: its last line reads the env override
const NEEDLE = "CLAUDE_CODE_ENABLE_TODO_TOOLS === true";

const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const bareCall = (n) => n?.type === "CallExpression" && id(n.callee) && n.arguments.length === 0;
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);

async function shape(tree) {
  const fn = await functionContaining(tree, NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(NEEDLE)})`;
  const ast = await parseModule(tree, file);
  const node = ast.program.body.find((n) => n.type === "FunctionDeclaration" && n.start === fn.start);
  const [first, second] = node?.body.body ?? [];
  // `if (<background>() [&& backgroundTaskTools(<canon>)] || <optIn>()) { return true; }`
  const test = first?.type === "IfStatement" && first.test.type === "LogicalExpression" && first.test.operator === "||" ? first.test : null;
  const returnsTrue = first?.consequent?.type === "BlockStatement" && first.consequent.body.length === 1 && first.consequent.body[0].type === "ReturnStatement" && first.consequent.body[0].argument?.type === "BooleanLiteral" && first.consequent.body[0].argument.value === true;
  const left = test?.left;
  const gated = left?.type === "LogicalExpression" && left.operator === "&&";
  const background = gated ? left.left : left;
  if (!test || !returnsTrue || !bareCall(background) || !bareCall(test.right) || first.alternate) throw new AnchorMissing(`${where} no longer starts with \`if (<background>() || <optIn>()) { return true; }\``);
  // `let <model> = <canon>();`: the main loop model the rest of the switch decides by
  const d = second?.type === "VariableDeclaration" && second.declarations.length === 1 ? second.declarations[0] : null;
  if (!bareCall(d?.init)) throw new AnchorMissing(`${where}: its second statement is not \`let <model> = <mainLoopModel>();\``);
  const canon = d.init.callee.name;
  if (!text.slice(node.start, node.end).includes(`${d.id.name} === undefined`)) throw new AnchorMissing(`${where} no longer decides by \`${d.id.name}\``);
  // the background test is upstream's: `function <background>() { return isBackgroundSession() || ... }`
  const bg = background.callee.name;
  const defs = tree.grepFiles(`function ${bg}() {`).filter((f) => new RegExp(`^function ${escapeRe(bg)}\\(\\) \\{\\n +return isBackgroundSession\\(\\) \\|\\| `, "m").test(tree.read(f)));
  if (defs.length !== 1) throw new AnchorMissing(`${where}: ${bg} is not upstream's background-session test (\`return isBackgroundSession() || ...\`) in one module`);
  for (const name of [bg, test.right.callee.name, canon]) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level`);
  const lineStart = text.lastIndexOf("\n", first.start) + 1;
  const lineEnd = text.indexOf("\n", first.start);
  const want = `${text.slice(lineStart, first.start)}if (${bg}() && backgroundTaskTools(${canon}) || ${test.right.callee.name}()) { ${MARK}`;
  const line = text.slice(lineStart, lineEnd);
  if (gated && line !== want) throw new AnchorMissing(`${where}: the gate no longer reads \`${want.trim()}\``);
  if (!gated && line !== `${text.slice(lineStart, first.start)}if (${bg}() || ${test.right.callee.name}()) {`) throw new AnchorMissing(`${where}: the switch's first test does not take a line of its own`);
  return { file, text, where, lineStart, lineEnd, line: want, done: gated, imports: [`import { backgroundTaskTools } from "${specifier(file, MODULE)}";`] };
}

export default {
  id: ID,
  description: "a background session that continues a copied session on a registry model keeps that session's task tools",
  async apply(tree) {
    const s = await shape(tree);
    if (!s.done) tree.write(s.file, s.text.slice(0, s.lineStart) + s.line + s.text.slice(s.lineEnd));
    for (const statement of s.imports) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const s = await shape(tree);
    if (!s.done) throw new AnchorMissing(`${s.where}: the gate is not in place`);
    const marks = s.text.split(`${MARK}\n`).length - 1;
    if (marks !== 1) throw new AnchorMissing(`${s.file}: the ${ID} gate occurs ${marks} times, not once`);
    for (const statement of s.imports) if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
  },
};
