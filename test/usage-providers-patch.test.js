// Patch 90 (the other providers in /usage) on the file a build produced, and the Usage tab's end of
// it (meow-usage-ui.js) from that build: the patch's one line is where it says and in the form it
// says, its assert catches it gone, changed or doubled, apply rebuilds the file from one without it
// and changes nothing a second time; signed out of both providers the section is null (the tab is
// upstream's), and a section draws its heading, its bars as upstream draws its own, and a failure
// as one dim line. Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where
// there is no tree at all; a tree without the patch fails.
import "./support/gemini-env.js";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/90-usage-providers.js";
import { AnchorMissing, dropParses } from "../tools/fork/lib/patch.js";
import { seedGoogle } from "./support/gemini-env.js";
import { cleanProviders, configDir, seedOpenAI } from "./support/openai-env.js";
import { removeTrees, sameCode, treeFrom } from "./support/patch-tree.js";
import { SRC } from "./support/upstream.js";

const present = fs.existsSync(path.join(SRC, "meowcode-engine.js"));
const suite = present ? describe : describe.skip;
const MARK = "// meowcode: usage-providers";
const LINE = /,\n( *)providerUsageSection\((\w+)\) \/\/ meowcode: usage-providers section\n\1\]/;

// The file that holds the Usage tab's content: the one the patch marked.
function dialogFile() {
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "vendor") walk(p); }
      else if (e.name.endsWith(".js") && fs.readFileSync(p, "utf8").includes(`${MARK} section`)) hits.push(path.relative(SRC, p));
    }
  };
  walk(path.join(SRC, "ui"));
  return hits;
}
const importLine = (file) => {
  const depth = file.split("/").length - 1;
  return `import { providerUsageSection } from "${depth ? "../".repeat(depth) : "./"}meow-usage-ui.js";\n`;
};
const unpatch = (text, file) => text.replace(importLine(file), "").replace(LINE, "]");

suite("patch 90 in the built Usage tab", () => {
  afterAll(() => removeTrees());
  const [FILE] = present ? dialogFile() : [];
  const built = () => fs.readFileSync(path.join(SRC, FILE), "utf8");

  test("the line reads as the patch writes it, last in the tab's column, with the limits' width", () => {
    expect(dialogFile()).toHaveLength(1);
    const text = built();
    const m = LINE.exec(text);
    expect(m, "the section line closes the column's children").not.toBeNull();
    // the width is the one the tab hands upstream's own limits
    expect(text).toContain(`maxWidth: ${m[2]},\n`);
    const fn = text.slice(text.lastIndexOf("\nfunction ", m.index), m.index);
    expect(fn).toContain("openedForCost");
    expect(fn).toMatch(/flexDirection: "column",\n *gap: 1,\n *flexShrink: 0,\n *children: \[\w+, \w+$/);
    expect(text).toContain(importLine(FILE));
    expect(text.split(`${MARK} `).length - 1).toBe(1);
  });

  test("round trip on the built tree", async () => {
    const text = built();
    const tree = treeFrom(SRC, { [FILE]: unpatch(text, FILE) });
    try {
      expect(tree.read(FILE)).not.toBe(text);
      const err = await patch.assert(tree).then(() => null, (e) => e);
      dropParses();
      expect(err).toBeInstanceOf(AnchorMissing);
      await patch.apply(tree);
      dropParses();
      expect(sameCode(tree.read(FILE), text), "apply rebuilds the dialog module").toBe(true);
      await patch.assert(tree);
      const once = tree.read(FILE);
      await patch.apply(tree);
      expect(tree.read(FILE) === once, "a second apply changes nothing").toBe(true);
    } finally {
      removeTrees([tree]);
    }
  }, 120000);

  test("the assert refuses the line gone, changed or doubled, and the import gone", async () => {
    const text = built();
    const line = text.split("\n").find((l) => l.includes(`${MARK} section`));
    const variants = {
      "no line": text.replace(LINE, "]"),
      "line changed": text.replace(line, line.replace("providerUsageSection(", "providerUsageSection(80, ")),
      "line doubled": text.replace(`${line}\n`, `${line.replace(") //", "), //")}\n${line}\n`),
      "no import": text.replace(importLine(FILE), ""),
    };
    for (const [what, changed] of Object.entries(variants)) {
      expect(changed, what).not.toBe(text);
      const tree = treeFrom(SRC, { [FILE]: changed });
      const err = await patch.assert(tree).then(() => null, (e) => e);
      removeTrees([tree]);
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  }, 120000);
});

// ---- the tab's end: the section and what it draws, read off the elements ----------------------------
const ui = present ? await import(path.join(SRC, "meow-usage-ui.js")) : {};
const ink = present ? await import(path.join(SRC, "vendor/ink/renderer.js")) : {};
const bar = present ? await import(path.join(SRC, "ui/components/status/progress-bar.js")) : {};

// Every element under `el`, the function components among them called (no hooks in them).
function flatten(el, out = []) {
  if (el === null || el === undefined || el === false || typeof el === "string" || typeof el === "number") {
    if (typeof el === "string" || typeof el === "number") out.push(String(el));
    return out;
  }
  if (Array.isArray(el)) { el.forEach((c) => flatten(c, out)); return out; }
  out.push(el);
  if (el.type === ui.UsageSection || el.type === ui.UsageBar) flatten(el.type(el.props), out);
  else flatten(el.props?.children, out);
  return out;
}
const texts = (el) => flatten(el).filter((x) => typeof x === "string").join("|");

suite("the Usage tab's provider sections", () => {
  afterEach(() => cleanProviders());

  test("signed out of both: null, so the tab is upstream's", () => {
    cleanProviders();
    expect(ui.providerUsageSection(80)).toBeNull();
  });

  test("signed in: one ProviderUsage at the tab's width", () => {
    seedOpenAI(configDir);
    const one = ui.providerUsageSection(77);
    expect(one.type).toBe(ui.ProviderUsage);
    expect(one.props).toEqual({ maxWidth: 77 });
    cleanProviders();
    seedGoogle(configDir);
    expect(ui.providerUsageSection(80).type).toBe(ui.ProviderUsage);
  });

  const SECTION = {
    provider: "openai", title: "ChatGPT", plan: "Plus", error: null, loading: false, notes: ["As of the last GPT reply, 4 min ago"],
    bars: [
      { title: "Current session", utilization: 12.5, resetsAt: "2026-12-01T15:00:00.000Z", weekly: false, reset: false },
      { title: "Current week", utilization: 41, resetsAt: "2026-12-05T09:00:00.000Z", weekly: true, reset: false },
    ],
  };

  test("a section: its heading with the plan, a bar per window as upstream draws its own, the note", () => {
    const wide = flatten(ui.UsageSection({ section: SECTION, maxWidth: 80 }));
    const strings = wide.filter((x) => typeof x === "string");
    expect(strings.slice(0, 2)).toEqual(["ChatGPT", " \u00b7 Plus plan"]);
    expect(strings).toContain("12% used");
    expect(strings).toContain("41% used");
    expect(strings.some((s) => /^Resets /.test(s))).toBe(true);
    expect(strings.at(-1)).toBe("As of the last GPT reply, 4 min ago");
    const bars = wide.filter((x) => typeof x === "object" && x.type === bar.ProgressBar).map((x) => x.props);
    expect(bars).toEqual([
      { ratio: 0.125, width: 50, variant: "block", fillColor: "rate_limit_fill", emptyColor: "rate_limit_empty" },
      { ratio: 0.41, width: 50, variant: "block", fillColor: "rate_limit_fill", emptyColor: "rate_limit_empty" },
    ]);
    // narrow: a full-width bar under the title line
    const narrow = flatten(ui.UsageSection({ section: SECTION, maxWidth: 40 }));
    expect(narrow.filter((x) => typeof x === "object" && x.type === bar.ProgressBar).map((x) => x.props.width)).toEqual([40, 40]);
  });

  test("a reset since the numbers, a failure, a load", () => {
    expect(ui.resetLine({ ...SECTION.bars[0], reset: true })).toMatch(/^Reset .+; nothing reported since$/);
    expect(ui.resetLine({ ...SECTION.bars[0], resetsAt: null })).toBeNull();
    const failed = flatten(ui.UsageSection({ section: { ...SECTION, plan: "Google AI Pro", title: "Gemini", bars: [], notes: [], error: "Couldn't read the Gemini usage (HTTP 403)." }, maxWidth: 80 }));
    const dim = failed.filter((x) => typeof x === "object" && x.type === ink.Text && x.props.dimColor).map((x) => x.props.children);
    expect(dim).toEqual([" \u00b7 Google AI Pro plan", "Couldn't read the Gemini usage (HTTP 403)."]);
    expect(failed.some((x) => typeof x === "object" && x.type === bar.ProgressBar)).toBe(false);
    expect(texts(ui.UsageSection({ section: { ...SECTION, title: "Gemini", plan: null, bars: [], notes: [], loading: true }, maxWidth: 80 }))).toBe("Gemini|Loading Gemini usage\u2026");
  });
});
