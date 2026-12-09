// The effort router (spec §3; customize/added/src/meow-router-session.js, meow-router-query.js): a
// small model picks the main session's effort for each agent step, and the main session's
// requests run at the level it commits. This patch wires the runtime into upstream. The request
// builder (engine, the function holding patch 54's own turn effort):
//   - before its effort code, a main request (the builder's own main-query test: a main-thread
//     query source and no agent id) makes sure the router is configured and awaits beforeRequest:
//     in mode on, the turn's first request waits up to turnStartWaitMs for the turn-start
//     decision; every other request goes at once. The router's own side queries are auxiliary
//     sources, so they never wait on themselves. The wait is async, so it sits just before
//     `let carriedEffort = `, where patch 54's slice of the effort code starts: that code has to
//     stay synchronous (patch 54 runs it with new Function, which rejects await);
//   - inside the effort code, where patch 54 reads an agent's own turn effort, a foreground main
//     request hands levelForRequest the level the user's setting resolves to for it (its per-turn
//     effort), whether it can carry the per-message marker (for a registry id, whether its registry
//     entry says an effort change keeps its provider's cache: effortPerRequest; its level then goes
//     top-level, since patch 54 never puts a registry id's level in the marker, and the runtime
//     gives it no effort line), how it would resolve another level and
//     the model's ceiling (patch 54's helpers), the permission layer's turn effort (a cap on a
//     raise), a hook's turn effort (a hold), its query source (only repl_main_thread is routed;
//     an sdk run makes the router inert) and its credentials (for the router's side queries). The
//     level the router returns is the request's own turn effort, so patch 54 states it in the
//     per-message marker, which upstream also copies to the top-level effort;
//   - once its body is built, it reports through ran() the level it went out at, its last
//     marker's or else its top-level effort: the footer, the spinner and the log go by that level,
//     not by the one asked for.
// Where upstream logs a request's success (engine, logApiSuccess), a main-loop request (its own
// test, the same foreground main-session test the request builder routes by) hands recordUsage its
// usage as the API reports it, its cost, request id, duration and time to first token. That goes
// just before the session totals take the usage (`recordApiUsageTotals(usage, isMainLoopQuery);`).
// The query loop (the `message()` generator inside prepareQueryTurn), for the main thread only
// (its own test: a main query source and no agent id; a subagent's loop never reaches the router):
//   - once the response has streamed, where the step's remaining tool results are collected, the
//     step's tool calls are all known: onToolCallsDispatched gets them, with the response's text,
//     the uuid of its first assistant message and its thinking time (upstream yields one assistant
//     message per content block, so these are read across all of them, as the router's transcript
//     reader does), and the decision for the next step starts while the tools run. Only a step with
//     tool calls gets there: the no-tool path returns earlier;
//   - once the tools are done, onToolResults gets their results, joined to the calls by
//     tool_use_id as upstream's tool-use summary joins them;
//   - where the next request is built, after the step's results and every attachment are in,
//     stepLine says whether the level changes. When it does, its effort line joins the tool-result
//     turn as a stored meta message (yielded, so the transcript keeps it and history stays
//     append-only, and pushed onto the step's results, so the next request carries it): a
//     tool-result-only turn takes no new per-message marker, the line makes it one that does.
//     It goes right after the end-turn message (upstream's own pattern, which it follows; from
//     2.1.337 upstream runs a main-agent hook between that and the checkpoint), whose deps
//     (the session's clock and uuids) the line takes too. The request builder can't add the
//     line: it runs after the messages are assembled, and nothing it adds is stored;
//   - at the dispatch and after the line, each change of level the router applied (the turn's
//     first request's, the line's, a re-sync) is yielded as a dim display-only row
//     (meow-router-rows.js takeRouterRows: none unless the mode is on and routerRows is on; that
//     module has no React or ink, so headless runs, which load the loop too, don't load the
//     renderer). Rows are
//     only yielded, never added to the step's results: system rows never reach the model. A
//     turn-start change on a step without tools shows in the footer and the spinner only.
// The turn controller (main-session.js, TurnController.run): the run declares its router turn
// before its model override (past the concurrency guard), and just before it hands the turn to
// _runImpl (past upstream's onBeforeQuery hook and the screen's refusal, so a turn that sends
// nothing starts no paid router turn), every main turn of an interactive session (upstream's
// isNonInteractive test; a headless or SDK run never starts one, so its requests never wait)
// configures the router and starts its turn (onUserTurn, which returns its token) with the turn's
// new messages,
// whether the user's own message is one (upstream's isHumanUserMessage), the level its requests
// will run at before routing (meow-router-ui.js turnLevel: upstream's resolution of the turn's
// effort over the session's) and its model. Where the turn is marked done, the router's turn ends
// (endTurn, by its token, so a cancelled run still unwinding never ends the next run's turn) with
// whether it was interrupted and the last reply in the transcript's snapshot.
// The display (meow-router-ui.js), at the anchors self-routing used:
//   - the footer (the prompt footer's effort notice, upstream's formatEffortLabel): while the main
//     session's last request ran at a level the router set, the notice reads `◉ xhigh →
//     ◐ medium (router)` (meow-router-ui.js writes it with \u escapes). Upstream builds the label twice, plain and with its
//     waits-for-the-next-message flag, and shows the second; the router's level is folded into
//     both before the notice's memo guard, which compares that text, so a change and its end each
//     show the notice anew, for upstream's 10 seconds as an /effort change does;
//   - the spinner (thinking-spinner.js): the main agent's spinner (upstream's own test) says ` with
//     medium effort (router)`, in place of the turn's and the sent effort. The level comes from a
//     store hook called on every render; the component is not memoised;
//   - the transcript (the system-message component, before its memo cache): rows of subtype
//     meow_router, and self-routing's old meow_route rows, are drawn dim, so a session resumed from
//     that period still shows them.
// The reset (upstream's cleanup after a compaction, which /clear runs too): for the main session
// it returns the router to its initial state (onReset).
// /route (meow-router-stats.js, commands/route-command.js) is registered the way patch 40
// registers /update, right after it in the command list and the interactive set, never hidden.
// Patches 65, 67 and 70, applied earlier, take /route as optional after /update.
// Every local the inserted code uses is captured from its own function's text; module-level names
// are checked to be bound at module level. The assert runs the effort code (patch 54's slice) with
// a stand-in router, and the wait, the usage, the loop's blocks, the turn's start and end, the
// footer's labels, the spinner's suffix and the reset with stand-ins, so it checks what the code
// does.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";
import { assertNotShadowed, effortSlice, runEffortSlice, standIns } from "./54-fork-effort.js";

const MARK = "// meowcode: effort router";

// ---- the engine -------------------------------------------------------------------------------
// (the per-turn timestamp, `? formatLocalDateTime(<now>, getSessionTimeZone())`: the clock read became
// a helper call in 2.1.337, `new Date()` before)
const engineFile = (tree) => fileWith(tree, "? formatLocalDateTime(", "meowcode-engine.js");
const engineImports = (file) => [
  `import { beforeRequest, levelForRequest, recordUsage } from "${specifier(file, "meow-router-session.js")}";`,
  `import { ensureRouterConfigured } from "${specifier(file, "meow-router-query.js")}";`,
  `import { foreignProviderOf } from "${specifier(file, "meow-models.js")}";`,
  `import { registryEntry } from "${specifier(file, "meow-models.js")}";`,
];
const ENGINE_NAMES = ["beforeRequest", "levelForRequest", "recordUsage", "ensureRouterConfigured", "hasMidConversationSystemBeta", "foreignProviderOf", "registryEntry"];

// In the request builder: its main-query test (`let isMainQuery = classify(options.querySource) ===
// "main" && !options.agentId;`), patch 54's own turn effort, the foreground main-session test, and
// where the request body's effort is read (its top-level effort, kept for the refusal fallback,
// then the last marker's: `let last = lastMarker(messages); hint = last.effort ?? null;`).
const MAIN_RE = (options) => new RegExp(`^ *let (\\w+) = ([\\w$]+)\\(${escapeRe(options)}\\.querySource\\) === "main" && !${escapeRe(options)}\\.agentId;\\n`, "m");
// (once applied, it also takes the router's level: `... ownTurnEffort(options.agentId) ?? meowRouter?.effort;`)
const OWN_RE = /^( *)let meowOwnEffort = (\w+) === undefined \? undefined : ownTurnEffort\((\w+)\.agentId\)(?: \?\? meowRouter\?\.effort)?;\n/m;
const FG_RE = (options) => new RegExp(`^ *let (\\w+) = ([\\w$]+)\\(${escapeRe(options)}\\.agentContext\\) && \\(${escapeRe(options)}\\.querySource\\.startsWith\\("repl_main_thread"\\) \\|\\| ${escapeRe(options)}\\.querySource === "sdk"\\);\\n`, "m");
const SENT_RE = /^( *)let (\w+) = \w+\.output_config\?\.effort;\n\1(\w+) = typeof \2 === "string" && isEffortLevel\(\2\) \? \2 : undefined;\n\1let (\w+) = \w+\(\w+\);\n\1(\w+) = \4\.effort \?\? null;\n/m;
const HELPERS = ["let meowCeiling = () => ", "let meowResolveOwn = (meowTurnEffort) => ", "let meowLevelOf = (meowResolved) => ", "let meowPerMessage = () => "];
// The body model the builder normalizes the request's messages for, after the effort code: `let
// normalizationContext = { model: options.model, bodyModel: <its model facts>, ...`. Upstream's
// normalizer keeps a system reminder as its own block only with mid-conversation system messages
// (hasMidConversationSystemBeta of that body model); without them it may fold the effort line into
// the tool result, which then takes no new per-message marker.
const NORMALIZE_RE = (options) => new RegExp(`^( *)let \\w+ = \\{\\n\\1  model: ${escapeRe(options)}\\.model,\\n\\1  bodyModel: (\\w+),\\n`, "m");

// module-level names (imports, classes, functions) only; every local is captured
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);

// how many times `name` is called in `text`
const callCount = (text, name) => (text.match(new RegExp(`(?<![\\w$.])${escapeRe(name)}\\(`, "g")) ?? []).length;

// [start, end) of the top-level function around `at`
function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}

// The inserted code, from the locals it was found with, so apply writes it and assert checks it
// exactly. `wait` goes just before the slice starts (its own indentation), `router` just before
// patch 54's own turn effort, `ran` just after the body's effort is read.
const WAIT_MARK = `${MARK}: a main request waits for the turn-start decision`;
const waitBlock = (i, isMain) => `${i}${WAIT_MARK} (mode on, the turn's
${i}// first request only). It is async, so it stays out of the effort code below, which runs synchronously.
${i}if (${isMain}) {
${i}  try {
${i}    ensureRouterConfigured();
${i}    await beforeRequest();
${i}  } catch {}
${i}}
`;
// The perMessage gate keys the registry on `${options}.model` where patch 54 keys on the body model; the two differ only on the fallback-credit mint path, which never applies to a registry id.
const routerBlock = (i, fg, perTurn, options, wrap, midConv) => `${i}${MARK} (meow-router-session.js): a foreground main request hands the router the level the
${i}// user's setting resolves to for it (its per-turn effort), whether it can carry the marker and the effort
${i}// line (the per-message beta, and mid-conversation system messages for the body model its messages are
${i}// normalized for: without them upstream folds the line into the tool result; for a registry id, its
${i}// registry entry's effortPerRequest, as its level goes top-level only), how it would resolve
${i}// another level, the model's ceiling, the permission layer's turn effort (a cap) and a hook's (a hold);
${i}// the level the router returns is its own turn effort, below
${i}let meowRouter = ${fg} ? levelForRequest({
${i}  model: ${options}.model,
${i}  baseline: ${perTurn},
${i}  perMessage: foreignProviderOf(${options}.model) ? registryEntry(${options}.model)?.effortPerRequest === true : meowPerMessage() && ${wrap}(() => hasMidConversationSystemBeta(${midConv})),
${i}  levelFor: (meowLevel) => ${perTurn} === undefined ? undefined : meowLevelOf(meowResolveOwn(meowLevel)),
${i}  ceiling: meowCeiling(),
${i}  turnEffort: ${options}.turnEffort,
${i}  hookEffort: ${options}.hookEffortValue,
${i}  querySource: ${options}.querySource,
${i}  credentials: ${options}.credentials
${i}}) : undefined;
`;
const ownLine = (own) => `${own.slice(0, -2)} ?? meowRouter?.effort;\n`; // own ends in ";\n"
const ranBlock = (i, hint, refused) => `${i}${MARK}: the level this request goes out at, its last marker's, else its top-level effort
${i}meowRouter?.ran(${hint} ?? ${refused});
`;

// Everything the engine part needs, found in the request builder of an engine with patch 54's
// block (and, once applied, this patch's code) in it.
function locate(text, file) {
  const slice = effortSlice(text, file);
  const n = slice.names;
  const sliceAt = text.indexOf(slice.code);
  if (sliceAt < 0 || text.indexOf(slice.code, sliceAt + 1) >= 0) throw new AnchorMissing(`${file}: the request's effort code (patch 54's slice) is not found exactly once`);
  const [a, b] = enclosing(text, sliceAt, file, "the request's effort code");
  const body = text.slice(a, b);
  const start = sliceAt - a; // where the slice starts in the builder: `let carriedEffort = `
  const main = MAIN_RE(n.options).exec(body);
  if (!main || main.index > start) throw new AnchorMissing(`${file}: the request builder's main-query test (let isMainQuery = classify(${n.options}.querySource) === "main" && !${n.options}.agentId;) before its effort code`);
  const own = OWN_RE.exec(body);
  if (!own || own.index < start) throw new AnchorMissing(`${file}: patch 54's own turn effort (let meowOwnEffort = ... ownTurnEffort(...)) in the effort code`);
  const [ownText, i, perTurn, options] = own;
  if (perTurn !== n.perTurn || options !== n.options) throw new AnchorMissing(`${file}: patch 54's own turn effort reads ${perTurn} and ${options}, not the request's ${n.perTurn} and ${n.options}`);
  const fg = FG_RE(options).exec(body);
  if (!fg || fg.index < start || fg.index > own.index) throw new AnchorMissing(`${file}: the foreground main-session test (agentContext && querySource "repl_main_thread" | "sdk") in the effort code, before the own turn effort`);
  for (const h of HELPERS) {
    const at = body.lastIndexOf(`${i}${h}`, own.index);
    if (at < start) throw new AnchorMissing(`${file}: patch 54's ${h.trim()} in the effort code, before the own turn effort`);
  }
  const sent = SENT_RE.exec(body);
  if (!sent || sent.index < own.index) throw new AnchorMissing(`${file}: where the request body's effort is read (let effort = body.output_config?.effort; ... hint = last.effort ?? null;), after the effort code`);
  const [sentText, si, , refused, , hint] = sent;
  const norm = NORMALIZE_RE(options).exec(body);
  if (!norm || norm.index < own.index) throw new AnchorMissing(`${file}: the body model the request's messages are normalized for (let normalizationContext = { model: ${options}.model, bodyModel: ..., ...), after the effort code`);
  const midConv = norm[2];
  if (!new RegExp(`^ *let ${escapeRe(midConv)} = `, "m").test(body.slice(0, start))) throw new AnchorMissing(`${file}: the normalized body model (${midConv}) is not declared in the request builder before its effort code`);
  const decl = /^( *)/.exec(body.slice(start))[1];
  return { a, b, body, start, n, slice, isMain: main[1], classify: main[2], own, ownText, i, perTurn, options, fg: fg[1], isMainContext: fg[2], sent, sentText, si, refused, hint, decl, midConv };
}

// The request builder's locals the router's code reads that patch 54's slice names don't cover: the
// body model its messages are normalized for (`midConv`), so tests can run the slice with it.
export function routerLocals(text, file = "meowcode-engine.js") {
  return { midConv: locate(text, file).midConv };
}

function patchEngine(tree) {
  const file = engineFile(tree);
  const text = tree.read(file);
  if (!text.includes(WAIT_MARK)) {
    const at = locate(text, file);
    const { body, start, own, ownText, sent, sentText } = at;
    // from the end back, so each position still holds
    let out = body.slice(0, sent.index + sentText.length) + ranBlock(at.si, at.hint, at.refused) + body.slice(sent.index + sentText.length);
    out = out.slice(0, own.index) + routerBlock(at.i, at.fg, at.perTurn, at.options, at.n.wrap, at.midConv) + ownLine(ownText) + out.slice(own.index + ownText.length);
    out = out.slice(0, start) + waitBlock(at.decl, at.isMain) + out.slice(start);
    tree.write(file, text.slice(0, at.a) + out + text.slice(at.b));
  }
  for (const s of engineImports(file)) ensureImport(tree, file, s);
}

// ---- the main request's usage (engine) ----------------------------------------------------------
const SUCCESS = 'logEvent("tengu_api_success", {';
// In logApiSuccess: its main-loop test, `let isMainLoopQuery = isTrackedMainThreadSource(querySource,
// isMainAgentContext(agentContext));` (the request builder's own foreground main-session test), then
// the session totals take the request's usage: `recordApiUsageTotals(usage, isMainLoopQuery);`.
const MAIN_LOOP_RE = /^ *let (\w+) = isTrackedMainThreadSource\(\w+, [^\n]*\);\n/m;
const TOTALS_RE = (isMain) => new RegExp(`^( *)recordApiUsageTotals\\((\\w+), ${escapeRe(isMain)}\\);\\n`, "m");
const PARAM_RE = (key) => new RegExp(`^ *${key}(?:: (\\w+))?,?\\n`, "m"); // a shorthand key binds its own name
const USAGE_MARK = `${MARK}: the main request's usage`;
const usageBlock = (i, n) => `${i}${USAGE_MARK} (meow-router-session.js), for its step's record: the main loop's own
${i}// requests only (the ones the request builder hands the router), as the API reports it
${i}if (${n.isMainLoop}) {
${i}  try {
${i}    recordUsage({ usage: ${n.usage}, costUsd: ${n.cost}, requestId: ${n.requestId}, ms: ${n.ms}, ttftMs: ${n.ttftMs} });
${i}  } catch {}
${i}}
`;

// The one function that logs a request's success with the main-loop test, its parameters'
// bindings, and where the session totals take the usage.
function locateUsage(text, file) {
  const hits = [];
  for (let at = text.indexOf(SUCCESS); at >= 0; at = text.indexOf(SUCCESS, at + 1)) {
    const [a, b] = enclosing(text, at, file, "a request's success");
    if (!hits.some((h) => h[0] === a) && MAIN_LOOP_RE.test(text.slice(a, b))) hits.push([a, b]);
  }
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} functions log a request's success with the main-loop test (let isMainLoopQuery = isTrackedMainThreadSource(...))`);
  const [a, b] = hits[0];
  const fn = text.slice(a, b);
  const params = fn.slice(0, fn.indexOf(") {\n"));
  const main = MAIN_LOOP_RE.exec(fn);
  const totals = TOTALS_RE(main[1]).exec(fn);
  if (!totals || totals.index < main.index) throw new AnchorMissing(`${file}: logApiSuccess: the session totals (recordApiUsageTotals(usage, ${main[1]})) after its main-loop test`);
  const bind = (key) => {
    const m = PARAM_RE(key).exec(params);
    if (!m) throw new AnchorMissing(`${file}: logApiSuccess takes no ${key}`);
    return m[1] ?? key;
  };
  const names = {
    isMainLoop: main[1],
    usage: bind("usage"),
    cost: bind("costUSD"),
    requestId: bind("requestId"),
    ms: bind("durationMs"),
    ttftMs: bind("ttftMs"),
    querySource: bind("querySource"),
    agentContext: bind("agentContext"),
  };
  if (totals[2] !== names.usage) throw new AnchorMissing(`${file}: logApiSuccess: the session totals take ${totals[2]}, not the request's usage (${names.usage})`);
  return { a, b, fn, totals, i: totals[1], names, mainTest: main[0].trim() };
}

function patchUsage(tree) {
  const file = engineFile(tree);
  const text = tree.read(file);
  if (!text.includes(USAGE_MARK)) {
    const at = locateUsage(text, file);
    const pos = at.a + at.totals.index;
    tree.write(file, text.slice(0, pos) + usageBlock(at.i, at.names) + text.slice(pos));
  }
}

// The usage block as the engine holds it, just before the session totals, with the names it reads
// and logApiSuccess's own main-loop test (`mainTest`, a statement that declares names.isMainLoop
// from names.querySource and names.agentContext), so tests can run upstream's test and the block.
export function usageCode(text, file = "meowcode-engine.js") {
  const at = locateUsage(text, file);
  const code = usageBlock(at.i, at.names);
  if (at.fn.slice(at.totals.index - code.length, at.totals.index) !== code) throw new AnchorMissing(`${file}: logApiSuccess does not hand a main-loop request's usage to the router (recordUsage) just before the session totals`);
  return { code, names: at.names, mainTest: at.mainTest };
}

// ---- the query loop ------------------------------------------------------------------------------
const LOOP_HINT = "agent/messaging/queued-prompt-host-hooks.js";
const loopFile = (tree) => fileWith(tree, 'markQueryCheckpoint("query_recursive_call");', LOOP_HINT);
const loopImports = (file) => [
  `import { onToolCallsDispatched, onToolResults, stepLine } from "${specifier(file, "meow-router-session.js")}";`,
  `import { takeRouterRows } from "${specifier(file, "meow-router-rows.js")}";`,
];
const LOOP_CALLS = ["onToolCallsDispatched", "onToolResults", "stepLine"];
const LOOP_NAMES = [...LOOP_CALLS, "takeRouterRows", "createUserMessage"];
const ROWS_NOTE = "// meowcode: effort router (meow-router-rows.js)";
// In prepareQueryTurn (the function around the next request's checkpoint), before its loop:
// `let isMainQuery = querySource.startsWith("repl_main_thread") || querySource === "sdk";` and the
// main-thread test, `let isMainThreadQuery = isMainQuery && !options.toolUseContext.agentId;`.
const MAIN_QUERY_RE = /^ *let (\w+) = (\w+)\.startsWith\("repl_main_thread"\) \|\| \2 === "sdk";\n/m;
const MAIN_THREAD_RE = (isMain, options) => new RegExp(`^ *let (\\w+) = ${escapeRe(isMain)} && !${escapeRe(options)}\\.toolUseContext\\.agentId;\\n`, "gm");
// In the loop (the nested generator holding the step's checkpoints), in this order:
//   - the step's lists: `let { assistantMessages, toolResults, toolUseBlocks } = queryState;`;
//   - where the step's remaining tool results are collected, once the response has streamed:
//     `let remainingResults = queryState.streamingToolExecutor.getRemainingResults();`;
//   - `markQueryCheckpoint("query_tool_execution_end");`, once the tools are done, and after it the
//     main thread's own bookkeeping, skipped once the turn was aborted: `if (isMainThreadQuery &&
//     !toolUseContext.abortController.signal.aborted) { ...(); }`;
//   - the end-turn message, made with the loop's deps (`let endTurnMessage = mcpEndTurnOverride({
//     ..., deps: modelCallContext, makeUserMessage: createUserMessage });`) and added last:
//     `if (endTurnMessage) { yield endTurnMessage; toolResults.push(endTurnMessage); }`, then
//     `markQueryCheckpoint("query_recursive_call");`, then the next request's messages,
//     `messages: [...messagesSinceCompact, ...assistantMessages, ...toolResults],`.
const LISTS_RE = (state) => new RegExp(`^ *let \\{\\n((?: *[\\w$]+(?:: [\\w$]+)?,?\\n)+) *\\} = ${escapeRe(state)};\\n`, "m");
const DISPATCH_RE = /^( *)let \w+ = (\w+)\.streamingToolExecutor\.getRemainingResults\(\);\n/gm;
const RESULTS_RE = /^( *)markQueryCheckpoint\("query_tool_execution_end"\);\n/gm;
const LINE_RE = /^( *)markQueryCheckpoint\("query_recursive_call"\);\n/gm;
const END_RE = /^( *)let (\w+) = [\w$]+\(\{\n(?:\1  [^\n]*\n)*?\1  deps: (\w+),\n\1  makeUserMessage: createUserMessage\n\1\}\);\n/gm;
const PUSH_RE = (end) => new RegExp(`^( *)if \\(${escapeRe(end)}\\) \\{\\n\\1  yield ${escapeRe(end)};\\n\\1  (\\w+)\\.push\\(${escapeRe(end)}\\);\\n\\1\\}\\n`, "gm");
const NEXT_RE = /^ *messages: \[\.\.\.\w+, \.\.\.(\w+), \.\.\.(\w+)\],\n/m;
const ABORT_RE = (isMain) => new RegExp(`^( *)if \\(${escapeRe(isMain)} && !(\\w+)\\.abortController\\.signal\\.aborted\\) \\{\\n\\1  [\\w$]+\\(\\);\\n\\1\\}\\n`, "gm");

// The inserted code, from the names it was found with: `dispatch` goes just before the remaining
// results are collected, `results` just after the tools' checkpoint, `line` just before the next
// request's checkpoint (after the end-turn message). Each is the main thread's only.
const dispatchBlock = (i, n) => `${i}${MARK} (meow-router-session.js): the step's tool calls are all known once its
${i}// response has streamed. Upstream yields one assistant message per content block, so the response's
${i}// text, first uuid and thinking time are read across them. The decision for the next step starts now
${i}// and runs while the tools do.
${i}if (${n.isMainThread}) {
${i}  try {
${i}    let meowReply = ${n.assistantMessages}.filter((meowMessage) => meowMessage.type === "assistant" && !meowMessage.isApiErrorMessage);
${i}    onToolCallsDispatched({
${i}      assistantText: meowReply.flatMap((meowMessage) => meowMessage.message.content),
${i}      toolUses: ${n.toolUseBlocks},
${i}      messageUuid: meowReply[0]?.uuid,
${i}      thinkingMs: meowReply.reduce((meowMs, meowMessage) => typeof meowMessage.thinkingDurationMs === "number" ? (meowMs ?? 0) + meowMessage.thinkingDurationMs : meowMs, undefined)
${i}    });
${i}  } catch {}
${i}  ${ROWS_NOTE}: the turn's first level, or a re-sync, as display-only rows:
${i}  // yielded for the transcript, never added to the step's results, so they never reach the model
${i}  yield* takeRouterRows();
${i}}
`;
const resultsBlock = (i, n) => `${i}${MARK} (meow-router-session.js): the step's tool results, joined to its calls by
${i}// tool_use_id as upstream's tool-use summary joins them, each with the denial or cancellation upstream
${i}// marks its message with (toolDenialKind). None once the turn was aborted, as upstream's own bookkeeping
${i}// here skips it: cancelled tools are no outcome.
${i}if (${n.isMainThread} && !${n.context}.abortController.signal.aborted) {
${i}  try {
${i}    let meowBlocks = ${n.toolResults}.flatMap((meowMessage) => meowMessage.type === "user" && Array.isArray(meowMessage.message.content) ? meowMessage.message.content.filter((meowBlock) => meowBlock?.type === "tool_result").map((meowBlock) => ({ meowBlock, meowDenial: meowMessage.toolDenialKind })) : []);
${i}    onToolResults({
${i}      results: ${n.toolUseBlocks}.flatMap((meowToolUse) => {
${i}        let meowResult = meowBlocks.find(({ meowBlock }) => meowBlock.tool_use_id === meowToolUse.id);
${i}        return meowResult ? [{ tool_use_id: meowToolUse.id, name: meowToolUse.name, content: meowResult.meowBlock.content, is_error: meowResult.meowBlock.is_error, toolDenialKind: meowResult.meowDenial }] : [];
${i}      })
${i}    });
${i}  } catch {}
${i}}
`;
const lineBlock = (i, n) => `${i}${MARK} (meow-router-session.js): the next request is built from here. When the router
${i}// changes the level mid-loop, its effort line joins the tool-result turn as a stored meta message, so
${i}// the per-message marker applies to the very next reply, which runs at exactly the level it names.
${i}if (${n.isMainThread}) {
${i}  let meowLine;
${i}  try {
${i}    let meowText = stepLine();
${i}    meowLine = meowText ? createUserMessage({
${i}      content: meowText,
${i}      isMeta: true,
${i}      turnCompanion: true,
${i}      now: ${n.deps}.now,
${i}      uuidFn: ${n.deps}.uuid
${i}    }) : undefined;
${i}  } catch {}
${i}  if (meowLine) {
${i}    yield meowLine;
${i}    ${n.toolResults}.push(meowLine);
${i}  }
${i}  ${ROWS_NOTE}: the line's change as a display-only row, yielded only, as at the dispatch
${i}  yield* takeRouterRows();
${i}}
`;

const allMatches = (re, text, from = 0, to = text.length) => [...text.slice(from, to).matchAll(re)].map((m) => Object.assign(m, { index: m.index + from }));

// Everything the loop part needs, found in prepareQueryTurn with or without this patch's code in
// it. Positions are in `fn` (the function's text, from `a` to `b` in the file).
function locateLoop(text, file) {
  const lines = allMatches(LINE_RE, text);
  if (lines.length !== 1) throw new AnchorMissing(`${file}: ${lines.length} of the next request's checkpoint (markQueryCheckpoint("query_recursive_call");)`);
  const [a, b] = enclosing(text, lines[0].index, file, "the next request's checkpoint");
  const fn = text.slice(a, b);
  const options = /^async function\* [\w$]+\((\w+)[,)]/.exec(fn)?.[1];
  if (!options) throw new AnchorMissing(`${file}: the query loop's function (async function* prepareQueryTurn(options, ...)) around the next request's checkpoint`);
  const line = { at: lines[0].index - a, i: lines[0][1] };
  // the loop: the nested generator that holds the checkpoint
  const start = fn.lastIndexOf("\n  async function* ", line.at) + 1;
  const end = fn.indexOf("\n  }\n", line.at);
  if (start <= 0 || end < 0) throw new AnchorMissing(`${file}: the query loop (a generator nested in prepareQueryTurn) around the next request's checkpoint`);
  const one = (re, what) => {
    const got = allMatches(re, fn, start, end);
    if (got.length !== 1) throw new AnchorMissing(`${file}: ${got.length} of ${what} in the query loop`);
    return got[0];
  };
  const dispatch = one(DISPATCH_RE, "where the step's remaining tool results are collected (let remainingResults = queryState.streamingToolExecutor.getRemainingResults();)");
  const results = one(RESULTS_RE, 'the tools\' checkpoint (markQueryCheckpoint("query_tool_execution_end");)');
  if (!(dispatch.index < results.index && results.index < line.at)) throw new AnchorMissing(`${file}: the query loop collects the tools' results, ends them and builds the next request in another order`);
  const state = dispatch[2];
  const lists = LISTS_RE(state).exec(fn.slice(start, dispatch.index));
  if (!lists) throw new AnchorMissing(`${file}: the step's lists (let { assistantMessages, toolResults, toolUseBlocks } = ${state};) before its tools' results are collected`);
  const local = {};
  for (const entry of lists[1].split("\n").map((l) => l.trim().replace(/,$/, "")).filter(Boolean)) {
    const [prop, name = prop] = entry.split(": ");
    local[prop] = name;
  }
  for (const prop of ["assistantMessages", "toolResults", "toolUseBlocks"]) if (!local[prop]) throw new AnchorMissing(`${file}: the step's lists (${state}) have no ${prop}`);
  const endTurn = allMatches(END_RE, fn, results.index, line.at).at(-1);
  if (!endTurn) throw new AnchorMissing(`${file}: the end-turn message (let endTurnMessage = ...({ ..., deps, makeUserMessage: createUserMessage })) before the next request's checkpoint`);
  const push = allMatches(PUSH_RE(endTurn[2]), fn, endTurn.index, line.at).at(-1);
  if (!push || push[1] !== line.i) throw new AnchorMissing(`${file}: the end-turn message is not added to the step's results (if (${endTurn[2]}) { yield ...; results.push(...); }) just before the next request's checkpoint`);
  const next = NEXT_RE.exec(fn.slice(line.at, end));
  if (!next) throw new AnchorMissing(`${file}: the next request's messages (messages: [...since, ...assistantMessages, ...toolResults]) after its checkpoint`);
  if (push[2] !== local.toolResults || next[2] !== local.toolResults || next[1] !== local.assistantMessages) throw new AnchorMissing(`${file}: the next request is not built from the step's lists (${local.assistantMessages}, ${local.toolResults})`);
  const mq = MAIN_QUERY_RE.exec(fn.slice(0, start));
  if (!mq) throw new AnchorMissing(`${file}: prepareQueryTurn's main-query test (let isMainQuery = querySource.startsWith("repl_main_thread") || querySource === "sdk";) before its loop`);
  const mt = allMatches(MAIN_THREAD_RE(mq[1], options), fn, 0, start).at(-1);
  if (!mt) throw new AnchorMissing(`${file}: prepareQueryTurn's main-thread test (let isMainThreadQuery = ${mq[1]} && !${options}.toolUseContext.agentId;) before its loop`);
  // the abort test of the main thread's own bookkeeping just after the tools' checkpoint (after
  // this patch's results block, once applied)
  const abort = allMatches(ABORT_RE(mt[1]), fn, results.index, line.at)[0];
  if (!abort) throw new AnchorMissing(`${file}: the main thread's bookkeeping after the tools' checkpoint (if (${mt[1]} && !context.abortController.signal.aborted) { ...(); })`);
  const names = {
    isMainThread: mt[1],
    assistantMessages: local.assistantMessages,
    toolUseBlocks: local.toolUseBlocks,
    toolResults: local.toolResults,
    deps: endTurn[3],
    context: abort[2],
    options,
    querySource: mq[2],
  };
  if (new RegExp(`^ *(?:let|const|var) ${escapeRe(names.isMainThread)}\\b`, "m").test(fn.slice(start, end))) throw new AnchorMissing(`${file}: the query loop declares its own ${names.isMainThread}`);
  return {
    a,
    b,
    fn,
    names,
    dispatch: { at: dispatch.index, i: dispatch[1] },
    results: { at: results.index + results[0].length, i: results[1] },
    line: { at: line.at, i: line.i, after: push.index + push[0].length },
    mainQueryTest: mq[0].trim(),
    mainThreadTest: mt[0].trim(),
  };
}

function patchLoop(tree) {
  const file = loopFile(tree);
  const text = tree.read(file);
  if (!text.includes(MARK)) {
    const at = locateLoop(text, file);
    const n = at.names;
    // from the end back, so each position still holds
    let out = at.fn;
    out = out.slice(0, at.line.after) + lineBlock(at.line.i, n) + out.slice(at.line.after);
    out = out.slice(0, at.results.at) + resultsBlock(at.results.i, n) + out.slice(at.results.at);
    out = out.slice(0, at.dispatch.at) + dispatchBlock(at.dispatch.i, n) + out.slice(at.dispatch.at);
    tree.write(file, text.slice(0, at.a) + out + text.slice(at.b));
  }
  for (const s of loopImports(file)) ensureImport(tree, file, s);
}

// The loop's three blocks as the tree holds them at their anchors, with the names they read and
// prepareQueryTurn's own main-query and main-thread tests (statements declaring names.isMainThread
// from names.querySource and names.options), so tests can run upstream's tests and the blocks.
export function loopCode(text, file = LOOP_HINT) {
  const at = locateLoop(text, file);
  const { fn, names: n } = at;
  const dispatch = dispatchBlock(at.dispatch.i, n);
  const results = resultsBlock(at.results.i, n);
  const line = lineBlock(at.line.i, n);
  if (fn.slice(at.dispatch.at - dispatch.length, at.dispatch.at) !== dispatch) throw new AnchorMissing(`${file}: the step's tool calls do not reach the router (onToolCallsDispatched) just before its remaining tool results are collected`);
  if (!fn.startsWith(results, at.results.at)) throw new AnchorMissing(`${file}: the step's tool results do not reach the router (onToolResults) just after the tools' checkpoint`);
  if (!fn.startsWith(line, at.line.after)) throw new AnchorMissing(`${file}: the router's effort line (stepLine) does not join the step's results right after the end-turn message, before the next request's checkpoint`);
  return { dispatch, results, line, names: n, mainQueryTest: at.mainQueryTest, mainThreadTest: at.mainThreadTest };
}

// Runs a block with `scope` (a plain object) for the names it reads; every other name is a global.
// A block of the loop runs as the loop does, in an async generator, and this resolves to what it
// yielded; the usage block runs in a plain function, as logApiSuccess does.
const AsyncGeneratorFunction = (async function* () {}).constructor;
export async function runLoopBlock(code, scope) {
  const out = [];
  for await (const message of new AsyncGeneratorFunction("scope", `with (scope) {\n${code}\n}`)(scope)) out.push(message);
  return out;
}
function runBlock(code, scope) {
  new Function("scope", `with (scope) {\n${code}\n}`)(scope);
}

// ---- what the code does, run --------------------------------------------------------------------
const AsyncFunction = (async () => {}).constructor;

// The wait block, run with stand-ins: a main request configures the router, then waits for
// beforeRequest before going on; another request does neither; nothing the router does throws
// into the request.
async function checkWait(block, isMain, file) {
  const fail = (what) => {
    throw new AnchorMissing(`${file}: the router's wait, run: ${what}`);
  };
  const run = async (main, { ensure = () => {}, before } = {}) => {
    const order = [];
    let release;
    const gate = new Promise((r) => (release = r));
    const scope = {
      [isMain]: main,
      ensureRouterConfigured: () => (order.push("ensure"), ensure()),
      beforeRequest: before ?? (() => (order.push("before"), gate)),
    };
    let done = false;
    let threw = null;
    const ran = new AsyncFunction("scope", `with (scope) {\n${block}\n}`)(scope).then(
      () => (done = true),
      (e) => (threw = e),
    );
    for (let k = 0; k < 5; k++) await null;
    const early = done;
    release();
    await ran;
    return { order, early, done, threw };
  };
  const main = await run(true);
  if (main.order.join() !== "ensure,before" || main.early || !main.done) fail(`a main request configures the router and waits for beforeRequest (got ${JSON.stringify(main)})`);
  const other = await run(false);
  if (other.order.length || !other.done) fail(`another request neither configures nor waits (got ${JSON.stringify(other)})`);
  const thrown = await run(true, { ensure: () => { throw new Error("x"); } });
  if (thrown.threw || !thrown.done) fail("a router that throws fails the request");
  const rejected = await run(true, { before: () => Promise.reject(new Error("x")) });
  if (rejected.threw || !rejected.done) fail("a wait that rejects fails the request");
}

// The effort code, run (patch 54's slice, with stand-ins for upstream's effort functions and the
// router): a main interactive request hands the router its baseline, marker, caps and hold facts,
// and applies the level it returns as its turn effort (in the marker only); it can carry the marker
// only with mid-conversation system messages for the body model it is normalized for; an agent's
// request never asks.
function checkRouterSlice(etext, file, isMainContext, midConv) {
  const slice = effortSlice(etext, file);
  const n = slice.names;
  const BETA = { header: "per-message-effort" };
  const CREDENTIALS = { accessToken: "t" };
  const FACTS = { model: "m", capabilities: {} }; // the normalized body model
  // `model` "r" and "s" are registry ids, whose entries take effort per request ("r") or not ("s");
  // any other is native
  const ENTRIES = { r: { provider: "fake", effortPerRequest: true }, s: { provider: "openai", effortPerRequest: false } };
  const run = ({ main = true, source = "repl_main_thread", level, thinking = { type: "adaptive" }, hook, turnEffort, perMessage = true, midConversation = true, model = "m" }) => {
    const calls = [];
    const asked = [];
    const router = { effort: level, ran() {} };
    let r;
    try {
      r = runEffortSlice(slice, standIns({
        [n.options]: { model, effortValue: "high", turnEffort, hookEffortValue: hook, agentId: main ? undefined : "a1", querySource: main ? source : "agent:custom", agentContext: { agentType: main ? "main" : "subagent" }, credentials: CREDENTIALS },
        [isMainContext]: (c) => c.agentType === "main",
        [n.thinking]: thinking, [n.betas]: perMessage ? [BETA] : [], [n.beta]: BETA, [n.model]: model, [n.bodyModel]: model, [midConv]: FACTS,
        [n.wrap]: (f) => f(), [n.cap]: (l) => l,
        resolveEffortLevel: (m, value, o = {}) => o.hookEffortValue ?? o.turnEffort ?? value,
        supportsEffort: () => true, normalizeEffortLevel: (l) => l, supportsPerTurnEffort: () => true, resolveModelIdentity: (m) => m,
        hasMidConversationSystemBeta: (m) => (asked.push(m), midConversation),
        ownTurnEffort: () => undefined,
        foreignProviderOf: (m) => ENTRIES[m]?.provider ?? null,
        registryEntry: (m) => ENTRIES[m],
        levelForRequest: (req) => (calls.push(req), router),
      }), ["meowRouter"]);
    } catch (e) {
      throw new AnchorMissing(`${file}: the router's level, run: the effort code throws (${e?.message ?? e})`);
    }
    return { ...r, calls, router, asked };
  };
  const fail = (what, got) => {
    throw new AnchorMissing(`${file}: the router's level, run: ${what} (got ${JSON.stringify(got)})`);
  };
  const KEYS = ["baseline", "ceiling", "credentials", "hookEffort", "levelFor", "model", "perMessage", "querySource", "turnEffort"];
  const routed = run({ level: "low" });
  const req = routed.calls[0];
  if (routed.calls.length !== 1 || Object.keys(req).sort().join() !== KEYS.join()) fail(`a main request asks the router once, with ${KEYS.join(", ")}`, routed.calls.map((c) => Object.keys(c)));
  if (req.baseline !== "high" || req.perMessage !== true || req.model !== "m" || req.querySource !== "repl_main_thread" || req.credentials !== CREDENTIALS || req.hookEffort !== undefined || req.turnEffort !== undefined) fail("a main request reports its baseline, its marker, its model, its query source and its credentials", req);
  if (req.levelFor("medium") !== "medium") fail("levelFor resolves another level as the request resolves its own", req.levelFor("medium"));
  if (routed.perTurn !== "low" || routed.resolved !== "high" || routed.normalized !== "high") fail("the router's level is the main request's turn effort, in the marker only", routed);
  if (routed.meowRouter !== routed.router) fail("the request keeps the router's answer to report the level it ran at", routed.meowRouter);
  const capped = run({ level: undefined, turnEffort: "medium" });
  if (capped.calls[0]?.turnEffort !== "medium" || capped.calls[0].baseline !== "medium" || capped.perTurn !== "medium") fail("the permission layer's turn effort reaches the router as its cap, and the request keeps its own level", capped.calls[0]);
  const hooked = run({ level: undefined, hook: "xhigh" });
  if (hooked.calls[0]?.hookEffort !== "xhigh" || hooked.calls[0].levelFor("low") !== "xhigh" || hooked.perTurn !== "xhigh") fail("a hook's effort reaches the router as a hold and ranks above any level", hooked.calls[0]);
  const plain = run({ level: undefined, perMessage: false });
  if (plain.calls[0]?.perMessage !== false || plain.perTurn !== "high" || plain.resolved !== "high") fail("a request that can't carry the marker says so, and keeps its level when the router stands down", plain.calls[0]);
  if (routed.asked.length < 1 || routed.asked.some((m) => m !== FACTS)) fail("whether the line keeps its own block is asked of the body model the request's messages are normalized for", routed.asked);
  const folded = run({ level: undefined, midConversation: false });
  if (folded.calls[0]?.perMessage !== false || folded.perTurn !== "high" || folded.resolved !== "high") fail("without mid-conversation system messages a request can't carry the effort line, so it says it can't carry the marker", folded.calls[0]);
  const sdk = run({ level: undefined, source: "sdk" });
  if (sdk.calls[0]?.querySource !== "sdk" || sdk.perTurn !== "high") fail("an sdk request tells the router its source (the router then stands aside)", sdk.calls[0]);
  const agent = run({ main: false, level: "low" });
  if (agent.calls.length !== 0 || agent.perTurn !== "high" || agent.meowRouter !== undefined) fail("an agent's request never asks the router", agent);
  // a registry id: its entry's effortPerRequest, whatever the beta and mid-conversation system
  // messages say, and the level it routes goes top-level (never in the marker)
  for (const [model, want] of [["r", true], ["s", false]]) {
    for (const [perMessage, midConversation] of [[true, true], [false, false]]) {
      const reg = run({ model, level: "low", perMessage, midConversation });
      if (reg.calls[0]?.perMessage !== want || reg.calls[0].model !== model) fail(`a registry id ${want ? "whose provider keeps its cache across an effort change can" : "whose provider doesn't keep its cache across an effort change can't"} carry the level, whatever the beta says`, reg.calls[0]);
      if (reg.perTurn !== "low" || reg.resolved !== "low" || reg.normalized !== "low") fail("a registry id's level goes top-level, never in the marker alone", reg);
      if (reg.asked.length !== 0) fail("a registry id is not asked about mid-conversation system messages", reg.asked);
    }
  }
  const off = run({ level: undefined, thinking: { type: "disabled", mechanical: true } });
  if (off.calls[0]?.baseline !== undefined || off.calls[0].levelFor("low") !== undefined || off.perTurn !== undefined) fail("with thinking off there is no level to route", off.calls[0]);
}

// The usage block, run with stand-ins: a main-loop request hands recordUsage its usage, cost,
// request id, duration and time to first token under the router's names; another request hands it
// nothing; a router that throws never fails the request's bookkeeping.
function checkUsage(code, n, file) {
  const fail = (what, got) => {
    throw new AnchorMissing(`${file}: the router's usage, run: ${what} (got ${JSON.stringify(got)})`);
  };
  const USAGE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
  const run = (main, recordUsage) => {
    const calls = [];
    let threw = null;
    try {
      runBlock(code, { [n.isMainLoop]: main, [n.usage]: USAGE, [n.cost]: 0.25, [n.requestId]: "req_1", [n.ms]: 1800, [n.ttftMs]: 400, recordUsage: (args) => (calls.push(args), recordUsage?.()) });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { calls, threw };
  };
  const main = run(true);
  const args = main.calls[0];
  if (main.threw || main.calls.length !== 1 || Object.keys(args).sort().join() !== "costUsd,ms,requestId,ttftMs,usage") fail("a main-loop request reports once, with usage, costUsd, requestId, ms and ttftMs", main);
  if (args.usage !== USAGE || args.costUsd !== 0.25 || args.requestId !== "req_1" || args.ms !== 1800 || args.ttftMs !== 400) fail("the usage as the API reports it, the cost, the request id, the duration and the time to first token", args);
  const other = run(false);
  if (other.calls.length || other.threw) fail("another request reports nothing", other);
  const thrown = run(true, () => {
    throw new Error("x");
  });
  if (thrown.threw) fail("a router that throws fails the request", thrown);
}

// The loop's blocks, run with stand-ins.
function loopFail(file, part) {
  return (what, got) => {
    throw new AnchorMissing(`${file}: the router's ${part}, run: ${what}${got === undefined ? "" : ` (got ${JSON.stringify(got)})`}`);
  };
}

// The dispatch: a main-thread step hands onToolCallsDispatched all its tool calls once, with the
// response's text, the uuid of its first assistant message and its thinking time, read across the
// messages upstream yields per content block (an API error message is not the response); another
// loop's step hands it nothing; a router that throws never stops the loop.
async function checkDispatch(code, n, file) {
  const fail = loopFail(file, "dispatch");
  const read = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a.js" } };
  const grep = { type: "tool_use", id: "t2", name: "Grep", input: { pattern: "load" } };
  const reply = (uuid, block, extra = {}) => ({ type: "assistant", uuid, ...extra, message: { role: "assistant", content: [block] } });
  const response = [
    reply("a1", { type: "thinking", thinking: "..." }, { thinkingDurationMs: 1200 }),
    reply("a2", { type: "text", text: "Reading both." }),
    reply("a3", read, { thinkingDurationMs: 300 }),
    reply("a4", grep),
    reply("e1", { type: "text", text: "API Error" }, { isApiErrorMessage: true, thinkingDurationMs: 99 }),
  ];
  const uses = [read, grep];
  const run = async (main, messages, dispatched, rows = []) => {
    const calls = [];
    let yielded = [];
    let threw = null;
    try {
      yielded = await runLoopBlock(code, { [n.isMainThread]: main, [n.assistantMessages]: messages, [n.toolUseBlocks]: uses, onToolCallsDispatched: (args) => (calls.push(args), dispatched?.()), takeRouterRows: () => rows });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { calls, yielded, threw };
  };
  const main = await run(true, response);
  const args = main.calls[0];
  if (main.threw || main.yielded.length || main.calls.length !== 1 || Object.keys(args).sort().join() !== "assistantText,messageUuid,thinkingMs,toolUses") fail("a main step starts one decision, with assistantText, toolUses, messageUuid and thinkingMs", main);
  const row = { type: "system", subtype: "meow_router", content: "router row" };
  const shown = await run(true, response, undefined, [row]);
  if (shown.yielded.length !== 1 || shown.yielded[0] !== row || shown.calls.length !== 1) fail("the router's rows are yielded once each", shown.yielded);
  const after = await run(true, response, () => {
    throw new Error("x");
  }, [row]);
  if (after.threw || after.yielded[0] !== row) fail("a router that throws keeps its rows from showing", after);
  if (args.toolUses.length !== 2 || args.toolUses[0] !== read || args.toolUses[1] !== grep) fail("with all the step's tool calls", args.toolUses);
  const text = Array.isArray(args.assistantText) ? args.assistantText.filter((b) => b?.type === "text").map((b) => b.text) : args.assistantText;
  if (JSON.stringify(text) !== JSON.stringify(["Reading both."])) fail("with the response's text, not an API error's", text);
  if (args.messageUuid !== "a1" || args.thinkingMs !== 1500) fail("with the response's first uuid and all its thinking time", [args.messageUuid, args.thinkingMs]);
  const quick = await run(true, [reply("b1", read)]);
  if (quick.calls[0]?.thinkingMs !== undefined || quick.calls[0].messageUuid !== "b1") fail("a response without thinking has no thinking time", quick.calls[0]);
  const other = await run(false, response, undefined, [row]);
  if (other.calls.length || other.yielded.length || other.threw) fail("another loop's step starts no decision and shows no rows", other);
  const thrown = await run(true, response, () => {
    throw new Error("x");
  });
  if (thrown.threw) fail("a router that throws stops the loop", thrown);
}

// The results: a main-thread step hands onToolResults each answered call's result, joined by
// tool_use_id (name, content, is_error, and its message's toolDenialKind), and leaves out a call
// with no result and anything that isn't a tool result; an aborted turn's step and another loop's
// step hand it nothing; a router that throws never stops the loop.
async function checkResults(code, n, file) {
  const fail = loopFail(file, "results");
  const uses = [
    { type: "tool_use", id: "t1", name: "Read", input: {} },
    { type: "tool_use", id: "t2", name: "Bash", input: {} },
    { type: "tool_use", id: "t3", name: "Edit", input: {} },
  ];
  const denied = [{ type: "text", text: "Permission to use Bash has been denied." }];
  const toolResults = [
    { type: "user", toolDenialKind: "permission-rule", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: denied, is_error: true }, { type: "text", text: "a note" }] } },
    { type: "attachment", attachment: { type: "edited_text_file" } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } },
    { type: "user", message: { role: "user", content: "a plain message" } },
  ];
  const run = async (main, results, aborted = false) => {
    const calls = [];
    let yielded = [];
    let threw = null;
    try {
      yielded = await runLoopBlock(code, { [n.isMainThread]: main, [n.context]: { abortController: { signal: { aborted } } }, [n.toolUseBlocks]: uses, [n.toolResults]: toolResults, onToolResults: (args) => (calls.push(args), results?.()) });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { calls, yielded, threw };
  };
  const main = await run(true);
  const want = [
    { tool_use_id: "t1", name: "Read", content: "ok", is_error: false },
    { tool_use_id: "t2", name: "Bash", content: denied, is_error: true, toolDenialKind: "permission-rule" },
  ];
  if (main.threw || main.calls.length !== 1 || Object.keys(main.calls[0]).join() !== "results") fail("a main step reports its results once", main);
  const got = main.calls[0].results;
  if (JSON.stringify(got) !== JSON.stringify(want) || got[1].content !== denied || !("toolDenialKind" in got[0]) || got[0].toolDenialKind !== undefined) fail("each answered call's result, joined by tool_use_id, with its message's denial", got);
  const other = await run(false);
  if (other.calls.length || other.yielded.length || other.threw) fail("another loop's step reports nothing", other);
  const aborted = await run(true, undefined, true);
  if (aborted.calls.length || aborted.threw) fail("an aborted turn's step reports no results", aborted);
  const thrown = await run(true, () => {
    throw new Error("x");
  });
  if (thrown.threw) fail("a router that throws stops the loop", thrown);
}

// The line: on the main thread, a line from stepLine becomes one meta user message (upstream's
// createUserMessage with the loop's clock and uuids, as a turn companion), which the loop yields
// and adds to the step's results; no line adds nothing; another loop never asks; a router (or a
// message) that throws adds nothing and never stops the loop.
async function checkLine(code, n, file) {
  const fail = loopFail(file, "line");
  const LINE = "<system-reminder>Effort: low.</system-reminder>";
  const deps = { now: () => "2026-11-23T10:00:00.000Z", uuid: () => "u-line" };
  const run = async (main, { line = () => LINE, make, rows = [] } = {}) => {
    const asked = [];
    const made = [];
    const earlier = { type: "user", uuid: "r1" };
    const toolResults = [earlier];
    let yielded = [];
    let threw = null;
    try {
      yielded = await runLoopBlock(code, {
        [n.isMainThread]: main,
        [n.toolResults]: toolResults,
        [n.deps]: deps,
        stepLine: () => (asked.push(true), line()),
        createUserMessage: make ?? ((o) => (made.push({ type: "user", options: o }), made.at(-1))),
        takeRouterRows: () => rows,
      });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { asked: asked.length, made, yielded, toolResults, earlier, threw };
  };
  const main = await run(true);
  const m = main.made[0];
  if (main.threw || main.asked !== 1 || main.made.length !== 1 || main.yielded.length !== 1 || main.yielded[0] !== m) fail("a line is asked for once and yielded as one message", main);
  const o = m.options;
  if (Object.keys(o).sort().join() !== "content,isMeta,now,turnCompanion,uuidFn" || o.content !== LINE || o.isMeta !== true || o.turnCompanion !== true || o.now !== deps.now || o.uuidFn !== deps.uuid) fail("the message is the exact line, meta, a turn companion, on the loop's clock and uuids", o);
  if (main.toolResults.length !== 2 || main.toolResults[0] !== main.earlier || main.toolResults[1] !== m) fail("the line is added last to the step's results", main.toolResults.length);
  // the line's change shows as a row after it: yielded, never added to the step's results
  const row = { type: "system", subtype: "meow_router", content: "router row" };
  const shown = await run(true, { rows: [row] });
  if (shown.yielded.length !== 2 || shown.yielded[0] !== shown.made[0] || shown.yielded[1] !== row || shown.toolResults.length !== 2 || shown.toolResults.includes(row)) fail("the line's row is yielded after the line and never reaches the step's results", shown.yielded);
  const none = await run(true, { line: () => null });
  if (none.asked !== 1 || none.made.length || none.yielded.length || none.toolResults.length !== 1) fail("no line adds nothing", none);
  const other = await run(false, { rows: [row] });
  if (other.asked || other.yielded.length || other.toolResults.length !== 1 || other.threw) fail("another loop never asks for a line or shows a row", other);
  for (const [what, opts] of [
    ["a router that throws", { line: () => { throw new Error("x"); } }],
    ["a message that can't be made", { make: () => { throw new Error("x"); } }],
  ]) {
    const got = await run(true, opts);
    if (got.threw || got.yielded.length || got.toolResults.length !== 1) fail(`${what} adds nothing and never stops the loop`, got);
  }
}

// The top-level function around `needle` in the file that holds it (`hint`, where it was last
// release), found by its text rather than parsed: these files run to megabytes, and the assert runs
// often. Like functionContaining's: { file, name, start, end, bodyStart, bodyEnd }. Where `needle` is
// in several places, `test(body)` picks the one function.
function fnWith(tree, needle, hint, test = () => true) {
  const file = fileWith(tree, needle, hint);
  const text = tree.read(file);
  const hits = [];
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((h) => text.lastIndexOf(h, at))) + 1;
    const close = text.indexOf("\n}\n", start);
    if (start <= 0 || close < at) continue; // not inside a function
    const head = text.indexOf(") {\n", start);
    const end = close + 2;
    if (hits.some((h) => h.start === start) || !test(text.slice(start, end))) continue;
    hits.push({ file, name: /^(?:async )?function\*? ([\w$]+)\(/.exec(text.slice(start))?.[1], start, end, bodyStart: head + 3, bodyEnd: end - 1 });
  }
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} functions hold ${JSON.stringify(needle)}`);
  return hits[0];
}

// ---- the turn controller and the footer (main-session.js) ----------------------------------------
const sessionFile = (tree) => fileWith(tree, '"tengu_concurrent_onquery_detected"', "ui/screens/main-session.js");
const sessionImports = (file) => [
  `import { onUserTurn, endTurn } from "${specifier(file, "meow-router-session.js")}";`,
  `import { ensureRouterConfigured } from "${specifier(file, "meow-router-query.js")}";`,
  `import { useRouterLevel, routerLabel, turnLevel, lastReplyText } from "${specifier(file, "meow-router-ui.js")}";`,
];
// upstream's names the inserted code calls: its human-message test, the session's effort and its
// non-interactive test (headless and SDK runs)
const SESSION_NAMES = ["onUserTurn", "endTurn", "ensureRouterConfigured", "useRouterLevel", "routerLabel", "turnLevel", "lastReplyText", "isHumanUserMessage", "resolveSessionEffort", "isNonInteractive"];

// TurnController.run (newMessages, abortController, isMainTurn, commandAllowRules, model, { ...,
// effort: turnEffort, ... }): the positions of model and turnEffort are checked against the call that
// hands them on (_runImpl(..., model, { effort: turnEffort, ...))
const RUN_START = "\n  run = async (";
// (before 2.1.328 the parameters after model were positional: (..., model, shouldProceed, input, turnEffort, ...))
const RUN_SIG_RE = /^\n  run = async \((\w+), (\w+), (\w+), (\w+), (\w+), (?:\w+, \w+, (\w+), |\{\n(?: +[^\n]*\n)*? +effort: (\w+),\n)/;
const OVERRIDE_RE = /^( *)this\._turnModelOverride = /m;
const RUN_IMPL_RE = (newMessages, abort, isMain, model, turnEffort) =>
  new RegExp(`this\\._runImpl\\(\\w+, \\w+, ${escapeRe(newMessages)}, ${escapeRe(abort)}, \\w+, ${escapeRe(isMain)}, \\w+, ${escapeRe(model)}, (?:${escapeRe(turnEffort)}, |\\{\\n *effort: ${escapeRe(turnEffort)},\\n)`);
const ENDED_RE = (isMain) => new RegExp(`if \\(${escapeRe(isMain)} && (\\w+)\\.getState\\(\\)\\.endedByModel\\)`);
// the turn's end: the transcript's footer links are scanned from its snapshot, then `if
// (didStartTurn) { markTurnDone(); }`, then the detached-turn test, and the guard is released
// (once applied, this patch's end block sits between the two)
const DONE_RE = /^( *)[\w$]+\((\w+)\.getSnapshot\(\), \w+\);\n\1if \((\w+)\) \{\n\1  (\w+)\(\);\n\1\}\n(?=(?:\1[^\n]*\n){0,16}?\1let (\w+) = [^\n]*;\n(?:[^\n]*\n){0,12}? *let \w+ = \5 \|\| this\.guard\.end\()/m;
const TURN_MARK = `${MARK} (meow-router-session.js): every main turn of an interactive session`;
const TURN_DECL = `${MARK} (meow-router-session.js): the router's turn this run starts (its token)`;
// where the run hands the turn on: `turnOutcome = await this._runImpl(...)`, after upstream's
// refusal by the screen (`logEvent("tengu_model_turn_refused_by_screen", ...); return;`) and its
// onBeforeQuery hook (`if (!(await shouldProceed(...))) { return; }`)
const RUN_CALL_RE = /^( *)\w+ = await this\._runImpl\(/gm;
const REFUSED = '"tengu_model_turn_refused_by_screen"';
const PROCEED_RE = /^ *if \(!\(await \w+\(/m;
// The run's router turn is declared just before its model override (after the concurrency guard),
// so its end in the run's `finally` can read it, and started just before the run hands the turn to
// _runImpl: past upstream's own gates, so a turn that sends nothing starts no paid router turn (a
// hook's onBeforeQuery stopping it, or the screen refusing it in remote mode or with queries off).
const declBlock = (i) => `${i}${TURN_DECL}, kept for its end
${i}let meowRouterTurn;
`;
const startBlock = (i, n) => `${i}${TURN_MARK} starts the
${i}// router at the level its requests will run at before any routing, whether the user's own message
${i}// starts it or the session does (a task notification). The process's first turn starts before any
${i}// request has configured the router. Only a turn that goes on to its requests starts one: a hook that
${i}// stops the turn, or the screen refusing it, returned above. A headless or SDK run (upstream's
${i}// non-interactive test) never starts one, so its requests never wait for a decision.
${i}if (${n.isMain}) {
${i}  try {
${i}    if (!isNonInteractive()) {
${i}      ensureRouterConfigured();
${i}      meowRouterTurn = onUserTurn({
${i}        messages: ${n.newMessages},
${i}        human: ${n.newMessages}.some(isHumanUserMessage),
${i}        baseline: turnLevel({ model: ${n.model}, turnEffort: ${n.turnEffort}, sessionEffort: resolveSessionEffort(${n.store}.getState(), ${n.model}) }),
${i}        model: ${n.model}
${i}      });
${i}    }
${i}  } catch {}
${i}}
`;
const endBlock = (i, n) => `${i}${MARK} (meow-router-session.js): the turn the router started ends, with whether it was
${i}// interrupted and its last reply, from the transcript as the turn leaves it (from the turn's first
${i}// new message on, so an earlier turn's reply never stands in for it). Its token ends only this
${i}// run's turn: a turn cancelled with Esc may still be unwinding here after the next one started.
${i}if (meowRouterTurn) {
${i}  try {
${i}    endTurn({ turn: meowRouterTurn, interrupted: ${n.abort}.signal.aborted, lastReply: lastReplyText(${n.transcript}.getSnapshot(), ${n.newMessages}[0]?.uuid ?? null) });
${i}  } catch {}
${i}}
`;

// Everything the turn's start and end need, found in run with or without this patch's code in it.
// Positions are in `run` (from `at` to `end` in the file).
function locateTurn(text, file) {
  const at = text.indexOf(RUN_START);
  const guard = text.indexOf('"tengu_concurrent_onquery_detected"', at);
  const end = text.indexOf("\n  };\n", at);
  const sig = RUN_SIG_RE.exec(text.slice(at));
  if (at < 0 || !sig || guard < 0 || end < guard) throw new AnchorMissing(`${file}: TurnController.run (newMessages, abortController, isMainTurn, ...)`);
  const run = text.slice(at, end);
  const [, newMessages, abort, isMain, , model] = sig;
  const turnEffort = sig[6] ?? sig[7];
  const ended = ENDED_RE(isMain).exec(run);
  if (!ended || !new RegExp(`for \\(let \\w+ of ${escapeRe(newMessages)}\\) \\{`).test(run)) throw new AnchorMissing(`${file}: run's parameters are not (newMessages, abortController, isMainTurn, ...)`);
  if (!RUN_IMPL_RE(newMessages, abort, isMain, model, turnEffort).test(run)) throw new AnchorMissing(`${file}: run does not hand (newMessages, abortController, ..., model, turnEffort) on to _runImpl in those places`);
  const ov = OVERRIDE_RE.exec(run);
  if (!ov || ov.index < run.indexOf('"tengu_concurrent_onquery_detected"')) throw new AnchorMissing(`${file}: run: the turn's model override after the concurrency guard`);
  const done = DONE_RE.exec(run);
  if (!done || done.index < ov.index) throw new AnchorMissing(`${file}: run: the turn's end (scanLinks(transcript.getSnapshot(), ...); if (started) { markTurnDone(); } before the guard is released)`);
  const [, di, transcript, started] = done;
  if (!new RegExp(`^ *${escapeRe(started)} = true;$`, "m").test(run.slice(ov.index, done.index))) throw new AnchorMissing(`${file}: run: ${started} is not set when the turn starts`);
  if (!new RegExp(`^ *let \\{\\n(?: +[\\w$]+(?:: [\\w$]+)?,\\n)*? +${escapeRe(transcript)},?\\n(?: +[^\\n]*\\n)*? *\\} = \\w+;\\n`, "m").test(run.slice(0, ov.index))) throw new AnchorMissing(`${file}: run: ${transcript} is not the host's transcript`);
  const calls = [...run.matchAll(RUN_CALL_RE)];
  if (calls.length !== 1 || calls[0].index < ov.index || calls[0].index > done.index) throw new AnchorMissing(`${file}: run: ${calls.length} places hand the turn on (turnOutcome = await this._runImpl(...)) between its start and its end`);
  const call = calls[0];
  const refused = run.indexOf(REFUSED);
  const proceed = PROCEED_RE.exec(run);
  if (refused < ov.index || refused > call.index || !proceed || proceed.index < ov.index || proceed.index > call.index) throw new AnchorMissing(`${file}: run: the screen's refusal (${REFUSED}) and the onBeforeQuery hook (if (!(await shouldProceed(...)))) are not between the turn's start and _runImpl`);
  const names = { newMessages, abort, isMain, model, turnEffort, store: ended[1], transcript };
  return { at, end, run, names, decl: { at: ov.index, i: ov[1] }, start: { at: call.index, i: call[1] }, done: { at: done.index + done[0].length, i: di } };
}

// The turn's start and end blocks as run holds them, with the names they read, so tests can run them.
export function turnCode(text, file = "ui/screens/main-session.js") {
  const t = locateTurn(text, file);
  const decl = declBlock(t.decl.i);
  const start = startBlock(t.start.i, t.names);
  const end = endBlock(t.done.i, t.names);
  if (t.run.slice(t.decl.at - decl.length, t.decl.at) !== decl) throw new AnchorMissing(`${file}: run does not declare the router's turn just before the turn's model override`);
  if (t.run.slice(t.start.at - start.length, t.start.at) !== start) throw new AnchorMissing(`${file}: run does not start the router's turn just before it hands the turn to _runImpl`);
  if (!t.run.startsWith(end, t.done.at)) throw new AnchorMissing(`${file}: run does not end the router's turn right where the turn is marked done`);
  return { decl, start, end, names: t.names };
}

// the footer: the label function (by its text: level, ultracode, prefix, waits, the level shown),
// the label, the waits flag and the waiting form (both with the level shown), and the notice built
// from them (it shows the waiting form, past the effect that re-posts it)
const LABEL_FN_RE = /^function (\w+)\((\w+), \w+ = false, (\w+) = false, \w+ = false, \w+ = \2\) \{\n  if \(!\2\) \{\n    return;\n  \}\n  let \w+ = \3 \? "effort:" : (\w+)\(\2\);\n/m;
const LABEL_CALL_RE = (fn) => new RegExp(`^( *)let ([\\w$]+) = ${escapeRe(fn)}\\(([\\w$]+), ([\\w$]+), ([\\w$]+), false, ([\\w$]+)\\);\\n\\1let ([\\w$]+) = [^\\n]*;\\n\\1let ([\\w$]+) = ${escapeRe(fn)}\\(\\3, \\4, \\5, \\7, \\6\\);\\n`, "m");
// or (2.1.337) each memoised: `let <m>; if (<guard>) { <m> = fn(level, ultracode, screenReader, false,
// shownLevel); ... } else { ... } let <message> = <m>; let <waits>; let <s>; if (<guard>) { <waits> =
// ...; <s> = fn(level, ultracode, screenReader, <waits>, shownLevel); ... } else { ... } let <shown> = <s>;`
const LABEL_MEMO_RE = (fn) => new RegExp(`^( *)let ([\\w$]+);\\n\\1if \\([^\\n]*\\) \\{\\n\\1  \\2 = ${escapeRe(fn)}\\(([\\w$]+), ([\\w$]+), ([\\w$]+), false, ([\\w$]+)\\);\\n(?:\\1  [^\\n]*\\n)*?\\1\\} else \\{\\n(?:\\1  [^\\n]*\\n)*?\\1\\}\\n\\1let ([\\w$]+) = \\2;\\n\\1let ([\\w$]+);\\n\\1let ([\\w$]+);\\n\\1if \\([^\\n]*\\) \\{\\n\\1  \\8 = [^\\n]*;\\n\\1  \\9 = ${escapeRe(fn)}\\(\\3, \\4, \\5, \\8, \\6\\);\\n(?:\\1  [^\\n]*\\n)*?\\1\\} else \\{\\n(?:\\1  [^\\n]*\\n)*?\\1\\}\\n\\1let ([\\w$]+) = \\9;\\n`, "m");
// [match, indent, message, level, prefix, shown] of either form
function labelCall(text, fn) {
  const plain = LABEL_CALL_RE(fn).exec(text);
  if (plain) return Object.assign([plain[0], plain[1], plain[2], plain[3], plain[5], plain[8]], { index: plain.index });
  const memo = LABEL_MEMO_RE(fn).exec(text);
  return memo && Object.assign([memo[0], memo[1], memo[7], memo[3], memo[5], memo[10]], { index: memo.index });
}
const NOTICE_SPAN = 3000; // from the labels past the effect that re-posts the waiting form
const NOTICE_RE = (shown, msg) => new RegExp(`kind: "feedback",\\n( *)text: ${escapeRe(shown)} \\?\\? ${escapeRe(msg)},\\n *priority: "high",\\n *timeoutMs: 1e4\\n`);
const labelBlock = (i, n) => `${i}${MARK} (meow-router-ui.js): the router's level beside the user's while requests run at it,
${i}// folded into the text the notice's memo guard compares, so a change and its end both redraw the notice,
${i}// and into the text it shows
${i}let meowRouterLevel = useRouterLevel();
${i}${n.msg} = routerLabel(${n.msg}, ${n.level}, meowRouterLevel, ${n.prefix}, ${n.icon});
${i}${n.shown} = routerLabel(${n.shown}, ${n.level}, meowRouterLevel, ${n.prefix}, ${n.icon});
`;

function locateLabel(text, file) {
  const fn = LABEL_FN_RE.exec(text);
  if (!fn) throw new AnchorMissing(`${file}: the effort label function (level, ultracode, screenReader, waits, shownLevel = level: let head = prefix ? "effort:" : icon(level))`);
  const [, labelFn, , , icon] = fn;
  const call = labelCall(text, labelFn);
  if (!call) throw new AnchorMissing(`${file}: the effort notice's labels (let message = ${labelFn}(level, ultracode, screenReader, false, shownLevel); let waits = ...; let shown = ${labelFn}(level, ultracode, screenReader, waits, shownLevel), plain or each memoised)`);
  const [, i, msg, level, prefix, shown] = call;
  const at = call.index + call[0].length;
  const notice = NOTICE_RE(shown, msg).exec(text.slice(at, at + NOTICE_SPAN));
  if (!notice) throw new AnchorMissing(`${file}: the effort notice's notification (text: ${shown} ?? ${msg}, timeoutMs: 1e4)`);
  return { at, i, names: { msg, shown, level, prefix, icon }, noticeAt: at + notice.index };
}

// The footer's block as the file holds it, with the names it reads, so tests can run it.
export function labelCode(text, file = "ui/screens/main-session.js") {
  const l = locateLabel(text, file);
  const code = labelBlock(l.i, l.names);
  if (!text.startsWith(code, l.at)) throw new AnchorMissing(`${file}: the effort notice does not show the router's level right after its labels`);
  return { code, names: l.names, at: l.at, noticeAt: l.noticeAt };
}

function patchSession(tree) {
  const file = sessionFile(tree);
  let text = tree.read(file);
  if (!text.includes(TURN_MARK)) {
    const t = locateTurn(text, file);
    let run = t.run;
    run = run.slice(0, t.done.at) + endBlock(t.done.i, t.names) + run.slice(t.done.at);
    run = run.slice(0, t.start.at) + startBlock(t.start.i, t.names) + run.slice(t.start.at);
    run = run.slice(0, t.decl.at) + declBlock(t.decl.i) + run.slice(t.decl.at);
    text = text.slice(0, t.at) + run + text.slice(t.end);
    const l = locateLabel(text, file);
    text = text.slice(0, l.at) + labelBlock(l.i, l.names) + text.slice(l.at);
    tree.write(file, text);
  }
  for (const s of sessionImports(file)) ensureImport(tree, file, s);
}

// ---- the spinner (thinking-spinner.js) ------------------------------------------------------------
// the spinner's status line component, found by the feature flag it reads
const SPINNER_NEEDLE = '"tengu_shining_fractals"';
// (from 2.1.337 the spinner lives in the session's module, whose import already binds useRouterLevel)
const spinnerImport = (file, tree) => file === sessionFile(tree)
  ? `import { routerSuffix } from "${specifier(file, "meow-router-ui.js")}";`
  : `import { useRouterLevel, routerSuffix } from "${specifier(file, "meow-router-ui.js")}";`;
// upstream's main-agent test and the effort suffix (model, session, turn effort, sent effort)
const CURRENT_RE = /^ *let (\w+) = (\w+) === undefined \|\| \2 === currentAgentId\(\);\n/m;
const SUFFIX_RE = /^( *)let (\w+) = (\w+)\(([^\n]*), (\w+), (?:meowSpinnerLevel \?\? )?(\w+) \?\? undefined, (?:meowSpinnerLevel \?\? )?(\w+) \?\? undefined\);\n/m;
const SPINNER_MARK = `${MARK} (meow-router-ui.js): the main agent's requests go out at the router's level`;
const spinnerBlock = (i, n) => `${i}${SPINNER_MARK}; the
${i}// hook runs on every render
${i}let meowRouterLevel = useRouterLevel();
${i}let meowSpinnerLevel = ${n.isCurrent} ? meowRouterLevel : null;
${i}let ${n.suffix} = ${n.format}(${n.model}, ${n.session}, meowSpinnerLevel ?? ${n.turnEffort} ?? undefined, meowSpinnerLevel ?? ${n.sent} ?? undefined);
${i}${n.suffix} = routerSuffix(${n.suffix}, meowSpinnerLevel);
`;

function locateSpinner(body, where) {
  const cur = CURRENT_RE.exec(body);
  const suf = SUFFIX_RE.exec(body);
  if (!cur || !suf || cur.index > suf.index) throw new AnchorMissing(`${where}: the main-agent test (agentId === undefined || agentId === currentAgentId()) before the effort suffix (fn(model ?? default(), session, turnEffort ?? undefined, sentEffort ?? undefined))`);
  if (/^ *let \$ = \w+\(\d+\);/m.test(body)) throw new AnchorMissing(`${where}: now memoised; the router's level must join its memo guard`);
  const [line, i, suffix, format, model, session, turnEffort, sent] = suf;
  const names = { isCurrent: cur[1], suffix, format, model, session, turnEffort, sent };
  // once applied, the suffix line is the block's own; the block starts with its comment
  const own = body.lastIndexOf(`${i}${SPINNER_MARK}`, suf.index);
  return { at: own >= 0 && own > cur.index ? own : suf.index, line, lineAt: suf.index, i, names };
}

// The spinner's block as the component holds it, with the names it reads, so tests can run it.
export async function spinnerCode(tree) {
  const fn = fnWith(tree, SPINNER_NEEDLE, "ui/components/status/thinking-spinner.js");
  const text = tree.read(fn.file);
  const body = text.slice(fn.start, fn.end);
  const s = locateSpinner(body, `${fn.file}:${fn.name}`);
  const code = spinnerBlock(s.i, s.names);
  if (!body.startsWith(code, s.at)) throw new AnchorMissing(`${fn.file}:${fn.name}: the spinner does not name the router's level in its effort suffix`);
  return { code, names: s.names, file: fn.file, text };
}

async function patchSpinner(tree) {
  const fn = fnWith(tree, SPINNER_NEEDLE, "ui/components/status/thinking-spinner.js");
  const text = tree.read(fn.file);
  let body = text.slice(fn.start, fn.end);
  if (!body.includes(SPINNER_MARK)) {
    const s = locateSpinner(body, `${fn.file}:${fn.name}`);
    body = body.slice(0, s.lineAt) + spinnerBlock(s.i, s.names) + body.slice(s.lineAt + s.line.length);
    tree.write(fn.file, text.slice(0, fn.start) + body + text.slice(fn.end));
  }
  ensureImport(tree, fn.file, spinnerImport(fn.file, tree));
}

// ---- the transcript row (message-renderer.js) -----------------------------------------------------
// the transcript's system-message component, found by a subtype only it handles
const ROW_NEEDLE = 'subtype === "agents_killed"';
const ROW_LINE = '  if (arguments[0]?.message?.subtype === "meow_router" || arguments[0]?.message?.subtype === "meow_route") return routerRow(arguments[0]); // meowcode: effort router: its dim rows, and self-routing\'s old route rows\n';
const rowImport = (file) => `import { routerRow } from "${specifier(file, "meow-router-ui.js")}";`;
const MEMO_RE = /^ {2}let \$ = \w+\(\d+\);$/m;

async function patchRow(tree) {
  const fn = fnWith(tree, ROW_NEEDLE, "ui/components/messages/message-renderer.js");
  const text = tree.read(fn.file);
  const body = text.slice(fn.bodyStart, fn.bodyEnd);
  if (!body.includes(ROW_LINE)) {
    // before the component's memo cache, as /update's row (patch 46) is, so it calls no hook
    const at = body.search(MEMO_RE);
    if (at < 0) throw new AnchorMissing(`${fn.file}:${fn.name}: the memo cache (let $ = cache(N))`);
    tree.write(fn.file, text.slice(0, fn.bodyStart + at) + ROW_LINE + text.slice(fn.bodyStart + at));
  }
  ensureImport(tree, fn.file, rowImport(fn.file));
}

// ---- the reset (engine) ---------------------------------------------------------------------------
// upstream's cleanup after a compaction, which /clear runs too (found by the reason it hands on):
// `let isMainThread = isMainThreadTelemetrySource(source);` then, for the main session itself (no
// agent id), `if (isMainThread && agentId === undefined) {` the expected cache drop
const RESET_NEEDLE = '"post_compact_cleanup", ';
const RESET_MAIN_RE = /^( *)let (\w+) = isMainThreadTelemetrySource\((\w+)\);\n\1if \(\2 && (\w+) === undefined\) \{\n/m;
const RESET_LINE = "try { onReset(); } catch {} // meowcode: effort router: a cleared or compacted conversation returns the router to the user's level";
const resetImport = (file) => `import { onReset } from "${specifier(file, "meow-router-session.js")}";`;

// The reset as the cleanup holds it: the main-session test and its block's first line, with the
// names it reads, so tests can run the test and the line.
export async function resetCode(tree) {
  const fn = fnWith(tree, RESET_NEEDLE, "meowcode-engine.js", (body) => RESET_MAIN_RE.test(body));
  const text = tree.read(fn.file);
  const body = text.slice(fn.start, fn.end);
  const m = RESET_MAIN_RE.exec(body);
  if (!m) throw new AnchorMissing(`${fn.file}:${fn.name}: the main-session test after a compaction (let isMain = isMainThreadTelemetrySource(source); if (isMain && agentId === undefined) {)`);
  const code = `${m[0]}${m[1]}  ${RESET_LINE}\n${m[1]}}\n`;
  if (!body.startsWith(`${m[0]}${m[1]}  ${RESET_LINE}\n`, m.index)) throw new AnchorMissing(`${fn.file}:${fn.name}: a compaction or /clear of the main session does not reset the router`);
  return { code, names: { isMain: m[2], source: m[3], agentId: m[4] }, file: fn.file, text };
}

async function patchReset(tree) {
  const fn = fnWith(tree, RESET_NEEDLE, "meowcode-engine.js", (body) => RESET_MAIN_RE.test(body));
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

// ---- /route (engine) ------------------------------------------------------------------------------
// registered the way patch 40 registers /update, in the built-in command list and the
// interactive-commands set, right after /update; never hidden
const COMMAND_NEEDLE = 'getCommandsForGroup("fleetFork")';
const AFTER = "updateCommand, "; // patch 40's, first in the list and the set
const COMMAND_DEF = (file) => `var routeCommand = {
  type: "local",
  name: "route",
  description: "Effort router: decisions, cost, savings and quality",
  argumentHint: "[stats [7d|30d|all] | audit]",
  load: () => import("${specifier(file, "commands/route-command.js")}")
};
`;

function locateCommands(text, fn) {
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
  const fn = fnWith(tree, COMMAND_NEEDLE, "meowcode-engine.js");
  let text = tree.read(fn.file);
  if (!text.includes("var routeCommand = {")) {
    const at = locateCommands(text, fn);
    text = text.slice(0, at.set) + "routeCommand, " + text.slice(at.set);
    text = text.slice(0, at.list) + "routeCommand, " + text.slice(at.list);
    const fnStart = text.lastIndexOf("\n", fn.start) + 1; // just before the command list's function
    tree.write(fn.file, text.slice(0, fnStart) + COMMAND_DEF(fn.file) + text.slice(fnStart));
  }
}

// ---- the display and the turn, run ----------------------------------------------------------------
// Runs `code` with `scope` (a plain object) for the names it reads; a name it doesn't hold is a global
// where there is one, else a stand-in function, for upstream's names a check doesn't care about.
export const runCode = (code, scope, ret = "") => {
  const names = new Proxy(scope, {
    has: (s, k) => typeof k === "string" && (k in s || !(k in globalThis)),
    get: (s, k) => (k === Symbol.unscopables ? undefined : k in s ? s[k] : () => "stand-in"),
    set: (s, k, v) => ((s[k] = v), true),
  });
  return new Function("scope", `with (scope) {\n${code}\n${ret}}`)(names);
};

// The turn's start, run: every main turn of an interactive session configures the router, then
// starts its turn with the turn's new messages, whether one is the user's own, and the turn's
// baseline from run's model, turn effort and the session's effort; a headless run and another
// turn do neither; nothing the router does throws into the turn; the run keeps the turn's token. The
// end, run: the turn the router started ends, by its token, with whether it was aborted and the last
// reply of the transcript's snapshot from the turn's first new message on.
function checkTurn(code, file) {
  const fail = (what, got) => {
    throw new AnchorMissing(`${file}: the router's turn, run: ${what}${got === undefined ? "" : ` (got ${JSON.stringify(got)})`}`);
  };
  const n = code.names;
  const HUMAN = { type: "user", uuid: "u1", human: true };
  const TOKEN = Object.freeze({});
  const STATE = { effortValue: "xhigh" };
  const start = ({ main = true, headless = false, messages = [HUMAN], configure, turn } = {}) => {
    const order = [];
    const asked = [];
    let threw = null;
    let started;
    try {
      started = runCode(code.decl + code.start, {
        [n.isMain]: main,
        [n.newMessages]: messages,
        [n.model]: "m",
        [n.turnEffort]: "low",
        [n.store]: { getState: () => STATE },
        isNonInteractive: () => headless,
        isHumanUserMessage: (m) => m.human === true,
        resolveSessionEffort: (state, model) => (asked.push(["session", state, model]), "high"),
        turnLevel: (args) => (asked.push(["level", args]), "medium"),
        ensureRouterConfigured: () => (order.push("ensure"), configure?.()),
        onUserTurn: (args) => (order.push("turn"), asked.push(["turn", args]), turn ? turn() : TOKEN),
      }, "return meowRouterTurn;");
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { order, asked, threw, started };
  };
  const main = start();
  const turnArgs = main.asked.find(([k]) => k === "turn")?.[1];
  if (main.threw || main.order.join() !== "ensure,turn" || main.started !== TOKEN) fail("a main turn configures the router, then starts its turn and keeps its token", main);
  if (!turnArgs || Object.keys(turnArgs).sort().join() !== "baseline,human,messages,model" || turnArgs.messages[0] !== HUMAN || turnArgs.human !== true || turnArgs.baseline !== "medium" || turnArgs.model !== "m") fail("with its new messages, whether the user's own is one, its baseline and its model", turnArgs);
  const level = main.asked.find(([k]) => k === "level")?.[1];
  const session = main.asked.find(([k]) => k === "session");
  if (JSON.stringify(level) !== JSON.stringify({ model: "m", turnEffort: "low", sessionEffort: "high" }) || session?.[1] !== STATE || session[2] !== "m") fail("the baseline is the turn's level from its model, its turn effort and the session's effort", main.asked);
  const task = start({ messages: [{ type: "user", uuid: "n1" }] });
  if (task.order.join() !== "ensure,turn" || task.asked.find(([k]) => k === "turn")[1].human !== false) fail("a turn the session starts starts the router too, as not the user's", task.asked);
  const headless = start({ headless: true });
  if (headless.order.length || headless.started !== undefined || headless.threw) fail("a headless or SDK run starts no router turn", headless);
  const other = start({ main: false });
  if (other.order.length || other.started !== undefined || other.threw) fail("another turn starts no router turn", other);
  for (const [what, opts] of [["a router that throws", { turn: () => { throw new Error("x"); } }], ["a configuration that throws", { configure: () => { throw new Error("x"); } }]]) {
    if (start(opts).threw) fail(`${what} fails the turn`);
  }

  const SNAPSHOT = [{ type: "assistant" }];
  const end = ({ started = TOKEN, aborted = false, endTurn, messages = [HUMAN] } = {}) => {
    const calls = [];
    const read = [];
    let threw = null;
    try {
      runCode(code.end, {
        meowRouterTurn: started,
        [n.abort]: { signal: { aborted } },
        [n.transcript]: { getSnapshot: () => SNAPSHOT },
        [n.newMessages]: messages,
        lastReplyText: (m, since) => (read.push([m, since]), "Done."),
        endTurn: (args) => (calls.push(args), endTurn?.()),
      });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { calls, read, threw };
  };
  const ended = end({ aborted: true });
  if (ended.threw || ended.calls.length !== 1 || ended.calls[0].turn !== TOKEN || JSON.stringify(ended.calls[0]) !== JSON.stringify({ turn: {}, interrupted: true, lastReply: "Done." }) || ended.read[0][0] !== SNAPSHOT || ended.read[0][1] !== "u1") fail("the router's turn ends once, by its token, with whether it was aborted and the transcript's last reply since the turn's first new message", ended);
  if (end({ messages: [] }).read[0]?.[1] !== null) fail("a turn with no new messages bounds its reply by nothing it could find");
  if (end().calls[0]?.interrupted !== false) fail("a turn that ran out is not interrupted");
  const none = end({ started: null });
  if (none.calls.length || none.threw) fail("a turn the router didn't start doesn't end one", none);
  if (end({ endTurn: () => { throw new Error("x"); } }).threw) fail("a router that throws fails the turn's end");
}

// The footer, run: both labels, the plain one and the one the notice shows, read the router's level
// with upstream's level, prefix and icon.
function checkLabel(code, file) {
  const n = code.names;
  const ICON = () => "o";
  const seen = [];
  const scope = {
    [n.msg]: "plain",
    [n.shown]: "waiting",
    [n.level]: "xhigh",
    [n.prefix]: false,
    [n.icon]: ICON,
    useRouterLevel: () => "medium",
    routerLabel: (label, level, routed, prefix, icon) => (seen.push([level, routed, prefix, icon === ICON]), `${label}>${routed}`),
  };
  runCode(code.code, scope);
  if (scope[n.msg] !== "plain>medium" || scope[n.shown] !== "waiting>medium" || JSON.stringify(seen) !== JSON.stringify([["xhigh", "medium", false, true], ["xhigh", "medium", false, true]])) throw new AnchorMissing(`${file}: the router's level, run: both effort labels name it (got ${JSON.stringify([scope[n.msg], scope[n.shown], seen])})`);
}

// The spinner, run: the main agent's suffix names the router's level in place of the turn's and the
// sent effort, and marks it; another agent's spinner keeps its own.
function checkSpinner(code, file) {
  const n = code.names;
  const go = (current, level) => {
    const asked = [];
    const scope = {
      [n.isCurrent]: current,
      [n.session]: "xhigh",
      [n.turnEffort]: "high",
      [n.sent]: "high",
      useRouterLevel: () => level,
      routerSuffix: (s, l) => (l ? `${s}+${l}` : s),
    };
    scope[n.format] = (...args) => (asked.push(args.slice(1)), ` with ${args[2]} effort`);
    return [runCode(code.code, scope, `return ${n.suffix};`), asked[0]];
  };
  const [main, mainArgs] = go(true, "medium");
  const [other, otherArgs] = go(false, "medium");
  const [none] = go(true, null);
  if (main !== " with medium effort+medium" || JSON.stringify(mainArgs) !== JSON.stringify(["xhigh", "medium", "medium"]) || other !== " with high effort" || JSON.stringify(otherArgs) !== JSON.stringify(["xhigh", "high", "high"]) || none !== " with high effort") throw new AnchorMissing(`${file}: the router's level, run: the main agent's spinner names it (got ${JSON.stringify([main, mainArgs, other, otherArgs, none])})`);
}

// The reset, run with upstream's main-session test: /clear (no source) and a main compaction reset
// the router; a subagent's compaction and another source don't; a reset that throws fails nothing.
function checkReset(code, isMainSource, file) {
  const n = code.names;
  const go = (source, agentId, onReset) => {
    let resets = 0;
    let threw = null;
    try {
      runCode(code.code, { [n.source]: source, [n.agentId]: agentId, isMainThreadTelemetrySource: isMainSource, onReset: () => (resets++, onReset?.()) });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { resets, threw };
  };
  const got = [go(undefined, undefined), go("repl_main_thread", undefined), go("repl_main_thread", "a1"), go("agent:custom", undefined)];
  if (JSON.stringify(got.map((g) => g.resets)) !== "[1,1,0,0]" || got.some((g) => g.threw)) throw new AnchorMissing(`${file}: the router's reset, run: /clear and a main compaction reset it, nothing else does (got ${JSON.stringify(got)})`);
  if (go(undefined, undefined, () => { throw new Error("x"); }).threw) throw new AnchorMissing(`${file}: the router's reset, run: a reset that throws fails the cleanup`);
}

export default {
  id: "effort-router",
  description: "the effort router: each main-session request waits for the turn-start decision where it must, runs at the level the router committed (per-message marker), reports the level it went out at and its usage; the query loop starts each step's decision as its tools run, reports their results, adds the effort line where the level changes and shows each change as a dim row; every interactive main turn starts and ends the router's turn; /clear and compaction reset it; the footer and the spinner name its level; /route reports on it",
  async apply(tree) {
    patchEngine(tree);
    patchUsage(tree);
    patchLoop(tree);
    patchSession(tree);
    await patchSpinner(tree);
    await patchRow(tree);
    await patchReset(tree);
    await patchCommand(tree);
  },
  async assert(tree) {
    const file = engineFile(tree);
    const text = tree.read(file);
    for (const s of engineImports(file)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    const at = locate(text, file);
    for (const name of [...ENGINE_NAMES, at.classify, at.isMainContext]) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the effort router uses it`);
    const { body, start } = at;
    // the registry lookups the router block calls are the module's imports, not a builder local
    await assertNotShadowed(body, ["foreignProviderOf", "registryEntry"], file, "the request builder (the router block's function)");
    // the wait: right before the effort code (outside patch 54's slice), on the builder's own
    // main-query test, which is declared before it
    const wait = waitBlock(at.decl, at.isMain);
    if (body.slice(start - wait.length, start) !== wait) throw new AnchorMissing(`${file}: a main request does not await beforeRequest just before the effort code (let carriedEffort = ...)`);
    if (/\bbeforeRequest\(|\bawait\b|ensureRouterConfigured\(/.test(at.slice.code)) throw new AnchorMissing(`${file}: the router's wait is inside the effort code, which must stay synchronous`);
    if (body.indexOf("await beforeRequest()") !== body.lastIndexOf("await beforeRequest()")) throw new AnchorMissing(`${file}: the request builder waits for the router more than once`);
    await checkWait(wait.slice(wait.indexOf(`${at.decl}if (`)), at.isMain, file);
    // the router's level: asked for just before patch 54's own turn effort, which takes it
    const router = routerBlock(at.i, at.fg, at.perTurn, at.options, at.n.wrap, at.midConv);
    if (!at.ownText.endsWith(" ?? meowRouter?.effort;\n") || body.slice(at.own.index - router.length, at.own.index) !== router) throw new AnchorMissing(`${file}: a foreground main request does not take the router's level as its own turn effort`);
    if (!at.slice.code.includes(router)) throw new AnchorMissing(`${file}: the router's level is not asked for inside the request's effort code`);
    // the level the request went out at, once its body is built
    const ran = ranBlock(at.si, at.hint, at.refused);
    if (!body.startsWith(ran, at.sent.index + at.sentText.length)) throw new AnchorMissing(`${file}: the request does not report the level it went out at (meowRouter?.ran(...)) where its body's effort is read`);
    checkRouterSlice(text, file, at.isMainContext, at.midConv);

    // the main request's usage: just before the session totals, for the main loop's own requests
    const usage = usageCode(text, file);
    if (callCount(text, "recordUsage") !== 1) throw new AnchorMissing(`${file}: the engine does not hand the router a request's usage exactly once`);
    checkUsage(usage.code, usage.names, file);

    // the query loop: the step's calls, its results and the line, for the main thread
    const lfile = loopFile(tree);
    const ltext = tree.read(lfile);
    for (const s of loopImports(lfile)) if (!ltext.includes(s)) throw new AnchorMissing(`${lfile}: missing ${s}`);
    for (const name of LOOP_NAMES) if (!moduleBound(ltext, name)) throw new AnchorMissing(`${lfile}: ${name} is not bound at module level where the effort router uses it`);
    const loop = loopCode(ltext, lfile);
    for (const name of LOOP_CALLS) if (callCount(ltext, name) !== 1) throw new AnchorMissing(`${lfile}: the query loop does not call ${name} exactly once`);
    if (ltext.includes("meow-router-ui.js")) throw new AnchorMissing(`${lfile}: the query loop imports meow-router-ui.js, which loads React and ink into headless runs`);
    if (callCount(ltext, "takeRouterRows") !== 2) throw new AnchorMissing(`${lfile}: the query loop does not show the router's rows at the dispatch and the line, and only there`);
    await checkDispatch(loop.dispatch, loop.names, lfile);
    await checkResults(loop.results, loop.names, lfile);
    await checkLine(loop.line, loop.names, lfile);

    // the turn controller: every interactive main turn starts the router's turn just before its
    // model override (after the concurrency guard) and ends it where it is marked done
    const sfile = sessionFile(tree);
    const stext = tree.read(sfile);
    for (const s of sessionImports(sfile)) if (!stext.includes(s)) throw new AnchorMissing(`${sfile}: missing ${s}`);
    const label = labelCode(stext, sfile);
    for (const name of [...SESSION_NAMES, label.names.icon]) if (!moduleBound(stext, name)) throw new AnchorMissing(`${sfile}: ${name} is not bound at module level where the effort router uses it`);
    const turn = turnCode(stext, sfile);
    for (const name of ["onUserTurn", "endTurn"]) if (callCount(stext, name) !== 1) throw new AnchorMissing(`${sfile}: ${name} is called other than once`);
    checkTurn(turn, sfile);
    // the footer: the router's level in both labels, before the notice's memo guard compares them
    const guard = stext.lastIndexOf("\n  if ($[", label.noticeAt);
    if (guard < label.at || !stext.slice(guard, stext.indexOf(") {\n", guard)).includes(` !== ${label.names.msg} ||`)) throw new AnchorMissing(`${sfile}: the router's label is not what the effort notice's memo guard compares`);
    checkLabel(label, sfile);

    // the spinner
    const spinner = await spinnerCode(tree);
    if (!spinner.text.includes(spinnerImport(spinner.file, tree))) throw new AnchorMissing(`${spinner.file}: missing ${spinnerImport(spinner.file, tree)}`);
    for (const name of ["useRouterLevel", "routerSuffix", "currentAgentId"]) if (!moduleBound(spinner.text, name)) throw new AnchorMissing(`${spinner.file}: ${name} is not bound at module level where the effort router uses it`);
    checkSpinner(spinner, spinner.file);

    // the transcript row: the router's rows and self-routing's old ones, before any hook
    const row = fnWith(tree, ROW_NEEDLE, "ui/components/messages/message-renderer.js");
    const rtext = tree.read(row.file);
    const rbody = rtext.slice(row.bodyStart, row.bodyEnd);
    const rowAt = rbody.indexOf(ROW_LINE);
    if (rowAt < 0 || rowAt > rbody.search(MEMO_RE)) throw new AnchorMissing(`${row.file}:${row.name}: meow_router and meow_route rows are not drawn by meow-router-ui.js before the memo cache`);
    if (!rtext.includes(rowImport(row.file)) || !moduleBound(rtext, "routerRow")) throw new AnchorMissing(`${row.file}: missing ${rowImport(row.file)}`);

    // the reset
    const reset = await resetCode(tree);
    if (!reset.text.includes(resetImport(reset.file))) throw new AnchorMissing(`${reset.file}: missing ${resetImport(reset.file)}`);
    for (const name of ["onReset", "isMainThreadTelemetrySource"]) if (!moduleBound(reset.text, name)) throw new AnchorMissing(`${reset.file}: ${name} is not bound at module level where the effort router uses it`);
    if (callCount(reset.text, "onReset") !== 1) throw new AnchorMissing(`${reset.file}: the router is reset other than once`);
    checkReset(reset, (source) => source === undefined || source.startsWith("repl_main_thread"), reset.file);

    // /route
    const cmd = fnWith(tree, COMMAND_NEEDLE, "meowcode-engine.js");
    const ctext = tree.read(cmd.file);
    if (!ctext.includes(COMMAND_DEF(cmd.file))) throw new AnchorMissing("routeCommand definition missing (or importing the command from the wrong path)");
    const list = ctext.indexOf("return [", cmd.bodyStart) + "return [".length;
    const set = ctext.indexOf("new Set([", cmd.end) + "new Set([".length;
    if (!ctext.startsWith(`${AFTER}routeCommand, `, list)) throw new AnchorMissing("routeCommand not in the command list after /update");
    if (!ctext.startsWith(`${AFTER}routeCommand, `, set)) throw new AnchorMissing("routeCommand not in the interactive commands set after /update");
  },
};
