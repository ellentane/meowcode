// The model and effort text of a subagent's footer row (meow-subagent-footer.js). A registry id
// shows the registry's display name, so this reads the OpenAI store (a temp one).
import { configDir, seedOpenAI, cleanProviders } from "./support/openai-env.js";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-subagent-footer.js`);
const suite = present ? describe : describe.skip;
const { footerModelEffort, withEffort, effortIconOf } = present ? await import(`${SRC}/meow-subagent-footer.js`) : {};
const { _resetRegistry } = present ? await import(`${SRC}/meow-models.js`) : {};

suite("footerModelEffort", () => {
  test("display name, icon and level", () => {
    expect(footerModelEffort({ model: "claude-opus-5-5", effort: "medium", displayName: "Opus 5.5", icon: "◐" })).toBe("Opus 5.5 ◐ medium");
  });
  test("no effort shows the model only", () => {
    expect(footerModelEffort({ model: "claude-opus-5-5", effort: undefined, displayName: "Opus 5.5", icon: "●" })).toBe("Opus 5.5");
  });
  test("an alias without a display name is capitalised", () => {
    expect(footerModelEffort({ model: "sonnet", effort: "low", displayName: "unknown model", icon: "○" })).toBe("Sonnet ○ low");
    expect(footerModelEffort({ model: "sonnet", effort: undefined, displayName: "sonnet", icon: "" })).toBe("Sonnet");
    expect(footerModelEffort({ model: "haiku", effort: undefined, displayName: undefined, icon: "" })).toBe("Haiku");
  });
  test("a registry id shows its display name", () => {
    seedOpenAI(configDir); _resetRegistry();
    try {
      expect(footerModelEffort({ model: "gpt-6.2-sol", effort: "medium", displayName: "gpt-6.2-sol", icon: "o" })).toBe("GPT-6.2-Sol o medium");
      expect(footerModelEffort({ model: "gpt", effort: undefined, displayName: "unknown model", icon: "" })).toBe("GPT-6.2-Sol");
    } finally { cleanProviders(); _resetRegistry(); }
  });
  test("no model shows nothing", () => {
    expect(footerModelEffort({ model: undefined, effort: "high", displayName: "x", icon: "●" })).toBe("");
  });
});

suite("workflow agent rows", () => {
  const glyphs = { CIRCLE: "○", LEFT_HALF_CIRCLE: "◐", BLACK_CIRCLE: "●", FISHEYE: "◉" };
  test("the effort follows the model text", () => {
    expect(withEffort("Haiku 5.5", "xhigh", "◉")).toBe("Haiku 5.5 ◉ xhigh");
    expect(withEffort("", "low", "○")).toBe("○ low");
  });
  test("no effort leaves the text alone", () => {
    expect(withEffort("Haiku 5.5", undefined, "")).toBe("Haiku 5.5");
    expect(withEffort("Haiku 5.5", "", "")).toBe("Haiku 5.5");
  });
  test("icons by level, as the main screen picks them", () => {
    expect(["low", "medium", "high", "xhigh"].map((e) => effortIconOf(e, glyphs))).toEqual(["○", "◐", "●", "◉"]);
    expect(effortIconOf("odd", glyphs)).toBe("●");
  });
});
