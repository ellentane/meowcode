// The overlay (tools/fork/lib/overlay.js): private patches and added files kept outside the repo,
// applied by customize as if they were in customize/. Every case uses a made-up overlay in a temp
// directory and never the owner's.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree } from "../tools/fork/lib/patch.js";
import { applyRebrand } from "../tools/fork/lib/rebrand.js";
import { findOverlay, describeOverlay, hashOverlay } from "../tools/fork/lib/overlay.js";
import { forkHash } from "../tools/fork/lib/build-id.js";
import { copyAdded, runPatches, checkTree, loadPatches } from "../tools/fork/stages/customize.js";
import { failingPatches, repairable } from "../tools/fork/stages/repair.js";

const made = [];
afterAll(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const dirWith = (prefix, files = {}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
};
const NOWHERE = path.join(os.tmpdir(), "meowcode-no-overlay-here");

// a tiny patch written the way customize/patches are, helpers imported by their repo path
const GREET = `import { AnchorMissing } from "../../tools/fork/lib/patch.js";
export default {
  id: "greet",
  description: "a made-up overlay patch",
  apply(tree) { tree.write("app.js", tree.read("app.js").replace("hello", "hello, overlay")); },
  assert(tree) { if (!tree.read("app.js").includes("hello, overlay")) throw new AnchorMissing("app.js: no greeting"); },
};
`;
const OWN = (id, file) => `export default { id: "${id}", description: "ours", apply(tree) { tree.write("${file}", "x"); } };\n`;
const overlayWith = (files) => {
  const dir = dirWith("overlay-", files);
  return findOverlay({ MEOWCODE_OVERLAY: dir });
};
const sample = () => overlayWith({ "patches/55-greet.js": GREET, "added/src/meow-extra.js": "export const extra = 1;\n" });
const tree = (files) => openTree(dirWith("overlay-tree-", files));

describe("finding the overlay", () => {
  test("none: no default directory and no MEOWCODE_OVERLAY", () => {
    expect(findOverlay({}, NOWHERE)).toBeNull();
    expect(describeOverlay({}, NOWHERE)).toBe("none");
  });

  test("the default directory is used when MEOWCODE_OVERLAY is unset", () => {
    const dir = dirWith("overlay-default-", { "patches/55-greet.js": GREET });
    expect(findOverlay({}, dir)).toEqual({ dir, source: "default", patches: ["55-greet.js"], added: [] });
    expect(describeOverlay({}, dir)).toBe(`${dir} (default location): 1 patch(es), 0 added file(s)`);
  });

  test("MEOWCODE_OVERLAY wins over the default; empty, off or an empty directory mean none", () => {
    const def = dirWith("overlay-default-", { "patches/55-greet.js": GREET });
    const mine = dirWith("overlay-env-", { "added/src/commands/x.js": "export const x = 1;\n" });
    expect(findOverlay({ MEOWCODE_OVERLAY: mine }, def)).toEqual({ dir: mine, source: "MEOWCODE_OVERLAY", patches: [], added: ["commands/x.js"] });
    expect(findOverlay({ MEOWCODE_OVERLAY: "" }, def)).toBeNull();
    expect(findOverlay({ MEOWCODE_OVERLAY: "off" }, def)).toBeNull();
    const empty = dirWith("overlay-empty-");
    expect(findOverlay({ MEOWCODE_OVERLAY: empty }, def)).toBeNull();
    expect(describeOverlay({ MEOWCODE_OVERLAY: empty }, def)).toBe(`none (MEOWCODE_OVERLAY=${empty})`);
  });

  test("MEOWCODE_OVERLAY naming no directory is an error, not a silent build without it", () => {
    expect(() => findOverlay({ MEOWCODE_OVERLAY: NOWHERE }, NOWHERE)).toThrow(/MEOWCODE_OVERLAY=.* is not a directory/);
    expect(describeOverlay({ MEOWCODE_OVERLAY: NOWHERE }, NOWHERE)).toMatch(/^error: overlay: MEOWCODE_OVERLAY=/);
  });
});

describe("applying it", () => {
  test("its added files join ours and its patch runs, helpers imported as in customize/", async () => {
    const ov = sample();
    const own = dirWith("own-patches-", { "50-own.js": OWN("own", "own.txt") });
    const added = dirWith("own-added-", { "meow-own.js": "export const own = 1;\n" });
    const t = tree({ "app.js": 'console.log("hello");\n' });
    expect(copyAdded(t, { overlay: ov, added }).sort()).toEqual(["meow-extra.js", "meow-own.js"]);
    expect(t.read("meow-extra.js")).toBe("export const extra = 1;\n");
    const results = await runPatches(t, { overlay: ov, dir: own });
    expect(results.map((r) => [r.id, r.ok, r.overlay ?? null])).toEqual([["own", true, null], ["greet", true, ov.dir]]);
    expect(fs.readFileSync(path.join(t.root, "app.js"), "utf8")).toBe('console.log("hello, overlay");\n');
  });

  test("patches run in number order across both sets, and the staged copies are gone after", async () => {
    const ov = overlayWith({ "patches/40-first.js": OWN("first", "a"), "patches/60-last.js": OWN("last", "c") });
    const own = dirWith("own-patches-", { "50-middle.js": OWN("middle", "b") });
    expect((await loadPatches(own, { overlay: ov })).map((p) => p.file)).toEqual(["40-first.js", "50-middle.js", "60-last.js"]);
    const repo = path.resolve(import.meta.dirname, "..");
    expect(fs.readdirSync(repo).filter((f) => f.startsWith(".overlay-"))).toEqual([]);
  });

  test("without an overlay nothing of it is loaded or copied", async () => {
    const own = dirWith("own-patches-", { "50-own.js": OWN("own", "own.txt") });
    const added = dirWith("own-added-", { "meow-own.js": "export const own = 1;\n" });
    expect((await loadPatches(own, { overlay: null })).map((p) => p.id)).toEqual(["own"]);
    expect(copyAdded(tree({}), { overlay: null, added })).toEqual(["meow-own.js"]);
  });

  test("an overlay file or patch may not replace one of ours", async () => {
    const ov = overlayWith({ "patches/50-own.js": OWN("own", "a"), "added/src/meow-own.js": "export const mine = 1;\n" });
    const own = dirWith("own-patches-", { "50-own.js": OWN("own", "own.txt") });
    const added = dirWith("own-added-", { "meow-own.js": "export const own = 1;\n" });
    expect(() => copyAdded(tree({}), { overlay: ov, added })).toThrow(/clash with customize\/added\/src: meow-own\.js/);
    await expect(loadPatches(own, { overlay: ov })).rejects.toMatchObject({ overlay: true });
  });

  test("its added files are under the brand gate like ours", async () => {
    const brand = "Claude" + " Desktop"; // a rebrand.js phrase that must not survive customize
    const ov = overlayWith({ "added/src/meow-extra.js": `export const name = "${brand}";\n` });
    const t = tree({});
    copyAdded(t, { overlay: ov, added: dirWith("own-added-") });
    const { remaining } = await applyRebrand(t, { check: true, quiet: true });
    expect(remaining.map(([term]) => term)).toContain(brand);
  });
});

describe("the build id", () => {
  const repo = () => dirWith("fork-repo-", { "customize/patches/50-own.js": OWN("own", "a"), "tools/fork/cli.js": "x\n", "tools/deminify/lib.js": "y\n" });

  test("covers the overlay's content, and is unchanged when there is none", () => {
    const r = repo();
    const ov = sample();
    const without = forkHash("abc", { repo: r, overlay: null });
    const withIt = forkHash("abc", { repo: r, overlay: ov });
    expect(withIt).not.toBe(without);
    fs.writeFileSync(path.join(ov.dir, "added/src/meow-extra.js"), "export const extra = 2;\n");
    expect(forkHash("abc", { repo: r, overlay: ov })).not.toBe(withIt);
    expect(forkHash("abc", { repo: r, overlay: null })).toBe(without);
  });

  test("an overlay's .git does not count", () => {
    const ov = sample();
    const h = () => { const x = new Bun.CryptoHasher("sha256"); hashOverlay(x, ov); return x.digest("hex"); };
    const before = h();
    fs.mkdirSync(path.join(ov.dir, ".git"));
    fs.writeFileSync(path.join(ov.dir, ".git/HEAD"), "ref: refs/heads/main\n");
    expect(h()).toBe(before);
  });
});

describe("a failing overlay patch", () => {
  test("is reported with the overlay named, and gives repair nothing to take", async () => {
    const ov = sample();
    const t = tree({ "app.js": 'console.log("bye");\n' });
    const gate = await checkTree(t, { overlay: ov, dir: dirWith("own-patches-") });
    expect(gate.ok).toBe(false);
    expect(gate.overlayFailed).toBe(true);
    const line = gate.problems.find((p) => p.includes("greet"));
    expect(line).toBe(`overlay patch greet (${ov.dir}): anchor missing: app.js: no greeting`);
    expect(failingPatches(`customize: 1 problem(s):\n  ${line}`)).toEqual([]);
  });

  test("a failure marked as the overlay's is never handed to repair", () => {
    expect(repairable({ stage: "customize" })).toBe(true);
    expect(repairable({ stage: "customize", overlay: true })).toBe(false);
    expect(repairable({ stage: "build" })).toBe(false);
  });

  test("a patch that does not load names the overlay", async () => {
    const ov = overlayWith({ "patches/55-broken.js": "export default {\n" });
    await expect(loadPatches(dirWith("own-patches-"), { overlay: ov })).rejects.toThrow(new RegExp(`overlay ${ov.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: a patch does not load`));
  });
});
