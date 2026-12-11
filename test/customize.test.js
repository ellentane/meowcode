// customize: imports of the fork's added files follow upstream's layout from release to release.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, fileWith, specifier, AnchorMissing } from "../tools/fork/lib/patch.js";
import { resolveAddedImports, loadPatches, staleGuideModels, releaseModels } from "../tools/fork/stages/customize.js";

// every temp directory a test makes, removed once the file is done
const made = [];
const removeAll = () => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); };
afterAll(removeAll);

const tree = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-customize-"));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return openTree(root);
};
const MASCOT = 'import { useState, useEffect as useFx } from "./vendor/react/react.js";\nexport const M = 1;\n';

describe("added-file imports", () => {
  test("a path that still exports the names is kept", () => {
    const t = tree({ "vendor/react/react.js": "function useState() {}\nexport { useState, useEffect };\n", "meow.js": MASCOT });
    expect(resolveAddedImports(t, ["meow.js"])).toEqual([]);
    expect(t.read("meow.js")).toBe(MASCOT);
  });

  test("a module that moved is found by what it exports", () => {
    const t = tree({
      "vendor/react/react.js": "export { setClipboard };\n",
      "vendor/react/chunk-zx300qjj.js": "export { createElement, useEffect, useState };\n",
      "meow.js": MASCOT,
    });
    expect(resolveAddedImports(t, ["meow.js"])).toEqual(["meow.js: ./vendor/react/react.js -> ./vendor/react/chunk-zx300qjj.js"]);
    expect(t.read("meow.js")).toBe(MASCOT.replace("./vendor/react/react.js", "./vendor/react/chunk-zx300qjj.js"));
    expect(fs.readFileSync(path.join(t.root, "meow.js"), "utf8")).toBe(t.read("meow.js"));
  });

  test("a module that only passes the names on loses to the one that defines them", () => {
    const t = tree({
      "ink/renderer.js": 'import { useTheme, Box } from "../theme/provider.js";\nfunction Text() {}\nexport { Box, Text, useTheme };\n',
      "theme/provider.js": "function useTheme() {}\nfunction Box() {}\nexport { Box, useTheme };\n",
      "meow.js": 'import { useTheme } from "./ui/theme/provider.js";\n',
    });
    expect(resolveAddedImports(t, ["meow.js"])).toEqual(["meow.js: ./ui/theme/provider.js -> ./theme/provider.js"]);
  });

  test("of several modules defining the names, the one a module passing them on imports wins", () => {
    const t = tree({
      "state/session-store.js": 'import { currentSessionId } from "../lodash/moved.js";\nexport { currentSessionId };\n',
      "lodash/moved.js": "function currentSessionId() {}\nexport { currentSessionId };\n",
      "plugins/authoring.js": "function currentSessionId(e, n) {}\nexport { currentSessionId };\n",
      "meow.js": 'import { currentSessionId } from "./lodash/is-equal.js";\n',
    });
    expect(resolveAddedImports(t, ["meow.js"])).toEqual(["meow.js: ./lodash/is-equal.js -> ./lodash/moved.js"]);
  });

  test("of several modules defining the names, the one still carrying the file name wins", () => {
    const t = tree({
      "drill/moved/ui--hooks--app-state-context.js": "function useOptionalAppState(s) {}\nexport { useOptionalAppState };\n",
      "services/bridge.js": "function useOptionalAppState(s) {}\nexport { readConsent, useOptionalAppState };\n",
      "meow.js": 'import { useOptionalAppState } from "./ui/hooks/app-state-context.js";\n',
    });
    expect(resolveAddedImports(t, ["meow.js"])).toEqual(["meow.js: ./ui/hooks/app-state-context.js -> ./drill/moved/ui--hooks--app-state-context.js"]);
  });

  test("no module, or more than one, is an error", () => {
    expect(() => resolveAddedImports(tree({ "meow.js": MASCOT }), ["meow.js"])).toThrow(/0 modules export useState, useEffect/);
    const two = tree({ "a.js": "export { useState, useEffect };\n", "b.js": "export { useEffect, useState };\n", "meow.js": MASCOT });
    expect(() => resolveAddedImports(two, ["meow.js"])).toThrow(/2 modules export useState, useEffect/);
  });
});

describe("patch helpers that survive moved files", () => {
  test("fileWith takes last release's path while it still holds the needle, else the one file that does", () => {
    const t = tree({ "ui/old/footer.js": "function Mascot() {}\n", "ui/new/footer.js": "function Other() {}\n" });
    expect(fileWith(t, "function Mascot(", "ui/old/footer.js")).toBe("ui/old/footer.js");
    const moved = tree({ "ui/new/place/footer.js": "function Mascot() {}\n" });
    expect(fileWith(moved, "function Mascot(", "ui/old/footer.js")).toBe("ui/new/place/footer.js");
  });

  test("fileWith refuses to guess between files, or when nothing matches", () => {
    const t = tree({ "a.js": "function Mascot() {}\n", "b/c.js": "function Mascot() {}\n" });
    expect(() => fileWith(t, "function Mascot(")).toThrow(AnchorMissing);
    expect(() => fileWith(t, "function Missing(")).toThrow(/0 files contain/);
  });

  test("specifier gives the import path between two tree files", () => {
    expect(specifier("ui/components/input/footer.js", "meow-mascot.js")).toBe("../../../meow-mascot.js");
    expect(specifier("meowcode-engine.js", "commands/update-command.js")).toBe("./commands/update-command.js");
    expect(specifier("drill/moved/x.js", "commands/update-command.js")).toBe("../../commands/update-command.js");
    expect(specifier("cli", "cell-segmenter.js")).toBe("./cell-segmenter.js");
  });
});


describe("loading patches", () => {
  // repair's gate customizes again in the same process once its agent has edited the patches; a
  // cached module would hand the gate the patches from before the fix (every repair failed so)
  test("a patch edited since the last load is read afresh", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fork-patches-"));
    made.push(dir);
    const file = path.join(dir, "50-x.js");
    fs.writeFileSync(file, 'export default { id: "x", description: "before" };\n');
    expect((await loadPatches(dir)).map((p) => p.description)).toEqual(["before"]);
    fs.writeFileSync(file, 'export default { id: "x", description: "after" };\n');
    expect((await loadPatches(dir)).map((p) => [p.file, p.description])).toEqual([["50-x.js", "after"]]);
  });
});

describe("subagent guide freshness", () => {
  // the generated entries, as meow-subagent-models.js holds them
  const MODELS = '[{ "family": "haiku", "id": "claude-haiku-5-5", "name": "Claude Haiku 5.5" }, { "family": "opus", "id": "claude-opus-5-5", "name": "Claude Opus 5.5" }]';
  test("the release's models: the newest id of each family, in the guide's order", () => {
    const t = tree({ "models.js": 'x("claude-opus-6"); y("claude-haiku-5-5"); z("claude-sonnet-5-7"); w("claude-sonnet-5");\n' });
    expect([...releaseModels(t)]).toEqual([
      ["haiku", { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" }],
      ["sonnet", { id: "claude-sonnet-5-7", name: "Claude Sonnet 5.7" }],
      ["opus", { id: "claude-opus-6", name: "Claude Opus 6" }],
    ]);
  });
  test("the newest model of each family the release names must be in the guide", () => {
    const t = tree({ "models.js": 'const a = ["claude-opus-4-8", "claude-opus-5-5", "claude-haiku-5-5", "claude-opus-5"];\n' });
    expect(staleGuideModels(t, MODELS)).toEqual([]);
  });
  test("a newer model than the guide names is reported, a family the release lacks is not", () => {
    const t = tree({ "models.js": 'x("claude-opus-6"); y("claude-haiku-5-5"); z("claude-sonnet-5-7");\n' });
    expect(staleGuideModels(t, MODELS)).toEqual(["Claude Sonnet 5.7", "Claude Opus 6"]);
  });
  test("an id is matched whole: claude-opus-5 is not described by an entry for claude-opus-5-5", () => {
    const t = tree({ "models.js": 'x("claude-opus-5");\n' });
    expect(staleGuideModels(t, MODELS)).toEqual(["Claude Opus 5"]);
  });
});
