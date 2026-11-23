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
// Every local the inserted code uses is captured from the builder's own text; module-level names
// are checked to be bound at module level. The assert runs the effort code (patch 54's slice) with
// a stand-in router and the wait block with stand-ins, so it checks what the code does.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";
import { effortSlice, runEffortSlice, standIns } from "./54-fork-effort.js";

const MARK = "// meowcode: effort router";

// ---- the engine -------------------------------------------------------------------------------
const engineFile = (tree) => fileWith(tree, "? formatLocalDateTime(new Date(), getSessionTimeZone())", "meowcode-engine.js");
const engineImports = (file) => [
  `import { beforeRequest, levelForRequest } from "${specifier(file, "meow-router-session.js")}";`,
  `import { ensureRouterConfigured } from "${specifier(file, "meow-router-query.js")}";`,
];
const ENGINE_NAMES = ["beforeRequest", "levelForRequest", "ensureRouterConfigured"];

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

// module-level names (imports, classes, functions) only; every local is captured
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${escapeRe(name)}\\b|^import \\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\} from`, "m").test(text);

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
const waitBlock = (i, isMain) => `${i}${MARK}: a main request waits for the turn-start decision (mode on, the turn's
${i}// first request only). It is async, so it stays out of the effort code below, which runs synchronously.
${i}if (${isMain}) {
${i}  try {
${i}    ensureRouterConfigured();
${i}    await beforeRequest();
${i}  } catch {}
${i}}
`;
const routerBlock = (i, fg, perTurn, options) => `${i}${MARK} (meow-router-session.js): a foreground main request hands the router the level the
${i}// user's setting resolves to for it (its per-turn effort), whether it can carry the marker, how it would
${i}// resolve another level, the model's ceiling, the permission layer's turn effort (a cap) and a hook's
${i}// (a hold); the level the router returns is its own turn effort, below
${i}let meowRouter = ${fg} ? levelForRequest({
${i}  model: ${options}.model,
${i}  baseline: ${perTurn},
${i}  perMessage: meowPerMessage(),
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
  const decl = /^( *)/.exec(body.slice(start))[1];
  return { a, b, body, start, n, slice, isMain: main[1], classify: main[2], own, ownText, i, perTurn, options, fg: fg[1], isMainContext: fg[2], sent, sentText, si, refused, hint, decl };
}

function patchEngine(tree) {
  const file = engineFile(tree);
  const text = tree.read(file);
  if (!text.includes(MARK)) {
    const at = locate(text, file);
    const { body, start, own, ownText, sent, sentText } = at;
    // from the end back, so each position still holds
    let out = body.slice(0, sent.index + sentText.length) + ranBlock(at.si, at.hint, at.refused) + body.slice(sent.index + sentText.length);
    out = out.slice(0, own.index) + routerBlock(at.i, at.fg, at.perTurn, at.options) + ownLine(ownText) + out.slice(own.index + ownText.length);
    out = out.slice(0, start) + waitBlock(at.decl, at.isMain) + out.slice(start);
    tree.write(file, text.slice(0, at.a) + out + text.slice(at.b));
  }
  for (const s of engineImports(file)) ensureImport(tree, file, s);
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
// and applies the level it returns as its turn effort (in the marker only); an agent's request
// never asks.
function checkRouterSlice(etext, file, isMainContext) {
  const slice = effortSlice(etext, file);
  const n = slice.names;
  const BETA = { header: "per-message-effort" };
  const CREDENTIALS = { accessToken: "t" };
  const run = ({ main = true, source = "repl_main_thread", level, thinking = { type: "adaptive" }, hook, turnEffort, perMessage = true }) => {
    const calls = [];
    const router = { effort: level, ran() {} };
    let r;
    try {
      r = runEffortSlice(slice, standIns({
        [n.options]: { model: "m", effortValue: "high", turnEffort, hookEffortValue: hook, agentId: main ? undefined : "a1", querySource: main ? source : "agent:custom", agentContext: { agentType: main ? "main" : "subagent" }, credentials: CREDENTIALS },
        [isMainContext]: (c) => c.agentType === "main",
        [n.thinking]: thinking, [n.betas]: perMessage ? [BETA] : [], [n.beta]: BETA, [n.model]: "m", [n.bodyModel]: "m",
        [n.wrap]: (f) => f(), [n.cap]: (l) => l,
        resolveEffortLevel: (m, value, o = {}) => o.hookEffortValue ?? o.turnEffort ?? value,
        supportsEffort: () => true, normalizeEffortLevel: (l) => l, supportsPerTurnEffort: () => true, resolveModelIdentity: (m) => m,
        ownTurnEffort: () => undefined,
        levelForRequest: (req) => (calls.push(req), router),
      }), ["meowRouter"]);
    } catch (e) {
      throw new AnchorMissing(`${file}: the router's level, run: the effort code throws (${e?.message ?? e})`);
    }
    return { ...r, calls, router };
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
  const sdk = run({ level: undefined, source: "sdk" });
  if (sdk.calls[0]?.querySource !== "sdk" || sdk.perTurn !== "high") fail("an sdk request tells the router its source (the router then stands aside)", sdk.calls[0]);
  const agent = run({ main: false, level: "low" });
  if (agent.calls.length !== 0 || agent.perTurn !== "high" || agent.meowRouter !== undefined) fail("an agent's request never asks the router", agent);
  const off = run({ level: undefined, thinking: { type: "disabled", mechanical: true } });
  if (off.calls[0]?.baseline !== undefined || off.calls[0].levelFor("low") !== undefined || off.perTurn !== undefined) fail("with thinking off there is no level to route", off.calls[0]);
}

export default {
  id: "effort-router",
  description: "the effort router: each main-session request waits for the turn-start decision where it must, then runs at the level the router committed (per-message marker), and reports the level it went out at",
  async apply(tree) {
    patchEngine(tree);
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
    const router = routerBlock(at.i, at.fg, at.perTurn, at.options);
    if (!at.ownText.endsWith(" ?? meowRouter?.effort;\n") || body.slice(at.own.index - router.length, at.own.index) !== router) throw new AnchorMissing(`${file}: a foreground main request does not take the router's level as its own turn effort`);
    if (!at.slice.code.includes(router)) throw new AnchorMissing(`${file}: the router's level is not asked for inside the request's effort code`);
    // the level the request went out at, once its body is built
    const ran = ranBlock(at.si, at.hint, at.refused);
    if (!body.startsWith(ran, at.sent.index + at.sentText.length)) throw new AnchorMissing(`${file}: the request does not report the level it went out at (meowRouter?.ran(...)) where its body's effort is read`);
    checkRouterSlice(text, file, at.isMainContext);
  },
};
