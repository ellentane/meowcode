// Patch 79 (provider guards) on the files a build produced: the request-path side channels that
// have no meaning for a registry id stay off it. Upstream's output-limit resend and API
// resumption would repeat a request the translator already cut, the cache-break diagnosis reads
// Claude's cache counters, and a telemetry event naming a registry id in any top-level field is
// dropped (decision 8).
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped only where there
// is no tree at all.
import "./support/provider-env.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/79-provider-guards.js";
import { foreignProviderOf } from "../customize/added/src/meow-models.js";
import { syntheticIds } from "../customize/added/src/meow-provider-seam.js";
import { finish, startFakeProvider, text, tool } from "./support/fake-provider.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";
import { ENGINE, SRC, cpcLink, freshCatalog, linked } from "./support/upstream.js";
import { link } from "./upstream-link.js";

const LOOP = "agent/messaging/queued-prompt-host-hooks.js";
const SINK_FILE = "services/telemetry/event-sinks/telemetry-event-sink.js";
const GUARD_FILES = [LOOP, ENGINE, SINK_FILE];

const present = fs.existsSync(`${SRC}/${ENGINE}`);
const suite = present ? describe : describe.skip;

const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
// the one line of `text` ending `// meowcode: provider-guards <key>`
function insertedLine(text, key) {
  const lines = text.split("\n").filter((l) => l.endsWith(`// meowcode: provider-guards ${key}`));
  if (lines.length !== 1) throw new Error(`${lines.length} lines end with the provider-guards ${key} mark`);
  return lines[0];
}


let fake, models;
beforeAll(async () => {
  fake = await startFakeProvider();
  if (present) {
    await freshCatalog();
    models = await import(path.join(SRC, "meow-models.js"));
  }
});
beforeEach(() => fake.reset());
afterAll(async () => {
  await fake?.close();
  removeTrees();
});

suite("provider guards (patch 79)", () => {
  // parsing the engine and the loop takes tens of seconds on a loaded machine
  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: GUARD_FILES, patchId: "provider-guards" }), 180000);

  test("telemetry: an event naming a registry id in any top-level field is dropped", async () => {
    const seen = [];
    const sink = await link(SRC, SINK_FILE, { getTelemetryContext: () => ({ state: { sink: { logEvent: (n) => seen.push(n), logEventAsync: async (n) => seen.push(n) } } }) });
    sink.get("logEvent")("a", { model: "fake-sol", inputTokens: 5 });
    await sink.get("logEventAsync")("b", { model: "fake-sol" });
    sink.get("logEvent")("c", { to_model: "fake-sol" });
    sink.get("logEvent")("d", { from_model: "claude-opus-5-5", to_model: "claude-sonnet-5" });
    sink.get("logEvent")("e", { model: "claude-opus-5-5" });
    sink.get("logEvent")("f");
    sink.get("logEvent")("g", { model: "Fake-Sol[1m]" });
    expect(seen).toEqual(["d", "e", "f"]);
  }, 120000);

  test("isForeignTelemetry is false at once while the registry is empty", () => {
    const saved = process.env.MEOWCODE_FAKE_PROVIDER;
    delete process.env.MEOWCODE_FAKE_PROVIDER;
    models._resetRegistry();
    try {
      expect(models.isForeignTelemetry({ model: "fake-sol" })).toBe(false);
    } finally {
      process.env.MEOWCODE_FAKE_PROVIDER = saved;
      models._resetRegistry();
    }
    expect(models.isForeignTelemetry({ model: "fake-sol" })).toBe(true);
  });

  test("isForeignTelemetry reads own top-level string values only", () => {
    const { isForeignTelemetry } = models;
    expect(isForeignTelemetry(undefined)).toBe(false);
    expect(isForeignTelemetry(null)).toBe(false);
    expect(isForeignTelemetry("fake-sol")).toBe(false);
    expect(isForeignTelemetry({})).toBe(false);
    expect(isForeignTelemetry({ nested: { model: "fake-sol" }, list: ["fake-sol"], n: 5, flag: true })).toBe(false);
    expect(isForeignTelemetry(Object.create({ model: "fake-sol" }))).toBe(false);
    expect(isForeignTelemetry({ a: 1, b: "fake-sol" })).toBe(true);
  });

  test("API resumption is off for a registry id", async () => {
    // a request upstream would resume: its gate open, the resumption beta on, a user turn last
    const fn = read(ENGINE).slice(read(ENGINE).indexOf("function canUseApiResumption("));
    const [, gate, beta] = /return ([\w$]+)\(\) && request\.betas\?\.includes\(([\w$]+)\.header\) === true/.exec(fn);
    const stands = { [gate]: () => true, [beta]: { header: "resumption-beta" } };
    const canUse = await linked("request.messages.findLast(({", stands);
    const plain = await linked("request.messages.findLast(({", { ...stands, foreignProviderOf: () => null }); // the guard made inert
    const request = (model) => ({ model, betas: ["resumption-beta"], messages: [{ role: "user" }] });
    expect(plain(request("fake-sol"), "repl_main_thread")).toBe(true); // without the guard it would resume
    expect(canUse(request("fake-sol"), "repl_main_thread")).toBe(false);
    // the Claude control: the guard leaves upstream's answer, here a yes
    expect(canUse(request("claude-opus-5-5"), "repl_main_thread")).toBe(true);
    expect(canUse(request("claude-opus-5-5"), "repl_main_thread")).toBe(plain(request("claude-opus-5-5"), "repl_main_thread"));
    expect(read(ENGINE)).toMatch(/function canUseApiResumption\(request, querySource\) \{\n\s+if \(foreignProviderOf\(request\.model\)\) return false; \/\/ meowcode: provider-guards api-resumption\n/);
  }, 120000);

  // Ledger L149: after a switch back to Claude, upstream's billing header may name the previous
  // request and message. Their segments are sent only on the first-party API, so the stand-ins
  // make it first party: a Claude reply's ids go in (the control), a foreign reply's never do.
  test("the billing header never names a foreign request or message id", async () => {
    const build = (await cpcLink({ getConfiguredProvider: () => "firstParty", hasFirstPartyBaseUrl: () => true, isFalsy: () => false })).get("buildAttributionHeader");
    const header = (requestId, messageId) => build("claude-opus-5-5", { isMainSession: true }, requestId, undefined, undefined, undefined, { responseBeforeCompaction: { messageId } });
    expect(header("req_011CQabc", "msg_01ABC")).toContain(" cc_prev_req=req_011CQabc; cc_prev_msg=msg_01ABC;");
    const { requestId, messageId } = syntheticIds("fake");
    expect(header(requestId, messageId)).not.toMatch(/cc_prev_req|cc_prev_msg|req-fk-|msg-fk-/);
  }, 60000);

  test("output-limit recovery nudges at once for a registry id", () => {
    const line = insertedLine(read(LOOP), "output-limit");
    const [, model, k] = /if \(foreignProviderOf\(([\w$]+)\)\) ([\w$]+) = false;/.exec(line);
    const run = (id) => new Function("foreignProviderOf", model, k, `${line}\nreturn ${k};`)(foreignProviderOf, id, true);
    expect(run("fake-sol")).toBe(false);
    expect(run("claude-opus-5-5")).toBe(true);
    expect(run(undefined)).toBe(true);
    expect(run({ model: "claude-opus-5-5" })).toBe(true);
    expect(run({ model: "fake-sol" })).toBe(false);
  });

  test("cache-break diagnosis returns early for a registry id", () => {
    const text = read(ENGINE), line = insertedLine(text, "cache-break");
    expect(line).toMatch(/^ *if \(foreignProviderOf\([\w$]+\.model\)\) return; \/\/ meowcode: provider-guards cache-break$/);
    expect(text.slice(0, text.indexOf(line))).toMatch(/if \([\w$]+\([\w$]+\.model\)\) \{\n\s+return;\n\s+\}\n$/); // right after the haiku early return
  });

});
