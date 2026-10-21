// An agent's own turn effort (meow-turn-effort.js): set by launch, SendMessage or resume, read by
// the request builder, and cleared when a new agent starts under an id an earlier one had.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-turn-effort.js`);
const suite = present ? describe : describe.skip;
const { setOwnTurnEffort, ownTurnEffort, clearOwnTurnEffort } = present ? await import(`${SRC}/meow-turn-effort.js`) : {};

suite("own turn effort", () => {
  test("set, read, and unset by an empty effort", () => {
    setOwnTurnEffort("a1", "low");
    expect(ownTurnEffort("a1")).toBe("low");
    setOwnTurnEffort("a1", undefined);
    expect(ownTurnEffort("a1")).toBeUndefined();
    setOwnTurnEffort("", "high");
    expect(ownTurnEffort("")).toBeUndefined();
  });

  test("a team made again under the same member ids starts without the old effort", () => {
    // SendMessage set it on a teammate; /clear, and the team is made again with the same names
    setOwnTurnEffort("worker@team", "xhigh");
    setOwnTurnEffort("other@team", "low");
    clearOwnTurnEffort("worker@team", undefined);
    expect(ownTurnEffort("worker@team")).toBeUndefined();
    expect(ownTurnEffort("other@team")).toBe("low");
    clearOwnTurnEffort("resumable-1", "other@team");
    expect(ownTurnEffort("other@team")).toBeUndefined();
  });

  test("clearing ids that hold nothing, or aren't ids, changes nothing", () => {
    setOwnTurnEffort("keep", "medium");
    expect(() => clearOwnTurnEffort()).not.toThrow();
    clearOwnTurnEffort(null, 3, "", "nobody");
    expect(ownTurnEffort("keep")).toBe("medium");
    clearOwnTurnEffort("keep");
  });
});
