// The subagent guide module (meow-subagent-guide.js): the model lineup, the clamp that applies the
// user's caps, the per-model paragraphs, the guide text and the launch line.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with this module is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-subagent-guide.js`);
const suite = present ? describe : describe.skip;
const guide = present ? await import(`${SRC}/meow-subagent-guide.js`) : {};
const { EFFORTS, MODELS, modelFamily, isEffortChoice, clampSubagentChoice, paragraphsFor, promptWithParagraphs, directiveWithParagraphs, launchRecord, resumeParagraphs, GUIDE_TEXT, MODEL_EFFORT_GUIDE_TEXT, MODEL_PARAM_TEXT, EFFORT_PARAM_TEXT, launchLine, currentMeasured, modelEntry, modelsSection, modelParamText } = guide;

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
