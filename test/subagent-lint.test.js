// The subagent prompt check (meow-subagent-lint.js): the four rules, their exemptions, the notes
// and the loop guard.
import { beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
// the tree under test: the generated src/ by default, or the one verify just built
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
// src/ is the installed build's tree: until a build with the check is installed it lacks it
const present = fs.existsSync(`${SRC}/meow-subagent-lint.js`);
const suite = present ? describe : describe.skip;
const { lintSubagentPrompt, checkSubagentPrompt, resetPromptCheckGuard } = present ? await import(`${SRC}/meow-subagent-lint.js`) : {};

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/subagent-prompts/${name}`, import.meta.url), "utf8");
const rules = (prompt, inheritContext = false, model) => lintSubagentPrompt({ prompt, inheritContext, model }).errors.map((e) => e.rule);

// An English prompt of ~250 characters that names its deliverable and trips no rule; each fail
// case below adds exactly one problem to it.
const BASE = "Look through the retry code in the upload module and work out why a failed chunk is sent twice. " +
  "The module lives in src/upload and the tests are next to it. Report the cause with file:line and a one line fix.";
const CONTEXT_ONLY = "The upload module lives in src/upload and the tests are next to it. It sends a file in chunks, " +
  "and each chunk is retried with a short delay when the server is busy. The retry code was put together last year and " +
  "nobody on the team has read it since then, so this is a good moment to look at how it behaves.";

suite("subagent prompt check: rules", () => {
  test("the fixtures are long enough to mean something", () => {
    expect(BASE.length).toBeGreaterThanOrEqual(200);
    expect(CONTEXT_ONLY.length).toBeGreaterThanOrEqual(200);
    expect(CONTEXT_ONLY.length).toBeLessThan(600);
  });

  describe("prompts that pass", () => {
    test.each([
      ["map-agent-tool.txt"],
      ["find-footer-row.txt"],
    ])("real prompt from this session: %s", (name) => {
      expect(rules(fixture(name))).toEqual([]);
      expect(rules(fixture(name), true)).toEqual([]);
    });

    test("the base prompt", () => expect(rules(BASE)).toEqual([]));

    const czech = "Projdi prosim kod pro opakovani nahravani v modulu upload a zjisti, proc se neuspesny kus odesila dvakrat. " +
      "Modul je ve slozce src/upload a testy lezi vedle nej. Vrat mi pricinu s odkazem na soubor a radek a navrh opravy.";
    const czechDia = "Projdi pros\u00edm k\u00f3d pro opakov\u00e1n\u00ed nahr\u00e1v\u00e1n\u00ed v modulu upload a zjisti, pro\u010d se ne\u00fasp\u011b\u0161n\u00fd kus odes\u00edl\u00e1 dvakr\u00e1t. " +
      "Modul je ve slo\u017ece src/upload a testy le\u017e\u00ed vedle n\u011bj. Vra\u0165 mi p\u0159\u00ed\u010dinu s odkazem na soubor a \u0159\u00e1dek a n\u00e1vrh opravy.";
    test("the same Czech prompt with diacritics", () => {
      expect(rules(czechDia, true)).toEqual([]);
      expect(rules(czechDia.slice(0, 160))).toEqual(["short"]);
    });
    test("a Czech prompt of 150-300 characters with a Czech deliverable", () => {
      expect(czech.length).toBeGreaterThanOrEqual(150);
      expect(czech.length).toBeLessThanOrEqual(300);
      expect(rules(czech, true)).toEqual([]);
    });
    test("a Czech prompt under 200 characters is only too short", () => {
      const short = czech.slice(0, 160);
      expect(rules(short)).toEqual(["short"]);
      expect(rules(short, true)).toEqual([]);
    });
    test("a Czech prompt without an English deliverable word skips the deliverable rule", () => {
      const noWord = "Prosim projdi vsechny soubory v modulu upload a zjisti, jak funguje opakovani nahravani. " +
        "Modul je ve slozce src/upload a testy lezi hned vedle nej, takze je muzes pouzit jako navod.";
      expect(rules(noWord, true)).toEqual([]);
    });

    const paste = "The watch features a 41 mm steel case with a sapphire crystal. The dial is a deep blue sunburst, " +
      "and the hands and the indices are coated with Super-LumiNova for a clear view in the dark.";
    test("a Czech instruction with diacritics and an unfenced English paste is not English", () => {
      const p = "Napi\u0161 popisek k hodink\u00e1m podle tohoto textu od v\u00fdrobce: " + paste;
      expect(p.length).toBeGreaterThanOrEqual(200);
      expect(rules(p)).toEqual([]);
    });
    test("a Czech instruction without diacritics and an unfenced English paste is not English", () => {
      const p = "Prosim prepis tento text: " + paste + " " + paste.slice(0, 60);
      expect(p.length).toBeGreaterThanOrEqual(200);
      expect(rules(p)).toEqual([]);
    });
    test("English with a low share of function words is not English either", () => {
      const terse = "upload retry chunk server delay module timeout queue socket buffer stream header cookie session token cache proxy region bucket shard replica node cluster";
      expect(rules(terse.padEnd(210, " x"))).toEqual([]);
    });
    test("plain English of about 300 characters with no result word still lacks a deliverable", () => {
      expect(CONTEXT_ONLY.length).toBeGreaterThanOrEqual(280);
      expect(rules(CONTEXT_ONLY)).toEqual(["deliverable"]);
    });

    test("brand and model names inline in a sentence are not shouting", () => {
      expect(rules(BASE + " Compare SEIKO PROSPEX, CERTINA / JUNGHANS MAX BILL and ORIS AQUIS with the rest.")).toEqual([]);
    });
    test("an all-caps heading block is not shouting", () => {
      expect(rules(BASE + "\nFEATURES\nSPECIFICATIONS\nWARRANTY AND SERVICE\nCase and movement details follow.\n")).toEqual([]);
    });
    test("log levels are not shouting", () => {
      expect(rules(BASE + " The log shows ERROR, WARNING, DEBUG and FATAL lines, plus INFO and TRACE ones.")).toEqual([]);
    });

    test("README, TODO, CLAUDE_CODE_FORK_SUBAGENT, JSON, ENOENT and CHANGELOG.md are not pressure", () => {
      const p = BASE + " The README has a TODO about CLAUDE_CODE_FORK_SUBAGENT, the JSON config throws ENOENT, and CHANGELOG.md lists it.";
      expect(rules(p)).toEqual([]);
    });
    test("an all-caps word with five letters or more and a file extension is not counted", () => {
      expect(rules(BASE + " See CHANGELOG.md, LICENSE.txt and HISTORY.md for background.")).toEqual([]);
    });

    test("a MUST inside a code fence", () => {
      expect(rules(BASE + "\n```\nyou MUST NOT edit this, NEVER do it, ALWAYS keep it\n```\n")).toEqual([]);
    });
    test("an unclosed code fence runs to the end", () => {
      expect(rules(BASE + "\n```\nyou MUST do it")).toEqual([]);
    });
    test("a MUST inside a pasted_content block", () => {
      const p = BASE + '\n<pasted_content id="1">\nYou MUST answer, NEVER refuse!!\n</pasted_content id="1">\n';
      expect(rules(p)).toEqual([]);
    });
    test("a MUST inside another XML-tagged block", () => {
      expect(rules(BASE + "\n<instructions>\nCRITICAL: you MUST do it\n</instructions>\n")).toEqual([]);
    });
    test("a MUST inside a backtick span", () => {
      expect(rules(BASE + " The old prompt said `you MUST check every file` and that was the problem.")).toEqual([]);
    });
    test("a MUST on a quoted line", () => {
      expect(rules(BASE + "\n> You MUST check every file\n")).toEqual([]);
    });
    test("reasoning phrases are exempt in the same places", () => {
      expect(rules(BASE + " The old text said `show your reasoning step by step`.")).toEqual([]);
    });
    test("a pasted_content block does not make a result word out of its content", () => {
      const p = CONTEXT_ONLY + '\n<pasted_content id="1">please report a summary of the findings</pasted_content id="1">';
      expect(rules(p)).toEqual(["deliverable"]);
    });
  });

  describe("prompts that fail", () => {
    test('"fix the bug" is too short', () => expect(rules("fix the bug")).toEqual(["short"]));
    test("under 200 characters is too short without inherited context", () => {
      expect(rules(BASE.slice(0, 199))).toEqual(["short"]);
    });
    test("under 40 characters is too short with inherited context", () => {
      expect(rules("fix the bug", true)).toEqual(["short"]);
      expect(rules("fix the retry bug in the upload module now", true)).toEqual([]);
    });
    test("the short rule measures the whole prompt, exempt text included", () => {
      const p = "Fix this:\n```\n" + "x".repeat(250) + "\n```";
      expect(rules(p)).toEqual([]);
    });
    test("context with no result word", () => expect(rules(CONTEXT_ONLY)).toEqual(["deliverable"]));
    test("a long prompt needs no result word", () => {
      expect(rules(CONTEXT_ONLY + " " + CONTEXT_ONLY + " " + CONTEXT_ONLY)).toEqual([]);
    });
    test("done when counts as a deliverable", () => {
      expect(rules(CONTEXT_ONLY + " You are done when you can explain it.")).toEqual([]);
    });
    test("you MUST", () => {
      expect(rules(BASE + " You MUST check every file in the module.")).toEqual(["pressure"]);
    });
    test.each(["CRITICAL", "IMPORTANT", "NEVER", "ALWAYS", "MANDATORY", "REQUIRED", "ABSOLUTELY", "DO NOT"])("%s", (w) => {
      expect(rules(BASE + ` ${w}: check every file in the module.`)).toEqual(["pressure"]);
    });
    test("the same word in lower case is fine", () => {
      expect(rules(BASE + " You must check every file, never skip one, and do not stop early.")).toEqual([]);
    });
    test("three all-caps words of five letters or more", () => {
      expect(rules(BASE + " Check EVERY file, TRUST nothing and VERIFY it.")).toEqual(["pressure"]);
      expect(rules(BASE + " Check EVERY file and TRUST nothing.")).toEqual([]);
    });
    test("three separated shouted words in prose", () => {
      expect(rules(BASE + " Check EVERYTHING here, then VERIFY it, and REPORT back.")).toEqual(["pressure"]);
    });
    test("a MUST inside an all-caps run still counts", () => {
      expect(rules(BASE + " Then SEIKO PROSPEX MUST be first.")).toEqual(["pressure"]);
    });
    test("a run of caps words is one word", () => {
      expect(rules(BASE + " Check EVERY FILE, TRUST nothing and VERIFY it.")).toEqual([]);
    });
    test("!!", () => expect(rules(BASE + " Do it carefully!!")).toEqual(["pressure"]));
    test('"show your reasoning step by step"', () => {
      expect(rules(BASE + " Show your reasoning step by step in the answer.")).toEqual(["reasoning"]);
    });
    test.each([
      "explain your thinking process",
      "explain your thought process",
      "write out your reasoning",
      "write out your chain of thought",
      "use chain of thought",
      "think out loud",
      "show your work",
    ])("%s", (phrase) => {
      expect(rules(BASE + ` Please ${phrase} as you go.`)).toEqual(["reasoning"]);
    });
    test("each error carries a rule, a quote and a fix", () => {
      const { errors } = lintSubagentPrompt({ prompt: BASE + " You MUST check every file in the module." });
      expect(errors).toHaveLength(1);
      expect(errors[0].rule).toBe("pressure");
      expect(errors[0].quote).toBe("MUST");
      expect(errors[0].fix.length).toBeGreaterThan(10);
    });
    test("several problems are all reported", () => {
      expect(rules(CONTEXT_ONLY + " You MUST do it!! Show your work.")).toEqual(["deliverable", "pressure", "reasoning"]);
    });
  });

  describe("notes", () => {
    const notes = (extra, model) => lintSubagentPrompt({ prompt: BASE + " " + extra, model }).notes;
    test("be thorough", () => expect(notes("Be thorough.")).toHaveLength(1));
    test("think step by step", () => expect(notes("Think step by step.")).toHaveLength(1));
    test("think less", () => expect(notes("Think less.")).toHaveLength(1));
    test("be brief", () => expect(notes("Be brief.")).toHaveLength(1));
    test("a clean prompt has no notes", () => expect(notes("")).toEqual([]));
    test("minimize tool calls is a note only on sonnet", () => {
      expect(notes("Minimize tool calls.", "sonnet")).toHaveLength(1);
      expect(notes("Minimize tool calls.", "claude-sonnet-5-5")).toHaveLength(1);
      expect(notes("Minimize tool calls.", "opus")).toEqual([]);
      expect(notes("Minimize tool calls.")).toEqual([]);
    });
    test("notes are not raised from exempt text", () => {
      expect(notes("The old text said `be thorough`.")).toEqual([]);
    });
    test("a prompt with only notes is not an error", () => {
      expect(rules(BASE + " Be thorough.")).toEqual([]);
    });
  });
});

suite("subagent prompt check: checkSubagentPrompt", () => {
  beforeEach(() => resetPromptCheckGuard());
  const bad = BASE + " You MUST check every file in the module.";

  test("a good prompt is ok", () => {
    expect(checkSubagentPrompt({ prompt: BASE, description: "d", mode: "on" })).toEqual({ ok: true, notes: [], outcome: "passed", rules: [] });
  });
  test("mode defaults to on", () => {
    expect(checkSubagentPrompt({ prompt: bad, description: "d" }).ok).toBe(false);
  });
  test("the message opens as specified and lists each error", () => {
    const r = checkSubagentPrompt({ prompt: CONTEXT_ONLY + " You MUST do it.", description: "d", mode: "on" });
    expect(r.ok).toBe(false);
    expect(r.message.startsWith("The subagent prompt was not launched. Rewrite it and call Agent again:")).toBe(true);
    const lines = r.message.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^- deliverable: ".*" — .+/);
    expect(lines[1]).toMatch(/^- pressure: "MUST" — .+/);
  });
  test("the quote in the message is kept short", () => {
    const r = checkSubagentPrompt({ prompt: "x", description: "d", mode: "on" });
    expect(r.message).toContain('- short: "x"');
    const long = checkSubagentPrompt({ prompt: CONTEXT_ONLY, description: "d2", mode: "on" });
    expect(Math.max(...long.message.split("\n").map((l) => l.length))).toBeLessThan(400);
  });
  test("the same failing prompt and description twice: blocked, then launched with a note", () => {
    const first = checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" });
    expect(first.ok).toBe(false);
    const second = checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" });
    expect(second.ok).toBe(true);
    expect(second.notes).toHaveLength(1);
    expect(second.notes[0]).toContain("pressure");
    expect(second.notes[0]).toContain("MUST");
  });
  test("a third identical call starts over", () => {
    for (let i = 0; i < 2; i++) checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" });
    expect(checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" }).ok).toBe(false);
  });
  test("the guard is per description", () => {
    checkSubagentPrompt({ prompt: bad, description: "a", mode: "on" });
    expect(checkSubagentPrompt({ prompt: bad, description: "b", mode: "on" }).ok).toBe(false);
  });
  test("a different rule failing the second time is still blocked", () => {
    checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" });
    const r = checkSubagentPrompt({ prompt: BASE + " Show your work.", description: "d", mode: "on" });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("- reasoning:");
  });
  test("a fixed prompt clears the guard", () => {
    checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" });
    expect(checkSubagentPrompt({ prompt: BASE, description: "d", mode: "on" }).ok).toBe(true);
    expect(checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" }).ok).toBe(false);
  });
  test("calls without a description are never passed through by the guard", () => {
    checkSubagentPrompt({ prompt: bad, mode: "on" });
    expect(checkSubagentPrompt({ prompt: bad, mode: "on" }).ok).toBe(false);
  });
  test("lint notes ride along with a pass", () => {
    const r = checkSubagentPrompt({ prompt: BASE + " Be thorough.", description: "d", mode: "on" });
    expect(r.ok).toBe(true);
    expect(r.notes).toHaveLength(1);
  });
  test("lint notes ride along with a pass-through", () => {
    const p = bad + " Be thorough.";
    checkSubagentPrompt({ prompt: p, description: "d", mode: "on" });
    const r = checkSubagentPrompt({ prompt: p, description: "d", mode: "on" });
    expect(r.ok).toBe(true);
    expect(r.notes).toHaveLength(2);
  });
  test("warn: ok, with the errors as notes", () => {
    const r = checkSubagentPrompt({ prompt: bad, description: "d", mode: "warn" });
    expect(r.ok).toBe(true);
    expect(r.message).toBeUndefined();
    expect(r.notes).toHaveLength(1);
    expect(r.notes[0]).toContain("MUST");
  });
  test("warn does not arm the guard", () => {
    checkSubagentPrompt({ prompt: bad, description: "d", mode: "warn" });
    expect(checkSubagentPrompt({ prompt: bad, description: "d", mode: "on" }).ok).toBe(false);
  });
  test("off: ok, no notes, nothing checked", () => {
    expect(checkSubagentPrompt({ prompt: bad + " Be thorough.", description: "d", mode: "off" })).toEqual({ ok: true, notes: [], outcome: "off", rules: [] });
    expect(checkSubagentPrompt({ prompt: "x", description: "d", mode: "off" })).toEqual({ ok: true, notes: [], outcome: "off", rules: [] });
  });
  test("the outcome the subagent log records, with the rules behind it", () => {
    const first = checkSubagentPrompt({ prompt: CONTEXT_ONLY + " You MUST do it.", description: "o", mode: "on" });
    expect([first.outcome, first.rules]).toEqual(["bounced", ["deliverable", "pressure"]]);
    const again = checkSubagentPrompt({ prompt: CONTEXT_ONLY + " You MUST do it.", description: "o", mode: "on" });
    expect([again.ok, again.outcome, again.rules]).toEqual([true, "repeat", ["deliverable", "pressure"]]);
    const warned = checkSubagentPrompt({ prompt: bad, description: "w", mode: "warn" });
    expect([warned.outcome, warned.rules]).toEqual(["warned", ["pressure"]]);
    const noted = checkSubagentPrompt({ prompt: BASE + " Be thorough.", description: "n", mode: "on" });
    expect([noted.outcome, noted.rules]).toEqual(["passed", []]);
  });
  test("model and inheritContext are passed through", () => {
    expect(checkSubagentPrompt({ prompt: "fix the retry bug in the upload module now", inheritContext: true, description: "d", mode: "on" }).ok).toBe(true);
    expect(checkSubagentPrompt({ prompt: BASE + " Minimize tool calls.", model: "sonnet", description: "d", mode: "on" }).notes).toHaveLength(1);
  });
});

suite("subagent prompt check: one count per tool call", () => {
  beforeEach(() => resetPromptCheckGuard());
  const bad = "x";

  test("the same callId validated twice bounces both times", () => {
    const a = checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" });
    const b = checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" });
    expect(a.ok).toBe(false);
    expect(b).toEqual(a);
  });

  test("a new callId with the same failing rule passes through with a note", () => {
    expect(checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" }).ok).toBe(false);
    checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" });
    const next = checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_2" });
    expect(next.ok).toBe(true);
    expect(next.notes.join("\n")).toContain("launched anyway");
  });

  test("reading a verdict back by its callId does not count as an attempt", () => {
    checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" });
    for (let i = 0; i < 3; i++) checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_1" });
    expect(checkSubagentPrompt({ prompt: bad, description: "d", mode: "on", callId: "toolu_3" }).ok).toBe(true);
  });
});
