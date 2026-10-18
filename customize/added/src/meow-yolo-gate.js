// Yolo mode in the permission check (patch 47-yolo-mode): upstream's bypass mode, renamed, with
// meow-yolo.js deciding about shell commands. Called where bypass mode would allow a tool call;
// returns a decision to use instead, or null to let bypass allow it.
//
//   - a Bash or Monitor command the guard stops: denied, with the reason for the model
//   - upstream's own dangerous-removal check would stop to ask (it asks about removals it can't
//     resolve ahead of time too, like rm -rf "$DIR"): allowed, since the guard has already
//     looked at the command and found nothing that wrecks the machine
//   - every other check upstream keeps in bypass mode (sandbox and peer-isolation restrictions,
//     deny and ask rules) is untouched
import { getSafeCwd, getCwdOrNull } from "./platform/environment/cwd-context.js";
import { check, blockedMessage } from "./meow-yolo.js";

const SHELL_TOOLS = new Set(["Bash", "Monitor"]);
// upstream's bypass-immune safety checks other than dangerous removal
const OTHER_HARD_STOPS = new Set(["isolatePeerMachines", "restrictedMode", "outsideReadsBlocked", "unfinishedCheck"]);

// the circuit breakers of every safety check behind a decision, subcommands included
function breakers(reason, out = new Set(), depth = 0) {
  if (!reason || depth > 8) return out;
  if (reason.type === "safetyCheck") out.add(reason.circuitBreaker ?? "");
  const nested = reason.type === "subcommandResults" ? reason.reasons : null;
  for (const d of nested instanceof Map ? nested.values() : Object.values(nested ?? {})) breakers(d?.decisionReason, out, depth + 1);
  return out;
}

export function yoloDecision(tool, input, decision) {
  if (SHELL_TOOLS.has(tool?.name) && typeof input?.command === "string") {
    let cwd;
    try { cwd = getSafeCwd(); } catch { cwd = getCwdOrNull?.() ?? process.cwd(); }
    const why = check(input.command, cwd);
    if (why) return { behavior: "deny", message: blockedMessage(why), decisionReason: { type: "other", reason: `Yolo mode: ${why}` } };
  }
  if (decision?.behavior === "ask") {
    const b = breakers(decision.decisionReason);
    if (b.has("dangerousRemoval") && ![...b].some((x) => OTHER_HARD_STOPS.has(x)))
      return { behavior: "allow", updatedInput: decision.updatedInput ?? input, decisionReason: { type: "mode", mode: "bypassPermissions" } };
  }
  return null;
}
