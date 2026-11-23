// Patch 74 (the effort router) on the engine a build produced: where the request builder waits for
// the router, asks it for the level and reports the level it sent; that its assert catches the
// wiring going wrong; and that it rebuilds that engine from one without it.
// Run against a built tree: MEOWCODE_SRC=<the customized tree>. Skipped only where there is no
// tree at all; a tree without the router fails.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import { effortSlice } from "../customize/patches/54-fork-effort.js";
import patch from "../customize/patches/74-effort-router.js";

const SRC = path.resolve(process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname);
const present = fs.existsSync(`${SRC}/meowcode-engine.js`);
const suite = present ? describe : describe.skip;
const ENGINE = "meowcode-engine.js";

const roots = [];
afterAll(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

let built = null;
const engine = () => (built ??= fs.readFileSync(path.join(SRC, ENGINE), "utf8"));

// a tree of one file: the engine as given
function engineTree(text) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "router-patch-"));
  roots.push(root);
  fs.writeFileSync(path.join(root, ENGINE), text);
  return openTree(root);
}

// The engine without this patch: its imports, the wait, the router's level and the report taken
// out again.
function unpatch(text) {
  const out = text
    .replace('import { beforeRequest, levelForRequest } from "./meow-router-session.js";\n', "")
    .replace('import { ensureRouterConfigured } from "./meow-router-query.js";\n', "")
    .replace(/^( *)\/\/ meowcode: effort router: a main request waits[^\n]*\n\1\/\/[^\n]*\n\1if \(\w+\) \{\n\1  try \{\n\1    ensureRouterConfigured\(\);\n\1    await beforeRequest\(\);\n\1  \} catch \{\}\n\1\}\n/m, "")
    .replace(/^( *)\/\/ meowcode: effort router \(meow-router-session\.js\)[^\n]*\n(?:\1\/\/[^\n]*\n)*\1let meowRouter = [^\n]*\n(?:\1  [^\n]*\n)*\1\}\) : undefined;\n/m, "")
    .replace(" ?? meowRouter?.effort;\n", ";\n")
    .replace(/^( *)\/\/ meowcode: effort router: the level this request goes out at[^\n]*\n\1meowRouter\?\.ran\([^\n]*\);\n/m, "");
  if (/meowRouter|\/\/ meowcode: effort router|beforeRequest|ensureRouterConfigured/.test(out)) throw new Error("the engine still holds some of patch 74 after taking it out");
  return out;
}

suite("patch 74: the request builder", () => {
  test("a built engine waits for the router before its effort code, and asks it for the level inside", () => {
    const text = engine();
    const slice = effortSlice(text);
    expect(slice.code.includes("let meowRouter = ")).toBe(true);
    expect(/levelForRequest\(\{\n(?: +[^\n]*\n)*? +hookEffort: \w+\.hookEffortValue,\n/.test(slice.code)).toBe(true);
    expect(/let meowOwnEffort = \w+ === undefined \? undefined : ownTurnEffort\(\w+\.agentId\) \?\? meowRouter\?\.effort;\n/.test(slice.code)).toBe(true);
    // the slice runs synchronously; the wait ends right where it starts
    expect(/beforeRequest|\bawait\b/.test(slice.code)).toBe(false);
    const at = text.indexOf(slice.code);
    expect(text.slice(at - 400, at)).toMatch(/\n( *)if \((\w+)\) \{\n\1  try \{\n\1    ensureRouterConfigured\(\);\n\1    await beforeRequest\(\);\n\1  \} catch \{\}\n\1\}\n$/);
    // on the builder's own main-query test, which leaves out agents and auxiliary sources
    const isMain = /\n *if \((\w+)\) \{\n *try \{\n *ensureRouterConfigured\(\);\n *await beforeRequest\(\);/.exec(text.slice(at - 400, at))[1];
    expect(new RegExp(`let ${isMain} = [\\w$]+\\(\\w+\\.querySource\\) === "main" && !\\w+\\.agentId;\\n`).test(text.slice(0, at))).toBe(true);
    // the level it went out at, where its body's effort is read
    expect(/\n( *)\w+ = \w+\.effort \?\? null;\n\1\/\/ meowcode: effort router: [^\n]*\n\1meowRouter\?\.ran\(\w+ \?\? \w+\);\n/.test(text.slice(at))).toBe(true);
  });

  test("patch 62 no longer touches the request builder", () => {
    const text = engine();
    // the request builder: the top-level function around its effort code
    const at = text.indexOf(effortSlice(text).code);
    const builder = text.slice(Math.max(text.lastIndexOf("\nasync function", at), text.lastIndexOf("\nfunction", at)), text.indexOf("\n}\n", at));
    expect(builder.includes("let meowRouter = ")).toBe(true);
    expect(builder.includes("meowRoute?.ran(")).toBe(false);
    expect(builder.includes("// meowcode: self-routing")).toBe(false);
    expect(/^import \{[^}]*\bmainRouteRequest\b/m.test(text)).toBe(false);
    expect(/\bpatchEngine\b|checkRoutedSlice|mainRouteRequest\(/.test(fs.readFileSync(new URL("../customize/patches/62-self-routing.js", import.meta.url), "utf8"))).toBe(false);
  });

  test("its assert passes on the built engine and catches the wiring going wrong", async () => {
    const text = engine();
    await patch.assert(engineTree(text));
    const broken = {
      "the wait inside the effort code": (t) => t.replace(/^( *)    await beforeRequest\(\);\n/m, "").replace(/^( *)let meowRouter = /m, (m, i) => `${i}await beforeRequest();\n${m}`),
      "the wait not awaited": (t) => t.replace("await beforeRequest();", "beforeRequest();"),
      "a hook's effort not handed on": (t) => t.replace(/(\n +hookEffort: )\w+\.hookEffortValue,\n/, "$1undefined,\n"),
      "the router's level not applied": (t) => t.replace(" ?? meowRouter?.effort;\n", ";\n"),
      "no report of the level sent": (t) => t.replace(/^ *meowRouter\?\.ran\([^\n]*\);\n/m, ""),
      "the runtime not imported": (t) => t.replace('import { beforeRequest, levelForRequest } from "./meow-router-session.js";\n', ""),
    };
    for (const [what, mutate] of Object.entries(broken)) {
      const t = mutate(text);
      expect(t === text, what).toBe(false);
      let err = null;
      try {
        await patch.assert(engineTree(t));
      } catch (e) {
        err = e;
      }
      expect(err, what).toBeInstanceOf(AnchorMissing);
    }
  });

  test("apply rebuilds the built engine from one without the router, and changes nothing the second time", async () => {
    const text = engine();
    const tree = engineTree(unpatch(text));
    await expect(patch.assert(tree)).rejects.toBeInstanceOf(AnchorMissing);
    await patch.apply(tree);
    expect(tree.read(ENGINE) === text).toBe(true);
    await patch.assert(tree);
    await patch.apply(tree);
    expect(tree.read(ENGINE) === text).toBe(true);
  });
});
