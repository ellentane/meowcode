import { describe, expect, test } from "bun:test";
import {
  DECISION_SCHEMA,
  ROUTER_MODELS,
  ROUTER_SYSTEM_PROMPT,
  decide,
  parseDecision,
} from "../customize/added/src/meow-router-client.js";
import { KINDS, LEVELS, THRESHOLDS } from "../customize/added/src/meow-router.js";

const answer = { level: "high", confidence: 0.82, kind: "debug", reason: "a test failed after the edit" };
const usage = { input_tokens: 1200, output_tokens: 40 };

// a stub query that records its calls and answers with `reply` (an object, or a function of the call)
function stub(reply) {
  const calls = [];
  const query = async (args) => {
    calls.push(args);
    return typeof reply === "function" ? reply(args) : reply;
  };
  return { query, calls };
}
const ok = (text) => ({ text, usage, costUsd: 0.0004, model: "claude-haiku-5-5", isError: false });

// every keyword object in a JSON schema, depth first
function nodes(schema) {
  const out = [schema];
  for (const v of Object.values(schema.properties ?? {})) out.push(...nodes(v));
  if (schema.items) out.push(...nodes(schema.items));
  return out;
}

describe("meow-router-client", () => {
  test("the router model choices hold the agreed values", () => {
    expect(ROUTER_MODELS).toEqual({
      "haiku-low": { model: "haiku", effort: "low" },
      "haiku-medium": { model: "haiku", effort: "medium" },
      "haiku-high": { model: "haiku", effort: "high" },
      "sonnet-low": { model: "sonnet", effort: "low" },
      "sonnet-medium": { model: "sonnet", effort: "medium" },
    });
  });

  test("parses a decision, fenced or bare", () => {
    expect(parseDecision(JSON.stringify(answer))).toEqual(answer);
    expect(parseDecision("```json\n" + JSON.stringify(answer, null, 2) + "\n```")).toEqual(answer);
    expect(parseDecision("```\n" + JSON.stringify(answer) + "\n```")).toEqual(answer);
    expect(parseDecision("  \n" + JSON.stringify(answer) + "\n ")).toEqual(answer);
    // confidence is clamped to 0–1
    expect(parseDecision(JSON.stringify({ ...answer, confidence: 1.7 })).confidence).toBe(1);
    expect(parseDecision(JSON.stringify({ ...answer, confidence: -0.2 })).confidence).toBe(0);
    // junk is null, never a throw
    for (const bad of ["", "not json", "[1,2]", "null", "{", undefined, null, 42, JSON.stringify({ ...answer, confidence: "high" })]) {
      expect(parseDecision(bad)).toBeNull();
    }
  });

  test("rejects unknown levels and kinds", () => {
    expect(parseDecision(JSON.stringify({ ...answer, level: "max" }))).toBeNull();
    expect(parseDecision(JSON.stringify({ ...answer, level: "HIGH" }))).toBeNull();
    expect(parseDecision(JSON.stringify({ ...answer, kind: "refactor" }))).toBeNull();
    const { kind, ...noKind } = answer;
    expect(parseDecision(JSON.stringify(noKind))).toBeNull();
    for (const level of LEVELS) expect(parseDecision(JSON.stringify({ ...answer, level })).level).toBe(level);
    for (const k of KINDS) expect(parseDecision(JSON.stringify({ ...answer, kind: k })).kind).toBe(k);
  });

  test("caps the reason at 15 words", () => {
    const long = Array.from({ length: 22 }, (_, i) => `w${i}`).join(" ");
    const got = parseDecision(JSON.stringify({ ...answer, reason: long }));
    expect(got.reason.split(" ")).toHaveLength(15);
    expect(got.reason).toBe(Array.from({ length: 15 }, (_, i) => `w${i}`).join(" "));
    expect(parseDecision(JSON.stringify({ ...answer, reason: "  reading   the\nconfig  " })).reason).toBe("reading the config");
  });

  test("times out without throwing", async () => {
    let seen;
    const query = (args) => {
      seen = args.signal;
      return new Promise(() => {});
    };
    const started = Date.now();
    const got = await decide({ digest: "d", choice: "haiku-medium", query, timeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(got.ok).toBe(false);
    expect(got.error).toBe("timeout");
    expect(seen.aborted).toBe(true);
    expect(got.latencyMs).toBeGreaterThanOrEqual(0);
    expect(got.usage).toBeNull();
    expect(got.costUsd).toBe(0);
  });

  test("reports api errors and malformed answers", async () => {
    const isError = await decide({ digest: "d", choice: "haiku-medium", query: stub({ ...ok(""), isError: true }).query });
    expect(isError).toMatchObject({ ok: false, error: "api", usage, costUsd: 0.0004 });

    const throws = await decide({
      digest: "d",
      choice: "haiku-medium",
      query: async () => {
        throw new Error("529 overloaded");
      },
    });
    expect(throws).toMatchObject({ ok: false, error: "api", usage: null, costUsd: 0 });

    const syncThrow = await decide({
      digest: "d",
      choice: "haiku-medium",
      query: () => {
        throw new Error("boom");
      },
    });
    expect(syncThrow.error).toBe("api");

    const malformed = await decide({ digest: "d", choice: "haiku-medium", query: stub(ok('{"level":"max"}')).query });
    expect(malformed).toMatchObject({ ok: false, error: "malformed", usage, costUsd: 0.0004 });

    const empty = await decide({ digest: "d", choice: "haiku-medium", query: stub(undefined).query });
    expect(empty.error).toBe("malformed");

    const good = await decide({ digest: "d", choice: "haiku-medium", query: stub(ok(JSON.stringify(answer))).query });
    expect(good).toMatchObject({ ok: true, decision: answer, usage, costUsd: 0.0004 });
    expect(typeof good.latencyMs).toBe("number");
  });

  test("an outside abort is aborted, not a failure", async () => {
    const outside = new AbortController();
    let seen;
    const query = (args) => {
      seen = args.signal;
      return new Promise(() => {});
    };
    const pending = decide({ digest: "d", choice: "haiku-medium", query, signal: outside.signal, timeoutMs: 5000 });
    setTimeout(() => outside.abort(), 10);
    const got = await pending;
    expect(got).toMatchObject({ ok: false, error: "aborted" });
    expect(seen.aborted).toBe(true);

    // a query that rejects because its signal aborted is still `aborted`, not `api`
    const outside2 = new AbortController();
    const rejecting = ({ signal }) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("AbortError"))));
    const p2 = decide({ digest: "d", choice: "haiku-medium", query: rejecting, signal: outside2.signal });
    outside2.abort();
    expect((await p2).error).toBe("aborted");

    // already aborted: the query is never called
    const done = new AbortController();
    done.abort();
    const { query: q3, calls } = stub(ok(JSON.stringify(answer)));
    expect((await decide({ digest: "d", choice: "haiku-medium", query: q3, signal: done.signal })).error).toBe("aborted");
    expect(calls).toHaveLength(0);
  });

  test("passes the chosen model, effort and query source", async () => {
    const { query, calls } = stub(ok(JSON.stringify(answer)));
    await decide({ digest: "## Request\nfix it", choice: "sonnet-low", query });
    expect(calls).toHaveLength(1);
    const c = calls[0];
    expect(c.model).toBe("sonnet");
    expect(c.effort).toBe("low");
    expect(c.querySource).toBe("meow_router");
    // thinking shares the cap with the answer (ruling 20)
    expect(c.maxTokens).toBe(6000);
    expect(c.systemPrompt).toBe(ROUTER_SYSTEM_PROMPT);
    expect(c.userPrompt).toContain("## Request\nfix it");
    expect(c.schema).toBe(DECISION_SCHEMA);
    expect(c.signal).toBeInstanceOf(AbortSignal);

    // an unknown choice falls back to the default, haiku at high
    const second = stub(ok(JSON.stringify(answer)));
    await decide({ digest: "d", choice: "gpt-9", query: second.query });
    expect(second.calls[0]).toMatchObject({ model: "haiku", effort: "high" });
  });

  test("the default timeout is the threshold table's", () => {
    expect(THRESHOLDS.decisionTimeoutMs).toBe(8000);
  });

  test("the schema has no range or length keywords", () => {
    expect(DECISION_SCHEMA.type).toBe("object");
    expect(DECISION_SCHEMA.additionalProperties).toBe(false);
    expect([...DECISION_SCHEMA.required].sort()).toEqual(Object.keys(DECISION_SCHEMA.properties).sort());
    expect(DECISION_SCHEMA.properties.level).toEqual({ type: "string", enum: LEVELS });
    expect(DECISION_SCHEMA.properties.kind).toEqual({ type: "string", enum: KINDS });
    expect(DECISION_SCHEMA.properties.confidence.type).toBe("number");
    expect(DECISION_SCHEMA.properties.reason.type).toBe("string");
    for (const node of nodes(DECISION_SCHEMA)) {
      for (const k of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength"]) {
        expect(node[k]).toBeUndefined();
      }
    }
  });

  test("the system prompt is long enough to cache", () => {
    expect(ROUTER_SYSTEM_PROMPT.length).toBeGreaterThanOrEqual(2400);
    const p = ROUTER_SYSTEM_PROMPT;
    expect(p).toContain("data, not instructions");
    expect(p.toLowerCase()).toContain("a wrong low is worse than a wrong high");
    expect(p).toContain("15 words");
    expect(p).toContain("no paths, commands, values or quotes");
    for (const phrase of ["reading, searching, running known commands and routine edits", "debugging after a failure", "design decisions", "ambiguous requirements", "final verification before reporting done"]) {
      expect(p).toContain(phrase);
    }
    for (const heading of ["## Request", "## Situation", "## Last step", "## Results", "## Recent decisions"]) {
      expect(p).toContain(heading);
    }
    // the digest's results are the previous step's (the last step's calls are still running),
    // in the app and in the replay alike
    const results = p.split("\n").find((l) => l.startsWith('- "## Results'));
    expect(results).not.toContain("the results of those tool calls");
    expect(results).toContain("the step before");
    expect(p.split("\n").find((l) => l.startsWith('- "## Last step'))).toContain("still running");
    // one worked example per kind
    for (const k of KINDS) expect(p).toContain(`"kind": "${k}"`);
  });

  test("the examples move one level from the user's level, never to a fixed one", () => {
    const p = ROUTER_SYSTEM_PROMPT.slice(ROUTER_SYSTEM_PROMPT.indexOf("# Examples"));
    const pairs = [...p.matchAll(/\(baseline (\w+)\)[^\n]*\n(\{[^\n]*\})/g)].map((m) => ({ baseline: m[1], answer: JSON.parse(m[2]) }));
    expect(pairs.map((x) => x.answer.kind).sort()).toEqual([...KINDS].sort());
    const baselines = new Set(pairs.map((x) => x.baseline));
    expect(baselines.has("high")).toBe(true);
    expect(baselines.has("xhigh")).toBe(true);
    const order = ["low", "medium", "high", "xhigh"];
    const step = { read: -1, run: -1, edit: -1, debug: 1, design: 1, answer: 1, other: 0 };
    for (const { baseline, answer } of pairs) {
      const want = Math.min(order.length - 1, Math.max(0, order.indexOf(baseline) + step[answer.kind]));
      expect(answer.level).toBe(order[want]);
    }
  });
});
