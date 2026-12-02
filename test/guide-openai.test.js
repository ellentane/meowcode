// guide-openai: the OpenAI side of the subagent guide. The pages are recorded in
// test/fixtures/guide-docs/openai (never the network).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseOpenAIPage, knowledgeCutoffOf, sectionText, adviceSource, readForeignModels, openaiAdvicePrompt, foreignEntryProblems,
} from "../tools/fork/stages/guide-openai.js";
import { getDoc, DOC_HEADERS } from "../tools/fork/lib/docs.js";
import { MODEL_DOCS } from "../customize/added/src/meow-subagent-models.js";

const page = (f) => fs.readFileSync(`test/fixtures/guide-docs/openai/${f}`, "utf8");
const CLAUDE_DOCS = [
  { family: "sonnet", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", price: "$2 / $10", description: "The best combination of speed and intelligence" },
  { family: "haiku", id: "claude-haiku-5-5", name: "Claude Haiku 5.5", price: "From $0.10 / $0.50", description: "For high-volume tasks" },
];

test("the 6.1 Sol page's facts", () => {
  expect(parseOpenAIPage(page("gpt-6.1-sol.md"))).toEqual({ id: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "Near-Astra performance for complex work at a lower cost.",
    contextWindow: 1050000, maxInput: 922000, maxOutput: 128000, effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium",
    modalities: ["text", "image"], knowledgeCutoff: "April 2026" });
});
test("a page without an effort sentence has no levels", () => {
  expect(parseOpenAIPage(page("gpt-6.2-sol.md"))).toMatchObject({ id: "gpt-6.2-sol", name: "GPT-6.2 Sol", contextWindow: 1050000, maxOutput: 128000, effortLevels: [], defaultEffort: null, knowledgeCutoff: "June 2026" });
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
  expect(adviceSource("# x\ny", ["Limitations"])).toBeNull();
});
test("a # line in a code fence is code, not a heading; page furniture is left out of the source", () => {
  const md = "## A\nbefore\n```sh\n# not a heading\n```\nafter\n## B\nb";
  expect(sectionText(md, "A")).toBe("before\n```sh\n# not a heading\n```\nafter");
  expect(sectionText(md, "not a heading")).toBeNull();
  const src = adviceSource(page("gpt-6-astra-guide.md"), ["Using GPT-6"]);
  expect(src).not.toContain("<a id="); expect(src).not.toContain("complete documentation index"); expect(src).toContain("Use GPT-6 Astra for the most demanding work");
});
test("foreign-models.json", () => {
  const list = readForeignModels();
  expect(list.map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna"]);
  expect(list[3]).toEqual({ provider: "openai", alias: "gpt", plan: "ChatGPT plan", id: "gpt-6.1-sol", page: "https://developers.openai.com/api/docs/models/gpt-6.1-sol.md",
    advice: { url: "https://developers.openai.com/api/docs/guides/latest-model/gpt-6-astra.md", sections: ["Using GPT-6", "Limitations", "Update API and model parameters"] } });
});
test("a model's own page and advice override the provider's", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fm-")), file = path.join(dir, "f.json");
  fs.writeFileSync(file, JSON.stringify({ p: { alias: "a", plan: "P", page: "https://x/{id}.md", advice: { url: "https://x/g.md", sections: ["S"] },
    models: [{ id: "m1" }, { id: "m2", page: "https://y/{id}", advice: { url: "https://y/{id}-guide.md", sections: ["T"] } }] } }));
  const [m1, m2] = readForeignModels("p", file);
  expect(m1.page).toBe("https://x/m1.md"); expect(m1.advice).toEqual({ url: "https://x/g.md", sections: ["S"] });
  expect(m2.page).toBe("https://y/m2"); expect(m2.advice).toEqual({ url: "https://y/m2-guide.md", sections: ["T"] });
  expect(() => readForeignModels("nope", file)).toThrow(/no provider nope/);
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
    expect(text).toBe("body"); expect(seen.opts.headers).toEqual(DOC_HEADERS); expect(DOC_HEADERS["user-agent"]).not.toMatch(/meow|alice/i);
  });
  test("a non-2xx answer throws with the url and status", async () => {
    await expect(getDoc("https://x/y.md", async () => new Response("no", { status: 404 }))).rejects.toThrow("https://x/y.md: HTTP 404");
  });
});
