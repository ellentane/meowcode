// Where the names stage puts each file of a new release (tools/fork/stages/names.js placement).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { placement } from "../tools/fork/stages/names.js";

// files: {rel: text} under a fresh dir; idx: {rel: statement count} as an idx dir next to it
function tree(files, idx = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-place-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.mkdirSync(`${root}.idx`);
  for (const [rel, n] of Object.entries(idx)) {
    const p = path.join(`${root}.idx`, rel + ".json");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ rel, stmts: Array.from({ length: n }, () => []) }));
  }
  return root;
}
const importers = (n, spec, names) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`ui/c${i}.js`, `import { ${names} } from "${spec}";\nexport const c${i} = 1;\n`]));
const place = (R, N, files) => {
  const all = Object.keys(fs.readdirSync(N, { recursive: true }).reduce((o, f) => (fs.statSync(path.join(N, f)).isFile() ? { ...o, [f]: 1 } : o), {}));
  return placement([{ idx: `${R}.idx`, files }], [R], all, N, `${N}.idx`).loc;
};

describe("placement", () => {
  test("a split file's location goes to the half its importers use, not the bigger one", () => {
    // 2.1.301: React and the clipboard code had shared vendor/react/react.js
    const R = tree({ "vendor/react/react.js": "function useState() {}\nfunction setClipboard() {}\nexport { useState, setClipboard };\n", ...importers(20, "../vendor/react/react.js", "useState"), "ui/copy.js": 'import { setClipboard } from "../vendor/react/react.js";\n' });
    const N = tree({ "chunk-hooks.js": "", "chunk-clip.js": "" }, { "chunk-hooks.js": 1, "chunk-clip.js": 1 });
    const loc = place(R, N, {
      "chunk-hooks.js": { binds: [[0, "vendor/react/react.js", 0, 2, 2, "useState", 1]], rbytes: [["vendor/react/react.js", 400, 1000]] },
      "chunk-clip.js": { binds: [[0, "vendor/react/react.js", 1, 2, 2, "setClipboard", 1]], rbytes: [["vendor/react/react.js", 600, 1000]] },
    });
    expect(loc["chunk-hooks.js"]).toBe("vendor/react/react.js");
    expect(loc["chunk-clip.js"]).not.toBe("vendor/react/react.js");
  });

  test("a file nobody much imports is placed by its code", () => {
    const R = tree({ "lib/tool.js": "function a() {}\nfunction b() {}\nexport { a, b };\n", "x.js": 'import { b } from "./lib/tool.js";\n' });
    const N = tree({ "chunk-big.js": "", "chunk-small.js": "" }, { "chunk-big.js": 1, "chunk-small.js": 1 });
    const loc = place(R, N, {
      "chunk-big.js": { binds: [[0, "lib/tool.js", 0, 2, 2, "a", 1]], rbytes: [["lib/tool.js", 900, 1000]] },
      "chunk-small.js": { binds: [[0, "lib/tool.js", 1, 2, 2, "b", 1]], rbytes: [["lib/tool.js", 100, 1000]] },
    });
    expect(loc["chunk-big.js"]).toBe("lib/tool.js");
  });

  test("a merge takes its largest origin, not a small file it swallowed whole", () => {
    // 2.1.301: the session/lodash grab-bag also absorbed the five array helpers
    const R = tree({ "vendor/lodash/is-equal.js": "export { getSessionId };\n", "utils/data/array-helpers.js": "export { unique };\n" });
    const N = tree({ "chunk-merged.js": "" }, { "chunk-merged.js": 1 });
    const loc = place(R, N, {
      "chunk-merged.js": { binds: [], rbytes: [["vendor/lodash/is-equal.js", 60_000, 100_000], ["utils/data/array-helpers.js", 2_000, 2_000]] },
    });
    expect(loc["chunk-merged.js"]).toBe("vendor/lodash/is-equal.js");
  });

  test("a re-export-only file goes where the same names were re-exported", () => {
    const names = Array.from({ length: 12 }, (_, i) => `api${i}`).join(", ");
    const R = tree({ "services/artifacts/index.js": `export { ${names} } from "./impl.js";\n`, "services/mcp/index.js": `export { other } from "../artifacts/impl.js";\n`, "services/artifacts/impl.js": "" },
      { "services/artifacts/index.js": 0, "services/mcp/index.js": 0, "services/artifacts/impl.js": 3 });
    const N = tree({ "chunk-a.js": `export { other } from "./chunk-impl.js";\n`, "chunk-b.js": `export { ${names} } from "./chunk-impl.js";\n`, "chunk-impl.js": "" },
      { "chunk-a.js": 0, "chunk-b.js": 0, "chunk-impl.js": 3 });
    const loc = place(R, N, { "chunk-impl.js": { binds: [], rbytes: [["services/artifacts/impl.js", 1000, 1000]] } });
    expect(loc["chunk-impl.js"]).toBe("services/artifacts/impl.js");
    expect(loc["chunk-b.js"]).toBe("services/artifacts/index.js");
    expect(loc["chunk-a.js"]).toBe("services/mcp/index.js");
  });
});
