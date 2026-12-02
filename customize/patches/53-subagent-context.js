// Any subagent can start with the conversation. In launchAgent (agent tool), right after upstream
// has decided whether the launch is a fork, chooseContextPath (meow-subagent-briefing.js) picks
// the context when `inherit_context` is true or the type is `fork`:
//   - "fork": the upstream fork machinery runs (the fork flag is set, so the child gets the
//     parent's system prompt, messages and exact tools, and the prompt cache holds). It is taken
//     for `fork` and for general-purpose when the model the launch resolves to, capped, is of the
//     parent's family, fork is available, and no rule denies or leaves out the type (the fork
//     path would skip upstream's type checks, so such a launch takes the briefing path, where
//     they run and refuse it);
//   - "briefing": every other launch that asks for the conversation (another type or model, a
//     caller that itself inherited it, fork switched off). A `fork` request becomes
//     general-purpose. renderBriefing(<the messages upstream would hand a fork>) and a blank line
//     go before the prompt in the child's first message (and a teammate's spawn prompt); the
//     prompt the result and the task show stays the caller's own. A teammate's spawn prompt is
//     its only first message (a pane teammate reads it from its mailbox file) and upstream also
//     stores it in the task and the teammate's config, so a teammate gets a smaller briefing
//     (TEAMMATE_BRIEFING_TOKENS, 8k) instead of one delivered apart from the prompt;
//   - a refusal (remote isolation) is the tool's error; so is a briefing for an agent whose own
//     definition makes it remote, checked once the launch mode is final. An explicit `fork`
//     from inside a fork keeps the fork flags, so upstream's own check refuses it as it always
//     has ("Fork is not available inside a forked worker...").
// The caller "inherited" when upstream's own fork-in-fork check says it is a fork, or (inside an
// agent) its conversation opens with a briefing. The launch line gets the context and the
// briefing's size, replacing the fork-flag placeholder patch 52 left.
// Anchored on the shape of the fork decision and of the prompt message, all inside launchAgent;
// every launchAgent local the inserted code uses is captured from an anchor there, and the
// module-level names (imports, classes) are checked to be bound at module level.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: context path";

// all matched inside launchAgent (the function holding the fork decision), every local captured
const FORK_RE = /^( *)let (\w+) = (\w+) !== undefined && normalizeAgentType\(\3\) === FORK_AGENT_TYPE;\n/m;
const AVAILABLE_RE = (isFork) => new RegExp(`^( *)let (\\w+) = ${escapeRe(isFork)} && (\\w+);\\n`, "m");
// `let { subagent_type: ..., ..., isolation } = agentInput;` (a shorthand key binds its own name)
const INPUT_RE = /^ *let \{\n *subagent_type: (\w+),\n(?: *[\w$]+(?:: [\w$]+)?,\n)*? *isolation(?:: (\w+))?\n *\} = (\w+);\n/m;
const AGENTS_RE = /^ *let \{\n *activeAgents(?:: (\w+))?,\n *allowedAgentTypes(?:: (\w+))?\n *\} = \w+\.options\.agentDefinitions;\n/m;
const PERMISSION_RE = /^ *let (\w+) = getEffectiveToolPermissionContext\((\w+)\);\n *let (\w+) = \1\.mode;\n/m;
// `let requestedModel2 = isFork ? "inherit" : requestedModel;`, then upstream's resolution of it:
// `let modelFacts = await <resolve>({ ..., model: requestedModel2, ... }); let resolvedModel = modelFacts.model;`
const MODEL_RE = /^( *)let (\w+) = (\w+) \? "inherit" : (\w+);\n(?:\1[^\n]*\n)*?\1let (\w+) = await \w+\(\{\n(?:\1 +[^\n]*\n)*?\1  model: \2,\n(?:\1 +[^\n]*\n)*?\1\}\);\n\1let \w+ = \5\.model;\n/m;
// (the forwarded copies may be optional: `...(<forwarding>?.copies ?? [])`)
const MESSAGE_RE = /(= \[\.\.\.(?:\w+\.copies|\(\w+\?\.copies \?\? \[\]\)), createUserMessage\(\{\n *content: )(\w+)(\n *\}\)\];\n)/;
// the spawn call's own prompt (upstream may follow the description with `use_splitpane: true,`)
const TEAMMATE_RE = /(spawnTeammate\(\{\n *name,\n *prompt: )(\w+)(,\n *description: \w+,\n)/;
const TEAMMATE_SPAWN_RE = /^( *)let \{\n *spawnTeammate\n *\} = import\.meta\.require\(/m;
const LINE_RE = /^( *)\/\/ meowcode: the launch line's context is the fork flag until the briefing exists\n( *)let meowLaunchLine = launchLine\(\{ ([^\n]*?), context: \w+ \? "fork" : "fresh", ([^\n]*)\}\);\n/m;
const TEAM_LINE_RE = /^( *)\/\/ meowcode: the teammate launch line's context is fresh until the briefing exists\n( *)let meowTeamLaunchLine = launchLine\(\{ ([^\n]*?), context: "fresh", ([^\n]*)\}\);\n/m;
const REMOTE_RE = /^( *)let \{\n *effectiveIsolation,\n *(\w+),\n *shouldRunAsync\n *\} = resolveLaunchMode\(/m;
// module level: upstream's fork availability check (fork in fork, remote); options upstream adds
// after `messages` keep their defaults
const FORK_REASON_RE = /^function (\w+)\(\{\n *isolation,\n *querySource,\n *messages(?:,\n *[\w$]+(?:: [\w$]+)?(?: = [^\n,]+)?)*\n *\}\) \{/m;

// the module whose getPlanModeModel takes the plan-mode inputs ({ permissionMode, setting,
// mainLoopModel }) and hands them straight to getPlanModeModelWithWarning; from 2.1.330 another
// module has a getPlanModeModel(context) that builds them from a tool context
function planModeFile(tree) {
  const own = /^function getPlanModeModel\(([\w$]+)\) \{\n(?: +[^\n]*\n)*? *\} = getPlanModeModelWithWarning\(\1\);\n/m;
  const files = tree.grepFiles("function getPlanModeModel(").filter((f) => own.test(tree.read(f)));
  if (files.length !== 1) throw new AnchorMissing(`${files.length} modules define getPlanModeModel(inputs) over getPlanModeModelWithWarning(inputs), not one`);
  return files[0];
}

const importsOf = (file, tree) => [
  `import { chooseContextPath, hasBriefing, renderBriefing, REMOTE_REFUSAL, TEAMMATE_BRIEFING_TOKENS } from "${specifier(file, "meow-subagent-briefing.js")}";`,
  `import { getPlanModeModel } from "${specifier(file, planModeFile(tree))}";`,
  // patch 52's import, the same statement
  `import { isModelAllowed } from "${specifier(file, fileWith(tree, "function isModelAllowed(model, options) {", "services/api/cloud/cloud-provider-cache.js"))}";`,
];
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");

// module-level names (imports, classes) the inserted code uses; every local is captured
const MODULE_NAMES = ["getPlanModeModel", "resolveSubagentModel", "getExploreAgentModel", "generalPurposeAgent", "normalizeAgentType", "env", "isCoordinatorModeEnabled",
  "AgentPreconditionError", "logFeatureFailure", "clampSubagentChoice", "readSubagentSettings", "findMatchingDenyRuleByNameAndContent", "AGENT_TOOL_NAME", "isModelAllowed"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

// [start, end) of the top-level function around `at`
function enclosing(text, at, file) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0) throw new AnchorMissing(`${file}: the function around the fork decision`);
  return [start, end + 3];
}

function captures(body, text, file) {
  const fork = body.match(FORK_RE);
  if (!fork) throw new AnchorMissing(`${file}: the fork decision (normalizeAgentType(...) === FORK_AGENT_TYPE)`);
  const [, , isFork, subagentType] = fork;
  const avail = body.match(AVAILABLE_RE(isFork));
  if (!avail) throw new AnchorMissing(`${file}: the fork flag (${isFork} && available)`);
  const [, ind, forkFlag, available] = avail;
  const found = {};
  for (const [key, re, what] of [["input", INPUT_RE, "the tool input destructure"], ["agents", AGENTS_RE, "the agent definitions destructure"], ["perm", PERMISSION_RE, "the permission context"],
    ["model", MODEL_RE, "the model resolution"], ["remote", REMOTE_RE, "the launch mode"]]) {
    found[key] = body.match(re);
    if (!found[key]) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
  }
  const reason = text.match(FORK_REASON_RE);
  if (!reason) throw new AnchorMissing(`${file}: the fork availability check`);
  const { input, agents, perm, model, remote } = found;
  if (input[1] !== subagentType) throw new AnchorMissing(`${file}: the fork decision does not test the tool's subagent_type`);
  return {
    ind, isFork, subagentType, forkFlag, available, anchor: avail[0],
    isolation: input[2] ?? "isolation", agentInput: input[3],
    activeAgents: agents[1] ?? "activeAgents", allowedAgentTypes: agents[2] ?? "allowedAgentTypes",
    permissionContext: perm[1], toolUseContext: perm[2], permissionMode: perm[3],
    requestedModel: model[4], isRemote: remote[2], forkReason: reason[1],
  };
}

export default {
  id: "subagent-context",
  description: "inherit_context: a launch gets the conversation as a true fork (general-purpose on the parent's model) or as a briefing",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      const forkAt = text.search(FORK_RE);
      if (forkAt < 0) throw new AnchorMissing(`${file}: the fork decision (normalizeAgentType(...) === FORK_AGENT_TYPE)`);
      const [a, b] = enclosing(text, forkAt, file);
      let body = text.slice(a, b);
      const c = captures(body, text, file);
      for (const [re, what] of [[MESSAGE_RE, "the prompt message"], [TEAMMATE_RE, "the teammate spawn prompt"], [TEAMMATE_SPAWN_RE, "the teammate spawn (spawnTeammate)"], [LINE_RE, "patch 52's launch line placeholder"], [TEAM_LINE_RE, "patch 52's teammate launch line placeholder"]]) {
        if (!re.test(body)) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
      }
      const i = c.ind;
      const tuc = c.toolUseContext;
      const block = `${i}${MARK}: fresh, a true fork, or the conversation as a briefing
${i}let meowContext = "fresh";
${i}let meowBriefing;
${i}if (${c.agentInput}.inherit_context === true || ${c.isFork}) {
${i}  let meowParentModel = ${tuc}.loopModel;
${i}  // an inheriting launch gets the plan-mode model, as upstream's model facts resolve it
${i}  let meowInherit = { inheritedModel: () => getPlanModeModel({ permissionMode: ${c.permissionMode}, setting: ${tuc}.options.getPlanModeSetting?.(), mainLoopModel: meowParentModel }) };
${i}  let meowGeneral = !${c.isFork} && normalizeAgentType(${c.subagentType} ?? generalPurposeAgent.agentType) === normalizeAgentType(generalPurposeAgent.agentType);
${i}  // the model the launch will run on, as upstream resolves it and patch 52 caps it: a fork inherits
${i}  let meowModel = ${c.isFork} ? resolveSubagentModel(undefined, meowParentModel, "inherit", undefined, meowInherit) : meowGeneral ? resolveSubagentModel(getExploreAgentModel(${c.activeAgents}.find(agent => agent.agentType === generalPurposeAgent.agentType) ?? generalPurposeAgent, meowParentModel), meowParentModel, ${c.requestedModel}, undefined, meowInherit) : undefined;
${i}  // checked as patch 52 checks it, a refusal being the launch's error; the forced env model skips only the cap and the check of the model asked for
${i}  if (meowModel !== undefined) {
${i}    let meowForced = env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || (isCoordinatorModeEnabled() && env.CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL);
${i}    meowModel = clampSubagentChoice({ model: meowModel }, { maxModel: meowForced ? undefined : readSubagentSettings().maxModel }, { inherited: ${c.isFork} || ${c.requestedModel} === "inherit" || ${c.requestedModel} === undefined && meowGeneral, requested: meowForced ? undefined : ${c.isFork} ? "inherit" : ${c.requestedModel}, allowed: isModelAllowed(meowModel) }).model;
${i}  }
${i}  // a fork child, by upstream's own fork-in-fork check; or a briefed one
${i}  let meowCallerFork = ${c.forkReason}({ querySource: ${tuc}.options.querySource, messages: ${tuc}.messages }) !== null;
${i}  let meowPath = chooseContextPath({ inheritContext: true, subagentType: ${c.isFork} ? "fork" : meowGeneral ? "general-purpose" : ${c.subagentType}, model: meowModel, parentModel: meowParentModel, isolation: ${c.isolation}, callerInherited: meowCallerFork || ${tuc}.agentId !== undefined && hasBriefing(${tuc}.messages), callerIsFork: meowCallerFork });
${i}  if (typeof meowPath === "object" && !meowPath.forkInFork) {
${i}    logFeatureFailure("subagent_launch", "subagent_inherit_context_refused");
${i}    throw new AgentPreconditionError(meowPath.refuse);
${i}  }
${i}  if (typeof meowPath === "object") {
${i}    // a fork from inside a fork: the fork flags stay as upstream set them, so its own check refuses it, in its own words
${i}    meowContext = "fork";
${i}  } else {
${i}    if (meowPath === "fork" && !${c.available}) {
${i}      meowPath = "briefing"; // fork is switched off or denied: the conversation still goes, as a briefing
${i}    }
${i}    let meowType = ${c.subagentType} ?? generalPurposeAgent.agentType;
${i}    if (meowPath === "fork" && !${c.isFork} && (findMatchingDenyRuleByNameAndContent(${c.permissionContext}, AGENT_TOOL_NAME, meowType) || ${c.allowedAgentTypes} && !${c.allowedAgentTypes}.includes(meowType))) {
${i}      meowPath = "briefing"; // a rule denies or leaves out the type: upstream's own type checks run and refuse it
${i}    }
${i}    if (meowPath === "fork") {
${i}      ${c.isFork} = true;
${i}      ${c.forkFlag} = true;
${i}    } else {
${i}      if (${c.isFork}) {
${i}        ${c.isFork} = false;
${i}        ${c.forkFlag} = false;
${i}        ${c.subagentType} = generalPurposeAgent.agentType;
${i}      }
${i}      meowBriefing = renderBriefing(${tuc}.messages);
${i}    }
${i}    meowContext = meowPath;
${i}  }
${i}}
`;
      const withBriefing = (v) => `meowBriefing ? \`\${meowBriefing.text}\\n\\n\${${v}}\` : ${v}`;
      body = body
        .replace(c.anchor, (m) => m + block)
        .replace(MESSAGE_RE, (m, head, v, tail) => `${head}${withBriefing(v)}${tail}`)
        // a teammate's spawn prompt is stored as well as sent (task, config, mailbox): its briefing is a smaller one
        .replace(TEAMMATE_SPAWN_RE, (m, i) => `${i}${MARK}: a teammate's briefing is held to TEAMMATE_BRIEFING_TOKENS, its prompt is stored
${i}if (meowBriefing) {
${i}  meowBriefing = renderBriefing(${tuc}.messages, { budgetTokens: TEAMMATE_BRIEFING_TOKENS });
${i}}
${m}`)
        .replace(TEAMMATE_RE, (m, head, v, tail) => `${head}${withBriefing(v)}${tail}`)
        .replace(LINE_RE, (m, i1, i2, before, after) => `${i1}${MARK}: a briefing can't reach a remote agent (its definition can make it one)
${i1}if (meowContext === "briefing" && ${c.isRemote}) {
${i1}  logFeatureFailure("subagent_launch", "subagent_inherit_context_refused");
${i1}  throw new AgentPreconditionError(REMOTE_REFUSAL);
${i1}}
${i2}let meowLaunchLine = launchLine({ ${before}, context: meowContext, briefingTokens: meowBriefing?.tokens, ${after}});
`)
        .replace(TEAM_LINE_RE, (m, i1, i2, before, after) => `${i2}let meowTeamLaunchLine = launchLine({ ${before}, context: meowContext, briefingTokens: meowBriefing?.tokens, ${after}});
`);
      text = text.slice(0, a) + body + text.slice(b);
      tree.write(file, text);
    }
    for (const s of importsOf(file, tree)) ensureImport(tree, file, s);
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if ((text.match(/context: meowContext, briefingTokens: meowBriefing\?\.tokens,/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the launch line and the teammate's do not both get the context`);
    if (text.includes("the teammate launch line's context is fresh")) throw new AnchorMissing(`${file}: patch 52's placeholder teammate context is still there`);
    for (const s of [MARK, "chooseContextPath({ inheritContext: true,", "context: meowContext, briefingTokens: meowBriefing?.tokens,", "throw new AgentPreconditionError(REMOTE_REFUSAL);", ...importsOf(file, tree)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    const small = text.indexOf("meowBriefing = renderBriefing(") >= 0 ? text.search(/meowBriefing = renderBriefing\(\w+\.messages, \{ budgetTokens: TEAMMATE_BRIEFING_TOKENS \}\);/) : -1;
    if (small < 0 || small > text.indexOf("spawnTeammate({") || small < text.indexOf(MARK)) throw new AnchorMissing(`${file}: the teammate's briefing is not the smaller one`);
    if (text.includes("the launch line's context is the fork flag")) throw new AnchorMissing(`${file}: patch 52's placeholder context is still there`);
    if ((text.match(/meowBriefing \? `\$\{meowBriefing\.text\}\\n\\n\$\{\w+\}` : \w+/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the briefing does not reach both the prompt message and the teammate prompt`);
    // the fork flag is set before upstream uses it to pick the agent
    const at = text.indexOf(MARK);
    const flag = text.match(/^ *let (\w+) = \w+ && \w+;\n *\/\/ meowcode: context path/m)?.[1];
    if (!flag || text.indexOf(`if (${flag}) {`) < at) throw new AnchorMissing(`${file}: the context path is not chosen before the fork flag is used`);
    for (const name of MODULE_NAMES) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the context path uses it`);
    // its model clamp refuses as patch 52's does: whether the launch inherits, the model it asked for, the allowlist
    if (!/^ *meowModel = clampSubagentChoice\(\{ model: meowModel \}, \{ maxModel: meowForced \? undefined : readSubagentSettings\(\)\.maxModel \}, \{ inherited: (\w+) \|\| (\w+) === "inherit" \|\| \2 === undefined && meowGeneral, requested: meowForced \? undefined : \1 \? "inherit" : \2, allowed: isModelAllowed\(meowModel\) \}\)\.model;$/m.test(text)) throw new AnchorMissing(`${file}: the context path's model clamp lacks what it refuses on (inherited, requested, allowed)`);
  },
};
