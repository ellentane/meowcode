// The cat's sense hub (meow-pet/senses.js): what the session tells the cat, kept as ongoing state
// or as moments for the brain to drain. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/senses.js`);
const suite = present ? describe : describe.skip;
const { emit, subscribe, snapshot, drain, isListening, wrapSubmit, setNameForSenses, setScripted, feed } = present
  ? await import(`${SRC}/meow-pet/senses.js`)
  : {};

suite("the sense hub", () => {
  test("does nothing until something listens", () => {
    emit({ type: "tool", phase: "start", name: "Bash" });
    emit({ type: "status", status: "working", blockedOn: null });
    expect(isListening()).toBe(false);
    expect(drain()).toEqual([]);
    expect(snapshot().status).toBe("idle");
  });
  test("ongoing state goes to the snapshot, moments to drain()", () => {
    const off = subscribe(() => {});
    expect(isListening()).toBe(true);
    emit({ type: "status", status: "waiting", blockedOn: "permission" });
    emit({ type: "tool", phase: "end", name: "Bash", ok: false });
    expect(snapshot()).toMatchObject({ status: "waiting", blockedOn: "permission" });
    expect(drain()).toEqual([{ type: "tool", phase: "end", name: "Bash", ok: false }]);
    expect(drain()).toEqual([]);
    off();
    expect(isListening()).toBe(false);
  });
  test("the snapshot has every field", () => {
    expect(Object.keys(snapshot()).sort()).toEqual(["away", "blockedOn", "focused", "helpers", "status", "streaming", "typing"]);
  });
  test("typing, streaming, focus and helpers update the snapshot", () => {
    const off = subscribe(() => {});
    emit({ type: "typing", length: 5, cursor: 3 });
    emit({ type: "streaming", on: true });
    emit({ type: "focus", focused: false });
    emit({ type: "helpers", delta: 1 });
    emit({ type: "helpers", delta: 1 });
    emit({ type: "helpers", delta: -1 });
    expect(snapshot()).toMatchObject({ typing: { length: 5, cursor: 3 }, streaming: true, focused: false, helpers: 1 });
    emit({ type: "typing", length: null });
    emit({ type: "helpers", delta: -5 });
    emit({ type: "focus", focused: true });
    emit({ type: "streaming", on: false });
    expect(snapshot()).toMatchObject({ typing: null, helpers: 0, focused: true, streaming: false });
    off();
  });
  test("subscribers hear about every event", () => {
    let n = 0;
    const off = subscribe(() => n++);
    emit({ type: "turn", outcome: "ok" });
    emit({ type: "focus", focused: true });
    expect(n).toBe(2);
    off();
    drain();
  });
  test("submit text is reduced to whether it names the cat", () => {
    const off = subscribe(() => {});
    setNameForSenses("Mochi");
    emit({ type: "submit", text: "hey Mochi, meow" });
    expect(drain()).toEqual([{ type: "submit", meow: true, named: "mochi" }]);
    emit({ type: "submit", text: "fix the build" });
    expect(drain()).toEqual([{ type: "submit", meow: false, named: null }]);
    setNameForSenses(null);
    off();
  });
  test("Review M4: the app's own name is not a meow", () => {
    const off = subscribe(() => {});
    emit({ type: "submit", text: "update meowcode please" });
    emit({ type: "submit", text: "meowww!" });
    expect(drain().map((m) => m.meow)).toEqual([false, true]);
    off();
  });
  test("the moment queue keeps the newest 64", () => {
    const off = subscribe(() => {});
    for (let i = 0; i < 100; i++) emit({ type: "tool", phase: "start", name: `T${i}` });
    const got = drain();
    expect(got).toHaveLength(64);
    expect(got[0].name).toBe("T36");
    off();
  });
  test("emit never throws, even for junk or a throwing subscriber", () => {
    expect(() => emit(undefined)).not.toThrow();
    expect(() => emit({ type: "nope" })).not.toThrow();
    const off = subscribe(() => { throw new Error("boom"); });
    expect(() => emit({ type: "turn", outcome: "ok" })).not.toThrow();
    off();
    drain();
  });
  test("while scripted, only feed() reaches the hub", () => {
    const off = subscribe(() => {});
    setScripted(true);
    emit({ type: "turn", outcome: "ok" });
    feed({ type: "turn", outcome: "error" });
    expect(drain()).toEqual([{ type: "turn", outcome: "error" }]);
    setScripted(false);
    emit({ type: "turn", outcome: "ok" });
    expect(drain()).toEqual([{ type: "turn", outcome: "ok" }]);
    off();
  });
  test("wrapSubmit returns the same wrapper for the same function, and passes the call through", () => {
    let got = null;
    const f = (text, ...rest) => { got = [text, ...rest]; return 7; };
    expect(wrapSubmit(f)).toBe(wrapSubmit(f));
    const off = subscribe(() => {});
    expect(wrapSubmit(f)("meow", 2)).toBe(7);
    expect(got).toEqual(["meow", 2]);
    expect(drain()).toEqual([{ type: "submit", meow: true, named: null }]);
    off();
    expect(wrapSubmit(undefined)).toBe(undefined);
  });
});
