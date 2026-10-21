// A fork runs at its own effort and keeps the parent's prompt cache. Upstream drops a fork's
// effort input, and patch 52 wrote a clamped fork effort onto the agent definition, which moves
// the request's top-level output_config.effort and so rewrites every cached message. Instead:
//   - launch (agent tool): a fork's effort is the input (absolute, or a step from the parent's
//     with the relative variant), resolved for the model the way upstream resolves a subagent's,
//     then clamped by patch 52. When it differs from the parent's effort it is recorded as the
//     agent's own turn effort (meow-turn-effort.js, by agent id) and the agent definition is left
//     alone, so the fork's requests keep the parent's top-level effort;
//   - request (engine, where the per-turn effort of a request is set): for an agent with its own
//     turn effort, that effort, resolved the way the request resolves its own, becomes the
//     request's perTurnEffort, which attachOutputConfig turns into the effort marker at the start
//     of the agent's turn; the top-level effort stays. This has to hold for every request of the
//     agent, not only the first: getOutputConfigLevels gives the newest turn the request's own
//     perTurnEffort, so a request without it would put the parent's marker back. Where the
//     request can't carry the marker (no per-message effort beta, or supportsPerTurnEffort is
//     false for the model) the agent's effort is sent top-level instead and the fork pays one
//     cache write.
// Anchored on the per-turn effort expression, the request's effort resolution, the fork's
// effort plumbing patch 52 wrote and the agent id; upstream names the inserted code uses are
// captured or checked to be bound.
import { fileWith, specifier, ensureImport, AnchorMissing, escapeRe } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: a fork's own effort";
const MARK_REQ = "// meowcode: an agent's own turn effort";

// agent tool
const RELATIVE_RE = /^ *let (\w+) = isSnappyPelicanEnabled\(\) && \((\w+) === "lower" \|\| \2 === "higher"\) \? \2 : undefined;\n *let (\w+) = \2 === "lower" \|\| \2 === "higher" \? undefined : \2;\n/m;
const CLAMP_RE = /^( *)let meowEffortClamp = /m;
const WRITE_RE = /^( *)if \(meowEffort !== meowEffortIn\) \{\n( *)selectedAgent = \{\n *\.\.\.selectedAgent,\n *effort: meowEffort\n *\};\n *if \(!(\w+)\) \{\n *effectiveEffort = meowEffort;\n *\}\n *\}\n/m;
const MODEL_RE = /let meowModelClamp = clampSubagentChoice\(\{ model: (\w+) \}/; // patch 52's, on the resolved model
const REMOTE_RE = /^ *let \{\n *effectiveIsolation,\n *(\w+),\n *shouldRunAsync\n *\} = resolveLaunchMode\(/m;
const CONTEXT_RE = /^ *let \w+ = getAgentDepth\((\w+)\.agentContext\);\n/m;
const ID_RE = /^( *)let (\w+) = generateAnonId\(\);\n( *)let \w+ = (\w+)\.agentId;\n/m;
const TOOL_NAMES = ["stepEffortLevel", "getModelEffortLevel", "resolveSessionEffort"];

// engine: the request's effort
const PER_TURN_RE = /^( *)let (\w+) = typeof (\w+) === "string" && !\((\w+)\.type === "disabled" && \4\.mechanical === true\) \? (\w+) : undefined;\n( *)let \w+ = (\w+)\.includes\(PER_TURN_TIMING_BETA\) \? formatLocalDateTime\(/m;
const RESOLVE_RE = (resolved) => new RegExp(`let ${escapeRe(resolved)} = (\\w+)\\(\\(\\) => resolveEffortLevel\\((\\w+), (\\w+)\\.effortValue, \\{\\n *turnEffort: \\3\\.turnEffort,\\n *hookEffortValue: \\3\\.hookEffortValue,\\n *carriedEffort\\n *\\}\\)\\);\\n`);
const BODY_MODEL = /\n {4}bodyModel,\n/; // the normalization context's shorthand: `bodyModel` is bound in the request builder
const ENGINE_NAMES = ["resolveEffortLevel", "supportsEffort", "normalizeEffortLevel", "supportsPerTurnEffort", "resolveModelIdentity", "PER_MESSAGE_EFFORT_BETA", "carriedEffort"];

const bound = (text, name) =>
  new RegExp(`\\b(?:let|const|var|class) ${name}\\b|\\bfunction\\*? ${name}\\(|^import \\{[^}]*\\b${name}\\b[^}]*\\} from|^ +${name},?$`, "m").test(text);

const toolFile = (tree) => fileWith(tree, "Async agent launched successfully", "agent/tools/agent-tool.js");
const engineFile = (tree) => fileWith(tree, "includes(PER_TURN_TIMING_BETA) ? formatLocalDateTime(", "meowcode-engine.js");
const toolImport = (file) => `import { setOwnTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;
const engineImport = (file) => `import { ownTurnEffort } from "${specifier(file, "meow-turn-effort.js")}";`;

function patchTool(tree) {
  const file = toolFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK)) {
    const rel = text.match(RELATIVE_RE);
    const write = text.match(WRITE_RE);
    const model = text.match(MODEL_RE);
    const remote = text.match(REMOTE_RE);
    const ctx = text.match(CONTEXT_RE);
    const id = text.match(ID_RE);
    for (const [m, what] of [[rel, "the effort input (relative and absolute)"], [CLAMP_RE.exec(text), "patch 52's effort clamp"], [write, "patch 52's effort write-back"],
      [model, "patch 52's model clamp"], [remote, "the launch mode"], [ctx, "the tool use context"], [id, "the agent id"]]) {
      if (!m) throw new AnchorMissing(`${file}: ${what}`);
    }
    const [, relative, , absolute] = rel;
    const fork = write[3];
    const resolved = model[1];
    const tuc = ctx[1];
    text = text
      .replace(CLAMP_RE, (m, i) => `${i}${MARK}: the effort input counts for a fork too; it differs from the parent's only by a
${i}// per-message marker (meow-turn-effort.js), so the request keeps the parent's top-level effort and its cache
${i}let meowParentEffort = meowEffortIn;
${i}if (${fork} && !${remote[1]}) {
${i}  let meowWant = ${absolute} ?? (${relative} !== undefined && meowEffortIn !== undefined ? stepEffortLevel(${resolved}, meowEffortIn, ${relative} === "higher" ? 1 : -1) : undefined);
${i}  if (meowWant !== undefined) {
${i}    meowEffortIn = getModelEffortLevel(${resolved}, resolveSessionEffort(${tuc}.getAppState(), ${resolved}), meowWant);
${i}  }
${i}}
${m}`)
      .replace(WRITE_RE, (m, i) => `${m.replace("if (meowEffort !== meowEffortIn) {", `if (meowEffort !== meowEffortIn && !${fork}) {`)}${i}let meowOwnEffort = ${fork} && meowEffort !== undefined && meowEffort !== meowParentEffort ? meowEffort : undefined; ${MARK}
`)
      .replace(ID_RE, (m, i, agentId) => `${m}${i}setOwnTurnEffort(${agentId}, meowOwnEffort); ${MARK}\n`);
    tree.write(file, text);
  }
  ensureImport(tree, file, toolImport(file));
}

function patchEngine(tree) {
  const file = engineFile(tree);
  let text = tree.read(file);
  if (!text.includes(MARK_REQ)) {
    const pt = text.match(PER_TURN_RE);
    if (!pt) throw new AnchorMissing(`${file}: the request's per-turn effort`);
    const [, i, perTurn, resolvedEffort, , normalized, , betas] = pt;
    const res = text.match(RESOLVE_RE(resolvedEffort));
    if (!res) throw new AnchorMissing(`${file}: the request's effort resolution (resolveEffortLevel(..., effortValue, { turnEffort, hookEffortValue, carriedEffort }))`);
    if (!BODY_MODEL.test(text)) throw new AnchorMissing(`${file}: the normalization context's bodyModel`);
    const [, wrap, model, options] = res;
    const block = `${i}${MARK_REQ} (meow-turn-effort.js): it goes in the per-message marker, so the top-level effort
${i}// (and the cached prefix) stay; without per-message effort it goes top-level
${i}let meowOwnEffort = ${perTurn} === undefined ? undefined : ownTurnEffort(${options}.agentId);
${i}if (meowOwnEffort !== undefined) {
${i}  let meowOwnResolved = ${wrap}(() => resolveEffortLevel(${model}, ${options}.effortValue, {
${i}    turnEffort: meowOwnEffort,
${i}    hookEffortValue: ${options}.hookEffortValue,
${i}    carriedEffort
${i}  }));
${i}  let meowOwnLevel = ${wrap}(() => supportsEffort(${model}) && meowOwnResolved !== undefined ? normalizeEffortLevel(meowOwnResolved) : undefined);
${i}  if (meowOwnLevel !== undefined && meowOwnLevel !== ${perTurn}) {
${i}    if (${betas}.includes(PER_MESSAGE_EFFORT_BETA) && supportsPerTurnEffort(bodyModel, resolveModelIdentity(bodyModel))) {
${i}      ${perTurn} = meowOwnLevel;
${i}    } else {
${i}      ${resolvedEffort} = meowOwnResolved;
${i}      ${normalized} = meowOwnLevel;
${i}      ${perTurn} = meowOwnLevel;
${i}    }
${i}  }
${i}}
`;
    const first = pt[0].indexOf("\n") + 1; // after the per-turn effort line
    text = text.replace(pt[0], pt[0].slice(0, first) + block + pt[0].slice(first));
    tree.write(file, text);
  }
  ensureImport(tree, file, engineImport(file));
}

export default {
  id: "fork-effort",
  description: "a fork runs at its own effort through the per-message effort marker, keeping the parent's top-level effort and prompt cache",
  async apply(tree) {
    patchTool(tree);
    patchEngine(tree);
  },
  async assert(tree) {
    const file = toolFile(tree);
    const text = tree.read(file);
    for (const s of [toolImport(file), "let meowParentEffort = meowEffortIn;", "setOwnTurnEffort("]) {
      if (!text.includes(s)) throw new AnchorMissing(`${file}: missing ${s}`);
    }
    if (!/if \(meowEffort !== meowEffortIn && !\w+\) \{/.test(text)) throw new AnchorMissing(`${file}: a fork's effort is still written onto its agent definition`);
    if (text.indexOf("let meowOwnEffort =") < 0 || text.indexOf("let meowOwnEffort =") > text.indexOf("setOwnTurnEffort(")) throw new AnchorMissing(`${file}: the fork's own effort is recorded before it is known`);
    for (const name of TOOL_NAMES) if (!bound(text, name)) throw new AnchorMissing(`${file}: ${name} is not bound where the fork effort uses it`);
    const engine = engineFile(tree);
    const etext = tree.read(engine);
    for (const s of [engineImport(engine), MARK_REQ, "ownTurnEffort(", "supportsPerTurnEffort(bodyModel, resolveModelIdentity(bodyModel))"]) {
      if (!etext.includes(s)) throw new AnchorMissing(`${engine}: missing ${s}`);
    }
    // the own effort is set after the per-turn effort and before the request is normalized with it
    const at = etext.indexOf(MARK_REQ);
    const set = etext.search(/let \w+ = typeof \w+ === "string" && !\(\w+\.type === "disabled" && \w+\.mechanical === true\) \? \w+ : undefined;\n/);
    const use = etext.indexOf("\n    perTurnEffort,\n", at);
    if (set < 0 || set > at || use < 0) throw new AnchorMissing(`${engine}: the own turn effort is not between the per-turn effort and its use`);
    for (const name of ENGINE_NAMES) if (!bound(etext, name)) throw new AnchorMissing(`${engine}: ${name} is not bound where the own turn effort uses it`);
  },
};
