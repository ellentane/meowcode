import "./support/openai-env.js";
// /usage with the other providers (patch 90) in the built binary, driven under a pty
// (test/support/pty-tui.js). Signed in to ChatGPT (the fake OpenAI) and Gemini (the fake secret-tool,
// agy and Code Assist of geminiHome): a GPT turn whose reply carries the x-codex-* windows, then
// /usage shows a ChatGPT section with those numbers and a Gemini section with the recorded quota
// summary and the link's plan, after upstream's own usage, and opening it sent no OpenAI request
// and one quota call. Gemini's quota call failing shows one dim line. With neither provider signed
// in, the Usage tab draws exactly what it draws with them signed in, less their sections.
// Nothing reaches a network: every host is the fakes or a closed port.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>; needs python with pyte.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { startFakeOpenAI } from "./support/fake-openai.js";
import { startFakeProvider } from "./support/fake-provider.js";
import { geminiHome } from "./support/gemini-env.js";
import { oaCompleted, oaStream, oaText } from "./support/openai-stream.js";
import { seedOpenAI } from "./support/openai-env.js";
import { PYTE, startTui } from "./support/pty-tui.js";
import { freshHome } from "./support/run-meowcode.js";

const KEY = "sk-ant-SEAMKEY";
const ESC = "\x1b";
const S = (ms) => String(Math.floor(ms / 1000));

// The Usage tab: from the settings dialog's tab row to the line before its key hints.
function usageTab(screen) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const from = lines.findIndex((l) => /Status +Config +Usage +Stats/.test(l));
  const to = lines.findIndex((l, i) => i > from && /Esc to close|esc to close/i.test(l));
  return from < 0 ? "" : lines.slice(from + 1, to < 0 ? undefined : to).join("\n");
}
// The lines of a section, from its heading to the next blank line followed by a heading, or the end.
function section(tab, title) {
  const lines = tab.split("\n");
  const from = lines.findIndex((l) => new RegExp(`^ *${title}( \\u00b7 .*)?$`).test(l));
  if (from < 0) return null;
  const to = lines.findIndex((l, i) => i > from && /^ *(ChatGPT|Gemini)( \u00b7 .*)?$/.test(l));
  return lines.slice(from, to < 0 ? undefined : to).join("\n").trimEnd();
}
const withoutSections = (tab) => {
  const lines = tab.split("\n");
  const from = lines.findIndex((l) => /^ *(ChatGPT|Gemini)( \u00b7 .*)?$/.test(l));
  return (from < 0 ? lines : lines.slice(0, from)).join("\n").trimEnd();
};
function setGlobalConfig(home, patch) {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
}

describe.skipIf(!PYTE)("/usage with the other providers", () => {
  let fake, oa, home, tui;
  beforeAll(async () => { fake = await startFakeProvider(); oa = await startFakeOpenAI(); });
  afterAll(async () => { await fake?.close(); await oa?.close(); });
  beforeEach(() => {
    fake.reset();
    oa.reset();
    home = freshHome();
    setGlobalConfig(home, { customApiKeyResponses: { approved: [KEY], rejected: [] } });
  });
  afterEach(async () => {
    await tui?.close();
    tui = null;
    home.cleanup();
  }, 20000);

  const quotaCalls = () => fake.requests("google").filter((q) => q.path.endsWith(":retrieveUserQuotaSummary"));

  async function start(model, env = {}) {
    tui = startTui({ args: ["--model", model], env: {
      ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: KEY, HOME: home.root,
      MEOWCODE_OPENAI_API_BASE: oa.apiBase, MEOWCODE_OPENAI_AUTH_BASE: oa.authBase, ...env,
    }, ...home });
    await tui.waitFor((s) => /\/effort|shift\+tab to cycle/.test(s), "prompt");
  }
  async function openUsage(ready, what) {
    await tui.type("/usage");
    return tui.waitFor((s) => usageTab(s) !== "" && ready(usageTab(s)), what);
  }

  test("signed in to both: a GPT reply's windows and Gemini's quota, after upstream's own usage", async () => {
    seedOpenAI(home.configDir);
    const gemini = await geminiHome(home, fake);
    const now = Date.now();
    oa.script({
      events: oaStream(oaText("counted"), oaCompleted({ input: 1000, cached: 900, output: 5 })),
      headers: {
        "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": S(now + 3 * 3600e3),
        "x-codex-secondary-used-percent": "41", "x-codex-secondary-window-minutes": "10080", "x-codex-secondary-reset-at": S(now + 4 * 86400e3),
      },
    }, { match: "usage check" });
    await start("gpt-6.2-sol", gemini.env);
    await tui.type("usage check");
    await tui.waitFor((s) => s.includes("counted"), "the GPT reply");
    const before = oa.requests("responses").length;

    const screen = await openUsage((t) => /Gemini/.test(t) && /% used/.test(section(t, "Gemini") ?? ""), "both sections with Gemini's numbers");
    const tab = usageTab(screen);
    const gpt = section(tab, "ChatGPT");
    expect(gpt, tab).toMatch(/^ *ChatGPT *$/m); // the fake's ID token names no plan
    expect(gpt).toMatch(/Current session\n.*12% used\n *Resets /);
    expect(gpt).toMatch(/Current week\n.*41% used\n *Resets /);
    expect(gpt).toMatch(/As of the last GPT reply, just now/);
    const gem = section(tab, "Gemini");
    expect(gem, tab).toMatch(/^ *Gemini \u00b7 Google AI Pro plan *$/m);
    expect(gem).toMatch(/Current session\n.*7% used\n *Resets /);
    expect(gem).toMatch(/Current week\n.*1% used\n *Resets /);
    // the sections come after upstream's own usage, ChatGPT's first
    expect(tab.indexOf("ChatGPT")).toBeGreaterThan(0);
    expect(tab.indexOf("ChatGPT")).toBeLessThan(tab.indexOf("Gemini"));
    expect(withoutSections(tab).trim()).not.toBe("");

    // opening /usage asked OpenAI for nothing, and Google for the quota once, with agy's identity
    expect(oa.requests("responses").length).toBe(before);
    expect(quotaCalls()).toHaveLength(1);
    expect(quotaCalls()[0].headers["user-agent"]).toStartWith("antigravity/");
    expect(quotaCalls()[0].body).toEqual({ project: "proj-test" });
    // the windows were kept for the next session
    const kept = JSON.parse(fs.readFileSync(path.join(home.configDir, "providers", "openai-usage.json"), "utf8"));
    expect(kept.snapshot.primary).toMatchObject({ usedPercent: 12.5, windowMinutes: 300 });

    tui.send(ESC);
    await tui.waitFor((s) => usageTab(s) === "", "the dialog closed", 5000);
  }, 120000);

  test("a failed quota read is one line; ChatGPT with no reply yet says how its numbers come", async () => {
    seedOpenAI(home.configDir);
    const gemini = await geminiHome(home, fake, { keyring: "missing" });
    await start("sonnet", gemini.env);
    const screen = await openUsage((t) => /Couldn't read the Gemini usage/.test(t), "Gemini's failure line");
    const tab = usageTab(screen);
    const gem = section(tab, "Gemini");
    // the heading, then one line (wrapped at the pane's width) with the reason
    const [heading, ...rest] = gem.split("\n").map((l) => l.trim());
    expect(heading, tab).toBe("Gemini \u00b7 Google AI Pro plan");
    expect(rest.join(" "), tab).toMatch(/^Couldn't read the Gemini usage \(Gemini couldn't read agy's login: .+\)\.$/);
    expect(gem).not.toMatch(/% used/);
    expect(section(tab, "ChatGPT").replace(/\n */g, " ")).toMatch(/No usage reported yet\. OpenAI sends it with each GPT reply/);
    expect(quotaCalls()).toHaveLength(0);
  }, 120000);

  test("neither signed in: the Usage tab is upstream's, with no section", async () => {
    await start("sonnet");
    const bare = usageTab(await openUsage((t) => t.trim() !== "" && !/Loading/.test(t), "the Usage tab"));
    expect(bare).not.toMatch(/ChatGPT|Gemini/);
    tui.send(ESC);
    await tui.waitFor((s) => usageTab(s) === "", "the dialog closed", 5000);
    await tui.close();
    tui = null;

    // the same session's tab with both signed in, less their sections, is the bare one
    seedOpenAI(home.configDir);
    const gemini = await geminiHome(home, fake);
    await start("sonnet", gemini.env);
    const full = usageTab(await openUsage((t) => /% used/.test(section(t, "Gemini") ?? ""), "the tab with both sections"));
    expect(full).toMatch(/ChatGPT/);
    const norm = (t) => t.split("\n").map((l) => l.trimEnd()).join("\n").replace(/\$[\d.]+/g, "$N").replace(/\b\d+(?:\.\d+)?(ms|s|m)\b/g, "N$1").trimEnd(); // durations differ by the clock
    expect(norm(withoutSections(full))).toBe(norm(bare));
  }, 120000);
});
