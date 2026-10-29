// The cat's inner life (meow-pet/mood.js): mood, energy and bond, what changes them, time away,
// and pet.json. Imports the generated tree (MEOWCODE_SRC=<the customized tree>).
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/mood.js`);
const suite = present ? describe : describe.skip;
const { newInner, applyMoment, elapse, petPath, loadPet, savePet, sanitizeName, sanitizeText } = present
  ? await import(`${SRC}/meow-pet/mood.js`)
  : {};

const pet = { type: "interact", action: "pet" };
const dirs = [];
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "meow-pet-"));
  dirs.push(d);
  return d;
};
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const DAY = 24 * 3600 * 1000;

suite("moments", () => {
  test("a pet raises mood 0.08, the next within 10 minutes half as much", () => {
    let s = newInner(0);
    s = applyMoment(s, pet, 1000);
    expect(s.mood).toBeCloseTo(0.28, 5);
    s = applyMoment(s, pet, 2000);
    expect(s.mood).toBeCloseTo(0.32, 5);
    expect(s.counts.pets).toBe(2);
  });
  test("a pet after ten quiet minutes is worth full again", () => {
    let s = newInner(0);
    s = applyMoment(s, pet, 1000);
    s = applyMoment(s, pet, 1000 + 11 * 60 * 1000);
    expect(s.mood).toBeCloseTo(0.36, 5);
  });
  test("treats raise mood with the same halving and give energy", () => {
    let s = { ...newInner(0), energy: 0.5 };
    s = applyMoment(s, { type: "interact", action: "treat" }, 1000);
    s = applyMoment(s, { type: "interact", action: "treat" }, 2000);
    expect(s.mood).toBeCloseTo(0.275, 5);
    expect(s.energy).toBeCloseTo(0.8, 5);
    expect(s.counts.treats).toBe(2);
  });
  test("play, turns and tool errors move mood by the pinned deltas", () => {
    const after = (m) => applyMoment(newInner(0), m, 1000).mood;
    expect(after({ type: "interact", action: "play" })).toBeCloseTo(0.26, 5);
    expect(after({ type: "turn", outcome: "ok" })).toBeCloseTo(0.23, 5);
    expect(after({ type: "turn", outcome: "error" })).toBeCloseTo(0.12, 5);
    expect(after({ type: "tool", phase: "end", name: "Bash", ok: false })).toBeCloseTo(0.16, 5);
    expect(after({ type: "tool", phase: "end", name: "Bash", ok: true })).toBeCloseTo(0.2, 5);
    expect(after({ type: "turn", outcome: "interrupted" })).toBeCloseTo(0.2, 5);
  });
  test("mood stays within -1..1", () => {
    let s = newInner(0);
    for (let i = 0; i < 40; i++) s = applyMoment(s, { type: "turn", outcome: "error" }, i);
    expect(s.mood).toBe(-1);
  });
  test("bond grows at most 0.05 per calendar day", () => {
    let s = newInner(0);
    for (let i = 0; i < 20; i++) s = applyMoment(s, pet, i * 1000);
    expect(s.bond).toBeCloseTo(0.05, 5);
    for (let i = 0; i < 3; i++) s = applyMoment(s, pet, DAY * 2 + i * 1000);
    expect(s.bond).toBeCloseTo(0.08, 5);
  });
  test("does not change the state it is given, and ignores junk", () => {
    const s = newInner(0);
    const copy = structuredClone(s);
    applyMoment(s, pet, 1000);
    expect(s).toEqual(copy);
    expect(applyMoment(s, undefined, 1000)).toEqual(copy);
  });
});

suite("time away", () => {
  test("two hours away: rested and back toward content, nothing lower than before", () => {
    let s = { ...newInner(0), energy: 0.3, mood: 0.9 };
    s = elapse(s, 7200, { asleep: true, active: false });
    expect(s.energy).toBe(1);
    expect(s.mood).toBeLessThan(0.9);
    expect(s.mood).toBeGreaterThanOrEqual(0.2);
  });
  test("a low mood recovers toward content with a 30 minute half-life", () => {
    const s = elapse({ ...newInner(0), mood: -0.6 }, 1800, { asleep: true, active: false });
    expect(s.mood).toBeCloseTo(-0.2, 5);
  });
  test("energy drains 0.25 an hour active and 0.1 idle awake", () => {
    expect(elapse(newInner(0), 3600, { asleep: false, active: true }).energy).toBeCloseTo(0.75, 5);
    expect(elapse(newInner(0), 3600, { asleep: false, active: false }).energy).toBeCloseTo(0.9, 5);
    expect(elapse({ ...newInner(0), energy: 0.1 }, 36000, { asleep: false, active: true }).energy).toBe(0);
  });
  test("Review Focus 2: elapse handles a negative or absurd gap without NaN", () => {
    for (const gap of [-50, NaN, Infinity, 1e12]) {
      const s = elapse(newInner(0), gap, { asleep: false, active: false });
      expect(Number.isFinite(s.mood) && Number.isFinite(s.energy)).toBe(true);
      expect(s.energy).toBeGreaterThanOrEqual(0);
    }
  });
});

suite("pet.json", () => {
  test("petPath follows CLAUDE_CONFIG_DIR, else ~/.claude", () => {
    expect(petPath({ CLAUDE_CONFIG_DIR: "/c", HOME: "/h" })).toBe("/c/meowcode/pet.json");
    expect(petPath({ HOME: "/h" })).toBe("/h/.claude/meowcode/pet.json");
  });
  test("save then load gives the same cat back", () => {
    const file = path.join(tmp(), "meowcode", "pet.json");
    const s = { ...applyMoment(newInner(5), pet, 1000), name: "Mochi" };
    savePet(file, s);
    const { inner, broken } = loadPet(file, 9000);
    expect(broken).toBe(false);
    expect(inner).toEqual(s);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["pet.json"]);
  });
  test("no file means a new cat", () => {
    const { inner, broken } = loadPet(path.join(tmp(), "pet.json"), 42);
    expect(broken).toBe(false);
    expect(inner).toEqual(newInner(42));
  });
  test("a damaged file is moved aside and the cat starts fresh", () => {
    const file = path.join(tmp(), "pet.json");
    fs.writeFileSync(file, "{nope");
    const { inner, broken } = loadPet(file, 42);
    expect(broken).toBe(true);
    expect(inner.name).toBe(null);
    expect(fs.existsSync(`${file}.broken`)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });
  test("missing or out-of-range fields fall back per field", () => {
    const file = path.join(tmp(), "pet.json");
    fs.writeFileSync(file, JSON.stringify({ v: 1, name: "Mochi", mood: "x", energy: 9, bond: 0.4, counts: { pets: -3, treats: 2 } }));
    const { inner, broken } = loadPet(file, 42);
    expect(broken).toBe(false);
    expect(inner).toMatchObject({ name: "Mochi", mood: 0.2, energy: 1, bond: 0.4, lastSeen: 42, born: 42, counts: { pets: 0, treats: 2, plays: 0 } });
  });
  test("a name in the file passes through sanitizeName", () => {
    const file = path.join(tmp(), "pet.json");
    fs.writeFileSync(file, JSON.stringify({ v: 1, name: "\x1b]0;pwned\x07Mo\nchi" }));
    expect(loadPet(file, 1).inner.name).toBe("Mochi");
  });
});

suite("sanitizeName", () => {
  test("keeps ordinary names, trimmed", () => {
    expect(sanitizeName("  Mochi ")).toBe("Mochi");
    expect(sanitizeName("Sir Fluff")).toBe("Sir Fluff");
    expect(sanitizeName("猫ちゃん")).toBe("猫ちゃん");
  });
  test("strips control characters and escape sequences", () => {
    expect(sanitizeName("\x1b[31mevil\x1b[0m")).toBe("evil");
    expect(sanitizeName("a\x07b\x9bc\u202ed")).toBe("abcd");
  });
  test("Review M6: any text shown in /cat is cleaned and cut to length", () => {
    expect(sanitizeText("\x1b]0;x\x07my-project\n", 40)).toBe("my-project");
    expect(sanitizeText("a".repeat(60), 40)).toBe("a".repeat(39) + "…");
    expect(sanitizeText(undefined, 40)).toBe(null);
  });
  test("refuses empty and over-long names", () => {
    expect(sanitizeName("")).toBe(null);
    expect(sanitizeName("\x1b[0m  ")).toBe(null);
    expect(sanitizeName("x".repeat(21))).toBe(null);
    expect(sanitizeName("x".repeat(20))).toBe("x".repeat(20));
    expect(sanitizeName(undefined)).toBe(null);
  });
});
