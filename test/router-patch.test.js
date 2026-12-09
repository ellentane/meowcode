// Patch 74 (the effort router) on the files a build produced: where the request builder waits for
// the router, asks it for the level and reports the level it sent; where logApiSuccess reports a
// main request's usage; where the query loop starts a step's decision, reports its results, adds
// the effort line and shows each change as a row; where the turn controller starts and ends the
// router's turn; where the footer, the spinner and the transcript show its level; where /clear and
// compaction reset it; how /route is registered; that self-routing is gone; that its assert
// catches the wiring going wrong; and that it rebuilds every file from ones without it.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the router fails.
// The registry reads (patches 54 and 74 ask it of registry ids) go to a temp config dir.
import "./support/provider-env.js";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import forkEffort, { effortSlice } from "../customize/patches/54-fork-effort.js";
import patch, { labelCode, loopCode, resetCode, runCode, runLoopBlock, spinnerCode, turnCode } from "../customize/patches/74-effort-router.js";
import { link } from "./upstream-link.js";
import { sameCode } from "./support/patch-tree.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;
const ENGINE = "meowcode-engine.js";
const LOOP = "agent/messaging/queued-prompt-host-hooks.js";
const SESSION = "ui/screens/main-session.js";
const RENDERER = "ui/components/messages/message-renderer.js";
// (from 2.1.337 the spinner is a component of the session's module, so it is in the session's file)
const FILES = { engine: ENGINE, loop: LOOP, session: SESSION, renderer: RENDERER };

const roots = [];
afterAll(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

const built = {};
const read = (rel) => (built[rel] ??= fs.readFileSync(path.join(SRC, rel), "utf8"));
const engine = () => read(ENGINE);
const loop = () => read(LOOP);
const session = () => read(SESSION);
const renderer = () => read(RENDERER);

// a tree of the files the patch touches, as given (the built ones by default), by FILES' keys
function routerTree(given = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "router-patch-"));
  roots.push(root);
  for (const [key, rel] of Object.entries(FILES)) {
    const text = given[key] ?? read(rel);
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return openTree(root);
}

// The engine without this patch: its imports, the wait, the router's level, the report and the
// usage taken out again.
function unpatchEngine(text) {
  const out = text
    .replace('import { beforeRequest, levelForRequest, recordUsage } from "./meow-router-session.js";\n', "")
    .replace('import { ensureRouterConfigured } from "./meow-router-query.js";\n', "")
    .replace('import { registryEntry } from "./meow-models.js";\n', "")
    .replace(/^( *)\/\/ meowcode: effort router: a main request waits[^\n]*\n\1\/\/[^\n]*\n\1if \(\w+\) \{\n\1  try \{\n\1    ensureRouterConfigured\(\);\n\1    await beforeRequest\(\);\n\1  \} catch \{\}\n\1\}\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\)[^\n]*\n(?:\1\/\/[^\n]*\n)*\1let meowRouter = [^\n]*\n(?:\1  [^\n]*\n)*\1\}\) : undefined;\n/m, "")
    .replace(" ?? meowRouter?.effort;\n", ";\n")
    .replace(/^( *)\/\/ meowcode: effort router: the level this request goes out at[^\n]*\n\1meowRouter\?\.ran\([^\n]*\);\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router: the main request's usage[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n\1  try \{\n\1    recordUsage\([^\n]*\);\n\1  \} catch \{\}\n\1\}\n/m, "")
    .replace('import { onReset } from "./meow-router-session.js";\n', "")
    .replace(/^ *try \{ onReset\(\); \} catch \{\} \/\/ meowcode: effort router[^\n]*\n/m, "")
    .replace(/^var routeCommand = \{\n(?:  [^\n]*\n)*\};\n/m, "")
    .replaceAll("updateCommand, routeCommand, ", "updateCommand, ");
  if (/meowRouter|\/\/ meowcode: effort router|\bbeforeRequest\b|\bensureRouterConfigured\b|\brecordUsage\b|\bonReset\b|\brouteCommand\b|import \{ registryEntry \}|registryEntry\(\w+\.model\)/.test(out)) throw new Error("the engine still holds some of patch 74 after taking it out");
  return out;
}

// The query loop without this patch: its import and its three blocks taken out again.
function unpatchLoop(text) {
  let out = text.replace('import { onToolCallsDispatched, onToolResults, stepLine } from "../../meow-router-session.js";\n', "").replace('import { takeRouterRows } from "../../meow-router-rows.js";\n', "");
  // each block: its comment, then `if (<main thread>) {` to the brace at its own indentation
  const block = /^( *)\/\/ meowcode: effort router \(meow-router-session\.js\)[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \([^\n]*\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m;
  for (let k = 0; k < 3; k++) out = out.replace(block, "");
  if (/meowcode: effort router|onToolCallsDispatched|onToolResults|stepLine|meowLine|takeRouterRows/.test(out)) throw new Error("the query loop still holds some of patch 74 after taking it out");
  return out;
}

// The spinner without this patch: its import taken out and upstream's suffix line put back. It is
// a component of the session's module, so it is taken out of the session's text.
function unpatchSpinner(text) {
  return text
    .replace('import { routerSuffix } from "../../meow-router-ui.js";\n', "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-ui\.js\): the main agent's[^\n]*\n(?:\1\/\/[^\n]*\n)*\1let meowRouterLevel = useRouterLevel\(\);\n\1let meowSpinnerLevel = [^\n]*\n(\1let [^\n]*\n)\1[\w$]+ = routerSuffix\([^\n]*\n/m, (m, i, line) => line.replaceAll("meowSpinnerLevel ?? ", ""));
}

// The turn controller, the footer and the spinner without this patch: its imports, the turn's start
// and end, the footer's labels and the spinner's suffix taken out again.
function unpatchSession(text) {
  const out = unpatchSpinner(text)
    .replace('import { onUserTurn, endTurn } from "../../meow-router-session.js";\n', "")
    .replace('import { ensureRouterConfigured } from "../../meow-router-query.js";\n', "")
    .replace('import { useRouterLevel, routerLabel, turnLevel, lastReplyText } from "../../meow-router-ui.js";\n', "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): the router's turn this run starts[^\n]*\n\1let meowRouterTurn;\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): every main turn[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): the turn the router started[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(meowRouterTurn\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-ui\.js\): the router's level beside[^\n]*\n(?:\1\/\/[^\n]*\n)*\1let meowRouterLevel = useRouterLevel\(\);\n\1[\w$]+ = routerLabel\([^\n]*\n\1[\w$]+ = routerLabel\([^\n]*\n/m, "");
  if (/meowRouter|effort router|routerLabel|onUserTurn|endTurn\(|lastReplyText|meowSpinnerLevel|routerSuffix|useRouterLevel/.test(out)) throw new Error("the turn controller still holds some of patch 74 after taking it out");
  return out;
}

// The transcript's system-message component without this patch: its row and import taken out.
function unpatchRenderer(text) {
  const out = text.replace('import { routerRow } from "../../../meow-router-ui.js";\n', "").replace(/^ *if \(arguments\[0\]\?\.message\?\.subtype === "meow_router"[^\n]*\n/m, "");
  if (/routerRow|meow_router|effort router/.test(out)) throw new Error("the renderer still holds some of patch 74 after taking it out");
  return out;
}

// The loop's prepareQueryTurn, from its header to its closing brace.
function prepareQueryTurn(text) {
  const at = text.indexOf('markQueryCheckpoint("query_recursive_call");');
  const start = text.lastIndexOf("\nasync function* ", at) + 1;
  return text.slice(start, text.indexOf("\n}\n", at) + 3);
}

suite("patch 74: the request builder", () => {
  test("a built engine waits for the router before its effort code, and asks it for the level inside", () => {
    const text = engine();
    const slice = effortSlice(text);
    expect(slice.code.includes("let meowRouter = ")).toBe(true);
    expect(/levelForRequest\(\{\n(?: +[^\n]*\n)*? +hookEffort: \w+\.hookEffortValue,\n/.test(slice.code)).toBe(true);
    expect(/let meowOwnEffort = \w+ === undefined \? undefined : ownTurnEffort\(\w+\.agentId\) \?\? meowRouter\?\.effort;\n/.test(slice.code)).toBe(true);
    // it can carry the marker and the line only with mid-conversation system messages for the body
    // model its messages are normalized for (without them upstream folds the line into the result)
    // a registry id's is its registry entry's effortPerRequest instead (it takes no line, and its
    // effort goes top-level)
    const gate = /\n +perMessage: foreignProviderOf\((\w+)\.model\) \? registryEntry\(\1\.model\)\?\.effortPerRequest === true : meowPerMessage\(\) && \w+\(\(\) => hasMidConversationSystemBeta\((\w+)\)\),\n/.exec(slice.code);
    expect(gate).not.toBeNull();
    expect(slice.code).toContain(`  model: ${gate[1]}.model,\n`);
    for (const name of ["foreignProviderOf", "registryEntry"]) expect(text).toContain(`import { ${name} } from "./meow-models.js";\n`);
    const at0 = text.indexOf(slice.code);
    const builder0 = text.slice(text.lastIndexOf("\nasync function", at0), text.indexOf("\n}\n", at0));
    expect(new RegExp(`\\n( *)let \\w+ = \\{\\n\\1  model: \\w+\\.model,\\n\\1  bodyModel: ${gate[2]},\\n`).test(builder0)).toBe(true);
    expect(/^import \{[^}]*\bhasMidConversationSystemBeta\b[^}]*\} from/m.test(text)).toBe(true);
    // the slice runs synchronously; the wait ends right where it starts
    expect(/beforeRequest|\bawait\b/.test(slice.code)).toBe(false);
    const at = text.indexOf(slice.code);
    expect(text.slice(at - 400, at)).toMatch(/\n( *)if \((\w+)\) \{\n\1  try \{\n\1    ensureRouterConfigured\(\);\n\1    await beforeRequest\(\);\n\1  \} catch \{\}\n\1\}\n$/);
    // on the builder's own main-query test, which leaves out agents and auxiliary sources
    const isMain = /\n *if \((\w+)\) \{\n *try \{\n *ensureRouterConfigured\(\);\n *await beforeRequest\(\);/.exec(text.slice(at - 400, at))[1];
    expect(new RegExp(`let ${isMain} = [\\w$]+\\(\\w+\\.querySource\\) === "main" && !\\w+\\.agentId;\\n`).test(text.slice(0, at))).toBe(true);
    // the level it went out at, where its body's effort is read
    expect(/\n( *)\w+ = \w+\.effort \?\? null;\n\1\/\/ meowcode: effort router: [^\n]*\n\1meowRouter\?\.ran\(\w+ \?\? \w+\);\n/.test(text.slice(at))).toBe(true);
  });

  test("the main pool has no Route tool and turns carry no note", () => {
    // self-routing's patches and module are gone, and nothing in the tree imports or calls them
    for (const f of ["62-self-routing.js", "63-route-stats.js"]) expect(fs.existsSync(new URL(`../customize/patches/${f}`, import.meta.url))).toBe(false);
    expect(fs.existsSync(new URL("../customize/added/src/meow-route.js", import.meta.url))).toBe(false);
    expect(fs.existsSync(path.join(SRC, "meow-route.js"))).toBe(false);
    for (const rel of Object.values(FILES)) {
      const text = read(rel);
      expect(text.includes("meow-route.js")).toBe(false);
      expect(/\/\/ meowcode: (?:self-routing|route log)/.test(text)).toBe(false);
      expect(/\b(?:RouteTool|routeTurnNote|routeEvent|beginRouteTurn|endRouteTurn|recordMainLoopUsage|meowSelfRouting|meowTurnNote|routedEffortLabel|routedEffortSuffix|useRoutedEffort)\b/.test(text)).toBe(false);
    }
    // the main session's tool pool is upstream's: its cache key holds nothing of ours
    const text = session();
    const key = /^( *)let (\w+) = \{\n *toolPermissionContext: (\w+)\.toolPermissionContext,\n/m.exec(text);
    expect(key).not.toBeNull();
    expect(text.slice(key.index, text.indexOf(".toolPoolCache = {", key.index)).includes("meow")).toBe(false);
    // the turn adds nothing to its new messages: the router's turn reads them, and the effort line
    // is the query loop's, mid-loop only
    const { start } = turnCode(text);
    expect(/\.push\(|createUserMessage/.test(start)).toBe(false);
    // the request builder holds the router's level, not a route's
    const etext = engine();
    const at = etext.indexOf(effortSlice(etext).code);
    const builder = etext.slice(Math.max(etext.lastIndexOf("\nasync function", at), etext.lastIndexOf("\nfunction", at)), etext.indexOf("\n}\n", at));
    expect(builder.includes("let meowRouter = ")).toBe(true);
    expect(builder.includes("meowRoute?.ran(")).toBe(false);
    expect(/^import \{[^}]*\bmainRouteRequest\b/m.test(etext)).toBe(false);
  });

  test("the loop's insertions sit at their anchors", () => {
    const text = loop();
    expect(text).toContain('import { onToolCallsDispatched, onToolResults, stepLine } from "../../meow-router-session.js";\n');
    const fn = prepareQueryTurn(text);
    // the step's calls: once the response has streamed, just before the remaining results are
    // collected, which only a step with tool calls reaches (the no-tool path has returned); on
    // prepareQueryTurn's main-thread test, declared before the loop
    const dispatch = new RegExp(`\\n( *)if \\((\\w+)\\) \\{\\n\\1  try \\{\\n\\1    let meowReply = (\\w+)\\.filter\\([^\\n]*\\n\\1    onToolCallsDispatched\\(\\{\\n\\1      assistantText: [^\\n]*\\n\\1      toolUses: (\\w+),\\n(?:\\1      [^\\n]*\\n){2}\\1    \\}\\);\\n\\1  \\} catch \\{\\}\\n\\1  // meowcode: effort router \\(meow-router-rows\\.js\\)[^\\n]*\\n\\1  //[^\\n]*\\n\\1  yield\\* takeRouterRows\\(\\);\\n\\1\\}\\n\\1let \\w+ = \\w+\\.streamingToolExecutor\\.getRemainingResults\\(\\);\\n`).exec(fn);
    expect(dispatch).not.toBeNull();
    const isMain = dispatch[2];
    const declared = new RegExp(`\\n *let ${isMain} = (\\w+) && !\\w+\\.toolUseContext\\.agentId;\\n`).exec(fn);
    expect(declared).not.toBeNull();
    expect(new RegExp(`\\n *let ${declared[1]} = (\\w+)\\.startsWith\\("repl_main_thread"\\) \\|\\| \\1 === "sdk";\\n`).test(fn.slice(0, declared.index + 1))).toBe(true);
    expect(declared.index).toBeLessThan(fn.indexOf("\n  async function* "));
    expect(fn.search(/\n *if \(!\w+\.needsFollowUp\) \{\n/)).toBeLessThan(dispatch.index);
    // the step's results: right after the tools' checkpoint, joined to the same calls
    const results = new RegExp(`\\n( *)markQueryCheckpoint\\("query_tool_execution_end"\\);\\n\\1// meowcode: effort router [^\\n]*\\n(?:\\1//[^\\n]*\\n)*\\1if \\(${isMain} && !(\\w+)\\.abortController\\.signal\\.aborted\\) \\{\\n\\1  try \\{\\n\\1    let meowBlocks = (\\w+)\\.flatMap\\([^\\n]*meowMessage\\.toolDenialKind[^\\n]*\\n\\1    onToolResults\\(\\{\\n\\1      results: ${dispatch[4]}\\.flatMap\\((?:[^\\n]*\\n){2}[^\\n]*toolDenialKind: meowResult\\.meowDenial \\}\\] : \\[\\];\\n(?:[^\\n]*\\n){4}\\1if \\(${isMain} && !\\2\\.abortController\\.signal\\.aborted\\) \\{\\n`).exec(fn);
    expect(results).not.toBeNull();
    // the line: after the end-turn message, just before the next request's checkpoint, yielded
    // and added to the same results the next request is built from
    const toolResults = results[3];
    const line = new RegExp(`\\n( *)if \\((\\w+)\\) \\{\\n\\1  yield \\2;\\n\\1  ${toolResults}\\.push\\(\\2\\);\\n\\1\\}\\n\\1// meowcode: effort router [^\\n]*\\n(?:\\1//[^\\n]*\\n)*\\1if \\(${isMain}\\) \\{\\n\\1  let meowLine;\\n\\1  try \\{\\n\\1    let meowText = stepLine\\(\\);\\n\\1    meowLine = meowText \\? createUserMessage\\(\\{\\n\\1      content: meowText,\\n\\1      isMeta: true,\\n\\1      turnCompanion: true,\\n\\1      now: (\\w+)\\.now,\\n\\1      uuidFn: \\3\\.uuid\\n\\1    \\}\\) : undefined;\\n\\1  \\} catch \\{\\}\\n\\1  if \\(meowLine\\) \\{\\n\\1    yield meowLine;\\n\\1    ${toolResults}\\.push\\(meowLine\\);\\n\\1  \\}\\n\\1  // meowcode: effort router \\(meow-router-rows\\.js\\)[^\\n]*\\n\\1  yield\\* takeRouterRows\\(\\);\\n\\1\\}\\n(?:\\1if \\(!\\w+\\.agentId && !\\w+\\(\\w+\\)\\) \\{\\n\\1  \\w+\\(\\);\\n\\1\\}\\n)?\\1markQueryCheckpoint\\("query_recursive_call"\\);\\n(?:[^\\n]*\\n){1,20}? *messages: \\[\\.\\.\\.\\w+, \\.\\.\\.${dispatch[3]}, \\.\\.\\.${toolResults}\\],\\n`).exec(fn);
    expect(line).not.toBeNull();
    // the line's clock and uuids are the end-turn message's
    expect(new RegExp(`deps: ${line[3]},\\n *makeUserMessage: createUserMessage\\n`).test(fn.slice(results.index, line.index))).toBe(true);
    // in order, each once
    expect(dispatch.index).toBeLessThan(results.index);
    expect(results.index).toBeLessThan(line.index);
    for (const name of ["onToolCallsDispatched(", "onToolResults(", "stepLine("]) expect(text.split(name).length).toBe(2);
    expect(text.split("yield* takeRouterRows();").length).toBe(3);
    // the loop module, which headless and SDK runs load, holds no renderer: its static imports
    // reach neither meow-router-ui.js nor ink's screen renderer
    const closure = new Set();
    const walk = (rel) => {
      if (closure.has(rel)) return;
      closure.add(rel);
      let t;
      try {
        t = read(rel);
      } catch {
        return;
      }
      for (const m of t.matchAll(/^(?:import|export)\s[^;]*?from\s+"(\.[^"]+)";?$/gm)) walk(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    };
    walk(LOOP);
    expect(closure.has("meow-router-rows.js")).toBe(true);
    expect(closure.has("meow-router-ui.js")).toBe(false);
    expect(closure.has("vendor/ink/screen-renderer.js")).toBe(false);
    expect(text).toContain('import { takeRouterRows } from "../../meow-router-rows.js";\n');

    // the usage: in logApiSuccess, for its main-loop requests, just before the session totals
    const etext = engine();
    expect(etext).toContain('import { beforeRequest, levelForRequest, recordUsage } from "./meow-router-session.js";\n');
    const at = etext.indexOf("\nfunction logApiSuccess(");
    const success = etext.slice(at, etext.indexOf("\n}\n", at));
    const usage = /\n *let (\w+) = isTrackedMainThreadSource\(\w+, [^\n]*\);\n(?:[^\n]*\n){1,8}?( *)\/\/ meowcode: effort router: the main request's usage[^\n]*\n(?:\2\/\/[^\n]*\n)*\2if \(\1\) \{\n\2  try \{\n\2    recordUsage\(\{ usage: (\w+), costUsd: (\w+), requestId: (\w+), ms: (\w+), ttftMs: (\w+) \}\);\n\2  \} catch \{\}\n\2\}\n\2recordApiUsageTotals\(\3, \1\);\n/.exec(success);
    expect(success.includes("recordMainLoopUsage")).toBe(false);
    expect(usage).not.toBeNull();
    // each is logApiSuccess's own parameter: usage, costUSD, requestId, durationMs, ttftMs
    const params = success.slice(0, success.indexOf(") {\n"));
    const binds = (key, local) => new RegExp(`\\n *${key}${local === key ? "" : `: ${local}`},?\\n`).test(params);
    expect([["usage", usage[3]], ["costUSD", usage[4]], ["requestId", usage[5]], ["durationMs", usage[6]], ["ttftMs", usage[7]]].every(([key, local]) => binds(key, local))).toBe(true);
    expect(etext.split("recordUsage(").length).toBe(2);
  });

  // about thirty asserts on copies of the 12 MB engine: 4.4 to 8.5 s on a loaded machine, past the
  // 5 s default; its time limit guards against a hang, not against slowness
  test("its assert passes on the built tree and catches the wiring going wrong", async () => {
    await patch.assert(routerTree());
    const engineBroken = {
      "the wait inside the effort code": (t) => t.replace(/^( *)    await beforeRequest\(\);\n/m, "").replace(/^( *)let meowRouter = /m, (m, i) => `${i}await beforeRequest();\n${m}`),
      "the wait not awaited": (t) => t.replace("await beforeRequest();", "beforeRequest();"),
      "a hook's effort not handed on": (t) => t.replace(/(\n +hookEffort: )\w+\.hookEffortValue,\n/, "$1undefined,\n"),
      "the marker without mid-conversation system messages": (t) => t.replace(/(\n +perMessage: [^\n]*meowPerMessage\(\)) && \w+\(\(\) => hasMidConversationSystemBeta\(\w+\)\),\n/, "$1,\n"),
      "a registry id routed on upstream's marker test": (t) => t.replace(/(\n +perMessage: )foreignProviderOf\(\w+\.model\) \? registryEntry\(\w+\.model\)\?\.effortPerRequest === true : /, "$1"),
      "a registry id routed whatever its effortPerRequest": (t) => t.replace("?.effortPerRequest === true : ", "?.effortPerRequest !== undefined : "),
      "a registry id's effortPerRequest read loosely": (t) => t.replace("?.effortPerRequest === true : ", "?.effortPerRequest : "),
      "registryEntry not imported": (t) => t.replace('import { registryEntry } from "./meow-models.js";\n', ""),
      "a registry id's own effort in the marker": (t) => t.replace(/let meowPerMessage = \(\) => !foreignProviderOf\(\w+\) && /, "let meowPerMessage = () => "),
      "the router's level not applied": (t) => t.replace(" ?? meowRouter?.effort;\n", ";\n"),
      "no report of the level sent": (t) => t.replace(/^ *meowRouter\?\.ran\([^\n]*\);\n/m, ""),
      "the runtime not imported": (t) => t.replace('import { beforeRequest, levelForRequest, recordUsage } from "./meow-router-session.js";\n', 'import { beforeRequest, levelForRequest } from "./meow-router-session.js";\n'),
      "usage for every request": (t) => t.replace(/^( *)if \((\w+)\) \{\n(\1  try \{\n\1    recordUsage\()/m, "$1if (true) {\n$3"),
      "usage after the session totals": (t) => t.replace(/^( *\/\/ meowcode: effort router: the main request's usage[^\n]*\n(?: *\/\/[^\n]*\n)* *if \(\w+\) \{\n(?: {3,}[^\n]*\n)+? *\}\n)( *recordApiUsageTotals\([^\n]*\n)/m, "$2$1"),
      "usage under the wrong names": (t) => t.replace("costUsd: costUSD, requestId: requestId, ms: durationMs", "costUsd: costUSD, requestId: requestId, ms: ttftMs"),
      "usage not wrapped": (t) => t.replace(/^( *)  try \{\n(\1    recordUsage\([^\n]*\n)\1  \} catch \{\}\n/m, "$2"),
    };
    const loopBroken = {
      "the loop's runtime not imported": (t) => t.replace('import { onToolCallsDispatched, onToolResults, stepLine } from "../../meow-router-session.js";\n', ""),
      "the dispatch outside the main-thread test": (t) => t.replace(/^( *)if \((\w+)\) \{\n(\1  try \{\n\1    let meowReply = )/m, "$1if (true) {\n$3"),
      "the dispatch with one call": (t) => t.replace(/^( *)toolUses: (\w+),\n/m, "$1toolUses: $2.slice(-1),\n"),
      "the dispatch after the tools ran": (t) => {
        const block = /^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): the step's tool calls[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m.exec(t)[0];
        return t.replace(block, "").replace('markQueryCheckpoint("query_tool_execution_end");\n', (m) => m + block);
      },
      "results without is_error": (t) => t.replace(", is_error: meowResult.meowBlock.is_error,", ","),
      "results without the denial": (t) => t.replace(", toolDenialKind: meowResult.meowDenial }", " }"),
      "results after an abort": (t) => t.replace(/^( *)if \((\w+) && !\w+\.abortController\.signal\.aborted\) \{\n(\1  try \{\n\1    let meowBlocks = )/m, "$1if ($2) {\n$3"),
      "the line not yielded": (t) => t.replace(/^( *)yield meowLine;\n/m, ""),
      "the line not added to the step's results": (t) => t.replace(/^( *)\w+\.push\(meowLine\);\n/m, ""),
      "the line not meta": (t) => t.replace(/^( *)content: meowText,\n\1isMeta: true,\n/m, "$1content: meowText,\n"),
      "the line after the next request's checkpoint": (t) => {
        const block = /^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): the next request is built[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m.exec(t)[0];
        return t.replace(block, "").replace('markQueryCheckpoint("query_recursive_call");\n', (m) => m + block);
      },
      "the line's router call not wrapped": (t) => t.replace(/^( *)let meowLine;\n\1try \{\n/m, "$1let meowLine;\n$1{\n").replace(/^( *)\}\) : undefined;\n\1\} catch \{\}\n/m, "$1}) : undefined;\n$1}\n"),
    };
    const sessionBroken = {
      "the turn's runtime not imported": (t) => t.replace('import { onUserTurn, endTurn } from "../../meow-router-session.js";\n', ""),
      "a headless run starts a turn": (t) => t.replace("if (!isNonInteractive()) {", "if (true) {"),
      "the turn's end without its token": (t) => t.replace("endTurn({ turn: meowRouterTurn, ", "endTurn({ "),
      "the last reply not bounded by the turn": (t) => t.replace(/lastReplyText\((\w+)\.getSnapshot\(\), \w+\[0\]\?\.uuid \?\? null\)/, "lastReplyText($1.getSnapshot())"),
      "the turn's token not kept": (t) => t.replace("meowRouterTurn = onUserTurn({", "onUserTurn({"),
      "the router not configured first": (t) => t.replace(/^( *)ensureRouterConfigured\(\);\n(\1meowRouterTurn = onUserTurn\(\{)/m, "$2"),
      "every turn the user's": (t) => t.replace(/(\n +human: )\w+\.some\(isHumanUserMessage\),\n/, "$1true,\n"),
      "the baseline without the turn's effort": (t) => t.replace(/(baseline: turnLevel\(\{ model: \w+, turnEffort: )\w+,/, "$1undefined,"),
      "the turn's start before the screen's refusal": (t) => {
        const block = /^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): every main turn[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m.exec(t)[0];
        return t.replace(block, "").replace(/^( *)let meowRouterTurn;\n/m, (m, i) => m + block.replace(/^ {6}/gm, i));
      },
      "the turn not declared before the run's try": (t) => t.replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\): the router's turn this run starts[^\n]*\n\1let meowRouterTurn;\n/m, ""),
      "the turn's start not wrapped": (t) => t.replace(/^( *)  try \{\n(\1    if \(!isNonInteractive\(\)\) \{\n)/m, "$1  {\n$2"),
      "the turn's end without the interrupt": (t) => t.replace(/interrupted: \w+\.signal\.aborted, lastReply/, "interrupted: false, lastReply"),
      "the turn's end for every turn": (t) => t.replace("if (meowRouterTurn) {", "if (true) {"),
      "the waiting label without the router": (t) => t.replace(/^( *)([\w$]+) = routerLabel\(\2, [^\n]*\n(\1[\w$]+ = routerLabel\()/m, "$3"),
    };
    const spinnerBroken = {
      "the spinner's import missing": (t) => t.replace('import { routerSuffix } from "../../meow-router-ui.js";\n', ""),
      "every agent's spinner routed": (t) => t.replace(/let meowSpinnerLevel = \w+ \? meowRouterLevel : null;/, "let meowSpinnerLevel = meowRouterLevel;"),
      "the spinner unmarked": (t) => t.replace(/^ *\w+ = routerSuffix\([^\n]*\n/m, ""),
    };
    const rendererBroken = {
      "old route rows not drawn": (t) => t.replace(' || arguments[0]?.message?.subtype === "meow_route"', ""),
      "rows drawn after the memo cache": (t) => {
        const line = /^ *if \(arguments\[0\]\?\.message\?\.subtype === "meow_router"[^\n]*\n/m.exec(t)[0];
        return t.replace(line, "").replace(/^( {2}let \$ = \w+\(\d+\);\n)/m, (m) => m + line);
      },
    };
    Object.assign(engineBroken, {
      "no reset": (t) => t.replace(/^ *try \{ onReset\(\); \} catch \{\} [^\n]*\n/m, ""),
      "the reset not wrapped": (t) => t.replace("try { onReset(); } catch {} //", "onReset(); //"),
      "/route hidden": (t) => t.replace('  name: "route",\n', '  name: "route",\n  isHidden: true,\n'),
      "/route not interactive": (t) => t.replace(/(new Set\(\[updateCommand, )routeCommand, /, "$1"),
    });
    Object.assign(loopBroken, {
      "rows added to the step's results": (t) => t.replace(/(yield meowLine;\n( *)(\w+)\.push\(meowLine\);\n *\}\n(?: *\/\/[^\n]*\n)*) *yield\* takeRouterRows\(\);\n/, (m, head, i, results) => `${head}${i.slice(2)}${results}.push(...takeRouterRows());\n`),
      "no rows at the dispatch": (t) => t.replace(/^ *yield\* takeRouterRows\(\);\n/m, ""),
    });
    const cases = [
      ...Object.entries(engineBroken).map(([what, mutate]) => [what, "engine", mutate]),
      ...Object.entries(loopBroken).map(([what, mutate]) => [what, "loop", mutate]),
      ...Object.entries(sessionBroken).map(([what, mutate]) => [what, "session", mutate]),
      ...Object.entries(spinnerBroken).map(([what, mutate]) => [what, "session", mutate]),
      ...Object.entries(rendererBroken).map(([what, mutate]) => [what, "renderer", mutate]),
    ];
    for (const [what, key, mutate] of cases) {
      const original = read(FILES[key]);
      const changed = mutate(original);
      const files = { [key]: changed };
      expect(changed === original, what).toBe(false);
      let err = null;
      try {
        await patch.assert(routerTree(files));
      } catch (e) {
        err = e;
      }
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  }, 60000);

  test("its assert catches a builder local that shadows the registry imports", async () => {
    // injected just after the builder's main-query test, far from every other anchor
    const inject = (line) => (t) => {
      const out = t.replace(/^( *)let \w+ = [\w$]+\(\w+\.querySource\) === "main" && !\w+\.agentId;\n/m, (m, i) => `${m}${i}${line}\n`);
      expect(out === t).toBe(false);
      return out;
    };
    const cases = {
      "a let registryEntry": inject("let registryEntry = () => ({ effortPerRequest: true });"),
      "a destructured foreignProviderOf": inject("let { foreignProviderOf } = {};"),
      "a parameter named registryEntry": inject("let meowShadow = (registryEntry) => registryEntry;"),
      "a nested function foreignProviderOf": inject("function foreignProviderOf() { return null; }"),
    };
    for (const [what, mutate] of Object.entries(cases)) {
      let err = null;
      try {
        await patch.assert(routerTree({ engine: mutate(engine()) }));
      } catch (e) {
        err = e;
      }
      expect(err, what).toBeInstanceOf(AnchorMissing);
      expect(err.message, what).toMatch(/binds (?:foreignProviderOf|registryEntry) itself, which shadows the import/);
    }
  }, 60000);

  test("apply rebuilds the built tree from one without the router, and changes nothing the second time", async () => {
    const tree = routerTree({ engine: unpatchEngine(engine()), loop: unpatchLoop(loop()), session: unpatchSession(session()), renderer: unpatchRenderer(renderer()) });
    await expect(patch.assert(tree)).rejects.toBeInstanceOf(AnchorMissing);
    await patch.apply(tree);
    for (const rel of Object.values(FILES)) expect(sameCode(tree.read(rel), read(rel)), rel).toBe(true);
    await patch.assert(tree);
    await patch.apply(tree);
    for (const rel of Object.values(FILES)) expect(sameCode(tree.read(rel), read(rel)), rel).toBe(true);
  });
});

// Patch 54 on the files a build produced: an agent's own turn effort never goes in the marker for a
// registry id, and its assert catches the registry test going wrong.
suite("patch 54: a registry id's own turn effort", () => {
  const TOOL = "agent/tools/agent-tool.js";
  const takesFile = () => {
    const files = openTree(SRC).grepFiles("function supportsPerTurnEffort(");
    expect(files).toHaveLength(1);
    return files[0];
  };
  const forkTree = (engineText = engine()) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-effort-"));
    roots.push(root);
    const takes = takesFile();
    for (const [rel, text] of [[ENGINE, engineText], [TOOL, read(TOOL)], [takes, read(takes)]]) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    return openTree(root);
  };

  test("the marker test leaves registry ids out, on the request's body model", () => {
    const text = engine();
    const { names } = effortSlice(text);
    expect(text).toContain('import { foreignProviderOf } from "./meow-models.js";\n');
    const line = new RegExp(`\\n *let meowPerMessage = \\(\\) => !foreignProviderOf\\(${names.bodyModel}\\) && ${names.betas}\\.includes\\(${names.beta}\\) && supportsPerTurnEffort\\(`).exec(text);
    expect(line).not.toBeNull();
  });

  test("its assert passes on the built tree and catches the registry test going wrong", async () => {
    await forkEffort.assert(forkTree());
    const broken = {
      "no registry test": (t) => t.replace(/(let meowPerMessage = \(\) => )!foreignProviderOf\(\w+\) && /, "$1"),
      "the registry test on another model": (t) => t.replace(/(let meowPerMessage = \(\) => !foreignProviderOf\()\w+\)/, "$1undefined)"),
      "the registry test negated": (t) => t.replace(/(let meowPerMessage = \(\) => )!(foreignProviderOf\(\w+\) && )/, "$1$2"),
      "foreignProviderOf not imported": (t) => t.replaceAll('import { foreignProviderOf } from "./meow-models.js";\n', ""),
    };
    // a builder local of the same name would shadow the import the line calls
    const shadowed = engine().replace(/^( *)let \w+ = [\w$]+\(\w+\.querySource\) === "main" && !\w+\.agentId;\n/m, (m, i) => `${m}${i}let foreignProviderOf = () => null;\n`);
    expect(shadowed === engine()).toBe(false);
    await expect(forkEffort.assert(forkTree(shadowed))).rejects.toThrow(/binds foreignProviderOf itself, which shadows the import/);
    for (const [what, mutate] of Object.entries(broken)) {
      const changed = mutate(engine());
      expect(changed === engine(), what).toBe(false);
      let err = null;
      try {
        await forkEffort.assert(forkTree(changed));
      } catch (e) {
        err = e;
      }
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  }, 60000);
});

// The tree's own runtime (meow-router-session.js), configured with stand-ins: the side query (each
// call kept to answer), the settings, the clock, the timers and the log.
async function harness(settings = {}) {
  const runtime = await import(path.join(SRC, "meow-router-session.js"));
  const h = { runtime, t: Date.parse("2026-11-23T10:00:00.000Z"), calls: [], records: [], timers: new Map(), seq: 0 };
  h.settings = { routerMode: "on", routerModel: "haiku-medium", routerTiming: "step", routerRows: true, routerBudget: 20, routerAuditBudget: 5, routerAuditModel: "opus-medium", maxEffort: null, ...settings };
  runtime.configureRouter({
    query: (args) => new Promise((resolve, reject) => h.calls.push({ args, resolve, reject })),
    settings: () => h.settings,
    sessionId: () => "5e551011-0000-4000-8000-0000000000dd",
    now: () => h.t,
    random: () => 0.99,
    timers: {
      setTimeout: (fn, ms) => {
        const id = ++h.seq;
        h.timers.set(id, { at: h.t + (ms ?? 0), fn });
        return { id, unref() {} };
      },
      clearTimeout: (handle) => h.timers.delete(handle?.id),
    },
    log: (r) => (h.records.push(r), true),
    readLog: () => [...h.records],
    envEffort: () => undefined,
    priceOutput: () => 0,
  });
  h.decisions = () => h.calls.filter((c) => c.args.querySource === "meow_router");
  h.answer = async (call, level, reason = "reading test output") => {
    call.resolve({ text: JSON.stringify({ level, confidence: 0.9, kind: "read", reason }), usage: { input_tokens: 900, output_tokens: 40 }, costUsd: 0.0004, model: "claude-haiku-5-5", isError: false });
    for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
  };
  h.request = (baseline = "xhigh") => runtime.levelForRequest({ model: "claude-opus-5-5", baseline, perMessage: true, levelFor: (l) => l, ceiling: "max", querySource: "repl_main_thread", credentials: { token: "t" } });
  h.done = () => runtime.configureRouter({ log: () => true, readLog: () => [] });
  return h;
}
const userMessage = (uuid, text = "Run the tests") => ({ type: "user", uuid, message: { role: "user", content: text } });

suite("patch 74: the turn, the display and the reset", () => {
  test("every main turn starts the router with the turn's baseline", async () => {
    const code = turnCode(session());
    const n = code.names;
    // between the concurrency guard and the turn's model override
    const text = session();
    const run = text.slice(text.indexOf("\n  run = async ("), text.indexOf("\n  };\n", text.indexOf("\n  run = async (")));
    // declared between the concurrency guard and the turn's model override, so the run's end sees it
    const decl = run.indexOf(code.decl);
    expect(decl).toBeGreaterThan(run.indexOf('"tengu_concurrent_onquery_detected"'));
    expect(run.slice(decl + code.decl.length)).toMatch(/^ *this\._turnModelOverride = /);
    expect(run.slice(0, run.indexOf("    try {\n", decl))).toContain(code.decl);
    // started only once the turn goes on to its requests: past the onBeforeQuery hook and the
    // screen's refusal (remote mode, queries off), just before _runImpl, so a turn that sends
    // nothing starts no router turn
    const at = run.indexOf(code.start);
    expect(at).toBeGreaterThan(run.indexOf('"tengu_model_turn_refused_by_screen"'));
    expect(at).toBeGreaterThan(run.search(/if \(!\(await \w+\(input, /));
    expect(run.slice(at + code.start.length)).toMatch(/^ *\w+ = await this\._runImpl\(/);
    expect(run.indexOf(code.start, at + 1)).toBe(-1);
    // run with upstream's own human-message test and the tree's runtime
    const { get } = await link(SRC, ENGINE);
    const isHumanUserMessage = get("isHumanUserMessage");
    const h = await harness();
    try {
      const go = (messages, { main = true, headless = false } = {}) => {
        const seen = [];
        const started = runCode(code.decl + code.start, {
          [n.isMain]: main,
          [n.newMessages]: messages,
          [n.model]: "claude-opus-5-5",
          [n.turnEffort]: "high",
          [n.store]: { getState: () => ({ effortValue: "xhigh" }) },
          isNonInteractive: () => headless,
          isHumanUserMessage,
          resolveSessionEffort: (state) => state.effortValue,
          turnLevel: (args) => (seen.push(args), args.turnEffort ?? args.sessionEffort),
          ensureRouterConfigured: () => seen.push("configured"),
          onUserTurn: (args) => (seen.push(args), h.runtime.onUserTurn(args)),
        }, "return meowRouterTurn;");
        return { started, seen };
      };
      const human = go([userMessage("u1")]);
      expect(typeof human.started).toBe("object");
      expect(human.seen[0]).toBe("configured");
      expect(human.seen[1]).toEqual({ model: "claude-opus-5-5", turnEffort: "high", sessionEffort: "xhigh" });
      expect(human.seen[2]).toMatchObject({ human: true, baseline: "high", model: "claude-opus-5-5" });
      expect(h.decisions()).toHaveLength(1);
      expect(h.decisions()[0].args.userPrompt).toContain("Baseline: high;");
      // a turn the session starts (a task notification) starts one too, as not the user's
      const task = go([{ ...userMessage("n1", "<task-notification>done</task-notification>"), isMeta: true, origin: { kind: "task-notification" } }]);
      expect(task.seen[2].human).toBe(false);
      expect(h.decisions()).toHaveLength(2);
      // a headless or SDK run, and another turn, start none
      for (const opts of [{ headless: true }, { main: false }]) {
        const none = go([userMessage("u2")], opts);
        expect(none.started).toBeUndefined();
        expect(none.seen).toEqual([]);
      }
      expect(h.decisions()).toHaveLength(2);
      h.runtime.endTurn({});
    } finally {
      h.done();
    }
  });

  test("turn end writes the turn record", async () => {
    const code = turnCode(session());
    const n = code.names;
    const ui = await import(path.join(SRC, "meow-router-ui.js"));
    const h = await harness({ routerMode: "shadow" });
    try {
      const usage = (requestId) => h.runtime.recordUsage({ usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, costUsd: 0.01, requestId, ms: 1000, ttftMs: 200 });
      const end = (token, uuid, aborted) => runCode(code.end, { meowRouterTurn: token, [n.abort]: { signal: { aborted } }, [n.transcript]: { getSnapshot: () => [userMessage(uuid), { type: "assistant", message: { id: `m-${uuid}`, role: "assistant", content: [{ type: "text", text: "Done." }] } }] }, [n.newMessages]: [userMessage(uuid)], lastReplyText: ui.lastReplyText, endTurn: h.runtime.endTurn });
      // run A is cancelled with Esc and still unwinding when run B starts: A's end, by its token,
      // leaves B's turn alone
      const a = h.runtime.onUserTurn({ messages: [userMessage("u-a")], human: true, baseline: "high", model: "claude-opus-5-5" });
      h.request("high").ran("high");
      usage("req_a");
      const b = h.runtime.onUserTurn({ messages: [userMessage("u-b")], human: true, baseline: "high", model: "claude-opus-5-5" });
      end(a, "u-a", true);
      expect(h.records.filter((r) => r.type === "turn").map((r) => r.turn)).toEqual(["u-a"]);
      h.request("high").ran("high");
      usage("req_b");
      end(b, "u-b", true);
      expect(h.records.filter((r) => r.type === "turn")).toEqual([expect.objectContaining({ turn: "u-a" }), expect.objectContaining({ turn: "u-b", human: true, steps: 1, interrupted: true })]);
      // B's step ran inside its own turn, not as a step with no turn
      expect(h.records.filter((r) => r.type === "step" && r.turn === "u-b").map((r) => r.standDown)).toEqual([null]);
    } finally {
      h.done();
    }
  });

  test("/clear and compaction reset the router", async () => {
    const tree = routerTree();
    const code = await resetCode(tree);
    const { isMainThreadTelemetrySource } = await import(path.join(SRC, "services/api/cloud/cloud-provider-cache.js"));
    // /clear runs the cleanup with no source; a compaction with the main thread's; a subagent's
    // compaction with its agent id
    for (const [source, agentId, resets] of [[undefined, undefined, true], ["repl_main_thread", undefined, true], ["repl_main_thread", "a1", false], ["agent:custom", undefined, false]]) {
      const h = await harness();
      try {
        h.runtime.onUserTurn({ messages: [userMessage(`u-${source}-${agentId}`)], human: true, baseline: "xhigh", model: "claude-opus-5-5" });
        await h.answer(h.decisions()[0], "medium");
        h.request().ran("medium");
        expect(h.runtime.routerLevel()).toBe("medium");
        runCode(code.code, { [code.names.source]: source, [code.names.agentId]: agentId, isMainThreadTelemetrySource, onReset: h.runtime.onReset });
        expect(h.runtime.routerLevel(), `${source} ${agentId}`).toBe(resets ? null : "medium");
      } finally {
        h.done();
      }
    }
  });

  test("footer and spinner name the router level", async () => {
    const ui = await import(path.join(SRC, "meow-router-ui.js"));
    const text = session();
    const label = labelCode(text);
    expect(text).toContain('import { useRouterLevel, routerLabel, turnLevel, lastReplyText } from "../../meow-router-ui.js";\n');
    // the labels as upstream builds them, then the router's level folded in
    const icons = { low: "\u25cb", medium: "\u25d0", high: "\u25cf", xhigh: "\u25c9" };
    const scope = { [label.names.msg]: "\u25c9 xhigh \u00b7 /effort", [label.names.shown]: "\u25c9 xhigh \u00b7 may wait for your next message", [label.names.level]: "xhigh", [label.names.prefix]: false, [label.names.icon]: (l) => icons[l], useRouterLevel: () => "medium", routerLabel: ui.routerLabel };
    runCode(label.code, scope);
    expect(scope[label.names.msg]).toBe("\u25c9 xhigh \u2192 \u25d0 medium (router) \u00b7 /effort");
    expect(scope[label.names.shown]).toBe("\u25c9 xhigh \u2192 \u25d0 medium (router) \u00b7 may wait for your next message");
    // the icons are upstream's own
    expect(new RegExp(`^function ${label.names.icon}\\(`, "m").test(text)).toBe(true);
    // the spinner: upstream's suffix with the router's level, for the main agent only
    const sp = await spinnerCode(routerTree());
    // (its hook comes in with the footer's import above)
    expect(text).toContain('import { routerSuffix } from "../../meow-router-ui.js";\n');
    // upstream's own suffix function (minified in 2.1.337, so taken by the name the spinner calls)
    const formatEffortSuffix = (await import(path.join(SRC, "agent/models/permission-effort-config.js")))[sp.names.format];
    expect(typeof formatEffortSuffix).toBe("function");
    const suffix = (current, level) => runCode(sp.code, { [sp.names.isCurrent]: current, [sp.names.session]: "xhigh", [sp.names.turnEffort]: "xhigh", [sp.names.sent]: "xhigh", [sp.names.format]: (model, ...rest) => formatEffortSuffix("claude-opus-5-5", ...rest), useRouterLevel: () => level, routerSuffix: ui.routerSuffix }, `return ${sp.names.suffix};`);
    expect(suffix(true, "medium")).toBe(" with medium effort (router)");
    expect(suffix(false, "medium")).not.toContain("(router)");
    expect(suffix(true, null)).not.toContain("(router)");
  });

  test("a change adds one display-only row unless rows are off", async () => {
    const ui = await import(path.join(SRC, "meow-router-rows.js"));
    const code = loopCode(loop());
    const n = code.names;
    const read = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a.js" } };
    const dispatch = (h, toolResults) => runLoopBlock(code.dispatch, { [n.isMainThread]: true, [n.assistantMessages]: [{ type: "assistant", uuid: "a1", message: { role: "assistant", content: [read] } }], [n.toolUseBlocks]: [read], [n.toolResults]: toolResults, onToolCallsDispatched: h.runtime.onToolCallsDispatched, takeRouterRows: ui.takeRouterRows });
    const line = (h, toolResults) => runLoopBlock(code.line, { [n.isMainThread]: true, [n.toolResults]: toolResults, [n.deps]: { now: () => "2026-11-23T10:00:01.000Z", uuid: () => "u-line" }, stepLine: h.runtime.stepLine, createUserMessage: (o) => ({ type: "user", isMeta: o.isMeta, message: { content: o.content } }), takeRouterRows: ui.takeRouterRows });
    for (const rows of [true, false]) {
      // the turn's first level shows at the step's dispatch: one row, only yielded
      let h = await harness({ routerRows: rows });
      try {
        h.runtime.onUserTurn({ messages: [userMessage(`u-start-${rows}`)], human: true, baseline: "xhigh", model: "claude-opus-5-5" });
        await h.answer(h.decisions()[0], "medium");
        h.request().ran("medium");
        const results = [];
        const yielded = await dispatch(h, results);
        expect(yielded.map((m) => [m.type, m.subtype, m.isMeta, m.content])).toEqual(rows ? [["system", "meow_router", false, "router \u2192 medium \u00b7 reading test output"]] : []);
        expect(results).toEqual([]);
        h.runtime.endTurn({});
      } finally {
        h.done();
      }
      // a mid-loop change shows after its line, which alone joins the step's results
      h = await harness({ routerRows: rows });
      try {
        h.runtime.onUserTurn({ messages: [userMessage(`u-line-${rows}`)], human: true, baseline: "xhigh", model: "claude-opus-5-5" });
        await h.answer(h.decisions()[0], "xhigh");
        h.request().ran("xhigh");
        expect(await dispatch(h, [])).toEqual([]);
        await h.answer(h.decisions()[1], "low", "reading files");
        h.runtime.onToolResults({ results: [{ tool_use_id: "t1", name: "Read", content: "ok", is_error: false }] });
        const results = [{ type: "user", uuid: "r1" }];
        const out = await line(h, results);
        expect(out.map((m) => m.type)).toEqual(rows ? ["user", "system"] : ["user"]);
        expect(out[0]).toMatchObject({ isMeta: true, message: { content: "<system-reminder>Effort: low.</system-reminder>" } });
        expect(results.map((m) => m.type)).toEqual(["user", "user"]);
        if (rows) expect(out[1]).toMatchObject({ subtype: "meow_router", isMeta: false, content: "router \u2192 low \u00b7 reading files" });
        h.runtime.endTurn({});
      } finally {
        h.done();
      }
    }
  });

  test("old route rows still render", () => {
    // the system-message component hands both subtypes to the router's dim row, before its memo
    // cache (so no hook runs for them)
    const text = renderer();
    expect(text).toContain('import { routerRow } from "../../../meow-router-ui.js";\n');
    const at = text.indexOf('if (arguments[0]?.message?.subtype === "meow_router" || arguments[0]?.message?.subtype === "meow_route") return routerRow(arguments[0]);');
    expect(at).toBeGreaterThan(0);
    const fn = text.lastIndexOf("\nfunction ", at);
    expect(text.slice(fn, at)).not.toMatch(/let \$ = \w+\(\d+\);/);
    expect(text.slice(fn, text.indexOf("\n}\n", fn))).toContain('subtype === "agents_killed"');
  });

  test("/route is registered after /update, never hidden", () => {
    const text = engine();
    expect(text).toContain(`var routeCommand = {
  type: "local",
  name: "route",
  description: "Effort router: decisions, cost, savings and quality",
  argumentHint: "[stats [7d|30d|all] | audit]",
  load: () => import("./commands/route-command.js")
};
`);
    expect(text).toMatch(/return \[updateCommand, routeCommand, /);
    expect(text).toMatch(/new Set\(\[updateCommand, routeCommand, /);
    expect(text.split("var routeCommand = {").length).toBe(2);
  });
});
