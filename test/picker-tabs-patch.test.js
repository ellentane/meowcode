// Patch 89 (provider tabs in the /model picker) on the file a build produced, and the picker's end
// of the tabs (meow-picker-tabs-ui.js) from that build: the patch's three lines are where it says
// and in the form it says, its assert catches each one gone, changed or doubled, apply rebuilds
// the file from one without it and changes nothing a second time; the hook hands upstream's rows
// back untouched outside the /model dialog or with one tab, lists the shown tab's rows, takes Tab
// and Shift+Tab, and draws the strip with the shown tab in the theme's colour and the prompt hint.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the patch fails.
// The registry the tabs ask goes to a temp config dir (gpt-* and gemini-* are owned by prefix).
import "./support/provider-env.js";
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/89-picker-tabs.js";
import { AnchorMissing, dropParses } from "../tools/fork/lib/patch.js";
import { removeTrees, sameCode, treeFrom } from "./support/patch-tree.js";
import { SRC } from "./support/upstream.js";

const SESSION = "ui/screens/main-session.js";
const present = fs.existsSync(path.join(SRC, "meowcode-engine.js"));
const suite = present ? describe : describe.skip;
const MARK = "// meowcode: picker-tabs";
const IMPORT = 'import { usePickerTabs } from "../../meow-picker-tabs-ui.js";\n';
const STRIP = /,\n *meowPickerTabs\.strip, \/\/ meowcode: picker-tabs strip\n */;

// The session module without the patch: its import, its two whole lines, and the strip's line
// taken out with the split it made (`}), (next` back on one line).
function unpatchSession(text) {
  return text.replace(IMPORT, "").replace(STRIP, ", ").split("\n").filter((l) => !l.includes(`${MARK} `)).join("\n");
}

suite("patch 89 in the built picker", () => {
  afterAll(() => removeTrees());
  const built = () => fs.readFileSync(path.join(SRC, SESSION), "utf8");

  test("the three lines read as the patch writes them, in the picker", () => {
    const text = built();
    const picker = text.slice(text.indexOf("function ModelPicker("), text.indexOf('children: "Select model"'));
    expect(picker).toContain("let meowPickerTabs = usePickerTabs(extendedOptions, initialSnapshot.value, isStandaloneCommand); extendedOptions = meowPickerTabs.rows; // meowcode: picker-tabs hook\n");
    expect(picker).toContain("if (meowPickerTabs.onKeyDown(keyEvent)) return; // meowcode: picker-tabs key\n");
    expect(text).toMatch(/children: "Select model"\n *\}\),\n *meowPickerTabs\.strip, \/\/ meowcode: picker-tabs strip\n *\(headerText/);
    expect(text).toContain(IMPORT);
    // the hook runs before the rows are enriched, so the "more models" row and search see one tab
    expect(text.indexOf("// meowcode: picker-tabs hook")).toBeLessThan(text.indexOf("let enrichedOptions = "));
  });

  // roundTrip's steps (support/patch-tree.js) on one tree, its parse dropped after each step: the
  // session module's parse is several hundred MB, and the suite runs under a memory cap
  test("round trip on the built tree", async () => {
    const text = built();
    const tree = treeFrom(SRC, { [SESSION]: unpatchSession(text) });
    try {
      expect(tree.read(SESSION)).not.toBe(text);
      const err = await patch.assert(tree).then(() => null, (e) => e);
      dropParses();
      expect(err).toBeInstanceOf(AnchorMissing);
      await patch.apply(tree);
      dropParses();
      expect(sameCode(tree.read(SESSION), text), "apply rebuilds the session module").toBe(true);
      await patch.assert(tree);
      const once = tree.read(SESSION);
      await patch.apply(tree);
      expect(tree.read(SESSION) === once, "a second apply changes nothing").toBe(true);
    } finally {
      removeTrees([tree]);
    }
  }, 120000);

  test("the assert refuses a line gone, changed or doubled", async () => {
    const text = built();
    const hookLine = text.split("\n").find((l) => l.includes(`${MARK} hook`));
    const variants = {
      "no strip": text.replace(STRIP, ", "),
      "key changed": text.replace("if (meowPickerTabs.onKeyDown(keyEvent)) return;", "if (meowPickerTabs.onKeyDown(keyEvent)) {}"),
      "hook doubled": text.replace(`${hookLine}\n`, `${hookLine}\n${hookLine}\n`),
      "no import": text.replace(IMPORT, ""),
    };
    // one tree at a time: each holds a parse of the multi-MB session module
    for (const [what, changed] of Object.entries(variants)) {
      expect(changed, what).not.toBe(text);
      const tree = treeFrom(SRC, { [SESSION]: changed });
      const err = await patch.assert(tree).then(() => null, (e) => e);
      removeTrees([tree]);
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  }, 120000);
});

// ---- the picker's end of the tabs, called as the picker calls it ---------------------------------
// The hook and the strip run under a stand-in React dispatcher (the tree's own React, its hooks
// answered here), so their results can be read without mounting the picker.
const ui = present ? await import(path.join(SRC, "meow-picker-tabs-ui.js")) : {};
const react = present ? await import(path.join(SRC, "vendor/react/react.js")) : {};
const ink = present ? await import(path.join(SRC, "vendor/ink/renderer.js")) : {};
const colorized = present ? await import(path.join(SRC, "ui/components/colorized-text.js")) : {};
const chalk = present ? (await import(path.join(SRC, "vendor/chalk/chalk.js"))).chalkInstance : null;

function withHooks(fn, { state } = {}) {
  const internals = react.SharedInternalsExport;
  const saved = internals.H;
  const calls = { set: [], declared: [] };
  internals.H = {
    useState: (init) => [state === undefined ? (typeof init === "function" ? init() : init) : state, (v) => calls.set.push(v)],
    useContext: () => ({ chain: [], declared: { set: (_id, d) => calls.declared.push(d), delete: () => {} } }),
    useId: () => "id",
    useLayoutEffect: (effect) => { effect(); },
  };
  try {
    return { out: fn(), calls };
  } finally {
    internals.H = saved;
  }
}

const row = (value) => ({ value, label: value, description: "" });
const UPSTREAM = ["__NO_PREFERENCE__", "opus", "sonnet", "haiku"].map(row);
const MIXED = [...UPSTREAM, ...["gpt-6.2-sol", "gpt-6-luna", "gemini-4-neon"].map(row)];
const tabKey = (shift = false) => {
  const e = { name: "tab", shift, ctrl: false, meta: false, defaultPrevented: false, preventDefault() { e.defaultPrevented = true; } };
  return e;
};

suite("the picker's tabs", () => {
  test("outside the /model dialog, or with upstream's rows alone, the picker is upstream's", () => {
    for (const [rows, standalone] of [[MIXED, false], [MIXED, undefined], [UPSTREAM, true]]) {
      const { out } = withHooks(() => ui.usePickerTabs(rows, "opus", standalone));
      expect(out.rows).toBe(rows);
      expect(out.strip).toBeNull();
      const e = tabKey();
      expect(out.onKeyDown(e)).toBe(false);
      expect(e.defaultPrevented).toBe(false);
    }
  });

  test("the dialog opens on the current model's tab and lists its rows", () => {
    const { out } = withHooks(() => ui.usePickerTabs(MIXED, "gpt-6-luna", true));
    expect(out.rows.map((r) => r.value)).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
    expect(out.strip.type).toBe(ui.PickerTabStrip);
    expect(out.strip.props.view.tab).toBe("openai");
  });

  test("Tab and Shift+Tab take the key and move the tab, wrapping round", () => {
    const { out, calls } = withHooks(() => ui.usePickerTabs(MIXED, "opus", true));
    const forward = tabKey(), back = tabKey(true), down = { name: "down", preventDefault() { throw new Error("not ours"); } };
    expect(out.onKeyDown(forward)).toBe(true);
    expect(out.onKeyDown(back)).toBe(true);
    expect(out.onKeyDown(down)).toBe(false);
    expect([forward.defaultPrevented, back.defaultPrevented]).toEqual([true, true]);
    expect(calls.set).toEqual(["openai", "google"]);
    const chosen = withHooks(() => ui.usePickerTabs(MIXED, "opus", true), { state: "google" }).out;
    expect(chosen.rows.map((r) => r.value)).toEqual(["gemini-4-neon"]);
  });

  test("the strip: every tab's label, the shown one on the theme's colour, and the prompt hint", () => {
    const { out } = withHooks(() => ui.usePickerTabs(MIXED, "gemini-4-neon", true));
    const level = chalk.level;
    try {
      chalk.level = 3;
      const { out: strip, calls } = withHooks(() => ui.PickerTabStrip(out.strip.props));
      expect(strip.type).toBe(ink.Box);
      const tabs = strip.props.children;
      expect(tabs.map((t) => t.key)).toEqual(["upstream", "openai", "google"]);
      expect(tabs.map((t) => t.type)).toEqual([ink.Text, ink.Text, colorized.ColorizedText]);
      expect(tabs.map((t) => String(t.props.children).trim())).toEqual(["Claude", "ChatGPT", "Gemini"]);
      expect(tabs[2].props).toMatchObject({ color: "suggestion", bold: true });
      expect(calls.declared.map((d) => d.hints)).toEqual([[{ on: "tab", hint: "switch provider" }]]);
      // with no colour, the shown tab is drawn inverse, as upstream's tab headers are
      chalk.level = 0;
      const plain = withHooks(() => ui.PickerTabStrip(out.strip.props)).out.props.children;
      expect(plain.map((t) => t.type)).toEqual([ink.Text, ink.Text, ink.Text]);
      expect(plain.map((t) => t.props.inverse === true)).toEqual([false, false, true]);
    } finally {
      chalk.level = level;
    }
  });
});
