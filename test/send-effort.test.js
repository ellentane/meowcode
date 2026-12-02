// SendMessage's effort on a running agent (meow-send-effort.js): which recipients can take one,
// and the result line.
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
const SRC = process.env.MEOWCODE_SRC ?? new URL("../src", import.meta.url).pathname;
const present = fs.existsSync(`${SRC}/meow-send-effort.js`);
const suite = present ? describe : describe.skip;
const { EFFORT_ONLY_RUNNING, EFFORT_SET_BY_ENV, effortTarget, withEffortNow } = present ? await import(`${SRC}/meow-send-effort.js`) : {};

const preds = {
  isLocalAgent: (t) => t?.type === "local_agent",
  isInProcessTeammate: (t) => t?.type === "in_process_teammate",
  isWaitingOnBackgroundWork: (t) => t?.type === "local_agent" && t.status === "completed" && t.keepalive === true,
};
const tasks = {
  a1: { type: "local_agent", status: "running" },
  a2: { type: "local_agent", status: "completed" },
  a3: { type: "local_agent", status: "completed", keepalive: true },
  a4: { type: "local_agent", status: "killed" },
  t1: { type: "in_process_teammate", status: "running", identity: { agentId: "m1", resumableAgentId: "r1" } },
  t2: { type: "in_process_teammate", status: "running", identity: { agentId: "m2" } },
  t3: { type: "in_process_teammate", status: "completed", identity: { agentId: "m3", resumableAgentId: "r3" } },
};

suite("effortTarget", () => {
  test("a running local subagent, by its agent id", () => {
    expect(effortTarget({ kind: "agent-live", agentId: "a1" }, tasks, preds)).toEqual({ taskId: "a1", agentId: "a1" });
  });
  test("an idle local subagent whose own background work still runs", () => {
    expect(effortTarget({ kind: "agent-stopped", agentId: "a3", status: "completed" }, tasks, preds)).toEqual({ taskId: "a3", agentId: "a3" });
  });
  test("a running in-process teammate, by the agent id its requests carry", () => {
    expect(effortTarget({ kind: "mailbox", memberAgentId: "m1" }, tasks, preds)).toEqual({ taskId: "t1", agentId: "r1" });
  });
  test("a running in-process teammate without a resumable id, by its member id (what its requests carry)", () => {
    expect(effortTarget({ kind: "mailbox", memberAgentId: "m2" }, tasks, preds)).toEqual({ taskId: "t2", agentId: "m2" });
  });
  test("the task's model rides along, for the clamp to fit the effort to", () => {
    const withModels = { ...tasks, a5: { type: "local_agent", status: "running", model: "gpt-6.2-sol" }, t4: { type: "in_process_teammate", status: "running", model: "claude-sonnet-5-5", identity: { agentId: "m4", resumableAgentId: "r4" } } };
    expect(effortTarget({ kind: "agent-live", agentId: "a5" }, withModels, preds).model).toBe("gpt-6.2-sol");
    expect(effortTarget({ kind: "mailbox", memberAgentId: "m4" }, withModels, preds)).toEqual({ taskId: "t4", agentId: "r4", model: "claude-sonnet-5-5" });
    // a task with no model gives none
    expect(Object.hasOwn(effortTarget({ kind: "agent-live", agentId: "a1" }, tasks, preds), "model")).toBe(true);
    expect(effortTarget({ kind: "agent-live", agentId: "a1" }, tasks, preds).model).toBeUndefined();
  });
  test("nothing else", () => {
    expect(effortTarget({ kind: "agent-live", agentId: "a2" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "agent-stopped", agentId: "a2" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "agent-stopped", agentId: "a4" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "agent-evicted", agentId: "gone" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "mailbox", memberAgentId: "m3" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "mailbox", recipientName: "x" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "main" }, tasks, preds)).toBeUndefined();
    expect(effortTarget({ kind: "local-session" }, tasks, preds)).toBeUndefined();
    expect(effortTarget(undefined, tasks, preds)).toBeUndefined();
  });
  test("the refusal", () => {
    expect(EFFORT_ONLY_RUNNING).toBe("effort can only be changed on a running local agent you started");
    expect(EFFORT_SET_BY_ENV).toBe("effort is set by CLAUDE_CODE_EFFORT_LEVEL");
  });
});

suite("withEffortNow", () => {
  test("the message ends with the level", () => {
    expect(withEffortNow({ data: { success: true, message: "queued" } }, "high")).toEqual({ data: { success: true, message: "queued\neffort now: high" } });
  });
  test("a result without a message gets it as a field", () => {
    expect(withEffortNow({ data: { success: true, inlineHandback: {} } }, "low")).toEqual({ data: { success: true, inlineHandback: {}, effort: "effort now: low" } });
  });
  test("no level, no change", () => {
    const r = { data: { success: true, message: "m" } };
    expect(withEffortNow(r, undefined)).toBe(r);
    expect(withEffortNow(undefined, "high")).toBeUndefined();
  });
});
