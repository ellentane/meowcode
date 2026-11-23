// Self-routing (meow-route.js): what clears a routed effort, the turn log's lines and the summary
// /route stats shows. meow-route.js imports upstream modules, so run this against a built tree
// (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-route.js`);
const suite = present ? describe : describe.skip;
const { routedEffortFor, summarizeRouteLog, logTurn, routeLogPath, readRouteLog, turnEntry, routedEffortLabel, routeResultText, routedEffortSuffix, RouteTool, routeRefusal, routedEffort, routeEvent, MAIN_ONLY, recordMainLoopUsage, mainLoopTotals, turnNoteText, routeTurnNote, mainRouteRequest, turnLevel, routeCall: routeWith, beginRouteTurn, endRouteTurn, followSession, routeEffectText, NO_EFFORT, NO_REQUEST, NO_PER_MESSAGE, reasonText, REASON_MAX } = present ? await import(`${SRC}/meow-route.js`) : {};

const run = (events, state = null) => events.reduce(routedEffortFor, state);
// a main-session request as the request builder reports one: the user's setting resolves to
// `baseline`, any other level resolves to itself, and it can carry the per-message marker
const request = (baseline, { perMessage = true, levelFor = (l) => l, model = "claude-opus-5-5" } = {}) => mainRouteRequest({ model, baseline, perMessage, levelFor });

suite("routedEffortFor: only a new user turn clears the routed effort", () => {
  test("a route sets it; tool results and queued input keep it; the next user turn clears it", () => {
    let s = routedEffortFor(null, { type: "route", effort: "high" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "tool_result" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "queued_user_input" });
    expect(s).toBe("high");
    s = routedEffortFor(s, { type: "user_turn" });
    expect(s).toBeNull();
  });
  test("a later route replaces the earlier one", () => {
    expect(run([{ type: "route", effort: "high" }, { type: "tool_result" }, { type: "route", effort: "low" }])).toBe("low");
  });
  test("nothing routed: every event leaves it unset", () => {
    for (const type of ["user_turn", "queued_user_input", "tool_result"]) expect(routedEffortFor(null, { type })).toBeNull();
  });
  test("unknown events and a route without a level change nothing", () => {
    expect(run([{ type: "route", effort: "medium" }, { type: "something_else" }, { type: "route" }, undefined])).toBe("medium");
  });
  test("pure: the same input gives the same output and nothing is kept between calls", () => {
    expect(routedEffortFor("xhigh", { type: "tool_result" })).toBe("xhigh");
    expect(routedEffortFor(null, { type: "tool_result" })).toBeNull();
    expect(routedEffortFor("xhigh", { type: "tool_result" })).toBe("xhigh");
  });
  test("routing to the user's own level ends the routed one rather than pinning it", () => {
    expect(routedEffortFor("low", { type: "route", effort: "high", baseline: "high" })).toBeNull();
    expect(routedEffortFor(null, { type: "route", effort: "medium", baseline: "high" })).toBe("medium");
    expect(routedEffortFor(null, { type: "route", effort: "medium" })).toBe("medium");
  });
});

suite("the turn's note: the level a new user turn runs at, where the model reads it", () => {
  test("a system reminder naming the level and how to change it", () => {
    const note = turnNoteText({ level: "high" });
    expect(note.startsWith("<system-reminder>\n")).toBe(true);
    expect(note.endsWith("\n</system-reminder>")).toBe(true);
    expect(note).toContain("This turn runs at high effort, the user's setting.");
    expect(note).toContain("call Route first");
    expect(note).not.toMatch(/\b(CRITICAL|IMPORTANT|MUST|NEVER|ALWAYS)\b/);
  });
  test("names the user's cap when there is one", () => {
    expect(turnNoteText({ level: "medium", cap: "high" })).toContain("You can route up to high.");
    expect(turnNoteText({ level: "high" })).not.toContain("route up to");
  });
  test("a cap at or below the turn's level is never offered: only lower levels are", () => {
    for (const cap of ["high", "medium"]) {
      const note = turnNoteText({ level: "high", cap });
      expect(note).not.toContain("route up to");
      expect(note).not.toContain("higher for hard reasoning");
      expect(note).toContain("if it needs a lower level");
    }
    expect(turnNoteText({ level: "max", cap: "xhigh" })).not.toContain("route up to");
  });
  test("no level (a model without effort): no note", () => {
    expect(turnNoteText({ level: undefined })).toBeNull();
    expect(turnNoteText({ level: "" })).toBeNull();
  });
  // a new user turn on a model with per-message effort, the session's effort at `level`; upstream's
  // resolution needs the session's config, so it is stood in for (turn effort over the session's;
  // test/route-wire.test.js runs it with upstream's own)
  const at = (level, model = "claude-opus-5-5") => ({ model, sessionEffort: level });
  const FNS = { resolve: (m, value, o = {}) => o.turnEffort ?? value, normalize: (l) => l, takesEffort: (m) => m !== "no-effort" };
  const note = (turn, s) => routeTurnNote(turn, s, FNS);
  test("only while self-routing is on, and not under CLAUDE_CODE_EFFORT_LEVEL", () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    try {
      expect(note(at("high"), { selfRouting: true, maxEffort: null })).toBe(turnNoteText({ level: "high" }));
      expect(note(at("medium"), { selfRouting: true, maxEffort: "high" })).toBe(turnNoteText({ level: "medium", cap: "high" }));
      expect(note(at("high"), { selfRouting: false, maxEffort: null })).toBeNull();
      expect(note(at(undefined), { selfRouting: true, maxEffort: null })).toBeNull();
      process.env.CLAUDE_CODE_EFFORT_LEVEL = "low";
      expect(note(at("high"), { selfRouting: true, maxEffort: null })).toBeNull();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL; else process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("only on a model that takes per-message effort, and not after the API turned it down", () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    const on = { selfRouting: true, maxEffort: null };
    try {
      expect(note(at("high", "claude-opus-4-6"), on)).toBeNull();
      expect(note(at("high", "claude-fable-5-2"), on)).toBe(turnNoteText({ level: "high" }));
      // the last request on this model could not carry the marker (the beta was turned down)
      request("high", { perMessage: false });
      expect(note(at("high"), on)).toBeNull();
      request("high");
      expect(note(at("high"), on)).toBe(turnNoteText({ level: "high" }));
    } finally {
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("the level stated is the one the turn's request will run at", () => {
    // the turn's effort over the session's
    expect(turnLevel({ model: "claude-opus-5-5", turnEffort: "low", sessionEffort: "high" }, FNS)).toBe("low");
    expect(turnLevel({ model: "claude-opus-5-5", sessionEffort: "high" }, FNS)).toBe("high");
    // the model's ceiling, as the last request on that model had it, caps the level
    mainRouteRequest({ model: "claude-opus-5-5", baseline: "high", perMessage: true, levelFor: (l) => l, ceiling: "high" });
    expect(turnLevel({ model: "claude-opus-5-5", sessionEffort: "xhigh" }, FNS)).toBe("high");
    expect(turnLevel({ model: "claude-fable-5-2", sessionEffort: "xhigh" }, FNS)).toBe("xhigh");
    mainRouteRequest({ model: "claude-opus-5-5", baseline: "high", perMessage: true, levelFor: (l) => l });
    expect(turnLevel({ model: "claude-opus-5-5", sessionEffort: "xhigh" }, FNS)).toBe("xhigh");
    // a model that takes no effort, or upstream's resolution throwing: no level, so no note
    expect(turnLevel({ model: "no-effort", sessionEffort: "high" }, FNS)).toBeUndefined();
    expect(turnLevel({ model: "claude-opus-5-5", sessionEffort: "high" }, { ...FNS, resolve: () => { throw Error("config"); } })).toBeUndefined();
  });
  test("settings that can't be read give no note instead of throwing", () => {
    // in bun test the global config is not readable, as before a session allows it
    expect(() => routeTurnNote(at("high"))).not.toThrow();
    expect(note(at("high"))).toBeNull();
  });
});

suite("Route: a call that changes nothing says so and isn't counted as a route", () => {
  const main = {};
  const reset = () => routeEvent({ type: "user_turn" });
  test("routing to the level already in force", async () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    reset();
    request("high");
    try {
      const r = await RouteTool.create(main).call({ effort: "high", reason: "must be right" });
      expect(r.data).toMatchObject({ effort: "high", noop: true });
      expect(r.newMessages ?? []).toEqual([]);
      expect(routedEffort()).toBeNull();
      expect(routeResultText(r.data)).toBe("effort is already high; nothing changed");
    } finally {
      reset();
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("down, then back to the user's level: the second ends the route", async () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    reset();
    request("high");
    try {
      const down = await RouteTool.create(main).call({ effort: "low", reason: "a lookup" });
      // the next request applies it, and once it has run at it the footer shows it
      const next = request("high");
      expect(next.effort).toBe("low");
      next.ran("low");
      expect(routedEffort()).toBe("low");
      expect(routeResultText(down.data)).toBe("effort now: low (routed from high)");
      // the transcript's dim line, and the note that makes the level apply (below)
      expect(down.newMessages.map((m) => m.type)).toEqual(["system", "user"]);
      // still routed: routing to low again changes nothing
      const again = await RouteTool.create(main).call({ effort: "low", reason: "still a lookup" });
      expect(again.data.noop).toBe(true);
      const back = await RouteTool.create(main).call({ effort: "high", reason: "the real fix" });
      expect(routedEffort()).toBeNull();
      expect(routeResultText(back.data)).toBe("effort now: high (back to the user's setting)");
      expect(back.newMessages[0].content).toBe("routed back to high, the user's setting: the real fix");
      // each real route also adds a meta user message stating the level (why: the suite below)
      for (const [r, text] of [[down, routeEffectText({ effort: "low" })], [back, routeEffectText({ effort: "high", back: true })]]) {
        const note = r.newMessages.find((m) => m.type === "user");
        expect(note).toMatchObject({ type: "user", isMeta: true });
        expect(note.message.content).toBe(text);
      }
      expect(routeEffectText({ effort: "low" })).toBe("<system-reminder>\nRoute: effort is low from your next reply until the user's next message.\n</system-reminder>");
      expect(routeEffectText({ effort: "high", back: true })).toBe("<system-reminder>\nRoute: effort is back to high, the user's setting.\n</system-reminder>");
    } finally {
      reset();
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
});

// The request builder reports each main-session request (mainRouteRequest) and, once its body is
// built, the level it went out at (ran). Route and the footer go by those, not by what was asked.
suite("the level a request actually runs at", () => {
  const env = () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    return () => { if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before; };
  };
  const reset = () => routeEvent({ type: "user_turn" });
  test("the footer shows a routed level once a request has run at it, and not before", async () => {
    const restore = env();
    reset();
    try {
      request("high").ran("high");
      await RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      expect(routedEffort()).toBeNull();
      const next = request("high");
      expect(next.effort).toBe("low");
      next.ran("low");
      expect(routedEffort()).toBe("low");
      // a request that went out at another level (the route did not reach it) is not shown as routed
      const other = request("high");
      other.ran("high");
      expect(routedEffort()).toBeNull();
    } finally {
      reset();
      restore();
    }
  });
  test("a level a hook's effort holds: Route says so and changes nothing", async () => {
    const restore = env();
    reset();
    try {
      request("xhigh", { levelFor: () => "xhigh" });
      const r = await RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      expect(r.data).toMatchObject({ effort: "xhigh", noop: true });
      expect(routeResultText(r.data)).toBe("effort is already xhigh; nothing changed (low runs at xhigh here: a hook's effort or the model's ceiling sets it)");
      expect(routedEffort()).toBeNull();
    } finally {
      reset();
      restore();
    }
  });
  test("a model's ceiling below the asked level: the route is to the level that will run", async () => {
    const restore = env();
    reset();
    try {
      request("medium", { levelFor: (l) => (l === "xhigh" ? "high" : l) });
      const r = await RouteTool.create({}).call({ effort: "xhigh", reason: "hard" });
      expect(r.data).toMatchObject({ effort: "high", baseline: "medium" });
      expect(routeResultText(r.data)).toBe("effort now: high (routed from medium, xhigh runs at high here: a hook's effort or the model's ceiling sets it)");
      expect(request("medium").effort).toBe("high");
    } finally {
      reset();
      restore();
    }
  });
  test("a model that takes no effort, or thinking off: Route is refused", async () => {
    const restore = env();
    reset();
    try {
      request(undefined, { levelFor: () => undefined });
      expect(routeRefusal({})).toBe(NO_EFFORT);
      expect(await RouteTool.create({}).validateInput({ effort: "low", reason: "x" })).toMatchObject({ result: false, message: NO_EFFORT });
      await expect(RouteTool.create({}).call({ effort: "low", reason: "x" })).rejects.toThrow(NO_EFFORT);
      expect(routedEffort()).toBeNull();
    } finally {
      reset();
      restore();
    }
  });
  test("a request that can't carry the marker: Route is refused, and a route in force ends there", async () => {
    const restore = env();
    reset();
    try {
      request("high", { perMessage: false });
      expect(routeRefusal({})).toBe(NO_PER_MESSAGE);
      await expect(RouteTool.create({}).call({ effort: "low", reason: "x" })).rejects.toThrow(NO_PER_MESSAGE);
      // routed on a model with per-message effort, then the session moves to one without it
      request("high");
      await RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
      request("high").ran("low");
      expect(routedEffort()).toBe("low");
      const moved = request("high", { perMessage: false, model: "claude-opus-4-6" });
      expect(moved.effort).toBeUndefined();
      moved.ran("high");
      expect(routedEffort()).toBeNull();
      // and it stays ended when the model comes back
      expect(request("high").effort).toBeUndefined();
    } finally {
      reset();
      restore();
    }
  });
  test("the cap never routes below the user's level: an upward call it would bring there is a no-op", async () => {
    const restore = env();
    reset();
    try {
      // the user at xhigh, the cap at high: Route(xhigh) used to come out as high, a route down
      request("xhigh");
      const r = routeWith({ effort: "xhigh", reason: "hard" }, { maxEffort: "high" });
      expect(r.data).toMatchObject({ effort: "xhigh", noop: true });
      expect(routeResultText(r.data)).toBe("effort is already xhigh; nothing changed (the effort cap, high, is not above the user's xhigh)");
      expect(request("xhigh").effort).toBeUndefined();
      // routed down first: the same call goes back to the user's level
      routeWith({ effort: "low", reason: "a lookup" }, { maxEffort: "high" });
      const back = routeWith({ effort: "xhigh", reason: "hard again" }, { maxEffort: "high" });
      expect(back.data).toMatchObject({ effort: "xhigh", back: true });
      // a cap above the user's level still caps: medium to xhigh comes out as high
      reset();
      request("medium");
      const up = routeWith({ effort: "xhigh", reason: "hard" }, { maxEffort: "high" });
      expect(routeResultText(up.data)).toBe("effort now: high (routed from medium, effort capped from xhigh)");
      // a call below the user's level is routed down as before, capped or not
      reset();
      request("xhigh");
      expect(routeWith({ effort: "medium", reason: "cleanup" }, { maxEffort: "high" }).data).toMatchObject({ effort: "medium", baseline: "xhigh" });
    } finally {
      reset();
      restore();
    }
  });
  test("/clear, a compaction or another session: no route and no last request carry over", async () => {
    const restore = env();
    reset();
    try {
      for (const end of [() => routeEvent({ type: "reset" }), () => followSession("another-session")]) {
        request("high");
        await RouteTool.create({}).call({ effort: "low", reason: "a lookup" });
        request("high").ran("low");
        expect(routedEffort()).toBe("low");
        end();
        expect(routedEffort()).toBeNull();
        // the first request after it (a turn the user did not start) runs at the user's level
        expect(routeRefusal({})).toBe(NO_REQUEST);
        expect(request("high").effort).toBeUndefined();
      }
    } finally {
      reset();
      restore();
    }
  });
  test("the reason is one line, cut to its limit", () => {
    expect(reasonText("  a lookup,\n  then  done ")).toBe("a lookup, then done");
    const long = "word ".repeat(100);
    expect(reasonText(long).length).toBeLessThanOrEqual(REASON_MAX);
    expect(reasonText(long).endsWith("...")).toBe(true);
  });
});

// Meow's per-message effort rule: an effort marker placed after a user turn that holds only
// tool_result blocks waits for the next user turn with new input, and upstream's
// attachOutputConfig sends none there. A Route call's result is such a turn, so without its note
// the routed level would wait for the user's next message, which ends it. Run through upstream's
// own conversion and marker code: the note joins the tool result's turn and the marker follows.
const enginePresent = present && fs.existsSync(`${SRC}/meowcode-engine.js`);
(enginePresent ? describe : describe.skip)("a route takes effect on the next request, inside the turn", () => {
  const upstream = async () => {
    const eng = await import(`${SRC}/meowcode-engine.js`);
    const text = fs.readFileSync(`${SRC}/meowcode-engine.js`, "utf8");
    const grab = (name) => {
      const at = text.indexOf(`\nfunction ${name}(`);
      if (at < 0) throw Error(`upstream's ${name} is gone: re-check where the per-message effort marker goes`);
      return text.slice(at, text.indexOf("\n}\n", at) + 3);
    };
    const attach = new Function("createApiSystemMessage", `${["isAllToolResultMessage", "attachOutputConfig", "getOutputConfigLevels"].map(grab).join("\n")}\nreturn attachOutputConfig;`)((o) => ({ type: "api_system", outputConfig: o }));
    return { eng, attach };
  };
  const markers = (msgs) => msgs.flatMap((m, i) => (m.outputConfig?.effort ? [{ after: i - 1, effort: m.outputConfig.effort }] : []));

  test("routed to low mid-turn: the next request's last marker is low", async () => {
    const { eng, attach } = await upstream();
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    routeEvent({ type: "user_turn" });
    request("high");
    try {
      const human = eng.createUserMessage({ content: "Fix the bug, then count the lines." });
      const asst = { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), perTurnEffort: "high",
        message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 },
          content: [{ type: "tool_use", id: "toolu_1", name: "Route", input: { effort: "low", reason: "a line count" } }] } };
      const routed = await RouteTool.create({}).call({ effort: "low", reason: "a line count" });
      const result = eng.createUserMessage({ content: [{ type: "tool_result", tool_use_id: "toolu_1", content: routeResultText(routed.data) }], toolUseResult: routed.data, sourceToolAssistantUUID: asst.uuid });
      const withNote = eng.convertMessagesToApiFormat([human, asst, result, ...routed.newMessages], [], "claude-opus-5-5", {});
      const last = withNote.at(-1);
      expect(last.message.content.map((b) => b.type)).toEqual(["tool_result", "text"]);
      const out = attach(withNote, { effort: "low" });
      // the marker for low sits right after the routed turn (tool result + note), last
      expect(out.at(-1).outputConfig).toEqual({ effort: "low" });
      expect(out.at(-2)).toBe(last);
      expect(markers(out).map((m) => m.effort)).toEqual(["high", "low"]);
      // the control: the tool result alone gets no marker, so the request would stay at high
      const toolOnly = eng.convertMessagesToApiFormat([human, asst, result], [], "claude-opus-5-5", {});
      expect(markers(attach(toolOnly, { effort: "low" })).map((m) => m.effort)).toEqual(["high"]);
    } finally {
      routeEvent({ type: "user_turn" });
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
});

// 3 routed and 3 unrouted turns; costs are binary fractions, so the sums and averages are exact
const FIXTURE = [
  { baselineEffort: "medium", routedEfforts: ["high"], reasons: ["a hard debugging step"], costUsd: 0.5, elapsedMs: 30000 },
  { baselineEffort: "medium", routedEfforts: ["low"], reasons: ["a lookup"], costUsd: 0.25, elapsedMs: 6000 },
  { baselineEffort: "medium", routedEfforts: ["high", "low"], reasons: ["design", "cleanup"], costUsd: 0.75, elapsedMs: 24000 },
  { baselineEffort: "medium", routedEfforts: [], reasons: [], costUsd: 0.125, elapsedMs: 10000 },
  { baselineEffort: "medium", routedEfforts: [], reasons: [], costUsd: 0.25, elapsedMs: 20000 },
  { baselineEffort: "low", routedEfforts: [], reasons: [], costUsd: 0.375, elapsedMs: 3000 },
].map((e, i) => ({ time: `2026-10-21T10:0${i}:00.000Z`, sessionId: "s1", inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, ...e }));

// lines as this build logs them: a routed turn that mostly ran at low, a turn that carried an
// earlier turn's low over, and an unrouted one on another model
const NEW = [
  { model: "claude-opus-5-5", baselineEffort: "high", carriedEffort: null, routedEfforts: ["low"], reasons: ["a line count"], requestEfforts: { high: 1, low: 3 }, noopRoutes: 0, costUsd: 0.5, cacheReadTokens: 120000, cacheWriteTokens: 4000, elapsedMs: 8000 },
  { model: "claude-opus-5-5", baselineEffort: "high", carriedEffort: "low", routedEfforts: [], reasons: [], requestEfforts: { low: 2 }, noopRoutes: 0, costUsd: 0.25, cacheReadTokens: 60000, cacheWriteTokens: 1500, elapsedMs: 3000 },
  { model: "claude-fable-5-2", baselineEffort: "high", carriedEffort: null, routedEfforts: [], reasons: [], requestEfforts: { high: 4 }, noopRoutes: 1, costUsd: 2, cacheReadTokens: 2500000, cacheWriteTokens: 900, elapsedMs: 150000 },
];
const CARRIED_OLD = "carried over from the previous turn"; // how older builds logged a carried level, as a route

suite("summarizeRouteLog", () => {
  const avg = (turns, cost, read, write, ms) => ({ turns, avgCostUsd: cost, avgCacheReadTokens: read, avgCacheWriteTokens: write, avgElapsedMs: ms });
  const none = avg(0, null, null, null, null);
  test("routed against unrouted turns, with exact averages", () => {
    const s = summarizeRouteLog(FIXTURE);
    expect(s.routed).toEqual(avg(3, 0.5, 100, 0, 20000));
    expect(s.unrouted).toEqual(avg(3, 0.25, 100, 0, 11000));
    expect(s.carried).toEqual(none);
  });
  test("older lines without request levels: a routed turn counts at the highest level it routed to, an unrouted one at its baseline", () => {
    const t = (turns, costUsd, elapsedMs) => ({ turns, costUsd, cacheReadTokens: 100 * turns, cacheWriteTokens: 0, elapsedMs });
    expect(summarizeRouteLog(FIXTURE).byLevel).toEqual({ high: t(2, 1.25, 54000), low: t(2, 0.625, 9000), medium: t(2, 0.375, 30000) });
  });
  test("a turn counts at the level most of its requests ran at, not the highest it routed to", () => {
    const s = summarizeRouteLog([{ baselineEffort: "high", routedEfforts: ["xhigh", "low"], requestEfforts: { xhigh: 1, low: 5 }, costUsd: 1, elapsedMs: 10 }]);
    expect(Object.keys(s.byLevel)).toEqual(["low"]);
    // a tie goes to the level other than the baseline
    expect(Object.keys(summarizeRouteLog([{ baselineEffort: "high", routedEfforts: ["low"], requestEfforts: { high: 2, low: 2 } }]).byLevel)).toEqual(["low"]);
  });
  test("a carried level is not a route: carried turns count apart, at their carried level", () => {
    const s = summarizeRouteLog(NEW);
    expect(s.routed).toEqual(avg(1, 0.5, 120000, 4000, 8000));
    expect(s.carried).toEqual(avg(1, 0.25, 60000, 1500, 3000));
    expect(s.unrouted).toEqual(avg(1, 2, 2500000, 900, 150000));
    expect(Object.keys(s.byLevel).sort()).toEqual(["high", "low"]);
    expect(s.byLevel.low.turns).toBe(2);
    expect(s.noops).toBe(1);
    // older lines logged the carried level as the turn's first route
    const old = summarizeRouteLog([{ baselineEffort: "high", routedEfforts: ["low"], reasons: [CARRIED_OLD], costUsd: 0.5, elapsedMs: 1 }, { baselineEffort: "high", routedEfforts: ["low", "medium"], reasons: [CARRIED_OLD, "mid"], costUsd: 0.5, elapsedMs: 1 }]);
    expect([old.carried.turns, old.routed.turns]).toEqual([1, 1]);
    expect(Object.keys(old.byLevel).sort()).toEqual(["low", "medium"]);
  });
  test("turns by model, with how many were routed", () => {
    const s = summarizeRouteLog(NEW);
    expect(s.byModel["claude-opus-5-5"]).toEqual({ turns: 2, routed: 1, costUsd: 0.75, cacheReadTokens: 180000, cacheWriteTokens: 5500, elapsedMs: 11000 });
    expect(s.byModel["claude-fable-5-2"]).toMatchObject({ turns: 1, routed: 0 });
    // older lines have no model
    expect(Object.keys(summarizeRouteLog(FIXTURE).byModel)).toEqual(["unknown"]);
  });
  test("an empty log, and lines that aren't entries", () => {
    const empty = { byLevel: {}, byModel: {}, routed: none, carried: none, unrouted: none, noops: 0 };
    expect(summarizeRouteLog([])).toEqual(empty);
    expect(summarizeRouteLog([null, 3, "x"])).toEqual(empty);
  });
  test("a turn that only routed to its own baseline ran at the baseline: unrouted, and its calls are no-ops", () => {
    // as older builds logged them: the call is in routedEfforts
    const old = { baselineEffort: "high", routedEfforts: ["high", "high"], costUsd: 1, elapsedMs: 1000 };
    // as this build logs them: no-op calls are counted, not listed
    const now = { baselineEffort: "high", routedEfforts: [], noopRoutes: 2, costUsd: 0.5, elapsedMs: 500 };
    // a real route, then back to the baseline: routed
    const real = { baselineEffort: "high", routedEfforts: ["low", "high"], noopRoutes: 0, costUsd: 0.25, elapsedMs: 250 };
    const s = summarizeRouteLog([old, now, real]);
    expect(s.noops).toBe(4);
    expect(s.routed).toEqual(avg(1, 0.25, 0, 0, 250));
    expect(s.unrouted).toEqual(avg(2, 0.75, 0, 0, 750));
    expect(s.byLevel).toEqual({ high: { turns: 3, costUsd: 1.75, cacheReadTokens: 0, cacheWriteTokens: 0, elapsedMs: 1750 } });
  });
  test("a turn without a known baseline counts as unknown, never as a level it didn't have", () => {
    expect(Object.keys(summarizeRouteLog([{ baselineEffort: null, routedEfforts: [], costUsd: 0.5, elapsedMs: 1000 }]).byLevel)).toEqual(["unknown"]);
  });
});

suite("logTurn", () => {
  test("appends one JSON line per turn under ~/.claude/meowcode without CLAUDE_CONFIG_DIR, creating the directory", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const file = routeLogPath();
      expect(file).toBe(path.join(home, ".claude", "meowcode", "route-log.jsonl"));
      expect(fs.existsSync(path.dirname(file))).toBe(false);
      expect(logTurn(FIXTURE[0])).toBe(true);
      expect(logTurn(FIXTURE[3])).toBe(true);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      expect(lines.at(-1)).toBe(""); // each line ends with a newline
      expect(lines.slice(0, -1).map((l) => JSON.parse(l))).toEqual([FIXTURE[0], FIXTURE[3]]);
      expect(readRouteLog()).toEqual([FIXTURE[0], FIXTURE[3]]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("goes in the session's config directory when CLAUDE_CONFIG_DIR names one", () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/x/meowcode/config";
    try {
      expect(routeLogPath()).toBe(path.join("/x/meowcode/config", "meowcode", "route-log.jsonl"));
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
  test("a failed append returns false instead of throwing", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      fs.writeFileSync(path.join(home, ".claude"), "a file where the directory should be");
      expect(logTurn(FIXTURE[0])).toBe(false);
      expect(readRouteLog()).toEqual([]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  test("readRouteLog skips lines that don't parse", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    try {
      fs.mkdirSync(path.dirname(routeLogPath()), { recursive: true });
      fs.writeFileSync(routeLogPath(), `${JSON.stringify(FIXTURE[1])}\n{"cut off\n\n`);
      expect(readRouteLog()).toEqual([FIXTURE[1]]);
    } finally {
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

suite("turnEntry: a turn's line from the cost tracker's totals at its start and end", () => {
  const start = { costUsd: 1.5, inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 200 };
  const end = { costUsd: 1.75, inputTokens: 130, outputTokens: 90, cacheReadTokens: 3000, cacheWriteTokens: 260 };
  test("the spec's fields, in order, with the turn's own usage", () => {
    const e = turnEntry({ startedAt: Date.parse("2026-10-21T10:00:00.000Z"), endedAt: Date.parse("2026-10-21T10:00:12.500Z"), sessionId: "s1", baselineEffort: "medium", routes: [{ effort: "high", reason: "hard" }], start, end });
    expect(Object.keys(e)).toEqual(["time", "sessionId", "baselineEffort", "routedEfforts", "reasons", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "costUsd", "elapsedMs", "noopRoutes", "model", "carriedEffort", "requestEfforts"]);
    expect(e).toEqual({ time: "2026-10-21T10:00:00.000Z", sessionId: "s1", baselineEffort: "medium", routedEfforts: ["high"], reasons: ["hard"], inputTokens: 30, outputTokens: 40, cacheReadTokens: 2000, cacheWriteTokens: 60, costUsd: 0.25, elapsedMs: 12500, noopRoutes: 0, model: null, carriedEffort: null, requestEfforts: {} });
  });
  test("calls that changed nothing are counted at the end", () => {
    const e = turnEntry({ startedAt: 0, endedAt: 1, sessionId: "s1", baselineEffort: "high", routes: [], noops: 2, start, end });
    expect(e.noopRoutes).toBe(2);
    expect(e.routedEfforts).toEqual([]);
  });
  test("totals that went down (a cleared ledger) give 0, not a negative", () => {
    const e = turnEntry({ startedAt: 0, endedAt: 5, sessionId: "s1", baselineEffort: null, routes: [], start: end, end: start });
    expect([e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.costUsd]).toEqual([0, 0, 0, 0, 0]);
    expect(e.routedEfforts).toEqual([]);
    expect(e.baselineEffort).toBeNull();
  });
});

suite("a turn's line from the turn as it ran", () => {
  test("its model, its requests' levels, a carried level apart from its routes, logged by the setting as the turn started", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "route-log-"));
    const before = process.env.HOME, beforeConfig = process.env.CLAUDE_CONFIG_DIR, beforeEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    process.env.HOME = home;
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
    try {
      routeEvent({ type: "user_turn" });
      // a turn the user started: routes down for the line count, back up for the fix
      beginRouteTurn({ selfRouting: true });
      request("high").ran("high");
      recordMainLoopUsage(usage, 0.01);
      await RouteTool.create({}).call({ effort: "low", reason: "a line count" });
      for (let i = 0; i < 3; i++) request("high").ran("low");
      endRouteTurn();
      let line = readRouteLog().at(-1);
      expect(line).toMatchObject({ model: "claude-opus-5-5", baselineEffort: "high", carriedEffort: null, routedEfforts: ["low"], reasons: ["a line count"], requestEfforts: { high: 1, low: 3 } });
      // the next turn starts with the route still in force (a task notification, not the user)
      beginRouteTurn({ selfRouting: true });
      request("high").ran("low");
      recordMainLoopUsage(usage, 0.01);
      endRouteTurn();
      line = readRouteLog().at(-1);
      expect(line).toMatchObject({ carriedEffort: "low", routedEfforts: [], reasons: [], requestEfforts: { low: 1 } });
      // a turn that started with the experiment off is not logged
      const n = readRouteLog().length;
      beginRouteTurn({ selfRouting: false });
      request("high").ran("low");
      recordMainLoopUsage(usage, 0.01);
      endRouteTurn();
      expect(readRouteLog().length).toBe(n);
    } finally {
      routeEvent({ type: "user_turn" });
      process.env.HOME = before;
      if (beforeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = beforeConfig;
      if (beforeEnv !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = beforeEnv;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

suite("the main loop's own usage: what a turn's line counts", () => {
  test("each main-loop request adds its usage and cost; bad values add nothing", () => {
    const before = mainLoopTotals();
    recordMainLoopUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }, 0.01);
    recordMainLoopUsage({ input_tokens: 3, output_tokens: NaN }, undefined);
    recordMainLoopUsage(null, "x");
    const after = mainLoopTotals();
    const e = turnEntry({ startedAt: 0, endedAt: 1, sessionId: "s", baselineEffort: "medium", routes: [], start: before, end: after });
    expect([e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.costUsd]).toEqual([13, 5, 100, 7, 0.01]);
  });
  test("the totals handed out are a copy", () => {
    const t = mainLoopTotals();
    t.inputTokens += 1e9;
    expect(mainLoopTotals().inputTokens).not.toBe(t.inputTokens);
  });
});

suite("display", () => {
  const icon = (l) => ({ low: "○", medium: "◐", high: "●", xhigh: "◉" })[l];
  test("the footer label while a routed level is in force, keeping what upstream shows after the level", () => {
    expect(routedEffortLabel("◐ medium · /effort", "medium", "high", false, icon)).toBe("◐ medium → ● high (routed) · /effort");
    expect(routedEffortLabel("◐ medium · ultracode · /effort", "medium", "high", false, icon)).toBe("◐ medium → ● high (routed) · ultracode · /effort");
  });
  test("the screen reader form", () => {
    expect(routedEffortLabel("effort: medium · /effort", "medium", "high", true, icon)).toBe("effort: medium → effort: high (routed) · /effort");
  });
  test("nothing routed, routed to the same level, or no effort shown: upstream's label is kept", () => {
    expect(routedEffortLabel("◐ medium · /effort", "medium", null, false, icon)).toBe("◐ medium · /effort");
    expect(routedEffortLabel("● high · /effort", "high", "high", false, icon)).toBe("● high · /effort");
    expect(routedEffortLabel(undefined, undefined, "high", false, icon)).toBeUndefined();
  });
  test("a label that doesn't start with the baseline's own text is replaced whole", () => {
    expect(routedEffortLabel("something else", "medium", "high", false, icon)).toBe("◐ medium → ● high (routed)");
  });
  test("the spinner's effort suffix while routed", () => {
    expect(routedEffortSuffix(" with low effort", "low")).toBe(" with low effort (routed)");
    expect(routedEffortSuffix(" with high effort", null)).toBe(" with high effort");
    expect(routedEffortSuffix("", "low")).toBe("");
  });
  test("the tool result", () => {
    expect(routeResultText({ effort: "high", baseline: "medium", notes: [] })).toBe("effort now: high (routed from medium)");
    expect(routeResultText({ effort: "medium", baseline: "low", notes: ["effort capped from xhigh"] })).toBe("effort now: medium (routed from low, effort capped from xhigh)");
    expect(routeResultText({ effort: "low", baseline: null, notes: [] })).toBe("effort now: low (routed)");
    expect(routeResultText({ effort: "high", baseline: "high", noop: true, notes: [] })).toBe("effort is already high; nothing changed");
    expect(routeResultText({ effort: "medium", baseline: "high", noop: true, notes: ["effort capped from xhigh"] })).toBe("effort is already medium; nothing changed (effort capped from xhigh)");
    expect(routeResultText({ effort: "high", baseline: "high", back: true, notes: [] })).toBe("effort now: high (back to the user's setting)");
  });
});

const cmdPresent = fs.existsSync(`${SRC}/commands/route-command.js`);
const { routeStatsText, SELF_SELECTED, call: routeCall } = cmdPresent ? await import(`${SRC}/commands/route-command.js`) : {};

(cmdPresent ? describe : describe.skip)("/route stats", () => {
  test("a missing or empty log is one line", () => {
    expect(routeStatsText([], { on: true, file: "~/.claude/meowcode/route-log.jsonl" })).toBe("Self-routing: no turns logged yet (~/.claude/meowcode/route-log.jsonl).");
    expect(routeStatsText([], { on: false, file: "~/x.jsonl" })).toBe("Self-routing: no turns logged yet (~/x.jsonl). Turn it on in /config: Self-routing (experimental).");
  });
  test("older lines: levels in order, then routed against unrouted, then by model, per turn, and what the averages compare", () => {
    expect(routeStatsText(FIXTURE, { on: true, file: "~/log.jsonl" }).split("\n")).toEqual([
      "Self-routing (on): 6 turns in ~/log.jsonl, 3 routed (50%)",
      "",
      "level      turns  cost/turn  read/turn write/turn  time/turn",
      "low            2    $0.3125        100          0       4.5s",
      "medium         2    $0.1875        100          0      15.0s",
      "high           2    $0.6250        100          0      27.0s",
      "",
      "routed         3    $0.5000        100          0      20.0s",
      "unrouted       3    $0.2500        100          0      11.0s",
      "",
      "model      turns routed  cost/turn  read/turn write/turn",
      "unknown        6      3    $0.3750        100          0",
      "",
      SELF_SELECTED,
      "",
      "Route calls that changed nothing: 0",
    ]);
  });
  test("carried turns apart from routed ones, cache reads and writes, models", () => {
    expect(routeStatsText(NEW, { on: true, file: "f" }).split("\n")).toEqual([
      "Self-routing (on): 3 turns in f, 1 routed (33%), 1 carried over",
      "",
      "level      turns  cost/turn  read/turn write/turn  time/turn",
      "low            2    $0.3750      90.0k       2.8k       5.5s",
      "high           1    $2.0000       2.5M        900     2m 30s",
      "",
      "routed         1    $0.5000     120.0k       4.0k       8.0s",
      "carried        1    $0.2500      60.0k       1.5k       3.0s",
      "unrouted       1    $2.0000       2.5M        900     2m 30s",
      "",
      "model             turns routed  cost/turn  read/turn write/turn",
      "claude-opus-5-5       2      1    $0.3750      90.0k       2.8k",
      "claude-fable-5-2      1      0    $2.0000       2.5M        900",
      "",
      SELF_SELECTED,
      "",
      "Route calls that changed nothing: 1",
    ]);
    expect(SELF_SELECTED).toContain("routed and unrouted turns are different work");
  });
  test("a group without turns shows dashes; long times in minutes", () => {
    const lines = routeStatsText([{ baselineEffort: "xhigh", routedEfforts: [], costUsd: 2, elapsedMs: 150000 }, { baselineEffort: null, routedEfforts: [], costUsd: 1, elapsedMs: 500 }], { on: false, file: "f" }).split("\n");
    expect(lines.slice(0, 9)).toEqual([
      "Self-routing (off): 2 turns in f, 0 routed (0%)",
      "",
      "level      turns  cost/turn  read/turn write/turn  time/turn",
      "xhigh          1    $2.0000          0          0     2m 30s",
      "unknown        1    $1.0000          0          0       0.5s",
      "",
      "routed         0          –          –          –          –",
      "unrouted       2    $1.5000          0          0     1m 15s",
      "",
    ]);
  });
  test("a time just under two minutes reads 2m 0s, never 1m 60s", () => {
    const lines = routeStatsText([{ baselineEffort: "high", routedEfforts: [], costUsd: 1, elapsedMs: 119500 }], { on: true, file: "f" }).split("\n");
    expect(lines[3]).toBe("high           1    $1.0000          0          0      2m 0s");
  });
  test("other arguments get the usage line", async () => {
    expect(await routeCall("frobnicate")).toEqual({ type: "text", value: "Usage: /route stats" });
  });
});

suite("Route refuses in call() too (a runner path can skip validateInput)", () => {
  const input = { effort: "low", reason: "a lookup" };
  test("a non-main context: call refuses with the same text and nothing is routed", async () => {
    const ctx = { agentContext: { agentType: "subagent" } };
    expect(routeRefusal(ctx)).toBe(MAIN_ONLY);
    expect(await RouteTool.create(ctx).validateInput(input)).toEqual({ result: false, message: MAIN_ONLY, errorCode: 1 });
    await expect(RouteTool.create(ctx).call(input)).rejects.toThrow(MAIN_ONLY);
    expect(routedEffort()).toBeNull();
  });
  test("under CLAUDE_CODE_EFFORT_LEVEL, call refuses with the env text", async () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    process.env.CLAUDE_CODE_EFFORT_LEVEL = "medium";
    try {
      expect(routeRefusal({})).toBe("effort is set by CLAUDE_CODE_EFFORT_LEVEL");
      await expect(RouteTool.create({}).call(input)).rejects.toThrow("effort is set by CLAUDE_CODE_EFFORT_LEVEL");
      expect(routedEffort()).toBeNull();
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL; else process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
  });
  test("the main session (no agent context, or the main one) may route", () => {
    const before = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    request("high");
    try {
      expect(routeRefusal({})).toBeUndefined();
      expect(routeRefusal({ agentContext: { agentType: "main" } })).toBeUndefined();
    } finally {
      if (before !== undefined) process.env.CLAUDE_CODE_EFFORT_LEVEL = before;
    }
    routeEvent({ type: "user_turn" });
  });
});
