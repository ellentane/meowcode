// The subagent guide module (meow-subagent-guide.js): the model lineup, the clamp that applies the
// user's caps, the per-model paragraphs, the guide text and the launch line, and what the session
// offers besides the Claude models (the gpt alias), which reads the registry and the OpenAI store.
import { CLIENT, cleanProviders, configDir, ROWS, seedOpenAI } from "./support/openai-env.js";
import { GOOGLE_ROWS, seedGoogle } from "./support/gemini-env.js";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileWith } from "../tools/fork/lib/patch.js";
import { linked } from "./support/upstream.js";
// the tree under test: the one MEOWCODE_SRC names; every case skips without it
const SRC = process.env.MEOWCODE_SRC ? process.env.MEOWCODE_SRC : null;
// src/ is the installed build's tree: until a build with this module is installed it lacks it
const present = SRC !== null && fs.existsSync(`${SRC}/meow-subagent-guide.js`);
const suite = present ? describe : describe.skip;
const guide = present ? await import(`${SRC}/meow-subagent-guide.js`) : {};
const { EFFORTS, MODELS, modelFamily, isEffortChoice, clampSubagentChoice, paragraphsFor, promptWithParagraphs, directiveWithParagraphs, launchRecord, resumeParagraphs, modelRecord, resumedModel, resumeChange, legacyRecord, carriedRecords, heldCalls, runRefusal, forkKeepsEffort, FORK_KEEPS_EFFORT, forkEffortGuide, NATIVE_PROVIDER, GUIDE_TEXT, MODEL_EFFORT_GUIDE_TEXT, MODEL_PARAM_TEXT, EFFORT_PARAM_TEXT, launchLine, currentMeasured, modelEntry, modelsSection, modelParamText,
  offeredForeign, _resetForeign, agentModelEnum, agentModelParamText, agentGuideText, foreignEntry, vendorVoice, setSubagentSettingsReader, SubagentRefusal } = guide;
const { registryEntry, _resetRegistry, reloadForeignList, setForeignSettingsReader, foreignProviderOf } = present ? await import(`${SRC}/meow-models.js`) : {};
const { FOREIGN_DOCS } = present ? await import(`${SRC}/meow-models-facts.js`) : {};
const { MODEL_DOCS } = present ? await import(`${SRC}/meow-subagent-models.js`) : {};
const { normalizeSubagentSettings } = present ? await import(`${SRC}/meow-subagent-settings.js`) : {};
// the tree's token store (the one meow-models.js reads the sign-in from)
const { readStore, writeStore } = present ? await import(`${SRC}/meow-openai-auth.js`) : {};

// The files patches 59 and 61 patch, found as those patches find them (needle and last-release
// path); a file that moved fails here rather than counting no sites.
const builtFile = (needle, hint) => fileWith({ exists: (rel) => fs.existsSync(path.join(SRC, rel)), read: (rel) => fs.readFileSync(path.join(SRC, rel), "utf8"), grepFiles: () => [] }, needle, hint);
const AGENT_TOOL_FILE = "agent/tools/agent-tool.js";
const WORKFLOW_FILE = present ? builtFile("agent() opts.bashCommandClamp can bind nothing", "agent/workflows/workflow-execution-engine.js") : null;
const SENDMESSAGE_FILE = present ? builtFile('broadcast (to: "*") is no longer supported', "tools/messaging/send-message.js") : null;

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
  const FORK_EFFORT_GUIDE = present ? forkEffortGuide(["GPT"]) : null;   // a skipped suite still runs its body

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
    // the Claude part is the Claude-only text, unchanged but for the GPT fork's effort (final review I2)
    expect(agentGuideText().replace(/\n- \*\*gpt:[^\n]*/, "").replace(` ${FORK_EFFORT_GUIDE}`, "")).toBe(GUIDE_TEXT);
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

// The launch clamp on a registry id (Task 5): the refusals a launch gets before it runs, and the
// effort fitted to the model's own levels. A model of ours goes through as before.
suite("the launch clamp on a registry id", () => {
  beforeEach(() => { seedOpenAI(configDir); settingsStand({}); _resetRegistry(); _resetForeign(); });
  afterEach(() => { cleanProviders(); setSubagentSettingsReader(null); _resetRegistry(); _resetForeign(); });
  const NO_PROVIDER = "OpenAI models are not allowed for subagents; Subagent providers in /config allows them.";

  test("a registry id isn't capped by maxModel and gets no note", () => {
    expect(clampSubagentChoice({ model: "gpt-6.2-sol" }, { maxModel: "haiku" })).toEqual({ model: "gpt-6.2-sol", effort: undefined, notes: [] });
    expect(clampSubagentChoice({ model: "gpt" }, { maxModel: "haiku" })).toEqual({ model: "gpt", effort: undefined, notes: [] });
  });
  test("refusals", () => {                                                   // Review Focus 3
    settingsStand({ subagentProviders: [] });
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).toThrow(new SubagentRefusal(NO_PROVIDER));
    settingsStand({}); const st = readStore(); st.accounts[CLIENT].refresh_token = null; writeStore(st);
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).toThrow("GPT models need `/openai login`");
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { inherited: true })).toThrow("GPT models need `/openai login`");   // inheriting skips only the facts check
    seedOpenAI(configDir, { rows: [...ROWS, { ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }); _resetRegistry();
    expect(() => clampSubagentChoice({ model: "gpt-7-new" })).toThrow("GPT-7-New has no committed docs facts yet, so subagents can't use it.");
    expect(() => clampSubagentChoice({ model: "gpt" })).not.toThrow();
  });
  test("a refusal is a SubagentRefusal", () => {
    settingsStand({ subagentProviders: [] });
    let err;
    try { clampSubagentChoice({ model: "gpt-6.2-sol" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SubagentRefusal); expect(err).toBeInstanceOf(Error); expect(err.name).toBe("SubagentRefusal"); expect(err.message).toBe(NO_PROVIDER);
  });
  test("an alias resolves to its target before the checks", () => {
    settingsStand({ subagentProviders: [] });
    expect(() => clampSubagentChoice({ model: "gpt" })).toThrow(NO_PROVIDER);
    expect(() => clampSubagentChoice({ model: "GPT" }, {}, { inherited: true })).toThrow(NO_PROVIDER);
  });
  test("an inherited fact-less main model runs (Ruling 12)", () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-7-new", effort: "medium" }, {}, { inherited: true })).toEqual({ model: "gpt-7-new", effort: "medium", notes: [] });
    expect(() => clampSubagentChoice({ model: "gpt-7-new", effort: "high" }, {}, { refuse: false })).not.toThrow();
  });
  test("the fake provider is always allowed while it is enabled", () => {
    settingsStand({ subagentProviders: [] });
    expect(clampSubagentChoice({ model: "fake-sol", effort: "high" })).toEqual({ model: "fake-sol", effort: "high", notes: [] });
  });
  test("an effort clamp never refuses", () => {
    settingsStand({ subagentProviders: [] }); seedOpenAI(configDir, { signedIn: false, rows: [ROWS[1]] });
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "medium" }, {}, { refuse: false, requested: "opus", allowed: false })).toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: [] });
  });

  // B3: the admin allowlist, as upstream's isModelAllowed answers it at the call site
  test("a registry id the model settings don't allow is refused (B3)", () => {
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { allowed: false })).toThrow(new SubagentRefusal("GPT-6.2-Sol is not allowed by this session's model settings (availableModels or a managed policy); name another model."));
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { allowed: false, inherited: true })).toThrow("is not allowed by this session's model settings");
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { allowed: true })).not.toThrow();
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).not.toThrow();                   // no answer given: nothing to refuse on
    // the allowlist of a model of ours is upstream's business: its resolution already applied it
    expect(clampSubagentChoice({ model: "claude-opus-5-5" }, {}, { allowed: false })).toEqual({ model: "claude-opus-5-5", effort: undefined, notes: [] });
  });

  // B4: a model of ours asked for, a registry id resolved (upstream inherits a GPT parent's model when the asked one isn't allowed)
  test("no silent switch from a model of ours to a registry id (B4)", () => {
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested: "opus" }))
      .toThrow(new SubagentRefusal("opus is not one of the allowed models, and a subagent does not switch to GPT-6.2-Sol in its place; name an allowed model."));
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested: "claude-sonnet-5-5", inherited: true })).toThrow("claude-sonnet-5-5 is not one of the allowed models");
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested: "my-proxy-model" })).toThrow("my-proxy-model is not one of the allowed models");
    // it is named first: the user asked for no GPT model, so the GPT checks would mislead
    settingsStand({ subagentProviders: [] });
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested: "opus" })).toThrow("opus is not one of the allowed models");
    settingsStand({});
    // asking for nothing, the parent's model, or a registry model is no switch
    for (const requested of [undefined, "inherit", "Inherit", "", "gpt", "gpt-6.2-sol", "GPT-6-Luna"]) {
      expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested }), String(requested)).not.toThrow();
    }
    // a model of ours resolved from a model of ours is upstream's business
    expect(clampSubagentChoice({ model: "claude-sonnet-5-5" }, {}, { requested: "opus" }).notes).toEqual([]);
  });

  // I5: a model off the account's list is refused at launch (the fetch would refuse it mid-run)
  test("an unlisted id is refused, explicit or inherited (I5)", () => {
    seedOpenAI(configDir, { rows: [ROWS[1]] }); _resetRegistry();
    expect(registryEntry("gpt-6.2-sol").hasFacts).toBe(true);                // facts own it; only the list lacks it
    const NOT_LISTED = "gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use.";
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).toThrow(new SubagentRefusal(NOT_LISTED));
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { inherited: true })).toThrow(NOT_LISTED);
    expect(() => clampSubagentChoice({ model: "gpt-6-luna" }, {}, { inherited: true })).not.toThrow();
  });
  test("an alias with no target gets the no-list text, not signed out (I5)", () => {
    seedOpenAI(configDir, { rows: [] }); _resetRegistry();
    const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
    expect(() => clampSubagentChoice({ model: "gpt" })).toThrow(new SubagentRefusal(NO_LIST));
    expect(() => clampSubagentChoice({ model: "gpt" }, {}, { inherited: true })).toThrow(NO_LIST);
  });
  // Final review I2: which forks keep their parent's effort, and how the launch line and the guide say it
  test("forkKeepsEffort: a registry model that keys its effort with the history (I2)", () => {
    expect(forkKeepsEffort("gpt-6.2-sol")).toBe(true);
    expect(forkKeepsEffort("gpt")).toBe(true);
    expect(forkKeepsEffort("GPT-6-Luna")).toBe(true);
    for (const model of ["claude-opus-5-5", "opus", "haiku", "fake-sol", "my-proxy-model", undefined, "inherit"]) expect(forkKeepsEffort(model), String(model)).toBe(false);
    expect(FORK_KEEPS_EFFORT).toBe("a fork keeps its parent's effort to reuse the cache");
    expect(launchLine({ model: "gpt-6.2-sol", effort: "high", context: "fork", notes: [FORK_KEEPS_EFFORT] })).toBe(`model: gpt-6.2-sol · effort: high (${FORK_KEEPS_EFFORT}) · context: fork`);
  });
  test("the guide says a GPT fork keeps your effort only where GPT is offered (I2)", () => {
    const FORK_EFFORT_GUIDE = forkEffortGuide(["GPT"]);
    expect(FORK_EFFORT_GUIDE).toBe("On GPT a fork also keeps your effort, since another effort would re-send the whole conversation uncached.");
    expect(GUIDE_TEXT).not.toContain(FORK_EFFORT_GUIDE);
    expect(GUIDE_TEXT).toContain("a true fork: same messages and tools, cache reused, cheap. Any other type or model gets a");
    _resetForeign();
    expect(agentModelEnum()).toEqual(["gpt"]);
    expect(agentGuideText()).toContain(`a true fork: same messages and tools, cache reused, cheap. ${FORK_EFFORT_GUIDE} Any other type or model gets a`);
    settingsStand({ subagentProviders: [] }); _resetForeign();
    expect(agentGuideText()).toBe(GUIDE_TEXT);
  });

  // Final review C1, I1: the check every run gets where it starts (patch 85) and on a resume (patch 84)
  test("runRefusal: a switch upstream reports across providers is refused, in either direction (C1)", () => {
    expect(runRefusal("gpt-6.2-sol", { switches: [["opus", "gpt-6.2-sol"]] })).toBe("opus is not one of the allowed models, and a subagent does not switch to GPT-6.2-Sol in its place; name an allowed model.");
    expect(runRefusal("gpt-6.2-sol", { switches: [["my-proxy-model", "gpt-6.2-sol"]] })).toBe("my-proxy-model is not one of the allowed models, and a subagent does not switch to GPT-6.2-Sol in its place; name an allowed model.");
    // the reverse: a registry model asked for, one of ours given (named by its id)
    expect(runRefusal("claude-opus-5-5", { switches: [["gpt-6.2-sol", "claude-opus-5-5"]] })).toBe("gpt-6.2-sol is not one of the allowed models, and a subagent does not switch to claude-opus-5-5 in its place; name an allowed model.");
    // named first, before any GPT check (the user asked for no GPT model)
    settingsStand({ subagentProviders: [] });
    expect(runRefusal("gpt-6.2-sol", { switches: [["opus", "gpt-6.2-sol"]], allowed: false })).toContain("opus is not one of the allowed models");
    settingsStand({});
    // a switch within one provider is upstream's (a family step-down, a fallback to the parent of ours)
    expect(runRefusal("claude-sonnet-5-5", { switches: [["opus", "claude-sonnet-5-5"]] })).toBeNull();
    expect(runRefusal("gpt-6-luna", { switches: [["gpt-6.2-sol", "gpt-6-luna"]] })).toBeNull();
    // junk pairs are no switch
    expect(runRefusal("claude-opus-5-5", { switches: [null, ["opus"], [7, "gpt-6.2-sol"], "x"] })).toBeNull();
    expect(runRefusal("claude-opus-5-5", { switches: "x" })).toBeNull();
  });
  test("runRefusal: a registry model gets the provider, allowlist, sign-in and list checks, whoever chose it (I1)", () => {
    expect(runRefusal("gpt-6.2-sol")).toBeNull();
    expect(runRefusal("gpt-6.2-sol", { allowed: true })).toBeNull();
    expect(runRefusal("gpt")).toBeNull();
    settingsStand({ subagentProviders: [] });
    expect(runRefusal("gpt-6.2-sol")).toBe(NO_PROVIDER);
    expect(runRefusal("GPT")).toBe(NO_PROVIDER);
    settingsStand({});
    expect(runRefusal("gpt-6.2-sol", { allowed: false })).toBe("GPT-6.2-Sol is not allowed by this session's model settings (availableModels or a managed policy); name another model.");
    seedOpenAI(configDir, { rows: [ROWS[1]] }); _resetRegistry();
    expect(runRefusal("gpt-6.2-sol")).toBe("gpt-6.2-sol is not on your ChatGPT plan's model list; /openai models shows the models you can use.");
    // signed out now (OpenAI kept as a subagent provider, which the default would drop with the sign-in)
    seedOpenAI(configDir, { signedIn: false }); _resetRegistry(); settingsStand({ subagentProviders: ["openai"] });
    expect(runRefusal("gpt-6.2-sol")).toContain("GPT models need `/openai login`");
  });
  test("runRefusal: no facts check for an inherited run (ruling 12), and a model of ours is upstream's", () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }); _resetRegistry();
    expect(runRefusal("gpt-7-new")).toBeNull();                                                  // no `asked`: a resume
    for (const asked of [[], [undefined, undefined], ["inherit", undefined], [undefined, "inherit"], ["", "inherit"], ["inherit", "gpt-7-new"], [undefined, { inheritCap: "sonnet" }], [null, " "]]) {
      expect(runRefusal("gpt-7-new", { asked }), JSON.stringify(asked)).toBeNull();
    }
    settingsStand({ subagentProviders: [] });
    for (const model of ["claude-opus-5-5", "opus", "haiku", "my-proxy-model", "inherit", undefined]) expect(runRefusal(model, { allowed: false }), String(model)).toBeNull();
    expect(runRefusal("fake-sol")).toBeNull();
  });
  // Re-review risk 2: a run that names its model gets the launch's facts check
  test("runRefusal: a run that names a registry model with no committed facts is refused, in upstream's order of precedence", () => {
    seedOpenAI(configDir, { rows: [...ROWS, { ...ROWS[0], id: "gpt-7-new", displayName: "GPT-7-New" }] }); _resetRegistry();
    const NO_FACTS = "GPT-7-New has no committed docs facts yet, so subagents can't use it.";
    // the requested model first, then the definition's: the first one given decides
    for (const asked of [["gpt-7-new", undefined], ["gpt-7-new", "inherit"], [undefined, "gpt-7-new"], ["", "gpt-7-new"], [" GPT-7-New ", undefined], ["opus", "gpt-7-new"]]) {
      expect(runRefusal("gpt-7-new", { asked }), JSON.stringify(asked)).toBe(NO_FACTS);
    }
    // the same text the Agent launch gives
    let clamp;
    try { clampSubagentChoice({ model: "gpt-7-new" }); } catch (e) { clamp = e.message; }
    expect(runRefusal("gpt-7-new", { asked: ["gpt-7-new"] })).toBe(clamp);
    // a model with its facts runs when named; one of ours is never looked up
    expect(runRefusal("gpt-6.2-sol", { asked: ["gpt-6.2-sol"] })).toBeNull();
    expect(runRefusal("claude-opus-5-5", { asked: ["opus"] })).toBeNull();
    // the provider, allowlist, sign-in and list checks still come first
    settingsStand({ subagentProviders: [] });
    expect(runRefusal("gpt-7-new", { asked: ["gpt-7-new"] })).toBe(NO_PROVIDER);
  });
  // Re-review n1: a refused observer says so, once
  test("noticeObserverRefusal: once per observer and reason, through the arming context or as a provider notice", async () => {
    const { noticeObserverRefusal, _resetObserverNotices } = guide;
    const { takeProviderNotices } = await import(`${SRC}/meow-cache-monitor.js`);
    _resetObserverNotices(); takeProviderNotices();
    const shown = [];
    const pairing = (type, ctx = { appendSystemMessage: (m) => shown.push(m) }) => ({ observerAgentType: type, armingToolUseContext: ctx });
    expect(noticeObserverRefusal(pairing("watcher"), "no GPT")).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({ type: "system", subtype: "informational", level: "warning", isMeta: false, content: "The watcher observer did not start: no GPT" });
    expect(typeof shown[0].uuid).toBe("string");
    expect(noticeObserverRefusal(pairing("watcher"), "no GPT")).toBe(false);                    // the same again: not shown
    expect(noticeObserverRefusal(pairing("watcher"), "signed out")).toBe(true);                 // another reason is
    expect(noticeObserverRefusal(pairing("auditor"), "no GPT")).toBe(true);                     // and another observer
    expect(shown.map((m) => m.content)).toEqual(["The watcher observer did not start: no GPT", "The watcher observer did not start: signed out", "The auditor observer did not start: no GPT"]);
    // a context with no appender: the provider notice, shown by the query loop
    expect(noticeObserverRefusal(pairing("headless", {}), "no GPT")).toBe(true);
    expect(takeProviderNotices().map((r) => [r.level, r.content])).toEqual([["warning", "The headless observer did not start: no GPT"]]);
    // an appender that throws, or junk, never throws
    expect(noticeObserverRefusal(pairing("broken", { appendSystemMessage: () => { throw new Error("x"); } }), "r")).toBe(false);
    expect(() => noticeObserverRefusal(undefined, undefined)).not.toThrow();
    takeProviderNotices();
    _resetObserverNotices();
  });
  test("runRefusal gives the launch clamp's texts", () => {
    settingsStand({ subagentProviders: [] });
    let clamp;
    try { clampSubagentChoice({ model: "gpt-6.2-sol" }); } catch (e) { clamp = e.message; }
    expect(runRefusal("gpt-6.2-sol")).toBe(clamp);
    settingsStand({});
    try { clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested: "opus" }); } catch (e) { clamp = e.message; }
    expect(runRefusal("gpt-6.2-sol", { switches: [["opus", "gpt-6.2-sol"]] })).toBe(clamp);
  });

  test("the checks go provider, allowlist, sign-in, list, facts", () => {
    seedOpenAI(configDir, { signedIn: false, rows: [ROWS[1]] }); _resetRegistry(); settingsStand({ subagentProviders: ["openai"] });
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { allowed: false })).toThrow("is not allowed by this session's model settings");
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).toThrow("GPT models need `/openai login`");
    seedOpenAI(configDir, { rows: [ROWS[1]] }); _resetRegistry();
    expect(() => clampSubagentChoice({ model: "gpt-6.2-sol" })).toThrow("is not on your ChatGPT plan's model list");
  });

  test("effort is clamped to the model's levels", () => {                    // Review Focus 4
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["low", "medium", "high"], defaultEffort: "medium" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "xhigh" })).toEqual({ model: "gpt-6.2-sol", effort: "high", notes: ["effort xhigh is not one of GPT-6.2-Sol's levels"] });
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "max" }).effort).toBe("high");
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "high" }, { maxEffort: "medium" })).toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: ["effort capped from high"] });
    expect(launchLine({ model: "gpt-6.2-sol", effort: "high", context: "fresh", notes: ["effort xhigh is not one of GPT-6.2-Sol's levels"] })).not.toMatch(/notes:/);
  });
  test("a level below all of the model's goes to its lowest; one it has stays", () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["medium", "high", "xhigh"], defaultEffort: "medium" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "low" })).toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: ["effort low is not one of GPT-6.2-Sol's levels"] });
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "xhigh" }, {}, { refuse: false })).toEqual({ model: "gpt-6.2-sol", effort: "xhigh", notes: [] });
    // the alias fits to its target's levels; an upstream spelling of a level is read as that level
    expect(clampSubagentChoice({ model: "gpt", effort: "low" }, {}, { refuse: false }).effort).toBe("medium");
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "MED" }, {}, { refuse: false })).toEqual({ model: "gpt-6.2-sol", effort: "MED", notes: [] });
  });
  test("a fitted level above the user's effort cap says so", () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["medium", "high"], defaultEffort: "medium" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "high" }, { maxEffort: "low" }, { refuse: false }))
      .toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: ["effort capped from high", "effort low is not one of GPT-6.2-Sol's levels", "effort medium is above your effort cap (low)"] });
    // at or under the cap, no such note
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "xhigh" }, { maxEffort: "high" }, { refuse: false }).notes).toEqual(["effort capped from xhigh"]);
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "low" }, {}, { refuse: false }).notes).toEqual(["effort low is not one of GPT-6.2-Sol's levels"]);
    // an effort note: the launch line shows it beside the effort
    expect(launchLine({ model: "gpt-6.2-sol", effort: "medium", context: "fresh", notes: ["effort medium is above your effort cap (low)"] })).toBe("model: gpt-6.2-sol · effort: medium (effort medium is above your effort cap (low)) · context: fresh");
  });
  test("a fitted level is one a subagent can run at: never max, never a word upstream lacks", () => {
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["minimal", "medium", "max"], defaultEffort: "medium" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "xhigh" }, {}, { refuse: false }).effort).toBe("medium");
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "low" }, {}, { refuse: false }).effort).toBe("medium");
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["max"], defaultEffort: "max" }] }); _resetRegistry();
    expect(clampSubagentChoice({ model: "gpt-6.2-sol", effort: "high" }, {}, { refuse: false })).toEqual({ model: "gpt-6.2-sol", effort: "high", notes: [] });
  });
  test("Claude choices are unchanged, with or without the model on an effort clamp", () => {
    expect(clampSubagentChoice({ model: "claude-opus-5-5", effort: "max" }, { maxModel: "sonnet" })).toEqual({ model: "sonnet", effort: "xhigh", notes: ["capped from opus", "max is not available"] });
    expect(clampSubagentChoice({ model: "mystery-model" }, { maxModel: "haiku" }).notes).toEqual(["unknown model, not capped"]);
    for (const [effort, cap] of [["max", undefined], ["xhigh", "high"], ["bogus", undefined]]) {
      const { effort: e1, notes: n1 } = clampSubagentChoice({ model: "claude-opus-5-5", effort }, { maxEffort: cap }, { refuse: false });
      const { effort: e2, notes: n2 } = clampSubagentChoice({ effort }, { maxEffort: cap });
      expect([e1, n1]).toEqual([e2, n2]);
    }
  });
  // Ruling 90: the model asked for is the one upstream's resolution takes, under the force envs too,
  // evaluated from the built call sites' own expressions
  test("each launch site names the model the resolution takes, the force envs included (B4)", () => {
    const at = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
    const rhs = (text, name) => { const m = new RegExp(`^ *let ${name} = ([^\\n]*);$`, "m").exec(text); expect(m, name).not.toBeNull(); return m[1]; };
    const inheritedOf = (text, name) => { const m = new RegExp(`inherited: (![\\w]+ \\|\\| [\\w]+ === "inherit"), requested: ${name},`).exec(text); expect(m, `${name}'s inherited`).not.toBeNull(); return new Function(name, `return ${m[1]};`); };
    const tool = at(AGENT_TOOL_FILE), flow = at(WORKFLOW_FILE);
    const main = rhs(tool, "meowRequested"), team = rhs(tool, "meowTeamRequested"), wf = rhs(flow, "meowRequested");
    // the locals each expression reads, by their place in it
    const mainCtx = /\((\w+)\.spawnedByWorkflowRunId/.exec(main)[1], mainReq = /\? (\w+) === "inherit"/.exec(main)[1], mainDef = /\?\? (\w+)\.model/.exec(main)[1];
    const wfSpawn = /\? (\w+) === "inherit"/.exec(wf)[1], wfDef = /\?\? (\w+)\.model/.exec(wf)[1];
    const evalMain = new Function("env", "getWorkflowSubagentModelOverride", mainCtx, mainReq, mainDef, `return ${main};`);
    const evalTeam = new Function("env", "meowTeamModelIn", `return ${team};`);
    const evalWf = new Function("env", "getWorkflowSubagentModelOverride", wfSpawn, wfDef, `return ${wf};`);
    const inMain = inheritedOf(tool, "meowRequested"), inTeam = inheritedOf(tool, "meowTeamRequested"), inWf = inheritedOf(flow, "meowRequested");
    const noWf = () => undefined, opusWf = () => "opus";
    const FORCE = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "opus" };
    const B4 = "opus is not one of the allowed models, and a subagent does not switch to GPT-6.2-Sol in its place; name an allowed model.";
    const launch = (requested, inherited) => () => clampSubagentChoice({ model: "gpt-6.2-sol" }, {}, { requested, inherited });

    // the forced env model asked for opus; a GPT parent's model in its place is refused (the review's case)
    for (const [r, inh] of [[evalMain(FORCE, noWf, {}, "sonnet", {}), inMain], [evalTeam(FORCE, "sonnet"), inTeam], [evalWf(FORCE, noWf, "sonnet", {}), inWf]]) {
      expect(r).toBe("opus"); expect(inh(r)).toBe(false); expect(launch(r, inh(r))).toThrow(B4);
    }
    // under the forced env an inherit call still inherits where upstream's resolution keeps it (the Agent tool, a
    // workflow agent); spawn-teammate drops a teammate's inherit too, so the env's model is the one asked for
    expect(evalMain(FORCE, noWf, {}, "inherit", {})).toBe("inherit"); expect(evalWf(FORCE, noWf, "inherit", {})).toBe("inherit");
    expect(evalTeam(FORCE, "inherit")).toBe("opus");
    // and an unset env model is no request
    const forcedNoModel = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" };
    for (const r of [evalMain(forcedNoModel, noWf, {}, "sonnet", {}), evalTeam(forcedNoModel, "sonnet"), evalWf(forcedNoModel, noWf, "sonnet", {})]) {
      expect(r).toBeUndefined(); expect(inMain(r)).toBe(true); expect(launch(r, true)).not.toThrow();
    }
    // coordinator force clears only the tool's model (upstream, before this): the normal chain names the definition's
    const coord = { CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL: "1" };
    expect(evalMain(coord, noWf, {}, undefined, { model: "opus" })).toBe("opus");
    expect(launch(evalMain(coord, noWf, {}, undefined, { model: "opus" }), false)).toThrow(B4);
    // a workflow run's env model wins over the call's and is no inheritance (minor 1)
    expect(evalMain({}, opusWf, { spawnedByWorkflowRunId: "w1" }, "gpt", {})).toBe("opus");
    expect(evalMain({}, opusWf, {}, "gpt", {})).toBe("gpt");                          // not in a workflow run
    expect(evalWf({}, opusWf, "gpt", {})).toBe("opus");
    // an env-chosen model is not inherited, so the facts check applies (minor 1)
    const envModel = { CLAUDE_CODE_SUBAGENT_MODEL: "gpt-7-new" };
    for (const [r, inh] of [[evalMain(envModel, noWf, {}, undefined, {}), inMain], [evalTeam(envModel, undefined), inTeam], [evalWf(envModel, noWf, undefined, {}), inWf]]) {
      expect(r).toBe("gpt-7-new"); expect(inh(r)).toBe(false);
    }
    // nothing names a model: inherited; a definition's inherit stops the chain before the env
    for (const [r, inh] of [[evalMain({}, noWf, {}, undefined, {}), inMain], [evalTeam({}, undefined), inTeam], [evalWf({}, noWf, undefined, {}), inWf]]) {
      expect(r).toBeUndefined(); expect(inh(r)).toBe(true);
    }
    expect(evalMain(envModel, noWf, {}, undefined, { model: "inherit" })).toBe("inherit");
    expect(evalWf(envModel, noWf, undefined, { model: "inherit" })).toBe("inherit");
    expect(evalMain({}, noWf, {}, "inherit", {})).toBe("inherit");                    // a fork's run model
  });
  // Ruling 91: spawn-teammate drops a teammate's model under CLAUDE_CODE_SUBAGENT_MODEL_FORCE, inherit included, so
  // the env's model runs; the clamp resolves it the same way, through upstream's own resolver
  test("an inherit teammate under the forced env is checked and fitted as the env's model", async () => {
    const tool = fs.readFileSync(path.join(SRC, AGENT_TOOL_FILE), "utf8");
    const arg = /let meowTeamResolved = resolveSubagentModel\(undefined, \w+, ([^,]+), undefined, \{/.exec(tool)?.[1];
    const req = /^ *let meowTeamRequested = ([^\n]*);$/m.exec(tool)?.[1];
    const inh = /\{ inherited: (![\w]+ \|\| [\w]+ === "inherit"), requested: meowTeamRequested,/.exec(tool)?.[1];
    expect([arg, req, inh].every(Boolean)).toBe(true);
    const env = { CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1", CLAUDE_CODE_SUBAGENT_MODEL: "gpt-6.2-sol" };
    const leader = "claude-opus-5-5";
    // a Claude leader, an inherit teammate (Explore's inherit cap gives one)
    const toolModel = new Function("env", "meowTeamModelIn", `return ${arg};`)(env, "inherit");
    const resolve = await linked('? "family_step_down" : "parent_inherit"', { env2: env, isModelAllowed: () => true });
    const resolved = resolve(undefined, leader, toolModel, undefined, { inheritedModel: () => leader });
    expect(resolved).toBe("gpt-6.2-sol");
    const requested = new Function("env", "meowTeamModelIn", `return ${req};`)(env, "inherit");
    const inherited = new Function("meowTeamRequested", `return ${inh};`)(requested);
    expect(requested).toBe("gpt-6.2-sol"); expect(inherited).toBe(false);
    // OpenAI not allowed for subagents: refused at launch, not mid-run
    settingsStand({ subagentProviders: [] });
    expect(() => clampSubagentChoice({ model: resolved }, {}, { inherited, requested, allowed: true }))
      .toThrow(new SubagentRefusal("OpenAI models are not allowed for subagents; Subagent providers in /config allows them."));
    // allowed: it runs, and its efforts are fitted to GPT's levels, not Claude's
    settingsStand({}); seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["low", "medium", "high"] }] }); _resetRegistry();
    expect(() => clampSubagentChoice({ model: resolved }, {}, { inherited, requested, allowed: true })).not.toThrow();
    expect(clampSubagentChoice({ model: resolved, effort: "xhigh" }, {}, { refuse: false })).toEqual({ model: "gpt-6.2-sol", effort: "high", notes: ["effort xhigh is not one of GPT-6.2-Sol's levels"] });
    // without the force env the teammate's inherit stands: the leader's model, ours
    expect(resolve(undefined, leader, new Function("env", "meowTeamModelIn", `return ${arg};`)({}, "inherit"), undefined, { inheritedModel: () => leader })).toBe(leader);
  }, 120000);
  test("a Claude clamp never builds the registry", () => {
    const read = spyOn(fs, "readFileSync");
    try {
      _resetRegistry();
      clampSubagentChoice({ model: "claude-opus-5-5", effort: "max" }, { maxModel: "sonnet" }, { requested: "opus", allowed: false });
      clampSubagentChoice({ model: "sonnet", effort: "high" }, {}, { refuse: false });
      expect(read.mock.calls.filter(([f]) => String(f).includes(`${configDir}`))).toEqual([]);
    } finally { read.mockRestore(); }
  });
});

// A resumed agent stays on the registry id it ran on (ruling 104, D2) and never crosses providers
// (ruling 105): its sidecar records the model and its provider (modelRecord, patch 84's record
// line), and the resume takes a registry id (resumedModel) and checks the provider of the model its
// resolution gives (resumeChange), never what the alias resolves to in the new process.
suite("a resumed agent's model", () => {
  beforeEach(() => { seedOpenAI(configDir); settingsStand({}); _resetRegistry(); _resetForeign(); });
  afterEach(() => { cleanProviders(); setSubagentSettingsReader(null); _resetRegistry(); _resetForeign(); });
  const NOT_LISTED = (id) => `${id} is not on your ChatGPT plan's model list; /openai models shows the models you can use.`;
  const NO_LIST = "OpenAI is unavailable right now: the ChatGPT model list hasn't been fetched yet; run /openai models";
  const CROSS = (ran, now) => `it ran on ${ran} and would now run on ${now}, a model of another provider; a resumed agent never switches provider, so start a new agent instead`;
  // the sidecar as the runner writes it and the resume reads it: through JSON
  const sidecar = (model, more = {}) => JSON.parse(JSON.stringify({ agentType: "general-purpose", model: "gpt", ...more, ...modelRecord(model) }));
  // a new process whose model list is `rows` (the ledger keeps what earlier lists listed)
  const newProcess = (rows) => { seedOpenAI(configDir, { rows }); _resetRegistry(); _resetForeign(); };
  const OUR_IDS = ["claude-opus-5-5", "claude-sonnet-5-5[1m]", "haiku", "us.anthropic.claude-haiku-5-5", "opusplan"];

  test("every run records its model and provider; a model of ours under the native token", () => {
    expect(NATIVE_PROVIDER).toBe("native");
    expect(modelRecord("gpt-6.2-sol")).toEqual({ meowModel: { id: "gpt-6.2-sol", provider: "openai" } });
    expect(modelRecord("gpt-6-luna")).toEqual({ meowModel: { id: "gpt-6-luna", provider: "openai" } });
    for (const m of OUR_IDS) expect(modelRecord(m), m).toEqual({ meowModel: { id: m, provider: "native" } });
    // an alias is never recorded (the runner runs on its target); no model, inherit and junk record nothing
    for (const m of ["gpt", "GPT", "inherit", "Inherit", "", "  ", undefined, null, 7, { model: "gpt-6.2-sol" }]) expect(modelRecord(m), String(m)).toEqual({});
  });
  test("a model of ours is recorded, resumed and checked without building the registry", () => {
    const read = spyOn(fs, "readFileSync");
    try {
      _resetRegistry();
      for (const m of OUR_IDS) {
        const saved = sidecar(m);
        expect(resumedModel(saved)).toEqual({ provider: "native", id: m });
        expect(resumeChange(saved, "claude-opus-5-5")).toBeNull();
      }
      expect(read.mock.calls.filter(([f]) => String(f).includes(`${configDir}`))).toEqual([]);
    } finally { read.mockRestore(); }
  });
  test("the recorded id wins over the alias's new target while it is listed", () => {
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1], ROWS[0]]);                                          // the alias now resolves to gpt-6-luna
    expect(registryEntry("gpt").id).toBe("gpt-6-luna");
    expect(resumedModel(saved)).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
    newProcess(ROWS);
    expect(resumedModel(saved)).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
  });
  test("a recorded id a later list drops refuses the resume with the fetch's own text", () => {
    const saved = sidecar("gpt-6.2-sol");
    newProcess([ROWS[1]]);
    expect(resumedModel(saved)).toEqual({ provider: "openai", refuse: NOT_LISTED("gpt-6.2-sol") });
    // no list at all: the no-list text, as the fetch and the launch clamp give it
    newProcess([]);
    expect(resumedModel(saved)).toEqual({ provider: "openai", refuse: NO_LIST });
    // listed again: it runs there again
    newProcess(ROWS);
    expect(resumedModel(saved)).toEqual({ provider: "openai", model: "gpt-6.2-sol" });
  });
  test("an id no source owns any more is unlisted for the provider it ran on, never re-resolved", () => {
    // a listed id that only the model cache owned: the cache and the ledger both lost
    newProcess([...ROWS, { ...ROWS[1], id: "codex-mini-latest", displayName: "Codex-Mini" }]);
    const saved = sidecar("codex-mini-latest");
    expect(saved.meowModel).toEqual({ id: "codex-mini-latest", provider: "openai" });
    cleanProviders(); newProcess([ROWS[1]]);
    expect(registryEntry("codex-mini-latest")).toBeNull();
    expect(resumedModel(saved)).toEqual({ provider: "openai", refuse: NOT_LISTED("codex-mini-latest") });
    // another provider owns the id now: it is the one it ran on that answers (Google keeps no list here)
    expect(resumedModel({ meowModel: { id: "gpt-6.2-sol", provider: "google" } })).toEqual({ provider: "google", refuse: "Google is unavailable right now: the Antigravity model list hasn't been fetched yet; run /gemini models --refresh" });
  });
  test("a resume never lands on another provider's model (ruling 105)", () => {
    const ours = sidecar("claude-opus-5-5"), gpt = sidecar("gpt-6.2-sol");
    // our model, then a parent now on GPT (inherit), or a fallback to it: refused, naming both models
    expect(resumeChange(ours, "gpt-6.2-sol")?.message).toBe(CROSS("claude-opus-5-5", "gpt-6.2-sol"));
    expect(resumeChange(ours, "gpt-6.2-sol")?.kind).toBe("provider");                         // logged apart from a model change (m3)
    expect(resumeChange(ours, "gpt")?.message).toBe(CROSS("claude-opus-5-5", "gpt"));
    // a GPT run (a fork of a GPT parent), then a parent now on one of ours
    expect(resumeChange(gpt, "claude-sonnet-5-5")?.message).toBe(CROSS("gpt-6.2-sol", "claude-sonnet-5-5"));
    // within one provider, upstream's resolution stands
    expect(resumeChange(ours, "claude-sonnet-5-5")).toBeNull();
    expect(resumeChange(ours, "haiku")).toBeNull();
    expect(resumeChange(gpt, "gpt-6.2-sol")).toBeNull();
    // ruling 108: a registry id resumes on that id only, fork or not (here: a forced env model)
    expect(resumeChange(gpt, "gpt-6-luna")).toEqual({ kind: "model", message: "it ran on gpt-6.2-sol and would now run on gpt-6-luna; a resumed agent never switches model, so start a new agent instead" });
    // ruling 107: a fork that ran on a registry id resumes on that id only; a fork of ours keeps upstream's resolution
    const MOVED = (ran, now) => `it ran on ${ran} and would now run on ${now}, its parent's model now; a resumed fork never switches model, so start a new agent instead`;
    expect(resumeChange(gpt, "gpt-6-luna", true)?.kind).toBe("model"); expect(resumeChange(gpt, "gpt-6-luna", true)?.message).toBe(MOVED("gpt-6.2-sol", "gpt-6-luna"));
    expect(resumeChange(gpt, "gpt-6.2-sol", true)).toBeNull();
    expect(resumeChange(gpt, " GPT-6.2-SOL ", true)).toBeNull();
    expect(resumeChange(gpt, "claude-sonnet-5-5", true)?.message).toBe(CROSS("gpt-6.2-sol", "claude-sonnet-5-5"));
    expect(resumeChange(ours, "claude-sonnet-5-5", true)).toBeNull();
    expect(resumeChange(ours, "gpt-6.2-sol", true)?.message).toBe(CROSS("claude-opus-5-5", "gpt-6.2-sol"));
    expect(resumeChange(gpt, "gpt-6-luna", "yes")).toEqual(resumeChange(gpt, "gpt-6-luna"));
    // an observer: the provider only (ruling 108)
    expect(resumeChange(gpt, "gpt-6-luna", false, true)).toBeNull();
    expect(resumeChange(gpt, "claude-opus-5-5", false, true)).toEqual({ kind: "provider", message: CROSS("gpt-6.2-sol", "claude-opus-5-5") });
    expect(resumeChange(ours, "gpt-6.2-sol", false, true)?.kind).toBe("provider");     // only a fork flag of true words it as a fork
    // no record (a legacy sidecar, or one this build can't read), or no model: nothing to check
    for (const meta of [undefined, {}, { model: "gpt" }, { meowModel: { id: "gpt-6.2-sol", provider: "nobody" } }]) expect(resumeChange(meta, "claude-opus-5-5"), JSON.stringify(meta)).toBeNull();
    expect(resumeChange(ours, undefined)).toBeNull();
  });
  test("a sidecar without a record, or one this build can't read, resolves as before (null)", () => {
    for (const meta of [undefined, null, {}, { model: "gpt" }, { model: "gpt", meowLaunch: { model: "gpt-6.2-sol" } }, { meowModel: null }, { meowModel: "gpt-6.2-sol" },
      { meowModel: { id: "gpt-6.2-sol" } }, { meowModel: { provider: "openai" } }, { meowModel: { id: 7, provider: "openai" } }, { meowModel: { id: "gpt", provider: "openai" } },
      { meowModel: { id: "gpt-6.2-sol", provider: "nobody" } }, { meowModel: { id: "gpt-6.2-sol", provider: "constructor" } }, { meowModel: { id: "gpt-6.2-sol", provider: "__proto__" } }]) {
      expect(resumedModel(meta), JSON.stringify(meta)).toBeNull();
    }
  });
  test("a launch record without a model record is a legacy sidecar", () => {
    expect(legacyRecord({ model: "gpt", meowLaunch: { model: "gpt-6.2-sol" } })).toBe(true);
    expect(legacyRecord({ model: "gpt", meowLaunch: { model: "gpt-6.2-sol" }, ...modelRecord("gpt-6.2-sol") })).toBe(false);
    for (const meta of [undefined, null, {}, { model: "gpt" }, "x"]) expect(legacyRecord(meta), JSON.stringify(meta)).toBe(false);
  });
  test("a sidecar rewrite carries the model record, the fork's cache key and the launch record as they are", () => {
    const meta = { agentType: "general-purpose", model: "gpt", parentAgentId: "p1", meowCacheKey: "sess-1", meowLaunch: { model: "gpt-6.2-sol", effort: "high", toolNames: [], today: "2026-12-08" }, ...modelRecord("gpt-6.2-sol") };
    expect(carriedRecords(meta)).toEqual({ meowModel: { id: "gpt-6.2-sol", provider: "openai" }, meowCacheKey: "sess-1", meowLaunch: meta.meowLaunch });
    expect(carriedRecords({ agentType: "x", meowCacheKey: 7, meowModel: "gpt-6.2-sol", meowLaunch: null })).toEqual({});
    for (const meta2 of [undefined, null, "x"]) expect(carriedRecords(meta2)).toEqual({});
  });
  test("held warnings wait until they are given, in order, each with its arguments; no handler gives nothing", () => {
    const held = [], seen = [];
    const handler = heldCalls(held, (...a) => seen.push(a));
    handler("opus", "claude-sonnet-5-5"); handler("x", "y");
    expect(seen).toEqual([]); expect(held).toHaveLength(2);
    expect(held.map((call) => call.args)).toEqual([["opus", "claude-sonnet-5-5"], ["x", "y"]]);
    for (const call of held) call();
    expect(seen).toEqual([["opus", "claude-sonnet-5-5"], ["x", "y"]]);
    // with no handler the switches are still kept for the resume's check (final review I1)
    const none = [];
    const recorder = heldCalls(none, undefined);
    recorder("opus", "gpt-6.2-sol");
    expect(none.map((call) => call.args)).toEqual([["opus", "gpt-6.2-sol"]]);
    expect(none[0]()).toBeUndefined();
  });
});

// The call sites in the built tree (patches 52, 53, 59, 61)
suite("the launch clamp's call sites", () => {
  const at = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
  test("every effort clamp site passes the model", () => {                   // Review Focus 4, against the built tree
    const sites = [...at(AGENT_TOOL_FILE).matchAll(/clampSubagentChoice\(\{ (?:model: \w+, )?effort: /g), ...at(WORKFLOW_FILE).matchAll(/clampSubagentChoice\(\{ (?:model: \w+, )?effort: /g),
      ...at(SENDMESSAGE_FILE).matchAll(/clampSubagentChoice\(\{ (?:model: [\w.]+, )?effort: /g)];
    expect(sites.length).toBe(6); for (const m of sites) expect(m[0]).toMatch(/\{ model: /);
    // and none of them refuses: the launch's model clamp has checked the model
    const calls = [at(AGENT_TOOL_FILE), at(WORKFLOW_FILE), at(SENDMESSAGE_FILE)].flatMap((t) => t.split("\n").filter((l) => /clampSubagentChoice\(\{ model: [\w.]+, effort: /.test(l)));
    expect(calls).toHaveLength(6); for (const l of calls) expect(l).toContain("{ refuse: false })");
  });
  // Ruling 104, D1: upstream's run config fits an effort the model lacks before the clamp sees it, so the
  // launch line's notes are those of the effort asked for, as a teammate's are; the effort sent is unchanged
  test("the launch line notes the effort asked for, not the one run config already fitted (D1)", () => {
    const tool = at(AGENT_TOOL_FILE);
    const asked = /^( *)let meowEffortAsked = (\w+) \? undefined : (\w+)\.effort;$/m.exec(tool);
    expect(asked).not.toBeNull();
    // read once the run config has given the agent definition (unfitted: VAr fits only subagentEffort), before the clamp
    const pick = tool.search(new RegExp(`^ *${asked[3]} = \\w+\\?\\.agentDefinition \\?\\? ${asked[3]};$`, "m"));
    const clampAt = tool.indexOf("let meowEffortClamp = ");
    expect(pick).toBeGreaterThan(0); expect(pick).toBeLessThan(asked.index); expect(asked.index).toBeLessThan(clampAt);
    const block = /^( *)if \(meowEffortAsked !== undefined[^\n]*\{\n(?:\1 [^\n]*\n)*?\1\}\n/m.exec(tool.slice(clampAt));
    expect(block).not.toBeNull();
    // the effort sent comes after it, from the clamp it may replace
    expect(tool.slice(clampAt + block.index + block[0].length)).toMatch(/^ *let meowEffort = meowEffortClamp\.effort;\n/);
    const model = /clampSubagentChoice\(\{ model: (\w+), effort: meowEffortAsked \}/.exec(block[0])[1];
    const run = (askedEffort, inEffort, resolved, { cap, envLevel } = {}) => {
      const caps = { maxEffort: cap };
      const first = envLevel !== undefined ? { effort: inEffort, notes: [] } : clampSubagentChoice({ model: resolved, effort: inEffort }, caps, { refuse: false });
      return new Function("meowEffortAsked", "meowEffortIn", "meowEffortClamp", "getEffortLevelFromEnvironment", "clampSubagentChoice", "meowCaps", model, `${block[0]}return meowEffortClamp;`)(
        askedEffort, inEffort, first, () => envLevel, clampSubagentChoice, caps, resolved);
    };
    seedOpenAI(configDir, { rows: [{ ...ROWS[0], effortLevels: ["low", "medium", "high"], defaultEffort: "medium" }] }); _resetRegistry();
    // xhigh asked on a model whose levels stop at high, which run config already sent as high: the teammate's note and level
    const teammate = clampSubagentChoice({ model: "gpt-6.2-sol", effort: "xhigh" }, {}, { refuse: false });
    expect(teammate).toEqual({ model: "gpt-6.2-sol", effort: "high", notes: ["effort xhigh is not one of GPT-6.2-Sol's levels"] });
    expect(run("xhigh", "high", "gpt-6.2-sol")).toEqual(teammate);
    // the alias, as the tool's input names it, is the same model
    expect(run("xhigh", "high", "gpt-6.2-sol").notes).toEqual(clampSubagentChoice({ model: "gpt", effort: "xhigh" }, {}, { refuse: false }).notes);
    // under the user's cap, as a teammate's: the cap from the level asked for
    expect(run("xhigh", "high", "gpt-6.2-sol", { cap: "medium" })).toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: ["effort capped from xhigh"] });
    // nothing fitted, nothing changes
    expect(run("high", "high", "gpt-6.2-sol")).toEqual({ model: "gpt-6.2-sol", effort: "high", notes: [] });
    expect(run(undefined, "medium", "gpt-6.2-sol")).toEqual({ model: "gpt-6.2-sol", effort: "medium", notes: [] });
    // CLAUDE_CODE_EFFORT_LEVEL decides the effort: no note
    expect(run("xhigh", "high", "gpt-6.2-sol", { envLevel: "high" })).toEqual({ effort: "high", notes: [] });
    // a level the asked effort's clamp would not send is never described: the notes stay the run config effort's
    _resetRegistry(); cleanProviders();
    expect(run("xhigh", "high", "claude-haiku-5-5")).toEqual({ model: "claude-haiku-5-5", effort: "high", notes: [] });
    expect(run("max", "high", "claude-opus-5-5")).toEqual({ model: "claude-opus-5-5", effort: "high", notes: [] });
  });
  // Final review I2: a fork on a registry id that keys its effort with the history runs at its
  // parent's effort, whatever its input or the cap gave, and its launch line says so (patch 54)
  test("a GPT fork keeps its parent's effort, the line built from that (I2)", () => {
    const tool = at(AGENT_TOOL_FILE);
    const keep = /^( *)if \((\w+) && meowParentEffort !== undefined && meowEffort !== meowParentEffort && forkKeepsEffort\((\w+)\)\) \{ meowEffort = meowParentEffort; meowEffortClamp = \{ \.\.\.meowEffortClamp, effort: meowParentEffort, notes: \[FORK_KEEPS_EFFORT\] \}; \} \/\/ meowcode: a fork's own effort$/m.exec(tool);
    expect(keep).not.toBeNull();
    const [line, , fork, model] = keep;
    // after the effort is clamped and before the fork's own effort is taken and the launch line is built
    const rest = tool.slice(keep.index + line.length + 1);
    expect(tool.lastIndexOf("let meowEffort = meowEffortClamp.effort;", keep.index)).toBeGreaterThan(tool.indexOf("let meowEffortClamp = "));
    expect(rest.split("\n")[0]).toBe(`${keep[1]}let meowOwnEffort = ${fork} && meowEffort !== undefined && meowEffort !== meowParentEffort ? meowEffort : undefined; // meowcode: a fork's own effort`);
    expect(rest.indexOf("let meowLaunchLine = launchLine({")).toBeGreaterThan(0);
    expect(rest.slice(rest.indexOf("let meowLaunchLine = launchLine({")).split("\n")[0]).toContain("effort: meowEffort ?? \"inherited\"");
    expect(rest.slice(rest.indexOf("let meowLaunchLine = launchLine({")).split("\n")[0]).toContain("...meowEffortClamp.notes");
    expect(tool).toMatch(new RegExp(`let meowModelClamp = clampSubagentChoice\\(\\{ model: ${model} \\}`));
    for (const name of ["forkKeepsEffort", "FORK_KEEPS_EFFORT"]) expect(tool).toMatch(new RegExp(`^import \\{ ${name} \\} from "[./]*meow-subagent-guide\\.js";$`, "m"));
    // run as built
    const run = (isFork, parent, clamp, resolved) => new Function(fork, "meowParentEffort", "meowEffort", "meowEffortClamp", model, "forkKeepsEffort", "FORK_KEEPS_EFFORT", `${line}\nreturn [meowEffort, meowEffortClamp];`)(
      isFork, parent, clamp.effort, clamp, resolved, forkKeepsEffort, FORK_KEEPS_EFFORT);
    const capped = { model: "gpt-6.2-sol", effort: "low", notes: ["effort capped from high"] };
    expect(run(true, "high", capped, "gpt-6.2-sol")).toEqual(["high", { model: "gpt-6.2-sol", effort: "high", notes: [FORK_KEEPS_EFFORT] }]);
    expect(run(true, "low", { effort: "high", notes: [] }, "gpt")).toEqual(["low", { effort: "low", notes: [FORK_KEEPS_EFFORT] }]);
    // the same effort as the parent's: nothing to say
    expect(run(true, "high", { effort: "high", notes: [] }, "gpt-6.2-sol")).toEqual(["high", { effort: "high", notes: [] }]);
    // not a fork, a model of ours, the fake that takes effort per request, a remote launch (no parent effort): as clamped
    expect(run(false, "high", capped, "gpt-6.2-sol")).toEqual(["low", capped]);
    expect(run(true, "high", { effort: "low", notes: ["effort capped from high"] }, "claude-opus-5-5")).toEqual(["low", { effort: "low", notes: ["effort capped from high"] }]);
    expect(run(true, "low", { effort: "high", notes: [] }, "fake-sol")).toEqual(["high", { effort: "high", notes: [] }]);
    expect(run(true, undefined, capped, "gpt-6.2-sol")).toEqual(["low", capped]);
  });

  test("every model clamp of a launch passes the allowlist answer and whether it inherits (B3)", () => {
    const tool = at(AGENT_TOOL_FILE), flow = at(WORKFLOW_FILE);
    const all = [...tool.split("\n"), ...flow.split("\n")].filter((l) => /clampSubagentChoice\(\{ model: \w+ \}/.test(l));
    // patch 53's is a prediction of the model for the context path: it caps, and refuses nothing
    const predictions = all.filter((l) => l.includes("{ refuse: false })"));
    expect(predictions).toHaveLength(1); expect(predictions[0]).toMatch(/^ *meowModel = clampSubagentChoice\(/);
    const modelClamps = all.filter((l) => !predictions.includes(l));
    expect(modelClamps).toHaveLength(3);                                         // 52 main and teammate, 59
    for (const l of modelClamps) {
      expect(l).toMatch(/allowed: isModelAllowed\((\w+)\)/);
      expect(l).toContain("inherited: ");
      expect(l).toMatch(/clampSubagentChoice\(\{ model: (\w+) \}.*allowed: isModelAllowed\(\1\)/);   // the same model it clamps
    }
    expect(tool).toMatch(/^import \{ isModelAllowed \} from "[^"]*cloud-provider-cache\.js";$/m);
    expect(flow).toMatch(/^import \{ isModelAllowed \} from "[^"]*cloud-provider-cache\.js";$/m);
  });
  test("the launch's model clamps name the model asked for (B4)", () => {
    const tool = at(AGENT_TOOL_FILE), flow = at(WORKFLOW_FILE);
    const modelClamps = [...tool.split("\n"), ...flow.split("\n")].filter((l) => /clampSubagentChoice\(\{ model: \w+ \}/.test(l) && !l.includes("{ refuse: false })"));
    expect(modelClamps).toHaveLength(3);
    for (const l of modelClamps) expect(l).toContain("requested: ");
  });
  test("under CLAUDE_CODE_SUBAGENT_MODEL_FORCE only maxModel is skipped (m18)", () => {
    const flow = at(WORKFLOW_FILE), tool = at(AGENT_TOOL_FILE);
    expect(flow).not.toMatch(/CLAUDE_CODE_SUBAGENT_MODEL_FORCE \? \{ model: \w+, notes: \[\] \} : clampSubagentChoice/);
    expect(flow).toMatch(/clampSubagentChoice\(\{ model: \w+ \}, \{ maxModel: env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE \? undefined : meowCaps\.maxModel \}/);
    // the teammate's model is resolved and clamped whatever the env; only its cap waits on it
    const team = tool.slice(tool.indexOf("let meowTeamModelIn = "), tool.indexOf("let meowTeamDefinition = "));
    expect(team).not.toMatch(/^ *if \(!\(env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE/m);
    expect(team).toMatch(/clampSubagentChoice\(\{ model: meowTeamResolved \}, \{ maxModel: env\.CLAUDE_CODE_SUBAGENT_MODEL_FORCE [^\n]*\? undefined : meowTeamCaps\.maxModel \}/);
  });
  test("a teammate naming a registry model spawns on the id the clamp checked (ruling 90)", () => {
    const tool = at(AGENT_TOOL_FILE);
    const block = tool.slice(tool.indexOf("let meowTeamModelIn = "), tool.indexOf("let teammateResult = await spawnTeammate("));
    // an alias (gpt) would reach spawn-teammate's own allowlist check as "gpt" and fall back to the leader's model
    expect(block).toMatch(/\} else if \(meowTeamModelIn !== undefined && meowTeamModelIn !== "inherit" && foreignProviderOf\(meowTeamResolved\) !== null\) \{\n(?: *\/\/[^\n]*\n)* *meowTeamModel = meowTeamResolved;\n/);
    const spawn = tool.slice(tool.indexOf("let teammateResult = await spawnTeammate("));
    expect(spawn).toMatch(/^ *model: meowTeamModel,\n *modelSource: meowTeamShown !== undefined \? "tool" : /m);   // only a cap makes it a tool-given model
    expect(tool).toMatch(/^import \{ foreignProviderOf \} from "[^"]*meow-models\.js";$/m);
    // what the branch picks: the registry id for a named alias or id, nothing for an inherited or Claude teammate
    const branch = /\} else if \((meowTeamModelIn [^{]*)\) \{/.exec(block)[1];
    const picks = new Function("meowTeamModelIn", "meowTeamResolved", "foreignProviderOf", `return ${branch};`);
    expect(picks("gpt", "gpt-6.2-sol", foreignProviderOf)).toBe(true);
    expect(picks("gpt-6.2-sol", "gpt-6.2-sol", foreignProviderOf)).toBe(true);
    expect(picks(undefined, "gpt-6.2-sol", foreignProviderOf)).toBe(false);
    expect(picks("inherit", "gpt-6.2-sol", foreignProviderOf)).toBe(false);
    expect(picks("sonnet", "claude-sonnet-5-5", foreignProviderOf)).toBe(false);
  });
  test("a teammate's efforts are fitted to its resolved model (m11)", () => {
    const tool = at(AGENT_TOOL_FILE);
    const declared = /^( *)let meowTeamResolved = /m.exec(tool), modelIn = /^( *)let meowTeamModelIn = /m.exec(tool);
    expect(declared[1]).toBe(modelIn[1]);                                     // declared beside the teammate's model, not in a block
    expect((tool.match(/clampSubagentChoice\(\{ model: meowTeamResolved, effort: /g) ?? []).length).toBe(2);
  });
});

// Gemini's side of the same offering (Plan 2, Task 12): the gemini alias in the Agent tool's enum under
// spec section 12's conditions, the launch clamp's Google refusals and its allowed launch, a resumed
// Google agent, and the texts that name a provider's family.
suite("the offered gemini alias", () => {
  const removeLink = () => fs.rmSync(path.join(configDir, "providers", "google.json"), { force: true });
  const NEW_ROW = { ...GOOGLE_ROWS[0], id: "gemini-9-new", displayName: "Gemini 9 New" };
  const NO_GOOGLE = "Google models are not allowed for subagents; Subagent providers in /config allows them.";
  beforeEach(() => { seedGoogle(configDir); settingsStand({ subagentProviders: ["openai", "google"] }); _resetRegistry(); _resetForeign(); });
  afterEach(() => { cleanProviders(); setSubagentSettingsReader(null); _resetRegistry(); _resetForeign(); });

  test("Task 11 committed the facts these cases use", () => {           // a failure here is Task 11's, not this task's
    expect(FOREIGN_DOCS.some((d) => d.id === "gemini-4-neon" && d.provider === "google")).toBe(true);
    expect(registryEntry("gemini-4-neon").hasFacts).toBe(true);
  });
  test("gemini is offered only when Google was linked at start, google is allowed, and the target has facts", () => {
    const offered = (setup) => { _resetRegistry(); _resetForeign(); setup(); return agentModelEnum(); };
    // OpenAI is signed in too, so both aliases show, in FOREIGN_ALIASES' order
    expect(offered(() => { seedOpenAI(configDir); seedGoogle(configDir); settingsStand({ subagentProviders: ["openai", "google"] }); })).toEqual(["gpt", "gemini"]);
    expect(offered(() => { cleanProviders(); seedGoogle(configDir); settingsStand({ subagentProviders: ["openai", "google"] }); })).toEqual(["gemini"]);
    expect(offered(() => { cleanProviders(); seedOpenAI(configDir); seedGoogle(configDir, { linked: false }); settingsStand({ subagentProviders: ["openai", "google"] }); })).toEqual(["gpt"]);
    expect(offered(() => { cleanProviders(); seedOpenAI(configDir); seedGoogle(configDir); settingsStand({}); })).toEqual(["gpt"]);          // the default never adds google
    expect(offered(() => { cleanProviders(); seedGoogle(configDir); settingsStand({}); })).toEqual([]);
    expect(offered(() => { cleanProviders(); seedGoogle(configDir); settingsStand({ subagentProviders: ["openai"] }); })).toEqual([]);
    expect(offered(() => { cleanProviders(); seedGoogle(configDir, { rows: [NEW_ROW] }); settingsStand({ subagentProviders: ["google"] }); })).toEqual([]);   // no committed facts
    expect(offered(() => { cleanProviders(); seedGoogle(configDir, { rows: [] }); settingsStand({ subagentProviders: ["google"] }); })).toEqual([]);          // no target
    expect(agentModelParamText()).toBe(MODEL_PARAM_TEXT); expect(agentGuideText()).toBe(GUIDE_TEXT);
    _resetRegistry(); _resetForeign(); cleanProviders(); seedOpenAI(configDir); seedGoogle(configDir); settingsStand({ subagentProviders: ["openai", "google"] });
    expect(agentGuideText()).toMatch(/\n- \*\*gemini: Gemini 4 Neon \(Antigravity plan\)\.\*\* /);
    expect(offeredForeign().map(({ alias, provider, id }) => ({ alias, provider, id }))).toEqual([
      { alias: "gpt", provider: "openai", id: "gpt-6.2-sol" }, { alias: "gemini", provider: "google", id: "gemini-4-neon" }]);
  });
  test("a Gemini-only offering names Gemini and states no GPT rule; the vendor speaks in the third person", () => {
    const text = agentGuideText();
    expect(agentModelEnum()).toEqual(["gemini"]);
    expect(text).toContain(`a true fork: same messages and tools, cache reused, cheap. ${forkEffortGuide(["Gemini"])} Any other type or model gets a`);
    expect(forkEffortGuide(["Gemini"])).toBe("On Gemini a fork also keeps your effort, since another effort would re-send the whole conversation uncached.");
    expect(text).not.toMatch(/GPT/);
    expect(agentModelParamText()).not.toMatch(/GPT/);
    expect(text.split("\n").find((l) => l.startsWith("- **gemini:"))).not.toMatch(/\b[Oo]ur\b/);
    expect(text).not.toMatch(/[Ww]e(?:\W|$)/);
  });
  test("both providers offered: one sentence naming both families; GPT alone is unchanged", () => {
    seedOpenAI(configDir); _resetRegistry(); _resetForeign();
    expect(agentModelEnum()).toEqual(["gpt", "gemini"]);
    expect(forkEffortGuide(["GPT", "Gemini"])).toBe("On GPT and Gemini a fork also keeps your effort, since another effort would re-send the whole conversation uncached.");
    expect(agentGuideText()).toContain(`cheap. ${forkEffortGuide(["GPT", "Gemini"])} Any other`);
    expect((agentGuideText().match(/a fork also keeps your effort/g) ?? []).length).toBe(1);
    settingsStand({ subagentProviders: ["openai"] }); _resetForeign();
    expect(agentGuideText()).toContain(`cheap. ${forkEffortGuide(["GPT"])} Any other`);
    expect(agentGuideText()).not.toContain("Gemini");
  });
  test("forkEffortGuide: no family, no sentence; a Gemini fork keeps its parent's effort", () => {
    expect(forkEffortGuide([])).toBe("");
    expect(forkKeepsEffort("gemini-4-neon")).toBe(true); expect(forkKeepsEffort("gemini")).toBe(true);
  });
  test("modelFamily is null for a gemini id", () => {
    expect(modelFamily("gemini-4-neon")).toBeNull(); expect(modelFamily("gemini")).toBeNull();
  });
  test("clampSubagentChoice: Google's refusals", () => {
    settingsStand({ subagentProviders: ["openai"] });
    expect(() => clampSubagentChoice({ model: "gemini-4-neon" })).toThrow(new SubagentRefusal(NO_GOOGLE));
    settingsStand({ subagentProviders: ["google"] }); removeLink();
    expect(() => clampSubagentChoice({ model: "gemini-4-neon" })).toThrow("Gemini models need `/gemini login`");
    seedGoogle(configDir, { rows: [...GOOGLE_ROWS, NEW_ROW] }); _resetRegistry();
    expect(() => clampSubagentChoice({ model: "gemini-9-new" })).toThrow("Gemini 9 New has no committed docs facts yet, so subagents can't use it.");
    expect(() => clampSubagentChoice({ model: "gemini-9-new" }, {}, { inherited: true })).not.toThrow();      // controller ruling 12
  });
  test("a linked, allowed gemini launch is not refused", () => {               // Review Focus 4
    settingsStand({ subagentProviders: ["google"] });
    expect(() => clampSubagentChoice({ model: "gemini", effort: "high" })).not.toThrow();
    expect(clampSubagentChoice({ model: "gemini-4-neon", effort: "high" })).toEqual({ model: "gemini-4-neon", effort: "high", notes: [] });
    // a registry id isn't capped by maxModel
    expect(clampSubagentChoice({ model: "gemini-4-neon" }, { maxModel: "haiku" })).toEqual({ model: "gemini-4-neon", effort: undefined, notes: [] });
  });
  test("effort fits Gemini's levels", () => {
    settingsStand({ subagentProviders: ["google"] });
    expect(clampSubagentChoice({ model: "gemini-4-neon", effort: "max" }).effort).toBe("xhigh");
    expect(clampSubagentChoice({ model: "gemini-4-carbon", effort: "xhigh" })).toEqual({ model: "gemini-4-carbon", effort: "high", notes: ["effort xhigh is not one of Gemini 4 Carbon's levels"] });
  });
  test("runRefusal: a run that names a gemini id with no committed facts is refused, and an inherited one is not", () => {
    seedGoogle(configDir, { rows: [...GOOGLE_ROWS, NEW_ROW] }); _resetRegistry(); settingsStand({ subagentProviders: ["google"] });
    const NO_FACTS = "Gemini 9 New has no committed docs facts yet, so subagents can't use it.";
    expect(runRefusal("gemini-9-new", { asked: ["gemini-9-new", undefined] })).toBe(NO_FACTS);
    expect(runRefusal("gemini-9-new", { asked: [undefined, "gemini-9-new"] })).toBe(NO_FACTS);
    expect(runRefusal("gemini-9-new", { asked: ["inherit", undefined] })).toBeNull();
    expect(runRefusal("gemini-9-new")).toBeNull();                                               // no `asked`: a resume
    expect(runRefusal("gemini-4-neon", { asked: ["gemini-4-neon"] })).toBeNull();
    settingsStand({ subagentProviders: ["openai"] });
    expect(runRefusal("gemini-4-neon", { asked: ["gemini-4-neon"] })).toBe(NO_GOOGLE);
    expect(runRefusal("gemini-4-neon", { switches: [["opus", "gemini-4-neon"]] })).toBe("opus is not one of the allowed models, and a subagent does not switch to Gemini 4 Neon in its place; name an allowed model.");
  });

  // Ruling 133 (final review C1) and ruling 135 (I2): Subagent providers holds back a run that
  // inherits the session's own main model (a fork, /btw, /fork, /subtask, an observer, a model-less
  // forked skill, an inheriting launch, a resume) only once the owner saved a list. Left unset, a
  // Gemini main's own runs go on; a run whose provider is not the main model's (a Gemini agent
  // resumed after /model to Claude) is refused as before. An explicit choice of gemini stays refused
  // by default, and the offering is unchanged.
  test("ruling 133: an unset list leaves an inheriting run on Gemini free; a saved one, [] included, refuses it", () => {
    settingsStand({});
    for (const asked of [undefined, [], [undefined, undefined], ["inherit", undefined], [undefined, "inherit"]]) expect(runRefusal("gemini-4-neon", { asked, main: "gemini-4-neon" }), JSON.stringify(asked)).toBeNull();
    expect(() => clampSubagentChoice({ model: "gemini-4-neon" }, {}, { inherited: true })).not.toThrow();
    // an explicit choice, the run's or its definition's, stays refused by default
    expect(runRefusal("gemini-4-neon", { asked: ["gemini"] })).toBe(NO_GOOGLE);
    expect(runRefusal("gemini-4-neon", { asked: [undefined, "gemini-4-neon"] })).toBe(NO_GOOGLE);
    expect(() => clampSubagentChoice({ model: "gemini-4-neon" }, {}, { requested: "gemini" })).toThrow(new SubagentRefusal(NO_GOOGLE));
    // the other checks still hold for an inheriting run
    expect(runRefusal("gemini-4-neon", { allowed: false, main: "gemini-4-neon" })).toBe("Gemini 4 Neon is not allowed by this session's model settings (availableModels or a managed policy); name another model.");
    // a saved list, none included, refuses it as ruling 111 had it
    for (const saved of [[], ["openai"]]) {
      settingsStand({ subagentProviders: saved });
      expect(runRefusal("gemini-4-neon"), JSON.stringify(saved)).toBe(NO_GOOGLE);
      expect(runRefusal("gemini-4-neon", { asked: ["inherit", undefined] }), JSON.stringify(saved)).toBe(NO_GOOGLE);
      expect(() => clampSubagentChoice({ model: "gemini-4-neon" }, {}, { inherited: true }), JSON.stringify(saved)).toThrow(new SubagentRefusal(NO_GOOGLE));
    }
    // a hand-edited list with an unknown item is still a saved list (ruling 135, m3)
    settingsStand({ subagentProviders: ["gemini"] });
    expect(runRefusal("gemini-4-neon", { main: "gemini-4-neon" })).toBe(NO_GOOGLE);
    // settings that can't be read are not an unset list
    settingsStand(() => { throw new Error("config not readable yet"); });
    expect(runRefusal("gemini-4-neon", { main: "gemini-4-neon" })).toBe(NO_GOOGLE);
    // gemini stays out of the offering (decision 3)
    settingsStand({}); _resetForeign();
    expect(agentModelEnum()).toEqual([]); expect(agentGuideText()).toBe(GUIDE_TEXT);
    // signed out now: the sign-in check still refuses it
    removeLink(); _resetRegistry();
    expect(runRefusal("gemini-4-neon", { main: "gemini-4-neon" })).toContain("Gemini models need `/gemini login`");
  });
  test("ruling 135: an inheriting run is free of an unset list only on the session's own main model's provider", () => {
    settingsStand({});
    // the main model's provider: another Gemini id, or the alias, is the same provider
    for (const main of ["gemini-4-neon", "gemini-4-carbon", "gemini"]) {
      expect(runRefusal("gemini-4-neon", { main }), main).toBeNull();                                 // a resume, a teammate's turn
      expect(runRefusal("gemini-4-neon", { asked: [undefined, "inherit"], main }), main).toBeNull();   // a fork
    }
    // a main model of ours (after /model to Claude), none known, or junk: refused as before
    for (const main of ["claude-opus-5-5", "opus", undefined, null, "", 7]) {
      expect(runRefusal("gemini-4-neon", { main }), String(main)).toBe(NO_GOOGLE);
      expect(runRefusal("gemini-4-neon", { asked: ["inherit", undefined], main }), String(main)).toBe(NO_GOOGLE);
    }
    // the clamp path has no main model: every run it clamps then starts through the run check
    expect(() => clampSubagentChoice({ model: "gemini-4-neon" }, {}, { inherited: true })).not.toThrow();
    // a saved list holds whatever the main model is
    settingsStand({ subagentProviders: ["google"] });
    expect(runRefusal("gemini-4-neon", { main: "claude-opus-5-5" })).toBeNull();
    settingsStand({ subagentProviders: [] });
    expect(runRefusal("gemini-4-neon", { main: "gemini-4-neon" })).toBe(NO_GOOGLE);
  });
  // Ruling 135 (I1): an env subagent model is a choice only where upstream's resolution used it:
  // CLAUDE_CODE_SUBAGENT_MODEL when the run names no model, its definition included (a fork's
  // definition says inherit), or under CLAUDE_CODE_SUBAGENT_MODEL_FORCE; the workflow variable in a
  // workflow run only; and only an env model of the run's own provider. The launch clamps get the
  // env model in `requested` (patches 52 and 59), so their path has no env rule.
  test("ruling 135: an env subagent model is a choice only where upstream used it", () => {
    settingsStand({});
    const MAIN = "gemini-4-neon";
    const ENV = ["CLAUDE_CODE_SUBAGENT_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL"];
    const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
    const set = (vars) => { for (const k of ENV) delete process.env[k]; Object.assign(process.env, vars); };
    try {
      // an env model of ours never touches a Gemini main's fork, nor a run that names nothing
      set({ CLAUDE_CODE_SUBAGENT_MODEL: "sonnet" });
      for (const asked of [["inherit", "inherit"], [undefined, "inherit"], [undefined, undefined], []]) expect(runRefusal(MAIN, { asked, main: MAIN }), JSON.stringify(asked)).toBeNull();
      // a gemini env model is a choice for a run that names nothing, refused while the list is unset
      set({ CLAUDE_CODE_SUBAGENT_MODEL: "gemini-4-neon" });
      for (const asked of [[undefined, undefined], [], [null, " "]]) expect(runRefusal(MAIN, { asked, main: MAIN }), JSON.stringify(asked)).toBe(NO_GOOGLE);
      // but not for a fork, whose definition says inherit: upstream never reads the env there
      expect(runRefusal(MAIN, { asked: [undefined, "inherit"], main: MAIN })).toBeNull();
      expect(runRefusal(MAIN, { asked: ["inherit", undefined], main: MAIN })).toBeNull();
      // nor for a resume or a teammate's turn (no `asked`): its model was settled where it started
      expect(runRefusal(MAIN, { main: MAIN })).toBeNull();
      // under the force env the env model wins over the definition's inherit
      set({ CLAUDE_CODE_SUBAGENT_MODEL: "gemini-4-neon", CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1" });
      expect(runRefusal(MAIN, { asked: [undefined, "inherit"], main: MAIN })).toBe(NO_GOOGLE);
      // the workflow variable counts in a workflow run only
      set({ CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: "gemini-4-neon" });
      for (const asked of [[undefined, "inherit"], [undefined, undefined]]) {
        expect(runRefusal(MAIN, { asked, main: MAIN }), JSON.stringify(asked)).toBeNull();
        expect(runRefusal(MAIN, { asked, main: MAIN, inWorkflowRun: true }), JSON.stringify(asked)).toBe(NO_GOOGLE);
      }
      set({ CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: "inherit" });
      expect(runRefusal(MAIN, { asked: [undefined, undefined], main: MAIN, inWorkflowRun: true })).toBeNull();
      // the clamp path reads no env: the patches pass the env model as `requested`
      set({ CLAUDE_CODE_SUBAGENT_MODEL: "gemini-4-neon" });
      expect(() => clampSubagentChoice({ model: MAIN }, {}, { inherited: true })).not.toThrow();
      expect(() => clampSubagentChoice({ model: MAIN }, {}, { inherited: false, requested: "gemini-4-neon" })).toThrow(new SubagentRefusal(NO_GOOGLE));
      // a saved list holds whatever the env says
      settingsStand({ subagentProviders: ["google"] });
      expect(runRefusal(MAIN, { asked: [undefined, undefined], main: MAIN })).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  // m18: a resumed Google agent, on the generic code of rulings 93 and 105-108
  describe("a resumed Google agent", () => {
    const NOT_LISTED = (id) => `${id} is not on your Antigravity plan's model list; /gemini models shows the models you can use.`;
    const sidecar = (model) => JSON.parse(JSON.stringify({ agentType: "general-purpose", model: "gemini", ...modelRecord(model) }));
    const newProcess = (rows) => { seedGoogle(configDir, { rows }); _resetRegistry(); _resetForeign(); };
    test("the record names the id and the provider", () => {
      expect(modelRecord("gemini-4-neon")).toEqual({ meowModel: { id: "gemini-4-neon", provider: "google" } });
      expect(modelRecord("gemini")).toEqual({});
    });
    test("it pins the recorded id while listed, and refuses it once unlisted", () => {
      const saved = sidecar("gemini-4-neon");
      newProcess([GOOGLE_ROWS[1], GOOGLE_ROWS[0]]);                           // the alias now resolves to gemini-4-carbon
      expect(registryEntry("gemini").id).toBe("gemini-4-carbon");
      expect(resumedModel(saved)).toEqual({ provider: "google", model: "gemini-4-neon" });
      newProcess([GOOGLE_ROWS[1]]);
      expect(resumedModel(saved)).toEqual({ provider: "google", refuse: NOT_LISTED("gemini-4-neon") });
      newProcess(GOOGLE_ROWS);
      expect(resumedModel(saved)).toEqual({ provider: "google", model: "gemini-4-neon" });
    });
    test("it never crosses provider", () => {
      const CROSS = (ran, now) => `it ran on ${ran} and would now run on ${now}, a model of another provider; a resumed agent never switches provider, so start a new agent instead`;
      const gem = sidecar("gemini-4-neon"), ours = sidecar("claude-opus-5-5");
      expect(resumeChange(gem, "gemini-4-neon")).toBeNull();
      expect(resumeChange(gem, "claude-opus-5-5")).toEqual({ kind: "provider", message: CROSS("gemini-4-neon", "claude-opus-5-5") });
      expect(resumeChange(gem, "gpt-6.2-sol")?.kind).toBe("provider");
      expect(resumeChange(ours, "gemini-4-neon")).toEqual({ kind: "provider", message: CROSS("claude-opus-5-5", "gemini-4-neon") });
      expect(resumeChange(gem, "gemini-4-carbon")?.kind).toBe("model");
    });
  });
});
