// The subagent settings reader (meow-subagent-settings.js): how a raw global config becomes the
// caps, the prompt check mode and the routing flag, and what junk falls back to.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-subagent-settings.js`);
const suite = present ? describe : describe.skip;
const { normalizeSubagentSettings } = present ? await import(`${SRC}/meow-subagent-settings.js`) : {};

const DEFAULTS = { maxModel: null, maxEffort: null, promptCheck: "on", selfRouting: false };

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
    expect(normalizeSubagentSettings({ subagentSelfRouting: true }).selfRouting).toBe(true);
    expect(normalizeSubagentSettings({ subagentSelfRouting: false }).selfRouting).toBe(false);
    expect(normalizeSubagentSettings({ subagentMaxModel: null, subagentMaxEffort: null })).toEqual(DEFAULTS);
  });
  test("junk falls back to the defaults", () => {
    const junk = normalizeSubagentSettings({ subagentMaxModel: "gpt", subagentMaxEffort: 3, subagentPromptCheck: "maybe", subagentSelfRouting: "yes" });
    expect(junk).toEqual(DEFAULTS);
    expect(normalizeSubagentSettings({ subagentMaxModel: {}, subagentPromptCheck: 1, subagentSelfRouting: 1 })).toEqual(DEFAULTS);
  });
  test("max is not a cap for effort", () => {
    expect(normalizeSubagentSettings({ subagentMaxEffort: "max" }).maxEffort).toBeNull();
  });
});
