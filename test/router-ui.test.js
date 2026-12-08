// The effort router's display and turn helpers (meow-router-ui.js) from a built tree: the footer
// label and the spinner suffix, the display-only rows for level changes (from the tree's own
// runtime, configured with stand-ins), the dim renderer for those rows and self-routing's old ones
// (through the transcript's own system-message component), the turn's baseline and its last reply.
// meow-router-ui.js imports React, ink and upstream's effort functions, so this runs against a
// built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no tree at all; a
// tree without the module fails.
// The router runtime asks the registry of each request's model, so its reads go to a temp config dir.
import "./support/provider-env.js";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { link } from "./upstream-link.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;
const ui = present ? await import(`${SRC}/meow-router-ui.js`).catch(() => ({})) : {};
const runtime = present ? await import(`${SRC}/meow-router-session.js`) : {};
const { routerLabel, routerSuffix, routerChangeRow, takeRouterRows, routerRow, turnLevel, lastReplyText, useRouterLevel } = ui;

const START = Date.parse("2026-11-23T10:00:00.000Z");
const SESSION = "5e551011-0000-4000-8000-0000000000cc";
const MODEL = "claude-opus-5-5";
const flush = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0));
};

// The tree's runtime with stand-ins: the side query (each call kept to answer), the settings, the
// clock, the timers and the log.
function harness(settings = {}) {
  const h = { t: START, calls: [], records: [], timers: new Map(), seq: 0, settings: { routerMode: "on", routerModel: "haiku-medium", routerTiming: "step", routerRows: true, routerBudget: 20, routerAuditBudget: 5, routerAuditModel: "opus-medium", maxEffort: null, ...settings } };
  runtime.configureRouter({
    query: (args) => new Promise((resolve, reject) => h.calls.push({ args, resolve, reject })),
    settings: () => h.settings,
    sessionId: () => SESSION,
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
  return h;
}
const reply = (level, reason = "reading test output") => ({ text: JSON.stringify({ level, confidence: 0.9, kind: "read", reason }), usage: { input_tokens: 900, output_tokens: 40 }, costUsd: 0.0004, model: "claude-haiku-5-5", isError: false });
const request = (baseline = "xhigh") => runtime.levelForRequest({ model: MODEL, baseline, perMessage: true, levelFor: (l) => l, ceiling: "max", querySource: "repl_main_thread", credentials: { token: "t" } });
const usage = (requestId) => runtime.recordUsage({ usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, costUsd: 0.01, requestId, ms: 1000, ttftMs: 200 });

let saved;
let dir;
beforeEach(() => {
  saved = process.env.CLAUDE_CONFIG_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-ui-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
});
afterEach(() => {
  if (present) runtime.configureRouter({ log: () => true, readLog: () => [] });
  if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

suite("meow-router-ui.js", () => {
  test("the tree has the module", () => {
    expect(typeof routerLabel).toBe("function");
    expect(typeof useRouterLevel).toBe("function");
  });

  test("footer and spinner name the router level", () => {
    const icon = (l) => ({ low: "○", medium: "◐", high: "●", xhigh: "◉" })[l];
    // `◐ xhigh → ● medium (router)`, keeping what upstream shows after the level
    expect(routerLabel("◉ xhigh · /effort", "xhigh", "medium", false, icon)).toBe("◉ xhigh → ◐ medium (router) · /effort");
    expect(routerLabel("◐ medium · ultracode · /effort", "medium", "high", false, icon)).toBe("◐ medium → ● high (router) · ultracode · /effort");
    // the screen reader form
    expect(routerLabel("effort: xhigh · /effort", "xhigh", "medium", true, icon)).toBe("effort: xhigh → effort: medium (router) · /effort");
    // no router level, the same level, no label: upstream's label
    expect(routerLabel("◐ medium · /effort", "medium", null, false, icon)).toBe("◐ medium · /effort");
    expect(routerLabel("● high · /effort", "high", "high", false, icon)).toBe("● high · /effort");
    expect(routerLabel(undefined, undefined, "high", false, icon)).toBeUndefined();
    // a label that doesn't start with the baseline's own text is replaced whole
    expect(routerLabel("something else", "medium", "high", false, icon)).toBe("◐ medium → ● high (router)");
    // an icon function that throws leaves upstream's label
    expect(routerLabel("◐ medium", "medium", "high", false, () => { throw new Error("x"); })).toBe("◐ medium");
    // the spinner
    expect(routerSuffix(" with medium effort", "medium")).toBe(" with medium effort (router)");
    expect(routerSuffix(" with high effort", null)).toBe(" with high effort");
    expect(routerSuffix("", "low")).toBe("");
    // the module holds no literal non-ASCII text
    expect(/[^\x00-\x7f]/.test(fs.readFileSync(`${SRC}/meow-router-ui.js`, "utf8"))).toBe(false);
  });

  test("a change adds one display-only row unless rows are off", async () => {
    // the rows come from a module without React or ink (the query loop loads it in headless runs)
    const rowsText = fs.readFileSync(`${SRC}/meow-router-rows.js`, "utf8");
    // (providers-cache-monitor.test.js pins the exact list, with the module whose notices join the rows)
    const rowsImports = [...rowsText.matchAll(/^import [^\n]* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(rowsImports).toContain("./meow-router-session.js");
    expect(rowsImports.filter((s) => s !== "node:crypto" && !/^\.\/meow-[a-z-]+\.js$/.test(s))).toEqual([]);
    expect(rowsImports).not.toContain("./meow-router-ui.js");
    expect(/[^\x00-\x7f]/.test(rowsText)).toBe(false);
    expect(routerChangeRow).toBe((await import(`${SRC}/meow-router-rows.js`)).routerChangeRow);
    const row = routerChangeRow("medium", "read", "reading test output");
    expect(row).toMatchObject({ type: "system", subtype: "meow_router", level: "notice", isMeta: false, content: "router → medium · reading test output" });
    expect(Number.isNaN(Date.parse(row.timestamp))).toBe(false);
    expect(row.uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(routerChangeRow("medium", "read", "reading test output").uuid).not.toBe(row.uuid);
    // a re-sync (no kind, no reason) names the level only; a reason over lines is one line
    expect(routerChangeRow("medium", null, null).content).toBe("router → medium");
    expect(routerChangeRow("low", "read", "reading\n  the  logs").content).toBe("router → low · reading the logs");

    for (const rows of [true, false]) {
      const h = harness({ routerRows: rows });
      runtime.onUserTurn({ messages: [{ type: "user", uuid: `u-${rows}`, message: { role: "user", content: "Run the tests" } }], human: true, baseline: "xhigh", model: MODEL });
      h.decisions()[0].resolve(reply("medium"));
      await flush();
      const r = request();
      expect(r.effort).toBe("medium");
      r.ran("medium");
      const got = takeRouterRows();
      expect(got.map((x) => x.content)).toEqual(rows ? ["router → medium · reading test output"] : []);
      expect(takeRouterRows()).toEqual([]);
      runtime.endTurn({ interrupted: false, lastReply: "Done." });
    }
  });

  test("old route rows still render", async () => {
    const draw = (message, addMargin) => routerRow({ message, addMargin });
    const old = { type: "system", subtype: "meow_route", level: "notice", isMeta: false, content: "routed to high: debugging a failure" };
    for (const [message, margin] of [[old, true], [routerChangeRow("low", "read", "reading files"), false]]) {
      const el = draw(message, margin);
      expect(el.props.marginTop).toBe(margin ? 1 : 0);
      expect(el.props.children.props.dimColor).toBe(true);
      expect(el.props.children.props.children).toBe(message.content);
    }
    expect(routerRow({})).not.toBeUndefined();
    // the transcript's system-message component hands both subtypes to routerRow, before any hook
    const { get } = await link(SRC, "ui/components/messages/message-renderer.js");
    const at = fs.readFileSync(path.join(SRC, "ui/components/messages/message-renderer.js"), "utf8").indexOf('subtype === "meow_router"');
    const name = /\nfunction (\w+)\(/g;
    const text = fs.readFileSync(path.join(SRC, "ui/components/messages/message-renderer.js"), "utf8").slice(0, at);
    const SystemMessage = get([...text.matchAll(name)].at(-1)[1]);
    for (const message of [old, routerChangeRow("medium", "read", "reading test output")]) {
      const el = SystemMessage({ message, addMargin: true, verbose: false });
      expect(el.props.children.props.dimColor).toBe(true);
      expect(el.props.children.props.children).toBe(message.content);
    }
  });

  test("every main turn starts the router with the turn's baseline", () => {
    const FNS = { resolve: (model, session, { turnEffort } = {}) => turnEffort ?? session, normalize: (l) => l, takesEffort: (m) => m !== "no-effort" };
    // the turn's effort over the session's
    expect(turnLevel({ model: MODEL, turnEffort: "low", sessionEffort: "high" }, FNS)).toBe("low");
    expect(turnLevel({ model: MODEL, sessionEffort: "xhigh" }, FNS)).toBe("xhigh");
    // a model that takes no effort, nothing resolved, upstream throwing: no level
    expect(turnLevel({ model: "no-effort", sessionEffort: "high" }, FNS)).toBeUndefined();
    expect(turnLevel({ model: MODEL }, { ...FNS, resolve: () => undefined })).toBeUndefined();
    expect(turnLevel({ model: MODEL, sessionEffort: "high" }, { ...FNS, resolve: () => { throw new Error("config"); } })).toBeUndefined();
    expect(turnLevel({}, FNS)).toBeUndefined();
    // the level a new turn starts the router at: the runtime takes it as the turn's baseline
    const h = harness();
    runtime.onUserTurn({ messages: [{ type: "user", uuid: "u-b", message: { role: "user", content: "Rename it" } }], human: true, baseline: turnLevel({ model: MODEL, turnEffort: "high", sessionEffort: "xhigh" }, FNS), model: MODEL });
    expect(h.decisions()).toHaveLength(1);
    expect(h.decisions()[0].args.userPrompt).toContain("Baseline: high;");
    runtime.endTurn({});
  });

  test("turn end writes the turn record", async () => {
    // the last reply: the text of the last response that has any, across its blocks
    const a = (id, blocks, extra = {}) => ({ type: "assistant", ...extra, message: { id, role: "assistant", content: blocks } });
    const snapshot = [
      { type: "user", message: { role: "user", content: "Fix it" } },
      a("m1", [{ type: "text", text: "Looking." }]),
      a("m1", [{ type: "tool_use", id: "t1", name: "Read", input: {} }]),
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } },
      a("m2", [{ type: "thinking", thinking: "..." }]),
      a("m2", [{ type: "text", text: "Fixed the date test." }]),
      a("m2", [{ type: "text", text: "All green." }]),
      a("e1", [{ type: "text", text: "API Error: 529" }], { isApiErrorMessage: true }),
      { type: "system", subtype: "turn_duration", content: "" },
    ];
    expect(lastReplyText(snapshot)).toBe("Fixed the date test.\nAll green.");
    expect(lastReplyText(snapshot.slice(0, 3))).toBe("Looking.");
    expect(lastReplyText([a(undefined, [{ type: "text", text: "one" }]), a(undefined, [{ type: "text", text: "two" }])])).toBe("two");
    expect(lastReplyText([{ type: "user", message: { content: "hi" } }])).toBeNull();
    expect(lastReplyText(undefined)).toBeNull();
    expect(lastReplyText([null, { type: "assistant" }])).toBeNull();
    // bounded by the turn's first new message: a turn that ends without text of its own has no
    // reply, never the previous turn's
    const turn2 = [...snapshot, { type: "user", uuid: "u2", message: { role: "user", content: "Now push it" } }, a("m3", [{ type: "tool_use", id: "t2", name: "Bash", input: {} }])];
    expect(lastReplyText(turn2)).toBe("Fixed the date test.\nAll green.");
    expect(lastReplyText(turn2, "u2")).toBeNull();
    expect(lastReplyText([...turn2, a("m4", [{ type: "text", text: "Pushed." }])], "u2")).toBe("Pushed.");
    // its first message not in the transcript, or no first message: no reply
    expect(lastReplyText(turn2, "gone")).toBeNull();
    expect(lastReplyText(turn2, null)).toBeNull();

    // the runtime writes the turn's record when it ends
    const h = harness({ routerMode: "off" });
    runtime.onUserTurn({ messages: [{ type: "user", uuid: "u-end", message: { role: "user", content: "Fix it" } }], human: true, baseline: "high", model: MODEL });
    request("high").ran("high");
    usage("req_end");
    runtime.endTurn({ interrupted: true, lastReply: lastReplyText(snapshot) });
    await flush();
    const turn = h.records.find((r) => r.type === "turn");
    expect(turn).toMatchObject({ turn: "u-end", human: true, steps: 1, interrupted: true, levels: { high: 1 } });
  });
});
