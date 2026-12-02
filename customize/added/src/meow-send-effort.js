// SendMessage's `effort` (patch 61-sendmessage-effort.js): a running agent this session started
// takes a new effort from its next turn. Only an agent whose requests this process builds can take
// it, through its own turn effort (meow-turn-effort.js); anything else is refused with this.
export const EFFORT_ONLY_RUNNING = "effort can only be changed on a running local agent you started";
// Under CLAUDE_CODE_EFFORT_LEVEL every request's effort is the env's, so a change would not be in force.
export const EFFORT_SET_BY_ENV = "effort is set by CLAUDE_CODE_EFFORT_LEVEL";

// The task to record the effort on, the agent id its requests carry and the task's model (the
// clamp fits the effort to it; undefined when the task has none), for a resolved SendMessage
// recipient, or undefined when it can't take one: a local subagent that is running, or idle with
// its own background work still going (a shell, an agent, a workflow: the message wakes it), by
// its agent id; or a running in-process teammate, by its member id (its requests carry its
// resumable agent id, else its member id). A finished agent can't. The task predicates are upstream's, passed in.
export function effortTarget(recipient, tasks, { isLocalAgent, isInProcessTeammate, isWaitingOnBackgroundWork }) {
  if (!recipient || !tasks) return undefined;
  if (recipient.kind === "agent-live" || recipient.kind === "agent-stopped") {
    const task = tasks[recipient.agentId];
    const live = isLocalAgent(task) && (task.status === "running" || isWaitingOnBackgroundWork(task));
    return live ? { taskId: recipient.agentId, agentId: recipient.agentId, model: task.model } : undefined;
  }
  if (recipient.kind === "mailbox" && recipient.memberAgentId !== undefined) {
    for (const [taskId, task] of Object.entries(tasks)) {
      if (isInProcessTeammate(task) && task.status === "running" && task.identity?.agentId === recipient.memberAgentId) {
        return { taskId, agentId: task.identity.resumableAgentId ?? task.identity.agentId, model: task.model };
      }
    }
  }
  return undefined;
}

// The SendMessage result, saying the effort now in force (as the Agent tool's launch line does).
export function withEffortNow(result, level) {
  if (level === undefined || !result || typeof result !== "object" || !result.data || typeof result.data !== "object") return result;
  const line = `effort now: ${level}`;
  const data = typeof result.data.message === "string" ? { ...result.data, message: `${result.data.message}\n${line}` } : { ...result.data, effort: line };
  return { ...result, data };
}
