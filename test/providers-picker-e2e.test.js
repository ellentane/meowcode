import "./support/openai-env.js";
// The /model picker's provider tabs (patch 89) in the built binary, driven under a pty
// (test/support/pty-tui.js): with ChatGPT and Gemini signed in (the fake sign-ins and model
// lists the provider e2e tests seed), the picker draws a strip of three tabs under its heading,
// opens on the tab of the session's model, lists only that tab's rows, and Tab and Shift+Tab
// step through the tabs, wrapping round, with the shown tab drawn on the theme's colour and the
// prompt hint naming Tab; the list, the effort line and "use this session only" work within the
// shown tab, and a model chosen on a tab brings the picker back to it. With no other provider
// signed in, the picker is upstream's: no strip, all its rows, and Tab leaves it as it was.
// Nothing reaches a network: the session's API is the fake provider's, every other host is a
// closed port, and nothing is sent (the picker is opened and closed with no prompt).
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>; needs python with pyte.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startFakeProvider } from "./support/fake-provider.js";
import { seedGoogle } from "./support/gemini-env.js";
import { seedOpenAI } from "./support/openai-env.js";
import { PYTE, startTui } from "./support/pty-tui.js";
import { freshHome } from "./support/run-meowcode.js";

const NET_OFF = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" };
const KEY = "sk-ant-SEAMKEY";
const TAB = "\t", SHIFT_TAB = "\x1b[Z", DOWN = "\x1b[B", ESC = "\x1b";
const STRIP = /^ +Claude +ChatGPT +Gemini *$/;
const UPSTREAM_ROWS = ["Default (recommended)", "Opus", "Fable", "Sonnet", "Haiku"];
// in list order; upstream puts the session's own model first when it gives it a row of its own
const GPT_ROWS = ["GPT-6.2-Sol", "GPT-6-Luna"];
const GPT_ROWS_ON_LUNA = ["GPT-6-Luna", "GPT-6.2-Sol"];
const GEMINI_ROWS = ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen"];

// The picker's part of the screen: from its heading to its hint line.
function picker(screen) {
  const lines = screen.split("\n");
  const from = lines.findIndex((l) => l.includes("Select model"));
  const to = lines.findIndex((l, i) => i > from && /Esc to cancel/.test(l));
  return from < 0 ? "" : lines.slice(from, to < 0 ? undefined : to + 1).join("\n");
}
// A listed row: the focus mark, the number, the label (then a check mark for the current model, a
// plan for another provider's row, and the description), so `  2. Opus   Opus 5.5 ...` gives
// "Opus" and `\u276f 1. GPT-6.2-Sol \u00b7 ChatGPT plan   Using ...` gives "GPT-6.2-Sol".
const ROW = /^ *(\u276f)? +\d+\. +(.+?)(?: \u2714)?(?: \u00b7 [^ ]+ plan)?(?: {2,}.*)?$/gm;
// Each listed row's label, in order, and the focused one's.
const rowsOf = (screen) => [...picker(screen).matchAll(ROW)].map((m) => m[2].trim());
const focusedOf = (screen) => [...picker(screen).matchAll(ROW)].find((m) => m[1])?.[2].trim();

function setGlobalConfig(home, patch) {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
}

describe.skipIf(!PYTE)("the /model picker's provider tabs", () => {
  let fake, home, tui;
  beforeAll(async () => { fake = await startFakeProvider(); });
  afterAll(async () => { await fake?.close(); });
  beforeEach(() => {
    home = freshHome();
    setGlobalConfig(home, { customApiKeyResponses: { approved: [KEY], rejected: [] } });
  });
  afterEach(async () => {
    await tui?.close();
    tui = null;
    home.cleanup();
  }, 20000);

  // Starts a session on `model` and opens /model.
  async function openPicker(model) {
    tui = startTui({ args: ["--model", model], env: { ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: KEY, HOME: home.root, ...NET_OFF }, ...home });
    await tui.waitFor((s) => /\/effort|shift\+tab to cycle/.test(s), "prompt");
    await tui.type("/model");
    return tui.waitFor((s) => s.includes("Select model") && /Esc to cancel/.test(s), "the picker");
  }
  // Sends `keys` and waits for the picker's rows to read `rows`.
  async function press(keys, rows, what) {
    tui.send(keys);
    return tui.waitFor((s) => JSON.stringify(rowsOf(s)) === JSON.stringify(rows), what, 5000);
  }

  test("signed in to ChatGPT and Gemini: three tabs, opened on the session's model's, and Tab steps through them", async () => {
    seedOpenAI(home.configDir);
    seedGoogle(home.configDir);
    const open = await openPicker("gpt-6-luna");
    const lines = picker(open).split("\n");
    expect(lines[0], open).toContain("Select model");
    expect(lines[1], open).toMatch(STRIP); // the strip right under the heading
    // the session's model is GPT's: the picker opens on ChatGPT's tab, on that model
    expect(rowsOf(open), open).toEqual(GPT_ROWS_ON_LUNA);
    expect(focusedOf(open), open).toBe("GPT-6-Luna");
    expect(picker(open), open).toContain("\u2191/\u2193 to navigate \u00b7 Tab to switch provider \u00b7 s to use this session only");

    // the shown tab bold on the theme's colour, the others plain
    const shown = async () => {
      const { text, styles } = await tui.styled();
      const rows = text.split("\n");
      const y = rows.findIndex((l) => STRIP.test(l));
      const cells = (word) => styles[y].slice(rows[y].indexOf(word), rows[y].indexOf(word) + word.length);
      return ["Claude", "ChatGPT", "Gemini"].filter((word) => cells(word).every(([, , bg, bold]) => bg !== "default" && bold));
    };
    expect(await shown()).toEqual(["ChatGPT"]);

    // Tab: Gemini's rows, on the first (the session's model is not there); Tab again wraps
    // round to upstream's, on its first; Shift+Tab goes back through Gemini's to ChatGPT's, on
    // the session's model again
    let s = await press(TAB, GEMINI_ROWS, "Gemini's rows after Tab");
    expect(focusedOf(s), s).toBe("Gemini 4 Neon");
    expect(await shown()).toEqual(["Gemini"]);
    s = await press(TAB, UPSTREAM_ROWS, "upstream's rows after a second Tab");
    expect(focusedOf(s), s).toBe("Default (recommended)");
    expect(await shown()).toEqual(["Claude"]);
    s = await press(SHIFT_TAB, GEMINI_ROWS, "Gemini's rows after Shift+Tab");
    s = await press(SHIFT_TAB, GPT_ROWS_ON_LUNA, "ChatGPT's rows after a second Shift+Tab");
    expect(focusedOf(s), s).toBe("GPT-6-Luna");

    // the list still moves within the tab, and the effort line follows the focused row
    tui.send(DOWN);
    s = await tui.waitFor((x) => focusedOf(x) === "GPT-6.2-Sol", "a move down", 5000);
    expect(picker(s), s).toMatch(/Low effort \(default\)/); // GPT-6.2-Sol's default (openai-env.js ROWS)
    tui.send(ESC);
    await tui.waitFor((x) => !x.includes("Select model"), "the picker closed", 5000);
  }, 90000);

  test("a session on an upstream model opens on upstream's tab; a model chosen on another tab reopens there", async () => {
    seedOpenAI(home.configDir);
    seedGoogle(home.configDir);
    const open = await openPicker("sonnet");
    expect(picker(open).split("\n")[1], open).toMatch(STRIP);
    expect(focusedOf(open), open).toBe("Sonnet");
    expect(rowsOf(open), open).toEqual(UPSTREAM_ROWS);
    const s = await press(TAB, GPT_ROWS, "ChatGPT's rows after Tab");
    expect(focusedOf(s), s).toBe("GPT-6.2-Sol");
    // "use this session only" takes the focused row of the shown tab, and the picker opened
    // again opens on that model's tab
    tui.send("s");
    await tui.waitFor((x) => x.includes("Set model to GPT-6.2-Sol for this session only") && !x.includes("Select model"), "the session's model set", 5000);
    await tui.type("/model");
    const again = await tui.waitFor((x) => x.includes("Select model") && /Esc to cancel/.test(x), "the picker again");
    expect(rowsOf(again), again).toEqual(GPT_ROWS);
    expect(focusedOf(again), again).toBe("GPT-6.2-Sol");
  }, 90000);

  test("only the providers signed in get a tab", async () => {
    seedGoogle(home.configDir);
    const open = await openPicker("sonnet");
    expect(picker(open).split("\n")[1], open).toMatch(/^ +Claude +Gemini *$/);
    expect(rowsOf(open), open).toEqual(UPSTREAM_ROWS);
    await press(TAB, GEMINI_ROWS, "Gemini's rows after Tab");
    await press(TAB, UPSTREAM_ROWS, "upstream's rows after a second Tab");
  }, 90000);

  test("no other provider signed in: upstream's picker, no strip, and Tab changes nothing", async () => {
    const open = await openPicker("sonnet");
    const lines = picker(open).split("\n");
    expect(lines[1], open).toContain("Your pick is the default for new sessions");
    expect(picker(open), open).not.toContain("switch provider");
    expect(rowsOf(open), open).toEqual(UPSTREAM_ROWS);
    // Tab and Shift+Tab, then a move down: once the move shows, the keys before it were read too
    for (const key of [TAB, SHIFT_TAB, TAB, DOWN]) tui.send(key);
    const after = await tui.waitFor((x) => focusedOf(x) === "Haiku", "a move down after Tab", 5000);
    expect(rowsOf(after), after).toEqual(UPSTREAM_ROWS);
    expect(picker(after).split("\n")[1], after).toContain("Your pick is the default for new sessions");
    expect(picker(after), after).not.toContain("switch provider");
  }, 90000);
});
