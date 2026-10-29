// Patch 68 (cat senses) on fixture snippets in upstream's 2.1.312 shapes: the session's status and
// turn ends, tool starts and ends, typing and submits reach the cat's sense hub. Also the hooks
// the patch calls (meow-pet/session-senses.js), against the generated tree.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/68-cat-senses.js";

const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-pet/session-senses.js`);
const suite = present ? describe : describe.skip;
const { catStatus, turnOutcome, catToolSense, typingColumn } = present ? await import(`${SRC}/meow-pet/session-senses.js`) : {};
const { emit, subscribe, snapshot, drain } = present ? await import(`${SRC}/meow-pet/senses.js`) : {};

const SESSION = `import { useEffect } from "../../vendor/react/react.js";
var selectValue = inputState => inputState.value;
var selectCursorOffset = cursorInput => cursorInput.cursorOffset;
function PromptInput(props) {
  let $ = c(534);
  let {
    ref: inputRef,
    draft,
    onSubmit,
    onExternalEditorActiveChange
  } = props;
  let draftValue = useContextSelector(draft, selectValue);
  let draftCursorPosition = useContextSelector(draft, selectCursorOffset);
  let draftMode = useContextSelector(draft, selectMode);
  onSubmit(draft.value, false);
  return draftCursorPosition;
}
function selectLastTurnEnd(turnState) {
  return turnState.lastTurnEnd;
}
function ProgramStatusReporter(props) {
  let $ = c(5);
  let {
    turn,
    status,
    blockedOn,
    queued
  } = props;
  let lastTurnEnd = useContextSelector(turn, selectLastTurnEnd);
  let loginCompletedCount = useLoginCompletedCount();
  return null;
}
`;

const ENGINE = `import { logEvent } from "./services/analytics.js";
async function executeToolUse(tool, toolUseId, rawToolInput, toolUseContext, canUseTool) {
  let featureName = getToolEventName(tool.name);
  if (bad) {
    logEvent("tengu_tool_use_error", {
      error: tag("InputValidationError"),
      toolName: getToolNameTag(tool.name)
    });
    return [];
  }
  try {
    await tool.call(rawToolInput);
    logFeatureSuccess(featureName);
    logEvent("tengu_tool_use_success", {
      messageID: tag2(messageId),
      toolName: getToolNameTag(tool.name),
      ...getSubagentAttributes(toolUseContext.agentContext),
      isMcp: tool.isMcp ?? false
    });
  } catch (err) {
    logFeatureFailure(featureName, errorCode);
    logEvent("tengu_tool_use_error", {
      ...errorTelemetry,
      error: errorClass
    });
  }
}
function lookupTool(toolNameTag) {
  logEvent("tengu_tool_use_error", {
    errorCode: tag("NO_SUCH_TOOL"),
    toolName: toolNameTag
  });
}
`;

const roots = [];
afterAll(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));
const tree = (files = { "ui/screens/main-session.js": SESSION, "meowcode-engine.js": ENGINE }) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fork-cat-senses-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return openTree(root);
};
const count = (s, needle) => s.split(needle).length - 1;

describe("patch 68: cat senses", () => {
  test("the status reporter reports status, blocked-on and turn ends after its turn-end selector", async () => {
    const t = tree();
    await patch.apply(t);
    const s = t.read("ui/screens/main-session.js");
    expect(s).toMatch(/let lastTurnEnd = useContextSelector\(turn, selectLastTurnEnd\);\n  useCatSessionSense\(status, blockedOn, lastTurnEnd\); \/\/ meowcode: cat senses\n/);
    expect(s).toContain('import { useCatSessionSense, useCatTypingSense, wrapSubmit } from "../../meow-pet/session-senses.js";');
  });
  test("the prompt input wraps its submit handler and reports typing", async () => {
    const t = tree();
    await patch.apply(t);
    const s = t.read("ui/screens/main-session.js");
    expect(s).toMatch(/\} = props;\n  onSubmit = wrapSubmit\(onSubmit\); \/\/ meowcode: cat senses\n  let draftValue/);
    expect(s).toMatch(/let draftCursorPosition = useContextSelector\(draft, selectCursorOffset\);\n  useCatTypingSense\(draftValue, draftCursorPosition\); \/\/ meowcode: cat senses\n/);
  });
  test("the tool executor reports its start, every error and its success; other functions are left alone", async () => {
    const t = tree();
    await patch.apply(t);
    const e = t.read("meowcode-engine.js");
    expect(e).toMatch(/canUseTool\) \{\n  catToolSense\(toolUseContext, tool, "start"\); \/\/ meowcode: cat senses\n/);
    expect(count(e, 'catToolSense(toolUseContext, tool, "end", false);')).toBe(2);
    expect(e).toMatch(/catToolSense\(toolUseContext, tool, "end", true\); \/\/ meowcode: cat senses\n    logEvent\("tengu_tool_use_success"/);
    expect(e.slice(e.indexOf("function lookupTool"))).not.toContain("catToolSense");
    expect(e).toContain('import { catToolSense } from "./meow-pet/session-senses.js";');
  });
  test("apply twice equals apply once, and assert passes", async () => {
    const t = tree();
    await patch.apply(t);
    const once = [t.read("ui/screens/main-session.js"), t.read("meowcode-engine.js")];
    await patch.apply(t);
    expect([t.read("ui/screens/main-session.js"), t.read("meowcode-engine.js")]).toEqual(once);
    await patch.assert(t);
  });
  test("assert throws AnchorMissing on an unpatched tree, and apply on a missing anchor", async () => {
    await expect(patch.assert(tree())).rejects.toBeInstanceOf(AnchorMissing);
    await expect(patch.apply(tree({ "ui/screens/main-session.js": SESSION.replace("return turnState.lastTurnEnd;", "return turnState.other;"), "meowcode-engine.js": ENGINE }))).rejects.toBeInstanceOf(AnchorMissing);
  });
  test("an error log in an unbraced if is refused rather than broken", async () => {
    const bad = ENGINE.replace("  if (bad) {\n    logEvent", "  if (bad)\n    logEvent").replace("    });\n    return [];\n  }\n", "    });\n");
    await expect(patch.apply(tree({ "ui/screens/main-session.js": SESSION, "meowcode-engine.js": bad }))).rejects.toBeInstanceOf(AnchorMissing);
  });
});

suite("session senses", () => {
  test("upstream's statuses map to the cat's", () => {
    expect(catStatus("busy")).toBe("working");
    expect(catStatus("waiting")).toBe("waiting");
    expect(catStatus("idle")).toBe("idle");
    expect(catStatus(undefined)).toBe("idle");
  });
  test("turn ends map to outcomes", () => {
    expect(turnOutcome("completed")).toBe("ok");
    expect(turnOutcome("stopped")).toBe("interrupted");
    expect(turnOutcome({ failure: "x" })).toBe("error");
    expect(turnOutcome(null)).toBe(null);
  });
  test("only the main session's tools reach the cat", () => {
    const off = subscribe(() => {});
    catToolSense({ agentContext: { agentType: "subagent" } }, { name: "Bash" }, "start");
    catToolSense({ agentContext: { agentType: "main" } }, { name: "Bash" }, "start");
    catToolSense({ agentContext: { agentType: "main" } }, { name: "Bash" }, "end", false);
    catToolSense(undefined, undefined, "end", false);
    expect(drain()).toEqual([{ type: "tool", phase: "start", name: "Bash" }, { type: "tool", phase: "end", name: "Bash", ok: false }]);
    off();
  });
  test("the cursor's column is counted from the start of its line", () => {
    expect(typingColumn("hello", 5)).toBe(5);
    expect(typingColumn("ab\ncdef", 5)).toBe(2);
    expect(typingColumn("ab\n", 3)).toBe(0);
  });
});

const logPresent = present && fs.existsSync(`${SRC}/meow-subagent-log.js`);
const { logSubagentLaunch, recordSubagentSettled, resetSubagentLog } = logPresent ? await import(`${SRC}/meow-subagent-log.js`) : {};
(logPresent ? describe : describe.skip)("helpers", () => {
  test("a logged subagent launch and its settle count up and down the cat's helpers", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cat-helpers-"));
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    const off = subscribe(() => {});
    try {
      resetSubagentLog();
      emit({ type: "helpers", delta: -99 });
      logSubagentLaunch({ agentId: "h1", agentType: "general-purpose", description: "d", check: { ok: true, notes: [], outcome: "passed", rules: [] } });
      logSubagentLaunch({ agentId: "h2", agentType: "general-purpose", description: "d", check: { ok: true, notes: [], outcome: "passed", rules: [] } });
      expect(snapshot().helpers).toBe(2);
      recordSubagentSettled("h1", "completed", () => ({}));
      recordSubagentSettled("h1", "completed", () => ({})); // settled once only
      expect(snapshot().helpers).toBe(1);
    } finally {
      emit({ type: "helpers", delta: -99 }); // the hub is shared with later test files
      off();
      fs.rmSync(dir, { recursive: true, force: true });
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });
});
