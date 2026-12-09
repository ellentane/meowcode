// guide-google: the Google side of the subagent guide. The pages are recorded in
// test/fixtures/guide-docs/google (never the network); the registry cases use the committed facts.
import "./support/gemini-env.js";
import { beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  GOOGLE_SOURCE, parseGooglePage, googleAdvicePrompt, googleEntryProblems, refreshGoogleFacts,
} from "../tools/fork/stages/guide-google.js";
import {
  OPENAI_SOURCE, adviceSource, readForeignModels, generateForeign, refreshForeignFacts, recordedForeignInputs, parseFactsModule, renderFactsModule,
  foreignInputsHash, readForeignDocs,
} from "../tools/fork/stages/guide-openai.js";
import { refreshGuides, settleGuides, SOURCES } from "../tools/fork/stages/guides.js";
import { brandLeft } from "../tools/fork/stages/guide.js";
import { MODEL_DOCS } from "../customize/added/src/meow-subagent-models.js";
import { DOCS_FACTS, FOREIGN_DOCS } from "../customize/added/src/meow-models-facts.js";
import { foreignEntry } from "../customize/added/src/meow-subagent-guide.js";
import { _resetRegistry, foreignProviderOf, registryEntry } from "../customize/added/src/meow-models.js";
import { foreignValidation } from "../customize/added/src/meow-provider-choice.js";
import { GOOGLE_ROWS, configDir, seedGoogle } from "./support/gemini-env.js";
import { HAIKU, PLACEHOLDER, bothFetch, fakeAsk, gitLog, gitRepo, tmp } from "./support/guide-fixtures.js";

const page = (f) => fs.readFileSync(`test/fixtures/guide-docs/google/${f}`, "utf8");
const GOOGLE = readForeignModels("google");
const GPT = readForeignModels("openai").filter((m) => ["gpt-6.2-sol", "gpt-6.1-sol"].includes(m.id));
const CLAUDE_DOCS = [
  { family: "sonnet", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", price: "$2 / $10", description: "The best combination of speed and intelligence" },
  { family: "haiku", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", price: "From $0.10 / $0.50", description: "For high-volume tasks" },
];
const INPUTS = /^[0-9a-f]{16}$/;

beforeEach(() => _resetRegistry());

// ---- the pages ---------------------------------------------------------------------------------------
test("google pages parse to 1c's facts shape", () => {
  const f = parseGooglePage(page("gemini-4-neon.md"));
  expect(f).toMatchObject({ id: "gemini-4-neon", name: "Gemini 4 Neon", knowledgeCutoff: null });
  expect(f.modalities).toEqual(expect.arrayContaining(["text", "image"]));
  expect(f.effortLevels.every((l) => ["low", "medium", "high", "xhigh"].includes(l))).toBe(true);
  // what the page states: the unified window, the synchronous output cap, the thinking badge's levels, the input kinds
  expect(f).toEqual({
    id: "gemini-4-neon", name: "Gemini 4 Neon",
    description: "Frontier-level intelligence with fast end-to-end task completion across complex software engineering and knowledge work",
    contextWindow: 1048576, maxInput: null, maxOutput: 65536,
    effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: null,
    modalities: ["text", "image", "video", "audio", "documents"], knowledgeCutoff: null,
  });
});
test("the other two pages: their own levels and descriptions", () => {
  expect(parseGooglePage(page("gemini-4-carbon.md"))).toMatchObject({
    id: "gemini-4-carbon", name: "Gemini 4 Carbon", effortLevels: ["low", "medium", "high"], contextWindow: 1048576, maxOutput: 65536,
    description: "Our most capable reasoning model, built for complex software engineering, mathematical and scientific problem solving",
  });
  expect(parseGooglePage(page("gemini-4-hydrogen.md"))).toMatchObject({ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", description: "Cutting-edge intelligence to everyone, with speed and efficiency for everyday coding and agentic workflows", effortLevels: ["low", "medium", "high", "xhigh"], contextWindow: 1048576, maxOutput: 65536 });
});
test("a cut that drops the list's last item leaves no dangling list or conjunction", () => {
  const lead = (t) => parseGooglePage(`# Gemini 9 X\n\n* Model code\n\n* \`gemini-9-x\`\n\nGemini 9 X (\`gemini-9-x\`) ${t}\n`).description;
  // Neon's page: "..., knowledge work, and science workflows" cut after "knowledge work" is "engineering and knowledge work"
  expect(parseGooglePage(page("gemini-4-neon.md")).description).toBe("Frontier-level intelligence with fast end-to-end task completion across complex software engineering and knowledge work");
  // a tail that doesn't begin ", and" leaves the list as the page wrote it
  expect(parseGooglePage(page("gemini-4-carbon.md")).description).toBe("Our most capable reasoning model, built for complex software engineering, mathematical and scientific problem solving");
  expect(lead("is a model for planning ahead of time, writing long documents, reviewing pull requests of any size, and fixing the failing tests in a repository.")).toBe("A model for planning ahead of time, writing long documents and reviewing pull requests of any size");
  expect(lead("is a model for planning ahead of time, writing long documents, reviewing pull requests of any size, fixing, and rewriting code in a very large repository.")).toBe("A model for planning ahead of time, writing long documents, reviewing pull requests of any size and fixing");   // the dropped ", and rewriting ..." becomes the kept list's "and"
  expect(lead("is a model for agents and, featuring a window.")).toBe("A model for agents");        // never ends on a conjunction
  expect(lead("is a fast model for coding with.")).toBe("A fast model for coding");                    // or a preposition
});
test("every description fits the guide's limit and has no markup", () => {
  for (const f of ["gemini-4-neon.md", "gemini-4-carbon.md", "gemini-4-hydrogen.md"]) {
    const d = parseGooglePage(page(f)).description;
    expect(d.length).toBeLessThanOrEqual(120); expect(d).not.toMatch(/[`<>{}]|https?:/);
  }
});
test("template tags are stripped before parsing", () => {
  expect(parseGooglePage("{% include x %}\n" + page("gemini-4-carbon.md"))).toEqual(parseGooglePage(page("gemini-4-carbon.md")));
});
test("what isn't a model page, and what a page lacks", () => {
  for (const md of ["", "# Page not found\n", "no heading", page("thinking.md")]) expect(parseGooglePage(md)).toBeNull();
  const bare = "# Gemini 9 X\n\n| Property | Description |\n\n* Model code\n\n* `gemini-9-x`\n";
  expect(parseGooglePage(bare)).toEqual({ id: "gemini-9-x", name: "Gemini 9 X", description: null, contextWindow: null, maxInput: null, maxOutput: null,
    effortLevels: [], defaultEffort: null, modalities: [], knowledgeCutoff: null });
});
test("levels are kept to low, medium, high and xhigh, in the page's order", () => {
  const md = (levels) => `# Gemini 9 X\n\n* Model code\n\n* \`gemini-9-x\`\n\n[**Thinking**](/docs/thinking)\n\n{% badge label=Supported (${levels}) type="supported" /%}\n`;
  expect(parseGooglePage(md("minimal, low, high, turbo")).effortLevels).toEqual(["low", "high"]);
  expect(parseGooglePage("# Gemini 9 X\n\n* Model code\n\n* `gemini-9-x`\n\n[**Thinking**](/docs/thinking)\n\n{% badge type=\"not-supported\" /%}\n").effortLevels).toEqual([]);
});
test("GOOGLE_SOURCE carries every piece a source needs", () => {
  expect(GOOGLE_SOURCE).toEqual({ provider: "google", parse: parseGooglePage, prompt: googleAdvicePrompt, problems: googleEntryProblems, subject: "gemini" });
  expect(OPENAI_SOURCE).toMatchObject({ provider: "openai", subject: "gpt" });
});

// ---- foreign-models.json ------------------------------------------------------------------------------
test("foreign-models.json's google block", () => {
  expect(readForeignModels("google").map((m) => [m.id, m.alias, m.plan, m.page, m.advice.url])).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"].map((id) =>
    [id, "gemini", "Antigravity plan", `https://aistudio.google.com/docs/models/${id}`, "https://aistudio.google.com/docs/thinking"]));
  expect(adviceSource(page("thinking.md"), readForeignModels("google")[0].advice.sections)).not.toBeNull();
});
test("each named section is on the thinking page and carries no template tag", () => {
  const { sections } = GOOGLE[0].advice;
  const src = adviceSource(page("thinking.md"), sections);
  expect(src.match(/^## /gm).length).toBe(sections.length);
  for (const h of sections) expect(src).toContain(`## ${h}\n`);
  expect(src).not.toMatch(/\{%|%\}/); expect(src).toContain("Reserve for hard, multi-step coding");
});
test("the providers stay in foreign-models.json's order", () => { expect(readForeignModels("openai")[0].provider).toBe("openai"); expect(GOOGLE[0].provider).toBe("google"); });

// ---- the advice and the checks --------------------------------------------------------------------------
test("the advice prompt names the Claude lineup and this model as gemini, and no other Gemini model", () => {
  const model = { id: "gemini-4-neon", name: "Gemini 4 Neon", description: "d", effortLevels: ["low", "medium", "high", "xhigh"] };
  const p = googleAdvicePrompt(model, { claude: CLAUDE_DOCS, source: "## Best practices\nbp" });
  expect(p).toContain("gemini: Gemini 4 Neon (gemini-4-neon)"); for (const d of CLAUDE_DOCS) expect(p).toContain(`${d.family}: ${d.name}`);
  expect(p).toContain("<guide>\n## Best practices\nbp\n</guide>"); expect(p).toContain("Return JSON with four fields"); expect(p).toContain("Google");
  expect(p).not.toContain("opus"); expect(p).not.toMatch(/OpenAI|GPT/);
  expect(p).toContain("name no other Gemini model");
});
test("the advice prompt defaults to the committed Claude lineup", () => {
  const p = googleAdvicePrompt({ id: "gemini-4-neon", name: "Gemini 4 Neon", description: null }, { source: "s" });
  for (const d of MODEL_DOCS) expect(p).toContain(`${d.family}: ${d.name}`);
});
test("googleEntryProblems: its own name and the lineup's Claude names are fine; another Gemini model is a problem", () => {
  const ok = { id: "gemini-4-neon", name: "Gemini 4 Neon", description: "d", advice: { useFor: "x.", notFor: "y.", failureModes: "z.", effort: "w." } };
  const withNotFor = (notFor, claude = CLAUDE_DOCS) => googleEntryProblems({ ...ok, advice: { ...ok.advice, notFor } }, { claude });
  expect(withNotFor("Gemini 4 Neon is slow here; use sonnet or Claude Haiku 5.5.")).toEqual([]);
  expect(withNotFor("gemini-4-neon is meant.")).toEqual([]);
  expect(withNotFor("use Gemini 4 Carbon.")).toEqual(["gemini-4-neon: notFor names Gemini 4 Carbon, which isn't in the lineup"]);
  expect(withNotFor("use Gemini 3.8 Flash.")).toEqual(["gemini-4-neon: notFor names Gemini 3.8 Flash, which isn't in the lineup"]);
  expect(withNotFor("use gemini-4-hydrogen.")).toEqual(["gemini-4-neon: notFor names gemini-4-hydrogen, which isn't in the lineup"]);
  expect(withNotFor("use opus.")).toEqual(["gemini-4-neon: notFor names opus, which isn't in the lineup"]);
  expect(withNotFor("use GPT-6.1 Sol.")).toEqual([]);                      // a GPT name is the GPT source's concern, not this one's
  expect(googleEntryProblems({ ...ok, description: "x".repeat(121) })[0]).toMatch(/description is over 120/);
  expect(withNotFor("use `x`")[0]).toMatch(/markup/);
});

// ---- the generation ---------------------------------------------------------------------------------------
const PAGES = Object.fromEntries([["gemini-4-neon", "gemini-4-neon.md"], ["gemini-4-carbon", "gemini-4-carbon.md"], ["gemini-4-hydrogen", "gemini-4-hydrogen.md"]]
  .map(([id, f]) => [`https://aistudio.google.com/docs/models/${id}`, f]));
const googleFetch = (fail = []) => async (url) => {                  // the recorded pages; any other URL 404s
  const name = url === "https://aistudio.google.com/docs/thinking" ? "thinking.md" : PAGES[url];
  return name && !fail.includes(name) ? new Response(page(name)) : new Response("missing", { status: 404 });
};
const GPT_ROWS = () => {                                              // a module holding GPT rows, as 1c committed them (one hash, a string)
  const file = path.join(tmp("gfacts-"), "facts.js");
  const facts = { "gpt-6.1-sol": { provider: "openai", displayName: "GPT-6.1 Sol", contextWindow: 1050000 }, "gpt-6.2-sol": { provider: "openai", displayName: "GPT-6.2 Sol" } };
  const docs = Object.keys(facts).map((id) => ({ provider: "openai", alias: "gpt", id, name: facts[id].displayName, plan: "ChatGPT plan", description: "d", page: "p", advice: null }));
  fs.writeFileSync(file, renderFactsModule({ facts, docs, inputs: "0123456789abcdef" }).replace(/^export const FOREIGN_DOCS_INPUTS = .*$/m, 'export const FOREIGN_DOCS_INPUTS = "0123456789abcdef";'));
  return { file, facts, docs };
};

test("generateForeign with the Google source: facts from the pages, advice from the cached ask", async () => {
  const ask = fakeAsk();
  const r = await generateForeign(GOOGLE, { source: GOOGLE_SOURCE, fetchImpl: googleFetch(), ask, dir: tmp("gfacts-"), committed: { DOCS_FACTS: {}, FOREIGN_DOCS: [] } });
  expect(r.kept).toEqual([]); expect(Object.keys(r.facts)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(r.facts["gemini-4-neon"]).toEqual({ provider: "google", displayName: "Gemini 4 Neon", contextWindow: 1048576, maxOutput: 65536,
    effortLevels: ["low", "medium", "high", "xhigh"], modalities: ["text", "image", "video", "audio", "documents"] });
  expect(r.docs.map((d) => [d.id, d.alias, d.plan, d.name, d.page])).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"].map((id) =>
    [id, "gemini", "Antigravity plan", `Gemini 4 ${id.split("-")[2][0].toUpperCase()}${id.split("-")[2].slice(1)}`, `https://aistudio.google.com/docs/models/${id}`]));
  expect(ask.prompts.length).toBe(3); expect(ask.prompts.every((p) => p.includes("gemini: Gemini 4 "))).toBe(true);
});
test("a Google run keeps the committed GPT rows, and the inputs are per provider", async () => {
  const { file, facts, docs } = GPT_ROWS();
  const r = await refreshGoogleFacts({ file, fetchImpl: googleFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: GOOGLE });
  expect(r.status).toBe("written");
  const text = fs.readFileSync(file, "utf8"), m = parseFactsModule(text);
  for (const id of Object.keys(facts)) expect(m.DOCS_FACTS[id]).toEqual(facts[id]);
  expect(m.FOREIGN_DOCS.filter((d) => d.provider === "openai")).toEqual(docs);
  expect(Object.keys(m.DOCS_FACTS)).toEqual(["gpt-6.1-sol", "gpt-6.2-sol", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(Object.entries(m.DOCS_FACTS).filter(([id]) => id.startsWith("gemini-")).every(([, row]) => row.provider === "google")).toBe(true);
  expect(m.FOREIGN_DOCS.map((d) => d.id)).toEqual(["gpt-6.1-sol", "gpt-6.2-sol", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(recordedForeignInputs(text, "openai")).toBe("0123456789abcdef");           // the copy's old value, read from a string
  expect(recordedForeignInputs(text, "google")).toMatch(INPUTS);
  expect(recordedForeignInputs(text)).toBe("0123456789abcdef"); expect(recordedForeignInputs(text, "nobody")).toBeNull();
  expect(brandLeft(text)).toEqual([]); expect(/[^\x00-\x7f]/.test(text)).toBe(false);
});
test("a second Google run is unchanged and asks no model; a GPT run then leaves Google's hash alone", async () => {
  const { file } = GPT_ROWS(), dir = tmp("gfacts-"); let asked = 0; const ask = async (...a) => (asked++, fakeAsk()(...a));
  await refreshGoogleFacts({ file, fetchImpl: googleFetch(), ask, dir, listOverride: GOOGLE });
  const before = asked, text = fs.readFileSync(file, "utf8");
  expect((await refreshGoogleFacts({ file, fetchImpl: googleFetch(), ask, dir, listOverride: GOOGLE })).status).toBe("unchanged"); expect(asked).toBe(before);
  // GPT's own hash is the committed string's: the GPT pages (not fetched here) can't be read, so it fails and writes nothing
  const gpt = await refreshForeignFacts({ file, fetchImpl: googleFetch(), ask, dir, listOverride: GPT });
  expect(gpt.status).toBe("failed"); expect(fs.readFileSync(file, "utf8")).toBe(text);
  // a Google change never touches GPT's value: the hash of a Google page set that differs rewrites google's only
  const changed = await refreshGoogleFacts({ file, fetchImpl: googleFetch(["gemini-4-carbon.md"]), ask, dir, listOverride: GOOGLE });
  expect(changed).toMatchObject({ status: "written", kept: [{ id: "gemini-4-carbon" }] });
  const after = fs.readFileSync(file, "utf8");
  expect(recordedForeignInputs(after, "openai")).toBe("0123456789abcdef"); expect(recordedForeignInputs(after, "google")).not.toBe(recordedForeignInputs(text, "google"));
});
test("a GPT run after a Google one keeps Google's rows and its hash", async () => {
  const { file } = GPT_ROWS(), dir = tmp("gfacts-");
  await refreshGoogleFacts({ file, fetchImpl: googleFetch(), ask: fakeAsk(), dir, listOverride: GOOGLE });
  const googleHash = recordedForeignInputs(fs.readFileSync(file, "utf8"), "google");
  const r = await refreshForeignFacts({ file, force: true, fetchImpl: bothFetch(), ask: fakeAsk(), dir, listOverride: GPT });
  expect(r.status).toBe("written");
  const text = fs.readFileSync(file, "utf8"), m = parseFactsModule(text);
  expect(Object.keys(m.DOCS_FACTS).filter((id) => id.startsWith("gemini-"))).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(recordedForeignInputs(text, "google")).toBe(googleHash); expect(recordedForeignInputs(text, "openai")).toMatch(INPUTS);
  expect(recordedForeignInputs(text, "openai")).not.toBe("0123456789abcdef");
});
test("an incremental write equals a from-scratch one: providers go in foreign-models.json's order", async () => {
  const dir = tmp("gfacts-"), a = path.join(tmp("gfacts-"), "facts.js"), b = path.join(tmp("gfacts-"), "facts.js");
  const run = (file, source, list) => refreshForeignFacts({ file, source, fetchImpl: bothFetch(), ask: fakeAsk(), dir, listOverride: list });
  await run(a, GOOGLE_SOURCE, GOOGLE); await run(a, OPENAI_SOURCE, GPT);            // Google first, then GPT
  await run(b, OPENAI_SOURCE, GPT); await run(b, GOOGLE_SOURCE, GOOGLE);            // GPT first, then Google
  const text = fs.readFileSync(b, "utf8");
  expect(fs.readFileSync(a, "utf8")).toBe(text);
  const m = parseFactsModule(text);
  expect(Object.keys(m.DOCS_FACTS)).toEqual(["gpt-6.2-sol", "gpt-6.1-sol", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(Object.keys(JSON.parse(/^export const FOREIGN_DOCS_INPUTS = (.+);$/m.exec(text)[1]))).toEqual(["openai", "google"]);
  // a provider foreign-models.json doesn't name goes after the ones it names
  const odd = path.join(tmp("gfacts-"), "facts.js");
  fs.writeFileSync(odd, renderFactsModule({ facts: { "x-1": { provider: "zzz" } }, docs: [{ provider: "zzz", id: "x-1" }], inputs: { zzz: "0123456789abcdef" } }));
  await run(odd, GOOGLE_SOURCE, GOOGLE); await run(odd, OPENAI_SOURCE, GPT);
  expect(Object.values(parseFactsModule(fs.readFileSync(odd, "utf8")).DOCS_FACTS).map((r) => r.provider).filter((p, i, all) => all.indexOf(p) === i)).toEqual(["openai", "google", "zzz"]);
});
test("a source refuses a list that isn't its provider's", async () => {
  const { file } = GPT_ROWS(), before = fs.readFileSync(file, "utf8");
  expect(await refreshGoogleFacts({ file, fetchImpl: googleFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: GPT }))
    .toMatchObject({ status: "failed", why: expect.stringMatching(/openai.*google|google.*openai/) });
  expect(fs.readFileSync(file, "utf8")).toBe(before);
});
test("an unfetchable page keeps the committed entry", async () => {
  const committed = { DOCS_FACTS: { "gemini-4-carbon": { provider: "google", displayName: "Gemini 4 Carbon", contextWindow: 1048576 } },
    FOREIGN_DOCS: [{ provider: "google", alias: "gemini", id: "gemini-4-carbon", name: "Gemini 4 Carbon", plan: "Antigravity plan", description: "d", page: "p", advice: null }] };
  const r = await generateForeign(GOOGLE, { source: GOOGLE_SOURCE, fetchImpl: googleFetch(["gemini-4-carbon.md"]), ask: fakeAsk(), dir: tmp("gfacts-"), committed });
  expect(r.kept).toEqual([{ id: "gemini-4-carbon", why: expect.stringMatching(/gemini-4-carbon: HTTP 404/) }]);
  expect(r.facts["gemini-4-carbon"]).toEqual(committed.DOCS_FACTS["gemini-4-carbon"]);
  expect(r.docs.map((d) => d.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);   // the list's order
  expect(r.docs[1]).toEqual(committed.FOREIGN_DOCS[0]);
});
test("a page that is another model's is not read as this one's", async () => {
  const swapped = async (url) => new Response(page(url.endsWith("neon") ? "gemini-4-carbon.md" : url.includes("thinking") ? "thinking.md" : "gemini-4-hydrogen.md"));
  const docs = await readForeignDocs(GOOGLE, { fetchImpl: swapped, parse: parseGooglePage });
  expect(docs.failed.map((f) => f.id)).toEqual(["gemini-4-neon", "gemini-4-carbon"]); expect(docs.failed[0].why).toMatch(/names gemini-4-carbon, not gemini-4-neon/);
  expect(docs.models.map((m) => m.id)).toEqual(["gemini-4-hydrogen"]);
});
test("the kept-entry log names its own source", async () => {
  const lines = [];
  const spy = spyOn(console, "log").mockImplementation((...a) => { lines.push(a.join(" ")); });
  try {
    await refreshGoogleFacts({ file: path.join(tmp("gfacts-"), "f.js"), fetchImpl: googleFetch(["gemini-4-carbon.md"]), ask: fakeAsk(), dir: tmp("gfacts-"), listOverride: GOOGLE });
  } finally { spy.mockRestore(); }
  expect(lines.some((l) => l.includes("gemini docs facts: gemini-4-carbon: left out"))).toBe(true); expect(lines.join("\n")).not.toContain("gpt docs facts");
});
test("the inputs hash covers each provider's own advice prompt", async () => {
  const docs = await readForeignDocs(GOOGLE, { fetchImpl: googleFetch(), parse: parseGooglePage });
  const same = foreignInputsHash(docs, MODEL_DOCS, [], GOOGLE_SOURCE);
  expect(same).toMatch(INPUTS); expect(foreignInputsHash(docs, MODEL_DOCS, [], GOOGLE_SOURCE)).toBe(same);
  const other = { ...GOOGLE_SOURCE, prompt: (m, o) => `${googleAdvicePrompt(m, o)} and one more line` };
  expect(foreignInputsHash(docs, MODEL_DOCS, [], other)).not.toBe(same);                // the prompt is the source's, not hard-coded
  expect(foreignInputsHash(docs, CLAUDE_DOCS, [], GOOGLE_SOURCE)).not.toBe(same);       // and the lineup it names
});

// ---- the sources together ---------------------------------------------------------------------------------
test("three sources run for bun fork guide; both foreign ones write the module once settled", async () => {
  const repo = gitRepo(["m.js", "f.js"]);                                         // placeholders committed on main first
  const files = { anthropic: path.join(repo, "m.js"), openai: path.join(repo, "f.js"), google: path.join(repo, "f.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), files, listOverride: GPT.concat(GOOGLE) });
  expect(rs.map((r) => [r.provider, r.status, r.file])).toEqual([["anthropic", "written", files.anthropic], ["openai", "written", files.openai], ["google", "written", files.google]]);
  expect(SOURCES.map((s) => s.provider)).toEqual(["anthropic", "openai", "google"]);
  expect(SOURCES[2]).toMatchObject({ provider: "google", label: "gemini docs facts" });
  const m = parseFactsModule(fs.readFileSync(files.google, "utf8"));
  expect(Object.keys(m.DOCS_FACTS)).toEqual(["gpt-6.2-sol", "gpt-6.1-sol", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]);
  expect(settleGuides(rs, { ok: true, version: "2.1.999", repo })).toEqual(["committed", "committed", "committed"]);
  expect(gitLog(repo, 2)).toEqual(["chore(customize): regenerate the foreign docs facts for 2.1.999", "chore(customize): regenerate the subagent guide's models for 2.1.999"]);
  expect(gitLog(repo, 10).length).toBe(3);                                         // init, the guide, and the facts module once
});
test("a source's own subject when it alone wrote the module", async () => {
  const repo = gitRepo(["f.js"]);
  const files = { anthropic: path.join(repo, "none.js"), openai: path.join(repo, "f.js"), google: path.join(repo, "f.js") };
  const settle = (rs) => settleGuides(rs, { ok: true, version: "2.1.999", repo });
  // only Google wrote: the file's subject is Google's
  const only = [{ provider: "openai", status: "unchanged", file: files.openai }, { provider: "google", status: "written", file: files.google }];
  fs.appendFileSync(files.google, "// changed\n"); expect(settle(only)).toEqual([null, "committed"]);
  expect(gitLog(repo, 1)).toEqual(["chore(customize): regenerate the gemini docs facts for 2.1.999"]);
  fs.appendFileSync(files.openai, "// changed again\n"); expect(settle([{ provider: "openai", status: "written", file: files.openai }, { provider: "google", status: "unchanged", file: files.google }])).toEqual(["committed", null]);
  expect(gitLog(repo, 1)).toEqual(["chore(customize): regenerate the gpt docs facts for 2.1.999"]);
});
test("a failed build puts the shared facts module back once", async () => {
  const repo = gitRepo(["m.js", "f.js"]);
  const files = { anthropic: path.join(repo, "m.js"), openai: path.join(repo, "f.js"), google: path.join(repo, "f.js") };
  const rs = await refreshGuides([HAIKU], { fetchImpl: bothFetch(), ask: fakeAsk(), dir: tmp("gfacts-"), files, listOverride: GPT.concat(GOOGLE) });
  expect(settleGuides(rs, { ok: false, version: "2.1.999", repo })).toEqual(["restored", "restored", "restored"]);
  for (const f of Object.values(files)) expect(fs.readFileSync(f, "utf8")).toBe(PLACEHOLDER);
});

// ---- what the committed facts give the rest of the fork -----------------------------------------------------
test("the committed facts hold the three Gemini models as Google's", () => {
  for (const id of ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"]) {
    expect(DOCS_FACTS[id]).toMatchObject({ provider: "google", contextWindow: 1048576, maxOutput: 65536 });
    expect(FOREIGN_DOCS.find((d) => d.id === id)).toMatchObject({ provider: "google", alias: "gemini", plan: "Antigravity plan" });
  }
  expect(DOCS_FACTS["gemini-4-neon"].displayName).toBe("Gemini 4 Neon");
  expect(DOCS_FACTS["gemini-4-carbon"].effortLevels).toEqual(["low", "medium", "high"]);
});
test("the guide entry names the plan only", () => {
  const doc = FOREIGN_DOCS.find((d) => d.id === "gemini-4-neon");
  expect(foreignEntry(doc, [])).toContain("**gemini: Gemini 4 Neon (Antigravity plan).**");
  expect(foreignEntry(doc, [])).not.toMatch(/\$\d/);
});
test("with the facts committed, a facts-only Gemini id is owned but not listed", () => {
  seedGoogle(configDir, { rows: GOOGLE_ROWS.filter((r) => r.id !== "gemini-4-hydrogen") }); _resetRegistry();
  expect(foreignProviderOf("gemini-4-hydrogen")).toBe("google"); expect(registryEntry("gemini-4-hydrogen").listed).toBe(false);
  expect(registryEntry("gemini-4-hydrogen").hasFacts).toBe(true);
  expect(foreignValidation("gemini-4-hydrogen")).toEqual({ valid: false, error: "gemini-4-hydrogen is not on your Antigravity plan's model list; /gemini models shows the models you can use." });
});
