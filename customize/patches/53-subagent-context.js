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
//
// A fork keeps its parent's cache key (Plan 1c Task 6; spec 6 (a) and 12, controller rulings 15,
// 40 and 73). A GPT request's prompt_cache_key is made from cacheKeyOf(agentContext)
// (meow-cache-key-id.js: meowCacheKey, else the agent's own id, else the session id, then the
// key of the session it continues), hashed once by the provider client. Every fork that
// continues its parent's prompt prefix must send the parent's key, or the parent's whole history
// goes uncached. Lines ending `// meowcode: context path (a fork keeps its parent's cache key)`,
// count-exact per file; a file whose line calls a function of meow-cache-key-id.js imports that
// one binding:
//   - launchAgent (agent-tool.js), two: before each agent context's
//     `...(<fork> && <isMainSub>(<tuc>.agentContext) && { forkOfMainConversation: true })`, the
//     line `...(<fork> && { meowCacheKey: cacheKeyOf(<tuc>.agentContext) })`. <fork> is the flag
//     the context path sets for the fork path (the one that hands the child the parent's system
//     prompt, tools and messages, on the parent's model) and <tuc> the parent's tool use context.
//     A fork inside a subagent passes the subagent's own key on.
//   - launchForkedSubagent (subagent-fork.js), one: `meowCacheKey: cacheKeyOf(<tuc>.agentContext)`
//     in its agent context, before the same spread. Every launch through it is a fork (it hands
//     over the parent's messages, system prompt and exact tools); its callers are /fork and
//     /subtask directly, and /btw and artifact-comment forks through spawnForkFromDirective.
//   - the run's metadata sidecar (turn-stream-transcript.js), one: right after the first field of
//     `persistAgentMetadata(<id>, <continuation>, { agentType: ..., ...`, the key the run's
//     override context carries. The sidecar does not merge unknown fields on a continuation
//     (persistAgentMetadata copies a fixed list); the key survives because the resume line below
//     puts it back on the resumed run's agent context and this line writes it again.
//   - the resume's agent context (subagent-resume.js), one: before `invocationKind: "resume",`, a
//     resumed fork takes the key from its sidecar. A fork launched by an older build (no key
//     stored) keys on the session (cacheKeyOf(undefined)): right for a fork of the main
//     conversation, one miss for a fork of a subagent (controller ruling m16).
//   - /branch (conversation-branch.js), one: once the branch exists (right after its maker hands
//     the new id back, past "nothing to branch yet" and its other failures), the new session keys
//     on the current one's key (keyForkedSession).
//   - the resume step every resume flow calls with the conversation it loaded once the session's
//     id is final (session-restore-recordings.js, the function that rearms the refusal header),
//     one: keyResumedSession reads which session the conversation's first request was sent in, as
//     upstream records it (requestSessionId on every message a forked transcript copied in,
//     forkedFrom in a /branch one), so --resume --fork-session, a background fork and a later
//     --resume of either key the main loop on the session they continue. The assert counts that
//     step's callers (REARM_CALLS), so a resume flow added or dropped upstream is looked at, and
//     checks each caller calls it after its session switch (the move to another id or the
//     resume-or-fork decision, or the await of the loader that makes one), so a call moved ahead
//     of the switch fails the build.
// The briefing and fresh paths keep the agent's own id; runForkedAgent's forks (compaction, side
// questions) don't override the agent context, so they already key on their parent.
import { fileWith, specifier, ensureImport, functionContaining, parseModule, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: context path";

// all matched inside launchAgent (the function holding the fork decision), every local captured
const FORK_RE = /^( *)let (\w+) = (\w+) !== undefined && [\w$]+\(\3\) === FORK_AGENT_TYPE;\n/m;
const AVAILABLE_RE = (isFork) => new RegExp(`^( *)let (\\w+) = ${escapeRe(isFork)} && (\\w+);\\n`, "m");
// `let { subagent_type: ..., ..., isolation } = agentInput;` (a shorthand key binds its own name)
const INPUT_RE = /^ *let \{\n *subagent_type: (\w+),\n(?: *[\w$]+(?:: [\w$]+)?,\n)*? *isolation(?:: (\w+))?\n *\} = (\w+);\n/m;
const AGENTS_RE = /^ *let \{\n *activeAgents(?:: (\w+))?,\n *allowedAgentTypes(?:: (\w+))?\n *\} = \w+\.options\.agentDefinitions;\n/m;
const PERMISSION_RE = /^ *let (\w+) = getEffectiveToolPermissionContext\((\w+)\);\n *let (\w+) = \1\.mode;\n/m;
// `let requestedModel2 = isFork ? "inherit" : requestedModel;`, then upstream's resolution of it:
// `let modelFacts = await <resolve>({ ..., model: requestedModel2, ... }); let resolvedModel = modelFacts.model;`
const MODEL_RE = /^( *)let (\w+) = (\w+) \? "inherit" : (\w+);\n(?:\1[^\n]*\n)*?\1let (\w+) = await \w+\(\{\n(?:\1 +[^\n]*\n)*?\1  model: \2,\n(?:\1 +[^\n]*\n)*?\1\}\);\n\1let \w+ = \5\.model;\n/m;
// (the forwarded copies may be optional: `...(<forwarding>?.copies ?? [])`)
// (upstream may give the message literal properties before its content, like `rowSource: "recorded",`)
const MESSAGE_RE = /(= \[\.\.\.(?:\w+\.copies|\(\w+\?\.copies \?\? \[\]\)), createUserMessage\(\{\n(?: *\w+: "[^"\n]*",\n)* *content: )(\w+)(\n *\}\)\];\n)/;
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
  ...normalizerImport(tree, file),
];
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");

// module-level names (imports, classes) the inserted code uses; every local is captured
const MODULE_NAMES = ["getPlanModeModel", "resolveSubagentModel", "getExploreAgentModel", "generalPurposeAgent", "normalizeAgentType", "env", "isCoordinatorModeEnabled",
  "AgentPreconditionError", "logFeatureFailure", "clampSubagentChoice", "readSubagentSettings", "findMatchingDenyRuleByNameAndContent", "AGENT_TOOL_NAME"];
const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);

// upstream's agent type normalizer, normalizeAgentType(type) (`return <s>(<type>).toLowerCase()
// .replace(/[\p{White_Space}\p{Pd}_]+/gu, "")`), found by that body: 2.1.337 moved it into a chunk
// under a minified name. Imported as normalizeAgentType unless the module binds that name already.
const NORMALIZE_RE = /^function ([\w$]+)\(([\w$]+)\) \{\n  return [\w$]+\(\2\)\.toLowerCase\(\)\.replace\(\/\[\\p\{White_Space\}\\p\{Pd\}_\]\+\/gu, ""\);\n\}\n/gm;
function normalizerImport(tree, file) {
  if (moduleBound(tree.read(file), "normalizeAgentType")) return [];
  const hits = tree.grepFiles("[\\p{White_Space}\\p{Pd}_]+/gu").flatMap((f) => [...tree.read(f).matchAll(NORMALIZE_RE)]
    .filter((m) => new RegExp(`^export \\{[^}]*(?<![\\w$])${m[1].replace(/\$/g, "\\$")}(?![\\w$])[^}]*\\}`, "m").test(tree.read(f))).map((m) => [f, m[1]]));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} modules export the agent type normalizer (normalizeAgentType: ...toLowerCase().replace(/[\\p{White_Space}\\p{Pd}_]+/gu, "")), not one`);
  const [[at, name]] = hits;
  return [`import { ${name === "normalizeAgentType" ? name : `${name} as normalizeAgentType`} } from "${specifier(file, at)}";`];
}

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

// ---- a fork keeps its parent's cache key ----------------------------------------------------
const KEY_MARK = `${MARK} (a fork keeps its parent's cache key)`;
const KEY_MODULE = "meow-cache-key-id.js";
const keyImport = (file, name) => `import { ${name} } from "${specifier(file, KEY_MODULE)}";`;
// an agent context's `...(<flag> && <isMainSub>(<tuc>.agentContext) && { forkOfMainConversation: true }),`
const MAIN_FORK_SPREAD_RE = /^( *)\.\.\.\((\w+) && \w+\((\w+)\.agentContext\) && \{\n *forkOfMainConversation: true\n *\}\),\n/gm;
// launchForkedSubagent's: `...(<isMainSub>(<tuc>.agentContext) && { forkOfMainConversation: true }),`
const FORKED_SPREAD_RE = /^( *)\.\.\.\(\w+\((\w+)\.agentContext\) && \{\n *forkOfMainConversation: true\n *\}\),\n/gm;
const FORKED_NEEDLE = "createForkFallbackMessage(prompt)";
// the run's sidecar write, its first field the agent type; and the override its context comes from
const META_NEEDLE = "persistAgentMetadata(";
const META_RE = /^( *)persistAgentMetadata\(\w+, \w+, \{\n( *)agentType: \w+\.agentType,\n/gm;
const OVERRIDE_RE = /createChildToolUseContext\(\w+, \{\n(?: [^\n]*\n)*? +agentContext: (\w+)\?\.agentContext \?\? /;
const RESUME_NEEDLE = 'invocationKind: "resume",';
// /branch: the maker makes the new id (`let <fork> = <uuid>(); let <orig> = currentSessionId();`)
// and writes the branch; its caller, which records the branch's origin, takes the id back
const BRANCH_NEEDLE = "forkedFromSessionId: ";
const BRANCH_IDS_RE = /^( +)let (\w+) = \w+\(\);\n\1let (\w+) = currentSessionId\(\);\n/gm;
const branchCallRe = (maker) => new RegExp(`^( +)let \\{\\n((?:\\1  [^\\n]*\\n)*?)\\1\\} = await ${escapeRe(maker)}\\([^\\n]*\\);\\n`, "gm");
// the resume step: the function that rearms the refusal header from the loaded conversation
const REARM_NEEDLE = '"header_rearmed"';
// its callers: restoreSession (startup --resume/--continue, background forks), the resume picker,
// the session's own resume (/resume, /branch) and the headless one (-p and the SDK)
export const REARM_CALLS = 4;
// the session switches each caller must call it after: upstream's move to another session id (the
// one function that clears the request journal's last main request for the id it is handed) and
// its resume-or-fork decision
const TRANSITION_NEEDLE = ".requestJournal.clearLastMainThreadRequest(";
const RESUME_DECISION_NEEDLE = '"unadoptable_session_id"';

// the line starting at `at`, indented `ind`, is a property of a `let <x> = {` literal one level out
function inLiteral(text, at, ind) {
  const outer = ind.slice(2);
  const head = text.slice(0, at);
  const open = head.lastIndexOf(`\n${outer}let `);
  return open >= 0 && /^let \w+ = \{\n/.test(head.slice(open + 1 + outer.length)) && !head.slice(open).includes(`\n${outer}}`);
}
// An edit puts `line` in at the line start `at`: `before` the anchor line that starts there (done
// when the line above it is `line`), or `after` the anchor line that ends there (done when the
// line at `at` is `line`).
const before = (text, at, line) => ({ at, line, done: text.slice(Math.max(0, at - line.length - 1), at) === `${line}\n` });
const after = (text, at, line) => ({ at, line, done: text.startsWith(`${line}\n`, at) });

// launchAgent's two agent contexts (background and foreground)
function agentToolKey(tree) {
  const file = target(tree);
  const text = tree.read(file);
  const forkAt = text.search(FORK_RE);
  if (forkAt < 0) throw new AnchorMissing(`${file}: the fork decision (normalizeAgentType(...) === FORK_AGENT_TYPE)`);
  const [a, b] = enclosing(text, forkAt, file);
  const body = text.slice(a, b);
  const isFork = body.match(FORK_RE)[2];
  const forkFlag = body.match(AVAILABLE_RE(isFork))?.[2];
  const tuc = body.match(PERMISSION_RE)?.[2];
  if (!forkFlag || !tuc) throw new AnchorMissing(`${file}: launchAgent: the fork flag (${isFork} && available) or the permission context`);
  const spreads = [...body.matchAll(MAIN_FORK_SPREAD_RE)];
  if (spreads.length !== 2) throw new AnchorMissing(`${file}: launchAgent: ${spreads.length} agent contexts mark a fork of the main conversation, not two`);
  const edits = spreads.map((m) => {
    const [, ind, flag, ctx] = m;
    if (flag !== forkFlag || ctx !== tuc) throw new AnchorMissing(`${file}: launchAgent: an agent context marks the fork with ${flag} on ${ctx}, not the fork flag ${forkFlag} on ${tuc}`);
    if (!inLiteral(body, m.index, ind)) throw new AnchorMissing(`${file}: launchAgent: the fork mark at ${flag} is not in a \`let <context> = {\` literal`);
    return before(text, a + m.index, `${ind}...(${flag} && { meowCacheKey: cacheKeyOf(${tuc}.agentContext) }), ${KEY_MARK}`);
  });
  return { key: "the Agent tool's fork contexts", file, text, edits, imports: [keyImport(file, "cacheKeyOf")] };
}

// launchForkedSubagent's agent context: every launch through it is a fork of <tuc>'s conversation
async function forkedSubagentKey(tree) {
  const fn = await functionContaining(tree, FORKED_NEEDLE);
  const { file } = fn;
  const text = tree.read(file);
  const body = text.slice(fn.start, fn.end);
  const spreads = [...body.matchAll(FORKED_SPREAD_RE)];
  if (spreads.length !== 1) throw new AnchorMissing(`${file}: ${fn.name}: ${spreads.length} agent contexts mark a fork of the main conversation, not one`);
  const [m] = spreads;
  const [, ind, tuc] = m;
  if (!body.includes(`forkContextMessages: ${tuc}.messages,`)) throw new AnchorMissing(`${file}: ${fn.name}: the fork does not continue ${tuc}.messages, the conversation its agent context is marked from`);
  if (!inLiteral(body, m.index, ind)) throw new AnchorMissing(`${file}: ${fn.name}: the fork mark is not in a \`let <context> = {\` literal`);
  return { key: "launchForkedSubagent's context", file, text, edits: [before(text, fn.start + m.index, `${ind}meowCacheKey: cacheKeyOf(${tuc}.agentContext), ${KEY_MARK}`)], imports: [keyImport(file, "cacheKeyOf")] };
}

// the run's sidecar keeps the key its override context carries
function metadataKey(tree) {
  const hits = tree.grepFiles(META_NEEDLE).flatMap((file) => [...tree.read(file).matchAll(META_RE)].map((m) => ({ file, m })));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} calls read \`persistAgentMetadata(<id>, <continuation>, { agentType: <def>.agentType, ...\`, not one`);
  const [{ file, m }] = hits;
  const text = tree.read(file);
  const [a, b] = enclosing(text, m.index, file);
  const fnText = text.slice(a, b);
  const calls = fnText.split("createChildToolUseContext(").length - 1;
  const override = fnText.match(OVERRIDE_RE)?.[1];
  if (calls !== 1 || !override) throw new AnchorMissing(`${file}: the run around persistAgentMetadata no longer builds its one context with \`createChildToolUseContext(<parent>, { ..., agentContext: <override>?.agentContext ?? ...\``);
  const line = `${m[2]}...(typeof ${override}?.agentContext?.meowCacheKey === "string" && { meowCacheKey: ${override}.agentContext.meowCacheKey }), ${KEY_MARK}`;
  return { key: "the agent's metadata", file, text, edits: [after(text, m.index + m[0].length, line)], imports: [] };
}

// the property `key: <Identifier>` of an object pattern, as its local name
function patternLocal(pattern, key) {
  const p = pattern.properties.find((q) => q.type === "ObjectProperty" && !q.computed && q.key.type === "Identifier" && q.key.name === key);
  return p?.value?.type === "Identifier" ? p.value.name : null;
}

// the resume's agent context: the one top-level function that destructures `{ ..., meta: <meta>,
// ..., isResumedFork: <isFork>, ... }` at its own level and later builds `let <ctx> = { ...,
// invocationKind: "resume", ... }` there
async function resumeKey(tree) {
  const hits = [];
  for (const file of tree.grepFiles(RESUME_NEEDLE)) {
    const ast = await parseModule(tree, file);
    for (const top of ast.program.body) {
      const fn = top.type === "ExportNamedDeclaration" ? top.declaration : top;
      if (fn?.type !== "FunctionDeclaration") continue;
      let names = null;
      for (const s of fn.body.body) {
        if (s.type !== "VariableDeclaration" || s.declarations.length !== 1) continue;
        const d = s.declarations[0];
        if (d.id.type === "ObjectPattern") {
          const meta = patternLocal(d.id, "meta"), isFork = patternLocal(d.id, "isResumedFork");
          if (meta && isFork) names = { meta, isFork };
        } else if (names && d.init?.type === "ObjectExpression") {
          const kind = d.init.properties.find((p) => p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier" && p.key.name === "invocationKind" && p.value.type === "StringLiteral" && p.value.value === "resume");
          if (kind) hits.push({ file, name: fn.id.name, kind, ...names });
        }
      }
    }
  }
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} functions build a resume's agent context (invocationKind: "resume") after destructuring \`meta\` and \`isResumedFork\` at their own level, not one${hits.length ? `: ${hits.map((h) => `${h.file}:${h.name}`).join(", ")}` : ""}`);
  const [{ file, kind, meta, isFork }] = hits;
  const text = tree.read(file);
  const at = text.lastIndexOf("\n", kind.start) + 1;
  const ind = text.slice(at, kind.start);
  if (ind.trim()) throw new AnchorMissing(`${file}: invocationKind: "resume" does not start a line`);
  const line = `${ind}...(${isFork} && { meowCacheKey: typeof ${meta}?.meowCacheKey === "string" ? ${meta}.meowCacheKey : cacheKeyOf(undefined) }), ${KEY_MARK}`;
  return { key: "the resume's agent context", file, text, edits: [before(text, at, line)], imports: [keyImport(file, "cacheKeyOf")] };
}

// /branch: once the branch exists, the new session keys on the current one's key. The line goes
// in the maker's caller, right after the maker returns the new id: past "nothing to branch yet"
// and every other way making the branch fails (a diskless session, no transcript, no messages, a
// failed write, the storage-backed maker's own checks), so a branch that was never made keys
// nothing.
function branchKey(tree) {
  const file = fileWith(tree, BRANCH_NEEDLE, "sessions/conversation/conversation-branch.js");
  const text = tree.read(file);
  // the maker: makes the new id and writes the branch's messages under it, from <orig>
  const makers = [...text.matchAll(BRANCH_IDS_RE)].flatMap((m) => {
    const [a, b] = enclosing(text, m.index, file);
    const fnText = text.slice(a, b);
    const name = /^(?:async )?function\*? (\w+)\(/.exec(fnText)?.[1];
    return name && fnText.includes(`sessionId: ${m[2]},`) && new RegExp(`forkedFrom: \\{\\n *sessionId: ${escapeRe(m[3])},\\n`).test(fnText) ? [name] : [];
  });
  if (makers.length !== 1) throw new AnchorMissing(`${file}: ${makers.length} functions make a branch's id (\`let <fork> = <uuid>(); let <orig> = currentSessionId();\`) and write its messages under it from <orig>, not one`);
  const [maker] = makers;
  // its caller: `let { sessionId: <sid>, ... } = await <maker>(...);` in the function that records
  // the branch's origin as `forkedFromSessionId: <orig>`, <orig> being its own currentSessionId()
  const calls = [...text.matchAll(branchCallRe(maker))].flatMap((m) => {
    const sid = /^ +sessionId(?:: (\w+))?,?$/m.exec(m[2]);
    if (!sid) return [];
    const [a, b] = enclosing(text, m.index, file);
    const fnText = text.slice(a, b);
    const origs = [...fnText.matchAll(/^ +let (\w+) = currentSessionId\(\);$/gm)].filter((o) => a + o.index < m.index && fnText.includes(`forkedFromSessionId: ${o[1]}`)).map((o) => o[1]);
    return origs.length === 1 ? [{ m, sid: sid[1] ?? "sessionId", orig: origs[0] }] : [];
  });
  if (calls.length !== 1) throw new AnchorMissing(`${file}: ${calls.length} calls read \`let { sessionId, ... } = await ${maker}(...);\` in a function that records the branch's origin (\`let <orig> = currentSessionId();\` and forkedFromSessionId: <orig>), not one`);
  const [{ m, sid, orig }] = calls;
  return { key: "/branch's new session", file, text, edits: [after(text, m.index + m[0].length, `${m[1]}keyForkedSession(${sid}, ${orig}); ${KEY_MARK}`)], imports: [keyImport(file, "keyForkedSession")] };
}

// every resume: the session keys on the one its loaded conversation's first request was sent in
async function resumedSessionKey(tree) {
  const fn = await functionContaining(tree, REARM_NEEDLE);
  const { file, name } = fn;
  const text = tree.read(file);
  const head = new RegExp(`^(?:async )?function ${escapeRe(name)}\\((\\w+), (\\w+)\\) \\{\\n(?:( +)keyResumedSession\\(\\1\\); ${escapeRe(KEY_MARK)}\\n)?( +)if \\(\\2\\) \\{\\n\\4  return;\\n\\4\\}\\n`).exec(text.slice(fn.start, fn.end));
  if (!head) throw new AnchorMissing(`${file}: ${name} (holding ${REARM_NEEDLE}) no longer reads \`function ${name}(<messages>, <isFork>) { if (<isFork>) { return; } ...\``);
  const [, messages, , , ind] = head;
  // its callers, every resume flow upstream has; aliased calls count as missing ones
  const call = new RegExp(`(?<![\\w$.])${escapeRe(name)}\\(`, "g");
  const sites = tree.grepFiles(`${name}(`).map((f) => [f, (tree.read(f).match(call) ?? []).length - (tree.read(f).match(new RegExp(`\\bfunction ${escapeRe(name)}\\(`, "g")) ?? []).length]).filter(([, n]) => n > 0);
  const calls = sites.reduce((n, [, k]) => n + k, 0);
  if (calls !== REARM_CALLS) throw new AnchorMissing(`${file}: the resume step ${name} is called ${calls} times (${sites.map(([f, n]) => `${f}: ${n}`).join(", ")}), not ${REARM_CALLS}: a resume flow was added or dropped; make sure every resume still derives the session's cache key (keyResumedSession), then update REARM_CALLS`);
  const at = fn.start + text.slice(fn.start).indexOf("{\n") + 2;
  return { key: "the resumed session", file, text, step: name, edits: [after(text, at, `${ind}keyResumedSession(${messages}); ${KEY_MARK}`)], imports: [keyImport(file, "keyResumedSession")] };
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
const NOT_CHILDREN = new Set(["loc", "extra", "leadingComments", "trailingComments", "innerComments"]);
// every node under `node` (itself included), each with the functions around it, innermost last
function nodesWithin(node, around = []) {
  const out = [];
  const stack = [[node, around]];
  while (stack.length) {
    const [n, fns] = stack.pop();
    if (!n || typeof n.type !== "string") continue;
    const inner = FUNCTIONS.has(n.type) ? [...fns, n] : fns;
    out.push([n, inner]);
    for (const k in n) {
      if (NOT_CHILDREN.has(k)) continue;
      const v = n[k];
      if (Array.isArray(v)) for (const c of v) stack.push([c, inner]);
      else if (v && typeof v === "object" && typeof v.type === "string") stack.push([v, inner]);
    }
  }
  return out;
}

// The names of upstream's session switches: its move to another session id (the function that
// clears the request journal's last main request for the id it is handed) and its resume-or-fork
// decision.
async function switchNames(tree) {
  const moves = new Set();
  for (const file of tree.grepFiles(TRANSITION_NEEDLE)) {
    const text = tree.read(file);
    for (let at = text.indexOf(TRANSITION_NEEDLE); at >= 0; at = text.indexOf(TRANSITION_NEEDLE, at + 1)) {
      const [a] = enclosing(text, at, file);
      const head = /^(?:async )?function (\w+)\((\w+)[,)]/.exec(text.slice(a));
      if (head && text.startsWith(`${TRANSITION_NEEDLE}${head[2]});`, at)) moves.add(head[1]);
    }
  }
  if (moves.size !== 1) throw new AnchorMissing(`${moves.size} functions move the session to the id they are handed (\`${TRANSITION_NEEDLE}<id>);\`), not one`);
  return [...moves, (await functionContaining(tree, RESUME_DECISION_NEEDLE)).name];
}

// Every call of the resume step comes after its function's session switches, so the session's key
// is derived for the session's final id: after each call there of a switch (under the name the
// file imports it as), and after each await of a function of the same file that makes one (the
// headless flow switches inside its loader). A function that calls the step with no switch before
// it, or one that switches after it, fails the build.
async function assertResumeOrder(tree, step) {
  const switches = await switchNames(tree);
  for (const file of tree.grepFiles(`${step}(`)) {
    const text = tree.read(file);
    const ast = await parseModule(tree, file);
    const locals = new Set(switches);
    for (const n of ast.program.body)
      if (n.type === "ImportDeclaration") for (const sp of n.specifiers) if (sp.type === "ImportSpecifier" && switches.includes(sp.imported.name ?? sp.imported.value)) locals.add(sp.local.name);
    const calls = (n, names) => n.type === "CallExpression" && n.callee.type === "Identifier" && names.has(n.callee.name);
    const loaders = new Set(ast.program.body.map((n) => (n.type === "ExportNamedDeclaration" ? n.declaration : n))
      .filter((d) => d?.type === "FunctionDeclaration" && nodesWithin(d.body).some(([c]) => calls(c, locals))).map((d) => d.id.name));
    const lineOf = (i) => text.slice(0, i).split("\n").length;
    const steps = new Set([step]);
    for (const [n, fns] of nodesWithin(ast.program)) {
      if (!calls(n, steps)) continue;
      const points = nodesWithin(fns.at(-1)?.body ?? ast.program).map(([c]) => c).filter((c) => calls(c, locals) || (c.type === "AwaitExpression" && c.argument && calls(c.argument, loaders)));
      if (!points.length) throw new AnchorMissing(`${file}:${lineOf(n.start)}: the resume step ${step} is called in a function with no session switch (${switches.join(", ")}, or the await of a loader that makes one): check its key is derived for the session's final id`);
      const late = points.filter((c) => c.start > n.start);
      if (late.length) throw new AnchorMissing(`${file}:${lineOf(n.start)}: the resume step ${step} runs before the session switch at line ${late.map((c) => lineOf(c.start)).join(", ")}: the session's key would be derived for the id it is leaving`);
    }
  }
}

async function keyShapes(tree) {
  return [agentToolKey(tree), await forkedSubagentKey(tree), metadataKey(tree), await resumeKey(tree), branchKey(tree), await resumedSessionKey(tree)];
}

async function applyKeys(tree) {
  const shapes = await keyShapes(tree);
  const byFile = new Map();
  for (const s of shapes) for (const e of s.edits) if (!e.done) byFile.set(s.file, [...(byFile.get(s.file) ?? []), e]);
  for (const [file, edits] of byFile) {
    let text = tree.read(file);
    for (const e of edits.sort((x, y) => y.at - x.at)) text = text.slice(0, e.at) + `${e.line}\n` + text.slice(e.at);
    tree.write(file, text);
  }
  for (const s of shapes) for (const statement of s.imports) ensureImport(tree, s.file, statement);
}

async function assertKeys(tree) {
  const shapes = await keyShapes(tree);
  const expected = new Map();
  for (const s of shapes) {
    expected.set(s.file, (expected.get(s.file) ?? 0) + s.edits.length);
    for (const e of s.edits) if (!e.done) throw new AnchorMissing(`${s.file}: ${s.key}: missing \`${e.line.trim()}\` in its place`);
    for (const statement of s.imports) if (!s.text.includes(`\n${statement}\n`) && !s.text.startsWith(`${statement}\n`)) throw new AnchorMissing(`${s.file}: missing ${statement}`);
  }
  for (const [file, n] of expected) {
    const found = tree.read(file).split("\n").filter((l) => l.includes(KEY_MARK)).length;
    if (found !== n) throw new AnchorMissing(`${file}: ${found} lines carry the fork-key mark, not ${n}`);
  }
  for (const s of shapes) if (s.step) await assertResumeOrder(tree, s.step);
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
${i}  // capped as patch 52 caps it (not under a forced env model); only a prediction, so it refuses nothing: patch 52 checks
${i}  // the launch once the spawn hook has run, and only it knows a workflow run's env model
${i}  if (meowModel !== undefined) {
${i}    let meowForced = env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || (isCoordinatorModeEnabled() && env.CLAUDE_CODE_COORDINATOR_FORCE_WORKER_INHERIT_MODEL);
${i}    meowModel = clampSubagentChoice({ model: meowModel }, { maxModel: meowForced ? undefined : readSubagentSettings().maxModel }, { refuse: false }).model;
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
    await applyKeys(tree);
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
    // its model clamp caps the prediction and refuses nothing (patch 52 checks the launch)
    if (!/^ *meowModel = clampSubagentChoice\(\{ model: meowModel \}, \{ maxModel: meowForced \? undefined : readSubagentSettings\(\)\.maxModel \}, \{ refuse: false \}\)\.model;$/m.test(text)) throw new AnchorMissing(`${file}: the context path's model clamp is missing, or may refuse`);
    await assertKeys(tree);
  },
};
