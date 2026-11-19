// Every subagent's prompt gets Meow's per-model paragraphs (keep working, verification, no extra
// review rounds, the date) for its clamped model and effort (patch 52), chosen by
// paragraphsFor (meow-subagent-guide.js). In launchAgent (agent tool):
//   - fresh and briefing launches: once the tool pool is assembled (upstream's pool helper, given
//     the tool use context, the permission context and the session's MCP tools), the paragraphs
//     for the tools the agent really gets (the pool resolved for its definition as the runner
//     resolves it, WebFetch admitted again by addWebFetchAgentTool where the runner admits it) end
//     the system prompt: they are appended to the background launch instructions that become the
//     runner's override prompt, and put on the agent definition (`meowParagraphs`) for the
//     launches that pass no override (a worktree or another cwd), where the runner (runAgentQuery)
//     builds the prompt itself and now ends it with them. Both give the same shape: the
//     background sections, then the paragraphs as one block;
//   - a fork: its system prompt is the parent's and stays as it is (the prompt cache); the
//     paragraphs, for the parent's exact tools, go in front of the directive: the first argument
//     of the call the fork branch builds its prompt messages with (`agentPromptMessages =
//     <f>(<directive>, ...)`). The prompt the result and the task show stays the caller's;
//   - either way the launch records what chose them (launchRecord: model, effort, the deciding tool
//     names, the date) in the agent's sidecar (`meowLaunch`, through a runner option of its own,
//     `meowSidecar`, spread into the sidecar the runner writes: not upstream's extraMetadata, whose
//     mere presence makes the runner treat the launch as a continuation and skip its first-spawn
//     bookkeeping).
// On resume (resumeAgent, the SendMessage path) the runner rebuilds a fresh agent's system prompt
// from its definition: the recorded launch gives it the same paragraphs again (resumeParagraphs),
// so the prompt matches its earlier requests byte for byte (a changed system prompt drops the cache
// and, with preserved thinking, the earlier thinking). The record is carried into the rewritten
// sidecar, and its effort is registered as the agent's own turn effort (meow-turn-effort.js) unless
// this process already holds one, so a resumed fork keeps its effort across processes.
// `today` is the session's date (getSessionDate, the one the session prompt's date uses), not a
// clock read. No paragraphs means no change. Every upstream local the inserted code uses is
// captured from its function's own text; module-level names are checked to be bound at module level.
import { fileWith, specifier, ensureImport, parseModule, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: per-model paragraphs";

const FORK_RE = /^( *)if \((\w+)\) \{\n *if \((\w+)\.renderedSystemPrompt\) \{\n/m; // the fork branch: flag, tool use context
const FORK_CALL_RE = /^( *)agentPromptMessages = ([\w$]+)\((\w+), /m; // the fork's prompt messages: the builder, the directive first
const PROMPT_RE = /^ *let \w+ = (\w+)\.getSystemPrompt\(\{\n *toolUseContext,\n *primedAgentMemory\n *\}\);\n/m; // the selected agent
// the child's depth, one past the caller's: `getAgentDepth(<ctx>.agentContext) + 1`, or `<depth> + 1` of a
// local upstream computes from getAgentDepth (`let <depth> = ...getAgentDepth(...)...;`)
const DEPTH_RE = /^ *let (\w+) = (?:getAgentDepth\(\w+\.agentContext\)|(\w+)) \+ 1;\n/gm;
const depthOf = (body) => [...body.matchAll(DEPTH_RE)].find((m) => !m[2] || new RegExp(`^ *let ${m[2]} = [^\n]*\\bgetAgentDepth\\(`, "m").test(body));
const LAUNCH_RE = /^ *let \{\n *effectiveIsolation,\n *\w+,\n *(\w+)\n *\} = resolveLaunchMode\(/m; // shouldRunAsync
const POOL_RE = /^( *)let (\w+) = \w+\((\w+), \w+, \3\.getAppState\(\)\.mcp\.tools\.concat\(\w+\)\);\n/m; // the pool helper, on the session's MCP tools
const PERMISSION_RE = /^ *let (\w+) = getEffectiveToolPermissionContext\((\w+)\);\n/m; // the parent's, as the runner reads it
const MODEL_RE = /let meowModelClamp = clampSubagentChoice\(\{ model: (\w+) \}/; // patch 52's, on the resolved model
const RUN_OPTIONS_RE = (selected) => new RegExp(`^( *)let \\w+ = \\{\\n( *)agentDefinition: ${selected},\\n *promptMessages: agentPromptMessages,\\n`, "m");
const MODULE_NAMES = ["resolveTools", "addWebFetchAgentTool", "getSubagentMemoryMode", "paragraphsFor", "promptWithParagraphs", "directiveWithParagraphs", "launchRecord", "getSessionDate"];

// the runner: where it builds a subagent's system prompt from its definition when no override is given
// the runner's continuation test, which must stay as upstream wrote it, its options and its sidecar write
const CONTINUATION = "let isContinuation = recordedUuids !== undefined || extraMetadata !== undefined;";
const RUNNER_PARAM_RE = /\n( *)extraMetadata,\n/;
const RUNNER_SIDECAR_RE = /^( *)\.\.\.extraMetadata\n( *)\}, (\w+)\.storageV5\)\.catch\(/m;
const RUNNER_RE = /^( *)let (\w+) = (\w+)\?\.systemPrompt \? \3\.systemPrompt : (\w+)\(await (\w+)\((\w+), ([^\n]*)\)\);\n/m;
// the resume: the effort it restores (sidecar, fork flag), the task record (agent id), the runner options (definition)
const RESUME_EFFORT_RE = /^ *let \w+ = (\w+)\?\.isObserver \|\| (\w+) \? undefined : \w+;\n/m;
const RESUME_ID_RE = /^ *let (\w+) = \w+\.get\((\w+)\);\n *let \w+ = isLocalAgent\(\1\) \? \1\.result : undefined;\n/m;
// where upstream prepares the resume in a function of its own and hands the run what it found: the
// run's own `let { ... }` destructure of it (`meta: <sidecar>,` ... `isResumedFork: <isFork>,`, one
// level in), never a callback's parameters of the same names, and its own `agentId`
const RESUME_HANDED_RE = /^( *)let \{\n(?:\1 [^\n]*\n)*?\1  meta: (\w+),\n(?:\1 [^\n]*\n)*?\1  isResumedFork: (\w+),\n/m;
const RESUME_AGENT_RE = /^(?:async )?function\*? [\w$]+\(\{\n *agentId(?:: (\w+))?,\n/;
const RESUME_OPTIONS_RE = /^( *)let \w+ = \{\n( *)agentDefinition: (\w+),\n *promptMessages: /m;
const RESUME_NAMES = ["resumeParagraphs", "ownTurnEffort", "setOwnTurnEffort"];
const MARK_RESUME = "// meowcode: per-model paragraphs on resume";

// the names a pattern binds
const boundBy = (node, out = []) => {
  if (!node) return out;
  if (node.type === "Identifier") out.push(node.name);
  else if (node.type === "ObjectPattern") for (const p of node.properties) boundBy(p.type === "RestElement" ? p.argument : p.value, out);
  else if (node.type === "ArrayPattern") for (const e of node.elements) boundBy(e, out);
  else if (node.type === "AssignmentPattern") boundBy(node.left, out);
  else if (node.type === "RestElement") boundBy(node.argument, out);
  return out;
};
// The names in scope at offset `at` of a module: its own, and those of every function and block
// around `at` (parameters, declarations, function names), so a name a nested callback's
// parameters bind is not seen outside it.
function visibleAt(ast, at) {
  const names = new Set();
  const declare = (statements) => {
    for (const st of statements ?? []) {
      const d = st.type === "ExportNamedDeclaration" ? st.declaration : st;
      if (d?.type === "VariableDeclaration") for (const v of d.declarations) boundBy(v.id).forEach((n) => names.add(n));
      else if ((d?.type === "FunctionDeclaration" || d?.type === "ClassDeclaration") && d.id) names.add(d.id.name);
      else if (d?.type === "ImportDeclaration") for (const sp of d.specifiers) names.add(sp.local.name);
    }
  };
  const visit = (node) => {
    if (!node || typeof node.type !== "string" || node.start > at || node.end < at) return;
    if (/Function/.test(node.type)) for (const p of node.params ?? []) boundBy(p).forEach((n) => names.add(n));
    if (Array.isArray(node.body)) declare(node.body);
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach(visit); else if (v && typeof v.type === "string" && k !== "loc") visit(v);
    }
  };
  visit(ast.program);
  return names;
}

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
const runnerFile = (tree) => fileWith(tree, "let isContinuation = recordedUuids !== undefined", "agent/remote/turn-stream-transcript.js");
const resumeFile = (tree) => fileWith(tree, "subagent_resume_fork_prompt_missing", "agent/subagents/subagent-resume.js");
const runnerImport = (file) => `import { promptWithParagraphs } from "${specifier(file, "meow-subagent-guide.js")}";`;
const resumeImports = (file) => [
  `import { resumeParagraphs } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { ownTurnEffort, setOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`,
];

// [start, end) of the top-level function around `at`
function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}

const importsOf = (file, tree) => [
  `import { paragraphsFor, promptWithParagraphs, directiveWithParagraphs, launchRecord } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { getSessionDate } from "${specifier(file, fileWith(tree, "function getSessionDate(", "tools/memory/get-session-time-zone.js"))}";`,
  `import { addWebFetchAgentTool } from "${specifier(file, fileWith(tree, "function addWebFetchAgentTool(", "meowcode-engine.js"))}";`,
];

// launchAgent: the paragraphs, the launch record and where each goes
function patchTool(tree) {
  const file = target(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    const [a, b] = enclosing(text, text.search(FORK_CALL_RE), file, "the fork directive");
    let body = text.slice(a, b);
    const fork = body.match(FORK_RE);
    const call = body.match(FORK_CALL_RE);
    const prompt = body.match(PROMPT_RE);
    const depth = depthOf(body);
    const launch = body.match(LAUNCH_RE);
    const pool = body.match(POOL_RE);
    const model = body.match(MODEL_RE);
    const perm = body.match(PERMISSION_RE);
    for (const [m, what] of [[fork, "the fork branch (renderedSystemPrompt)"], [call, "the fork's prompt messages (agentPromptMessages = f(directive, ...))"], [prompt, "the agent's getSystemPrompt"],
      [depth, "the agent depth"], [launch, "the launch mode"], [pool, "the assembled tool pool"], [model, "patch 52's model clamp"], [perm, "the permission context"],
      [/let meowEffort = /.exec(body), "patch 52's clamped effort"], [/let backgroundAgentInstructions;/.exec(body), "the background instructions"]]) {
      if (!m) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
    }
    const [, , forkFlag, tuc] = fork;
    const [, ci, build, directive] = call;
    if ((body.match(new RegExp(FORK_CALL_RE.source, "gm")) ?? []).length !== 1) throw new AnchorMissing(`${file}: launchAgent: not one call building the fork's prompt messages`);
    if (fork.index > call.index) throw new AnchorMissing(`${file}: launchAgent: the fork's prompt messages are not built in the fork branch`);
    const selected = prompt[1];
    const resolved = model[1];
    const runOptions = RUN_OPTIONS_RE(selected).exec(body);
    if (!runOptions) throw new AnchorMissing(`${file}: launchAgent: the runner options (agentDefinition: ${selected}, promptMessages)`);
    const choice = (tools) => `{ model: ${resolved}, effort: meowEffort, toolNames: ${tools}, today: getSessionDate(${tuc}.session) }`;
    body = body
      .replace(/^( *)let backgroundAgentInstructions;\n/m, (m, i) => `${i}let meowLaunch; ${MARK}: what chose them, for the sidecar\n${m}`)
      .replace(FORK_CALL_RE, () => `${ci}${MARK}: a fork keeps its parent's prompt, so they go in front of the directive
${ci}let meowForkTools = ${tuc}.options.tools.map(tool => tool.name);
${ci}let meowForkParagraphs = paragraphsFor(${choice("meowForkTools")});
${ci}meowLaunch = launchRecord(${choice("meowForkTools")});
${ci}agentPromptMessages = ${build}(directiveWithParagraphs(${directive}, meowForkParagraphs), `)
      .replace(POOL_RE, (m, i, poolName) => `${m}${i}${MARK}: the tools the agent really gets decide which ones apply; they end its system prompt
${i}if (!${forkFlag}) {
${i}  // the pool with WebFetch admitted again where the runner admits it (addWebFetchAgentTool), so the date line sees it
${i}  let meowPool = addWebFetchAgentTool(${selected}, ${poolName}, ${perm[1]}, {
${i}    depth: ${depth[1]},
${i}    activeAgents: ${tuc}.options.agentDefinitions.activeAgents
${i}  });
${i}  let meowTools = resolveTools(${selected}, meowPool, ${launch[1]}, false, false, ${depth[1]}, getSubagentMemoryMode(${tuc}).mode).resolvedTools.map(tool => tool.name);
${i}  let meowParagraphs = paragraphsFor(${choice("meowTools")});
${i}  meowLaunch = launchRecord(${choice("meowTools")});
${i}  if (meowParagraphs.length > 0) {
${i}    if (backgroundAgentInstructions) {
${i}      backgroundAgentInstructions = promptWithParagraphs(backgroundAgentInstructions, meowParagraphs);
${i}    }
${i}    // a launch without the override prompt has the runner build it from the definition and end it with these
${i}    ${selected} = {
${i}      ...${selected},
${i}      meowParagraphs
${i}    };
${i}  }
${i}}
`)
      .replace(RUN_OPTIONS_RE(selected), (m, i, ii) => `${m}${ii}meowSidecar: meowLaunch ? { meowLaunch } : undefined, ${MARK}: the launch record goes to the sidecar\n`);
    tree.write(file, text.slice(0, a) + body + text.slice(b));
  }
  for (const s of importsOf(file, tree)) ensureImport(tree, file, s);
}

// runAgentQuery: a prompt it builds from the definition ends with the definition's paragraphs
function patchRunner(tree) {
  const file = runnerFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    const at = text.search(RUNNER_RE);
    if (at < 0) throw new AnchorMissing(`${file}: the runner's system prompt (override?.systemPrompt ? ... : (await getAgentMemoryPrompt(...)))`);
    const fn = text.lastIndexOf("\nasync function* ", at);
    const open = text.indexOf(") {\n", fn);
    const params = text.slice(fn, open);
    const param = RUNNER_PARAM_RE.exec(params);
    const fnEnd = text.indexOf("\n}\n", at);
    const sidecar = fnEnd < 0 ? null : RUNNER_SIDECAR_RE.exec(text.slice(at, fnEnd));
    if (fn < 0 || !param || !sidecar) throw new AnchorMissing(`${file}: the runner's extraMetadata option and its sidecar write (...extraMetadata }, storageV5)`);
    text = text.slice(0, fn) + params.replace(RUNNER_PARAM_RE, (m, i) => `${m}${i}meowSidecar,\n`) + text.slice(open);
    // both edits inside the runner, from its system prompt on: the sidecar write checked above is the one changed
    const from = text.search(RUNNER_RE);
    const to = text.indexOf("\n}\n", from);
    const runner = text.slice(from, to)
      .replace(RUNNER_RE, (m, i, name, override, wrap, build, def, rest) =>
        `${i}${MARK}: a prompt built from the definition ends with its paragraphs (launch without an override, resume, workflow)
${i}let ${name} = ${override}?.systemPrompt ? ${override}.systemPrompt : ${wrap}(promptWithParagraphs(await ${build}(${def}, ${rest}), ${def}.meowParagraphs));
`)
      .replace(RUNNER_SIDECAR_RE, (m, i) => m.replace(`${i}...extraMetadata\n`, `${i}...extraMetadata,\n${i}...meowSidecar ${MARK}: the launch record\n`));
    text = text.slice(0, from) + runner + text.slice(to);
    tree.write(file, text);
  }
  ensureImport(tree, file, runnerImport(file));
}

// resumeAgent: the launch's paragraphs and effort again
function patchResume(tree) {
  const file = resumeFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK_RESUME)) {
    const [a, b] = enclosing(text, text.search(RESUME_OPTIONS_RE), file, "the resumed agent's runner options");
    let body = text.slice(a, b);
    const handed = RESUME_HANDED_RE.exec(body);
    const effort = RESUME_EFFORT_RE.exec(body) ?? (handed && Object.assign([handed[0], handed[2], handed[3]], { index: handed.index }));
    const ownId = RESUME_ID_RE.exec(body);
    const id = ownId ? ownId[2] : RESUME_AGENT_RE.exec(body) && (RESUME_AGENT_RE.exec(body)[1] ?? "agentId");
    const options = RESUME_OPTIONS_RE.exec(body);
    for (const [m, what] of [[effort, "the restored effort (sidecar?.isObserver || isFork ? undefined : ...), or the sidecar and fork flag handed to the run (meta, isResumedFork)"], [id, "the task record (taskRegistry.get(agentId)), or the run's own agentId"], [options, "the runner options"]]) {
      if (!m) throw new AnchorMissing(`${file}: resumeAgent: ${what}`);
    }
    const [, sidecar, isFork] = effort;
    const agentId = id;
    const [, i, ii, def] = options;
    if (body.indexOf(effort[0]) > options.index) throw new AnchorMissing(`${file}: resumeAgent: the restored effort comes after the runner options`);
    body = body.replace(RESUME_OPTIONS_RE, (m) => `${i}${MARK_RESUME}: the ones its launch recorded, so its system prompt is the one its
${i}// earlier requests were sent with; and the effort it launched at, as its own turn effort, unless this process holds one (SendMessage may have set it)
${i}let meowLaunch = ${sidecar}?.meowLaunch;
${i}let meowResumeParagraphs = ${sidecar}?.isObserver || ${isFork} ? [] : resumeParagraphs(meowLaunch);
${i}if (meowResumeParagraphs.length > 0) {
${i}  ${def} = {
${i}    ...${def},
${i}    meowParagraphs: meowResumeParagraphs
${i}  };
${i}}
${i}if (!${sidecar}?.isObserver && typeof meowLaunch?.effort === "string" && ownTurnEffort(${agentId}) === undefined) {
${i}  setOwnTurnEffort(${agentId}, meowLaunch.effort);
${i}}
${m.replace(/agentDefinition: \w+,\n/, (d) => `${d}${ii}extraMetadata: meowLaunch ? { meowLaunch } : undefined,\n`)}`);
    tree.write(file, text.slice(0, a) + body + text.slice(b));
  }
  for (const s of resumeImports(file)) ensureImport(tree, file, s);
}

export default {
  id: "subagent-paragraphs",
  description: "subagent prompts get the per-model paragraphs for their clamped model and effort (system prompt for fresh and briefing launches, the directive for a fork), again on resume",
  async apply(tree) {
    patchTool(tree);
    patchRunner(tree);
    patchResume(tree);
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    for (const s of [MARK, "directiveWithParagraphs(", "promptWithParagraphs(backgroundAgentInstructions, meowParagraphs)", "meowSidecar: meowLaunch ? { meowLaunch } : undefined,", ...importsOf(file, tree)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (!/let meowPool = addWebFetchAgentTool\(\w+, \w+, \w+, \{[^}]*\}\);\n *let meowTools = resolveTools\(\w+, meowPool, /.test(text)) throw new AnchorMissing(`${file}: the paragraphs' tools do not see WebFetch where the runner admits it`);
    if (!/^ *agentPromptMessages = [\w$]+\(directiveWithParagraphs\(\w+, meowForkParagraphs\), /m.test(text)) throw new AnchorMissing(`${file}: the fork directive does not get the paragraphs`);
    if (!/\.\.\.\w+,\n *meowParagraphs\n/.test(text)) throw new AnchorMissing(`${file}: the definition does not carry the paragraphs to the runner`);
    if ((text.match(/meowLaunch = launchRecord\(/g) ?? []).length !== 2) throw new AnchorMissing(`${file}: the fork and fresh launches do not both record what chose the paragraphs`);
    if (text.includes("today: new Date")) throw new AnchorMissing(`${file}: the date is read from a clock`);
    // the paragraphs use the clamped model and effort: patch 52's clamp comes first
    const clamp = text.indexOf("let meowEffort = ");
    if (clamp < 0 || clamp > text.indexOf("let meowForkParagraphs") || clamp > text.indexOf("let meowParagraphs")) throw new AnchorMissing(`${file}: the paragraphs are chosen before the effort is clamped`);
    // the system prompt additions come after the instructions they end are built, the record before the runner options
    if (text.indexOf("backgroundAgentInstructions = await getBackgroundAgentInstructions") > text.indexOf("let meowParagraphs")) throw new AnchorMissing(`${file}: the paragraphs are added before the background instructions exist`);
    if (text.indexOf("let meowLaunch;") > text.indexOf("meowLaunch = launchRecord(") || text.indexOf("meowLaunch = launchRecord(", text.indexOf("let meowParagraphs")) > text.indexOf("meowSidecar: meowLaunch")) throw new AnchorMissing(`${file}: the launch record is used before it is made`);
    for (const name of MODULE_NAMES) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the paragraphs use it`);
    // the launch must not pass extraMetadata: the runner would take a first spawn for a continuation
    const runOptions = /^ *let \w+ = \{\n *agentDefinition: \w+,\n *promptMessages: agentPromptMessages,\n[^]*?\n  \};\n/m.exec(text);
    if (!runOptions || /\n *extraMetadata[:,]/.test(runOptions[0])) throw new AnchorMissing(`${file}: the launch passes extraMetadata to the runner (or its options are gone)`);
    const runner = runnerFile(tree);
    const rtext = tree.read(runner);
    if (!rtext.includes(CONTINUATION)) throw new AnchorMissing(`${runner}: the runner's continuation test is not upstream's (${CONTINUATION})`);
    const rat = rtext.indexOf(`${MARK}: a prompt built from the definition`);
    if (!/\n *meowSidecar,\n/.test(rtext) || rat < 0 || !/\.\.\.extraMetadata,\n *\.\.\.meowSidecar /.test(rtext.slice(rat, rtext.indexOf("\n}\n", rat)))) throw new AnchorMissing(`${runner}: the runner does not take meowSidecar into the sidecar`);
    if (!/: \w+\(promptWithParagraphs\(await \w+\((\w+), [^\n]*\), \1\.meowParagraphs\)\);\n/.test(rtext) || !rtext.includes(runnerImport(runner))) throw new AnchorMissing(`${runner}: the runner does not end a built prompt with the definition's paragraphs`);
    const resume = resumeFile(tree);
    const stext = tree.read(resume);
    for (const s of [MARK_RESUME, "resumeParagraphs(meowLaunch)", "meowParagraphs: meowResumeParagraphs", "setOwnTurnEffort(", "extraMetadata: meowLaunch ? { meowLaunch } : undefined,", ...resumeImports(resume)]) {
      if (!stext.includes(s)) throw new AnchorMissing(`${resume}: missing ${s}`);
    }
    for (const name of RESUME_NAMES) if (!moduleBound(stext, name)) throw new AnchorMissing(`${resume}: ${name} is not bound at module level where the resume uses it`);
    // the sidecar, the fork flag and the agent id it reads are in scope where it reads them
    const at = stext.indexOf(MARK_RESUME);
    const used = [/let meowLaunch = (\w+)\?\.meowLaunch;/, /\|\| (\w+) \? \[\] : resumeParagraphs\(meowLaunch\)/, /ownTurnEffort\((\w+)\) === undefined/].map((re) => re.exec(stext.slice(at))?.[1]);
    const seen = visibleAt(await parseModule(tree, resume), at);
    for (const name of used) if (!name || !seen.has(name)) throw new AnchorMissing(`${resume}: the resume reads ${name ?? "a name it could not find"}, which is not in scope there`);
  },
};
