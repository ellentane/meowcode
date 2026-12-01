// repair: a failed customize is fixed by an agent, gated, reviewed and committed, or put back.
import { afterAll, describe, expect, test, beforeEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// every temp directory (the store, repos, agents, named trees), removed once the file is done
const made = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
afterAll(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
process.env.MEOWCODE_FORK_STORE = tmp("fork-repair-store-");
const { repair, cannotRepair, commitMessage, failingPatches } = await import("../tools/fork/stages/repair.js");

const run = (cwd, ...args) => {
  const r = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const PATCH = 'export default { id: "agent-guide" };\n';
const FAILURE = "customize: 1 problem(s):\n  patch agent-guide: anchor missing: meowcode-engine.js: the advice";

// the fake agent: answers as `meowcode -p --output-format json` does; FAKE_FIX / FAKE_REVIEW steer it
const AGENT = `#!/usr/bin/env bun
const fs = require("node:fs");
const args = process.argv.slice(2);
const review = args[args.indexOf("--json-schema") + 1].includes("approve");
const say = (o) => console.log(JSON.stringify({ is_error: false, structured_output: o, total_cost_usd: 0.5, session_id: "s" }));
if (review) say({ approve: process.env.FAKE_REVIEW !== "reject", reason: "fine" });
else {
  const mode = process.env.FAKE_FIX ?? "fix";
  if (mode === "fix") fs.writeFileSync("customize/patches/50-agent-guide.js", 'export default { id: "agent-guide", fixed: true };\\n');
  if (mode === "outside") fs.writeFileSync("tools/x.js", "1\\n");
  say({ fixed: mode !== "give-up", subject: "fix(customize): follow the moved delegation advice in 2.1.310", body: "Upstream moved it. The patch follows.", summary: "followed it" });
}
`;

let repo;
beforeEach(() => {
  repo = tmp("fork-repair-repo-");
  fs.mkdirSync(path.join(repo, "customize/patches"), { recursive: true });
  fs.mkdirSync(path.join(repo, "tools"), { recursive: true });
  fs.writeFileSync(path.join(repo, "customize/patches/50-agent-guide.js"), PATCH);
  fs.writeFileSync(path.join(repo, "tools/keep.js"), "0\n");
  run(repo, "git", "init", "-q", "-b", "main");
  run(repo, "git", "config", "user.name", "t");
  run(repo, "git", "config", "user.email", "t@t");
  run(repo, "git", "add", "-A");
  run(repo, "git", "commit", "-qm", "base");
  const agent = path.join(tmp("fork-repair-agent-"), "agent");
  fs.writeFileSync(agent, AGENT, { mode: 0o755 });
  process.env.MEOWCODE_REPAIR_AGENT = agent;
  delete process.env.FAKE_FIX;
  delete process.env.FAKE_REVIEW;
  delete process.env.MEOWCODE_REPAIR;
});
const named = () => ({ dir: tmp("fork-repair-named-"), commit: "HEAD" });
const patchText = () => fs.readFileSync(path.join(repo, "customize/patches/50-agent-guide.js"), "utf8");

describe("repair", () => {
  test("a fix that passes the gates and the review is committed", async () => {
    let gates = 0;
    const r = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => (gates++, { id: "2.1.310-abc" }) });
    expect(gates).toBe(1);
    expect(r.id).toBe("2.1.310-abc");
    expect(r.repaired.patches).toEqual(["agent-guide"]);
    expect(r.repaired.commit).toBe(run(repo, "git", "rev-parse", "HEAD"));
    expect(run(repo, "git", "log", "-1", "--format=%B")).toBe("fix(customize): follow the moved delegation advice in 2.1.310\n\nUpstream moved it. The patch follows.");
    expect(run(repo, "git", "status", "--porcelain")).toBe("");
  });

  test("a gate that keeps failing puts customize/ back and saves the attempt", async () => {
    const head = run(repo, "git", "rev-parse", "HEAD");
    let gates = 0;
    const err = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => { gates++; throw new Error("verify failed: tui"); } }).catch((e) => e);
    expect(gates).toBe(2);
    expect(err.message).toStartWith(FAILURE);
    expect(err.message).toContain("repair failed: a gate failed after the fix: verify failed: tui");
    const saved = /attempt saved: ([^)]+)\)/.exec(err.message)[1];
    expect(fs.readFileSync(saved, "utf8")).toContain("fixed: true");
    expect(patchText()).toBe(PATCH);
    expect(run(repo, "git", "rev-parse", "HEAD")).toBe(head);
  });

  test("a rejected review is not committed", async () => {
    process.env.FAKE_REVIEW = "reject";
    const err = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => ({}) }).catch((e) => e);
    expect(err.message).toContain("repair failed: The review rejected the fix: fine");
    expect(patchText()).toBe(PATCH);
    expect(run(repo, "git", "log", "--format=%s", "-1")).toBe("base");
  });

  test("a fix that reaches outside customize/ is refused before any gate", async () => {
    process.env.FAKE_FIX = "outside";
    let gates = 0;
    const err = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => (gates++, {}) }).catch((e) => e);
    expect(gates).toBe(0);
    expect(err.message).toContain("changed files outside customize/: tools/x.js");
  });

  test("an agent that gives up stops the update with the original failure", async () => {
    process.env.FAKE_FIX = "give-up";
    const err = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => ({}) }).catch((e) => e);
    expect(err.message).toBe(`${FAILURE}\nrepair failed: followed it`);
  });

  test("uncommitted work in customize/ or tools/ means no repair", async () => {
    fs.writeFileSync(path.join(repo, "tools/keep.js"), "1\n");
    expect(cannotRepair(repo)).toBe("uncommitted changes in tools");
    const err = await repair({ version: "2.1.310", named: named(), failure: FAILURE, repo, gate: async () => ({}) }).catch((e) => e);
    expect(err.message).toBe(FAILURE);
    process.env.MEOWCODE_REPAIR = "off";
    expect(cannotRepair(repo)).toBe("MEOWCODE_REPAIR=off");
  });
});

describe("commit message", () => {
  test("a subject in the repo's style is kept and the body wrapped at 72", () => {
    const body = "Upstream 2.1.310 passes the enclosing tool use id as a third argument, so the anchor takes any further arguments and keeps them in what it writes.";
    const m = commitMessage({ subject: "fix(customize): follow the fork call and agent text in 2.1.310", body }, { version: "2.1.310", ids: [] });
    const [subject, blank, ...lines] = m.trimEnd().split("\n");
    expect(subject).toBe("fix(customize): follow the fork call and agent text in 2.1.310");
    expect(blank).toBe("");
    expect(lines.every((l) => l.length <= 72)).toBe(true);
    expect(lines.join(" ")).toBe(body);
  });

  test("a subject is lowercased, names too", () => {
    expect(commitMessage({ subject: "fix(customize): keep the id createForkToolResultMessages takes", body: "" }, { version: "2.1.310", ids: [] }))
      .toBe("fix(customize): keep the id createforktoolresultmessages takes\n");
  });

  test("a subject out of style is replaced", () => {
    for (const subject of ["fix(customize): follow the fork call in the release.", "fix: follow the fork call in the new release", "fix(customize): a"])
      expect(commitMessage({ subject, body: "" }, { version: "2.1.310", ids: ["agent-guide", "subagent-paragraphs"] })).toBe("fix(customize): follow upstream 2.1.310 in 2 patches\n");
    expect(commitMessage({ subject: "", body: "" }, { version: "2.1.310", ids: ["agent-guide"] })).toBe("fix(customize): follow upstream 2.1.310 in agent-guide\n");
  });

  test("the failing patches are read from customize's report", () => {
    expect(failingPatches("customize: 2 problem(s):\n  patch agent-guide: anchor missing: x\n  patch subagent-paragraphs: anchor missing: y\n  brand: 2x a.js")).toEqual(["agent-guide", "subagent-paragraphs"]);
  });
});
