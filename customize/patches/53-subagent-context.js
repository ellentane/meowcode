// Any subagent can start with the conversation. In launchAgent (agent tool), right after upstream
// has decided whether the launch is a fork, chooseContextPath (meow-subagent-briefing.js) picks
// the context when `inherit_context` is true or the type is `fork`:
//   - "fork": the upstream fork machinery runs (the fork flag is set, so the child gets the
//     parent's system prompt, messages and exact tools, and the prompt cache holds). It is taken
//     for `fork` and for general-purpose when the model the launch resolves to, capped, is of the
//     parent's family, and fork is available;
//   - "briefing": every other launch that asks for the conversation (another type or model, a
//     caller that itself inherited it, fork switched off). A `fork` request becomes
//     general-purpose. renderBriefing(<the messages upstream would hand a fork>) and a blank line
//     go before the prompt in the child's first message (and a teammate's spawn prompt); the
//     prompt the result and the task show stays the caller's own;
//   - a refusal (remote isolation) is the tool's error; so is a briefing for an agent whose own
//     definition makes it remote, checked once the launch mode is final.
// The caller "inherited" when upstream's own fork-in-fork check says it is a fork, or (inside an
// agent) its conversation opens with a briefing. The launch line gets the context and the
// briefing's size, replacing the fork-flag placeholder patch 52 left.
// Anchored on the shape of the fork decision and of the prompt message; every upstream name the
// inserted code uses is captured from the anchor or checked to be bound in the file.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: context path";

const FORK_RE = /^( *)let (\w+) = (\w+) !== undefined && normalizeAgentType\(\3\) === FORK_AGENT_TYPE;\n/m;
const AVAILABLE_RE = (isFork) => new RegExp(`^( *)let (\\w+) = ${escapeRe(isFork)} && (\\w+);\\n`, "m");
const INPUT_RE = /^( *)let (\w+) = (\w+)\.model;\n/m; // `let model = agentInput.model;`
const CONTEXT_RE = /^ *let \w+ = getAgentDepth\((\w+)\.agentContext\);\n/m;
const MODEL_RE = /^( *)let (\w+) = (\w+) \? "inherit" : (\w+);\n( *)let \w+ = resolveSubagentModel\(getExploreAgentModel\(\w+, \w+\), \w+, \2, (\w+)\);\n/m;
const MESSAGE_RE = /(= \[\.\.\.\w+\.copies, createUserMessage\(\{\n *content: )(\w+)(\n *\}\)\];\n)/;
const TEAMMATE_RE = /(\n *prompt: )(\w+)(,\n *description: \w+,\n *use_splitpane: true,\n)/;
const LINE_RE = /^( *)\/\/ meowcode: the launch line's context is the fork flag until the briefing exists\n( *)let meowLaunchLine = launchLine\(\{ ([^\n]*?), context: \w+ \? "fork" : "fresh", ([^\n]*)\}\);\n/m;
const REMOTE_RE = /^( *)let \{\n *effectiveIsolation,\n *(\w+),\n *shouldRunAsync\n *\} = resolveLaunchMode\(/m;
const FORK_REASON_RE = /function (\w+)\(\{\n *isolation,\n *querySource,\n *messages\n *\}\) \{/;

const importOf = (file) => `import { chooseContextPath, hasBriefing, renderBriefing, REMOTE_REFUSAL } from "${specifier(file, "meow-subagent-briefing.js")}";`;
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");

// upstream names the inserted code relies on without capturing them
const UPSTREAM = ["getMainLoopModel", "resolveSubagentModel", "getExploreAgentModel", "generalPurposeAgent", "normalizeAgentType", "env",
  "isCoordinatorModeEnabled", "AgentPreconditionError", "logFeatureFailure", "clampSubagentChoice", "readSubagentSettings", "activeAgents", "isolation"];
const bound = (text, name) =>
  new RegExp(`\\b(?:let|const|var|class) ${name}\\b|\\bfunction\\*? ${name}\\(|^import \\{[^}]*\\b${name}\\b[^}]*\\} from|^ +${name},?$`, "m").test(text);

function captures(text, file) {
  const fork = text.match(FORK_RE);
  if (!fork) throw new AnchorMissing(`${file}: the fork decision (normalizeAgentType(...) === FORK_AGENT_TYPE)`);
  const [, , isFork, subagentType] = fork;
  const avail = text.match(AVAILABLE_RE(isFork));
  if (!avail) throw new AnchorMissing(`${file}: the fork flag (${isFork} && available)`);
  const [, ind, forkFlag, available] = avail;
  const input = text.match(INPUT_RE);
  const ctx = text.match(CONTEXT_RE);
  const model = text.match(MODEL_RE);
  const reason = text.match(FORK_REASON_RE);
  if (!input || !ctx || !model || !reason) throw new AnchorMissing(`${file}: ${!input ? "the tool input" : !ctx ? "the tool use context" : !model ? "the model resolution" : "the fork availability check"}`);
  return { ind, isFork, subagentType, forkFlag, available, agentInput: input[3], toolUseContext: ctx[1], requestedModel: model[4], permissionMode: model[6], forkReason: reason[1], anchor: avail[0] };
}

export default {
  id: "subagent-context",
  description: "inherit_context: a launch gets the conversation as a true fork (general-purpose on the parent's model) or as a briefing",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      const c = captures(text, file);
      for (const [re, what] of [[MESSAGE_RE, "the prompt message"], [TEAMMATE_RE, "the teammate spawn prompt"], [LINE_RE, "patch 52's launch line placeholder"], [REMOTE_RE, "the launch mode"]]) {
        if (!re.test(text)) throw new AnchorMissing(`${file}: ${what}`);
      }
      const isRemote = text.match(REMOTE_RE)[2];
      const i = c.ind;
      const tuc = c.toolUseContext;
      const block = `${i}${MARK}: fresh, a true fork, or the conversation as a briefing
${i}let meowContext = "fresh";
${i}let meowBriefing;
${i}if (${c.agentInput}.inherit_context === true || ${c.isFork}) {
${i}  let meowParentModel = getMainLoopModel(${tuc});
${i}  let meowGeneral = !${c.isFork} && normalizeAgentType(${c.subagentType} ?? generalPurposeAgent.agentType) === normalizeAgentType(generalPurposeAgent.agentType);
${i}  // the model the launch will run on, as upstream resolves it and patch 52 caps it: a fork inherits
${i}  let meowModel = ${c.isFork} ? resolveSubagentModel(undefined, meowParentModel, "inherit", ${c.permissionMode}) : meowGeneral ? resolveSubagentModel(getExploreAgentModel(activeAgents.find(agent => agent.agentType === generalPurposeAgent.agentType) ?? generalPurposeAgent, meowParentModel), meowParentModel, ${c.requestedModel}, ${c.permissionMode}) : undefined;
${i}  if (meowModel !== undefined && !(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || (isCoordinatorModeEnabled() && env.CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL))) {
${i}    meowModel = clampSubagentChoice({ model: meowModel }, { maxModel: readSubagentSettings().maxModel }).model;
${i}  }
${i}  let meowCallerInherited = ${c.forkReason}({ querySource: ${tuc}.options.querySource, messages: ${tuc}.messages }) !== null || ${tuc}.agentId !== undefined && hasBriefing(${tuc}.messages);
${i}  let meowPath = chooseContextPath({ inheritContext: true, subagentType: ${c.isFork} ? "fork" : meowGeneral ? "general-purpose" : ${c.subagentType}, model: meowModel, parentModel: meowParentModel, isolation, callerInherited: meowCallerInherited });
${i}  if (typeof meowPath === "object") {
${i}    logFeatureFailure("subagent_launch", "subagent_inherit_context_refused");
${i}    throw new AgentPreconditionError(meowPath.refuse);
${i}  }
${i}  if (meowPath === "fork" && !${c.available}) {
${i}    meowPath = "briefing"; // fork is switched off or denied: the conversation still goes, as a briefing
${i}  }
${i}  if (meowPath === "fork") {
${i}    ${c.isFork} = true;
${i}    ${c.forkFlag} = true;
${i}  } else {
${i}    if (${c.isFork}) {
${i}      ${c.isFork} = false;
${i}      ${c.forkFlag} = false;
${i}      ${c.subagentType} = generalPurposeAgent.agentType;
${i}    }
${i}    meowBriefing = renderBriefing(${tuc}.messages);
${i}  }
${i}  meowContext = meowPath;
${i}}
`;
      const withBriefing = (v) => `meowBriefing ? \`\${meowBriefing.text}\\n\\n\${${v}}\` : ${v}`;
      text = text
        .replace(c.anchor, (m) => m + block)
        .replace(MESSAGE_RE, (m, head, v, tail) => `${head}${withBriefing(v)}${tail}`)
        .replace(TEAMMATE_RE, (m, head, v, tail) => `${head}${withBriefing(v)}${tail}`)
        .replace(LINE_RE, (m, i1, i2, before, after) => `${i1}${MARK}: a briefing can't reach a remote agent (its definition can make it one)
${i1}if (meowContext === "briefing" && ${isRemote}) {
${i1}  logFeatureFailure("subagent_launch", "subagent_inherit_context_refused");
${i1}  throw new AgentPreconditionError(REMOTE_REFUSAL);
${i1}}
${i2}let meowLaunchLine = launchLine({ ${before}, context: meowContext, briefingTokens: meowBriefing?.tokens, ${after}});
`);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    for (const s of [MARK, "chooseContextPath({ inheritContext: true,", "context: meowContext, briefingTokens: meowBriefing?.tokens,", "throw new AgentPreconditionError(REMOTE_REFUSAL);", importOf(file)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (text.includes("the launch line's context is the fork flag")) throw new AnchorMissing(`${file}: patch 52's placeholder context is still there`);
    if ((text.match(/meowBriefing \? `\$\{meowBriefing\.text\}\\n\\n\$\{\w+\}` : \w+/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the briefing does not reach both the prompt message and the teammate prompt`);
    // the fork flag is set before upstream uses it to pick the agent
    const at = text.indexOf(MARK);
    const flag = text.match(/^ *let (\w+) = \w+ && \w+;\n *\/\/ meowcode: context path/m)?.[1];
    if (!flag || text.indexOf(`if (${flag}) {`) < at) throw new AnchorMissing(`${file}: the context path is not chosen before the fork flag is used`);
    for (const name of UPSTREAM) if (!bound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound where the context path uses it`);
  },
};
