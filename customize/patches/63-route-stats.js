// The self-routing experiment's turn log and /route stats (spec §7; customize/added/src/
// meow-route.js, commands/route-command.js):
//   - TurnController.run (main-session.js): a main turn snapshots the cost tracker's session
//     totals as it starts (after patch 62's reset, so a level still in force is a carried-over
//     route) and, once it is done (where upstream marks the turn done), logs its line: while
//     subagentSelfRouting is on, every turn that made a request appends one JSON line to
//     ~/.claude/meowcode/route-log.jsonl, routed or not (unrouted turns are the baseline). The
//     line's usage and cost are the growth of the totals /cost reports (totalCostUSD, modelUsage)
//     over the turn. Logging never throws into the turn: a failed append is dropped;
//   - /route stats: registered the way patch 40 registers /update, in the built-in command list
//     and the interactive-commands set, right after /update. Hidden from the menu while the
//     setting is off; it still answers when typed.
// The run's locals the inserted code uses are captured from run's own text.
import { functionContaining, fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: route log";

// ---- the turn log -----------------------------------------------------------------------------
const sessionFile = (tree) => fileWith(tree, '"tengu_concurrent_onquery_detected"', "ui/screens/main-session.js");
const sessionImport = (file) => `import { beginRouteTurn, endRouteTurn } from "${specifier(file, "meow-route.js")}";`;
const RUN_START = "\n  run = async (";
const RUN_SIG_RE = /^\n  run = async \((\w+), (\w+), (\w+), /;
const OVERRIDE_RE = /^( *)this\._turnModelOverride = /m;
// the turn's end: `if (didStartTurn) { markTurnDone(); }`, then the guard is released
const DONE_RE = /^( *)if \((\w+)\) \{\n *(\w+)\(\);\n *\}\n *let (\w+) = false;\n *let \w+ = \4 \|\| this\.guard\.end\(/m;

function runRange(text, file) {
  const at = text.indexOf(RUN_START);
  const idx = text.indexOf('"tengu_concurrent_onquery_detected"', at);
  const end = text.indexOf("\n  };\n", at);
  const sig = RUN_SIG_RE.exec(text.slice(at));
  if (at < 0 || !sig || idx < 0 || end < idx) throw new AnchorMissing(`${file}: TurnController.run (newMessages, abortController, isMainTurn, ...)`);
  const run = text.slice(at, end);
  if (!new RegExp(`if \\(${escapeRe(sig[3])} && \\w+\\.getState\\(\\)\\.endedByModel\\)`).test(run)) throw new AnchorMissing(`${file}: run's third parameter is not isMainTurn`);
  return { at, end, run, isMain: sig[3] };
}

function patchLog(tree) {
  const file = sessionFile(tree);
  const text = tree.read(file);
  const { at, end, isMain, run: before } = runRange(text, file);
  let run = before;
  if (!run.includes(MARK)) {
    const ov = OVERRIDE_RE.exec(run);
    const done = DONE_RE.exec(run);
    if (!ov || ov.index < run.indexOf('"tengu_concurrent_onquery_detected"')) throw new AnchorMissing(`${file}: run: the turn's model override after the concurrency guard`);
    if (!done || done.index < ov.index) throw new AnchorMissing(`${file}: run: the turn's end (if (started) { markTurnDone(); } before the guard is released)`);
    const [, di, started] = done;
    if (!new RegExp(`^ *${escapeRe(started)} = true;$`, "m").test(run.slice(ov.index, done.index))) throw new AnchorMissing(`${file}: run: ${started} is not set when the turn starts`);
    const ri = ov[1];
    const doneEnd = done.index + done[0].indexOf("}\n") + 2;
    run = run.slice(0, ov.index) + `${ri}${MARK} (meow-route.js): the cost tracker's totals as the turn starts
${ri}if (${isMain}) {
${ri}  beginRouteTurn();
${ri}}
` + run.slice(ov.index, doneEnd) + `${di}if (${isMain} && ${started}) {
${di}  endRouteTurn(); ${MARK}: the turn's line, while self-routing is on (never throws)
${di}}
` + run.slice(doneEnd);
    tree.write(file, text.slice(0, at) + run + text.slice(end));
  }
  ensureImport(tree, file, sessionImport(file));
}

// ---- /route -----------------------------------------------------------------------------------
const NEEDLE = 'getCommandsForGroup("fleetFork")';
const AFTER = "updateCommand, "; // patch 40's, first in the list and the set
const DEF = (file) => `var routeCommand = {
  type: "local",
  name: "route",
  description: "Self-routing (experimental): turns, cost and time by effort level",
  argumentHint: "[stats]",
  get isHidden() {
    return !readSubagentSettings().selfRouting;
  },
  load: () => import("${specifier(file, "commands/route-command.js")}")
};
`;
const commandImport = (file) => `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`;

function locate(text, fn) {
  const list = text.indexOf("return [", fn.bodyStart);
  if (list < 0 || list > fn.bodyEnd) throw new AnchorMissing("command list (return [...]) not found");
  const set = text.indexOf("new Set([", fn.end);
  if (set < 0 || set - fn.end > 400) throw new AnchorMissing("interactive commands set not found after the command list");
  const l = list + "return [".length;
  const s = set + "new Set([".length;
  if (!text.startsWith(AFTER, l) || !text.startsWith(AFTER, s)) throw new AnchorMissing("/update (patch 40) is not first in the command list and the interactive set");
  return { list: l + AFTER.length, set: s + AFTER.length };
}

async function patchCommand(tree) {
  const fn = await functionContaining(tree, NEEDLE);
  let text = tree.read(fn.file);
  if (!text.includes("var routeCommand = {")) {
    const at = locate(text, fn);
    text = text.slice(0, at.set) + "routeCommand, " + text.slice(at.set);
    text = text.slice(0, at.list) + "routeCommand, " + text.slice(at.list);
    const fnStart = text.lastIndexOf("\n", fn.start) + 1; // after /update's definition
    tree.write(fn.file, text.slice(0, fnStart) + DEF(fn.file) + text.slice(fnStart));
  }
  ensureImport(tree, fn.file, commandImport(fn.file));
}

export default {
  id: "route-stats",
  description: "with self-routing on, every main turn appends a line to ~/.claude/meowcode/route-log.jsonl; /route stats sums it up",
  async apply(tree) {
    patchLog(tree);
    await patchCommand(tree);
  },
  async assert(tree) {
    const file = sessionFile(tree);
    const text = tree.read(file);
    if (!text.includes(sessionImport(file))) throw new AnchorMissing(`${file}: missing ${sessionImport(file)}`);
    const { run, isMain } = runRange(text, file);
    // the mark, then `if (isMainTurn) { beginRouteTurn(); }`, all before the turn's model override
    const mark = run.indexOf(MARK);
    const begin = mark < 0 ? -1 : run.indexOf(`if (${isMain}) {\n`, mark);
    const call = begin < 0 ? -1 : run.indexOf("beginRouteTurn();", begin);
    const reset = run.indexOf(".some(isHumanUserMessage)) {"); // patch 62's
    const ov = run.search(OVERRIDE_RE);
    if (mark < 0 || begin < 0 || call < 0 || ov < 0 || call > ov || !/^\s*beginRouteTurn\(\);/.test(run.slice(begin + `if (${isMain}) {\n`.length))) throw new AnchorMissing(`${file}: run does not start the turn's log line as the turn starts`);
    if (reset < 0 || reset > begin) throw new AnchorMissing(`${file}: the turn's log starts before patch 62's reset`);
    // right after `if (started) { markTurnDone(); }`, before the guard is released
    const logged = new RegExp(`^ *if \\((\\w+)\\) \\{\\n *\\w+\\(\\);\\n *\\}\\n *if \\(${escapeRe(isMain)} && \\1\\) \\{\\n *endRouteTurn\\(\\); [^\\n]*\\n *\\}\\n *let (\\w+) = false;\\n *let \\w+ = \\2 \\|\\| this\\.guard\\.end\\(`, "m");
    if (!logged.test(run)) throw new AnchorMissing(`${file}: run does not log the turn where it is marked done`);

    const fn = await functionContaining(tree, NEEDLE);
    const ctext = tree.read(fn.file);
    if (!ctext.includes(DEF(fn.file))) throw new AnchorMissing("routeCommand definition missing (or importing the command from the wrong path)");
    if (!ctext.includes(commandImport(fn.file))) throw new AnchorMissing(`${fn.file}: missing ${commandImport(fn.file)}`);
    const list = ctext.indexOf("return [", fn.bodyStart) + "return [".length;
    const set = ctext.indexOf("new Set([", fn.end) + "new Set([".length;
    if (!ctext.startsWith(`${AFTER}routeCommand, `, list)) throw new AnchorMissing("routeCommand not in the command list");
    if (!ctext.startsWith(`${AFTER}routeCommand, `, set)) throw new AnchorMissing("routeCommand not in the interactive commands set");
  },
};
