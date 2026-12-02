// The subagent guide module (meow-subagent-guide.js): the model lineup, the clamp that applies the
// user's caps, the per-model paragraphs, the guide text and the launch line, and what the session
// offers besides the Claude models (the gpt alias), which reads the registry and the OpenAI store.
import { cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with this module is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-subagent-guide.js`);
const suite = present ? describe : describe.skip;
const guide = present ? await import(`${SRC}/meow-subagent-guide.js`) : {};
const { EFFORTS, MODELS, modelFamily, isEffortChoice, clampSubagentChoice, paragraphsFor, promptWithParagraphs, directiveWithParagraphs, launchRecord, resumeParagraphs, GUIDE_TEXT, MODEL_EFFORT_GUIDE_TEXT, MODEL_PARAM_TEXT, EFFORT_PARAM_TEXT, launchLine, currentMeasured, modelEntry, modelsSection, modelParamText,
  offeredForeign, _resetForeign, agentModelEnum, agentModelParamText, agentGuideText, foreignEntry, vendorVoice, setSubagentSettingsReader } = guide;
const { registryEntry, _resetRegistry, reloadForeignList, setForeignSettingsReader } = present ? await import(`${SRC}/meow-models.js`) : {};
const { FOREIGN_DOCS } = present ? await import(`${SRC}/meow-models-facts.js`) : {};
const { MODEL_DOCS } = present ? await import(`${SRC}/meow-subagent-models.js`) : {};
const { normalizeSubagentSettings } = present ? await import(`${SRC}/meow-subagent-settings.js`) : {};

// the subagent settings the offering reads: a raw config value (normalized as the real reader
// does), or a reader function itself
const settingsStand = (valueOrFn) =>
  setSubagentSettingsReader(typeof valueOrFn === "function" ? valueOrFn : () => normalizeSubagentSettings(valueOrFn));

suite("subagent guide", () => {
  test("the lineup", () => {
    expect(EFFORTS).toEqual(["low", "medium", "high", "xhigh"]);
    expect(MODELS).toEqual(["haiku", "sonnet", "opus", "fable"]);
  });

  test("what a script may give as an effort", () => {
    for (const e of ["low", "medium", "high", "xhigh", "max", "High"]) expect(isEffortChoice(e)).toBe(true);
    for (const e of ["", " high ", "lower", "ultra", 3, null, undefined]) expect(isEffortChoice(e)).toBe(false);
  });
  test("an effort goes through upstream's normalizer first (its aliases, its numbers)", () => {
    // as parseEffortSetting does: lower case, the `med` alias, an integer string comes back a number
    const parse = (v) => { const l = String(v).toLowerCase(); const a = { med: "medium" }[l] ?? l; return ["low", "medium", "high", "xhigh", "max"].includes(a) ? a : Number.isInteger(parseInt(l, 10)) ? parseInt(l, 10) : undefined; };
    for (const e of ["med", "MED", "high", "max"]) expect(isEffortChoice(e, parse)).toBe(true);
    for (const e of ["3", "ultra", " med", 3]) expect(isEffortChoice(e, parse)).toBe(false);
  });
  test("max becomes xhigh with a note", () => {
    expect(clampSubagentChoice({ model: "opus", effort: "max" }, {})).toEqual({ model: "opus", effort: "xhigh", notes: ["max is not available"] });
  });
  test("caps lower model and effort", () => {
    expect(clampSubagentChoice({ model: "fable", effort: "xhigh" }, { maxModel: "sonnet", maxEffort: "high" }))
      .toEqual({ model: "sonnet", effort: "high", notes: ["capped from fable", "effort capped from xhigh"] });
  });
  test("full and provider ids clamp by family", () => {
    expect(clampSubagentChoice({ model: "claude-opus-5-5[1m]", effort: "low" }, { maxModel: "sonnet" }).model).toBe("sonnet");
    expect(modelFamily("anthropic.claude-sonnet-5-5")).toBe("sonnet");
    expect(clampSubagentChoice({ model: "my-custom-model", effort: "low" }, { maxModel: "haiku" }))
      .toEqual({ model: "my-custom-model", effort: "low", notes: ["unknown model, not capped"] });
  });
  test("an effort outside the levels goes to the nearest one and says so, then the caps apply", () => {
    // upstream turns any integer effort into high (normalizeEffortLevel)
    expect(clampSubagentChoice({ effort: 3 }, {})).toEqual({ model: undefined, effort: "high", notes: ["effort 3 not recognised, using high"] });
    expect(clampSubagentChoice({ effort: "70" }, {}).effort).toBe("high");
    expect(clampSubagentChoice({ effort: "ultra" }, {})).toEqual({ model: undefined, effort: "medium", notes: ["effort ultra not recognised, using medium"] });
    expect(clampSubagentChoice({ effort: 3 }, { maxEffort: "low" }))
      .toEqual({ model: undefined, effort: "low", notes: ["effort 3 not recognised, using high", "effort capped from high"] });
    // upstream's aliases and other spellings are levels, left as they came
    expect(clampSubagentChoice({ effort: "med" }, {})).toEqual({ model: undefined, effort: "med", notes: [] });
    expect(clampSubagentChoice({ effort: " High " }, {}).notes).toEqual([]);
    expect(clampSubagentChoice({ effort: "ultracode" }, { maxEffort: "high" }).effort).toBe("high");
    // no effort is not an unrecognised one
    for (const e of [undefined, null, ""]) expect(clampSubagentChoice({ effort: e }, { maxEffort: "low" }).notes).toEqual([]);
  });
  test("under the caps nothing changes", () => {
    expect(clampSubagentChoice({ model: "haiku", effort: "medium" }, { maxModel: "opus", maxEffort: "xhigh" }).notes).toEqual([]);
  });

  test("paragraph conditions", () => {
    const edit = ["Read", "Edit", "Bash"], read = ["Read", "Grep"];
    const p = (model, effort, toolNames) => paragraphsFor({ model, effort, toolNames, today: "2026-10-20" });
    expect(p("haiku", "low", read)).toHaveLength(1);          // keep working (haiku)
    expect(p("haiku", "medium", edit)).toHaveLength(1);       // verification
    expect(p("sonnet", "medium", edit)).toHaveLength(2);      // keep working (sonnet) + verification
    expect(p("sonnet", "medium", read)).toEqual([]);
    expect(p("sonnet", "xhigh", edit)[0]).toStartWith("When the work the user asked for is done and its checks pass");
    expect(p("opus", "low", [...read, "WebSearch"])).toEqual(["The current date is 2026-10-20."]);
  });

  test("guide text keeps its measured figures", () => {
    expect(GUIDE_TEXT).toStartWith("### Choosing a subagent");
    expect(GUIDE_TEXT).toContain("xhigh 41 / 29.3 / 36.0 ($0.12)");
    // the old explicit-request-only rule is gone; max is stated as unavailable
    expect(GUIDE_TEXT).not.toContain("Set this ONLY when");
    expect(GUIDE_TEXT).toContain("`max` is not available");
  });

  test("the model and effort sections for the workflow reference", () => {
    expect(MODEL_EFFORT_GUIDE_TEXT.startsWith("**Models.** Prices are input / output per million tokens.")).toBe(true);
    expect(MODEL_EFFORT_GUIDE_TEXT).toContain("- **haiku: Claude Haiku 5.5 (From $0.10 / $0.50).**");
    expect(MODEL_EFFORT_GUIDE_TEXT).toContain("**Effort.** Effort sets how deeply the agent thinks");
    expect(MODEL_EFFORT_GUIDE_TEXT.endsWith("in Meow's measurements that matched running everything high at a little over half the cost.")).toBe(true);
    expect(MODEL_EFFORT_GUIDE_TEXT).not.toContain("Writing the prompt");
    expect(MODEL_EFFORT_GUIDE_TEXT).not.toContain("inherit_context");
    expect(GUIDE_TEXT).toContain(MODEL_EFFORT_GUIDE_TEXT);
  });
  test("the models it describes are the generated ones, one per family", () => {
    for (const f of MODELS) expect(GUIDE_TEXT).toMatch(new RegExp(`\\n- \\*\\*${f}: Claude ${f[0].toUpperCase()}${f.slice(1)} [\\d.]+ \\(`));
  });

  test("parameter one-liners", () => {
    expect(MODEL_PARAM_TEXT).toStartWith("Choose by task, within the user's caps.");
    expect(MODEL_PARAM_TEXT).toEndWith("See Choosing a subagent.");
    expect(EFFORT_PARAM_TEXT).toStartWith("Choose by task, up to xhigh (max is not available).");
    expect(EFFORT_PARAM_TEXT).toEndWith("See Choosing a subagent.");
  });

  test("launch line", () => {
    expect(launchLine({ model: "sonnet", effort: "medium", context: "briefing", briefingTokens: 38400, notes: ["capped from opus"] }))
      .toBe("model: sonnet (capped from opus) · effort: medium · context: briefing (38k tokens)");
    expect(launchLine({ model: "sonnet", effort: "xhigh", context: "fresh", notes: ["capped from opus", "max is not available"] }))
      .toBe("model: sonnet (capped from opus) · effort: xhigh (max is not available) · context: fresh");
    // no token count unless the context is a briefing
    expect(launchLine({ model: "opus", effort: "high", context: "fork", briefingTokens: 9000, notes: [] }))
      .toBe("model: opus · effort: high · context: fork");
    // the prompt check's notes are not model notes: they get their own segment at the end
    expect(launchLine({ model: "sonnet", effort: "low", context: "fresh", notes: ["capped from opus", "effort 3 not recognised, using high", "effort capped from high", 'short: "x" \u2014 say more', '"be thorough": effort controls depth'] }))
      .toBe('model: sonnet (capped from opus) · effort: low (effort 3 not recognised, using high, effort capped from high) · context: fresh · notes: short: "x" \u2014 say more; "be thorough": effort controls depth');
    expect(launchLine({ model: "my-model", effort: "high", context: "fresh", notes: ["unknown model, not capped", "pressure: \"MUST\" (flagged on the last call too; launched anyway)"] }))
      .toBe('model: my-model (unknown model, not capped) · effort: high · context: fresh · notes: pressure: "MUST" (flagged on the last call too; launched anyway)');
  });
});

// the per-model entries: generated docs entries joined with the hand-kept ones that still apply
suite("model entries", () => {
  const doc = (family, id, name, extra = {}) => ({ family, id, name, price: "$1 / $2", description: `For ${family} work`, advice: null, ...extra });
  const HAIKU = doc("haiku", "claude-haiku-5-5", "Claude Haiku 5.5");
  const SONNET = doc("sonnet", "claude-sonnet-5-5", "Claude Sonnet 5.5");
  const OPUS = doc("opus", "claude-opus-5-5", "Claude Opus 5.5");
  const MEASURED = [
    { ids: ["claude-fable-5-1"], family: "fable", slot: "scores", text: "low 1 / 2 / 3 ($0.10)." },
    { ids: ["claude-opus-5-5", "claude-fable-5-1"], family: "fable", slot: "lead", text: "Only when the user asks for Fable by name." },
    { ids: ["claude-opus-5-5", "claude-fable-5-1"], family: "fable", slot: "param", text: "only when the user asks for it by name" },
    { ids: ["claude-opus-5-5"], family: "opus", slot: "scores", text: "low 42 / 31.3 / 52.9 ($0.55)." },
    { ids: ["claude-opus-5-5"], family: "opus", slot: "effort", text: "High is the best value." },
    { ids: ["claude-haiku-5-5", "claude-sonnet-5-5"], family: "haiku", slot: "useFor", text: "Haiku at high matches Sonnet at low." },
  ];

  test("an entry naming a model that isn't the current one of its family is dropped", () => {
    const at51 = [OPUS, doc("fable", "claude-fable-5-1", "Claude Fable 5.1")];
    expect(currentMeasured(at51, MEASURED).map((m) => m.slot)).toEqual(["scores", "lead", "param", "scores", "effort"]);
    const at52 = [OPUS, doc("fable", "claude-fable-5-2", "Claude Fable 5.2")];
    expect(currentMeasured(at52, MEASURED).map((m) => m.family)).toEqual(["opus", "opus"]);
    // a comparison needs every model it names: no current sonnet, no haiku-vs-sonnet line
    expect(currentMeasured([HAIKU], MEASURED)).toEqual([]);
    expect(currentMeasured([HAIKU, SONNET], MEASURED)).toHaveLength(1);
    // so Fable 5.1's scores and standing never show under Fable 5.2
    const section = modelsSection(at52, MEASURED);
    expect(section).toContain("- **fable: Claude Fable 5.2 ($1 / $2).** For fable work.");
    expect(section).not.toContain("low 1 / 2 / 3");
    expect(section).not.toContain("asks for Fable by name");
    expect(modelsSection(at51, MEASURED)).toContain("- **fable: Claude Fable 5.1 ($1 / $2).** For fable work. Only when the user asks for Fable by name. low 1 / 2 / 3 ($0.10).");
  });

  test("advice and hand-kept lines go under their labels, generated first", () => {
    const opus = { ...OPUS, advice: { useFor: "hard coding", notFor: "bulk reading, which goes to haiku", failureModes: "it starts quickly", effort: "medium by default" } };
    expect(modelEntry(opus, currentMeasured([opus], MEASURED))).toBe(
      "- **opus: Claude Opus 5.5 ($1 / $2).** For opus work. low 42 / 31.3 / 52.9 ($0.55). *Use for:* hard coding. *Not for:* bulk reading, which goes to haiku. *Failure modes:* it starts quickly. *Effort:* medium by default. High is the best value.");
  });

  test("a replace entry stands in for the generated text of its slot, other slots untouched", () => {
    const advice = { useFor: "hard coding", notFor: "bulk reading", failureModes: "it starts quickly", effort: "high only where you've seen a gain" };
    const replace = [
      { ids: ["claude-opus-5-5"], family: "opus", slot: "effort", mode: "replace", text: "high for work that must be right." },
      { ids: ["claude-opus-5-5"], family: "opus", slot: "effort", text: "xhigh costs 1.9×." },
    ];
    const opus = { ...OPUS, advice };
    const entry = modelEntry(opus, currentMeasured([opus], replace));
    expect(entry).toEndWith("*Failure modes:* it starts quickly. *Effort:* high for work that must be right. xhigh costs 1.9×.");
    expect(entry).not.toContain("only where you've seen a gain");
    // tagged for a model that is no longer current: dropped, and the docs' text is back
    const next = { ...opus, id: "claude-opus-6", name: "Claude Opus 6" };
    expect(modelEntry(next, currentMeasured([next], replace))).toEndWith("*Effort:* high only where you've seen a gain.");
  });

  test("the shipped haiku entry gives one direction on effort and agentic work", () => {
    if (!GUIDE_TEXT.includes("**haiku: Claude Haiku 5.5")) return;
    const haiku = GUIDE_TEXT.split("\n").find((l) => l.startsWith("- **haiku:"));
    expect(haiku).toContain("raise Haiku's effort before switching to Sonnet");
    expect(haiku).not.toMatch(/need xhigh, try sonnet/i);
    expect(haiku).toContain("Its agentic score levels off near 36, below Sonnet at low.");
    expect(haiku).not.toContain("can also take routine agentic coding");
    expect(haiku).toContain("*Use for:* high-volume, latency-sensitive work such as classification, extraction, routing, short tool tasks and simple lookups. For reasoning");
  });

  test("the shipped opus effort line replaces the docs' text while opus 5.5 is current", () => {
    if (!GUIDE_TEXT.includes("**opus: Claude Opus 5.5")) return;
    const opus = GUIDE_TEXT.split("\n").find((l) => l.startsWith("- **opus:"));
    expect(opus).toContain("*Effort:* low for routine coding and lookups");
    expect(opus.match(/\*Effort:\*/g)).toHaveLength(1);
    expect(opus).toEndWith("so only where that is clearly worth it.");
    // the hand-written observations kept for the models they were written for
    expect(opus).toContain('lower effort rather than writing "be brief". *Effort:*');
    if (GUIDE_TEXT.includes("**sonnet: Claude Sonnet 5.5"))
      expect(GUIDE_TEXT).toContain('It takes "minimize tool calls" literally and under-explores; asking it to think less does nothing. *Effort:*');
  });

  test("a model without a prompting guide gets a facts-only entry", () => {
    expect(modelEntry(SONNET, [])).toBe("- **sonnet: Claude Sonnet 5.5 ($1 / $2).** For sonnet work.");
    expect(modelEntry({ ...SONNET, description: null }, [])).toBe("- **sonnet: Claude Sonnet 5.5 ($1 / $2).**");
  });

  test("the scores note is there only while some scores are", () => {
    expect(modelsSection([OPUS], MEASURED)).toContain("Scores by effort are");
    expect(modelsSection([SONNET], MEASURED)).not.toContain("Scores by effort are");
    expect(modelsSection([SONNET], MEASURED)).toStartWith("**Models.** Prices are input / output per million tokens. Omitting `model`");
  });

  test("the model parameter: the hand-kept clause, else the docs' description", () => {
    const at51 = [OPUS, doc("fable", "claude-fable-5-1", "Claude Fable 5.1")];
    expect(modelParamText(at51, MEASURED)).toContain("opus: for opus work. fable: only when the user asks for it by name.");
    const at52 = [OPUS, doc("fable", "claude-fable-5-2", "Claude Fable 5.2")];
    expect(modelParamText(at52, MEASURED)).toContain("fable: for fable work.");
    // no description either: the name, as written
    const bare = [{ ...doc("fable", "claude-fable-5-2", "Claude Fable 5.2"), description: null }];
    expect(modelParamText(bare, MEASURED)).toContain("fable: Claude Fable 5.2.");
  });
});

suite("paragraphs in a prompt", () => {
  test("no paragraphs change nothing", () => {
    expect(promptWithParagraphs("p", [])).toBe("p");
    expect(promptWithParagraphs(["a"], [])).toEqual(["a"]);
    expect(directiveWithParagraphs("d", [])).toBe("d");
  });
  test("they close a system prompt, joined by a blank line", () => {
    expect(promptWithParagraphs("p", ["x", "y"])).toBe("p\n\nx\n\ny");
    expect(promptWithParagraphs(["a", "b"], ["x", "y"])).toEqual(["a", "b", "x\n\ny"]);
    expect(promptWithParagraphs(undefined, ["x"])).toBe("x");
  });
  test("they open a fork's directive", () => {
    expect(directiveWithParagraphs("d", ["x", "y"])).toBe("x\n\ny\n\nd");
  });
  test("without an effort only the date is added", () => {
    const p = paragraphsFor({ model: "haiku", effort: undefined, toolNames: ["Edit", "WebFetch"], today: "2026-10-21" });
    expect(p).toEqual(["The current date is 2026-10-21."]);
  });
});

suite("paragraphs on resume", () => {
  // every combination that decides a paragraph, as the launch saw it
  const launches = [];
  for (const model of ["haiku", "claude-sonnet-5-5", "opus", undefined])
    for (const effort of ["low", "medium", "high", "xhigh", undefined])
      for (const toolNames of [[], ["Read", "Edit"], ["Read", "WebSearch"], ["Write", "NotebookEdit", "WebFetch", "Bash"]])
        launches.push({ model, effort, toolNames, today: "2026-10-21" });
  test("a launch record, saved as JSON, gives the launch's paragraphs back", () => {
    for (const launch of launches) {
      const saved = JSON.parse(JSON.stringify(launchRecord(launch)));
      expect(resumeParagraphs(saved)).toEqual(paragraphsFor(launch));
    }
  });
  test("the record keeps only the tools that decide a paragraph, and the launch's date", () => {
    const r = launchRecord({ model: "sonnet", effort: "low", toolNames: ["Read", "Edit", "Bash", "WebFetch"], today: "2026-10-21" });
    expect(r).toEqual({ model: "sonnet", effort: "low", toolNames: ["Edit", "WebFetch"], today: "2026-10-21" });
    expect(resumeParagraphs(r).at(-1)).toBe("The current date is 2026-10-21.");
  });
  test("no record, no paragraphs", () => {
    expect(resumeParagraphs(undefined)).toEqual([]);
    expect(resumeParagraphs(null)).toEqual([]);
    expect(resumeParagraphs("x")).toEqual([]);
    expect(resumeParagraphs({ model: "haiku", effort: "low", toolNames: "Edit" })).toEqual(paragraphsFor({ model: "haiku", effort: "low" }));
  });
});

// What the session offers besides the Claude models: the gpt alias in the Agent tool's enum, its
// parameter text and the guide, decided once per process from the sign-in at start and settings.
suite("the offered gpt alias", () => {
  beforeEach(() => { seedOpenAI(configDir); settingsStand({}); _resetRegistry(); _resetForeign(); });
  afterEach(() => { cleanProviders(); setSubagentSettingsReader(null); _resetRegistry(); _resetForeign(); });
  const sol = () => FOREIGN_DOCS.find((d) => d.id === "gpt-6.2-sol");

  test("Task 3 committed the facts these cases use", () => {           // a failure here is Task 3's, not this task's
    expect(FOREIGN_DOCS.some((d) => d.id === "gpt-6.2-sol")).toBe(true); expect(registryEntry("gpt-6.2-sol").hasFacts).toBe(true);
  });
  test("modelFamily is null for a registry id", () => {
    expect(modelFamily("gpt-6.2-sol")).toBeNull(); expect(modelFamily("gpt")).toBeNull(); expect(modelFamily("claude-opus-5-5")).toBe("opus");
    // a registry id spelled with a family word is still not one of ours
    expect(modelFamily("gpt-opus-mini")).toBeNull();
    expect(modelFamily("gpt-claude-opus")).toBeNull();      // "claude" inside a registry id is not ours

    expect(modelFamily("my-opus-proxy")).toBe("opus");
  });
  test("a Claude id never builds the registry (no provider file is read)", () => {
    const read = spyOn(fs, "readFileSync");
    try {
      for (const m of ["claude-opus-5-5", "claude-opus-5-5[1m]", "anthropic.claude-sonnet-5-5", "us.anthropic.claude-haiku-5-5", "claude-opus-5-5@20261101",
        "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-5-5", "opus", "Sonnet[1m]", "opusplan", "fable"]) expect(modelFamily(m)).not.toBeNull();
      expect(read.mock.calls.filter(([f]) => String(f).includes(`${configDir}`))).toEqual([]);
    } finally { read.mockRestore(); }
  });
  test("signed in at start and allowed: the enum, the parameter and the guide offer gpt", () => {
    expect(agentModelEnum()).toEqual(["gpt"]);
    expect(agentModelParamText()).toMatch(/ gpt: .+\. Omit to use the agent type's default, else your own model\. See Choosing a subagent\.$/);   // the clause may hold "6.2"
    const doc = sol();
    expect(agentGuideText()).toContain(`\n- **gpt: ${doc.name} (ChatGPT plan).** `);
    expect(agentGuideText().split("\n- **gpt:")[0]).toContain("\n- **fable:");     // after the Claude entries
    expect(GUIDE_TEXT).not.toContain("**gpt:"); expect(MODEL_PARAM_TEXT).not.toContain("gpt:");
    // the Claude part is the Claude-only text, unchanged
    expect(agentGuideText().replace(/\n- \*\*gpt:[^\n]*/, "")).toBe(GUIDE_TEXT);
    expect(agentModelParamText().replace(/ gpt: [^]*?\.(?= Omit to use)/, "")).toBe(MODEL_PARAM_TEXT);
    expect(offeredForeign().map(({ alias, provider, id }) => ({ alias, provider, id }))).toEqual([{ alias: "gpt", provider: "openai", id: "gpt-6.2-sol" }]);
  });
  test("the vendor's own voice is rendered in the third person", () => {
    expect(sol().description).toStartWith("Our ");                       // as generated, kept as it is
    const line = agentGuideText().split("\n").find((l) => l.startsWith("- **gpt:"));
    expect(line).toStartWith(`- **gpt: ${sol().name} (ChatGPT plan).** OpenAI's go-to model`);
    expect(line).not.toMatch(/\b[Oo]ur\b/);
    expect(agentModelParamText()).toContain(" gpt: OpenAI's go-to model");
    expect(vendorVoice("Our most capable model; we built it.", "openai")).toBe("OpenAI's most capable model; OpenAI built it.");
    expect(vendorVoice("For coding.", "openai")).toBe("For coding.");
    // every first-person word, at any place and either case
    expect(vendorVoice("Fast. Our tools help. We tuned it, and our team and we test it.", "openai"))
      .toBe("Fast. OpenAI's tools help. OpenAI tuned it, and OpenAI's team and OpenAI test it.");
    // a contraction is left alone, and so are words that only contain the letters
    expect(vendorVoice("We're shipping; we've tested it. Weights, ours, flour, sweet.", "openai")).toBe("We're shipping; we've tested it. Weights, ours, flour, sweet.");
    expect(vendorVoice("We\u2019re here.", "openai")).toBe("We\u2019re here.");
  });
  test("not offered: signed out at start, not allowed, no target, no facts", () => {
    const offered = (setup) => { _resetRegistry(); _resetForeign(); setup(); return agentModelEnum(); };
    expect(offered(() => seedOpenAI(configDir, { signedIn: false }))).toEqual([]);
    // signed out at start, though the owner allows OpenAI by name
    expect(offered(() => { seedOpenAI(configDir, { signedIn: false }); settingsStand({ subagentProviders: ["openai"] }); })).toEqual([]);
    expect(offered(() => { seedOpenAI(configDir); settingsStand({ subagentProviders: [] }); })).toEqual([]);
    expect(offered(() => { seedOpenAI(configDir, { rows: [] }); settingsStand({}); })).toEqual([]);
    expect(offered(() => seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }))).toEqual([]);   // no committed facts
    // with nothing offered the texts are the Claude-only ones
    expect(agentModelParamText()).toBe(MODEL_PARAM_TEXT); expect(agentGuideText()).toBe(GUIDE_TEXT);
  });
  test("a target with a docs entry but no committed facts is not offered", () => {
    // FOREIGN_DOCS and DOCS_FACTS are generated together, so only a stand-in entry can split them
    cleanProviders(); seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }); _resetRegistry(); _resetForeign();
    FOREIGN_DOCS.push({ ...sol(), id: "gpt-7-new", name: "GPT-7 New" });
    try {
      expect(registryEntry("gpt-7-new").hasFacts).toBe(false);
      expect(agentModelEnum()).toEqual([]);
    } finally { FOREIGN_DOCS.splice(FOREIGN_DOCS.findIndex((d) => d.id === "gpt-7-new"), 1); }
    expect(FOREIGN_DOCS.some((d) => d.id === "gpt-7-new")).toBe(false);
  });
  test("a settings read that throws is not frozen", () => {                  // Review Focus 1
    settingsStand(() => { throw new Error("Config accessed before allowed"); }); expect(agentModelEnum()).toEqual(["gpt"]);
    settingsStand({ subagentProviders: [] }); expect(agentModelEnum()).toEqual([]);
  });
  test("no reader installed yet is not frozen either", () => {
    setSubagentSettingsReader(null); expect(agentModelEnum()).toEqual(["gpt"]);
    settingsStand({ subagentProviders: [] }); expect(agentModelEnum()).toEqual([]);
  });
  test("the guide never offers an alias the schema's enum was built without", () => {
    const unreadable = () => { throw new Error("Config accessed before allowed"); };
    const noGpt = () => {
      expect(agentModelParamText()).not.toContain("gpt:"); expect(agentGuideText()).not.toContain("**gpt:");
      expect(agentModelParamText()).toBe(MODEL_PARAM_TEXT); expect(agentGuideText()).toBe(GUIDE_TEXT); expect(offeredForeign()).toEqual([]);
    };
    // the enum is built while settings are unreadable and the list is empty; then both arrive
    cleanProviders(); seedOpenAI(configDir, { rows: [] }); _resetRegistry(); _resetForeign();
    settingsStand(unreadable);
    expect(agentModelEnum()).toEqual([]);
    seedOpenAI(configDir); reloadForeignList(); settingsStand({});
    noGpt();
    expect(agentModelEnum()).toEqual([]);
    // the defaults pick a target without facts while gptDefault names one with facts
    cleanProviders(); seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }, ROWS[0]] }); _resetRegistry(); _resetForeign();
    settingsStand(unreadable);
    try {
      expect(agentModelEnum()).toEqual([]);
      setForeignSettingsReader(() => ({ gptDefault: "gpt-6.2-sol" })); settingsStand({});
      noGpt();
    } finally { setForeignSettingsReader(null); }
  });
  test("an enum built with gpt keeps the offering as the settings give it", () => {
    settingsStand(() => { throw new Error("Config accessed before allowed"); });
    expect(agentModelEnum()).toEqual(["gpt"]);
    settingsStand({}); expect(agentGuideText()).toContain("**gpt:");
  });
  test("fixed for the process", () => {                                      // Review Focus 2
    const enumAt = agentModelEnum(), text = agentGuideText(), param = agentModelParamText();
    settingsStand({ subagentProviders: [] }); seedOpenAI(configDir, { signedIn: false }); _resetRegistry();
    expect(agentModelEnum()).toEqual(enumAt); expect(agentGuideText()).toBe(text); expect(agentModelParamText()).toBe(param);
  });
  test("fixed when nothing is offered too", () => {
    settingsStand({ subagentProviders: [] }); expect(agentModelEnum()).toEqual([]);
    settingsStand({}); expect(agentModelEnum()).toEqual([]);
  });
  test("a MEASURED entry tagged by id attaches to that model", () => {
    const doc = sol();
    expect(foreignEntry(doc, [{ ids: ["gpt-6.2-sol"], id: "gpt-6.2-sol", slot: "lead", text: "Measured on our tasks" }])).toContain(`(ChatGPT plan).** ${vendorVoice(doc.description, "openai").replace(/\.?$/, ".")} Measured on our tasks.`);
    expect(modelEntry(MODEL_DOCS[0], [{ ids: [MODEL_DOCS[0].id], family: MODEL_DOCS[0].family, slot: "lead", text: "Old style" }])).toContain("Old style.");
    // an id-tagged entry goes under that model only, not under a Claude family
    const tagged = { ids: [MODEL_DOCS[0].id], id: "gpt-6.2-sol", family: MODEL_DOCS[0].family, slot: "lead", text: "Not for haiku" };
    expect(modelEntry(MODEL_DOCS[0], [tagged])).not.toContain("Not for haiku");
  });
  test("an entry naming a foreign id applies only while that model is offered", () => {
    const both = { ids: [MODEL_DOCS[0].id, "gpt-6.2-sol"], family: MODEL_DOCS[0].family, slot: "lead", text: "Compared with GPT" };
    expect(currentMeasured(MODEL_DOCS, [both])).toEqual([]);
    expect(currentMeasured(MODEL_DOCS, [both], ["gpt-6.2-sol"])).toEqual([both]);
    const param = { ids: ["gpt-6.2-sol"], id: "gpt-6.2-sol", slot: "param", text: "everyday coding on the plan" };
    expect(modelParamText(MODEL_DOCS, [param], [{ ...sol(), alias: "gpt" }])).toContain(" gpt: everyday coding on the plan. Omit");
  });
});
