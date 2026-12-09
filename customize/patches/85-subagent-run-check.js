// Every agent run is checked where it starts (final review C1, I1 and minor 1; controller ruling
// 109); the owner's rule: nothing switches the model or provider silently. The launch clamps
// (patches 52 and 59) check an Agent tool launch and a Workflow agent, but a forked skill or command,
// an observer, the inheriting forks of /fork, /subtask and /btw, a teammate's every turn and a
// rebuilt agent went through unchecked: a forked skill naming a model of ours that availableModels
// refuses ran on its GPT parent's model (upstream inherits the parent's model in its place, with
// only a passing notice), and "Subagent providers: none" did not stop a GPT skill. Every one of
// them starts in startAgentRun, which resolves the run's model with upstream's
// resolveSubagentModelLogged. From 2.1.337 the carry gives both other names (startAgentRun is
// found by the auto-mode option its resolution is handed, `leavesAutoModeUnchecked: `, and the
// resolution by its shape). Two lines there, each ending `// meowcode: subagent-run-check <key>`:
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
//          It is also told whether the run is a workflow run, by the resolution's own
//          `inWorkflowRun` expression (ruling 135: the workflow env model is a choice there only),
//          and the session's main loop model (the run context's rootToolSurface.mainLoopModel), so
//          an unset Subagent providers frees an inheriting run only on that model's provider.
//          A resume (run "resume", the resume's preparation) is not refused here: that preparation
//          refuses with its own release of the resume lock, and patch 84's guard runs the same
//          check right after this resolution there, with these warnings (they reach its hold).
//          The check is handed what the run was asked to resolve (`asked`: the model the run was
//          asked for, then the definition's model, the resolution's own third and first
//          arguments), so a run that names a registry model with no committed docs facts (a
//          forked skill's or command's `model`, a Workflow script's) is refused as the Agent
//          launch is, and one that inherits its model is not (re-review risk 2; ruling 12). A
//          teammate's turn is handed no `asked`: its model is the one its spawn already resolved
//          and clamped (the leader's model when it inherits), so its turns are inherited runs.
// Patches 52 and 59 keep their clamps: a launch this check refuses never reaches them, so no run
// is refused twice.
// An observer the check refuses (re-review n1, ruling 111) is shown and stops there, in two more
// lines:
//   observer  in the observer's digest delivery (observer-agents.js), first in the catch that
//             drops a failed batch with only a debug line: a SubagentRefusal is shown once per
//             observer (noticeObserverRefusal, meow-subagent-guide.js) and pairs the observer as
//             denied, with its buffer cleared, as upstream's own refusal there (its permission
//             gate) does, so no later digest tries it again;
//   marker    the observer's first run (observer-spawner.js spawnFirstRun) marked its sidecar as
//             an observer's before startAgentRun, so each refused start left an orphan sidecar.
//             The marker's line moves to right after startAgentRun, before the run's task is
//             made. Nothing between reads the sidecar: startAgentRun is not handed the observer's
//             id, and the statements between neither use the marker nor leave the function.
// Every name a line uses is read from the shape around it; isModelAllowed is checked to be bound at
// module level.
import { AnchorMissing, ensureImport, escapeRe, fileWith, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "subagent-run-check";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const MODULE = "meow-subagent-guide.js";
// startAgentRun, by the option only its model resolution is handed (the run's own permission mode
// decides whether auto mode leaves a model unchecked)
const NEEDLE = "leavesAutoModeUnchecked: ";
// the resume's preparation (patch 84's needle) and its run, which the check leaves to patch 84
const RESUME_NEEDLE = '"observer_resume_sidecar_unconfirmed"';
const RESUME_RUN_RE = /^ +run: \w+\.isResume \? "resume" : "rebuild",$/m;
// the observer's digest delivery: its catch drops a failed batch
const DELIVERY_NEEDLE = '"agent_observer_delivery", "delivery_failed"';
// the function that marks an observer's sidecar
const MARKER_NEEDLE = '"observer marker read-back failed"';

const id = (n, name) => n?.type === "Identifier" && (name === undefined || n.name === name);
const str = (n, value) => n?.type === "StringLiteral" && n.value === value;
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
// the statement starts and ends its line(s), with at most a comment after it
function ownLines(text, n, where, what) {
  const start = lineStartOf(text, n.start);
  if (text.slice(start, n.start).trim()) throw new AnchorMissing(`${where}: ${what} does not start a line`);
  const end = lineEndOf(text, n.end) + 1;
  if (text.slice(n.end, end - 1).replace(/\s*\/\/[^\n]*$/, "").trim()) throw new AnchorMissing(`${where}: ${what} does not end its line`);
  return { start, end, ind: text.slice(start, n.start) };
}
const imports = (file, names) => names.map((name) => `import { ${name} } from "${specifier(file, MODULE)}";`);

// startAgentRun: the module that declares it and its name there (patch 84 reads it too)
export async function runStart(tree) {
  const { file, name } = await functionContaining(tree, NEEDLE);
  return { file, name };
}

// startAgentRun: the hold and check lines around its model resolution
async function runShape(tree) {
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
  const run = local("run"), warn = local("onModelRestricted"), requested = local("model"), definition = local("agentDefinition"), context = local("toolUseContext");
  if (!run || !warn || !requested || !definition || !context) throw new AnchorMissing(`${where} no longer takes \`{ agentDefinition: <definition>, model: <requested>, toolUseContext: <context>, run: <run>, ..., onModelRestricted }\``);
  // the session's main loop model, which the check frees an inheriting run's provider for (ruling
  // 135): the root tool surface's, as upstream's own run model context reads it for a teammate
  if (!/^ +rootToolSurface: (\w+),\n(?:[^\n]*\n)*? +model: \1\.mainLoopModel,$/m.test(text)) throw new AnchorMissing(`${file}: upstream's run model context no longer reads \`rootToolSurface: <surface>\` and \`model: <surface>.mainLoopModel\``);
  const body = node.body.body.filter((n) => !isOurs(text, n));
  // the resolution: `let <model> = <resolveSubagentModelLogged>(<definition's model>, <parent>, <asked>,
  // <warning>, <source>, { inWorkflowRun: ..., ... });`, the one call handed an `inWorkflowRun` option
  const isResolution = (n) => {
    const call = n.type === "VariableDeclaration" && n.declarations.length === 1 && id(n.declarations[0].id) ? n.declarations[0].init : null;
    const options = call?.type === "CallExpression" && id(call.callee) && call.arguments.length >= 4 ? call.arguments.at(-1) : null;
    return options?.type === "ObjectExpression" && options.properties.some((q) => q.type === "ObjectProperty" && !q.computed && id(q.key, "inWorkflowRun"));
  };
  const resolutions = body.filter(isResolution);
  if (resolutions.length !== 1) throw new AnchorMissing(`${where}: ${resolutions.length} statements read \`let <model> = resolveSubagentModelLogged(..., { inWorkflowRun: ..., ... });\`, not one`);
  const at = body.indexOf(resolutions[0]);
  const resolution = body[at];
  const gen = resolution.declarations[0].id.name;
  const args = resolution.declarations[0].init.arguments;
  // the warning: handed as it is, or (2.1.337) mapped, `<warn> && ((a, b, c) => <warn>(a, <map>(b), c))`
  const warns = args.filter((a) => nodesUnder(a).some((n) => id(n, warn)));
  const handed = warns.length === 1 && (id(warns[0], warn) || (warns[0].type === "LogicalExpression" && warns[0].operator === "&&" && id(warns[0].left, warn) && warns[0].right.type === "ArrowFunctionExpression"));
  if (!handed) throw new AnchorMissing(`${where}: the resolution is not handed ${warn} once (as \`${warn}\` or \`${warn} && (<arrow>)\`)`);
  // what the run asks to resolve: the requested model (its third argument: the requested model, or
  // from 2.1.337 `<test> ? undefined : <requested>`, a test that assigns nothing) and the
  // definition's model (its first: `<fn>(<definition>, <expression>)`, which reads the definition
  // and the settings only); the check reads both again as the resolution was handed them
  const [defArg, , askArg] = args;
  const pinned = askArg?.type === "ConditionalExpression" && id(askArg.consequent, "undefined") && id(askArg.alternate, requested)
    && nodesUnder(askArg.test).every((n) => !n.type.includes("Assignment") && !n.type.includes("Update") && !n.type.includes("Await"));
  if (!id(askArg, requested) && !pinned) throw new AnchorMissing(`${where}: the resolution's third argument is neither ${requested} nor \`<test> ? undefined : ${requested}\``);
  const askText = text.slice(askArg.start, askArg.end);
  if (defArg?.type !== "CallExpression" || !id(defArg.callee) || defArg.arguments.length !== 2 || !id(defArg.arguments[0], definition) || !["MemberExpression", "Identifier"].includes(defArg.arguments[1].type) || nodesUnder(defArg.arguments[1]).some((n) => n.type.includes("Call")))
    throw new AnchorMissing(`${where}: the resolution's first argument is not \`<fn>(${definition}, <name or member>)\``);
  const defText = text.slice(defArg.start, defArg.end);
  // whether the run is a workflow run, as the resolution is told (its options' `inWorkflowRun`):
  // the check counts the workflow env model as a choice there only (ruling 135). Repeated as
  // written, so it must call nothing.
  const options = args.at(-1);
  const flag = options?.type === "ObjectExpression" ? options.properties.filter((q) => q.type === "ObjectProperty" && !q.computed && id(q.key, "inWorkflowRun")) : [];
  if (flag.length !== 1 || nodesUnder(flag[0].value).some((n) => n.type.includes("Call") || n.type.includes("Assignment") || n.type.includes("Update")))
    throw new AnchorMissing(`${where}: the resolution's last argument has no call-free \`inWorkflowRun: <expression>\``);
  const workflowText = text.slice(flag[0].value.start, flag[0].value.end);
  // the warning is used by the resolution alone, so the hold sees every warning the run gives
  const uses = body.flatMap((n) => nodesUnder(n)).filter((n) => id(n, warn)).length;
  const own = nodesUnder(warns[0]).filter((n) => id(n, warn)).length;
  if (uses !== own) throw new AnchorMissing(`${where}: ${warn} is used ${uses - own} times in its body outside the resolution, not never`);
  // right after the resolution, the run's facts are fetched for that model: `return <facts>(<model>, ...)`,
  // or (2.1.337) for the model as mapped, `return <facts>(<map>(<model>), ...)`
  const next = body[at + 1];
  const first = next?.type === "ReturnStatement" && next.argument?.type === "CallExpression" ? next.argument.arguments[0] : null;
  if (!id(first, gen) && !(first?.type === "CallExpression" && first.arguments.length === 1 && id(first.arguments[0], gen))) throw new AnchorMissing(`${where}: the resolution is not followed by \`return <facts>(${gen}, ...)\``);
  // the run a resume passes, which the check leaves to patch 84's guard, and a teammate's turn
  for (const kind of ["resume", "teammate_turn"]) if (!text.slice(node.start, node.end).includes(`${run} === "${kind}"`)) throw new AnchorMissing(`${where} no longer tells a ${kind} by \`${run} === "${kind}"\``);
  const resumeFile = fileWith(tree, RESUME_NEEDLE, "agent/subagents/subagent-resume.js");
  if (!RESUME_RUN_RE.test(tree.read(resumeFile))) throw new AnchorMissing(`${resumeFile}: the resume's preparation no longer starts its run with \`run: <opts>.isResume ? "resume" : "rebuild",\``);
  const { start, end, ind } = ownLines(text, resolution, where, "the resolution");
  const hold = `${ind}let meowSwitches = []; let meowWarn = ${warn}; ${warn} = (...meowArgs) => { meowSwitches.push(meowArgs); }; ${mark("hold")}`;
  const check = `${ind}let meowWhy = ${run} === "resume" ? null : runRefusal(${gen}, { switches: meowSwitches, allowed: isModelAllowed(${gen}), asked: ${run} === "teammate_turn" ? undefined : [${askText === requested ? requested : `(${askText})`}, ${defText}], inWorkflowRun: (${workflowText}), main: ${context}?.rootToolSurface?.mainLoopModel }); if (meowWhy !== null) { throw new SubagentRefusal(meowWhy); } for (let meowArgs of meowSwitches) meowWarn?.(...meowArgs); ${mark("check")}`;
  return {
    file, text, where, name: fn.name,
    edits: [
      { key: "hold", at: start, line: hold, done: text.slice(Math.max(0, start - hold.length - 1), start) === `${hold}\n` },
      { key: "check", at: end, line: check, done: text.startsWith(`${check}\n`, end) },
    ],
    imports: imports(file, ["runRefusal", "SubagentRefusal"]),
    names: ["isModelAllowed"],
  };
}

// the observer's digest delivery: the refusal line, first in the catch that drops a failed batch
async function observerShape(tree) {
  const fn = await functionContaining(tree, DELIVERY_NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const where = `${file}: ${fn.name} (holding ${JSON.stringify(DELIVERY_NEEDLE)})`;
  const ast = await parseModule(tree, file);
  const node = ast.program.body.find((n) => n.type === "FunctionDeclaration" && n.start === fn.start);
  const all = node ? nodesUnder(node) : [];
  // `} catch (<err>) { <log>("agent_observer_delivery", "delivery_failed"); logDebug(`... ${<pairing>.observerTaskId} ...`); return; }`
  const failed = (n) => n?.type === "ExpressionStatement" && n.expression.type === "CallExpression" && str(n.expression.arguments[0], "agent_observer_delivery") && str(n.expression.arguments[1], "delivery_failed");
  const tries = all.filter((n) => n.type === "TryStatement" && n.handler && failed(n.handler.body.body.find((m) => !isOurs(text, m))));
  if (tries.length !== 1) throw new AnchorMissing(`${where}: ${tries.length} catches start with \`<log>("agent_observer_delivery", "delivery_failed")\`, not one`);
  const handler = tries[0].handler;
  if (!id(handler.param)) throw new AnchorMissing(`${where}: the catch takes no plain \`(<err>)\``);
  const err = handler.param.name;
  const own = handler.body.body.filter((m) => !isOurs(text, m));
  if (own.length !== 3 || own[2].type !== "ReturnStatement" || own[2].argument) throw new AnchorMissing(`${where}: the catch is no longer log, debug line, \`return;\``);
  // the pairing: what upstream's own refusal there (its permission gate's "deny") marks denied
  const denied = all.filter((n) => n.type === "AssignmentExpression" && n.operator === "=" && n.left.type === "MemberExpression" && id(n.left.object) && id(n.left.property, "state") && str(n.right, "denied") && !isOurs(text, n));
  if (denied.length !== 1) throw new AnchorMissing(`${where}: ${denied.length} \`<pairing>.state = "denied"\` in it, not one`);
  const pairing = denied[0].left.object.name;
  const fnText = text.slice(node.start, node.end);
  if (!fnText.includes(`${pairing}.state = "denied";\n`) || !fnText.includes(`${pairing}.buffer.length = 0;\n`)) throw new AnchorMissing(`${where}: upstream's denial no longer reads \`${pairing}.state = "denied"; ${pairing}.buffer.length = 0;\``);
  if (!text.slice(own[1].start, own[1].end).includes(`\${${pairing}.observerTaskId}`)) throw new AnchorMissing(`${where}: the catch's debug line does not name \`${pairing}.observerTaskId\``);
  const first = handler.body.body[0];
  const { start, ind } = ownLines(text, first, where, "the catch's first statement");
  const line = `${ind}if (${err} instanceof SubagentRefusal) { noticeObserverRefusal(${pairing}, ${err}.message); ${pairing}.state = "denied"; ${pairing}.buffer.length = 0; return; } ${mark("observer")}`;
  return {
    file, text, where,
    edits: [{ key: "observer", at: start, line, done: isOurs(text, first) && text.startsWith(`${line}\n`, start) }],
    imports: imports(file, ["SubagentRefusal", "noticeObserverRefusal"]),
    names: [],
  };
}

// the observer's first run: its marker line moves from before startAgentRun to right after it
async function markerShape(tree, startName) {
  const fn = await functionContaining(tree, MARKER_NEEDLE);
  const { file } = fn;
  const marker = fn.name;
  const text = tree.read(file);
  const where = `${file}: the first run that calls ${marker} (holding ${JSON.stringify(MARKER_NEEDLE)})`;
  const ast = await parseModule(tree, file);
  const all = nodesUnder(ast.program);
  const isMarker = (n) => n?.type === "ExpressionStatement" && n.expression.type === "AwaitExpression" && n.expression.argument.type === "CallExpression" && id(n.expression.argument.callee, marker);
  const calls = all.filter(isMarker);
  if (calls.length !== 1) throw new AnchorMissing(`${where}: ${calls.length} \`await ${marker}(...);\` statements, not one`);
  const call = calls[0];
  // the block both statements are in
  const block = all.find((n) => n.type === "BlockStatement" && n.body.includes(call));
  const body = block.body;
  const runAt = body.findIndex((n) => n.type === "VariableDeclaration" && n.declarations.length === 1 && n.declarations[0].init?.type === "AwaitExpression" && n.declarations[0].init.argument.type === "CallExpression" && id(n.declarations[0].init.argument.callee, startName));
  if (runAt < 0) throw new AnchorMissing(`${where}: no \`let <run> = await ${startName}({ ... });\` beside it`);
  const startRun = body[runAt];
  const callAt = body.indexOf(call);
  const taskId = call.expression.argument.arguments[0];
  if (!id(taskId)) throw new AnchorMissing(`${where}: ${marker} is not handed a plain task id first`);
  const own = isOurs(text, call);
  const callText = text.slice(call.start, call.end);
  const { start: callStart, end: callEnd, ind } = ownLines(text, call, where, `the ${marker} call`);
  const line = `${ind}${callText} ${mark("marker")}`;
  const { end: runEnd } = ownLines(text, startRun, where, `the ${startName} call`);
  if (own) {
    if (callAt !== runAt + 1 || text.slice(callStart, callEnd) !== `${line}\n`) throw new AnchorMissing(`${where}: the moved marker line is not right after ${startName}, or no longer reads \`${line.trim()}\``);
    return { file, text, where, edits: [{ key: "marker", at: callStart, line, done: true }], imports: [], names: [], marker };
  }
  if (callAt > runAt) throw new AnchorMissing(`${where}: ${marker} no longer runs before ${startName}`);
  // nothing between reads the sidecar or leaves the function: startAgentRun is not handed the id,
  // and no statement between names the id's marker, returns or yields
  const between = body.slice(callAt + 1, runAt + 1);
  for (const n of between.flatMap((m) => nodesUnder(m))) {
    if (id(n, marker) || n.type === "ReturnStatement" || n.type === "YieldExpression") throw new AnchorMissing(`${where}: a statement between ${marker} and ${startName} uses the marker or leaves the function`);
  }
  if (nodesUnder(startRun).some((n) => id(n, taskId.name))) throw new AnchorMissing(`${where}: ${startName} is handed ${taskId.name}, the marked id`);
  return {
    file, text, where, marker,
    edits: [
      { key: "marker", at: runEnd, line, done: false },
      { key: "marker-out", at: callStart, cut: callEnd - callStart, done: false },
    ],
    imports: [],
    names: [],
  };
}

async function shapes(tree) {
  const run = await runShape(tree);
  return [run, await observerShape(tree), await markerShape(tree, run.name)];
}

const occurrences = (text, needle) => text.split(needle).length - 1;

export default {
  id: ID,
  description: "every agent run is checked where it starts: no switch of provider, no registry model it may not use, and a refused observer says so",
  async apply(tree) {
    for (const s of await shapes(tree)) {
      let text = tree.read(s.file);
      for (const e of [...s.edits].filter((x) => !x.done).sort((x, y) => y.at - x.at)) {
        text = e.cut !== undefined ? text.slice(0, e.at) + text.slice(e.at + e.cut) : text.slice(0, e.at) + `${e.line}\n` + text.slice(e.at);
      }
      if (text !== s.text) tree.write(s.file, text);
      for (const statement of s.imports) ensureImport(tree, s.file, statement);
    }
  },
  async assert(tree) {
    for (const s of await shapes(tree)) {
      const lines = s.edits.filter((e) => e.line !== undefined);
      for (const e of lines) {
        if (occurrences(s.text, `${mark(e.key)}\n`) !== 1) throw new AnchorMissing(`${s.file}: the ${ID} ${e.key} line occurs ${occurrences(s.text, `${mark(e.key)}\n`)} times, not once`);
      }
      for (const e of s.edits) if (!e.done) throw new AnchorMissing(`${s.where}: the ${e.key} line is not in place${e.line ? `, or no longer reads \`${e.line.trim()}\`` : ""}`);
      for (const statement of s.imports) if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
      for (const name of s.names) if (!moduleBound(s.text, name)) throw new AnchorMissing(`${s.file}: ${name} is not bound at module level`);
      if (s.text.split("\n").filter((l) => l.includes(`// meowcode: ${ID} `)).length !== lines.length) throw new AnchorMissing(`${s.file}: more lines than ${lines.length} carry the ${ID} mark`);
    }
  },
};
