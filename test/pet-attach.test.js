// Whether a background session has a terminal attached (meow-pet/attach.js), read from upstream's
// attacher caps. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/attach.js`);
const suite = present ? describe : describe.skip;
const { attachState } = present ? await import(`${SRC}/meow-pet/attach.js`) : {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BG = { CLAUDE_CODE_SESSION_KIND: "bg" };

// upstream's session state as attach.js reads it
function fakeSession() {
  let caps = null;
  const subs = new Set();
  return {
    module: { getAttacherCaps: () => caps, subscribeAttacherCapsChanged: (fn) => (subs.add(fn), () => subs.delete(fn)) },
    set(next) {
      caps = next;
      subs.forEach((fn) => fn(next));
    },
  };
}

suite("attachState", () => {
  test("a session in its own terminal is always attached: no state at all", () => {
    expect(attachState({})).toBe(null);
  });

  test("a background session follows the attacher caps and says when they change", async () => {
    const s = fakeSession();
    const a = attachState(BG, async () => s.module);
    let told = 0;
    a.subscribe(() => told++);
    expect(a.attached()).toBe(false);
    await sleep(5);
    s.set({ terminal: "kitty" });
    expect(a.attached()).toBe(true);
    s.set(null);
    expect(a.attached()).toBe(false);
    expect(told).toBeGreaterThanOrEqual(2);
  });

  test("the attached terminal shows kitty graphics when it is kitty or ghostty outside a multiplexer; each attach is counted", async () => {
    const s = fakeSession();
    const a = attachState(BG, async () => s.module);
    await sleep(5);
    expect(a.kitty()).toBe(false);
    expect(a.generation()).toBe(0);
    s.set({ terminal: "kitty", mux: null });
    expect(a.kitty()).toBe(true);
    expect(a.generation()).toBe(1);
    s.set({ terminal: "kitty", mux: null, systemTheme: "dark" }); // still the same attach
    expect(a.generation()).toBe(1);
    // another terminal attached while the first still is: a new attach
    s.set({ terminal: "kitty", mux: "tmux" });
    expect(a.kitty()).toBe(false);
    expect(a.generation()).toBe(2);
    s.set({ terminal: "ghostty", mux: null });
    expect(a.kitty()).toBe(true);
    s.set({ terminal: "alacritty", mux: null });
    expect(a.kitty()).toBe(false);
    expect(a.generation()).toBe(4);
    s.set(null);
    expect(a.kitty()).toBe(false);
    s.set({ terminal: "kitty(0.35.2)", mux: null });
    expect(a.kitty()).toBe(true);
    expect(a.generation()).toBe(5);
  });

  test("a tree without the caps leaves the background session detached", async () => {
    const a = attachState(BG, async () => {
      throw new Error("moved");
    });
    await sleep(5);
    expect(a.attached()).toBe(false);
    const b = attachState(BG, async () => ({}));
    await sleep(5);
    expect(b.attached()).toBe(false);
  });

  test("the tree has the caps where attach.js reads them", async () => {
    const m = await import(`${SRC}/vendor/lodash/is-equal.js`);
    expect(typeof m.getAttacherCaps).toBe("function");
    expect(typeof m.subscribeAttacherCapsChanged).toBe("function");
  });
});
