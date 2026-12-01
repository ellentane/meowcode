// End to end through the built binary: upstream's real query loop runs foreign turns against the
// fake provider across several turns (tools, resume, compaction, dropped streams, safety stops,
// a provider switch, a custom subagent), with every Anthropic credential set to a marker. It
// carries the conformance test (spec section 16: an unknown request key or block type fails here
// after an upstream update) and the append-only check of the cache discipline (spec section 6
// (b)): within a session and effort, every provider request keeps system, tools, effort and model
// and only appends messages, under one session-id: the salted hash of the session's id (ruling
// 26), never the raw id Anthropic receives.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. The binary cases run one
// at a time (each binary run costs memory) and are skipped where there is no binary.
import "./support/provider-env.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { SALT_FILE, deriveCacheKey } from "../customize/added/src/meow-provider-cache-key.js";
import { appendOnlyBreaks, fakeView } from "./support/append-only.js";
import { claudeReply, controlHeaderNames, finish, open, startFakeProvider, text, thinking, tool } from "./support/fake-provider.js";
import { BIN, freshHome, runMeowcode } from "./support/run-meowcode.js";

// The message.id of every assistant line in a session's transcript.
function transcriptAssistantIds(home, sessionId) {
  const projects = path.join(home.configDir, "projects");
  const file = fs.readdirSync(projects).map((dir) => path.join(projects, dir, `${sessionId}.jsonl`)).find((f) => fs.existsSync(f));
  if (!file) throw new Error(`no transcript for ${sessionId} under ${projects}`);
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "assistant").map((entry) => entry.message?.id);
}

// Ruling 26: the key a provider sees for an upstream session or agent id, under the salt the
// binary made in this home's config directory.
const providerKey = (home, id) => deriveCacheKey(fs.readFileSync(path.join(home.configDir, "providers", SALT_FILE), "utf8").trim(), id);

// The ids upstream gave this home's sessions (<id>.jsonl) and subagents (agent-<id>.jsonl).
function upstreamIds(home) {
  const out = { sessions: [], agents: [] };
  const walk = (dir) => {
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (/^agent-.+\.jsonl$/.test(e.name)) out.agents.push(e.name.slice(6, -6));
      else if (/^[0-9a-f-]{36}\.jsonl$/.test(e.name)) out.sessions.push(e.name.slice(0, -6));
    }
  };
  walk(path.join(home.configDir, "projects"));
  return out;
}

// A brief the Agent tool launches: this fork's subagent prompt check (meow-subagent-lint.js)
// sends a prompt under 200 characters, or one with no deliverable, back to the parent. The call
// passes run_in_background: false, since subagents run in the background by default and the
// parent would end its turn on the launch receipt.
const SUB_PROMPT = "This checks that a custom agent runs on the model its frontmatter names. Nothing needs reading " +
  "or changing here: answer with the word SUB and nothing else, since the parent only reads that one word of your reply.";

describe("appendOnlyBreaks", () => {
  const q = (messages, head = {}, followUp = false) => ({ body: { model: "fake-sol", effort: "medium", system: [{ type: "text", text: "S" }], tools: [], ...head, followUp, messages } });
  const u = (t) => ({ role: "user", content: [{ type: "text", text: t }] });
  const a = (t) => ({ role: "assistant", content: [{ type: "text", text: t }] });

  test("a chain that only appends has no breaks, an equal re-send included", () => {
    expect(appendOnlyBreaks([q([u("1")]), q([u("1")]), q([u("1"), a("2"), u("3")])])).toEqual([]);
  });

  test("a changed head or a rewritten, reordered or dropped item is a break", () => {
    const base = q([u("1"), a("2")]);
    expect(appendOnlyBreaks([base, q([u("1"), a("2"), u("3")], { effort: "high" })])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([u("1"), a("2"), u("3")], { system: [{ type: "text", text: "S2" }] })])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([u("1"), a("2"), u("3")], { tools: [{ name: "x" }] })])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([u("1"), a("2"), u("3")], { model: "fake-luna" })])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([u("1 at 10:02"), a("2"), u("3")])])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([a("2"), u("1")])])).toEqual([1]);
    expect(appendOnlyBreaks([base, q([u("1")])])).toEqual([1]);
  });

  test("key order counts", () => {
    const reordered = { role: "user", content: [{ text: "1", type: "text" }] };
    expect(appendOnlyBreaks([q([u("1")]), q([reordered])])).toEqual([1]);
  });

  test("a wire-only follow-up is skipped, and the next request compares with the one before it", () => {
    const chain = [q([u("1")]), q([u("1"), a("p"), u("continue")], {}, true), q([u("1"), a("2"), u("3")])];
    expect(chain.map(fakeView)[1]).toBeNull();
    expect(appendOnlyBreaks(chain)).toEqual([]);
  });

  test("a break restarts the chain: the request after it compares with the break", () => {
    expect(appendOnlyBreaks([q([u("1"), a("2")]), q([u("summary")]), q([u("summary"), a("4")])])).toEqual([1]);
  });

  test("a view decides what a request is", () => {
    const view = (r) => (r.skip ? null : { head: r.h, items: r.i });
    expect(appendOnlyBreaks([{ h: 1, i: [1] }, { skip: true }, { h: 1, i: [1, 2] }, { h: 2, i: [1, 2] }], view)).toEqual([3]);
  });
});

describe.skipIf(!BIN)("foreign turns through the binary", () => {
  let fake, home, ENV;
  const seen = []; // every fake request of every case, for the closing conformance check
  const raw = []; // each case's upstream ids and fake requests, for the closing id check
  beforeAll(async () => {
    fake = await startFakeProvider();
    ENV = {
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      ANTHROPIC_AUTH_TOKEN: "SEAMTOKEN",
      ANTHROPIC_CUSTOM_HEADERS: "X-Seam-Custom: SEAMCUSTOM",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
    };
  });
  beforeEach(() => {
    fake.reset();
    home = freshHome();
  });
  afterEach(() => {
    seen.push(...fake.requests("fake"));
    raw.push({ ids: upstreamIds(home), requests: [...fake.requests("fake")] });
    home.cleanup();
  });
  afterAll(async () => {
    await fake?.close();
  });

  test.skipIf(!BIN)("a tool turn: seam isolation, allow-list conformance, no billing header", async () => {
    fs.writeFileSync(path.join(home.cwd, "note.txt"), "NOTE_42");
    fake.script("fake", { events: [...tool("toolu_fk_1", "Read", { file_path: path.join(home.cwd, "note.txt") }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("read it"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "read note.txt", "--model", "fake-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r.result, r.stderr).toMatchObject({ is_error: false, result: "read it" });
    const [q1, q2] = fake.requests("fake");
    expect(Object.keys(q1.headers).sort()).toEqual(await controlHeaderNames(fake));
    expect(JSON.stringify(fake.requests("fake"))).not.toMatch(/SEAMKEY|SEAMTOKEN|SEAMCUSTOM|x-anthropic-billing-header/);
    expect(Object.keys(q1.body).sort()).toEqual(["effort", "followUp", "inbound", "messages", "model", "replay", "shape", "stop_sequences", "system", "tool_choice", "tools"]);
    for (const q of fake.requests("fake")) expect(q.body.inbound.unknown).toEqual([]); // conformance: an unknown key or block fails here
    expect(JSON.stringify(q2.body.messages)).toContain("NOTE_42");
    expect(q1.body.tools.some((t) => "defer_loading" in t)).toBe(false);
  }, 60000);

  test.skipIf(!BIN)("append-only: each request extends the previous one, under one session-id", async () => {
    fs.writeFileSync(path.join(home.cwd, "a.txt"), "A_1");
    fs.writeFileSync(path.join(home.cwd, "b.txt"), "B_2");
    fake.script("fake", { events: [...tool("toolu_fk_a", "Read", { file_path: path.join(home.cwd, "a.txt") }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...thinking("t", "meow1:fake:s1"), ...tool("toolu_fk_b", "Read", { file_path: path.join(home.cwd, "b.txt") }), finish({ kind: "tool_use" })] });
    fake.script("fake", { events: [...text("both read"), finish({ kind: "end_turn" })] });
    const r1 = await runMeowcode({ args: ["-p", "read a.txt then b.txt", "--model", "fake-sol", "--allowedTools", "Read"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "both read" });
    fake.script("fake", { events: [...text("second turn"), finish({ kind: "end_turn" })] });
    await runMeowcode({ args: ["-p", "and now?", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    const qs = fake.requests("fake");
    expect(qs.length).toBe(4);
    expect(appendOnlyBreaks(qs)).toEqual([]); // no timestamp, reorder or rewrite ahead of the newest items
    expect(qs.map((q) => q.headers["session-id"])).toEqual(Array(4).fill(providerKey(home, r1.result.session_id))); // one stable key per session, resume included
  }, 90000);

  test.skipIf(!BIN)("several turns: a resumed session sends the first turn's history", async () => {
    fake.script("fake", { events: [...text("first"), finish({ kind: "end_turn" })] });
    const r1 = await runMeowcode({ args: ["-p", "turn one", "--model", "fake-sol"], env: ENV, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false, result: "first" });
    fake.script("fake", { events: [...text("second"), finish({ kind: "end_turn" })] });
    await runMeowcode({ args: ["-p", "turn two", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    const msgs = JSON.stringify(fake.requests("fake")[1].body.messages);
    expect(msgs).toContain("turn one");
    expect(msgs).toContain("first");
    expect(msgs).toContain("turn two");
    const ids = transcriptAssistantIds(home, r1.result.session_id);
    expect(ids.length).toBeGreaterThanOrEqual(2); // one assistant line per turn at least
    expect(ids.every((id) => id.startsWith("msg-fk-"))).toBe(true);
  }, 90000);

  test.skipIf(!BIN)("prompt is too long triggers compaction and the turn continues", async () => {
    // upstream never compacts a single exchange (isSingleTurn: fewer than two API rounds), so
    // "go on" continues a session with one turn in it
    fake.script("fake", { events: [...text("first"), finish({ kind: "end_turn" })] });
    const r0 = await runMeowcode({ args: ["-p", "turn one", "--model", "fake-sol"], env: ENV, ...home });
    expect(r0.result, r0.stderr).toMatchObject({ is_error: false, result: "first" });
    fake.script("fake", { status: 400, json: { error: { kind: "overflow", message: "too long", tokens: 250000, limit: 150000 } } });
    // a summary outside <summary> tags is asked for once more (hasSummaryBlock), which would take the next reply
    fake.script("fake", { events: [...text("<summary>SUMMARY</summary>"), finish({ kind: "end_turn" })] }, { match: "summar" });
    fake.script("fake", { events: [...text("after compaction"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "go on", "--model", "fake-sol", "--resume", r0.result.session_id], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("after compaction");
    expect(JSON.parse(fs.readFileSync(path.join(home.configDir, "providers/windows.json"), "utf8"))).toEqual({ "fake-sol": 150000 });
    // The exact chain. Not /summar/i over the history: every request's first message lists skills
    // whose descriptions say "summarize", so such a predicate holds for a break anywhere.
    const qs = fake.requests("fake");
    expect(qs.length).toBe(4); // turn one, the overflow, the compaction request, the continued turn
    expect(appendOnlyBreaks(qs)).toEqual([2, 3]); // only the compaction request and the turn after it
    expect(JSON.stringify(qs[2].body.messages.at(-1))).toContain("<summary> block"); // index 2 is the compact prompt
    expect(new Set(qs.map((q) => JSON.stringify(fakeView(q).head))).size).toBe(1); // system, tools, effort and model kept
    expect(qs.map((q) => q.headers["session-id"])).toEqual(Array(4).fill(providerKey(home, r.result.session_id))); // compaction keys on the session (spec 6 (a))
  }, 90000);

  test.skipIf(!BIN)("a drop inside the first open block: upstream re-sends without streaming, served folded", async () => {
    fake.script("fake", { events: [...open("partial"), { drop: true }] });
    fake.script("fake", { events: [...text("whole"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: ENV, ...home });
    expect(fake.requests("fake").map((q) => q.body.shape)).toEqual(["stream", "fold"]);
    expect(appendOnlyBreaks(fake.requests("fake"))).toEqual([]);
    expect(r.result?.result, r.stderr).toBe("whole");
  }, 60000);

  test.skipIf(!BIN)("a drop after a finished block: upstream keeps the partial reply and nudges", async () => {
    fake.script("fake", { events: [...text("partial"), { drop: true }] });
    fake.script("fake", { events: [...text(" whole"), finish({ kind: "end_turn" })] });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: ENV, ...home });
    expect(fake.requests("fake").length).toBe(2); // one nudge, no more
    const [q1, q2] = fake.requests("fake");
    expect([q1.body.shape, q2.body.shape]).toEqual(["stream", "stream"]);
    const tail = q2.body.messages.slice(-2);
    expect(tail[0].role).toBe("assistant");
    expect(JSON.stringify(tail[0].content)).toContain("partial");
    expect(tail[1].role).toBe("user");
    expect(appendOnlyBreaks([q1, q2])).toEqual([]);
    expect(r.result?.result, r.stderr).toContain("whole");
  }, 60000);

  test.skipIf(!BIN)("five safety stops in a row give up", async () => {
    for (let i = 0; i < 5; i++) fake.script("fake", { events: [finish({ kind: "skip", reason: "safety" })] });
    const r = await runMeowcode({ args: ["-p", "hi", "--model", "fake-sol"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("Fake provider stopped the reply: safety");
    expect(fake.requests("fake").length).toBe(5);
  }, 60000);

  test.skipIf(!BIN)("switching provider: Claude with tool search, then fake, then Claude", async () => {
    fake.script("anthropic", claudeReply({ thinking: "plan", tool: { id: "toolu_01A", name: "ToolSearch", input: { query: "notebook" } } }), { model: "opus" });
    fake.script("anthropic", claudeReply({ text: "claude done" }), { model: "opus" });
    const r1 = await runMeowcode({ args: ["-p", "find a tool", "--model", "claude-opus-5-5"], env: { ...ENV, ENABLE_TOOL_SEARCH: "true" }, ...home });
    expect(r1.result, r1.stderr).toMatchObject({ is_error: false });
    if (!fake.requests("anthropic").some((q) => (q.body.tools ?? []).some((t) => t.defer_loading))) throw new Error("tool search did not engage in this env");
    fake.script("fake", { events: [...text("fake done"), finish({ kind: "end_turn" })] });
    const r2 = await runMeowcode({ args: ["-p", "go on", "--model", "fake-sol", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r2.result, r2.stderr).toMatchObject({ is_error: false, result: "fake done" });
    const q = JSON.stringify(fake.requests("fake").at(-1).body);
    expect(q).not.toContain("tool_reference");
    expect(q).not.toContain("defer_loading");
    expect(q).not.toContain('"plan"');
    const before = fake.requests("anthropic").length;
    const r3 = await runMeowcode({ args: ["-p", "back", "--model", "claude-opus-5-5", "--resume", r1.result.session_id], env: ENV, ...home });
    expect(r3.result?.is_error, r3.stderr).toBe(false);
    const back = fake.requests("anthropic").slice(before);
    expect(back.some((x) => /opus/.test(x.body.model ?? ""))).toBe(true); // the Claude turn reached the anthropic face
    // the billing header's foreign ids: providers-guards tests its builder (here the fake's base
    // URL is not first party, so its id segments never go out at all)
  }, 120000);

  test.skipIf(!BIN)("a Claude parent's custom agent whose frontmatter names fake-sol runs on the fake", async () => {
    fs.mkdirSync(path.join(home.cwd, ".claude/agents"), { recursive: true });
    fs.writeFileSync(path.join(home.cwd, ".claude/agents/fake-helper.md"), "---\nname: fake-helper\ndescription: helps\nmodel: fake-sol\n---\nAnswer briefly.\n");
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01B", name: "Agent", input: { subagent_type: "fake-helper", description: "ask", prompt: SUB_PROMPT, run_in_background: false } } }), { model: "opus" });
    fake.script("fake", { events: [...text("SUB_OK"), finish({ kind: "end_turn" })] });
    fake.script("anthropic", claudeReply({ text: "parent done" }), { model: "opus" });
    const r = await runMeowcode({ args: ["-p", "delegate", "--model", "claude-opus-5-5"], env: ENV, ...home });
    expect(r.result?.result, r.stderr).toBe("parent done");
    expect(fake.requests("fake").length).toBe(1);
    const { agents } = upstreamIds(home);
    expect(agents.length).toBe(1);
    expect(fake.requests("fake")[0].headers["session-id"]).toBe(providerKey(home, agents[0])); // a fresh subagent keys on its own id
    expect(providerKey(home, agents[0])).not.toBe(providerKey(home, r.result.session_id));
    expect(JSON.stringify(fake.requests("anthropic").at(-1).body.messages)).toContain("SUB_OK");
  }, 60000);

  // Ruling 26, over every case above: no upstream session or subagent id reaches the provider,
  // in a header or anywhere in a body, with one exception that is conversation content: after a
  // compaction upstream tells the model where the full transcript is (.../projects/<dir>/<session
  // id>.jsonl), so that it can read it. Only that path form is let through.
  test.skipIf(!BIN)("no provider request carries an upstream session or agent id", () => {
    const ids = raw.flatMap((c) => [...c.ids.sessions, ...c.ids.agents]);
    expect(ids.length).toBeGreaterThan(0);
    expect(raw.some((c) => c.ids.agents.length && c.requests.length)).toBe(true);
    let transcriptPaths = 0;
    for (const c of raw) {
      const sent = JSON.stringify(c.requests);
      for (const id of [...c.ids.sessions, ...c.ids.agents]) {
        const transcript = new RegExp(`/projects/[^"/\\\\]+/${id}\\.jsonl`, "g");
        transcriptPaths += sent.match(transcript)?.length ?? 0;
        expect(sent.replace(transcript, "").includes(id), id).toBe(false);
      }
    }
    expect(transcriptPaths).toBeGreaterThan(0); // the compaction case is among them, so the exception is live
  });

  // Runs last: the conformance rule over every canned session above (compaction, the folded
  // re-send, the nudge, the subagent and the provider switch included), not only the tool turn.
  test.skipIf(!BIN)("conformance: no case sent a request key or block type the seam does not know", () => {
    expect(seen.length).toBeGreaterThan(0);
    expect([...new Set(seen.flatMap((q) => q.body.inbound?.unknown ?? ["(no inbound report)"]))]).toEqual([]);
  });
});
