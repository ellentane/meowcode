// Every fork that continues its parent's prompt prefix keeps its parent's provider cache key
// (patch 53's fork-key lines and meow-cache-key-id.js; spec 6 (a) and 12, controller rulings 15,
// 40 and 73). The owner's rule is that GPT in Meowcode never uses more plan than in Codex, and a
// fork keyed on a new id sends its parent's whole history uncached.
//   - the Agent tool's two agent contexts, launchForkedSubagent's, and a resumed fork's carry the
//     parent's key as meowCacheKey; the agent's metadata keeps it for the resume;
//   - a session that continues another session's conversation under a new id (--resume
//     --fork-session, a background fork, /branch) keys its main loop on the session it continues,
//     and a later --resume of it finds the same key in its transcript.
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import "./support/provider-env.js";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/53-subagent-context.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { SRC } from "./support/upstream.js";
import { link } from "./upstream-link.js";

const MARK = "// meowcode: context path (a fork keeps its parent's cache key)";
const AGENT_TOOL = "agent/tools/agent-tool.js";
const FORK = "agent/subagents/subagent-fork.js";
const TRANSCRIPT = "agent/remote/turn-stream-transcript.js";
const RESUME = "agent/subagents/subagent-resume.js";
const BRANCH = "sessions/conversation/conversation-branch.js";
const RESTORE = "sessions/resume/session-restore-recordings.js";
// the files the lines go in, with how many each gets
const LINES = { [AGENT_TOOL]: 2, [FORK]: 1, [TRANSCRIPT]: 1, [RESUME]: 1, [BRANCH]: 1, [RESTORE]: 1 };
// every resume flow upstream has: each hands the conversation it loaded to the function the
// resume line is in (with RESTORE's own restoreSession)
const RESUME_FLOWS = ["ui/screens/main-session.js", "ui/screens/resume/resume-picker.js", "agent/remote/headless-session-bootstrap.js"];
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

suite("a forked session keeps its origin's key", () => {
  test("/branch keys the new session on the one it branched from, where it makes the new id", () => {
    const { text, lines } = marked(BRANCH);
    expect(lines.length).toBe(1);
    const [, fork, orig] = /^ *keyForkedSession\((\w+), (\w+)\); /.exec(lines[0]);
    const [genLine, origLine] = prevLines(text, lines[0], 2);
    expect(genLine).toMatch(new RegExp(`^ *let ${esc(fork)} = \\w+\\(\\);$`));
    expect(origLine).toMatch(new RegExp(`^ *let ${esc(orig)} = currentSessionId\\(\\);$`));
    // the branch's messages are written under <fork>, recording <orig> as where they came from
    expect(text).toContain(`sessionId: ${fork},`);
    expect(text).toMatch(new RegExp(`forkedFrom: \\{\\n *sessionId: ${esc(orig)},\\n`));
  });

  test("every resume derives the session's key from the conversation it loaded", () => {
    const { text, lines } = marked(RESTORE);
    expect(lines.length).toBe(1);
    const fn = new RegExp(`\\nfunction (\\w+)\\((\\w+), (\\w+)\\) \\{\\n *keyResumedSession\\(\\2\\); ${esc(MARK)}\\n *if \\(\\3\\) \\{\\n *return;\\n`).exec(text);
    expect(fn).not.toBeNull();
    const name = fn[1];
    expect(text.slice(fn.index, text.indexOf("\n}\n", fn.index))).toContain('"header_rearmed"');
    // restoreSession (startup --resume / --continue, a background fork) and the other three flows
    expect(text).toMatch(new RegExp(`\\n {2,}${name}\\(\\w+\\.messages, \\w+\\);\\n`));
    for (const rel of RESUME_FLOWS) expect(read(rel), rel).toMatch(new RegExp(`\\n +${name}\\([\\w.]+, [^\\n]+\\);\\n`));
  });

  test("a resume of a forked or branched transcript keys the session on the first session of the chain", async () => {
    const { cacheKeyOf, keyResumedSession } = needKeys();
    const sid = session();
    const main = () => ({ agentType: "main", agentId: sid });
    // --resume <a> --fork-session: a's messages as loaded, before the fork writes them anywhere
    keyResumedSession([{ type: "user", sessionId: "a" }, { type: "assistant", sessionId: "a" }, { type: "assistant", sessionId: "a" }]);
    expect(cacheKeyOf(main())).toBe("a");
    expect(cacheKeyOf(undefined)).toBe("a");
    keys._resetSessionKeys();
    // a later --resume of that fork: upstream wrote a's messages into it with requestSessionId
    keyResumedSession([{ type: "assistant", sessionId: sid, requestSessionId: "a" }, { type: "assistant", sessionId: sid }]);
    expect(cacheKeyOf(main())).toBe("a");
    keys._resetSessionKeys();
    // a fork of a fork: the copied messages still name the first session
    keyResumedSession([{ type: "assistant", sessionId: "b", requestSessionId: "a" }, { type: "assistant", sessionId: "b" }]);
    expect(cacheKeyOf(main())).toBe("a");
    keys._resetSessionKeys();
    // a /branch transcript: forkedFrom on every message
    keyResumedSession([{ type: "user", sessionId: sid, forkedFrom: { sessionId: "zzz" } }, { type: "assistant", sessionId: sid, forkedFrom: { sessionId: "a", messageUuid: "m" } }]);
    expect(cacheKeyOf(main())).toBe("a");
    keys._resetSessionKeys();
    // the session's own conversation, or none, leaves it on its own id
    keyResumedSession([{ type: "user", sessionId: "x", requestSessionId: "x" }, { type: "assistant", sessionId: sid }]);
    keyResumedSession([]);
    keyResumedSession(undefined);
    expect(cacheKeyOf(main())).toBe(sid);
    expect(cacheKeyOf(undefined)).toBe(sid);
  });

  test("/branch's own resume, which hands over messages renamed to the new session, keeps the key /branch recorded", () => {
    const { cacheKeyOf, keyForkedSession, keyResumedSession } = needKeys();
    const sid = session();
    keyForkedSession(sid, "branched-from");
    keyResumedSession([{ type: "user", sessionId: sid }, { type: "assistant", sessionId: sid }]);
    expect(cacheKeyOf({ agentType: "main", agentId: sid })).toBe("branched-from");
  });

  test("a forked session's agents and forks: a fresh agent keeps its own id, a fork the origin's", () => {
    const { cacheKeyOf, keyForkedSession } = needKeys();
    const sid = session();
    keyForkedSession(sid, "origin");
    const main = { agentType: "main", agentId: sid };
    expect(cacheKeyOf({ agentId: "child", meowCacheKey: cacheKeyOf(main) })).toBe("origin");
    expect(cacheKeyOf({ agentId: "child" })).toBe("child");
    // runForkedAgent's children of the main loop spread its context
    expect(cacheKeyOf({ ...main, loopId: "loop-1" })).toBe("origin");
  });

  test("a branch of a branch keys on the first session; a session never keys on itself", () => {
    const { cacheKeyOf, keyForkedSession } = needKeys();
    keyForkedSession("b", "a");
    keyForkedSession("c", "b");
    expect(cacheKeyOf({ agentId: "c" })).toBe("a");
    keyForkedSession("a", "c"); // would close a loop: a keys on itself
    expect(cacheKeyOf({ agentId: "a" })).toBe("a");
    keyForkedSession("d", "d");
    keyForkedSession("", "a");
    keyForkedSession("e", undefined);
    expect(cacheKeyOf({ agentId: "d" })).toBe("d");
    expect(cacheKeyOf({ agentId: "e" })).toBe("e");
  });

  test("the provider gets the origin's derived key; the monitor's stream stays the session's own", async () => {
    const { keyForkedSession } = needKeys();
    (await import(`${SRC}/meow-models.js`))._resetRegistry();
    const { foreignFetchContext, cacheKeyOf } = await import(`${SRC}/meow-provider-client.js`);
    const { providerCacheKey } = await import(`${SRC}/meow-provider-cache-key.js`);
    const sid = session();
    keyForkedSession(sid, "origin-1");
    const main = { agentType: "main", agentId: sid };
    expect(foreignFetchContext("openai", { model: "gpt-6.2-sol", agentContext: main })).toMatchObject({ cacheKey: providerCacheKey("origin-1"), streamKey: sid });
    expect(foreignFetchContext("openai", { model: "gpt-6.2-sol", agentContext: undefined })).toMatchObject({ cacheKey: providerCacheKey("origin-1"), streamKey: sid });
    const fork = { agentId: "fork-1", meowCacheKey: cacheKeyOf(main) };
    expect(foreignFetchContext("openai", { model: "gpt-6.2-sol", agentContext: fork })).toMatchObject({ cacheKey: providerCacheKey("origin-1"), streamKey: "fork-1" });
  });

  test("upstream's resume step, run as built, keys the session from what it loaded", async () => {
    const { cacheKeyOf } = needKeys();
    const name = /\nfunction (\w+)\(\w+, \w+\) \{\n *keyResumedSession\(/.exec(read(RESTORE))?.[1];
    expect(name).toBeDefined();
    const rearm = (await link(SRC, RESTORE)).get(name);
    const sid = session();
    rearm([{ type: "assistant", sessionId: "origin-2" }], true); // --fork-session
    expect(cacheKeyOf({ agentType: "main", agentId: sid })).toBe("origin-2");
    keys._resetSessionKeys();
    rearm([{ type: "assistant", sessionId: sid, requestSessionId: "origin-3" }], false); // --resume of the fork
    expect(cacheKeyOf({ agentType: "main", agentId: sid })).toBe("origin-3");
    keys._resetSessionKeys();
    rearm([{ type: "assistant", sessionId: sid }], false); // a session of its own
    expect(cacheKeyOf({ agentType: "main", agentId: sid })).toBe(sid);
  });

  test("upstream's /branch, run as built, keys the new session on the current one's key", async () => {
    const { cacheKeyOf, keyForkedSession } = needKeys();
    const text = read(BRANCH);
    const [line] = marked(BRANCH).lines;
    const fn = /\n(?:async )?function (\w+)\(/g;
    let name = null;
    for (let m; (m = fn.exec(text)) && m.index < text.indexOf(line);) name = m[1];
    const [genLine] = prevLines(text, line, 2);
    const gen = /= (\w+)\(\);$/.exec(genLine)[1];
    const next = /^ *let \w+ = (\w+)\(/.exec(nextLine(text, line))[1];
    const stop = new Error("stop after the key line");
    const branch = (await link(SRC, BRANCH, { [gen]: () => "branch-1", currentSessionId: () => "orig-1", [next]: () => { throw stop; } })).get(name);
    keyForkedSession("orig-1", "root-1"); // the session being branched is itself a fork
    await expect(branch([], undefined, undefined, undefined, undefined)).rejects.toBe(stop);
    expect(cacheKeyOf({ agentType: "main", agentId: "branch-1" })).toBe("root-1");
  });
});

suite("the pure module and the patch", () => {
  test("the patched upstream files import the key functions from the pure module, not the composition root", () => {
    const want = { [AGENT_TOOL]: "cacheKeyOf", [FORK]: "cacheKeyOf", [RESUME]: "cacheKeyOf", [BRANCH]: "keyForkedSession", [RESTORE]: "keyResumedSession" };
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
    await roundTrip(patch, { src: SRC, files: [...Object.keys(LINES), ...RESUME_FLOWS, PLAN_MODE], patchId: "context path (a fork keeps its parent's cache key)" });
  }, 120000);
});
