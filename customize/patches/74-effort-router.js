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
//     effort), whether it can carry the per-message marker, how it would resolve another level and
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
// just before the session totals take the usage (`recordApiUsageTotals(usage, isMainLoopQuery);`):
// patch 63's assert wants its own main-loop block to follow that line directly.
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
//     That is upstream's own pattern for the end-turn message it adds just before, whose deps
//     (the session's clock and uuids) the line takes too. The request builder can't add the
//     line: it runs after the messages are assembled, and nothing it adds is stored.
// Every local the inserted code uses is captured from its own function's text; module-level names
// are checked to be bound at module level. The assert runs the effort code (patch 54's slice) with
// a stand-in router, and the wait, the usage and the loop's blocks with stand-ins, so it checks
// what the code does.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";
import { effortSlice, runEffortSlice, standIns } from "./54-fork-effort.js";

const MARK = "// meowcode: effort router";

// ---- the engine -------------------------------------------------------------------------------
const engineFile = (tree) => fileWith(tree, "? formatLocalDateTime(new Date(), getSessionTimeZone())", "meowcode-engine.js");
const engineImports = (file) => [
  `import { beforeRequest, levelForRequest, recordUsage } from "${specifier(file, "meow-router-session.js")}";`,
  `import { ensureRouterConfigured } from "${specifier(file, "meow-router-query.js")}";`,
];
const ENGINE_NAMES = ["beforeRequest", "levelForRequest", "recordUsage", "ensureRouterConfigured", "hasMidConversationSystemBeta"];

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
const routerBlock = (i, fg, perTurn, options, wrap, midConv) => `${i}${MARK} (meow-router-session.js): a foreground main request hands the router the level the
${i}// user's setting resolves to for it (its per-turn effort), whether it can carry the marker and the effort
${i}// line (the per-message beta, and mid-conversation system messages for the body model its messages are
${i}// normalized for: without them upstream folds the line into the tool result), how it would resolve
${i}// another level, the model's ceiling, the permission layer's turn effort (a cap) and a hook's (a hold);
${i}// the level the router returns is its own turn effort, below
${i}let meowRouter = ${fg} ? levelForRequest({
${i}  model: ${options}.model,
${i}  baseline: ${perTurn},
${i}  perMessage: meowPerMessage() && ${wrap}(() => hasMidConversationSystemBeta(${midConv})),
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
const loopImport = (file) => `import { onToolCallsDispatched, onToolResults, stepLine } from "${specifier(file, "meow-router-session.js")}";`;
const LOOP_CALLS = ["onToolCallsDispatched", "onToolResults", "stepLine"];
const LOOP_NAMES = [...LOOP_CALLS, "createUserMessage"];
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
    out = out.slice(0, at.line.at) + lineBlock(at.line.i, n) + out.slice(at.line.at);
    out = out.slice(0, at.results.at) + resultsBlock(at.results.i, n) + out.slice(at.results.at);
    out = out.slice(0, at.dispatch.at) + dispatchBlock(at.dispatch.i, n) + out.slice(at.dispatch.at);
    tree.write(file, text.slice(0, at.a) + out + text.slice(at.b));
  }
  ensureImport(tree, file, loopImport(file));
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
  if (fn.slice(at.line.after, at.line.at) !== line) throw new AnchorMissing(`${file}: the router's effort line (stepLine) does not join the step's results between the end-turn message and the next request's checkpoint`);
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
  const run = ({ main = true, source = "repl_main_thread", level, thinking = { type: "adaptive" }, hook, turnEffort, perMessage = true, midConversation = true }) => {
    const calls = [];
    const asked = [];
    const router = { effort: level, ran() {} };
    let r;
    try {
      r = runEffortSlice(slice, standIns({
        [n.options]: { model: "m", effortValue: "high", turnEffort, hookEffortValue: hook, agentId: main ? undefined : "a1", querySource: main ? source : "agent:custom", agentContext: { agentType: main ? "main" : "subagent" }, credentials: CREDENTIALS },
        [isMainContext]: (c) => c.agentType === "main",
        [n.thinking]: thinking, [n.betas]: perMessage ? [BETA] : [], [n.beta]: BETA, [n.model]: "m", [n.bodyModel]: "m", [midConv]: FACTS,
        [n.wrap]: (f) => f(), [n.cap]: (l) => l,
        resolveEffortLevel: (m, value, o = {}) => o.hookEffortValue ?? o.turnEffort ?? value,
        supportsEffort: () => true, normalizeEffortLevel: (l) => l, supportsPerTurnEffort: () => true, resolveModelIdentity: (m) => m,
        hasMidConversationSystemBeta: (m) => (asked.push(m), midConversation),
        ownTurnEffort: () => undefined,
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
  const run = async (main, messages, dispatched) => {
    const calls = [];
    let yielded = [];
    let threw = null;
    try {
      yielded = await runLoopBlock(code, { [n.isMainThread]: main, [n.assistantMessages]: messages, [n.toolUseBlocks]: uses, onToolCallsDispatched: (args) => (calls.push(args), dispatched?.()) });
    } catch (e) {
      threw = e?.message ?? String(e);
    }
    return { calls, yielded, threw };
  };
  const main = await run(true, response);
  const args = main.calls[0];
  if (main.threw || main.calls.length !== 1 || Object.keys(args).sort().join() !== "assistantText,messageUuid,thinkingMs,toolUses") fail("a main step starts one decision, with assistantText, toolUses, messageUuid and thinkingMs", main);
  if (args.toolUses.length !== 2 || args.toolUses[0] !== read || args.toolUses[1] !== grep) fail("with all the step's tool calls", args.toolUses);
  const text = Array.isArray(args.assistantText) ? args.assistantText.filter((b) => b?.type === "text").map((b) => b.text) : args.assistantText;
  if (JSON.stringify(text) !== JSON.stringify(["Reading both."])) fail("with the response's text, not an API error's", text);
  if (args.messageUuid !== "a1" || args.thinkingMs !== 1500) fail("with the response's first uuid and all its thinking time", [args.messageUuid, args.thinkingMs]);
  const quick = await run(true, [reply("b1", read)]);
  if (quick.calls[0]?.thinkingMs !== undefined || quick.calls[0].messageUuid !== "b1") fail("a response without thinking has no thinking time", quick.calls[0]);
  const other = await run(false, response);
  if (other.calls.length || other.yielded.length || other.threw) fail("another loop's step starts no decision", other);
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
  const run = async (main, { line = () => LINE, make } = {}) => {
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
  const none = await run(true, { line: () => null });
  if (none.asked !== 1 || none.made.length || none.yielded.length || none.toolResults.length !== 1) fail("no line adds nothing", none);
  const other = await run(false);
  if (other.asked || other.yielded.length || other.toolResults.length !== 1 || other.threw) fail("another loop never asks for a line", other);
  for (const [what, opts] of [
    ["a router that throws", { line: () => { throw new Error("x"); } }],
    ["a message that can't be made", { make: () => { throw new Error("x"); } }],
  ]) {
    const got = await run(true, opts);
    if (got.threw || got.yielded.length || got.toolResults.length !== 1) fail(`${what} adds nothing and never stops the loop`, got);
  }
}

export default {
  id: "effort-router",
  description: "the effort router: each main-session request waits for the turn-start decision where it must, runs at the level the router committed (per-message marker), reports the level it went out at and its usage; the query loop starts each step's decision as its tools run, reports their results, and adds the effort line where the level changes",
  async apply(tree) {
    patchEngine(tree);
    patchUsage(tree);
    patchLoop(tree);
  },
  async assert(tree) {
    const file = engineFile(tree);
    const text = tree.read(file);
    for (const s of engineImports(file)) if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    const at = locate(text, file);
    for (const name of [...ENGINE_NAMES, at.classify, at.isMainContext]) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the effort router uses it`);
    const { body, start } = at;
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
    if (!ltext.includes(loopImport(lfile))) throw new AnchorMissing(`${lfile}: missing ${loopImport(lfile)}`);
    for (const name of LOOP_NAMES) if (!moduleBound(ltext, name)) throw new AnchorMissing(`${lfile}: ${name} is not bound at module level where the effort router uses it`);
    const loop = loopCode(ltext, lfile);
    for (const name of LOOP_CALLS) if (callCount(ltext, name) !== 1) throw new AnchorMissing(`${lfile}: the query loop does not call ${name} exactly once`);
    await checkDispatch(loop.dispatch, loop.names, lfile);
    await checkResults(loop.results, loop.names, lfile);
    await checkLine(loop.line, loop.names, lfile);
  },
};
