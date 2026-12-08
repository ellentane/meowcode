import "./support/provider-env.js";
// The provider modules import each other in a cycle (meow-openai-auth.js imports meow-models.js,
// which imports the auth modules back), so a class one of them extends at load time must come from
// a leaf with no imports: otherwise whichever module loads first decides whether `extends` meets an
// uninitialised binding. Each module here is imported first in a fresh process and must load.
// Run against a built tree with MEOWCODE_SRC=<tree>; without one, against customize/added/src.
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ProviderAuthError as FromOpenAI, fsyncDir as fsyncFromOpenAI, providersDir as dirFromOpenAI } from "../customize/added/src/meow-openai-auth.js";
import { loopbackOverride as loopbackFromWire } from "../customize/added/src/meow-openai-wire.js";
import { ProviderAuthError, fsyncDir, loopbackOverride, providersDir } from "../customize/added/src/meow-provider-errors.js";

const ADDED = path.join(new URL(".", import.meta.url).pathname, "..", "customize", "added", "src");
const SRC = process.env.MEOWCODE_SRC ? path.resolve(process.env.MEOWCODE_SRC) : ADDED;

const FIRST = ["meow-openai-auth.js", "meow-gemini-auth.js", "meow-gemini-models.js", "meow-models.js"];

// Every module a source names: `import ... from "x"`, a bare `import "x"`, `export ... from "x"`,
// over any number of lines, with or without a space before the quote (`import"x"`, `from"x"`).
const moduleSpecifiers = (text) =>
  [...text.matchAll(/^\s*(?:import\s*(?:[^"';]*?\s+from\s*)?|export\s+[^"';]*?\s+from\s*)(["'])([^"']+)\1/gm)].map((m) => m[2]);

test("the specifier scan sees every static form", () => {
  expect(moduleSpecifiers('import a from "./a.js";\nimport "./b.js";\nimport {\n  c,\n  d,\n} from \'./c.js\';\nexport { e } from "./e.js";\nexport * from "./f.js";\nconst x = "import y";\nimport"./g.js";\nimport h from"./h.js";\nexport { i } from"./i.js";'))
    .toEqual(["./a.js", "./b.js", "./c.js", "./e.js", "./f.js", "./g.js", "./h.js", "./i.js"]);
});
test("the leaf module imports only node built-ins, and meow-openai-auth.js hands out the same class", () => {
  const text = fs.readFileSync(path.join(ADDED, "meow-provider-errors.js"), "utf8");
  expect(moduleSpecifiers(text).filter((s) => !s.startsWith("node:"))).toEqual([]);
  expect(text).not.toMatch(/\bimport\(|\brequire\(/);
  expect(FromOpenAI).toBe(ProviderAuthError);
  expect(dirFromOpenAI).toBe(providersDir);
  expect(fsyncFromOpenAI).toBe(fsyncDir);
  expect(loopbackFromWire).toBe(loopbackOverride);                    // one loopback rule for every provider
  const e = new ProviderAuthError({ kind: "terminal", code: "x", message: "m" });
  expect([e instanceof Error, e.name, e.message, e.failure]).toEqual([true, "ProviderAuthError", "m", { kind: "terminal", code: "x", message: "m" }]);
});

for (const mod of FIRST) {
  test(`${mod} loads when it is the first module imported`, async () => {
    const file = path.join(SRC, mod);
    const proc = Bun.spawn(["bun", "-e", `await import(${JSON.stringify(file)}); console.log("loaded");`], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, out: out.trim(), err: code === 0 ? "" : err }).toEqual({ code: 0, out: "loaded", err: "" });
  });
}
