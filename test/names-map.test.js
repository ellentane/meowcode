// Names maps (tools/fork/stages/names-map.js): the committed recipe for a release's named tree.
// The repo is public and upstream's code is not, so a map may hold our names and the paths and
// counts that find a binding, and nothing else: no code, no literals, no comments.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { MAPS, serialize } from "../tools/fork/stages/names-map.js";
import { encode } from "../tools/fork/names/map-names.js";
import { ModuleModel } from "../tools/deminify/model.js";
import { applyExact } from "../tools/deminify/plan.js";
import { emit } from "../tools/deminify/lib.js";

const maps = fs.existsSync(MAPS) ? fs.readdirSync(MAPS).filter((f) => f.endsWith(".json")).sort() : [];
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
// a file of a release tree: path segments of file-name characters, no spaces or quotes
const PATH = /^(?:[A-Za-z0-9_@+.,-]+\/)*[A-Za-z0-9_@+.,-]+$/;

describe("committed names maps", () => {
  test("there is a map for the pinned release", () => {
    expect(maps).toContain("2.1.337.json");
  });

  for (const f of maps) {
    const text = fs.readFileSync(path.join(MAPS, f), "utf8");
    const map = JSON.parse(text);

    test(`${f}: only names, paths and counts`, () => {
      expect(Object.keys(map)).toEqual(["format", "version", "release", "files"]);
      expect(map.format).toBe(1);
      expect(`${map.version}.json`).toBe(f);
      // the named tree's .release.json: versions, commit ids, the naming model and its time
      for (const [k, v] of Object.entries(map.release)) {
        expect(["version", "from", "sources", "named"]).toContain(k);
        for (const s of [v].flat().flatMap((x) => (typeof x === "object" ? Object.values(x) : [x]))) {
          expect(typeof s).toBe("string");
          expect(s).toMatch(/^[\w.:-]{1,64}$/);
        }
      }
      const bad = [];
      let names = 0;
      for (const [from, entry] of Object.entries(map.files)) {
        if (from.length > 160 || !PATH.test(from)) bad.push(`key ${JSON.stringify(from.slice(0, 80))}`);
        if (!Array.isArray(entry) || entry.length < 1 || entry.length > 2) { bad.push(`${from}: entry is not [path] or [path, names]`); continue; }
        const [to, list = []] = entry;
        if (typeof to !== "string" || to.length > 160 || !PATH.test(to)) bad.push(`${from}: location ${JSON.stringify(String(to).slice(0, 80))}`);
        if (!Array.isArray(list)) { bad.push(`${from}: names are not a list`); continue; }
        for (const x of list) {
          if (typeof x === "number") { if (!Number.isInteger(x) || x < 1) bad.push(`${from}: skip ${x}`); continue; }
          names++;
          if (typeof x !== "string" || x.length > 64 || !IDENT.test(x)) bad.push(`${from}: name ${JSON.stringify(String(x).slice(0, 80))}`);
        }
      }
      expect(bad.slice(0, 20)).toEqual([]);
      expect(names).toBeGreaterThan(0);
    });

    test(`${f}: written in its canonical form (an export of the same tree writes the same bytes)`, () => {
      expect(serialize(map)).toBe(text);
    });
  }
});

describe("a module's names, by binding", () => {
  // the same code before and after naming: map-names.js reads the second, applyExact replays it
  const pristine = `import { a as b } from "./dep.js";
function c(d, e) { const f = d + e; return { f, g: b(f) }; }
const h = (i) => { try { return c(i, 1); } catch (j) { return j; } };
export { c as k, h };
`;
  const named = `import { a as helper } from "./dep.js";
function addPair(left, right) { const f = left + right; return { f, g: helper(f) }; }
const h = (value) => { try { return addPair(value, 1); } catch (error) { return error; } };
export { addPair as k, h };
`;
  const binds = (code) => new ModuleModel(code, "m.js").binds.filter((b) => b.scope !== null);

  test("unchanged bindings are skipped in runs, renamed ones are listed in order", () => {
    const list = encode(binds(pristine).map((b) => b.name), binds(named).map((b) => b.name));
    expect(list.every((x) => typeof x === "number" || IDENT.test(x))).toBe(true);
    expect(list.filter((x) => typeof x === "string").sort()).toEqual(["addPair", "error", "helper", "left", "right", "value"]);
  });

  test("replaying the list on the pristine module gives the named one", () => {
    const list = encode(binds(pristine).map((b) => b.name), binds(named).map((b) => b.name));
    const model = new ModuleModel(pristine, "m.js");
    applyExact(model, list);
    expect(emit(model.ast)).toBe(emit(new ModuleModel(named, "m.js").ast));
  });

  test("a list that runs past the module's bindings is refused", () => {
    expect(() => applyExact(new ModuleModel(pristine, "m.js"), [binds(pristine).length, "x"])).toThrow(/past/);
  });
});

// the release tooling is not in the public tree it exports: this part runs where it is
const MANIFEST = path.join(import.meta.dirname, "..", "tools", "release", "manifest.js");
describe.skipIf(!fs.existsSync(MANIFEST))("release export", () => {
  test("the manifest requires the pinned release's map, and no rule drops it", async () => {
    const M = await import(MANIFEST);
    const file = `tools/fork/names-maps/${M.PINNED_UPSTREAM}.json`;
    expect(M.REQUIRED.map((r) => r.file)).toContain(file);
    const rules = [...M.ALWAYS_EXCLUDE, M.PROVIDER_EXCLUDE].flatMap((r) => r.globs);
    expect(rules.filter((g) => new Bun.Glob(g).match(file))).toEqual([]);
    expect(M.DECLINE_REF_SKIP.some((re) => re.test(file))).toBe(true);
  });
});
