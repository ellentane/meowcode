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
import { AnchorMissing } from "../tools/fork/lib/patch.js";
import { removeTrees, roundTrip, treeFrom } from "./support/patch-tree.js";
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
// what patch 53 reads besides the files it edits: the plan-mode model's module, and the session
// switches the resume step must follow (the move to another session id, the resume-or-fork decision)
const PLAN_MODE = "services/api/cloud/cloud-provider-cache.js";
const SWITCHES = ["vendor/lodash/is-equal.js", "sessions/tasks/resolve-session-resume.js"];
const ASSERT_FILES = [...Object.keys(LINES), ...RESUME_FLOWS, PLAN_MODE, ...SWITCHES];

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
  test("/branch keys the new session on the one it branched from, once the branch exists", () => {
    const { text, lines } = marked(BRANCH);
    expect(lines.length).toBe(1);
    const [, sid, orig] = /^ *keyForkedSession\((\w+), (\w+)\); /.exec(lines[0]);
    // right after the maker hands the new id back, so every way making the branch fails is behind it
    const [callLine] = prevLines(text, lines[0], 1);
    const maker = /^ *\} = await (\w+)\(/.exec(callLine)?.[1];
    expect(maker).toBeDefined();
    const at = text.indexOf(lines[0]);
    const destructure = text.slice(text.lastIndexOf("let {\n", at), at);
    expect(destructure).toMatch(new RegExp(`\\n +sessionId${sid === "sessionId" ? "" : `: ${esc(sid)}`},\\n`));
    const fnText = (name) => {
      const start = new RegExp(`\\n(?:async )?function ${esc(name)}\\(`).exec(text).index;
      return text.slice(start, text.indexOf("\n}\n", start));
    };
    // the maker: makes the id, refuses with "nothing to branch yet", writes the branch from the current session
    const made = fnText(maker);
    const ids = /\n *let (\w+) = \w+\(\);\n *let (\w+) = currentSessionId\(\);\n/.exec(made);
    expect(ids).not.toBeNull();
    expect(made.indexOf(ids[0])).toBeLessThan(made.indexOf('"nothing to branch yet'));
    expect(made).toContain(`sessionId: ${ids[1]},`);
    expect(made).toMatch(new RegExp(`forkedFrom: \\{\\n *sessionId: ${esc(ids[2])},\\n`));
    // the caller: <orig> is its own session id, recorded as the branch's origin
    let caller = null;
    for (const m of text.slice(0, at).matchAll(/\n(?:async )?function (\w+)\(/g)) caller = m[1];
    const own = fnText(caller);
    expect(own).toMatch(new RegExp(`\\n +let ${esc(orig)} = currentSessionId\\(\\);\\n`));
    expect(own).toContain(`forkedFromSessionId: ${orig}`);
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

  test("upstream's /branch, run as built, keys the new session on the current one's key, and only a branch it made", async () => {
    const { cacheKeyOf, keyForkedSession } = needKeys();
    const text = read(BRANCH);
    const [line] = marked(BRANCH).lines;
    let name = null;
    for (const m of text.slice(0, text.indexOf(line)).matchAll(/\n(?:async )?function (\w+)\(/g)) name = m[1];
    const maker = /^ *\} = await (\w+)\(/.exec(prevLines(text, line, 1)[0])[1];
    const next = /^ *(\w+)\(/.exec(nextLine(text, line))[1];
    const stop = new Error("stop after the key line");
    const run = async (made, extra = {}) => {
      const told = [];
      const branch = (await link(SRC, BRANCH, { [maker]: made, currentSessionId: () => "orig-1", [next]: () => { throw stop; }, ...extra })).get(name);
      expect(await branch({ messages: [] }, (msg) => told.push(msg))).toBe(false);
      return told;
    };
    keyForkedSession("orig-1", "root-1"); // the session being branched is itself a fork
    expect(await run(async () => ({ sessionId: "branch-1", serializedMessages: [] }))).toEqual([`Couldn't branch the session: ${stop.message}`]);
    expect(cacheKeyOf({ agentType: "main", agentId: "branch-1" })).toBe("root-1");
    // a branch that could not be made keys nothing
    const keyed = [];
    expect(await run(async () => { throw new Error("nothing to branch yet"); }, { keyForkedSession: (...ids) => keyed.push(ids) })).toEqual(["Couldn't branch the session: nothing to branch yet"]);
    expect(keyed).toEqual([]);
  });

  test("every resume flow runs the resume step after its session switch, and the build fails if one runs it before", async () => {
    const tree = treeFrom(SRC, ASSERT_FILES);
    await patch.assert(tree);
    const name = /\nfunction (\w+)\(\w+, \w+\) \{\n *keyResumedSession\(/.exec(read(RESTORE))[1];
    // move the step's call line to just before the statement holding `switchAt`
    const reorder = (file, switchNeedle) => {
      const text = read(file);
      const call = new RegExp(`\\n( +)${esc(name)}\\([^\\n]*\\);\\n`).exec(text);
      const ind = call[1];
      const without = text.slice(0, call.index + 1) + text.slice(call.index + call[0].length);
      // the start of the statement: the nearest line at the call's own indentation, not a closing brace
      const startsStatement = (i) => new RegExp(`^${ind}[^\\s}]`).test(without.slice(i, i + ind.length + 1));
      let at = without.lastIndexOf("\n", without.indexOf(switchNeedle)) + 1;
      for (let n = 0; !startsStatement(at) && n < 40; n++) at = without.lastIndexOf("\n", at - 2) + 1;
      expect(startsStatement(at), `${file}: the statement holding ${switchNeedle}`).toBe(true);
      return without.slice(0, at) + call[0].slice(1) + without.slice(at);
    };
    const cases = [
      ["ui/screens/resume/resume-picker.js", "resolveSessionResume("],
      [RESTORE, "resolveSessionResume("],
      ["ui/screens/main-session.js", "transitionCurrentSession("],
      ["agent/remote/headless-session-bootstrap.js", "await loadPrintSessionMessages("], // the headless switch is inside its loader
    ];
    for (const [file, needle] of cases) {
      const moved = treeFrom(SRC, { ...Object.fromEntries(ASSERT_FILES.map((f) => [f, read(f)])), [file]: reorder(file, needle) });
      let err = null;
      try { await patch.assert(moved); } catch (e) { err = e; }
      expect(err, file).toBeInstanceOf(AnchorMissing);
      expect(err.message, file).toMatch(/runs before the session switch/);
      removeTrees([moved]);
    }
    // a switch added after the step fails too
    const main = read("ui/screens/main-session.js");
    const call = new RegExp(`\\n( +)${esc(name)}\\([^\\n]*\\);\\n`).exec(main);
    const later = treeFrom(SRC, { ...Object.fromEntries(ASSERT_FILES.map((f) => [f, read(f)])), "ui/screens/main-session.js": main.replace(call[0], `${call[0]}${call[1]}transitionCurrentSession(sessionKey, "resume", null);\n`) });
    await expect(patch.assert(later)).rejects.toThrow(/runs before the session switch/);
    removeTrees([tree, later]);
  }, 120000);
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
    await roundTrip(patch, { src: SRC, files: ASSERT_FILES, patchId: "context path (a fork keeps its parent's cache key)" });
  }, 120000);
});
