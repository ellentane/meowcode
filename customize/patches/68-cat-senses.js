// The living cat's senses (customize/added/src/meow-pet/session-senses.js, senses.js): one line in
// each of three places tells the cat's hub what the session does. Nothing is sent anywhere; with
// the cat off the hub drops every event at once.
//   - ProgramStatusReporter (main-session.js), mounted for every session: after the line that
//     reads the turn store's last turn end (`let <end> = <select>(<turn>, <selector>);`, the
//     selector being the function that returns `.lastTurnEnd`), useCatSessionSense(status,
//     blockedOn, <end>): the session's status (busy / idle / waiting), what it waits on, and each
//     turn's end;
//   - PromptInput (main-session.js): right after its props are destructured, its submit handler is
//     wrapped (`onSubmit = wrapSubmit(onSubmit);`, the props are `let`) so a sent prompt is checked
//     for the cat's name; after the lines that read the draft's value and cursor (the selectors
//     `x => x.value` and `x => x.cursorOffset`, or the one hook reading the draft whole,
//     `let { value, cursorOffset, ... } = <hook>(draft);`), useCatTypingSense(value, cursor);
//   - executeToolUse (the function in the engine that logs "tengu_tool_use_success"): its first
//     statement reports the tool's start; before its success log and each of its
//     "tengu_tool_use_error" logs, the tool's end. The tool and the tool use context are the
//     bindings the success log reads `.name` and `.agentContext` from, checked to be the function's
//     parameters; catToolSense ignores subagents' calls. Error logs elsewhere (no such tool, a tool
//     not loaded) are left alone: no tool ran. An error log that is the body of an unbraced `if`
//     is refused rather than given a sibling statement.
// Helpers (running subagents) are counted by meow-subagent-log.js, which patch 67 already calls.
import { functionContaining, specifier, ensureImport, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: cat senses";

const sessionImport = (file) => `import { useCatSessionSense, useCatTypingSense, wrapSubmit } from "${specifier(file, "meow-pet/session-senses.js")}";`;
const engineImport = (file) => `import { catToolSense } from "${specifier(file, "meow-pet/session-senses.js")}";`;

// `let {\n  key,\n  key: local,\n ...} = props;` -> { start, end, indent, keys: Map(key -> local) }
const PROPS_RE = /^( *)let \{\n((?:[ \t]*[\w$]+(?:: [\w$]+)?,?\n)+?)[ \t]*\} = props;\n/m;
function propsOf(body, what) {
  const m = PROPS_RE.exec(body);
  if (!m) throw new AnchorMissing(`${what}: its props destructuring (let { ... } = props;)`);
  const keys = new Map();
  for (const line of m[2].split("\n")) {
    const k = /^\s*([\w$]+)(?:: ([\w$]+))?,?$/.exec(line);
    if (k) keys.set(k[1], k[2] ?? k[1]);
  }
  return { start: m.index, end: m.index + m[0].length, indent: m[1], keys };
}
const need = (keys, key, what) => {
  const v = keys.get(key);
  if (!v) throw new AnchorMissing(`${what}: no ${key} prop`);
  return v;
};

// ---- the status reporter ------------------------------------------------------------------------
const REPORTER = "function ProgramStatusReporter(";
// (upstream may define several such selectors: 2.1.337 has three; the reporter reads with one of them)
const turnEndSelectors = (text) => [...text.matchAll(/^function ([\w$]+)\(([\w$]+)\) \{\n {2}return \2\.lastTurnEnd;\n\}$/gm)].map((m) => m[1]);

async function reporter(tree) {
  const fn = await functionContaining(tree, REPORTER);
  const text = tree.read(fn.file);
  const body = text.slice(fn.bodyStart, fn.bodyEnd);
  const what = `${fn.file}: ProgramStatusReporter`;
  const props = propsOf(body, what);
  const turn = need(props.keys, "turn", what);
  const status = need(props.keys, "status", what);
  const blockedOn = need(props.keys, "blockedOn", what);
  const sels = turnEndSelectors(text);
  if (!sels.length) throw new AnchorMissing(`${fn.file}: the selector returning the turn store's lastTurnEnd`);
  const sel = sels.length === 1 ? sels[0] : `(${sels.join("|")})`;
  const end = new RegExp(`^( *)let ([\\w$]+) = [\\w$]+\\(${escapeRe(turn)}, (?:${sels.map(escapeRe).join("|")})\\);\\n`, "m").exec(body.slice(props.end));
  if (!end) throw new AnchorMissing(`${what}: the line reading the last turn end (let x = select(${turn}, ${sel});)`);
  const at = fn.bodyStart + props.end + end.index + end[0].length;
  return { fn, text, at, line: `${end[1]}useCatSessionSense(${status}, ${blockedOn}, ${end[2]}); ${MARK}\n` };
}

// ---- the prompt input ---------------------------------------------------------------------------
const PROMPT = "function PromptInput(props)";
const selectorOf = (text, prop) => new RegExp(`^var ([\\w$]+) = ([\\w$]+) => \\2\\.${prop};$`, "m").exec(text)?.[1];

async function prompt(tree) {
  const fn = await functionContaining(tree, PROMPT);
  const text = tree.read(fn.file);
  const body = text.slice(fn.bodyStart, fn.bodyEnd);
  const what = `${fn.file}: PromptInput`;
  const props = propsOf(body, what);
  const submit = need(props.keys, "onSubmit", what);
  const draft = need(props.keys, "draft", what);
  const valueSel = selectorOf(text, "value");
  const cursorSel = selectorOf(text, "cursorOffset");
  let value, cursor, later;
  // or (2.1.337) the whole draft read through one hook: `let { value: <v>, cursorOffset: <c>, ... } = <hook>(<draft>);`
  const whole = new RegExp(`^( *)let \\{\\n((?:\\1  [^\\n]*\\n)*?)\\1\\} = [\\w$]+\\(${escapeRe(draft)}\\);\\n`, "m").exec(body.slice(props.end));
  const key = (k) => whole && new RegExp(`^ *${k}(?:: ([\\w$]+))?,?$`, "m").exec(whole[2]);
  if (valueSel && cursorSel) {
    const read = (sel) => new RegExp(`^( *)let ([\\w$]+) = [\\w$]+\\(${escapeRe(draft)}, ${escapeRe(sel)}\\);\\n`, "m").exec(body.slice(props.end));
    value = read(valueSel);
    cursor = read(cursorSel);
    if (!value || !cursor) throw new AnchorMissing(`${what}: the lines reading the draft's value and cursor`);
    later = value.index > cursor.index ? value : cursor;
  } else if (key("value") && key("cursorOffset")) {
    value = { 2: key("value")[1] ?? "value" };
    cursor = { 2: key("cursorOffset")[1] ?? "cursorOffset" };
    later = whole;
  } else throw new AnchorMissing(`${fn.file}: the draft selectors (x => x.value, x => x.cursorOffset), or the draft read whole (let { value, cursorOffset } = useDraft(draft);)`);
  return {
    fn,
    text,
    wrapAt: fn.bodyStart + props.end,
    wrap: `${props.indent}${submit} = wrapSubmit(${submit}); ${MARK}\n`,
    typingAt: fn.bodyStart + props.end + later.index + later[0].length,
    typing: `${later[1]}useCatTypingSense(${value[2]}, ${cursor[2]}); ${MARK}\n`,
  };
}

// ---- the tool executor --------------------------------------------------------------------------
const SUCCESS = 'logEvent("tengu_tool_use_success", {';
const ERROR = 'logEvent("tengu_tool_use_error", {';

async function executor(tree) {
  const fn = await functionContaining(tree, SUCCESS);
  const text = tree.read(fn.file);
  const what = `${fn.file}: ${fn.name ?? "the function logging tengu_tool_use_success"}`;
  const body = text.slice(fn.bodyStart, fn.bodyEnd);
  const s = body.indexOf(SUCCESS);
  const close = body.indexOf("\n", body.indexOf("});", s));
  const obj = body.slice(s, close);
  const tool = /\btoolName: [\w$]+\(([\w$]+)\.name\)/.exec(obj)?.[1];
  const ctx = /\.\.\.[\w$]+\(([\w$]+)\.agentContext\)/.exec(obj)?.[1];
  if (!tool || !ctx) throw new AnchorMissing(`${what}: the success log's tool (toolName: f(tool.name)) and context (...f(ctx.agentContext))`);
  const params = text.slice(fn.start, fn.bodyStart);
  for (const p of [tool, ctx]) if (!new RegExp(`[(,]\\s*${escapeRe(p)}\\s*[,)]`).test(params)) throw new AnchorMissing(`${what}: ${p} is not a parameter`);
  return { fn, text, tool, ctx, what };
}

// the statement starting at `at` (start of its line) must not be the body of an unbraced if/else/loop
function ownStatement(text, at, what) {
  const prev = text.slice(0, at).replace(/\s+$/, "");
  if (!/[;{}]$/.test(prev)) throw new AnchorMissing(`${what}: a tool log is not a statement of its own (${JSON.stringify(prev.slice(-40))})`);
}

function patchExecutor(e) {
  const { fn, text, tool, ctx, what } = e;
  let body = text.slice(fn.bodyStart, fn.bodyEnd);
  const end = (ok) => `catToolSense(${ctx}, ${tool}, "end", ${ok}); ${MARK}`;
  // from the last log up, so earlier offsets stay put
  const sites = [];
  for (let at = body.indexOf(ERROR); at >= 0; at = body.indexOf(ERROR, at + 1)) sites.push([at, false]);
  for (let at = body.indexOf(SUCCESS); at >= 0; at = body.indexOf(SUCCESS, at + 1)) sites.push([at, true]);
  sites.sort((a, b) => b[0] - a[0]);
  for (const [at, ok] of sites) {
    const lineStart = body.lastIndexOf("\n", at) + 1;
    const indent = body.slice(lineStart, at);
    if (!/^ *$/.test(indent)) throw new AnchorMissing(`${what}: a tool log does not start its line`);
    ownStatement(body, lineStart, what);
    body = body.slice(0, lineStart) + indent + end(ok) + "\n" + body.slice(lineStart);
  }
  if (!body.startsWith("\n")) throw new AnchorMissing(`${what}: its body does not start on a new line`);
  body = `\n  catToolSense(${ctx}, ${tool}, "start"); ${MARK}` + body;
  return text.slice(0, fn.bodyStart) + body + text.slice(fn.bodyEnd);
}

export default {
  id: "cat-senses",
  description: "the living cat hears the session's status, turn ends, tool starts and ends, typing and submits",
  async apply(tree) {
    const r = await reporter(tree);
    if (!r.text.slice(r.fn.bodyStart, r.fn.bodyEnd).includes(MARK)) tree.write(r.fn.file, r.text.slice(0, r.at) + r.line + r.text.slice(r.at));
    ensureImport(tree, r.fn.file, sessionImport(r.fn.file));

    const p = await prompt(tree);
    if (!p.text.slice(p.fn.bodyStart, p.fn.bodyEnd).includes(MARK)) {
      // the later insertion first, so the earlier offset holds
      let t = p.text.slice(0, p.typingAt) + p.typing + p.text.slice(p.typingAt);
      t = t.slice(0, p.wrapAt) + p.wrap + t.slice(p.wrapAt);
      tree.write(p.fn.file, t);
    }
    ensureImport(tree, p.fn.file, sessionImport(p.fn.file));

    const e = await executor(tree);
    if (!e.text.slice(e.fn.bodyStart, e.fn.bodyEnd).includes(MARK)) tree.write(e.fn.file, patchExecutor(e));
    ensureImport(tree, e.fn.file, engineImport(e.fn.file));
  },
  async assert(tree) {
    const r = await reporter(tree);
    if (!r.text.startsWith(r.line, r.at)) throw new AnchorMissing(`${r.fn.file}: ProgramStatusReporter does not report to the cat after reading the last turn end`);
    if (!r.text.includes(sessionImport(r.fn.file))) throw new AnchorMissing(`${r.fn.file}: missing ${sessionImport(r.fn.file)}`);

    const p = await prompt(tree);
    if (!p.text.startsWith(p.wrap, p.wrapAt)) throw new AnchorMissing(`${p.fn.file}: PromptInput does not wrap its submit handler`);
    if (!p.text.startsWith(p.typing, p.typingAt)) throw new AnchorMissing(`${p.fn.file}: PromptInput does not report typing after reading the draft`);

    const e = await executor(tree);
    const body = e.text.slice(e.fn.bodyStart, e.fn.bodyEnd);
    if (!body.startsWith(`\n  catToolSense(${e.ctx}, ${e.tool}, "start"); ${MARK}\n`)) throw new AnchorMissing(`${e.what}: no tool start report as its first statement`);
    const before = (needle, ok) => {
      for (let at = body.indexOf(needle); at >= 0; at = body.indexOf(needle, at + 1)) {
        const prevLine = body.slice(body.lastIndexOf("\n", body.lastIndexOf("\n", at) - 1) + 1, body.lastIndexOf("\n", at));
        if (prevLine.trim() !== `catToolSense(${e.ctx}, ${e.tool}, "end", ${ok}); ${MARK}`) throw new AnchorMissing(`${e.what}: a tool log without the cat's end report before it`);
      }
    };
    before(ERROR, false);
    before(SUCCESS, true);
    if (!e.text.includes(engineImport(e.fn.file))) throw new AnchorMissing(`${e.fn.file}: missing ${engineImport(e.fn.file)}`);
  },
};
