// The subagent launch log and /subagents stats (customize/added/src/meow-subagent-log.js,
// commands/subagents-command.js): one JSON line per event in the session's config directory
// (CLAUDE_CONFIG_DIR, else ~/.claude) at meowcode/subagent-log.jsonl, so the guide's advice on
// model, effort and context can be checked against what launches cost and how they end:
//   - the launch, in launchAgent (agent tool), right after upstream announces the spawn
//     (`<state>().agentSpawned.emit({ agentId, agentType, ... })`), the first point where the
//     agent has its id and the launch mode is final: logSubagentLaunch gets the id and type from
//     that call, the model patch 52 clamped (the binding its `let meowModelShown = <model>;` reads),
//     patch 52's resolved effort (meowEffort), patch 53's context path and briefing (meowContext,
//     meowBriefing), the description from the tool input patch 56 checks, whether it runs in the
//     background (resolveLaunchMode's `shouldRunAsync`) and patch 56's verdict for the call
//     (meowPromptCheck: passed, warned, repeat). A teammate and a remote launch return before the
//     spawn is announced, so neither is logged;
//   - a bounce, in the validateInput patch 56 adds, between its check and the `if
//     (!meowPromptCheck.ok)` that returns `result: false`: logPromptBounce gets the verdict and the
//     description and writes a line only for a failed verdict, with the rules that failed. The
//     check hands back the same verdict for the same call id, so a call the engine validates twice
//     is logged once;
//   - the outcome, in the engine, wherever upstream marks a local agent task completed, failed or
//     killed: each call of the function that emits `.agentSettled.emit(agentId, status, ...)` with
//     a literal status gets recordSubagentSettled(agentId, status, () => <registry>.get(agentId))
//     just before it, the registry being the one that function has just updated the task in. That
//     is the task machinery every local agent ends in, foreground or background, so background
//     agents finishing outside launchAgent are covered. Only agents this process logged a launch
//     for are written, once (the first settle), with the task's duration and upstream's token
//     figure for it;
//   - each request's usage and credited cost, at the top of the function that logs a request's
//     success (`logEvent("tengu_api_success", {`, the one taking `usage`, `costUSD` and
//     `agentContext`): recordSubagentRequest adds them to the logged agent the request ran for
//     (agentContext.agentId), which is where an outcome's cost comes from; upstream keeps no cost
//     per agent, so a launch whose requests credited none has none;
//   - /subagents: registered the way patch 40 registers /update, in the built-in command list and
//     the interactive-commands set, after /update, /route (where patch 74, applied later, has put
//     it there).
// Logging never throws into a launch, a request or a task. Every upstream local the inserted code
// uses is captured from the function it goes into; the fork's own locals are checked to be
// declared at launchAgent's top level before the spawn is announced.
import { fileWith, specifier, ensureImport, functionContaining, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: subagent log";
const MARK_BOUNCE = "// meowcode: subagent log: a bounced prompt";
const MARK_SETTLED = "// meowcode: subagent log: the outcome";
const MARK_REQUEST = "// meowcode: subagent log: the request's usage and cost";

const toolFile = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
const toolImport = (file) => `import { logSubagentLaunch, logPromptBounce } from "${specifier(file, "meow-subagent-log.js")}";`;

// ---- the launch ---------------------------------------------------------------------------------
// `<state>().agentSpawned.emit({ ... });` with the lines of its object indented deeper
const EMIT_RE = /^( *)\w+\(\)\.agentSpawned\.emit\(\{\n((?:\1 +[^\n]*\n)*?)\1\}\);\n/m;
const EMIT_ID_RE = /^ *agentId(?:: ([^\n]+?))?,?$/m; // a shorthand key binds its own name
const EMIT_TYPE_RE = /^ *agentType: ([^\n]+?),?$/m;
// `let { effectiveIsolation, isRemoteLaunch, shouldRunAsync } = resolveLaunchMode(...)`
const MODE_RE = /^ *let \{\n *effectiveIsolation(?:: [\w$]+)?,\n *[\w$]+(?:: [\w$]+)?,\n *shouldRunAsync(?:: ([\w$]+))?\n *\} = \w+\(/m;
// the fork's own, from patches 52, 53 and 56
const SHOWN_RE = /^ *let meowModelShown = (\w+);\n/m;
const INPUT_RE = /^ *callId: \w+\.toolUseId \?\? JSON\.stringify\((\w+)\),\n/m;
const OWN = ["meowEffort", "meowContext", "meowBriefing", "meowPromptCheck"];

// [start, end) of launchAgent
function launchSpan(text, file) {
  const start = text.indexOf("async function launchAgent(");
  const end = start < 0 ? -1 : text.indexOf("\n}\n", start);
  if (end < 0) throw new AnchorMissing(`${file}: function launchAgent`);
  return [start, end + 3];
}

function launchCaptures(body, file) {
  const emit = EMIT_RE.exec(body);
  if (!emit) throw new AnchorMissing(`${file}: launchAgent: the spawn announcement (agentSpawned.emit({ ... }))`);
  if (EMIT_RE.exec(body.slice(emit.index + emit[0].length))) throw new AnchorMissing(`${file}: launchAgent announces a spawn more than once`);
  const id = EMIT_ID_RE.exec(emit[2]);
  const type = EMIT_TYPE_RE.exec(emit[2]);
  if (!id || !type) throw new AnchorMissing(`${file}: launchAgent: the spawn announcement's agentId and agentType`);
  const mode = MODE_RE.exec(body);
  const shown = SHOWN_RE.exec(body);
  const input = INPUT_RE.exec(body);
  if (!mode || mode.index > emit.index) throw new AnchorMissing(`${file}: launchAgent: the launch mode (shouldRunAsync) before the spawn is announced`);
  if (!shown) throw new AnchorMissing(`${file}: launchAgent: patch 52's clamped model (let meowModelShown = ...)`);
  if (!input) throw new AnchorMissing(`${file}: launchAgent: patch 56's prompt check of the tool input`);
  const ind = emit[1];
  for (const name of OWN) {
    const at = body.search(new RegExp(`^${ind}let ${name}\\b`, "m"));
    if (at < 0 || at > emit.index) throw new AnchorMissing(`${file}: launchAgent: ${name} is not declared at its top level before the spawn is announced`);
  }
  return { emit, ind, agentId: id[1] ?? "agentId", agentType: type[1], background: mode[1] ?? "shouldRunAsync", model: shown[1], input: input[1] };
}

const launchCall = (c) => `${c.ind}${MARK}: the launch, now that it has an id (meow-subagent-log.js; never throws)
${c.ind}logSubagentLaunch({ agentId: ${c.agentId}, agentType: ${c.agentType}, model: ${c.model}, effort: meowEffort, briefingTokens: meowBriefing?.tokens, context: meowContext, description: ${c.input}.description, background: ${c.background}, check: meowPromptCheck });
`;

// ---- the bounce ---------------------------------------------------------------------------------
// patch 56's: `async validateInput(input, context) { let meowPromptCheck = checkSubagentPrompt({ ... });`
const VALIDATE_RE = /^( *)async validateInput\((\w+), (\w+)\) \{\n *let meowPromptCheck = checkSubagentPrompt\(\{\n *callId: [^\n]*,\n(?:\1 {4}[^\n]*\n)*?\1  \}\);\n/m;
// then the test that fails the call
const FAILS_RE = /^( *)if \(!meowPromptCheck\.ok\) \{\n *return \{\n *result: false,/m;
const bounceLine = (ind, input) => `${ind}logPromptBounce({ description: ${input}.description, check: meowPromptCheck }); ${MARK_BOUNCE} (only a failed verdict; never throws)\n`;

function patchLaunch(tree) {
  const file = toolFile(tree);
  let text = tree.read(file);
  if (!text.includes(`${MARK}: the launch`)) {
    const [a, b] = launchSpan(text, file);
    let body = text.slice(a, b);
    const c = launchCaptures(body, file);
    const at = c.emit.index + c.emit[0].length;
    body = body.slice(0, at) + launchCall(c) + body.slice(at);
    text = text.slice(0, a) + body + text.slice(b);
  }
  // the bounce: in patch 56's validateInput, right before it fails the call
  if (!text.includes(MARK_BOUNCE)) {
    const v = VALIDATE_RE.exec(text);
    if (!v) throw new AnchorMissing(`${file}: patch 56's validateInput (checkSubagentPrompt by call id, then if (!meowPromptCheck.ok))`);
    const fails = FAILS_RE.exec(text.slice(v.index + v[0].length));
    if (!fails || fails.index !== 0) throw new AnchorMissing(`${file}: patch 56's validateInput does not test the verdict right after its check`);
    text = text.replace(VALIDATE_RE, (m) => m + bounceLine(fails[1], v[2]));
  }
  tree.write(file, text);
  ensureImport(tree, file, toolImport(file));
}

// ---- the outcome --------------------------------------------------------------------------------
const engineFile = (tree) => fileWith(tree, ".agentSettled.emit(", "meowcode-engine.js");
const engineImport = (file) => `import { recordSubagentRequest, recordSubagentSettled } from "${specifier(file, "meow-subagent-log.js")}";`;
// `function emitAgentSettled(agentId, status, options) { ... <state>().agentSettled.emit(agentId, status, ...`
const SETTLE_FN_RE = /^function (\w+)\((\w+), (\w+), \w+\) \{\n(?: [^\n]*\n)*? *\w+\(\)\.agentSettled\.emit\(\2, \3[,)]/m;
const STATUSES = ["completed", "failed", "killed"];
const callRe = (settle) => new RegExp(`^( *)${escapeRe(settle)}\\((\\w+), "(${STATUSES.join("|")})"[,)]`, "gm");

// [start, end) of the top-level function around `at`
function enclosing(text, at, file) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0) throw new AnchorMissing(`${file}: the function around a task's settle at ${at}`);
  return [start, end + 3];
}

// every settle with a literal status, with the registry its function updated the task in
function settleSites(text, file) {
  const fn = SETTLE_FN_RE.exec(text);
  if (!fn) throw new AnchorMissing(`${file}: the function that emits a settled agent (.agentSettled.emit(agentId, status, ...))`);
  const sites = [];
  for (const m of text.matchAll(callRe(fn[1]))) {
    const [, ind, id, status] = m;
    const [start] = enclosing(text, m.index, file);
    const before = text.slice(start, m.index);
    const updates = [...before.matchAll(new RegExp(`\\b(\\w+)\\.update\\(${escapeRe(id)}, `, "g"))];
    if (!updates.length) throw new AnchorMissing(`${file}: the "${status}" settle at ${m.index} does not follow an update of its task in a registry`);
    sites.push({ at: m.index, ind, id, status, registry: updates.at(-1)[1] });
  }
  for (const s of STATUSES) if (!sites.some((x) => x.status === s)) throw new AnchorMissing(`${file}: no task settles as "${s}" (${fn[1]}(agentId, "${s}"))`);
  return { settle: fn[1], sites };
}

const settledLine = (s) => `${s.ind}recordSubagentSettled(${s.id}, "${s.status}", () => ${s.registry}.get(${s.id})); ${MARK_SETTLED} (meow-subagent-log.js; never throws)\n`;

// ---- each request's usage and cost --------------------------------------------------------------
const SUCCESS = 'logEvent("tengu_api_success", {';
// found by that call: from 2.1.337 the request log and the task settles live in different modules
const successFile = (tree) => fileWith(tree, SUCCESS, "meowcode-engine.js");
const PARAM_RE = (key) => new RegExp(`^ *${key}(?:: (\\w+))?,?\\n`, "m"); // a shorthand key binds its own name

// the one function that logs a request's success and takes its usage, cost and agent context
function successRange(text, file) {
  const hits = [];
  for (let at = text.indexOf(SUCCESS); at >= 0; at = text.indexOf(SUCCESS, at + 1)) {
    const [start, end] = enclosing(text, at, file);
    if (hits.some((h) => h.start === start)) continue;
    const head = text.slice(start, text.indexOf(") {\n", start) + 4);
    if (!/^(?:async )?function \w+\(\{\n/.test(head)) continue;
    const got = ["usage", "costUSD", "agentContext"].map((k) => PARAM_RE(k).exec(head));
    if (got.every(Boolean)) hits.push({ start, end, bodyStart: start + head.length, usage: got[0][1] ?? "usage", cost: got[1][1] ?? "costUSD", agentContext: got[2][1] ?? "agentContext" });
  }
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} functions log a request's success taking { usage, costUSD, agentContext }`);
  return hits[0];
}

const requestLine = (h) => `  recordSubagentRequest(${h.agentContext}, ${h.usage}, ${h.cost}); ${MARK_REQUEST} (meow-subagent-log.js; never throws)\n`;

function patchEngine(tree) {
  const file = engineFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK_SETTLED)) {
    const { sites } = settleSites(text, file);
    for (const s of [...sites].sort((x, y) => y.at - x.at)) text = text.slice(0, s.at) + settledLine(s) + text.slice(s.at);
  }
  tree.write(file, text);
  ensureImport(tree, file, engineImport(file));
  const sfile = successFile(tree);
  let stext = tree.read(sfile);
  if (!stext.includes(MARK_REQUEST)) {
    const h = successRange(stext, sfile);
    stext = stext.slice(0, h.bodyStart) + requestLine(h) + stext.slice(h.bodyStart);
    tree.write(sfile, stext);
  }
  ensureImport(tree, sfile, engineImport(sfile));
}

// ---- /subagents ---------------------------------------------------------------------------------
const NEEDLE = 'getCommandsForGroup("fleetFork")';
// patch 40's /update first, patch 74's /route after it once applied
const AFTER_RE = /^updateCommand, (?:routeCommand, )?/;
const DEF = (file) => `var subagentsCommand = {
  type: "local",
  name: "subagents",
  description: "Subagent launches: how they ended, time, tokens and cost by model, effort and context",
  argumentHint: "[stats]",
  load: () => import("${specifier(file, "commands/subagents-command.js")}")
};
`;

function locate(text, fn) {
  const list = text.indexOf("return [", fn.bodyStart);
  if (list < 0 || list > fn.bodyEnd) throw new AnchorMissing("command list (return [...]) not found");
  const set = text.indexOf("new Set([", fn.end);
  if (set < 0 || set - fn.end > 400) throw new AnchorMissing("interactive commands set not found after the command list");
  const l = list + "return [".length;
  const s = set + "new Set([".length;
  return { l, s, inList: AFTER_RE.exec(text.slice(l, l + 200)), inSet: AFTER_RE.exec(text.slice(s, s + 200)) };
}

async function patchCommand(tree) {
  const fn = await functionContaining(tree, NEEDLE);
  let text = tree.read(fn.file);
  if (!text.includes("var subagentsCommand = {")) {
    const { l, s, inList, inSet } = locate(text, fn);
    if (!inList || !inSet) throw new AnchorMissing("/update (patch 40) does not open the command list and the interactive set");
    const set = s + inSet[0].length, list = l + inList[0].length;
    text = text.slice(0, set) + "subagentsCommand, " + text.slice(set);
    text = text.slice(0, list) + "subagentsCommand, " + text.slice(list);
    const fnStart = text.lastIndexOf("\n", fn.start) + 1;
    tree.write(fn.file, text.slice(0, fnStart) + DEF(fn.file) + text.slice(fnStart));
  }
}

export default {
  id: "subagent-log",
  description: "each Agent launch, prompt-check bounce and launch outcome appends a line to meowcode/subagent-log.jsonl in the config directory; /subagents stats sums it up",
  async apply(tree) {
    patchLaunch(tree);
    patchEngine(tree);
    await patchCommand(tree);
  },
  async assert(tree) {
    const file = toolFile(tree);
    const text = tree.read(file);
    if (!text.includes(toolImport(file))) throw new AnchorMissing(`${file}: missing ${toolImport(file)}`);
    const [a, b] = launchSpan(text, file);
    const body = text.slice(a, b);
    if ((body.match(/logSubagentLaunch\(/g) ?? []).length !== 1) throw new AnchorMissing(`${file}: launchAgent does not log its launch exactly once`);
    const c = launchCaptures(body, file);
    if (!body.startsWith(launchCall(c), c.emit.index + c.emit[0].length)) throw new AnchorMissing(`${file}: launchAgent does not log the launch right after the spawn is announced`);
    const v = VALIDATE_RE.exec(text);
    const after = v ? text.slice(v.index + v[0].length) : "";
    const line = after.slice(0, after.indexOf("\n") + 1);
    const fails = FAILS_RE.exec(after.slice(line.length));
    if (!v || !fails || fails.index !== 0 || line !== bounceLine(fails[1], v[2])) throw new AnchorMissing(`${file}: validateInput does not log a bounced prompt right before it fails the call`);
    if ((text.match(/logPromptBounce\(/g) ?? []).length !== 1) throw new AnchorMissing(`${file}: a bounce is logged in more than one place`);

    const efile = engineFile(tree);
    const etext = tree.read(efile);
    if (!etext.includes(engineImport(efile))) throw new AnchorMissing(`${efile}: missing ${engineImport(efile)}`);
    const { sites } = settleSites(etext, efile);
    for (const s of sites) {
      const line = settledLine(s);
      if (etext.slice(s.at - line.length, s.at) !== line) throw new AnchorMissing(`${efile}: the "${s.status}" settle at ${s.at} does not record the outcome just before it`);
    }
    if ((etext.match(/recordSubagentSettled\(/g) ?? []).length !== sites.length) throw new AnchorMissing(`${efile}: an outcome is recorded where no task settles`);
    const sfile = successFile(tree);
    const stext = tree.read(sfile);
    if (!stext.includes(engineImport(sfile))) throw new AnchorMissing(`${sfile}: missing ${engineImport(sfile)}`);
    const h = successRange(stext, sfile);
    if (!stext.startsWith(requestLine(h), h.bodyStart)) throw new AnchorMissing(`${sfile}: the request success log does not add the request to its agent's totals first`);

    const fn = await functionContaining(tree, NEEDLE);
    const ctext = tree.read(fn.file);
    if (!ctext.includes(DEF(fn.file))) throw new AnchorMissing("subagentsCommand definition missing (or importing the command from the wrong path)");
    const { l, s, inList, inSet } = locate(ctext, fn);
    if (!inList || !ctext.startsWith("subagentsCommand, ", l + inList[0].length)) throw new AnchorMissing("subagentsCommand not in the command list after /route");
    if (!inSet || !ctext.startsWith("subagentsCommand, ", s + inSet[0].length)) throw new AnchorMissing("subagentsCommand not in the interactive commands set after /route");
  },
};
