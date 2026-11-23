// Self-routing (spec §7, experimental; customize/added/src/meow-route.js). With the /config entry
// "Self-routing (experimental)" on, the main session sets its own effort for the task in front of
// it with a Route tool, until the user's next message:
//   - the tool pool (main-session.js, the session's computeToolPool): RouteTool joins the main
//     session's tools while subagentSelfRouting is on, read each time the pool is assembled (the
//     pool cache keys on it), so turning the setting off removes the tool on the next turn.
//     Subagents, workflow agents and teammates assemble their own pools and never get it; a
//     fork's tool list is the parent's (its cache depends on it), and the tool turns a fork away.
//     The pool does not follow the model: the tool list is part of the cached prompt, so taking
//     Route out when the session moves to a model without per-message effort, or when the API
//     turns the beta down mid-conversation, would rewrite the cache itself. The tool refuses
//     there instead (meow-route.js routeRefusal), and a route in force ends at the first request
//     that can't carry the marker;
//   - the request (engine, where patch 54 reads an agent's own turn effort): a foreground
//     main-session request reports to meow-route.js (mainRouteRequest) the level the user's
//     setting resolves to for it (the baseline), whether it can carry the per-message marker and
//     how it would resolve another level (patch 54's helpers), and takes the routed level as its
//     own turn effort, so patch 54 states it in the per-message effort marker, which upstream
//     also copies to the top-level effort. Once its body is built it reports the level it went
//     out at, its last marker's or else its top-level effort: Route, the footer, the spinner and
//     the log go by that level, not by the one asked for;
//   - the reset (TurnController.run, after the turn is admitted, before anything runs): a main
//     turn whose new messages hold the user's own message (upstream's isHumanUserMessage, the
//     test its prompt boundaries use) clears the routed level. Input the user typed while a turn
//     ran reaches that turn as queued_command attachments inside the query loop, and tool
//     results come back there too; neither passes through here, so neither clears it;
//   - the turn's note (the same place): that turn also gets a meta message stating the level its
//     requests will run at (meow-route.js turnLevel: upstream's resolveEffortLevel for the turn's
//     model with the turn's effort over the session's, capped by the model's ceiling), from
//     meow-route.js routeTurnNote, only where the turn's model takes
//     per-message effort and the API hasn't turned it down. It joins the turn's new messages, so it is
//     stored with the turn and the history stays append-only. Without it the model can't see its
//     level and is never asked to choose one;
//   - the footer (the prompt footer's effort notice, upstream's formatEffortLabel): while the
//     main session's last request ran at a routed level the notice reads `◐ medium → ● high (routed)`. Upstream builds the
//     label twice, plain and with its waits-for-the-next-message flag (computed on its own line
//     between the two), and shows the second, from the notice's effect and from the effect that
//     re-posts it while the flag holds; the routed level comes from a store hook and is folded
//     into both before the notice's memo guard, which compares that text, so a route and its end
//     each show the notice anew, for upstream's 10 seconds as an /effort change does. It is not
//     held longer: the notice slot shows one notice at a time, so a held one would keep every
//     other notice waiting until the user's next message, and a pinned one is drawn as a warning;
//   - the spinner (thinking-spinner.js, the status line under the working message): the main
//     agent's spinner (upstream's own test, agentId undefined or the current agent) names the
//     routed level, ` with low effort (routed)`, since that is what its requests go out at. It
//     takes the place of the turn effort and of the request's sent effort, which upstream's
//     suffix prefers, so the suffix names the routed level and marks it. The
//     level comes from a store hook called on every render; the component is not memoised;
//   - the transcript: the Route call's result adds a display-only system row (subtype
//     meow_route), drawn dim by meow-route.js: `routed to high: <reason>`;
//   - the reset (upstream's cleanup after a compaction, which /clear runs too): for the main
//     session it drops the route and the last request (meow-route.js, {type: "reset"}), so a
//     first turn after /clear or a compaction that the user did not start inherits no old
//     route. A switch to another session does the same, by its session id (meow-route.js).
// Every upstream local the inserted code uses is captured from its function's own text;
// module-level names are checked to be bound at module level.
import { fileWith, specifier, ensureImport, functionContaining, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";
import { effortSlice, runEffortSlice, standIns } from "./54-fork-effort.js";

const MARK = "// meowcode: self-routing";

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

// ---- main-session.js ------------------------------------------------------------------------
const sessionFile = (tree) => fileWith(tree, '"tengu_concurrent_onquery_detected"', "ui/screens/main-session.js");
const sessionImports = (file) => [
  `import { RouteTool, routeEvent, routedEffort, subscribeRoutedEffort, routedEffortLabel, routeTurnNote } from "${specifier(file, "meow-route.js")}";`,
  `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`,
];
const SESSION_NAMES = ["isHumanUserMessage", "useSyncExternalStore", "RouteTool", "routeEvent", "routedEffort", "subscribeRoutedEffort", "routedEffortLabel", "readSubagentSettings", "routeTurnNote", "resolveSessionEffort", "createUserMessage"];

// the pool: its cache key (an object of the pool's inputs), the cache check and the final tools
const KEY_RE = /^( *)let (\w+) = \{\n( *)toolPermissionContext: (\w+)\.toolPermissionContext,\n *mcpTools: \4\.mcp\.tools,\n/m;
const CHECK_RE = (key) => new RegExp(`if \\((\\w+) !== null && (\\w+)\\(\\1\\.key, ${escapeRe(key)}\\)\\) \\{\\n`);
// (upstream may pass the chosen tools through a call of its own: `f(g(resolution ? ... : tools), ...)`)
const FINAL_RE = (pool) => new RegExp(`^( *)let (\\w+) = \\w+\\((?:[\\w$]+\\((\\w+) \\? \\3\\.resolvedTools : \\w+\\)|(\\w+) \\? \\4\\.resolvedTools : \\w+), ${escapeRe(pool)}\\.toolPermissionContext\\);\\n`, "m");
const POOL_SAVE = ".toolPoolCache = {";

// the turn: TurnController.run (newMessages, abortController, isMainTurn, commandAllowRules,
// model, shouldProceed, input, turnEffort, ...); the positions of model and turnEffort are
// checked against the call that hands them on (_runImpl(..., model, turnEffort, ...))
const RUN_START = "\n  run = async (";
// (since 2.1.328 the parameters after model are an options object: `{ ..., effort: turnEffort, ... }`,
// handed on the same way: `_runImpl(..., model, {\n effort: turnEffort,`)
const RUN_SIG_RE = /^\n  run = async \((\w+), (\w+), (\w+), (\w+), (\w+), (?:\w+, \w+, (\w+), |\{\n(?: +[^\n]*\n)*? +effort: (\w+),\n)/;
const turnEffortOf = (sig) => sig[6] ?? sig[7];
const OVERRIDE_RE = /^( *)this\._turnModelOverride = /m;
const RUN_IMPL_RE = (newMessages, abort, isMain, model, turnEffort) =>
  new RegExp(`this\\._runImpl\\(\\w+, \\w+, ${escapeRe(newMessages)}, ${escapeRe(abort)}, \\w+, ${escapeRe(isMain)}, \\w+, ${escapeRe(model)}, (?:${escapeRe(turnEffort)}, |\\{\\n *effort: ${escapeRe(turnEffort)},\\n)`);
const ENDED_RE = (isMain) => new RegExp(`if \\(${escapeRe(isMain)} && (\\w+)\\.getState\\(\\)\\.endedByModel\\)`);
const NOTE_MARK = "// meowcode: self-routing: the level this turn runs at";

// the footer: the label function (by its text: level, ultracode, prefix, waits, the level shown),
// the label, the waits flag and the waiting form (both with the level shown), and the notice built
// from them (it shows the waiting form, past the effect that re-posts it)
const LABEL_FN_RE = /^function (\w+)\((\w+), \w+ = false, (\w+) = false, \w+ = false, \w+ = \2\) \{\n  if \(!\2\) \{\n    return;\n  \}\n  let \w+ = \3 \? "effort:" : (\w+)\(\2\);\n/m;
const LABEL_CALL_RE = (fn) => new RegExp(`^( *)let ([\\w$]+) = ${escapeRe(fn)}\\(([\\w$]+), ([\\w$]+), ([\\w$]+), false, ([\\w$]+)\\);\\n\\1let ([\\w$]+) = [^\\n]*;\\n\\1let ([\\w$]+) = ${escapeRe(fn)}\\(\\3, \\4, \\5, \\7, \\6\\);\\n`, "m");
const NOTICE_SPAN = 3000; // from the labels past the effect that re-posts the waiting form
const NOTICE_RE = (shown, msg) => new RegExp(`kind: "feedback",\\n( *)text: ${escapeRe(shown)} \\?\\? ${escapeRe(msg)},\\n *priority: "high",\\n *timeoutMs: 1e4\\n`);

function patchSession(tree) {
  const file = sessionFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    // the pool
    const key = KEY_RE.exec(text);
    if (!key || !text.slice(key.index, key.index + 2000).includes("mainThreadAgentDefinition: this.mainThreadAgent,")) throw new AnchorMissing(`${file}: the tool pool's cache key (toolPermissionContext, mcpTools, ..., mainThreadAgentDefinition)`);
    const [, , keyVar, pi, pool] = key;
    const save = text.indexOf(POOL_SAVE, key.index);
    let region = text.slice(key.index, save);
    const check = CHECK_RE(keyVar).exec(region);
    const final = FINAL_RE(pool).exec(region);
    if (save < 0 || !check || !final) throw new AnchorMissing(`${file}: the tool pool's cache check or final tools (... ? resolution.resolvedTools : tools, ${pool}.toolPermissionContext)`);
    const [, fi, finalVar] = final;
    region = region
      .replace(key[0], () => `${key[0]}${pi}meowSelfRouting: readSubagentSettings().selfRouting, ${MARK}: the Route tool is in the pool while the setting is on\n`)
      .replace(check[0], () => check[0].replace(`(${check[1]}.key, ${keyVar}))`, () => `(${check[1]}.key, ${keyVar}) && ${check[1]}.key.meowSelfRouting === ${keyVar}.meowSelfRouting)`))
      .replace(final[0], () => `${final[0]}${fi}if (${keyVar}.meowSelfRouting) {
${fi}  ${MARK}: the main session's own effort; a fork that inherits this list is turned away by the tool
${fi}  ${finalVar} = [...${finalVar}, RouteTool];
${fi}}
`);
    text = text.slice(0, key.index) + region + text.slice(save);

    // the reset
    const at = text.indexOf(RUN_START);
    const idx = text.indexOf('"tengu_concurrent_onquery_detected"', at);
    const end = text.indexOf("\n  };\n", at);
    const sig = RUN_SIG_RE.exec(text.slice(at));
    if (at < 0 || !sig || idx < 0 || end < idx) throw new AnchorMissing(`${file}: TurnController.run (newMessages, abortController, isMainTurn, ...)`);
    const [, newMessages, abort, isMain, , model] = sig;
    const turnEffort = turnEffortOf(sig);
    let run = text.slice(at, end);
    const ended = ENDED_RE(isMain).exec(run);
    if (!ended || !new RegExp(`for \\(let \\w+ of ${escapeRe(newMessages)}\\) \\{`).test(run)) throw new AnchorMissing(`${file}: run's parameters are not (newMessages, abortController, isMainTurn, ...)`);
    if (!RUN_IMPL_RE(newMessages, abort, isMain, model, turnEffort).test(run)) throw new AnchorMissing(`${file}: run does not hand (newMessages, abortController, ..., model, turnEffort) on to _runImpl in those places`);
    const store = ended[1];
    const ov = OVERRIDE_RE.exec(run);
    if (!ov || ov.index < run.indexOf('"tengu_concurrent_onquery_detected"')) throw new AnchorMissing(`${file}: run: the turn's model override after the concurrency guard`);
    const ri = ov[1];
    run = run.replace(OVERRIDE_RE, (m) => `${ri}${MARK}: a turn that starts with the user's own message ends a routed effort.
${ri}// Queued input and tool results reach a running turn inside the query loop, never here.
${ri}if (${isMain} && ${newMessages}.some(isHumanUserMessage)) {
${ri}  routeEvent({ type: "user_turn" });
${ri}  ${NOTE_MARK}, as a meta message stored with the turn
${ri}  let meowTurnNote = routeTurnNote({ model: ${model}, turnEffort: ${turnEffort}, sessionEffort: resolveSessionEffort(${store}.getState(), ${model}) });
${ri}  if (meowTurnNote) {
${ri}    ${newMessages}.push(createUserMessage({ content: meowTurnNote, isMeta: true }));
${ri}  }
${ri}}
${m}`);
    text = text.slice(0, at) + run + text.slice(end);

    // the footer
    const fn = LABEL_FN_RE.exec(text);
    if (!fn) throw new AnchorMissing(`${file}: the effort label function (level, ultracode, screenReader, waits, shownLevel = level: let head = prefix ? "effort:" : icon(level))`);
    const [, labelFn, , , iconFn] = fn;
    const call = LABEL_CALL_RE(labelFn).exec(text);
    if (!call) throw new AnchorMissing(`${file}: the effort notice's labels (let message = ${labelFn}(level, ultracode, screenReader, false, shownLevel); let waits = ...; let shown = ${labelFn}(level, ultracode, screenReader, waits, shownLevel))`);
    const [, ci, msg, level, , prefix, , , shown] = call;
    const notice = NOTICE_RE(shown, msg).exec(text.slice(call.index, call.index + NOTICE_SPAN));
    if (!notice) throw new AnchorMissing(`${file}: the effort notice's notification (text: ${shown} ?? ${msg}, timeoutMs: 1e4)`);
    text = text.replace(call[0], () => `${call[0]}${ci}${MARK}: the routed level beside the user's while requests run at it, folded into the text the
${ci}// notice's memo guard compares, so a route and its end both redraw the notice, and into the text it shows
${ci}let meowRoutedEffort = useSyncExternalStore(subscribeRoutedEffort, routedEffort);
${ci}${msg} = routedEffortLabel(${msg}, ${level}, meowRoutedEffort, ${prefix}, ${iconFn});
${ci}${shown} = routedEffortLabel(${shown}, ${level}, meowRoutedEffort, ${prefix}, ${iconFn});
`);
    if (!moduleBound(text, iconFn)) throw new AnchorMissing(`${file}: ${iconFn} is not bound at module level`);
    tree.write(file, text);
  }
  for (const s of sessionImports(file)) ensureImport(tree, file, s);
}

// ---- the engine -------------------------------------------------------------------------------
const engineFile = (tree) => fileWith(tree, "? formatLocalDateTime(new Date(), getSessionTimeZone())", "meowcode-engine.js");
const engineImport = (file) => `import { mainRouteRequest } from "${specifier(file, "meow-route.js")}";`;
// patch 54's own turn effort, and the foreground main-session test, in the request builder
const OWN_RE = /^( *)let meowOwnEffort = (\w+) === undefined \? undefined : ownTurnEffort\((\w+)\.agentId\);/m;
const FG_RE = (options) => new RegExp(`^ *let (\\w+) = \\w+\\(${escapeRe(options)}\\.agentContext\\) && \\(${escapeRe(options)}\\.querySource\\.startsWith\\("repl_main_thread"\\) \\|\\| ${escapeRe(options)}\\.querySource === "sdk"\\);\\n`, "m");
// where the request body is built: its top-level effort is read (and kept for the refusal
// fallback), then the last marker's effort (`let last = lastMarker(messages); hint = last.effort ?? null;`)
const SENT_RE = /^( *)let (\w+) = \w+\.output_config\?\.effort;\n\1(\w+) = typeof \2 === "string" && isEffortLevel\(\2\) \? \2 : undefined;\n\1let (\w+) = \w+\(\w+\);\n\1(\w+) = \4\.effort \?\? null;\n/m;
const HELPERS = ["let meowCeiling = () => ", "let meowResolveOwn = (meowTurnEffort) => ", "let meowLevelOf = (meowResolved) => ", "let meowPerMessage = () => "];

function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}

// What the request does with a route, run (patch 54's slice, with stand-ins for upstream's effort
// functions): a foreground main-session request reports the user's level and its own resolution
// of another level, and applies the routed level as its turn effort; an agent's request leaves
// the route alone.
function checkRoutedSlice(etext, engine) {
  const slice = effortSlice(etext, engine);
  const n = slice.names;
  const isMain = new RegExp(`^ *let \\w+ = (\\w+)\\(${escapeRe(n.options)}\\.agentContext\\) && \\(${escapeRe(n.options)}\\.querySource\\.startsWith\\("repl_main_thread"\\)`, "m").exec(slice.code);
  if (!isMain) throw new AnchorMissing(`${engine}: the foreground main-session test in the request's effort code`);
  const BETA = { header: "per-message-effort" };
  const run = ({ main = true, routedTo, thinking = { type: "adaptive" }, hook }) => {
    const calls = [];
    const r = runEffortSlice(slice, standIns({
      [n.options]: { effortValue: "high", hookEffortValue: hook, agentId: main ? undefined : "a1", querySource: main ? "repl_main_thread" : "agent:custom", agentContext: { agentType: main ? "main" : "subagent" } },
      [isMain[1]]: (c) => c.agentType === "main",
      [n.thinking]: thinking, [n.betas]: [BETA], [n.beta]: BETA, [n.model]: "m", [n.bodyModel]: "m",
      [n.wrap]: (f) => f(), [n.cap]: (level) => level,
      resolveEffortLevel: (m, value, o = {}) => o.hookEffortValue ?? o.turnEffort ?? value,
      supportsEffort: () => true, normalizeEffortLevel: (l) => l, supportsPerTurnEffort: () => true, resolveModelIdentity: (m) => m,
      ownTurnEffort: () => undefined,
      mainRouteRequest: (req) => (calls.push(req), { effort: routedTo }),
    }));
    return { ...r, calls };
  };
  const fail = (what, got) => { throw new AnchorMissing(`${engine}: the routed effort, run: ${what} (got ${JSON.stringify(got)})`); };
  const routed = run({ routedTo: "low" });
  if (routed.calls.length !== 1 || routed.calls[0].baseline !== "high" || routed.calls[0].perMessage !== true) fail("a main request reports the user's level and its marker", routed.calls);
  if (routed.calls[0].levelFor("medium") !== "medium") fail("levelFor resolves another level as the request resolves its own", routed.calls[0].levelFor("medium"));
  if (routed.perTurn !== "low" || routed.resolved !== "high") fail("the routed level is the main request's turn effort", routed);
  const hooked = run({ routedTo: undefined, hook: "xhigh" });
  if (hooked.calls[0].levelFor("low") !== "xhigh") fail("a hook's effort ranks above a routed level", hooked.calls[0].levelFor("low"));
  const agent = run({ main: false, routedTo: "low" });
  if (agent.calls.length !== 0 || agent.perTurn !== "high") fail("an agent's request leaves the route alone", agent);
  const off = run({ routedTo: undefined, thinking: { type: "disabled", mechanical: true } });
  if (off.calls[0]?.baseline !== undefined || off.calls[0].levelFor("low") !== undefined) fail("with thinking off there is no level to route", off.calls[0]);
}

function patchEngine(tree) {
  const file = engineFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    const [a, b] = enclosing(text, text.search(OWN_RE), file, "patch 54's own turn effort");
    let body = text.slice(a, b);
    const own = OWN_RE.exec(body);
    const [, i, perTurn, options] = own;
    const fg = FG_RE(options).exec(body);
    if (!fg || fg.index > own.index) throw new AnchorMissing(`${file}: the foreground main-session test (agentContext && querySource "repl_main_thread" | "sdk") before the own turn effort`);
    for (const h of HELPERS) if (body.lastIndexOf(`${i}${h}`, own.index) < 0) throw new AnchorMissing(`${file}: patch 54's ${h.trim()} before the own turn effort`);
    if (!new RegExp(`^ *let ${escapeRe(perTurn)} = `, "m").test(body.slice(0, own.index))) throw new AnchorMissing(`${file}: patch 54's block does not follow the per-turn effort`);
    const sent = SENT_RE.exec(body);
    if (!sent || sent.index < own.index) throw new AnchorMissing(`${file}: where the request body's effort is read (let effort = body.output_config?.effort; ... hint = last.effort ?? null;)`);
    const [sentLine, si, , refused, , hint] = sent;
    body = body.replace(sentLine, () => `${sentLine}${si}${MARK}: the level this request goes out at, its last marker's, else its top-level effort
${si}meowRoute?.ran(${hint} ?? ${refused});
`);
    body = body.replace(own[0], () => `${i}${MARK} (meow-route.js): the main session's request reports the level the user's setting
${i}// resolves to (its per-turn effort before any route), whether it can carry the marker and how
${i}// it would resolve another level; a routed level it may apply is its own turn effort, below
${i}let meowRoute = ${fg[1]} ? mainRouteRequest({
${i}  model: ${options}.model,
${i}  baseline: ${perTurn},
${i}  perMessage: meowPerMessage(),
${i}  levelFor: (meowLevel) => ${perTurn} === undefined ? undefined : meowLevelOf(meowResolveOwn(meowLevel)),
${i}  ceiling: meowCeiling()
${i}}) : undefined;
${i}let meowRoutedEffort = meowRoute?.effort;
${own[0].slice(0, -1)} ?? meowRoutedEffort;`);
    tree.write(file, text.slice(0, a) + body + text.slice(b));
  }
  ensureImport(tree, file, engineImport(file));
}

// ---- the reset ---------------------------------------------------------------------------------
// upstream's cleanup after a compaction, which /clear runs too (found by the reason it hands on):
// `let isMainThread = isMainThreadTelemetrySource(source);` then, for the main session itself (no
// agent id), `if (isMainThread && agentId === undefined) {` the expected cache drop
const RESET_NEEDLE = '"post_compact_cleanup", ';
const RESET_MAIN_RE = /^( *)let (\w+) = isMainThreadTelemetrySource\(\w+\);\n\1if \(\2 && (\w+) === undefined\) \{\n/m;
const RESET_LINE = 'routeEvent({ type: "reset" }); // meowcode: self-routing: a cleared or compacted conversation drops the route and the last request';
const resetImport = (file) => `import { routeEvent } from "${specifier(file, "meow-route.js")}";`;

async function patchReset(tree) {
  const fn = await functionContaining(tree, RESET_NEEDLE);
  const text = tree.read(fn.file);
  let body = text.slice(fn.start, fn.end);
  if (!body.includes(RESET_LINE)) {
    const m = RESET_MAIN_RE.exec(body);
    if (!m) throw new AnchorMissing(`${fn.file}:${fn.name}: the main-session test after a compaction (let isMain = isMainThreadTelemetrySource(source); if (isMain && agentId === undefined) {)`);
    body = body.replace(m[0], () => `${m[0]}${m[1]}  ${RESET_LINE}\n`);
    tree.write(fn.file, text.slice(0, fn.start) + body + text.slice(fn.end));
  }
  ensureImport(tree, fn.file, resetImport(fn.file));
}

// ---- the spinner ------------------------------------------------------------------------------
// the spinner's status line component, found by the feature flag it reads (its tips are gone from 2.1.328)
const SPINNER_NEEDLE = '"tengu_shining_fractals"';
const spinnerImport = (file) => `import { useRoutedEffort, routedEffortSuffix } from "${specifier(file, "meow-route.js")}";`;
// upstream's main-agent test and the effort suffix (model, session, turn effort, sent effort), in
// the spinner's status line component
const CURRENT_RE = /^ *let (\w+) = (\w+) === undefined \|\| \2 === currentAgentId\(\);\n/m;
const SUFFIX_RE = /^( *)let (\w+) = (\w+)\((\w+) \?\? \w+\(\), (\w+), (\w+) \?\? undefined, (\w+) \?\? undefined\);\n/m;

async function patchSpinner(tree) {
  const fn = await functionContaining(tree, SPINNER_NEEDLE);
  const text = tree.read(fn.file);
  let body = text.slice(fn.start, fn.end);
  if (!body.includes(MARK)) {
    const cur = CURRENT_RE.exec(body);
    const suf = SUFFIX_RE.exec(body);
    if (!cur || !suf || cur.index > suf.index) throw new AnchorMissing(`${fn.file}:${fn.name}: the main-agent test (agentId === undefined || agentId === currentAgentId()) before the effort suffix (fn(model ?? default(), session, turnEffort ?? undefined, sentEffort ?? undefined))`);
    if (/^ *let \$ = \w+\(\d+\);/m.test(body)) throw new AnchorMissing(`${fn.file}:${fn.name}: now memoised; the routed level must join its memo guard`);
    const [, isCurrent] = cur;
    const [line, i, suffix, , , , turnEffort, sentEffort] = suf;
    body = body.replace(line, () => `${i}${MARK}: the main agent's requests go out at the routed level; the hook runs on every render
${i}let meowRoutedEffort = useRoutedEffort();
${i}let meowSpinnerRouted = ${isCurrent} ? meowRoutedEffort : null;
${line.replace(`, ${turnEffort} ?? undefined, ${sentEffort} ?? undefined);`, `, meowSpinnerRouted ?? ${turnEffort} ?? undefined, meowSpinnerRouted ?? ${sentEffort} ?? undefined);`)}${i}${suffix} = routedEffortSuffix(${suffix}, meowSpinnerRouted);
`);
    tree.write(fn.file, text.slice(0, fn.start) + body + text.slice(fn.end));
  }
  ensureImport(tree, fn.file, spinnerImport(fn.file));
}

// ---- the transcript row ----------------------------------------------------------------------
const ROW_NEEDLE = 'subtype === "agents_killed"';
const ROW_LINE = '  if (arguments[0]?.message?.subtype === "meow_route") return routeRow(arguments[0]); // meowcode: self-routing: the dim route line\n';
const rowImport = (file) => `import { routeRow } from "${specifier(file, "meow-route.js")}";`;

async function patchRow(tree) {
  const fn = await functionContaining(tree, ROW_NEEDLE);
  const text = tree.read(fn.file);
  const body = text.slice(fn.bodyStart, fn.bodyEnd);
  if (!body.includes(ROW_LINE)) {
    // before the component's memo cache, as /update's row (patch 46) is
    const at = body.search(/^ {2}let \$ = \w+\(\d+\);$/m);
    if (at < 0) throw new AnchorMissing(`${fn.file}:${fn.name}: the memo cache (let $ = cache(N))`);
    tree.write(fn.file, text.slice(0, fn.bodyStart + at) + ROW_LINE + text.slice(fn.bodyStart + at));
  }
  ensureImport(tree, fn.file, rowImport(fn.file));
}

export default {
  id: "self-routing",
  description: "with self-routing on, each user turn states its effort level and the main session's Route tool sets its own (per-message marker) until the user's next message, shown in the footer and the transcript",
  async apply(tree) {
    patchSession(tree);
    patchEngine(tree);
    await patchReset(tree);
    await patchSpinner(tree);
    await patchRow(tree);
  },
  async assert(tree) {
    const file = sessionFile(tree);
    const text = tree.read(file);
    for (const s of sessionImports(file)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    for (const n of SESSION_NAMES) if (!moduleBound(text, n)) throw new AnchorMissing(`${file}: ${n} is not bound at module level`);
    const key = KEY_RE.exec(text);
    const region = key ? text.slice(key.index, text.indexOf(POOL_SAVE, key.index)) : "";
    if (!/^ *meowSelfRouting: readSubagentSettings\(\)\.selfRouting, /m.test(region)) throw new AnchorMissing(`${file}: the pool's cache key has no self-routing flag`);
    if (!/\(\w+\.key, (\w+)\) && (\w+)\.key\.meowSelfRouting === \1\.meowSelfRouting\)/.test(region)) throw new AnchorMissing(`${file}: the pool cache ignores the self-routing flag`);
    if (!/if \(\w+\.meowSelfRouting\) \{\n[^\n]*\n *(\w+) = \[\.\.\.\1, RouteTool\];/.test(region)) throw new AnchorMissing(`${file}: RouteTool is not added to the main session's pool`);
    const at = text.indexOf(RUN_START);
    const run = text.slice(at, text.indexOf("\n  };\n", at));
    const sig = RUN_SIG_RE.exec(run);
    const reset = sig && run.indexOf(`if (${sig[3]} && ${sig[1]}.some(isHumanUserMessage)) {\n`);
    if (!sig || reset < 0 || !run.slice(reset).includes('routeEvent({ type: "user_turn" });')) throw new AnchorMissing(`${file}: run does not clear the routed effort on a new user turn`);
    if (reset < run.indexOf('"tengu_concurrent_onquery_detected"') || reset > run.search(OVERRIDE_RE)) throw new AnchorMissing(`${file}: the reset is not between the concurrency guard and the turn's start`);
    // the note: in the reset's block, from run's own model, turnEffort and store, pushed onto the
    // turn's new messages before anything reads them
    const block = run.slice(reset, run.search(OVERRIDE_RE));
    const ended = ENDED_RE(sig[3]).exec(run);
    const note = ended && new RegExp(`let meowTurnNote = routeTurnNote\\(\\{ model: ${escapeRe(sig[5])}, turnEffort: ${escapeRe(turnEffortOf(sig))}, sessionEffort: resolveSessionEffort\\(${escapeRe(ended[1])}\\.getState\\(\\), ${escapeRe(sig[5])}\\) \\}\\);\\n *if \\(meowTurnNote\\) \\{\\n *${escapeRe(sig[1])}\\.push\\(createUserMessage\\(\\{ content: meowTurnNote, isMeta: true \\}\\)\\);`).test(block);
    if (!note || !block.includes(NOTE_MARK)) throw new AnchorMissing(`${file}: a new user turn does not get the note stating its level`);
    if (!RUN_IMPL_RE(sig[1], sig[2], sig[3], sig[5], turnEffortOf(sig)).test(run)) throw new AnchorMissing(`${file}: the note's model and turnEffort are not the ones run hands to _runImpl`);
    const label = /^( *)let meowRoutedEffort = useSyncExternalStore\(subscribeRoutedEffort, routedEffort\);\n\1([\w$]+) = routedEffortLabel\(\2, [\w$]+, meowRoutedEffort, [\w$]+, [\w$]+\);\n\1([\w$]+) = routedEffortLabel\(\3, [\w$]+, meowRoutedEffort, [\w$]+, [\w$]+\);\n/m.exec(text);
    if (!label) throw new AnchorMissing(`${file}: the effort notice does not show the routed level`);
    const shownAt = text.slice(label.index, label.index + NOTICE_SPAN).indexOf(`text: ${label[3]} ?? ${label[2]},`);
    if (shownAt < 0) throw new AnchorMissing(`${file}: the effort notice does not show the routed text`);
    // the memo guard of the effect that posts the notice
    const guard = text.lastIndexOf("\n  if ($[", label.index + shownAt);
    if (guard < label.index || !text.slice(guard, text.indexOf(") {\n", guard)).includes(` !== ${label[2]} ||`)) throw new AnchorMissing(`${file}: the routed text is not what the notice's memo guard compares`);

    const engine = engineFile(tree);
    const etext = tree.read(engine);
    if (!etext.includes(engineImport(engine))) throw new AnchorMissing(`${engine}: missing ${engineImport(engine)}`);
    if (!moduleBound(etext, "mainRouteRequest")) throw new AnchorMissing(`${engine}: mainRouteRequest is not bound at module level`);
    const routeAt = etext.search(/^ *let meowRoute = \w+ \? mainRouteRequest\(\{\n/m);
    const routedAt = etext.search(/^ *let meowRoutedEffort = meowRoute\?\.effort;$/m);
    const ownAt = etext.search(/^ *let meowOwnEffort = \w+ === undefined \? undefined : ownTurnEffort\(\w+\.agentId\) \?\? meowRoutedEffort;$/m);
    if (routeAt < 0 || routedAt < routeAt || ownAt < routedAt) throw new AnchorMissing(`${engine}: the main session's routed effort is not its own turn effort`);
    const [ea, eb] = enclosing(etext, routeAt, engine, "the routed effort");
    const ranAt = etext.slice(ea, eb).search(/^ *meowRoute\?\.ran\(\w+ \?\? \w+\);$/m);
    if (ranAt < 0 || ea + ranAt < routeAt) throw new AnchorMissing(`${engine}: the request does not report the level it went out at`);
    checkRoutedSlice(etext, engine);

    const rs = await functionContaining(tree, RESET_NEEDLE);
    const rtext0 = tree.read(rs.file);
    const rbody = rtext0.slice(rs.start, rs.end);
    const rm = RESET_MAIN_RE.exec(rbody);
    if (!rm || !rbody.startsWith(`${rm[0]}${rm[1]}  ${RESET_LINE}\n`, rm.index)) throw new AnchorMissing(`${rs.file}:${rs.name}: a compaction or /clear of the main session does not reset the route`);
    if (!rtext0.includes(resetImport(rs.file)) && !new RegExp(`^import \\{[^}]*\\brouteEvent\\b[^}]*\\} from "${escapeRe(specifier(rs.file, "meow-route.js"))}";`, "m").test(rtext0)) throw new AnchorMissing(`${rs.file}: missing ${resetImport(rs.file)}`);
    if (!moduleBound(rtext0, "isMainThreadTelemetrySource")) throw new AnchorMissing(`${rs.file}: isMainThreadTelemetrySource is not bound at module level`);

    const sp = await functionContaining(tree, SPINNER_NEEDLE);
    const stext = tree.read(sp.file);
    const sbody = stext.slice(sp.start, sp.end);
    if (!stext.includes(spinnerImport(sp.file))) throw new AnchorMissing(`${sp.file}: missing ${spinnerImport(sp.file)}`);
    if (!/^( *)let meowRoutedEffort = useRoutedEffort\(\);\n\1let meowSpinnerRouted = \w+ \? meowRoutedEffort : null;\n\1let (\w+) = \w+\([^\n]*, meowSpinnerRouted \?\? \w+ \?\? undefined, meowSpinnerRouted \?\? \w+ \?\? undefined\);\n\1\2 = routedEffortSuffix\(\2, meowSpinnerRouted\);\n/m.test(sbody)) throw new AnchorMissing(`${sp.file}:${sp.name}: the spinner does not name the routed level`);
    if (/^ *let \$ = \w+\(\d+\);/m.test(sbody)) throw new AnchorMissing(`${sp.file}:${sp.name}: now memoised; the routed level must join its memo guard`);
    for (const n of ["useRoutedEffort", "routedEffortSuffix", "currentAgentId"]) if (!moduleBound(stext, n)) throw new AnchorMissing(`${sp.file}: ${n} is not bound at module level`);

    const fn = await functionContaining(tree, ROW_NEEDLE);
    const rtext = tree.read(fn.file);
    const body = rtext.slice(fn.bodyStart, fn.bodyEnd);
    const row = body.indexOf(ROW_LINE);
    if (row < 0 || row > body.search(/^ {2}let \$ = \w+\(\d+\);$/m)) throw new AnchorMissing(`${fn.file}:${fn.name}: meow_route rows are not drawn by meow-route.js`);
    if (!rtext.includes(rowImport(fn.file))) throw new AnchorMissing(`${fn.file}: missing ${rowImport(fn.file)}`);
  },
};
