import "./support/gemini-env.js";
// WebSearch on a registry model, end to end through the built binary in an interactive session
// under a pty (test/support/pty-tui.js): the model calls upstream's WebSearch tool, the tool's
// inner request goes to that model's own provider with its native search (OpenAI's `web_search`
// tool, Google Search grounding), and the result comes back in upstream's own text-and-links
// shape. No request of the search reaches the Anthropic face; a session on one of our models
// still searches there, as before. The providers are the local fakes, signed in with placeholder
// credentials; every other host goes to a closed port.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Needs python with pyte.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { geminiHome, geminiReply, isGenerate } from "./support/gemini-env.js";
import { seedOpenAI } from "./support/openai-env.js";
import { oaCall, oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import { PYTE, startTui } from "./support/pty-tui.js";
import { BIN, freshHome } from "./support/run-meowcode.js";
import { geminiSearchSse, grounding, oaCitedText, oaSearchCall } from "./support/search-replies.js";

const QUERY = "meowcode release notes";
const SEARCH_PROMPT = "Perform a web search for the query: ";
const NET_OFF = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" };
const CITED = [{ url: "https://example.com/notes", title: "Release notes" }, { url: "https://docs.example.org/changes", title: "Changes" }];
const REDIRECT = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";

function filesUnder(dir, pred, out = []) {
  for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) filesUnder(p, pred, out);
    else if (pred(e.name)) out.push(p);
  }
  return out;
}

// The WebSearch results upstream recorded in the session's transcript (toolUseResult).
const searchResults = (home) =>
  filesUnder(path.join(home.configDir, "projects"), (n) => n.endsWith(".jsonl"))
    .flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)))
    .map((e) => e.toolUseResult)
    .filter((r) => r && typeof r === "object" && r.query === QUERY);

function setGlobalConfig(home, patch) {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
}

// An interactive session on `home` with `args`: waits for the prompt, types `prompt`, waits for
// `done` on the screen, and quits.
async function session(home, { args, env }, prompt, done) {
  setGlobalConfig(home, { customApiKeyResponses: { approved: [env.ANTHROPIC_API_KEY], rejected: [] } });
  const tui = startTui({ args: [...args, "--allowedTools", "WebSearch"], env: { ...env, HOME: home.root }, ...home });
  try {
    await tui.waitFor((s) => /\/effort|shift\+tab to cycle/.test(s), "prompt");
    await tui.type(prompt);
    return await tui.waitFor((s) => s.includes(done), `"${done}"`, 30000);
  } finally {
    await tui.close();
  }
}

// What reached the Anthropic face that a search would send: a request carrying the server tool,
// or the inner request's prompt.
const anthropicSearches = (fake) => fake.requests("anthropic").filter((q) => {
  const body = JSON.stringify(q.body ?? {});
  return body.includes("web_search_20250305") || body.includes(SEARCH_PROMPT);
});

// Whether every request that reached the Anthropic face is the session's title, which upstream
// puts on Haiku for every session (a helper call that stays where it is): no tools, the session
// text in the last user message. The search never goes there.
const onlyTitles = (fake) => fake.requests("anthropic").every((q) =>
  q.path === "/anthropic/v1/messages" && /haiku/.test(q.body.model ?? "") && !(q.body.tools ?? []).length
  && JSON.stringify(q.body.messages?.at(-1)?.content ?? "").includes("<session>\\n"));

describe.skipIf(!BIN || !PYTE)("WebSearch on a registry model searches with the model's own provider", () => {
  let fake, oa, home, ENV;
  beforeAll(async () => {
    fake = await startFakeProvider();
    oa = await startFakeOpenAI();
  });
  beforeEach(() => {
    fake.reset();
    oa.reset();
    home = freshHome();
    ENV = {
      MEOWCODE_OPENAI_API_BASE: oa.apiBase,
      MEOWCODE_OPENAI_AUTH_BASE: oa.authBase,
      MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
      ANTHROPIC_BASE_URL: fake.anthropicUrl,
      ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
      MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
      ...NET_OFF,
    };
  });
  afterEach(() => home.cleanup());
  afterAll(async () => {
    await fake?.close();
    await oa?.close();
  });

  test("a GPT session: the inner request goes to OpenAI with the web_search tool, the links come back as upstream's", async () => {
    seedOpenAI(home.configDir);
    oa.script({ events: oaStream(oaCall({ callId: "call_ws", name: "WebSearch", args: { query: QUERY } }), oaCompleted()) }, { match: "look up the release" });
    oa.script({ events: oaStream(oaSearchCall({ query: QUERY }), oaCitedText("The release shipped on Monday.", CITED), oaCompleted({ input: 900, output: 40 })) }, { match: SEARCH_PROMPT });
    oa.script({ events: oaStream(oaText("GPT_SEARCH_DONE"), oaCompleted()) });
    await session(home, { args: ["--model", "gpt-6.2-sol"], env: ENV }, "look up the release", "GPT_SEARCH_DONE");

    const requests = oa.requests("responses");
    const searches = requests.filter((q) => (q.body.tools ?? []).some((t) => t.type === "web_search"));
    expect(searches.length, JSON.stringify(requests.map((q) => q.body.tools?.map((t) => t.type)))).toBe(1);
    const [search] = searches;
    expect(search.body.tools).toEqual([{ type: "web_search", external_web_access: true }]);
    expect(search.body.model).toBe("gpt-6.2-sol");
    expect(search.body.tool_choice).toBe("auto");
    expect(JSON.stringify(search.body.input)).toContain(SEARCH_PROMPT + QUERY);
    expect(search.headers.authorization).toBe("Bearer at-1");                       // the ChatGPT sign-in's token
    // the main loop got upstream's text-and-links result
    const after = requests.at(-1);
    const output = after.body.input.find((item) => item.type === "function_call_output")?.output ?? "";
    expect(output).toContain(`Web search results for query: "${QUERY}"`);
    expect(output).toContain('Links: [{"title":"Release notes","url":"https://example.com/notes"},{"title":"Changes","url":"https://docs.example.org/changes"}]');
    expect(output).toContain("The release shipped on Monday.");
    expect(searchResults(home)).toEqual([expect.objectContaining({
      query: QUERY, searchCount: 1,
      results: [{ tool_use_id: expect.stringMatching(/^srvtoolu_oa_/), content: CITED.map(({ title, url }) => ({ title, url })) }, "The release shipped on Monday."],
    })]);
    expect(anthropicSearches(fake)).toEqual([]);
    expect(onlyTitles(fake)).toBe(true);
  }, 90000);

  test("a Gemini session: the inner request goes to Code Assist with googleSearch only, the links come back as upstream's", async () => {
    const { env } = await geminiHome(home, fake);
    const call = { functionCall: { id: "call_1", name: "WebSearch", args: { query: QUERY } }, thoughtSignature: "SIG-1" };
    fake.script("google", geminiReply([call, { text: "" }]));
    fake.script("google", { raw: [geminiSearchSse([{ text: "Grounded answer." }], { metadata: grounding([QUERY], [[`${REDIRECT}a`, "example.com"], [`${REDIRECT}b`, "news.example.org"]]) })] });
    fake.script("google", geminiReply([{ text: "GEMINI_SEARCH_DONE" }, { text: "", thoughtSignature: "SIG-2" }]));
    await session(home, { args: ["--model", "gemini-4-hydrogen"], env: { ...ENV, ...env } }, "look up the release", "GEMINI_SEARCH_DONE");

    const generates = fake.requests("google").filter(isGenerate);
    const searches = generates.filter((q) => JSON.stringify(q.body.request?.tools ?? []).includes("googleSearch"));
    expect(searches.length).toBe(1);
    const [search] = searches;
    expect(search.body.request.tools).toEqual([{ googleSearch: {} }]);
    expect([search.body.project, search.body.model]).toEqual(["proj-test", "gemini-4-hydrogen-low"]);
    expect(JSON.stringify(search.body.request.contents)).toContain(SEARCH_PROMPT + QUERY);
    const after = generates.at(-1);
    const response = after.body.request.contents.flatMap((c) => c.parts).find((p) => p.functionResponse)?.functionResponse.response.output ?? "";
    expect(response).toContain(`Web search results for query: "${QUERY}"`);
    expect(response).toContain(`Links: [{"title":"example.com","url":"${REDIRECT}a"},{"title":"news.example.org","url":"${REDIRECT}b"}]`);
    expect(searchResults(home)).toEqual([expect.objectContaining({
      query: QUERY, searchCount: 1,
      results: [{ tool_use_id: expect.stringMatching(/^srvtoolu_gg_/), content: [{ title: "example.com", url: `${REDIRECT}a` }, { title: "news.example.org", url: `${REDIRECT}b` }] }, "Grounded answer."],
    })]);
    expect(anthropicSearches(fake)).toEqual([]);
    expect(onlyTitles(fake)).toBe(true);
  }, 90000);

  test("a failed GPT search is an error naming OpenAI and its reason, and nothing falls back", async () => {
    seedOpenAI(home.configDir);
    oa.script({ events: oaStream(oaCall({ callId: "call_ws", name: "WebSearch", args: { query: QUERY } }), oaCompleted()) }, { match: "look up the release" });
    oa.script({ status: 400, json: { error: { message: "Tool 'web_search' is not supported with this model.", type: "invalid_request_error", param: "tools", code: null } } }, { match: SEARCH_PROMPT });
    oa.script({ events: oaStream(oaText("GPT_SEARCH_FAILED_SEEN"), oaCompleted()) });
    await session(home, { args: ["--model", "gpt-6.2-sol"], env: ENV }, "look up the release", "GPT_SEARCH_FAILED_SEEN");
    const requests = oa.requests("responses");
    expect(requests.filter((q) => (q.body.tools ?? []).some((t) => t.type === "web_search")).length).toBe(1);   // not sent again
    const output = requests.at(-1).body.input.find((item) => item.type === "function_call_output")?.output ?? "";
    expect(output).toContain("OpenAI web search with gpt-6.2-sol failed: Tool 'web_search' is not supported with this model.");
    expect(anthropicSearches(fake)).toEqual([]);
    expect(onlyTitles(fake)).toBe(true);
  }, 90000);

  test("a session on one of our models still searches on the Anthropic face, with the server tool", async () => {
    const lastUser = (q) => JSON.stringify(q.body.messages?.findLast((m) => m.role === "user")?.content ?? "");
    // the session's title request also holds the prompt, so its reply is scripted first
    fake.script("anthropic", claudeReply({ text: '{"title":"Look up"}' }), { match: "<session>\n" });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_01ws", name: "WebSearch", input: { query: QUERY } } }), { match: "look up the release" });
    fake.script("anthropic", claudeReply({ text: "first-party summary" }), { match: SEARCH_PROMPT });
    fake.script("anthropic", claudeReply({ text: "CLAUDE_SEARCH_DONE" }));
    await session(home, { args: ["--model", "claude-opus-5-5"], env: ENV }, "look up the release", "CLAUDE_SEARCH_DONE");
    const searches = anthropicSearches(fake).filter((q) => lastUser(q).includes(SEARCH_PROMPT));
    expect(searches.length).toBe(1);
    expect(searches[0].body.tools.map((t) => t.type)).toContain("web_search_20250305");
    expect(oa.requests("responses")).toEqual([]);
    expect(fake.requests("google").filter(isGenerate)).toEqual([]);
  }, 90000);
});
