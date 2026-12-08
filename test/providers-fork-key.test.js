// Every fork that continues its parent's prompt prefix keeps its parent's provider cache key
// (patch 53's fork-key lines and meow-cache-key-id.js; spec 6 (a) and 12, controller rulings 15
// and 40). The owner's rule is that GPT in Meowcode never uses more plan than in Codex, and a
// fork keyed on a new id sends its parent's whole history uncached.
// The Agent tool's two agent contexts, launchForkedSubagent's, and a resumed fork's carry the
// parent's key as meowCacheKey; the agent's metadata keeps it for the resume.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import "./support/provider-env.js";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/53-subagent-context.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { SRC } from "./support/upstream.js";

const MARK = "// meowcode: context path (a fork keeps its parent's cache key)";
const AGENT_TOOL = "agent/tools/agent-tool.js";
const FORK = "agent/subagents/subagent-fork.js";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
// the files the lines go in, with how many each gets
const LINES = { [AGENT_TOOL]: 2, [FORK]: 1, [TRANSCRIPT]: 1, [RESUME]: 1 };
// what patch 53 reads besides the files it edits: the plan-mode model's module
const PLAN_MODE = "services/api/cloud/cloud-provider-cache.js";

const present = fs.existsSync(path.join(SRC, AGENT_TOOL)) && fs.existsSync(path.join(SRC, "meow-provider-client.js"));
const suite = present ? describe : describe.skip;

const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const marked = (rel) => {
  const text = read(rel);
  return { text, lines: text.split("\n").filter((l) => l.includes(MARK)) };
};
const nextLine = (text, l) => text.slice(text.indexOf(l) + l.length + 1).split("\n")[0];
const prevLines = (text, l, n) => text.slice(0, text.indexOf(l)).split("\n").slice(-n - 1, -1);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// the pure module: absent from a tree built before this task, so its tests fail there, not the file
const keys = present ? await import(path.join(SRC, "meow-cache-key-id.js")).catch(() => null) : null;
const needKeys = () => {
  expect(keys, "meow-cache-key-id.js is not in the tree").not.toBeNull();
  return keys;
};
const session = present ? (await import(path.join(SRC, "vendor/lodash/is-equal.js"))).currentSessionId : () => "";

beforeEach(() => keys?._resetSessionKeys?.());
afterAll(() => removeTrees());

suite("a fork of an agent keeps its parent's key", () => {
  test("the Agent tool's two contexts carry the parent's key on the fork path", () => {
    const { text, lines } = marked(AGENT_TOOL);
    expect(lines.length).toBe(2);
    // the fork flag: set by the context path (true only on the fork path), right before its block
    const flag = /^ *let (\w+) = \w+ && \w+;\n *\/\/ meowcode: context path: /m.exec(text)?.[1];
    expect(flag).toBeDefined();
    for (const l of lines) {
      const [, fork, tuc] = /^ *\.\.\.\((\w+) && \{ meowCacheKey: cacheKeyOf\((\w+)\.agentContext\) \}\), /.exec(l);
      expect(fork).toBe(flag);
      expect(nextLine(text, l)).toMatch(new RegExp(`^ *\\.\\.\\.\\(${fork} && \\w+\\(${tuc}\\.agentContext\\) && \\{$`));
    }
  });

  test("launchForkedSubagent's context (/fork, /subtask, /btw, artifact comments) carries the parent's key", () => {
    const { text, lines } = marked(FORK);
    expect(lines.length).toBe(1);
    const [, tuc] = /^ *meowCacheKey: cacheKeyOf\((\w+)\.agentContext\), /.exec(lines[0]);
    expect(nextLine(text, lines[0])).toMatch(new RegExp(`^ *\\.\\.\\.\\(isMainSessionSubagent\\(${tuc}\\.agentContext\\) && \\{$`));
    // the same context whose messages the fork continues
    expect(text).toContain(`forkContextMessages: ${tuc}.messages,`);
  });

  test("the key is kept in the agent's metadata, and a resumed fork takes it back", () => {
    const meta = marked(TRANSCRIPT), resume = marked(RESUME);
    expect(meta.lines.length).toBe(1);
    expect(meta.lines[0]).toMatch(/^ *\.\.\.\(typeof \w+\?\.agentContext\?\.meowCacheKey === "string" && \{ meowCacheKey: \w+\.agentContext\.meowCacheKey \}\), /);
    expect(resume.lines.length).toBe(1);
    expect(nextLine(resume.text, resume.lines[0])).toMatch(/^ *invocationKind: "resume",$/);
    expect(resume.lines[0]).toMatch(/^ *\.\.\.\(\w+ && \{ meowCacheKey: typeof \w+\?\.meowCacheKey === "string" \? \w+\.meowCacheKey : cacheKeyOf\(undefined\) \}\), /);
  });

  test("the metadata line reads the override the run builds its context from, as the sidecar's second field", () => {
    const { text, lines } = marked(TRANSCRIPT);
    const [, override] = /^ *\.\.\.\(typeof (\w+)\?\.agentContext/.exec(lines[0]);
    const [before] = prevLines(text, lines[0], 2).slice(-1);
    expect(prevLines(text, lines[0], 2)[0]).toMatch(/^ *persistAgentMetadata\(\w+, \w+, \{$/);
    expect(before).toMatch(/^ *agentType: \w+\.agentType,$/);
    expect(text).toMatch(new RegExp(`createChildToolUseContext\\(\\w+, \\{\\n(?: [^\\n]*\\n)*? +agentContext: ${esc(override)}\\?\\.agentContext \\?\\? `));
  });

  test("the resume line reads the resume's own fork flag and sidecar", () => {
    const { text, lines } = marked(RESUME);
    const [, isFork, meta] = /^ *\.\.\.\((\w+) && \{ meowCacheKey: typeof (\w+)\?\.meowCacheKey/.exec(lines[0]);
    const head = text.slice(0, text.indexOf(lines[0]));
    // `let { ..., meta: <meta>, ..., isResumedFork: <isFork>, ... } = <admission>;` at the function's own level
    expect(head).toMatch(new RegExp(`\\n  let \\{\\n(?:    [^\\n]*\\n)*?    meta: ${esc(meta)},\\n(?:    [^\\n]*\\n)*?    isResumedFork: ${esc(isFork)},\\n(?:    [^\\n]*\\n)*?  \\} = \\w+;\\n`));
  });

  test("the spread gives a fork the parent's key and nothing otherwise", async () => {
    const { cacheKeyOf } = await import(`${SRC}/meow-provider-client.js`);
    const ctx = (fork, parent) => ({ agentId: "child", ...(fork && { meowCacheKey: cacheKeyOf(parent) }) });
    expect(cacheKeyOf(ctx(true, { agentId: "sess-1" }))).toBe("sess-1");
    expect(cacheKeyOf(ctx(true, ctx(true, { agentId: "sess-1" })))).toBe("sess-1"); // a fork of a fork
    expect(cacheKeyOf(ctx(false, { agentId: "sess-1" }))).toBe("child");
  });

  test("a resumed fork keeps the key it ran on; one from an older build keys on the session", () => {
    const { cacheKeyOf } = needKeys();
    const resumed = (isFork, meta) => ({ agentId: "fork-1", ...(isFork && { meowCacheKey: typeof meta?.meowCacheKey === "string" ? meta.meowCacheKey : cacheKeyOf(undefined) }) });
    expect(cacheKeyOf(resumed(true, { meowCacheKey: "parent-1" }))).toBe("parent-1");
    expect(cacheKeyOf(resumed(true, {}))).toBe(session());
    expect(cacheKeyOf(resumed(true, null))).toBe(session());
    expect(cacheKeyOf(resumed(false, { meowCacheKey: "parent-1" }))).toBe("fork-1");
  });
});

suite("the pure module and the patch", () => {
  test("the patched upstream files import the key functions from the pure module, not the composition root", () => {
    const want = { [AGENT_TOOL]: "cacheKeyOf", [FORK]: "cacheKeyOf", [RESUME]: "cacheKeyOf" };
    for (const [rel, name] of Object.entries(want)) {
      const text = read(rel);
      expect(text, rel).toMatch(new RegExp(`^import \\{ ${name} \\} from "[./]*meow-cache-key-id\\.js";$`, "m"));
      expect(text, rel).not.toContain("meow-provider-client.js");
    }
    // the composition root still hands cacheKeyOf out
    expect(read("meow-provider-client.js")).toMatch(/^export \{ cacheKeyOf \};$/m);
    // nothing runs on import: the module imports only the session id reader
    const own = read("meow-cache-key-id.js");
    expect(own.match(/^import [^\n]*$/gm)).toEqual(['import { currentSessionId } from "./vendor/lodash/is-equal.js";']);
    expect(/[^\x00-\x7f]/.test(own)).toBe(false);
  });

  test("each file has exactly its lines", () => {
    for (const [rel, n] of Object.entries(LINES)) expect(marked(rel).lines.length, rel).toBe(n);
  });

  test("patch 53 puts the fork-key lines back exactly, and a second apply changes nothing", async () => {
    await roundTrip(patch, { src: SRC, files: [...Object.keys(LINES), PLAN_MODE], patchId: "context path (a fork keeps its parent's cache key)" });
  }, 120000);
});
