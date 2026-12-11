// The /model picker's provider tabs (meow-picker-tabs.js, patch 89): which tab a row belongs to,
// the tabs a picker shows and their labels, one tab's rows, the tab it opens on, and where Tab and
// Shift+Tab go. Pure, so it needs no tree; the registry answers from a temp config dir with the
// fake provider on (provider-env.js), and gpt-* and gemini-* ids are their providers' by prefix.
import "./support/provider-env.js";
import { describe, expect, test } from "bun:test";
import {
  UPSTREAM_TAB, pickerTabKey, pickerTabView, pickerTabs, rowsOfTab, shownTab, stepTab, tabKeyStep, tabLabel, tabOfValue,
} from "../customize/added/src/meow-picker-tabs.js";

const row = (value, more = {}) => ({ value, label: String(value), description: "", ...more });
// upstream's rows as the picker builds them: the default row, aliases, a disabled row last
const UPSTREAM = [row("__NO_PREFERENCE__"), row("opus"), row("fable"), row("sonnet"), row("haiku")];
const DISABLED = row("claude-opus-4-1", { disabled: true });
// the rows patch 80 adds, Google's listed first here to show the tab order doesn't follow them
const GEMINI = [row("gemini-4-neon"), row("gemini-4-carbon")];
const GPT = [row("gpt-6.2-sol"), row("gpt-6-luna")];
const MIXED = [...UPSTREAM, ...GEMINI, ...GPT, DISABLED];
const ids = (tabs) => tabs.map((t) => t.id);
const values = (rows) => rows.map((r) => r.value);

describe("the tab of a row", () => {
  test("upstream's own values, and anything that is not a string, are upstream's", () => {
    for (const v of ["__NO_PREFERENCE__", "__MORE_MODELS__", "opus", "sonnet[1m]", "claude-opus-5-5", "opusplan", null, undefined, 42]) expect(tabOfValue(v)).toBe(UPSTREAM_TAB);
  });
  test("a registry id or alias is its provider's", () => {
    expect(["gpt-6.2-sol", "GPT-6-Luna", "gpt", "gpt[1m]"].map(tabOfValue)).toEqual(["openai", "openai", "openai", "openai"]);
    expect(["gemini-4-neon", "gemini"].map(tabOfValue)).toEqual(["google", "google"]);
    expect(tabOfValue("fake-sol")).toBe("fake");
  });
  test("the labels: the upstream family, ChatGPT, Gemini, and any other provider's registry name", () => {
    expect(tabLabel(UPSTREAM_TAB)).toBe("Claude");
    expect([tabLabel("openai"), tabLabel("google"), tabLabel("fake")]).toEqual(["ChatGPT", "Gemini", "Fake provider"]);
    expect(tabLabel("nobody")).toBe("nobody");
  });
});

describe("the tabs and their rows", () => {
  test("upstream's rows alone give one tab, and the rows come back as the same array", () => {
    const rows = [...UPSTREAM, DISABLED];
    expect(pickerTabs(rows)).toEqual([{ id: UPSTREAM_TAB, label: "Claude" }]);
    expect(rowsOfTab(rows, UPSTREAM_TAB)).toBe(rows);
    expect(rowsOfTab(rows, "openai")).toBe(rows);
    const view = pickerTabView(rows, null, "opus");
    expect(view.rows).toBe(rows);
    expect(view.tab).toBe(UPSTREAM_TAB);
  });
  test("upstream's tab first, then ChatGPT's, then Gemini's, whatever order the rows come in", () => {
    expect(pickerTabs(MIXED)).toEqual([{ id: UPSTREAM_TAB, label: "Claude" }, { id: "openai", label: "ChatGPT" }, { id: "google", label: "Gemini" }]);
    expect(ids(pickerTabs([...UPSTREAM, row("fake-sol"), ...GEMINI]))).toEqual([UPSTREAM_TAB, "google", "fake"]);
  });
  test("only the providers with rows get a tab; upstream's is there even with none of its own", () => {
    expect(ids(pickerTabs([...UPSTREAM, ...GEMINI]))).toEqual([UPSTREAM_TAB, "google"]);
    expect(ids(pickerTabs([...GPT]))).toEqual([UPSTREAM_TAB, "openai"]);
  });
  test("each tab's rows keep upstream's order, disabled rows included, and the same rows give the same array", () => {
    expect(values(rowsOfTab(MIXED, UPSTREAM_TAB))).toEqual([...values(UPSTREAM), DISABLED.value]);
    expect(values(rowsOfTab(MIXED, "openai"))).toEqual(values(GPT));
    expect(values(rowsOfTab(MIXED, "google"))).toEqual(values(GEMINI));
    expect(rowsOfTab(MIXED, "openai")).toBe(rowsOfTab(MIXED, "openai"));
    expect(rowsOfTab(MIXED, "nobody")).toEqual([]);
  });
  test("a current-model row upstream adds for a registry id goes to its provider's tab", () => {
    const rows = [...UPSTREAM, row("gpt-6-luna", { description: "Current model" }), row("gpt-6.2-sol")];
    expect(values(rowsOfTab(rows, "openai"))).toEqual(["gpt-6-luna", "gpt-6.2-sol"]);
  });
});

describe("the tab shown", () => {
  const tabs = pickerTabs(MIXED);
  test("opens on the tab of the session's current model", () => {
    expect(shownTab(tabs, null, "gpt-6-luna")).toBe("openai");
    expect(shownTab(tabs, null, "gemini-4-carbon")).toBe("google");
    expect(shownTab(tabs, null, "sonnet")).toBe(UPSTREAM_TAB);
    expect(shownTab(tabs, null, "__NO_PREFERENCE__")).toBe(UPSTREAM_TAB);
    expect(pickerTabView(MIXED, null, "gemini-4-neon")).toEqual({ tabs, tab: "google", rows: rowsOfTab(MIXED, "google") });
  });
  test("a current model whose provider has no tab opens upstream's", () => {
    expect(shownTab(pickerTabs([...UPSTREAM, ...GPT]), null, "gemini-4-neon")).toBe(UPSTREAM_TAB);
  });
  test("a tab chosen with Tab stays while it has rows, and gives way to the current model's when it has none", () => {
    expect(shownTab(tabs, "google", "gpt-6-luna")).toBe("google");
    expect(shownTab(pickerTabs([...UPSTREAM, ...GPT]), "google", "gpt-6-luna")).toBe("openai");
  });
});

describe("Tab and Shift+Tab", () => {
  const tabs = pickerTabs(MIXED);
  const key = (name, mods = {}) => ({ name, ctrl: false, meta: false, shift: false, defaultPrevented: false, ...mods });
  test("step forward and back, wrapping round", () => {
    expect(stepTab(tabs, UPSTREAM_TAB, 1)).toBe("openai");
    expect(stepTab(tabs, "openai", 1)).toBe("google");
    expect(stepTab(tabs, "google", 1)).toBe(UPSTREAM_TAB);
    expect(stepTab(tabs, UPSTREAM_TAB, -1)).toBe("google");
    expect(stepTab(tabs, "google", -1)).toBe("openai");
    expect(stepTab(tabs, "gone", 1)).toBe("openai"); // a tab no longer there counts as the first
  });
  test("Tab is +1, Shift+Tab -1, anything else (Ctrl+Tab, Meta+Tab included) 0", () => {
    expect(tabKeyStep(key("tab"))).toBe(1);
    expect(tabKeyStep(key("tab", { shift: true }))).toBe(-1);
    expect([key("tab", { ctrl: true }), key("tab", { meta: true }), key("down"), key("right"), key("return"), null, undefined].map(tabKeyStep)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });
  test("the picker takes Tab while it has tabs, also once upstream's list has marked it handled", () => {
    const view = pickerTabView(MIXED, null, "opus");
    expect(pickerTabKey(view, key("tab"))).toBe("openai");
    expect(pickerTabKey(view, key("tab", { shift: true }))).toBe("google");
    expect(pickerTabKey(view, key("tab", { defaultPrevented: true }))).toBe("openai");
    expect(pickerTabKey(view, key("down"))).toBeNull();
    expect(pickerTabKey(pickerTabView([...UPSTREAM], null, "opus"), key("tab"))).toBeNull();
    expect(pickerTabKey(null, key("tab"))).toBeNull();
  });
});
