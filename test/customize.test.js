// customize: imports of the fork's added files follow upstream's layout from release to release.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree } from "../tools/fork/lib/patch.js";
import { resolveAddedImports } from "../tools/fork/stages/customize.js";

const tree = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-customize-"));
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

  test("no module, or more than one, is an error", () => {
    expect(() => resolveAddedImports(tree({ "meow.js": MASCOT }), ["meow.js"])).toThrow(/0 modules export useState, useEffect/);
    const two = tree({ "a.js": "export { useState, useEffect };\n", "b.js": "export { useEffect, useState };\n", "meow.js": MASCOT });
    expect(() => resolveAddedImports(two, ["meow.js"])).toThrow(/2 modules export useState, useEffect/);
  });
});
