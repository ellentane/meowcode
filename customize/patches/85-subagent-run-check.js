// Every agent run is checked where it starts (final review C1, I1 and minor 1; controller ruling
// 109); the owner's rule: nothing switches the model or provider silently. The launch clamps
// (patches 52 and 59) check an Agent tool launch and a Workflow agent, but a forked skill or command,
// an observer, the inheriting forks of /fork, /subtask and /btw, a teammate's every turn and a
// rebuilt agent went through unchecked: a forked skill naming a model of ours that availableModels
// refuses ran on its GPT parent's model (upstream inherits the parent's model in its place, with
// only a passing notice), and "Subagent providers: none" did not stop a GPT skill. Every one of
// them starts in startAgentRun, which resolves the run's model with upstream's
// resolveSubagentModelLogged. Two lines there, each ending `// meowcode: subagent-run-check <key>`:
//   hold   right before the resolution: the restricted-model warning the run was handed
//          (onModelRestricted, upstream's notice that it put another model in place of the one
//          asked for) is kept aside, and the resolution gets one that records each (asked, given)
//          pair it reports;
//   check  right after it: runRefusal (meow-subagent-guide.js) refuses a pair that crosses
//          providers, either way, and a registry model that subagents may not use, that the model
//          settings don't allow (upstream's isModelAllowed), that is not signed in now or not
//          listed. It throws SubagentRefusal with the launch clamp's text, before any request (the
//          model's facts are fetched after this). Otherwise the recorded warnings go to the handler
//          the run was handed, so a refused run never shows one.
//          A resume (run "resume", the resume's preparation) is not refused here: that preparation
//          refuses with its own release of the resume lock, and patch 84's guard runs the same
//          check right after this resolution there, with these warnings (they reach its hold).
//          The check is handed what the run was asked to resolve (`asked`: the model the run was
//          asked for, then the definition's model, the resolution's own third and first
//          arguments), so a run that names a registry model with no committed docs facts (a
//          forked skill's or command's `model`) is refused as the Agent launch is, and one that
//          inherits its model is not (re-review risk 2; ruling 12).
// Patches 52 and 59 keep their clamps: a launch this check refuses never reaches them, so no run
// is refused twice.
// Every name a line uses is read from the shape around it; isModelAllowed is checked to be bound at
// module level.
import { AnchorMissing, ensureImport, escapeRe, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "subagent-run-check";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const MODULE = "meow-subagent-guide.js";
// the run's model resolution, in startAgentRun only (the engine declares it as a function)
const NEEDLE = "= resolveSubagentModelLogged(";
// the resume's preparation (patch 84's needle) and its run, which the check leaves to patch 84
const RESUME_NEEDLE = '"observer_resume_sidecar_unconfirmed"';
const RESUME_RUN_RE = /^ +run: \w+\.isResume \? "resume" : "rebuild",$/m;

const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
function nodesUnder(node) {
  const out = [];
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== "string") continue;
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
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);
const lineStartOf = (text, at) => text.lastIndexOf("\n", at - 1) + 1;
const lineEndOf = (text, at) => text.indexOf("\n", at);
// a statement that sits on one of this patch's lines
const isOurs = (text, n) => text.slice(n.start, lineEndOf(text, n.start)).includes(`// meowcode: ${ID} `);

async function shape(tree) {
  const fn = await functionContaining(tree, NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(NEEDLE)})`;
  const ast = await parseModule(tree, file);
  const node = ast.program.body.find((n) => n.type === "FunctionDeclaration" && n.start === fn.start)
    ?? ast.program.body.find((n) => n.type === "ExportNamedDeclaration" && n.declaration?.start === fn.start)?.declaration;
  if (!node?.async || node.params.length !== 1 || node.params[0].type !== "ObjectPattern") throw new AnchorMissing(`${where} is no longer \`async function <name>({ ... })\``);
  // the locals its parameter's `agentDefinition`, `model`, `run` and `onModelRestricted` bind
  const local = (key) => {
    const p = node.params[0].properties.find((q) => q.type === "ObjectProperty" && !q.computed && id(q.key, key));
    return id(p?.value) ? p.value.name : null;
  };
  const run = local("run"), warn = local("onModelRestricted"), requested = local("model"), definition = local("agentDefinition");
  if (!run || !warn || !requested || !definition) throw new AnchorMissing(`${where} no longer takes \`{ agentDefinition: <definition>, model: <requested>, ..., run: <run>, ..., onModelRestricted }\``);
  const body = node.body.body.filter((n) => !isOurs(text, n));
  const at = body.findIndex((n) => n.type === "VariableDeclaration" && n.declarations.length === 1 && n.declarations[0].init?.type === "CallExpression" && id(n.declarations[0].init.callee, "resolveSubagentModelLogged"));
  const resolution = body[at];
  if (!resolution || !id(resolution.declarations[0].id)) throw new AnchorMissing(`${where}: no \`let <model> = resolveSubagentModelLogged(...);\``);
  const gen = resolution.declarations[0].id.name;
  const args = resolution.declarations[0].init.arguments;
  if (args.filter((a) => id(a, warn)).length !== 1) throw new AnchorMissing(`${where}: the resolution is not handed ${warn} once`);
  // what the run asks to resolve: the requested model (its third argument) and the definition's
  // model (its first: `<fn>(<definition>, <expression>)`, which reads the definition and the
  // settings only, so the check reads it again as the resolution was handed it)
  const [defArg, , askArg] = args;
  if (!id(askArg, requested)) throw new AnchorMissing(`${where}: the resolution's third argument is not ${requested}`);
  if (defArg?.type !== "CallExpression" || !id(defArg.callee) || defArg.arguments.length !== 2 || !id(defArg.arguments[0], definition) || !["MemberExpression", "Identifier"].includes(defArg.arguments[1].type) || nodesUnder(defArg.arguments[1]).some((n) => n.type.includes("Call")))
    throw new AnchorMissing(`${where}: the resolution's first argument is not \`<fn>(${definition}, <name or member>)\``);
  const defText = text.slice(defArg.start, defArg.end);
  // the warning is used by the resolution alone, so the hold sees every warning the run gives
  const uses = body.flatMap((n) => nodesUnder(n)).filter((n) => id(n, warn)).length;
  if (uses !== 1) throw new AnchorMissing(`${where}: ${warn} is used ${uses} times in its body, not once (by the resolution)`);
  // right after the resolution, the run's facts are fetched for that model: `return <facts>(<model>, ...)`
  const next = body[at + 1];
  if (next?.type !== "ReturnStatement" || next.argument?.type !== "CallExpression" || !id(next.argument.arguments[0], gen)) throw new AnchorMissing(`${where}: the resolution is not followed by \`return <facts>(${gen}, ...)\``);
  // the run a resume passes, which the check leaves to patch 84's guard
  if (!text.slice(node.start, node.end).includes(`${run} === "resume"`)) throw new AnchorMissing(`${where} no longer tells a resume by \`${run} === "resume"\``);
  const resumeFile = fileWith(tree, RESUME_NEEDLE, "agent/subagents/subagent-resume.js");
  if (!RESUME_RUN_RE.test(tree.read(resumeFile))) throw new AnchorMissing(`${resumeFile}: the resume's preparation no longer starts its run with \`run: <opts>.isResume ? "resume" : "rebuild",\``);
  const start = lineStartOf(text, resolution.start);
  const ind = text.slice(start, resolution.start);
  if (ind.trim()) throw new AnchorMissing(`${where}: the resolution does not start a line`);
  const end = lineEndOf(text, resolution.end) + 1;
  if (text.slice(resolution.end, end - 1).replace(/\s*\/\/[^\n]*$/, "").trim()) throw new AnchorMissing(`${where}: the resolution does not end its line`);
  const hold = `${ind}let meowSwitches = []; let meowWarn = ${warn}; ${warn} = (...meowArgs) => { meowSwitches.push(meowArgs); }; ${mark("hold")}`;
  const check = `${ind}let meowWhy = ${run} === "resume" ? null : runRefusal(${gen}, { switches: meowSwitches, allowed: isModelAllowed(${gen}), asked: [${requested}, ${defText}] }); if (meowWhy !== null) { throw new SubagentRefusal(meowWhy); } for (let meowArgs of meowSwitches) meowWarn?.(...meowArgs); ${mark("check")}`;
  return {
    file, text, where,
    edits: [
      { key: "hold", at: start, line: hold, done: text.slice(Math.max(0, start - hold.length - 1), start) === `${hold}\n` },
      { key: "check", at: end, line: check, done: text.startsWith(`${check}\n`, end) },
    ],
    imports: [`import { runRefusal } from "${specifier(file, MODULE)}";`, `import { SubagentRefusal } from "${specifier(file, MODULE)}";`],
    names: ["isModelAllowed"],
  };
}

const occurrences = (text, needle) => text.split(needle).length - 1;

export default {
  id: ID,
  description: "every agent run is checked where it starts: no switch of provider, and no registry model it may not use",
  async apply(tree) {
    const s = await shape(tree);
    let text = tree.read(s.file);
    for (const e of [...s.edits].filter((x) => !x.done).sort((x, y) => y.at - x.at)) text = text.slice(0, e.at) + `${e.line}\n` + text.slice(e.at);
    if (text !== s.text) tree.write(s.file, text);
    for (const statement of s.imports) ensureImport(tree, s.file, statement);
  },
  async assert(tree) {
    const s = await shape(tree);
    for (const e of s.edits) {
      if (occurrences(s.text, `${mark(e.key)}\n`) !== 1) throw new AnchorMissing(`${s.file}: the ${ID} ${e.key} line occurs ${occurrences(s.text, `${mark(e.key)}\n`)} times, not once`);
      if (!e.done) throw new AnchorMissing(`${s.where}: the ${e.key} line is not in place, or no longer reads \`${e.line.trim()}\``);
    }
    for (const statement of s.imports) if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
    for (const name of s.names) if (!moduleBound(s.text, name)) throw new AnchorMissing(`${s.file}: ${name} is not bound at module level`);
    if (s.text.split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)).length !== s.edits.length) throw new AnchorMissing(`${s.file}: more lines than ${s.edits.length} carry the ${ID} mark`);
  },
};
