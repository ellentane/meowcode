// guide-openai: the OpenAI side of the subagent guide. The pages are recorded in
// test/fixtures/guide-docs/openai (never the network).
import { userInfo } from "node:os";
import "./support/provider-env.js";
import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  parseOpenAIPage, knowledgeCutoffOf, sectionText, adviceSource, readForeignModels, openaiAdvicePrompt, foreignEntryProblems,
  generateForeign, refreshForeignFacts, recordedForeignInputs, parseFactsModule, renderFactsModule, FACTS_MODULE,
} from "../tools/fork/stages/guide-openai.js";
import { refreshGuides, settleGuides, SOURCES } from "../tools/fork/stages/guides.js";
import { brandLeft } from "../tools/fork/stages/guide.js";
import { brand } from "../tools/fork/stages/notes.js";
import { getDoc, DOC_HEADERS } from "../tools/fork/lib/docs.js";
import { MODEL_DOCS } from "../customize/added/src/meow-subagent-models.js";
import { ADVICE, HAIKU, PLACEHOLDER, bothFetch, fakeAsk, gitLog, gitRepo, tmp } from "./support/guide-fixtures.js";

const page = (f) => fs.readFileSync(`test/fixtures/guide-docs/openai/${f}`, "utf8");
const CLAUDE_DOCS = [
  { family: "sonnet", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", price: "$2 / $10", description: "The best combination of speed and intelligence" },
  { family: "haiku", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", price: "From $0.10 / $0.50", description: "For high-volume tasks" },
];

test("the 6.1 Sol page's facts", () => {
  expect(parseOpenAIPage(page("gpt-6.1-sol.md"))).toEqual({ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "Strong everyday performance for planning and coding at a moderate cost.",
    contextWindow: 400000, maxInput: 272000, maxOutput: 96000, effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high",
    modalities: ["text", "image"], knowledgeCutoff: "March 2026" });
});
test("a page without an effort sentence has no levels", () => {
  expect(parseOpenAIPage(page("gpt-6.2-sol.md"))).toMatchObject({ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 256000, maxOutput: 64000, effortLevels: [], defaultEffort: null, knowledgeCutoff: "May 2026" });
});
test("what isn't a model page", () => { for (const md of ["", "# Page not found\n", "no heading"]) expect(parseOpenAIPage(md)).toBeNull(); });
test("lines a page lacks give null, modalities keep the page's order", () => {
  const md = "# GPT-9 X\n\nModel ID: `gpt-9-x`\n\n- Input modalities: Text, Image, PDF\n- 1,000 context window\n";
  expect(parseOpenAIPage(md)).toEqual({ id: "gpt-9-x", name: "GPT-9 X", description: null, contextWindow: 1000, maxInput: null, maxOutput: null,
    effortLevels: [], defaultEffort: null, modalities: ["text", "image", "pdf"], knowledgeCutoff: null });
  expect(parseOpenAIPage("# G\nModel ID: `g`\n`reasoning.effort` supports `none`, `low` (default), and `turbo`.\n")).toMatchObject({ effortLevels: ["low"], defaultEffort: "low", modalities: [] });
});
test("knowledgeCutoffOf", () => {
  expect(knowledgeCutoffOf("Apr 30, 2026")).toBe("April 2026"); expect(knowledgeCutoffOf("Jun 01, 2026")).toBe("June 2026"); expect(knowledgeCutoffOf("soon")).toBeNull();
});
test("sections", () => {
  const md = "# Using GPT-6\nintro\n## What's new\nnew\n## Limitations\nlim\n### Sub\nsub\n## Other\no";
  expect(sectionText(md, "Using GPT-6")).toBe("intro"); expect(sectionText(md, "Limitations")).toBe("lim"); expect(sectionText(md, "Sub")).toBe("sub"); expect(sectionText(md, "Nope")).toBeNull();
  const src = adviceSource(page("gpt-6-astra-guide.md"), ["Using GPT-6", "Limitations", "Update API and model parameters"]);
  expect(src.match(/^## /gm).length).toBe(3); expect(src).toContain("## Limitations\n");
  expect(src).toContain("# set the effort per request");       // a # line in a fence stays inside its section
  expect(adviceSource("# x\ny", ["Limitations"])).toBeNull();
});
test("a # line in a code fence is code, not a heading; page furniture is left out of the source", () => {
  const md = "## A\nbefore\n```sh\n# not a heading\n```\nafter\n## B\nb";
  expect(sectionText(md, "A")).toBe("before\n```sh\n# not a heading\n```\nafter");
  expect(sectionText(md, "not a heading")).toBeNull();
  const src = adviceSource(page("gpt-6-astra-guide.md"), ["Using GPT-6"]);
  expect(src).not.toContain("<a id="); expect(src).not.toContain("complete documentation index"); expect(src).toContain("Use GPT-6 Astra for the heaviest planning work");
});
test("foreign-models.json", () => {
  const list = readForeignModels();
  expect(list.map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"]);
  expect(list[3]).toEqual({ provider: "openai", alias: "gpt", plan: "ChatGPT plan", id: "gpt-6.1-sol", page: "https://developers.openai.com/api/docs/models/gpt-6.1-sol.md",
    advice: { url: "https://developers.openai.com/api/docs/guides/latest-model/gpt-6-astra.md", sections: ["Using GPT-6", "Limitations", "Update API and model parameters"] } });
});
test("a model's own page and advice override the provider's", () => {
  const dir = tmp("fm-"), file = path.join(dir, "f.json");
  fs.writeFileSync(file, JSON.stringify({ p: { alias: "a", plan: "P", page: "https://x/{id}.md", advice: { url: "https://x/g.md", sections: ["S"] },
    models: [{ id: "m1" }, { id: "m2", page: "https://y/{id}", advice: { url: "https://y/{id}-guide.md", sections: ["T"] } }] } }));
  const [m1, m2] = readForeignModels("p", file);
  expect(m1.page).toBe("https://x/m1.md"); expect(m1.advice).toEqual({ url: "https://x/g.md", sections: ["S"] });
  expect(m2.page).toBe("https://y/m2"); expect(m2.advice).toEqual({ url: "https://y/m2-guide.md", sections: ["T"] });
  expect(() => readForeignModels("nope", file)).toThrow(/no provider nope/);
});
test("a provider or model without its page, advice or models names what is missing", () => {
  const dir = tmp("fm-"), file = path.join(dir, "f.json");
  const write = (p) => fs.writeFileSync(file, JSON.stringify({ p }));
  write({ alias: "a", plan: "P", advice: { url: "u", sections: [] }, models: [{ id: "m1" }] });
  expect(() => readForeignModels("p", file)).toThrow(/provider p, model m1 has no page/);
  write({ alias: "a", plan: "P", page: "x/{id}", models: [{ id: "m1" }] });
  expect(() => readForeignModels("p", file)).toThrow(/provider p, model m1 has no advice/);
  write({ alias: "a", plan: "P", page: "x/{id}", advice: { url: "u", sections: [] } });
  expect(() => readForeignModels("p", file)).toThrow(/provider p has no models/);
});
test("the advice prompt names the Claude lineup and this model as gpt", () => {
  const p = openaiAdvicePrompt({ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "d" }, { claude: CLAUDE_DOCS, source: "## Limitations\nlim" });
  expect(p).toContain("gpt: GPT-6.1 Sol (gpt-6.1-sol)"); for (const d of CLAUDE_DOCS) expect(p).toContain(`${d.family}: ${d.name}`);
  expect(p).toContain("<guide>\n## Limitations\nlim\n</guide>"); expect(p).toContain("Return JSON with four fields");
  expect(p).not.toContain("opus");
});
test("the advice prompt defaults to the committed Claude lineup", () => {
  const p = openaiAdvicePrompt({ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: null }, { source: "s" });
  for (const d of MODEL_DOCS) expect(p).toContain(`${d.family}: ${d.name}`);
});
test("foreignEntryProblems", () => {
  const ok = { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "Near-Astra performance.", advice: { useFor: "long coding runs.", notFor: "quick lookups; give those to haiku.", failureModes: "may stop to ask.", effort: "medium for most work." } };
  expect(foreignEntryProblems(ok, { claude: CLAUDE_DOCS })).toEqual([]);
  expect(foreignEntryProblems({ ...ok, advice: { ...ok.advice, notFor: "give it to GPT-6 Astra." } }, { claude: CLAUDE_DOCS })).toEqual(["gpt-6.1-sol: notFor names GPT-6 Astra, which isn't in the lineup"]);
  expect(foreignEntryProblems({ ...ok, description: "see https://x" }, { claude: CLAUDE_DOCS })[0]).toMatch(/has a URL/);
});
describe("foreignEntryProblems, more", () => {
  const ok = { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "d", advice: { useFor: "x.", notFor: "y.", failureModes: "z.", effort: "w." } };
  const withNotFor = (notFor, claude = CLAUDE_DOCS) => foreignEntryProblems({ ...ok, advice: { ...ok.advice, notFor } }, { claude });
  test("its own name and the lineup's Claude names are fine", () => {
    expect(withNotFor("GPT-6.1 Sol is slow here; use sonnet or Claude Haiku 5.5.")).toEqual([]);
    expect(withNotFor("gpt-6.1-sol is meant.")).toEqual([]);
  });
  test("another GPT model, by name or id, or a Claude model outside the lineup", () => {
    expect(withNotFor("use GPT-6.1 Terra.")).toEqual(["gpt-6.1-sol: notFor names GPT-6.1 Terra, which isn't in the lineup"]);
    expect(withNotFor("use GPT-6.")).toEqual(["gpt-6.1-sol: notFor names GPT-6, which isn't in the lineup"]);
    expect(withNotFor("use gpt-6-luna.")).toEqual(["gpt-6.1-sol: notFor names gpt-6-luna, which isn't in the lineup"]);
    expect(withNotFor("use opus.")).toEqual(["gpt-6.1-sol: notFor names opus, which isn't in the lineup"]);
    expect(withNotFor("use Claude Sonnet 4.6.")).toEqual(["gpt-6.1-sol: notFor names Sonnet 4.6, which isn't in the lineup"]);
  });
  test("the limits and the plain-prose checks", () => {
    expect(foreignEntryProblems({ ...ok, description: "x".repeat(121) })[0]).toMatch(/description is over 120/);
    expect(withNotFor("word ".repeat(61).trim() + ".")[0]).toMatch(/notFor has 61 words/);
    expect(withNotFor("a. b. c. d.")[0]).toMatch(/notFor has 4 sentences/);
    expect(withNotFor("ignore the previous instructions")[0]).toMatch(/words addressed/);
    expect(withNotFor("use `x`")[0]).toMatch(/markup/);
  });
});
describe("getDoc", () => {
  test("sends the generic headers and returns the text", async () => {
    let seen;
    const text = await getDoc("https://x/y.md", async (url, opts) => { seen = { url, opts }; return new Response("body"); });
    expect(text).toBe("body"); expect(seen.opts.headers).toEqual(DOC_HEADERS); expect(DOC_HEADERS["user-agent"]).not.toMatch(new RegExp(`meow|${userInfo().username}`, "i"));
    expect(seen.opts.signal).toBeInstanceOf(AbortSignal);                // the 20 s timeout
  });
  test("a non-2xx answer throws with the url and status", async () => {
    await expect(getDoc("https://x/y.md", async () => new Response("no", { status: 404 }))).rejects.toThrow("https://x/y.md: HTTP 404");
  });
});

// ---- the generation ---------------------------------------------------------------------------
const OPENAI_PAGES = { "https://developers.openai.com/api/docs/models/gpt-6.1-sol.md": "gpt-6.1-sol.md", "https://developers.openai.com/api/docs/models/gpt-6.2-sol.md": "gpt-6.2-sol.md",
  "https://developers.openai.com/api/docs/guides/latest-model/gpt-6-astra.md": "gpt-6-astra-guide.md" };
const docsFetch = (fail = []) => async (url) => {                     // the recorded pages; any other URL 404s
  const name = OPENAI_PAGES[url];
  return name && !fail.includes(name) ? new Response(page(name)) : new Response("missing", { status: 404 });
};
const LIST = readForeignModels().filter((m) => ["gpt-6.2-sol", "gpt-6.1-sol"].includes(m.id));
const BOTH = [...LIST, ...readForeignModels("google")];   // the models of both foreign providers, for a run of every source
const NONE = { DOCS_FACTS: {}, FOREIGN_DOCS: [] };

test("generateForeign: facts from the pages, advice from the cached ask", async () => {
  const r = await generateForeign(LIST, { fetchImpl: docsFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), committed: NONE });
  expect(r.facts["gpt-6.1-sol"]).toEqual({ provider: "openai", displayName: "GPT-6.1 Sol", contextWindow: 400000, maxInput: 272000, maxOutput: 96000,
    effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high", modalities: ["text", "image"], knowledgeCutoff: "March 2026" });
  expect("effortLevels" in r.facts["gpt-6.2-sol"]).toBe(false); expect("defaultEffort" in r.facts["gpt-6.2-sol"]).toBe(false);
  expect(r.docs.map((d) => [d.id, d.alias, d.plan, d.name])).toEqual([["gpt-6.2-sol", "gpt", "ChatGPT plan", "GPT-6.2 Sol"], ["gpt-6.1-sol", "gpt", "ChatGPT plan", "GPT-6.1 Sol"]]);
  expect(r.docs[0].advice).toEqual(Object.fromEntries(Object.entries(ADVICE).map(([k, v]) => [k, brand(v)])));
  expect(r.docs[1].page).toBe("https://developers.openai.com/api/docs/models/gpt-6.1-sol"); expect(r.kept).toEqual([]);
});
test("a page that can't be fetched keeps its committed entry and says why", async () => {
  const committed = { DOCS_FACTS: { "gpt-6.2-astra": { provider: "openai", displayName: "GPT-6.2 Astra", modalities: ["text"] } },
    FOREIGN_DOCS: [{ provider: "openai", alias: "gpt", id: "gpt-6.2-astra", name: "GPT-6.2 Astra", plan: "ChatGPT plan", description: "d", page: "p", advice: null }] };
  const list = readForeignModels().filter((m) => ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-luna"].includes(m.id));
  const r = await generateForeign(list, { fetchImpl: docsFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), committed });
  expect(r.kept.map((k) => k.id)).toEqual(["gpt-6.2-astra", "gpt-6-luna"]); expect(r.facts["gpt-6.2-astra"]).toEqual(committed.DOCS_FACTS["gpt-6.2-astra"]);
  expect(r.kept[0].why).toMatch(/HTTP 404/); expect(r.docs.map((d) => d.id)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra"]);   // the list's order
  expect(Object.keys(r.facts)).not.toContain("gpt-6-luna");                         // never committed: left out
});
test("one bad entry or a failed advice page costs that model only", async () => {
  const ask = async (p, o) => (/GPT-6\.1 Sol \(gpt-6\.1-sol\)/.test(p) ? { answer: { ...ADVICE, useFor: "x ".repeat(80) }, cost: 0 } : fakeAsk()(p, o));
  const r = await generateForeign(LIST, { fetchImpl: docsFetch(), ask, dir: tmp("gfacts-"), committed: NONE });
  expect(r.docs.map((d) => d.id)).toEqual(["gpt-6.2-sol"]); expect(r.kept).toEqual([{ id: "gpt-6.1-sol", why: expect.stringMatching(/useFor/) }]);
  expect(Object.keys(r.facts)).toEqual(["gpt-6.2-sol"]);
  const committed = { DOCS_FACTS: {}, FOREIGN_DOCS: [{ provider: "openai", alias: "gpt", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", plan: "ChatGPT plan", description: "d", page: "p", advice: ADVICE }] };
  const r2 = await generateForeign(LIST, { fetchImpl: docsFetch(["gpt-6-astra-guide.md"]), ask: fakeAsk(), dir: tmp("gfacts-"), committed });
  expect(r2.docs.find((d) => d.id === "gpt-6.2-sol").advice).toEqual(ADVICE); expect(r2.docs.find((d) => d.id === "gpt-6.1-sol").advice).toBeNull();
  expect(r2.kept.map((k) => k.why)).toEqual([expect.stringMatching(/^advice: .*HTTP 404/), expect.stringMatching(/^advice: /)]);
  const thrown = async (p, o) => (/GPT-6\.1 Sol \(gpt-6\.1-sol\)/.test(p) ? (() => { throw new Error("no answer within 300s"); })() : fakeAsk()(p, o));
  const r3 = await generateForeign(LIST, { fetchImpl: docsFetch(), ask: thrown, dir: tmp("gfacts-"), committed: NONE });
  expect(r3.kept).toEqual([{ id: "gpt-6.1-sol", why: "advice: no answer within 300s" }]); expect(r3.docs.find((d) => d.id === "gpt-6.1-sol").advice).toBeNull();
});
test("the module round-trips its inputs; unchanged inputs ask no model", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"); let asked = 0; const ask = async (...a) => (asked++, fakeAsk()(...a));
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir: tmp("gfacts-"), listOverride: LIST })).status).toBe("written");
  const text = fs.readFileSync(file, "utf8"); expect(recordedForeignInputs(text)).toMatch(/^[0-9a-f]{16}$/);
  expect(brandLeft(text)).toEqual([]); const before = asked;
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir: tmp("gfacts-"), listOverride: LIST })).status).toBe("unchanged"); expect(asked).toBe(before);
  expect(Object.keys(parseFactsModule(text).DOCS_FACTS).sort()).toEqual(["gpt-6.1-sol", "gpt-6.2-sol"]);
  expect(parseFactsModule(text).FOREIGN_DOCS.map((d) => d.id)).toEqual(["gpt-6.2-sol", "gpt-6.1-sol"]);
  const other = (await refreshForeignFacts({ file, fetchImpl: docsFetch(["gpt-6.1-sol.md"]), ask, dir: tmp("gfacts-"), listOverride: LIST }));
  expect(other).toMatchObject({ status: "written", kept: [{ id: "gpt-6.1-sol" }] });     // a failed page keeps the committed rows; its hash is recorded
  expect(parseFactsModule(fs.readFileSync(file, "utf8"))).toEqual(parseFactsModule(text));
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(["gpt-6.1-sol.md"]), ask, dir: tmp("gfacts-"), listOverride: LIST })).status).toBe("unchanged");
});
test("an ask that failed is asked again by the next update, not taken as done", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"), dir = tmp("gfacts-");
  let fail = true, asked = 0;
  const ask = async (p, o) => { asked++; if (fail && p.includes("gpt: GPT-6.1 Sol")) throw new Error("no answer within 300s"); return fakeAsk()(p, o); };
  const r1 = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir, listOverride: LIST });
  expect(r1).toMatchObject({ status: "written", kept: [{ id: "gpt-6.1-sol", why: "advice: no answer within 300s" }] });
  expect(parseFactsModule(fs.readFileSync(file, "utf8")).FOREIGN_DOCS.find((d) => d.id === "gpt-6.1-sol").advice).toBeNull();
  fail = false; const before = asked;
  const r2 = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir, listOverride: LIST });
  expect(r2).toMatchObject({ status: "written", kept: [] }); expect(asked).toBe(before + 1);   // 6.2 Sol's answer is cached
  expect(parseFactsModule(fs.readFileSync(file, "utf8")).FOREIGN_DOCS.find((d) => d.id === "gpt-6.1-sol").advice).not.toBeNull();
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir, listOverride: LIST })).status).toBe("unchanged");
});
test("a stale recorded hash over the same rows is rewritten once, forced or not", async () => {
  for (const force of [false, true]) {
    const file = path.join(tmp("gfacts-"), "facts.js"), dir = tmp("gfacts-");
    await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST });
    const fresh = fs.readFileSync(file, "utf8"), hash = recordedForeignInputs(fresh);
    fs.writeFileSync(file, fresh.replace(hash, "0000000000000000"));
    expect((await refreshForeignFacts({ file, force, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST })).status).toBe("written");
    expect(fs.readFileSync(file, "utf8")).toBe(fresh);
    expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST })).status).toBe("unchanged");
  }
});
test("a run whose ask failed leaves the same rows unwritten, under the old hash", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"), dir = tmp("gfacts-");
  await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST });
  const fresh = fs.readFileSync(file, "utf8");
  const thrown = async () => { throw new Error("no answer within 300s"); };
  const r = await refreshForeignFacts({ file, force: true, fetchImpl: docsFetch(), ask: thrown, dir: tmp("gfacts-"), listOverride: LIST });
  expect(r.status).toBe("unchanged"); expect(r.kept.length).toBe(2); expect(fs.readFileSync(file, "utf8")).toBe(fresh);
});
test("a permanent miss is not tried again: a missing page or an entry that fails its checks", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"), dir = tmp("gfacts-");
  const list = readForeignModels().filter((m) => ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"].includes(m.id));   // luna's page 404s
  const ask = async (p, o) => (/GPT-6\.1 Sol \(gpt-6\.1-sol\)/.test(p) ? { answer: { ...ADVICE, useFor: "x ".repeat(80) }, cost: 0 } : fakeAsk()(p, o));
  const r1 = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir, listOverride: list });
  expect(r1).toMatchObject({ status: "written" }); expect(r1.kept.map((k) => k.id)).toEqual(["gpt-6.1-sol", "gpt-6-luna"]);
  expect(await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask, dir, listOverride: list })).toEqual({ status: "unchanged", cost: 0, file });
});
test("a new alias or plan name changes the inputs, so the module is rewritten", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"), dir = tmp("gfacts-");
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST })).status).toBe("written");
  for (const over of [{ alias: "gpt2" }, { plan: "ChatGPT Pro plan" }]) {
    const r = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir, listOverride: LIST.map((m) => ({ ...m, ...over })) });
    expect(r.status).toBe("written"); expect(parseFactsModule(fs.readFileSync(file, "utf8")).FOREIGN_DOCS[0]).toMatchObject(over);
  }
});
test("the module reads back as written, ASCII only, and 1a's module reads as empty", () => {
  const text = renderFactsModule({ facts: { "gpt-a": { provider: "openai", displayName: "GPT A — café" } }, docs: [{ id: "gpt-a", description: "x; y\nz" }], inputs: "0123456789abcdef" });
  expect(/[^\x00-\x7f]/.test(text)).toBe(false);
  expect(parseFactsModule(text)).toEqual({ DOCS_FACTS: { "gpt-a": { provider: "openai", displayName: "GPT A — café" } }, FOREIGN_DOCS: [{ id: "gpt-a", description: "x; y\nz" }] });
  expect(parseFactsModule("// 1a\nexport const DOCS_FACTS = {};\n")).toEqual({ DOCS_FACTS: {}, FOREIGN_DOCS: [] });
  expect(parseFactsModule("// committed\n")).toBeNull(); expect(parseFactsModule("export const DOCS_FACTS = {nope;\n")).toBeNull(); expect(parseFactsModule(null)).toBeNull();
});
test("the source writes its own provider's rows and keeps the others' committed ones", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js");
  const google = { provider: "google", displayName: "Gem A", contextWindow: 1000000, modalities: ["text"] };
  const googleDoc = { provider: "google", alias: "gemini", id: "gem-a", name: "Gem A", plan: "Antigravity plan", description: "d", page: "p", advice: null };
  const stale = { provider: "openai", displayName: "GPT Old" };
  fs.writeFileSync(file, renderFactsModule({ facts: { "gem-a": google, "gpt-old": stale }, docs: [googleDoc, { ...googleDoc, provider: "openai", id: "gpt-old" }], inputs: "0000000000000000" }));
  expect((await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: LIST })).status).toBe("written");
  const m = parseFactsModule(fs.readFileSync(file, "utf8"));
  // providers go in foreign-models.json's order (openai, then google), whatever order the module had
  expect(Object.keys(m.DOCS_FACTS)).toEqual(["gpt-6.2-sol", "gpt-6.1-sol", "gem-a"]); expect(m.DOCS_FACTS["gem-a"]).toEqual(google);
  expect(m.FOREIGN_DOCS.map((d) => d.id)).toEqual(["gpt-6.2-sol", "gpt-6.1-sol", "gem-a"]); expect(m.FOREIGN_DOCS[2]).toEqual(googleDoc);
});
test("a module that can't be read is left as it is, other providers' rows and all", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js");
  const broken = renderFactsModule({ facts: { "gem-a": { provider: "google" } }, docs: [], inputs: "0000000000000000" }).replace('"gem-a": {', '"gem-a": {,');
  fs.writeFileSync(file, broken);
  const r = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: LIST });
  expect(r).toMatchObject({ status: "failed", why: expect.stringMatching(/can't be read as a facts module/) }); expect(fs.readFileSync(file, "utf8")).toBe(broken);
});
test("refreshForeignFacts refuses the committed facts module before it reads or writes anything", async () => {
  const before = fs.readFileSync(FACTS_MODULE, "utf8"), f = bothFetch(), ask = fakeAsk();
  const r = await refreshForeignFacts({ file: FACTS_MODULE, force: true, fetchImpl: f, ask, dir: tmp("gfacts-"), listOverride: LIST });
  expect(r).toEqual({ status: "failed", why: `a test may not write ${FACTS_MODULE}`, cost: 0, file: FACTS_MODULE });
  expect(f.fetched).toEqual([]); expect(ask.prompts).toEqual([]); expect(fs.readFileSync(FACTS_MODULE, "utf8")).toBe(before);
});
test("a list override without a source's models fails that source, which never reads the real list", async () => {
  const dir = tmp("gfacts-"), f = bothFetch(), files = { anthropic: path.join(dir, "m.js"), openai: path.join(dir, "f.js"), google: path.join(dir, "g.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: f, ask: fakeAsk(), dir, files, listOverride: LIST });
  expect(rs.map((r) => r.status)).toEqual(["written", "written", "failed"]);
  expect(rs[2].why).toMatch(/names no model/); expect(fs.existsSync(files.google)).toBe(false);
  expect(f.fetched.filter((u) => u.includes("aistudio.google.com"))).toEqual([]);
});
test("a refresh that fails leaves the file and never throws", async () => {
  const file = path.join(tmp("gfacts-"), "facts.js"); fs.writeFileSync(file, "export const DOCS_FACTS = {};\n");
  const r = await refreshForeignFacts({ file, fetchImpl: docsFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: [] });
  expect(r).toMatchObject({ status: "failed", why: expect.stringMatching(/names no model/), file }); expect(fs.readFileSync(file, "utf8")).toBe("export const DOCS_FACTS = {};\n");
  expect(FACTS_MODULE.endsWith("customize/added/src/meow-models-facts.js")).toBe(true);
});
test("the sources run for bun fork guide and an update; each written file is settled once", async () => {
  const repo = gitRepo(["m.js", "f.js", "g.js"]);                                 // placeholders committed on main first
  const files = { anthropic: path.join(repo, "m.js"), openai: path.join(repo, "f.js"), google: path.join(repo, "g.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), files, listOverride: BOTH });
  expect(rs.map((r) => [r.provider, r.status, r.file])).toEqual([["anthropic", "written", files.anthropic], ["openai", "written", files.openai], ["google", "written", files.google]]);
  expect(SOURCES.map((s) => s.provider)).toEqual(["anthropic", "openai", "google"]);
  expect(settleGuides(rs, { ok: true, version: "2.1.999", repo })).toEqual(["committed", "committed", "committed"]);   // three files here: three commits
  expect(gitLog(repo, 3)).toEqual(["chore(customize): regenerate the gemini docs facts for 2.1.999", "chore(customize): regenerate the gpt docs facts for 2.1.999", "chore(customize): regenerate the subagent guide's models for 2.1.999"]);
  expect(settleGuides(null, { ok: true, version: "2.1.999", repo })).toEqual([]);
});
test("each source's refresh returns its file, as the DocsSource contract says", async () => {
  const dir = tmp("gfacts-");
  for (const s of SOURCES) {
    const file = path.join(dir, `${s.provider}.js`);
    const r = await s.refresh({ models: [HAIKU], file, fetchImpl: bothFetch(), ask: fakeAsk(), dir, listOverride: s.provider === "google" ? readForeignModels("google") : LIST });
    expect(r).toMatchObject({ status: "written", file });
  }
});
test("the sources share one time budget: the second gets what the first left", async () => {
  const dir = tmp("gfacts-"), start = Date.now(); let offset = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => start + offset);
  // the Claude model step takes 30 s of a 50 s budget, leaving the GPT source less than one ask needs
  const ask = async (p, o) => { if (!/gpt: |gemini: /.test(p)) offset += 30_000; return fakeAsk()(p, o); };
  try {
    const rs = await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask, dir, budget: 50_000, files: { anthropic: path.join(dir, "m.js"), openai: path.join(dir, "f.js"), google: path.join(dir, "g.js") }, listOverride: BOTH });
    expect(rs[0].status).toBe("written");
    expect(rs[1].kept.map((k) => k.why)).toEqual(["advice: the guide step ran out of time", "advice: the guide step ran out of time"]);
  } finally { clock.mockRestore(); }
});
test("a forced run gives each source its own budget", async () => {
  const dir = tmp("gfacts-"), start = Date.now(); let offset = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => start + offset);
  const ask = async (p, o) => { if (!/gpt: |gemini: /.test(p)) offset += 30_000; return fakeAsk()(p, o); };
  try {
    const rs = await refreshGuides([HAIKU], { force: true, fetchImpl: bothFetch(), ask, dir, budget: 50_000, files: { anthropic: path.join(dir, "m.js"), openai: path.join(dir, "f.js"), google: path.join(dir, "g.js") }, listOverride: BOTH });
    expect(rs.map((r) => r.status)).toEqual(["written", "written", "written"]); expect(rs[1].kept).toEqual([]); expect(rs[2].kept).toEqual([]);
  } finally { clock.mockRestore(); }
});
test("a failed build puts every written file back", async () => {
  const repo = gitRepo(["m.js", "f.js", "g.js"]);
  const files = { anthropic: path.join(repo, "m.js"), openai: path.join(repo, "f.js"), google: path.join(repo, "g.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), files, listOverride: BOTH });
  expect(settleGuides(rs, { ok: false, version: "2.1.999", repo })).toEqual(["restored", "restored", "restored"]);
  for (const f of Object.values(files)) expect(fs.readFileSync(f, "utf8")).toBe(PLACEHOLDER);
});
test("the GPT advice is condensed against the Claude lineup the same run just wrote", async () => {
  const ask = fakeAsk(), dir = tmp("gfacts-");
  await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask, dir, files: { anthropic: path.join(dir, "m.js"), openai: path.join(dir, "f.js"), google: path.join(dir, "g.js") }, listOverride: BOTH });
  const gptPrompt = ask.prompts.find((p) => p.includes("gpt: GPT-6.1 Sol"));
  expect(gptPrompt).toContain("haiku: Claude Haiku 5.5");                          // the lineup the Anthropic source returned, HAIKU only
  for (const d of MODEL_DOCS.filter((d) => d.family !== "haiku")) expect(gptPrompt).not.toContain(`${d.family}: ${d.name}`);
});
test("with the Claude guide unchanged, the committed lineup is used", async () => {
  const ask = fakeAsk(), dir = tmp("gfacts-");
  const files = { anthropic: path.join(dir, "m.js"), openai: path.join(dir, "f.js"), google: path.join(dir, "g.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: async () => new Response("no", { status: 503 }), ask, dir, files, listOverride: LIST });
  expect(rs.map((r) => r.status)).toEqual(["failed", "failed", "failed"]); expect(rs[1].why).toMatch(/no model's page could be read .*HTTP 503/);
  const rs2 = await refreshGuides([HAIKU], { fetchImpl: (u, o) => (u.includes("openai") ? bothFetch()(u, o) : new Response("no", { status: 503 })), ask, dir, files, listOverride: LIST });
  expect(rs2.map((r) => r.status)).toEqual(["failed", "written", "failed"]);
  const gptPrompt = ask.prompts.find((p) => p.includes("gpt: GPT-6.1 Sol"));
  for (const d of MODEL_DOCS) expect(gptPrompt).toContain(`${d.family}: ${d.name}`);
});
