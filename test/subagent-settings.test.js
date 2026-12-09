// The subagent settings reader (meow-subagent-settings.js): how a raw global config becomes the
// caps, the prompt check mode, the effort router's settings, and what junk falls back to.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-subagent-settings.js`);
const suite = present ? describe : describe.skip;
const { normalizeSubagentSettings, SUBAGENT_PROVIDER_CHOICES, FOREIGN_AUTO_MODE_CHOICES, subagentProvidersValue, subagentProvidersChoice } = present ? await import(`${SRC}/meow-subagent-settings.js`) : {};

const DEFAULTS = {
  maxModel: null, maxEffort: null, promptCheck: "on",
  routerMode: "off", routerModel: "haiku-high", routerTiming: "points", routerRows: true,
  routerBudget: 20, routerAuditBudget: 5, routerAuditModel: "opus-medium",
  subagentProviders: null, foreignClassifierModel: "haiku", foreignAutoMode: "yolo", gptDefault: null, geminiDefault: null,
};

suite("subagent settings", () => {
  test("defaults for an empty or missing config", () => {
    expect(normalizeSubagentSettings({})).toEqual(DEFAULTS);
    expect(normalizeSubagentSettings(undefined)).toEqual(DEFAULTS);
    expect(normalizeSubagentSettings(null)).toEqual(DEFAULTS);
  });
  test("every valid value is kept", () => {
    for (const m of ["haiku", "sonnet", "opus", "fable"]) expect(normalizeSubagentSettings({ subagentMaxModel: m }).maxModel).toBe(m);
    for (const e of ["low", "medium", "high", "xhigh"]) expect(normalizeSubagentSettings({ subagentMaxEffort: e }).maxEffort).toBe(e);
    for (const p of ["on", "warn", "off"]) expect(normalizeSubagentSettings({ subagentPromptCheck: p }).promptCheck).toBe(p);
    expect(normalizeSubagentSettings({ subagentMaxModel: null, subagentMaxEffort: null })).toEqual(DEFAULTS);
  });
  test("junk falls back to the defaults", () => {
    const junk = normalizeSubagentSettings({ subagentMaxModel: "gpt", subagentMaxEffort: 3, subagentPromptCheck: "maybe" });
    expect(junk).toEqual(DEFAULTS);
    expect(normalizeSubagentSettings({ subagentMaxModel: {}, subagentPromptCheck: 1 })).toEqual(DEFAULTS);
  });
  test("subagentProviders keeps known providers in order and drops junk", () => {
    expect(normalizeSubagentSettings({ subagentProviders: ["google", "openai", "openai"] }).subagentProviders).toEqual(["openai", "google"]);
    expect(normalizeSubagentSettings({ subagentProviders: [] }).subagentProviders).toEqual([]);
    for (const v of [undefined, "openai", null, {}]) expect(normalizeSubagentSettings({ subagentProviders: v }).subagentProviders).toBeNull();
    // ruling 135 (m3): any array is a saved list (ruling 133), so one with an unknown item, hand-edited,
    // is saved as none rather than read as unset; /config shows it as none
    for (const v of [["anthropic"], ["gemini"], ["openai", 3], ["google", "gpt"]]) {
      expect(normalizeSubagentSettings({ subagentProviders: v }).subagentProviders, JSON.stringify(v)).toEqual([]);
      expect(subagentProvidersChoice(v), JSON.stringify(v)).toBe("none");
    }
  });
  test("the /config choices map both ways", () => {
    expect(SUBAGENT_PROVIDER_CHOICES).toEqual(["default", "none", "openai", "google", "openai + google"]);
    for (const [choice, value] of [["default", null], ["none", []], ["openai", ["openai"]], ["google", ["google"]], ["openai + google", ["openai", "google"]]]) {
      expect(subagentProvidersValue(choice)).toEqual(value); expect(subagentProvidersChoice(value)).toBe(choice);
    }
    expect(subagentProvidersChoice(["google", "openai"])).toBe("openai + google");
  });
  test("foreignAutoMode keeps yolo and classifier, anything else is yolo", () => {
    expect(FOREIGN_AUTO_MODE_CHOICES).toEqual(["yolo", "classifier"]);
    expect(normalizeSubagentSettings({}).foreignAutoMode).toBe("yolo");
    for (const m of ["yolo", "classifier"]) expect(normalizeSubagentSettings({ foreignAutoMode: m }).foreignAutoMode).toBe(m);
    for (const m of ["Classifier", "auto", "", 1, null, true, {}]) expect(normalizeSubagentSettings({ foreignAutoMode: m }).foreignAutoMode).toBe("yolo");
  });
  test("patch 57 spells the same choice lists", () => {
    const patch = fs.readFileSync(new URL("../customize/patches/57-subagent-config.js", import.meta.url), "utf8");
    expect(patch).toContain(`const SUBAGENT_PROVIDER_CHOICES = ${JSON.stringify(SUBAGENT_PROVIDER_CHOICES).replace(/,/g, ", ")};`);
    expect(patch).toContain(`const FOREIGN_AUTO_MODE_CHOICES = ${JSON.stringify(FOREIGN_AUTO_MODE_CHOICES).replace(/,/g, ", ")};`);
  });
  test("foreignClassifierModel keeps Claude choices and drops anything else", () => {
    for (const m of ["haiku", "sonnet", "opus", "fable", "claude-haiku-5-5"]) expect(normalizeSubagentSettings({ foreignClassifierModel: m }).foreignClassifierModel).toBe(m);
    for (const m of ["gpt-6.1-sol", "fake-sol", "gpt", 3, "Haiku!"]) expect(normalizeSubagentSettings({ foreignClassifierModel: m }).foreignClassifierModel).toBe("haiku");
  });
  test("gptDefault keeps a model id and drops junk", () => {
    expect(normalizeSubagentSettings({ gptDefault: " GPT-6.1-Sol " }).gptDefault).toBe("gpt-6.1-sol");
    for (const v of [3, "", "gpt 6", "../x", null]) expect(normalizeSubagentSettings({ gptDefault: v }).gptDefault).toBeNull();
  });
  test("geminiDefault keeps a model id and drops junk", () => {
    expect(normalizeSubagentSettings({ geminiDefault: " Gemini-4-Carbon " }).geminiDefault).toBe("gemini-4-carbon");
    for (const v of [3, "", "gemini 4", "../x", null]) expect(normalizeSubagentSettings({ geminiDefault: v }).geminiDefault).toBeNull();
    expect(normalizeSubagentSettings({ geminiDefault: "gemini-4-neon", gptDefault: "gpt-6-luna" })).toMatchObject({ geminiDefault: "gemini-4-neon", gptDefault: "gpt-6-luna" });
  });
  test("max is not a cap for effort", () => {
    expect(normalizeSubagentSettings({ subagentMaxEffort: "max" }).maxEffort).toBeNull();
  });
  test("router defaults", () => {
    const s = normalizeSubagentSettings({});
    expect(s.routerMode).toBe("off");
    expect(s.routerModel).toBe("haiku-high");
    expect(s.routerTiming).toBe("points");
    expect(s.routerRows).toBe(true);
    expect(s.routerBudget).toBe(20);
    expect(s.routerAuditBudget).toBe(5);
    expect(s.routerAuditModel).toBe("opus-medium");
    expect("selfRouting" in s).toBe(false);
    for (const m of ["off", "shadow", "on"]) expect(normalizeSubagentSettings({ routerMode: m }).routerMode).toBe(m);
    for (const m of ["haiku-low", "haiku-medium", "haiku-high", "sonnet-low", "sonnet-medium"]) expect(normalizeSubagentSettings({ routerModel: m }).routerModel).toBe(m);
    for (const t of ["step", "points"]) expect(normalizeSubagentSettings({ routerTiming: t }).routerTiming).toBe(t);
    expect(normalizeSubagentSettings({ routerRows: false }).routerRows).toBe(false);
    expect(normalizeSubagentSettings({ routerRows: true }).routerRows).toBe(true);
    expect(normalizeSubagentSettings({ routerBudget: 0, routerAuditBudget: 12.5 })).toMatchObject({ routerBudget: 0, routerAuditBudget: 12.5 });
    for (const m of ["opus-medium", "opus-high", "sonnet-medium"]) expect(normalizeSubagentSettings({ routerAuditModel: m }).routerAuditModel).toBe(m);
  });
  test("invalid values fall back", () => {
    const junk = {
      routerMode: "maybe", routerModel: "gpt-medium", routerTiming: "turn", routerRows: "yes",
      routerBudget: -1, routerAuditBudget: "5", routerAuditModel: "haiku-medium",
    };
    expect(normalizeSubagentSettings(junk)).toEqual(DEFAULTS);
    for (const b of [NaN, Infinity, -Infinity, null, {}, "20", -0.01]) {
      expect(normalizeSubagentSettings({ routerBudget: b }).routerBudget).toBe(20);
      expect(normalizeSubagentSettings({ routerAuditBudget: b }).routerAuditBudget).toBe(5);
    }
    expect(normalizeSubagentSettings({ routerMode: true, routerModel: {}, routerTiming: 1, routerAuditModel: null })).toEqual(DEFAULTS);
    expect(normalizeSubagentSettings({ routerRows: "off" }).routerRows).toBe(false);
  });
  test("self-routing on migrates to shadow, and an explicit routerMode wins", () => {
    expect(normalizeSubagentSettings({ subagentSelfRouting: true }).routerMode).toBe("shadow");
    expect(normalizeSubagentSettings({ subagentSelfRouting: false }).routerMode).toBe("off");
    expect(normalizeSubagentSettings({ subagentSelfRouting: "yes" }).routerMode).toBe("off");
    for (const m of ["off", "shadow", "on"]) expect(normalizeSubagentSettings({ subagentSelfRouting: true, routerMode: m }).routerMode).toBe(m);
    expect(normalizeSubagentSettings({ subagentSelfRouting: true, routerMode: "junk" }).routerMode).toBe("shadow");
    expect("selfRouting" in normalizeSubagentSettings({ subagentSelfRouting: true })).toBe(false);
  });
});
