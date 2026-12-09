// A provider's signature carrier is not the reply (controller ruling 124; spec section 7). A
// Gemini text turn stores its `on: "end"` signature in an empty thinking block after the text, and
// upstream writes one transcript entry per block, so that carrier entry is the turn's last
// assistant entry. Upstream's readers of "the reply's text" read the last entry, so a Gemini text
// turn's -p `result` was "" (Task 8, concern 1). Each reader below passes over an entry whose
// content is only carriers (isProviderCarrierEntry, meow-result-text.js: thinking blocks with
// empty `thinking` and a `meow1:` signature) to the entry of the same response (the same
// `message.id`) it follows. A response that is only carriers (GPT's empty reasoning item, at
// max_output_tokens) has no such entry, and the reader keeps upstream's answer: it never reaches
// back into an earlier response or turn (ruling 127, I1). A native entry never carries a `meow1:`
// signature, so a native session reads exactly what it read before.
//   print-hold/print-keep  the print loop (-p, stream-json and SDK `result`): the result text an
//                          assistant entry sets is put back as it was for a carrier entry that
//                          follows an entry of its own response in the turn's messages
//   stop                   runStopHooks: the Stop and SubagentStop hooks' last_assistant_message
//   completion             getCompletionText: a forked skill's and a forked slash command's result
//   workflow-hold/-keep    a workflow agent's last assistant entry (its result text)
//   turn-answer            getTurnAnswer: the turn.complete event's answer
//   agent-turn             the agent turn tracker's `saw`: the agent.turn.complete answer
//   held-report            reviewHeldAgentReport: the reply whose text duplicates a held report is
//                          the one redacted
//   chat-last              lastChatMessage: whether the turn ended on assistant text (the remote
//                          session's memory rows)
//   spinner                the spinner's "after reply text" gate: whether the last user or
//                          assistant entry is reply text (ruling 127, m1)
// Every inserted line ends `// meowcode: provider-result-text <key>`; every name in it is read
// from the shape around it. Where upstream took the last entry by getLastAssistantMessage, the
// tree's definition of that name is checked to be `findLast(<m> => <m>.type === "assistant")`,
// the rule lastBesideCarriers applies by default.
import { AnchorMissing, ensureImport, escapeRe, functionContaining, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-result-text";
const MODULE = "meow-result-text.js";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const W = "[\\w$]+";
const BT = "`\\n`";
const IS = "isProviderCarrierEntry";
const LAST = "lastBesideCarriers";

// `@<slot>@` in a site's pattern: where its line goes, holding the line once applied
const slotRe = (key) => `(?<${key.replace(/-/g, "_")}>(?:[^\\n]*${escapeRe(mark(key))}\\n)?)`;

const SITES = [
  {
    key: "print", file: "services/telemetry/session-data/feedback-bundle.js", needle: "resultLen=${resultText.length}",
    // from the entry's push onto the turn's messages, through lines of the same block, to the
    // result text it sets
    // (the last block read with a helper, or from 2.1.337 `<entry>.message.content?.at?.(-1)`)
    re: `^( +)(${W})\\.push\\((${W})\\);\\n(?:\\1[^\\n]*\\n)*?@print-hold@\\1let (${W}) = (?:${W}\\(\\3\\.message\\.content\\)|\\3\\.message\\.content\\?\\.at\\?\\.\\(-1\\));\\n\\1let (${W}) = \\4\\?\\.type === "text" \\? \\4\\.text : "";\\n\\1if \\((${W})\\) \\{\\n\\1  ${W} = (${W})\\.has\\(\\5\\) \\? "" : (${W})\\(\\5\\);\\n\\1  (${W}) = "";\\n\\1\\} else \\{\\n\\1  \\9 = \\7\\.has\\(\\5\\) \\? "" : \\8\\(\\5\\);\\n\\1\\}\\n@print-keep@`,
    lines: (m) => ({ "print-hold": `let meowHeldResult = ${m[9]};`, "print-keep": `if (${IS}(${m[3]}) && ${LAST}(${m[2]}, ${m[3]}) !== ${m[3]}) ${m[9]} = meowHeldResult;` }),
    imports: [IS, LAST], unbound: { meowHeldResult: 2 },
  },
  {
    key: "stop", file: "meowcode-engine.js", needle: 'hook_event_name: "SubagentStop",',
    re: `^( +)let (${W}) = (${W}) \\? (${W})\\(\\3\\) : undefined;\\n@stop@\\1let ${W} = \\2 \\? ${W}\\(\\2\\.message\\.content, ${BT}\\)\\.trim\\(\\) \\|\\| undefined : undefined;\\n`,
    lines: (m) => ({ stop: `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[3]}, ${m[2]});` }),
    lastAssistant: (m) => m[4], imports: [IS, LAST],
  },
  {
    key: "completion", file: "meowcode-engine.js", needle: 'fallback = "Execution completed"',
    re: `^( +)let (${W}) = (${W})\\((${W})\\);\\n@completion@\\1if \\(!\\2\\) \\{\\n\\1  return (${W});\\n\\1\\}\\n\\1return ${W}\\(\\2\\.message\\.content, ${BT}\\) \\|\\| \\5;\\n`,
    lines: (m) => ({ completion: `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[4]}, ${m[2]});` }),
    lastAssistant: (m) => m[3], imports: [IS, LAST],
  },
  {
    key: "workflow", file: "agent/workflows/workflow-execution-engine.js", needle: "treating it as a stall",
    re: `@workflow-hold@^( +)(${W}) = (${W});\\n@workflow-keep@\\1if \\(!\\3\\.isApiErrorMessage\\) \\{\\n\\1  ${W} = \\3\\.message\\.id;\\n`,
    lines: (m) => ({ "workflow-hold": `let meowHeldEntry = ${m[2]};`, "workflow-keep": `if (${IS}(${m[3]}) && meowHeldEntry?.message.id === ${m[3]}.message.id) ${m[2]} = meowHeldEntry;` }),
    imports: [IS], unbound: { meowHeldEntry: 3 },
  },
  {
    key: "turn-answer", file: "agent/remote/turn-stream-transcript.js", needle: "turn.complete: could not read the final message: ",
    re: `^( +)let (${W}) = ([^\\n]+)\\.findLast\\((${W} => [^\\n]+)\\);\\n@turn-answer@\\1return \\2\\?\\.type === "assistant" \\? ${W}\\(\\2\\.message\\.content, ${BT}\\)\\.trim\\(\\) : "";\\n`,
    lines: (m) => ({ "turn-answer": `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[3]}, ${m[2]}, ${m[4]});` }),
    imports: [IS, LAST],
  },
  {
    key: "agent-turn", file: "agent/remote/turn-stream-transcript.js", needle: "ended: endTurn,",
    re: `^( +)if \\(!\\((${W})\\.type === "assistant" && !\\2\\.isVirtual\\)\\) \\{\\n\\1  return;\\n\\1\\}\\n@agent-turn@\\1if \\((${W})\\?\\.message\\.id !== \\2\\.message\\.id\\) \\{\\n\\1  ${W}\\(\\3\\);\\n\\1\\}\\n\\1\\3 = \\2;\\n\\1(${W}) = \\2\\.isApiErrorMessage === true;\\n\\1(${W}) = \\4 \\? (${W}) : ${W}\\(\\2\\.message\\.content, ${BT}\\)\\.trim\\(\\);\\n`,
    lines: (m) => ({ "agent-turn": `if (${IS}(${m[2]}) && ${m[3]}?.message.id === ${m[2]}.message.id) return;` }),
    imports: [IS],
  },
  {
    key: "held-report", file: "agent/remote/turn-stream-transcript.js", needle: 'text: "[Report in the call below]",',
    re: `^( +)let (${W}) = (${W}) && (${W})\\(\\3\\.messages\\);\\n@held-report@\\1let ${W} = \\2\\?\\.message\\.content\\.filter\\((${W}) => \\5\\.type === "text"\\) \\?\\? \\[\\];\\n`,
    lines: (m) => ({ "held-report": `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[3]}.messages, ${m[2]});` }),
    lastAssistant: (m) => m[4], imports: [IS, LAST],
  },
  {
    key: "chat-last", file: "agent/remote/normalize-emitted-frame.js", needle: null, moduleNeedle: '"cowork_memory_context_withdrawn_at_turn_end"',
    re: `^( +)let (${W}) = (${W})\\.findLast\\(((${W}) => \\5\\.type === "assistant" \\|\\| \\5\\.type === "user")\\);\\n@chat-last@\\1return \\2\\?\\.type === "assistant" && !\\2\\.isApiErrorMessage && \\2\\.message\\.content\\.every\\(${W} => ${W}\\.type !== "tool_use"\\) && \\2\\.message\\.content\\.some\\(`,
    lines: (m) => ({ "chat-last": `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[3]}, ${m[2]}, ${m[4]});` }),
    imports: [IS, LAST],
  },
  {
    // `let <last> = <messages>.findLast(<userOrAssistant>);` then the gate's own test, in the
    // component that hands the spinner `afterReplyText`
    key: "spinner", file: "ui/screens/main-session.js", needle: null, moduleNeedle: "afterReplyText: ",
    re: `^( +)let (${W}) = (${W})\\.findLast\\((${W})\\);\\n@spinner@\\1${W} = [^\\n]*\\b\\2\\?\\.type === "assistant" && \\2\\.message\\.content\\.at\\(-1\\)\\?\\.type === "text" && Date\\.parse\\(\\2\\.timestamp\\) >= ${W};\\n`,
    lines: (m) => ({ spinner: `if (${IS}(${m[2]})) ${m[2]} = ${LAST}(${m[3]}, ${m[2]}, ${m[4]});` }),
    userOrAssistant: (m) => m[4], imports: [IS, LAST],
  },
];

// A site's pattern with its slots made named groups. A slot's group shifts the numbers of the
// groups after it, so the pattern's backreferences are renumbered, and `renumber(match)` gives
// the match's groups under the numbers the pattern was written with.
function compile(pattern) {
  const keys = [];
  const number = [0]; // the pattern's group n is the compiled group number[n]
  let out = "", total = 0;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") { out += c + pattern[++i]; continue; }
    if (c === "@") {
      const end = pattern.indexOf("@", i + 1);
      const key = pattern.slice(i + 1, end);
      keys.push(key);
      out += slotRe(key);
      total++;
      i = end;
      continue;
    }
    if (c === "(" && pattern[i + 1] !== "?") number.push(++total);
    out += c;
  }
  const source = out.replace(/\\(\d+)/g, (_, n) => `\\${number[Number(n)]}`);
  return { source, keys, renumber: (match) => number.map((n) => match[n]) };
}

// the module defining `name` as upstream's getLastAssistantMessage rule
const LAST_ASSISTANT = (name) => new RegExp(`^function ${escapeRe(name)}\\((${W})\\) \\{\\n  return \\1\\.findLast\\((${W}) => \\2\\.type === "assistant"\\);\\n\\}$`, "m");

function moduleOf(tree, site, re) {
  const files = tree.grepFiles(site.moduleNeedle).filter((f) => re.test(tree.read(f)));
  if (files.length !== 1) throw new AnchorMissing(`${site.key}: ${files.length} files hold ${JSON.stringify(site.moduleNeedle)} and the reader's shape${files.length ? `: ${files.join(", ")}` : ""}`);
  return files[0];
}

async function shape(tree, site) {
  // the reader's function, by its literal; lastChatMessage and the spinner's gate hold none
  const { source, keys, renumber } = compile(site.re);
  const fn = site.needle ? await functionContaining(tree, site.needle) : null;
  // without one, the module is the one file holding its caller's literal that holds the shape
  const file = fn ? fn.file : moduleOf(tree, site, new RegExp(source, "m"));
  const where = `${file} (${site.key})`;
  const text = tree.read(file);
  const [from, to] = fn ? [fn.start, fn.end] : [0, text.length];
  const hits = [...text.slice(from, to).matchAll(new RegExp(source, "gmd"))];
  if (hits.length !== 1) throw new AnchorMissing(`${where}: the reader's shape occurs ${hits.length} times${site.needle ? ` in the function holding ${JSON.stringify(site.needle)}` : ""}, not once`);
  const found = hits[0];
  const m = renumber(found);
  if (site.userOrAssistant) {
    const name = site.userOrAssistant(m);
    if (!new RegExp(`^function ${escapeRe(name)}\\((${W})\\) \\{\\n  return \\1\\.type === "user" \\|\\| \\1\\.type === "assistant";\\n\\}$`, "m").test(text)) throw new AnchorMissing(`${where}: ${name} is not \`<e> => <e>.type === "user" || <e>.type === "assistant"\` in this module`);
  }
  if (site.lastAssistant) {
    const name = site.lastAssistant(m);
    const defs = tree.grepFiles(`function ${name}(`).filter((f) => LAST_ASSISTANT(name).test(tree.read(f)));
    if (defs.length !== 1) throw new AnchorMissing(`${where}: ${name} is not upstream's getLastAssistantMessage (\`return <m>.findLast(<e> => <e>.type === "assistant");\`) in one module`);
  }
  const wanted = site.lines(m);
  const slots = keys.map((key) => {
    const [s, e] = found.indices.groups[key.replace(/-/g, "_")];
    const at = from + s;
    const indent = m[1];
    return { key, at, present: text.slice(at, from + e), line: `${indent}${wanted[key]} ${mark(key)}\n` };
  });
  const placed = slots.filter((s) => s.present !== "");
  if (placed.length && placed.length !== slots.length) throw new AnchorMissing(`${where}: only some of its lines are in place`);
  for (const s of placed) if (s.present !== s.line) throw new AnchorMissing(`${where}: the ${s.key} line no longer reads \`${s.line.trim()}\``);
  // a name the lines declare is used by them alone: as often as they use it, or not at all
  for (const [name, used] of Object.entries(site.unbound ?? {})) {
    const uses = text.match(new RegExp(`(?<![\\w$])${escapeRe(name)}(?![\\w$])`, "g"))?.length ?? 0;
    if (uses !== (placed.length ? used : 0)) throw new AnchorMissing(`${where}: ${name} is used ${uses} times`);
  }
  return { file, slots, done: placed.length === slots.length };
}

const importOf = (file, name) => `import { ${name} } from "${specifier(file, MODULE)}";`;

export default {
  id: ID,
  description: "a provider's signature carrier entry is passed over wherever upstream reads the reply's text",
  async apply(tree) {
    for (const site of SITES) {
      const s = await shape(tree, site);
      if (s.done) continue;
      let text = tree.read(s.file);
      for (const slot of [...s.slots].sort((a, b) => b.at - a.at)) text = text.slice(0, slot.at) + slot.line + text.slice(slot.at);
      tree.write(s.file, text);
    }
    for (const site of SITES) {
      const { file } = await shape(tree, site);
      for (const name of site.imports) ensureImport(tree, file, importOf(file, name));
    }
  },
  async assert(tree) {
    for (const site of SITES) {
      const s = await shape(tree, site);
      if (!s.done) throw new AnchorMissing(`${s.file} (${site.key}): its lines are not in place`);
      const { file } = s;
      const text = tree.read(file);
      for (const slot of s.slots) {
        const n = text.split(`${mark(slot.key)}\n`).length - 1;
        if (n !== 1) throw new AnchorMissing(`${file}: the ${ID} ${slot.key} line occurs ${n} times, not once`);
      }
      for (const name of site.imports) {
        const statement = importOf(file, name);
        const n = text.match(new RegExp(`^${escapeRe(statement)}$`, "gm"))?.length ?? 0;
        if (n !== 1) throw new AnchorMissing(`${file}: ${statement} occurs ${n} times, not once`);
      }
    }
  },
};
