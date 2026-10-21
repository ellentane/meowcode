// Every subagent's prompt gets Meow's per-model paragraphs (keep working, verification, no extra
// review rounds, the date) for its clamped model and effort (patch 52), chosen by
// paragraphsFor (meow-subagent-guide.js). In launchAgent (agent tool):
//   - fresh and briefing launches: once the tool pool is assembled, the paragraphs for the tools
//     the agent really gets (the pool resolved for its definition, as the runner resolves it) end
//     the system prompt: they are appended to the background launch instructions that become the
//     runner's override prompt, and to the agent definition's getSystemPrompt for the launches
//     that pass no override (a worktree or another cwd), where the runner builds the prompt itself;
//   - a fork: its system prompt is the parent's and stays as it is (the prompt cache); the
//     paragraphs, for the parent's exact tools, go in front of the directive handed to
//     createForkToolResultMessages. The prompt the result and the task show stays the caller's.
// `today` is the session's date (getSessionDate, the one the session prompt's date uses), not a
// clock read. No paragraphs means no change. Every upstream local the inserted code uses is
// captured from launchAgent's own text; module-level names are checked to be bound at module level.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: per-model paragraphs";

const FORK_RE = /^( *)if \((\w+)\) \{\n *if \((\w+)\.renderedSystemPrompt\) \{\n/m; // the fork branch: flag, tool use context
const FORK_CALL_RE = /^( *)agentPromptMessages = createForkToolResultMessages\((\w+), (\w+)\);\n/m;
const PROMPT_RE = /^ *let \w+ = (\w+)\.getSystemPrompt\(\{\n *toolUseContext,\n *primedAgentMemory\n *\}\);\n/m; // the selected agent
const DEPTH_RE = /^ *let (\w+) = getAgentDepth\(\w+\.agentContext\) \+ 1;\n/m;
const LAUNCH_RE = /^ *let \{\n *effectiveIsolation,\n *\w+,\n *(\w+)\n *\} = resolveLaunchMode\(/m; // shouldRunAsync
const POOL_RE = /^( *)let (\w+) = (\w+)\.options\.toolCatalog\.assembleToolPool\([^]*?\n\1\}\);\n/m;
const MODEL_RE = /let meowModelClamp = clampSubagentChoice\(\{ model: (\w+) \}/; // patch 52's, on the resolved model
const MODULE_NAMES = ["resolveTools", "getSubagentMemoryMode", "paragraphsFor", "promptWithParagraphs", "directiveWithParagraphs", "getSessionDate", "createForkToolResultMessages"];

const moduleBound = (text, name) =>
  new RegExp(`^(?:class|var|let|const|(?:async )?function\\*?) ${name}\\b|^import \\{[^}]*\\b${name}\\b[^}]*\\} from`, "m").test(text);
const target = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");

// [start, end) of the top-level function around `at`
function enclosing(text, at, file, what) {
  const start = Math.max(...["\nasync function ", "\nfunction ", "\nasync function* ", "\nfunction* "].map((s) => text.lastIndexOf(s, at))) + 1;
  const end = text.indexOf("\n}\n", at);
  if (start <= 0 || end < 0 || at < 0) throw new AnchorMissing(`${file}: the function around ${what}`);
  return [start, end + 3];
}

const importsOf = (file, tree) => [
  `import { paragraphsFor, promptWithParagraphs, directiveWithParagraphs } from "${specifier(file, "meow-subagent-guide.js")}";`,
  `import { getSessionDate } from "${specifier(file, fileWith(tree, "function getSessionDate(", "tools/memory/get-session-time-zone.js"))}";`,
];

export default {
  id: "subagent-paragraphs",
  description: "subagent prompts get the per-model paragraphs for their clamped model and effort (system prompt for fresh and briefing launches, the directive for a fork)",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      const [a, b] = enclosing(text, text.search(FORK_CALL_RE), file, "the fork directive");
      let body = text.slice(a, b);
      const fork = body.match(FORK_RE);
      const call = body.match(FORK_CALL_RE);
      const prompt = body.match(PROMPT_RE);
      const depth = body.match(DEPTH_RE);
      const launch = body.match(LAUNCH_RE);
      const pool = body.match(POOL_RE);
      const model = body.match(MODEL_RE);
      for (const [m, what] of [[fork, "the fork branch (renderedSystemPrompt)"], [call, "createForkToolResultMessages"], [prompt, "the agent's getSystemPrompt"],
        [depth, "the agent depth"], [launch, "the launch mode"], [pool, "the assembled tool pool"], [model, "patch 52's model clamp"],
        [/let meowEffort = /.exec(body), "patch 52's clamped effort"], [/let backgroundAgentInstructions;/.exec(body), "the background instructions"]]) {
        if (!m) throw new AnchorMissing(`${file}: launchAgent: ${what}`);
      }
      const [, , forkFlag, tuc] = fork;
      const [, ci, directive, assistantMessage] = call;
      const selected = prompt[1];
      const resolved = model[1];
      const names = `${tuc}.options.tools.map(tool => tool.name)`;
      const paragraphs = (tools) => `paragraphsFor({ model: ${resolved}, effort: meowEffort, toolNames: ${tools}, today: getSessionDate(${tuc}.session) })`;
      body = body
        .replace(FORK_CALL_RE, `${ci}${MARK}: a fork keeps its parent's prompt, so they go in front of the directive
${ci}let meowForkParagraphs = ${paragraphs(names)};
${ci}agentPromptMessages = createForkToolResultMessages(directiveWithParagraphs(${directive}, meowForkParagraphs), ${assistantMessage});
`)
        .replace(POOL_RE, (m, i, poolName) => `${m}${i}${MARK}: the tools the agent really gets decide which ones apply; they end its system prompt
${i}if (!${forkFlag}) {
${i}  let meowParagraphs = ${paragraphs(`resolveTools(${selected}, ${poolName}, ${launch[1]}, false, false, ${depth[1]}, getSubagentMemoryMode(${tuc}).mode).resolvedTools.map(tool => tool.name)`)};
${i}  if (meowParagraphs.length > 0) {
${i}    if (backgroundAgentInstructions) {
${i}      backgroundAgentInstructions = promptWithParagraphs(backgroundAgentInstructions, meowParagraphs);
${i}    }
${i}    // a launch without the override prompt has the runner build it from the definition
${i}    let meowBasePrompt = ${selected}.getSystemPrompt;
${i}    ${selected} = {
${i}      ...${selected},
${i}      getSystemPrompt: function (...meowArgs) {
${i}        return promptWithParagraphs(meowBasePrompt.apply(this, meowArgs), meowParagraphs);
${i}      }
${i}    };
${i}  }
${i}}
`);
      text = text.slice(0, a) + body + text.slice(b);
      tree.write(file, text);
    }
    for (const s of importsOf(file, tree)) ensureImport(tree, file, s);
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    for (const s of [MARK, "directiveWithParagraphs(", "promptWithParagraphs(backgroundAgentInstructions, meowParagraphs)", ...importsOf(file, tree)]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (!/createForkToolResultMessages\(directiveWithParagraphs\(\w+, meowForkParagraphs\), \w+\)/.test(text)) throw new AnchorMissing(`${file}: the fork directive does not get the paragraphs`);
    if (text.includes("today: new Date")) throw new AnchorMissing(`${file}: the date is read from a clock`);
    // the paragraphs use the clamped model and effort: patch 52's clamp comes first
    const clamp = text.indexOf("let meowEffort = ");
    if (clamp < 0 || clamp > text.indexOf("let meowForkParagraphs") || clamp > text.indexOf("let meowParagraphs")) throw new AnchorMissing(`${file}: the paragraphs are chosen before the effort is clamped`);
    // the system prompt additions come after the instructions they end are built
    if (text.indexOf("backgroundAgentInstructions = await getBackgroundAgentInstructions") > text.indexOf("let meowParagraphs")) throw new AnchorMissing(`${file}: the paragraphs are added before the background instructions exist`);
    for (const name of MODULE_NAMES) if (!moduleBound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound at module level where the paragraphs use it`);
  },
};
