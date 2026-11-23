// Patch 74 (the effort router) on the engine and the query loop a build produced: where the
// request builder waits for the router, asks it for the level and reports the level it sent;
// where logApiSuccess reports a main request's usage; where the query loop starts a step's
// decision, reports its results and adds the effort line; that its assert catches the wiring going
// wrong; and that it rebuilds both files from ones without it.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the router fails.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import { effortSlice } from "../customize/patches/54-fork-effort.js";
import patch from "../customize/patches/74-effort-router.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;
const ENGINE = "meowcode-engine.js";
const LOOP = "agent/messaging/queued-prompt-host-hooks.js";

const roots = [];
afterAll(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

const built = {};
const read = (rel) => (built[rel] ??= fs.readFileSync(path.join(SRC, rel), "utf8"));
const engine = () => read(ENGINE);
const loop = () => read(LOOP);

// a tree of the two files the patch touches, as given (the built ones by default)
function routerTree({ engine: e = engine(), loop: l = loop() } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "router-patch-"));
  roots.push(root);
  for (const [rel, text] of [[ENGINE, e], [LOOP, l]]) {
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
    .replace(/^( *)\/\/ meowcode: effort router: a main request waits[^\n]*\n\1\/\/[^\n]*\n\1if \(\w+\) \{\n\1  try \{\n\1    ensureRouterConfigured\(\);\n\1    await beforeRequest\(\);\n\1  \} catch \{\}\n\1\}\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\)[^\n]*\n(?:\1\/\/[^\n]*\n)*\1let meowRouter = [^\n]*\n(?:\1  [^\n]*\n)*\1\}\) : undefined;\n/m, "")
    .replace(" ?? meowRouter?.effort;\n", ";\n")
    .replace(/^( *)\/\/ meowcode: effort router: the level this request goes out at[^\n]*\n\1meowRouter\?\.ran\([^\n]*\);\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router: the main request's usage[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \(\w+\) \{\n\1  try \{\n\1    recordUsage\([^\n]*\);\n\1  \} catch \{\}\n\1\}\n/m, "");
  if (/meowRouter|\/\/ meowcode: effort router|beforeRequest|ensureRouterConfigured|recordUsage/.test(out)) throw new Error("the engine still holds some of patch 74 after taking it out");
  return out;
}

// The query loop without this patch: its import and its three blocks taken out again.
function unpatchLoop(text) {
  let out = text.replace('import { onToolCallsDispatched, onToolResults, stepLine } from "../../meow-router-session.js";\n', "");
  // each block: its comment, then `if (<main thread>) {` to the brace at its own indentation
  const block = /^( *)\/\/ meowcode: effort router \(meow-router-session\.js\)[^\n]*\n(?:\1\/\/[^\n]*\n)*\1if \([^\n]*\) \{\n(?:\1 [^\n]*\n)*?\1\}\n/m;
  for (let k = 0; k < 3; k++) out = out.replace(block, "");
  if (/meowcode: effort router|onToolCallsDispatched|onToolResults|stepLine|meowLine/.test(out)) throw new Error("the query loop still holds some of patch 74 after taking it out");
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
    const gate = /\n +perMessage: meowPerMessage\(\) && \w+\(\(\) => hasMidConversationSystemBeta\((\w+)\)\),\n/.exec(slice.code);
    expect(gate).not.toBeNull();
    const at0 = text.indexOf(slice.code);
    const builder0 = text.slice(text.lastIndexOf("\nasync function", at0), text.indexOf("\n}\n", at0));
    expect(new RegExp(`\\n( *)let \\w+ = \\{\\n\\1  model: \\w+\\.model,\\n\\1  bodyModel: ${gate[1]},\\n`).test(builder0)).toBe(true);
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

  test("patch 62 no longer touches the request builder", () => {
    const text = engine();
    // the request builder: the top-level function around its effort code
    const at = text.indexOf(effortSlice(text).code);
    const builder = text.slice(Math.max(text.lastIndexOf("\nasync function", at), text.lastIndexOf("\nfunction", at)), text.indexOf("\n}\n", at));
    expect(builder.includes("let meowRouter = ")).toBe(true);
    expect(builder.includes("meowRoute?.ran(")).toBe(false);
    expect(builder.includes("// meowcode: self-routing")).toBe(false);
    expect(/^import \{[^}]*\bmainRouteRequest\b/m.test(text)).toBe(false);
    expect(/\bpatchEngine\b|checkRoutedSlice|mainRouteRequest\(/.test(fs.readFileSync(new URL("../customize/patches/62-self-routing.js", import.meta.url), "utf8"))).toBe(false);
  });

  test("the loop's insertions sit at their anchors", () => {
    const text = loop();
    expect(text).toContain('import { onToolCallsDispatched, onToolResults, stepLine } from "../../meow-router-session.js";\n');
    const fn = prepareQueryTurn(text);
    // the step's calls: once the response has streamed, just before the remaining results are
    // collected, which only a step with tool calls reaches (the no-tool path has returned); on
    // prepareQueryTurn's main-thread test, declared before the loop
    const dispatch = new RegExp(`\\n( *)if \\((\\w+)\\) \\{\\n\\1  try \\{\\n\\1    let meowReply = (\\w+)\\.filter\\([^\\n]*\\n\\1    onToolCallsDispatched\\(\\{\\n\\1      assistantText: [^\\n]*\\n\\1      toolUses: (\\w+),\\n(?:\\1      [^\\n]*\\n){2}\\1    \\}\\);\\n\\1  \\} catch \\{\\}\\n\\1\\}\\n\\1let \\w+ = \\w+\\.streamingToolExecutor\\.getRemainingResults\\(\\);\\n`).exec(fn);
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
    const line = new RegExp(`\\n( *)if \\((\\w+)\\) \\{\\n\\1  yield \\2;\\n\\1  ${toolResults}\\.push\\(\\2\\);\\n\\1\\}\\n\\1// meowcode: effort router [^\\n]*\\n(?:\\1//[^\\n]*\\n)*\\1if \\(${isMain}\\) \\{\\n\\1  let meowLine;\\n\\1  try \\{\\n\\1    let meowText = stepLine\\(\\);\\n\\1    meowLine = meowText \\? createUserMessage\\(\\{\\n\\1      content: meowText,\\n\\1      isMeta: true,\\n\\1      turnCompanion: true,\\n\\1      now: (\\w+)\\.now,\\n\\1      uuidFn: \\3\\.uuid\\n\\1    \\}\\) : undefined;\\n\\1  \\} catch \\{\\}\\n\\1  if \\(meowLine\\) \\{\\n\\1    yield meowLine;\\n\\1    ${toolResults}\\.push\\(meowLine\\);\\n\\1  \\}\\n\\1\\}\\n\\1markQueryCheckpoint\\("query_recursive_call"\\);\\n(?:[^\\n]*\\n){1,12}? *messages: \\[\\.\\.\\.\\w+, \\.\\.\\.${dispatch[3]}, \\.\\.\\.${toolResults}\\],\\n`).exec(fn);
    expect(line).not.toBeNull();
    // the line's clock and uuids are the end-turn message's
    expect(new RegExp(`deps: ${line[3]},\\n *makeUserMessage: createUserMessage\\n`).test(fn.slice(results.index, line.index))).toBe(true);
    // in order, each once
    expect(dispatch.index).toBeLessThan(results.index);
    expect(results.index).toBeLessThan(line.index);
    for (const name of ["onToolCallsDispatched(", "onToolResults(", "stepLine("]) expect(text.split(name).length).toBe(2);

    // the usage: in logApiSuccess, for its main-loop requests, just before the session totals,
    // which patch 63's main-loop block still directly follows
    const etext = engine();
    expect(etext).toContain('import { beforeRequest, levelForRequest, recordUsage } from "./meow-router-session.js";\n');
    const at = etext.indexOf("\nfunction logApiSuccess(");
    const success = etext.slice(at, etext.indexOf("\n}\n", at));
    const usage = /\n *let (\w+) = isTrackedMainThreadSource\(\w+, [^\n]*\);\n(?:[^\n]*\n){1,8}?( *)\/\/ meowcode: effort router: the main request's usage[^\n]*\n(?:\2\/\/[^\n]*\n)*\2if \(\1\) \{\n\2  try \{\n\2    recordUsage\(\{ usage: (\w+), costUsd: (\w+), requestId: (\w+), ms: (\w+), ttftMs: (\w+) \}\);\n\2  \} catch \{\}\n\2\}\n\2recordApiUsageTotals\(\3, \1\);\n\2if \(\1\) \{\n\2  recordMainLoopUsage\(/.exec(success);
    expect(usage).not.toBeNull();
    // each is logApiSuccess's own parameter: usage, costUSD, requestId, durationMs, ttftMs
    const params = success.slice(0, success.indexOf(") {\n"));
    const binds = (key, local) => new RegExp(`\\n *${key}${local === key ? "" : `: ${local}`},?\\n`).test(params);
    expect([["usage", usage[3]], ["costUSD", usage[4]], ["requestId", usage[5]], ["durationMs", usage[6]], ["ttftMs", usage[7]]].every(([key, local]) => binds(key, local))).toBe(true);
    expect(etext.split("recordUsage(").length).toBe(2);
  });

  test("its assert passes on the built tree and catches the wiring going wrong", async () => {
    await patch.assert(routerTree());
    const engineBroken = {
      "the wait inside the effort code": (t) => t.replace(/^( *)    await beforeRequest\(\);\n/m, "").replace(/^( *)let meowRouter = /m, (m, i) => `${i}await beforeRequest();\n${m}`),
      "the wait not awaited": (t) => t.replace("await beforeRequest();", "beforeRequest();"),
      "a hook's effort not handed on": (t) => t.replace(/(\n +hookEffort: )\w+\.hookEffortValue,\n/, "$1undefined,\n"),
      "the marker without mid-conversation system messages": (t) => t.replace(/(\n +perMessage: meowPerMessage\(\)) && \w+\(\(\) => hasMidConversationSystemBeta\(\w+\)\),\n/, "$1,\n"),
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
    const cases = [
      ...Object.entries(engineBroken).map(([what, mutate]) => [what, { engine: mutate(engine()) }, engine()]),
      ...Object.entries(loopBroken).map(([what, mutate]) => [what, { loop: mutate(loop()) }, loop()]),
    ];
    for (const [what, files, original] of cases) {
      const changed = files.engine ?? files.loop;
      expect(changed === original, what).toBe(false);
      let err = null;
      try {
        await patch.assert(routerTree(files));
      } catch (e) {
        err = e;
      }
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  });

  test("apply rebuilds the built tree from one without the router, and changes nothing the second time", async () => {
    const tree = routerTree({ engine: unpatchEngine(engine()), loop: unpatchLoop(loop()) });
    await expect(patch.assert(tree)).rejects.toBeInstanceOf(AnchorMissing);
    await patch.apply(tree);
    expect(tree.read(ENGINE) === engine()).toBe(true);
    expect(tree.read(LOOP) === loop()).toBe(true);
    await patch.assert(tree);
    await patch.apply(tree);
    expect(tree.read(ENGINE) === engine()).toBe(true);
    expect(tree.read(LOOP) === loop()).toBe(true);
  });
});
