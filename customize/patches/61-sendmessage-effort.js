// SendMessage can change a running agent's effort (spec §6). In the SendMessage tool:
//   - the input gains `effort` (low | medium | high | xhigh), described by SEND_EFFORT_PARAM_TEXT
//     (meow-subagent-guide.js), in the schema every SendMessage input variant extends, except under
//     CLAUDE_CODE_EFFORT_LEVEL, where the Agent tool drops its effort too (the env level is every
//     request's effort); an effort given anyway then fails with EFFORT_SET_BY_ENV and changes nothing;
//   - validateInput refuses `effort` to a session address (another session, here or remote: those
//     routes deliver before any agent is resolved) with EFFORT_ONLY_RUNNING;
//   - in deliver, once the recipient is resolved (and observers turned away) and before anything is
//     sent: a recipient that is not a local subagent of this session that runs or is idle with its
//     own background work going (upstream's check that a completed local agent still has keepalive
//     reasons, isCompletedAgentWaitingOnBackgroundWork until 2.1.330, which calls it
//     hasKeepaliveReasons: found by its body and imported under the old name; the message
//     wakes it), or a running in-process teammate (effortTarget, meow-send-effort.js), refuses the
//     whole call with
//     EFFORT_ONLY_RUNNING, a tool error. Otherwise the level goes through the user's effort cap
//     (clampSubagentChoice, given the recipient task's model so the level is fitted to that
//     model's levels; a running recipient is never refused) and becomes the recipient's own turn
//     effort (setOwnTurnEffort, meow-turn-effort.js): its next request states it in the
//     per-message effort marker (and
//     upstream's top-level copy of it), or, where per-message effort is unavailable, sends it
//     top-level only (patch 54);
//   - the effort counts only for a message that was delivered: the own turn effort goes in before
//     the delivery (a route that resumes an idle agent runs it inside the delivery, inline to its
//     end, so set afterwards it would come too late) and is put back as it was when the delivery
//     throws or returns `success: false`; the recipient's task and the result change only after a
//     delivery that went through. The task is replaced in the task registry the way upstream
//     updates tasks (a new object, so the footer row's memo sees the new text, patch 58);
//   - deliver's result, whatever route delivered it, ends with `effort now: <level>` (withEffortNow);
//   - an idle agent the message wakes is resumed (resumeAgent), which builds its task record again
//     from the arguments its foreground and background task creators share: they take the agent's
//     own turn effort when it has one (patch 52 falls back to the definition's effort), so the row
//     keeps the level SendMessage set.
// A teammate's id is its name in its team, so a team made again (after /clear) reuses it: an
// in-process teammate's spawn (handleSpawnInProcess) clears what was set for its ids before it
// starts (clearOwnTurnEffort). A subagent's spawn already sets its own (patch 54).
// The model of a running agent does not change. Every upstream local the inserted code uses is
// captured from deliver's own text; module-level names are checked to be bound at module level.
import path from "node:path";
import { fileWith, specifier, ensureImport, parseModule, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: effort on a running agent";
const SCHEMA_FN = "function createSendMessageSchema(";
const SUMMARY_RE = /^( *)summary: \w+\(\)\.max\(\w+\)\.optional\(\)\.describe\([^\n]*\),\n/m;
// the zod module: the one the schema's `summary` builder is imported from (2.1.337 builds the schema
// with a zod copy in a chunk, whose exports are minified), and in it zod's enum builder, by its body
// (`enumSchema(entries, params)`: `Array.isArray(entries) ? Object.fromEntries(entries.map(...`)
const SUMMARY_BUILDER_RE = /^ *summary: ([\w$]+)\(\)\.max\(/m;
const ZOD_ENUM_RE = /^function ([\w$]+)\(([\w$]+), [\w$]+\) \{\n(?:  [^\n]*\n)*?  (?:return new [\w$]+\(|let [\w$]+ = )Array\.isArray\(\2\) \? Object\.fromEntries\(\2\.map\(/gm;
function zodEnum(file, text, tree) {
  const builder = SUMMARY_BUILDER_RE.exec(text)?.[1];
  const from = builder && [...text.matchAll(/^import \{([^}]*)\} from "([^"]+)";$/gm)].find((m) => m[1].split(",").some((x) => x.trim().split(/\s+as\s+/).pop() === builder));
  if (!from) throw new AnchorMissing(`${file}: the zod import (where the schema's summary builder comes from)`);
  const zod = path.posix.normalize(path.posix.join(path.posix.dirname(file), from[2]));
  const ztext = tree.read(zod);
  const fns = [...ztext.matchAll(ZOD_ENUM_RE)].map((m) => m[1]).filter((n) => new RegExp(`^export \\{[^}]*(?<![\\w$])${escapeRe(n)}(?![\\w$])[^}]*\\}`, "m").test(ztext));
  if (fns.length !== 1) throw new AnchorMissing(`${zod}: ${fns.length} exported enum builders (Array.isArray(entries) ? Object.fromEntries(entries.map(...)), not one`);
  return { name: fns[0], spec: from[2] };
}
const CONTEXT_RE = /^ *let (\w+) = createToolContextView\(\w+, (\w+)\);\n/m;
// the recipient: a protocol response, else upstream's resolution of the address (its resolver's name aside)
const RECIPIENT_RE = /^ *let (\w+) = \(isProtocolResponse\(\w+\) \? \w+ : undefined\) \?\? \(await [\w$]+\(/m;
const NOT_FOUND_RE = (recipient) => new RegExp(`^( *)if \\(${escapeRe(recipient)}\\.kind === "not-found"\\) \\{\\n`, "m");
const MODULE_NAMES = ["parseSocketAddress", "isLocalTopLevelSession", "isLocalAgent", "isInProcessTeammate", "isCompletedAgentWaitingOnBackgroundWork", "meowEffortEnum", "EFFORTS", "SEND_EFFORT_PARAM_TEXT", "clampSubagentChoice", "readSubagentSettings", "setOwnTurnEffort", "ownTurnEffort", "effortTarget", "withEffortNow", "EFFORT_ONLY_RUNNING", "EFFORT_SET_BY_ENV", "getEffortLevelFromEnvironment"];

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const target = (tree) => fileWith(tree, "broadcast (to: \"*\") is no longer supported", "tools/messaging/send-message.js");
const resumeFile = (tree) => fileWith(tree, "subagent_resume_fork_prompt_missing", "agent/subagents/subagent-resume.js");
// the resumed agent's id: the shared arguments' own `agentId` (a shorthand key binds its own name)
const RESUME_ID_RE = /^ *agentId(?:: (\w+))?,\n/m;
// the creators' shared arguments: `let shared = {` ... `createBackgroundedLocalAgentTask({ ...shared,`
const RESUME_TASK_RE = /createBackgroundedLocalAgentTask\(\{\n *\.\.\.(\w+),\n/;
const RESUME_ARGS_RE = (shared) => new RegExp(`^( *)let ${escapeRe(shared)} = \\{\\n( *)`, "m");
const RESUME_FG_RE = (shared) => new RegExp(`createForegroundLocalAgentTask\\(\\{\\n *\\.\\.\\.${escapeRe(shared)},\\n`);
const spawnFile = (tree) => fileWith(tree, "[handleSpawnInProcess] Started agent execution for", "agent/teams/spawn-teammate.js");
const SPAWN_START_RE = /^( *)startInProcessAgent\(\{\n *identity: (\w+)\.identity,\n/m;
const spawnImport = (file) => `import { clearOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;
const MARK_SPAWN = "// meowcode: effort on a running agent: a new teammate";
// patch 55's import, the same statement, so ensureImport adds nothing twice
const resumeImport = (file) => `import { ownTurnEffort, setOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;
// upstream's check that a completed local agent still has keepalive reasons (background work
// going), found by its body, since naming can call it anything. Until 2.1.330 it was one line:
// `return a.type === "local_agent" && a.status === "completed" && "keepaliveReasons" in a && a.keepaliveReasons instanceof Set && a.keepaliveReasons.size > 0;`
// since, it is `return t.status === "completed" && <reasons>(t).length > 0;` over a helper that
// gives a local agent's keepalive reasons:
// `return e.type === "local_agent" && e.keepaliveReasons instanceof Set ? [...e.keepaliveReasons] : [];`
// (not the stricter one beside BACKGROUND_WORK_PREFIXES, which also turns observers, the main
// session and reasons other than background work away)
const WAITING_INLINE_RE = /^function ([\w$]+)\((\w+)\) \{\n *return \2\.type === "local_agent" && \2\.status === "completed" && "keepaliveReasons" in \2 && \2\.keepaliveReasons instanceof Set && \2\.keepaliveReasons\.size > 0;\n\}$/gm;
const REASONS_RE = /^function ([\w$]+)\((\w+)\) \{\n *return \2\.type === "local_agent" && \2\.keepaliveReasons instanceof Set \? \[\.\.\.\2\.keepaliveReasons\] : \[\];\n\}$/gm;
const WAITING_RE = (reasons) => new RegExp(`^function ([\\w$]+)\\((\\w+)\\) \\{\\n *return \\2\\.status === "completed" && ${escapeRe(reasons)}\\(\\2\\)\\.length > 0;\\n\\}$`, "gm");
function waitingCheck(tree) {
  const file = fileWith(tree, ".keepaliveReasons instanceof Set", "meowcode-engine.js");
  const text = tree.read(file);
  let names = [...text.matchAll(WAITING_INLINE_RE)].map((m) => m[1]);
  if (!names.length) {
    const reasons = [...text.matchAll(REASONS_RE)];
    if (reasons.length === 1) names = [...text.matchAll(WAITING_RE(reasons[0][1]))].map((m) => m[1]);
  }
  if (names.length !== 1) throw new AnchorMissing(`${file}: ${names.length} definitions of the completed local agent's keepalive check (status === "completed" and a local agent's keepaliveReasons not empty)`);
  const name = names[0];
  if (!new RegExp(`^export \\{[^}\\n]*\\b${escapeRe(name)}\\b[^}\\n]*\\};?$`, "m").test(text)) throw new AnchorMissing(`${file}: the keepalive check ${name} is not exported`);
  return { name, file };
}
const importsOf = (file, text, tree) => {
  const zod = zodEnum(file, text, tree);
  return [
    `import { ${zod.name} as meowEffortEnum } from "${zod.spec}";`,
    `import { EFFORTS, SEND_EFFORT_PARAM_TEXT, clampSubagentChoice } from "${specifier(file, "meow-subagent-guide.js")}";`,
    `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
    `import { ownTurnEffort, setOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`,
    `import { effortTarget, withEffortNow, EFFORT_ONLY_RUNNING, EFFORT_SET_BY_ENV } from "${specifier(file, "meow-send-effort.js")}";`,
    `import { getEffortLevelFromEnvironment } from "${specifier(file, fileWith(tree, "function getEffortLevelFromEnvironment(", "agent/models/permission-effort-config.js"))}";`,
    waitingImport(file, tree),
  ];
};
const waitingImport = (file, tree) => {
  const { name, file: from } = waitingCheck(tree);
  const bound = name === "isCompletedAgentWaitingOnBackgroundWork" ? name : `${name} as isCompletedAgentWaitingOnBackgroundWork`;
  return `import { ${bound} } from "${specifier(file, from)}";`;
};

// one of the tool's methods (`name`, holding `needle`): [start, end) of its body, inside the braces
async function methodBody(tree, file, name, needle) {
  const ast = await parseModule(tree, file);
  const text = tree.read(file);
  const hits = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "ObjectMethod" && node.async && node.key?.name === name && text.slice(node.start, node.end).includes(needle)) hits.push(node);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (k === "loc") continue;
      if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === "string") visit(v);
    }
  };
  visit(ast.program);
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} SendMessage ${name} methods (async ${name}(...) with ${needle})`);
  const params = hits[0].params.map((p) => p.name);
  return { start: hits[0].body.start + 1, end: hits[0].body.end - 1, input: params[0] };
}
const deliverBody = (tree, file) => methodBody(tree, file, "deliver", "function emitSendMessageOutcome(");
const validateBody = (tree, file) => methodBody(tree, file, "validateInput", 'broadcast (to: "*") is no longer supported');

export default {
  id: "sendmessage-effort",
  description: "SendMessage takes an effort for a running local agent: clamped, recorded on its task and used from its next turn",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      // the schema
      const at = text.indexOf(SCHEMA_FN);
      const end = text.indexOf("\n}\n", at);
      if (at < 0 || end < 0) throw new AnchorMissing(`${file}: ${SCHEMA_FN}`);
      let schema = text.slice(at, end);
      if (!SUMMARY_RE.test(schema)) throw new AnchorMissing(`${file}: the schema's summary field`);
      schema = schema.replace(SUMMARY_RE, (m, i) => `${m}${i}...(getEffortLevelFromEnvironment() === undefined && { ${MARK}: not under the env level, as the Agent tool
${i}  effort: meowEffortEnum(EFFORTS).optional().describe(SEND_EFFORT_PARAM_TEXT)
${i}}),\n`);
      text = text.slice(0, at) + schema + text.slice(end);
      tree.write(file, text);

      // deliver: the effort before anything is sent, the level on the result
      const d = await deliverBody(tree, file);
      let body = text.slice(d.start, d.end);
      const ctx = CONTEXT_RE.exec(body);
      const rec = RECIPIENT_RE.exec(body);
      const notFound = rec && NOT_FOUND_RE(rec[1]).exec(body);
      for (const [m, what] of [[ctx, "the tool context view"], [rec, "the resolved recipient"], [notFound, "the first check after it (not-found)"]]) {
        if (!m) throw new AnchorMissing(`${file}: deliver: ${what}`);
      }
      if (notFound.index < rec.index) throw new AnchorMissing(`${file}: deliver: the not-found check comes before the recipient is resolved`);
      const pc = ctx[1];
      const recipient = rec[1];
      const input = d.input;
      body = body.replace(NOT_FOUND_RE(recipient), (m, i) => `${i}${MARK}: only one that runs here, from its next turn, within the user's cap
${i}if (${input}.effort !== undefined) {
${i}  if (getEffortLevelFromEnvironment() !== undefined) {
${i}    throw Error(EFFORT_SET_BY_ENV);
${i}  }
${i}  let meowTarget = effortTarget(${recipient}, ${pc}.resolverState().tasks, {
${i}    isLocalAgent,
${i}    isInProcessTeammate,
${i}    isWaitingOnBackgroundWork: isCompletedAgentWaitingOnBackgroundWork
${i}  });
${i}  if (meowTarget === undefined) {
${i}    throw Error(EFFORT_ONLY_RUNNING);
${i}  }
${i}  let meowLevel = clampSubagentChoice({ model: meowTarget.model, effort: ${input}.effort }, { maxEffort: readSubagentSettings().maxEffort }, { refuse: false }).effort;
${i}  // in before the delivery, which may run a resumed agent to its end; put back if it is not delivered
${i}  meowEffortSent = {
${i}    target: meowTarget,
${i}    level: meowLevel,
${i}    before: ownTurnEffort(meowTarget.agentId),
${i}    taskRegistry: ${pc}.taskRegistry
${i}  };
${i}  setOwnTurnEffort(meowTarget.agentId, meowLevel);
${i}}
${m}`);
      const indent = /^( *)\S/m.exec(body)[1];
      body = `
${indent}${MARK}: it counts once the message is delivered, and the result says the effort now in force
${indent}let meowEffortNow;
${indent}let meowEffortSent;
${indent}let meowDelivered;
${indent}try {
${indent}  meowDelivered = await (async () => {${body}})();
${indent}} catch (meowError) {
${indent}  if (meowEffortSent) {
${indent}    setOwnTurnEffort(meowEffortSent.target.agentId, meowEffortSent.before);
${indent}  }
${indent}  throw meowError;
${indent}}
${indent}if (meowEffortSent && meowDelivered?.data?.success === false) {
${indent}  setOwnTurnEffort(meowEffortSent.target.agentId, meowEffortSent.before);
${indent}} else if (meowEffortSent) {
${indent}  meowEffortSent.taskRegistry.update(meowEffortSent.target.taskId, task => ({
${indent}    ...task,
${indent}    effort: meowEffortSent.level
${indent}  }));
${indent}  meowEffortNow = meowEffortSent.level;
${indent}}
${indent}return withEffortNow(meowDelivered, meowEffortNow);
${indent.slice(2)}`;
      text = text.slice(0, d.start) + body + text.slice(d.end);
      tree.write(file, text);

      // validateInput: no effort for a session address
      const v = await validateBody(tree, file);
      const vi = /^( *)\S/m.exec(text.slice(v.start, v.end))[1];
      text = `${text.slice(0, v.start)}
${vi}${MARK}: not for another session (those routes deliver before any agent is resolved)
${vi}if (${v.input}.effort !== undefined && (getEffortLevelFromEnvironment() !== undefined || parseSocketAddress(${v.input}.to).scheme !== "other" || isLocalTopLevelSession(${v.input}.to))) {
${vi}  return {
${vi}    result: false,
${vi}    message: getEffortLevelFromEnvironment() !== undefined ? EFFORT_SET_BY_ENV : EFFORT_ONLY_RUNNING,
${vi}    errorCode: 9
${vi}  };
${vi}}${text.slice(v.start)}`;
      tree.write(file, text);
    }
    for (const s of importsOf(file, tree.read(file), tree)) ensureImport(tree, file, s);

    const resume = resumeFile(tree);
    let rtext = tree.read(resume);
    if (!rtext.includes(MARK)) {
      const t = RESUME_TASK_RE.exec(rtext);
      const at = t ? rtext.lastIndexOf("\nasync function ", t.index) : -1;
      const args = at < 0 ? null : RESUME_ARGS_RE(t[1]).exec(rtext.slice(at, t.index));
      const argsEnd = args ? rtext.indexOf(`\n${args[1]}};\n`, at + args.index) : -1;
      const id = argsEnd < 0 ? null : RESUME_ID_RE.exec(rtext.slice(at + args.index, argsEnd));
      if (!t || !id || !args || !RESUME_FG_RE(t[1]).test(rtext.slice(at + args.index, t.index))) throw new AnchorMissing(`${resume}: resumeAgent: the resumed task's arguments (let shared = { ..., agentId, ... }, spread by createForegroundLocalAgentTask and createBackgroundedLocalAgentTask)`);
      const argsAt = at + args.index;
      rtext = rtext.slice(0, argsAt) + rtext.slice(argsAt).replace(args[0], (m) => `${m}effort: ownTurnEffort(${id[1] ?? "agentId"}), ${MARK}: the level SendMessage (or the launch) set, if any\n${args[2]}`);
      tree.write(resume, rtext);
    }
    ensureImport(tree, resume, resumeImport(resume));

    // an in-process teammate's spawn: nothing set for an earlier agent under its ids
    const spawn = spawnFile(tree);
    let stext = tree.read(spawn);
    if (!stext.includes(MARK_SPAWN)) {
      const fn = stext.indexOf("async function handleSpawnInProcess(");
      const end = fn < 0 ? -1 : stext.indexOf("\n}\n", fn);
      const start = end < 0 ? null : SPAWN_START_RE.exec(stext.slice(fn, end));
      if (!start) throw new AnchorMissing(`${spawn}: handleSpawnInProcess: startInProcessAgent({ identity: <spawn result>.identity, ... })`);
      const [m, i, result] = start;
      const at = fn + start.index;
      stext = stext.slice(0, at) + `${i}${MARK_SPAWN} starts at its own effort, not one set for an earlier agent under its ids
${i}clearOwnTurnEffort(${result}.identity.agentId, ${result}.identity.resumableAgentId);
` + stext.slice(at);
      tree.write(spawn, stext);
    }
    ensureImport(tree, spawn, spawnImport(spawn));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const at = text.indexOf(SCHEMA_FN);
    if (!text.slice(at, text.indexOf("\n}\n", at)).includes("...(getEffortLevelFromEnvironment() === undefined && { " + MARK)) throw new AnchorMissing(`${file}: the SendMessage schema has no effort, or keeps it under the env level`);
    const d = await deliverBody(tree, file);
    const body = text.slice(d.start, d.end);
    for (const s of ["let meowEffortNow;", "throw Error(EFFORT_SET_BY_ENV);", "throw Error(EFFORT_ONLY_RUNNING);", "setOwnTurnEffort(meowTarget.agentId, meowLevel);", "return withEffortNow(meowDelivered, meowEffortNow);"]) {
      if (!body.includes(s)) throw new AnchorMissing(`${file}: deliver: missing ${s}`);
    }
    // the level is fitted to the recipient's model and never refused
    if ((body.match(/clampSubagentChoice\(/g) ?? []).length !== 1 || !/^ *let meowLevel = clampSubagentChoice\(\{ model: meowTarget\.model, effort: \w+\.effort \}, \{ maxEffort: readSubagentSettings\(\)\.maxEffort \}, \{ refuse: false \}\)\.effort;$/m.test(body)) throw new AnchorMissing(`${file}: deliver: the effort clamp is not given the recipient's model`);
    if (body.indexOf("throw Error(EFFORT_SET_BY_ENV);") > body.indexOf("let meowTarget = effortTarget(")) throw new AnchorMissing(`${file}: deliver: the env level is checked after the recipient's effort is touched`);
    // the task and the result change only after the delivery, which an undelivered message undoes
    const after = body.indexOf("meowDelivered = await (async () => {");
    const done = body.indexOf("\n", body.lastIndexOf("})();"));
    if (after < 0 || done < after || (body.slice(done).match(/setOwnTurnEffort\(meowEffortSent\.target\.agentId, meowEffortSent\.before\);/g) ?? []).length !== 2 || !/meowDelivered\?\.data\?\.success === false/.test(body.slice(done))) throw new AnchorMissing(`${file}: deliver: an undelivered message does not put the effort back`);
    if (!/\.taskRegistry\.update\(meowEffortSent\.target\.taskId, task => \(\{\n *\.\.\.task,\n *effort: meowEffortSent\.level\n/.test(body.slice(done)) || /\.taskRegistry\.update\(meowTarget\./.test(body)) throw new AnchorMissing(`${file}: deliver: the task is not replaced with the new effort after the delivery`);
    if (!/meowEffortNow = meowEffortSent\.level;/.test(body.slice(done))) throw new AnchorMissing(`${file}: deliver: the result's effort is set before the delivery`);
    const v = await validateBody(tree, file);
    if (!/^\s*\/\/ meowcode: effort on a running agent: not for another session[^\n]*\n *if \(\w+\.effort !== undefined && \(getEffortLevelFromEnvironment\(\) !== undefined \|\| parseSocketAddress\(/.test(text.slice(v.start, v.end))) throw new AnchorMissing(`${file}: validateInput does not first refuse an effort for another session`);
    // the effort is applied after the recipient is resolved and before the first route
    const rec = RECIPIENT_RE.exec(body);
    if (!rec || body.indexOf("let meowTarget = effortTarget(") < rec.index || body.indexOf("let meowTarget = effortTarget(") > body.search(NOT_FOUND_RE(rec[1]))) throw new AnchorMissing(`${file}: deliver: the effort is not between the recipient and its routes`);
    for (const s of importsOf(file, text, tree)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    for (const n of MODULE_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
    const resume = resumeFile(tree);
    const rtext = tree.read(resume);
    const shared = RESUME_TASK_RE.exec(rtext)?.[1];
    if (!shared || !new RegExp(`^ *let ${escapeRe(shared)} = \\{\\n *effort: ownTurnEffort\\(\\w+\\), `, "m").test(rtext) || !RESUME_FG_RE(shared).test(rtext)) throw new AnchorMissing(`${resume}: the resumed task does not record the agent's own turn effort`);
    if (!moduleBound(rtext, "ownTurnEffort")) throw new AnchorMissing(`${resume}: ownTurnEffort is not bound at module level`);
    const spawn = spawnFile(tree);
    const stext = tree.read(spawn);
    const fn = stext.indexOf("async function handleSpawnInProcess(");
    const clear = stext.indexOf(MARK_SPAWN, fn);
    const start = stext.slice(fn).search(SPAWN_START_RE);
    if (fn < 0 || clear < 0 || start < 0 || clear > fn + start || !/clearOwnTurnEffort\((\w+)\.identity\.agentId, \1\.identity\.resumableAgentId\);\n *startInProcessAgent\(\{\n *identity: \1\.identity,/.test(stext)) throw new AnchorMissing(`${spawn}: an in-process teammate does not start with its ids cleared`);
    if (!stext.includes(spawnImport(spawn)) || !moduleBound(stext, "clearOwnTurnEffort")) throw new AnchorMissing(`${spawn}: missing ${spawnImport(spawn)}`);
  },
};
