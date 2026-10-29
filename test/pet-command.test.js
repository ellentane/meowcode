// /cat (commands/cat-command.js): what it says and what it asks the runtime to do. The runtime is a
// stand-in that records calls. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/commands/cat-command.js`);
const suite = present ? describe : describe.skip;
const { catCommandText } = present ? await import(`${SRC}/commands/cat-command.js`) : {};
const { newInner } = present ? await import(`${SRC}/meow-pet/mood.js`) : {};

function fakeRuntime({ holding = true, room = null, behavior = "sit", inner, hidden = false, broken = false } = {}) {
  const calls = [];
  return {
    calls,
    interact(action, args) {
      calls.push([action, args]);
      if (action === "name") return holding && Boolean(args?.name);
      if (["off", "on", "come"].includes(action)) return true;
      return holding;
    },
    status: () => ({ holding, room, behavior, inner: inner ?? newInner(0), mode: "adaptive", hidden, dead: false, broken }),
  };
}

suite("/cat", () => {
  test("/cat names it and refuses junk", () => {
    const rt = fakeRuntime();
    const inner = newInner(0);
    expect(catCommandText(["name", "Mochi"], rt, inner)).toContain("Mochi");
    expect(rt.calls.at(-1)).toEqual(["name", { name: "Mochi" }]);
    const evil = catCommandText(["name", "\x1b[31mevil\x1b[0m"], rt, inner);
    expect(evil).toContain("evil");
    expect(evil).not.toContain("\x1b");
    expect(catCommandText(["name", "x".repeat(200)], rt, inner)).toMatch(/1-20 characters/);
    expect(catCommandText(["name", ""], rt, inner)).toMatch(/1-20 characters/);
    expect(catCommandText(["name"], rt, inner)).toMatch(/1-20 characters/);
    expect(catCommandText(["name", "Sir", "Fluff"], rt, inner)).toContain("Sir Fluff");
  });
  test("/cat in a window without the cat says where it is", () => {
    const rt = fakeRuntime({ holding: false, room: { id: "1234-abcdef", title: "meowcode-src" } });
    expect(catCommandText(["pet"], rt, newInner(0))).toContain("The cat is in meowcode-src");
    expect(catCommandText(["pet"], rt, { ...newInner(0), name: "Mochi" })).toContain("Mochi is in meowcode-src");
    expect(catCommandText(["treat"], fakeRuntime({ holding: false }), newInner(0))).toContain("another window");
  });
  test("/cat status speaks in its own words", () => {
    const inner = { ...newInner(0), name: "Mochi", mood: 0.6, energy: 0.2 };
    const out = catCommandText([], fakeRuntime({ inner }), inner);
    expect(out).toContain("Mochi");
    expect(out).toMatch(/barely keep its eyes open|ready for a nap|yawning/);
  });
  test("pet, play, treat, nap, wake, come, off and on reach the runtime", () => {
    for (const action of ["pet", "play", "treat", "nap", "wake", "come", "off", "on"]) {
      const rt = fakeRuntime({ holding: action !== "come" }); // come: only from a window without the cat
      const out = catCommandText([action], rt, newInner(0));
      expect(rt.calls.at(-1)?.[0]).toBe(action);
      expect(out.length).toBeGreaterThan(0);
    }
  });
  test("/cat come where the cat already is says so; elsewhere it is on its way", () => {
    expect(catCommandText(["come"], fakeRuntime(), newInner(0))).toMatch(/right here/);
    expect(catCommandText(["come"], fakeRuntime({ holding: false }), newInner(0))).toMatch(/on its way/);
  });
  test("a damaged memory file is mentioned once", () => {
    const out = catCommandText([], fakeRuntime({ broken: true }), newInner(0));
    expect(out).toContain("pet.json.broken");
  });
  test("no runtime: the cat is off", () => {
    expect(catCommandText([], null, null)).toMatch(/off/);
    expect(catCommandText(["pet"], null, null)).toMatch(/\/config/);
  });
  test("anything else shows the usage", () => {
    expect(catCommandText(["dance"], fakeRuntime(), newInner(0))).toMatch(/^Usage: \/cat/);
  });
});
