// Gemini hears and watches media files. When the model making a Read call (actingModelStrict: the
// main loop's, or a subagent's own) is a Gemini model whose registry entry takes audio or video,
// Read returns an audio or video file itself, as a `meow_media` block in its tool_result, and the
// Gemini translator sends it as inlineData (meow-gemini-media.js, meow-gemini-read.js,
// meow-gemini-wire.js). On every other model Read is upstream's: its binary-file refusal. Lines,
// each the first statement of its function unless it says otherwise:
//   validate     Read's validateInput: before the binary-file refusal, a media file the acting
//                model takes passes (readsMedia)
//   read         readFileContent: before the image branch, a media read (mediaKindFor,
//                readMediaResult: size limit, magic-number check, the file's bytes)
//   schema       Read's output schema gains the `meow_media` result (a line inside the variant
//                list, in front of the notebook variant's first key: it closes the object the line
//                before opened with the media variant and opens the notebook's)
//   map          Read's mapToolResultToToolResultBlockParam: the media result's tool_result
//   store        Read's stripForStorage: the transcript keeps a media result without its bytes, as
//                it keeps an image's
//   render       the Read result line: "Read audio (12.3 KB)"
//   estimate     upstream's block token estimate: a media block counts at its tokens, not at the
//                length of its base64 (meow_media is no block upstream knows, so it would count
//                as its JSON)
//   carry        the step that inlines tool references, which every request upstream sends goes
//                through: carryMedia turns each media block the request's model does not take into a
//                text note, so no other model's request ever holds one
//   description  Read's description gains a line naming the media the model takes, for a model
//                that takes any (describeMedia appends it to upstream's own text)
// Every inserted line ends `// meowcode: gemini-media <key>`, and every name in it is read from the
// shape around it.
import { AnchorMissing, ensureImport, escapeRe, functionContaining, parseModule, specifier } from "../../tools/fork/lib/patch.js";

const ID = "gemini-media";
const mark = (key) => `// meowcode: ${ID} ${key}`;
const MEDIA = "meow-gemini-media.js";
const READ = "meow-gemini-read.js";
const ACTING = "meow-acting-model.js";
const W = "[\\w$]+";

const BINARY_REFUSAL = "This tool cannot read binary files. The file appears to be a binary ";
const PDF_BUDGET = "Served whole-PDF read over the transport budget";
const PDF_SCHEMA = "Base64-encoded PDF data";
const PDF_PAGES = "PDF pages extracted: ";
const PDF_LINE = '"Read PDF ("';
const TOOL_REFERENCES = '.once("tool_reference_text_ok")';
const DESCRIPTION = "Reads a file from the local filesystem. You can access any file directly by using this tool.";
// what upstream's block token estimate compares a block's type with
const ESTIMATE_TESTS = ['=== "redacted_thinking"', '=== "tool_result"', '=== "tool_use"', '=== "thinking"', '=== "image" || ', '=== "document"', '"source" in '];

const paramName = (p) => (p?.type === "Identifier" ? p.name : p?.type === "AssignmentPattern" && p.left.type === "Identifier" ? p.left.name : null);

// Every AST node under `node`, depth first.
function* walk(node) {
  if (!node || typeof node.type !== "string") return;
  yield node;
  for (const [k, v] of Object.entries(node)) {
    if (k === "loc") continue;
    if (Array.isArray(v)) for (const child of v) yield* walk(child);
    else if (v && typeof v.type === "string") yield* walk(v);
  }
}

// The function declaration holding `needle`, as an AST node.
async function declarationOf(tree, needle) {
  const hit = await functionContaining(tree, needle);
  const ast = await parseModule(tree, hit.file);
  const node = [...walk(ast.program)].find((n) => n.type === "FunctionDeclaration" && n.start === hit.start);
  if (!node) throw new AnchorMissing(`${hit.file}: no function declaration at ${hit.name}`);
  return { file: hit.file, node, where: `${hit.file}: ${hit.name} (holding ${JSON.stringify(needle)})` };
}

// The one object method `key` whose source holds `needle`.
async function methodOf(tree, key, needle) {
  const hits = [];
  for (const file of tree.grepFiles(needle)) {
    const text = tree.read(file);
    const ast = await parseModule(tree, file);
    for (const n of walk(ast.program)) {
      if (n.type !== "ObjectMethod" || n.computed || n.key.type !== "Identifier" || n.key.name !== key) continue;
      if (text.slice(n.start, n.end).includes(needle)) hits.push({ file, node: n });
    }
  }
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} methods ${key} hold ${JSON.stringify(needle)}, not one`);
  return { ...hits[0], where: `${hits[0].file}: method ${key} (holding ${JSON.stringify(needle)})` };
}

// The one function declaration whose source holds every one of `needles`.
async function declarationWithAll(tree, needles, label) {
  const hits = [];
  for (const file of tree.grepFiles(needles[0])) {
    const text = tree.read(file);
    if (!needles.every((n) => text.includes(n))) continue;
    const ast = await parseModule(tree, file);
    for (const n of walk(ast.program)) {
      if (n.type !== "FunctionDeclaration") continue;
      const source = text.slice(n.start, n.end);
      // the innermost: no function declaration inside it holds them all too
      if (needles.every((x) => source.includes(x))) hits.push({ file, node: n });
    }
  }
  const innermost = hits.filter((h) => !hits.some((o) => o !== h && o.file === h.file && o.node.start > h.node.start && o.node.end <= h.node.end));
  if (innermost.length !== 1) throw new AnchorMissing(`${innermost.length} functions hold ${label} (${needles.map((n) => JSON.stringify(n)).join(", ")}), not one`);
  return { ...innermost[0], where: `${innermost[0].file}: ${innermost[0].node.id?.name} (${label})` };
}

// A line that goes in before the line holding the anchor at `at` (the anchor's first character),
// with the anchor's indent; once applied it is the line right before the anchor's.
function site(key, file, text, at, body, imports, where) {
  const lineStart = text.lastIndexOf("\n", at - 1) + 1;
  const indent = text.slice(lineStart, at);
  if (indent.trim()) throw new AnchorMissing(`${where}: the ${key} anchor does not start a line`);
  const line = `${indent}${body} ${mark(key)}\n`;
  return { key, file, at: lineStart, line, done: text.slice(0, lineStart).endsWith(`\n${line}`), imports, where, text };
}

// A line that goes in as the function's (or method's) first statement.
function firstStatement(key, file, text, node, body, imports, where) {
  const [first] = node.body.body;
  if (!first) throw new AnchorMissing(`${where} has an empty body`);
  const lineStart = text.lastIndexOf("\n", first.start - 1) + 1;
  const indent = text.slice(lineStart, first.start);
  if (indent.trim()) throw new AnchorMissing(`${where}: its first statement does not start a line`);
  const line = `${indent}${body} ${mark(key)}\n`;
  return { key, file, at: lineStart, line, done: text.startsWith(line, lineStart), imports, where, text };
}

const SITES = {
  // `if (<isBinaryExt>(<path>) && !<isReadableBinary>(<path>)) {` ... the refusal
  async validate(tree) {
    const { file, node, where } = await methodOf(tree, "validateInput", BINARY_REFUSAL);
    const text = tree.read(file);
    const ctx = node.body.body[0]?.type === "VariableDeclaration" && node.body.body[0].declarations.length === 1 ? node.body.body[0].declarations[0] : null;
    if (ctx?.id.type !== "Identifier" || ctx.init?.type !== "CallExpression" || ctx.init.arguments.length !== 2) throw new AnchorMissing(`${where} no longer opens with \`let <readContext> = <make>(<toolContext>, <callContext>);\``);
    const re = new RegExp(`^( +)if \\((${W})\\((${W})\\) && !(${W})\\(\\3\\)\\) \\{\\n(?:\\1  [^\\n]*\\n){0,6}?\\1    message: \`${escapeRe(BINARY_REFUSAL)}`, "gm");
    const body = text.slice(node.start, node.end);
    const hits = [...body.matchAll(re)];
    if (hits.length !== 1) throw new AnchorMissing(`${where}: the binary-file refusal's \`if (<ext>(<path>) && !<readable>(<path>))\` occurs ${hits.length} times, not once`);
    const [m] = hits;
    return site("validate", file, text, node.start + m.index + m[1].length, `if (readsMedia(actingModelStrict(${ctx.id.name}), ${m[3]})) return { result: true };`, [["readsMedia", READ], ["actingModelStrict", ACTING]], where);
  },
  // `let <model> = <f>(<context>.modelFacts().model);` `let <byContent> = false;` `if (<ext> === "") {`
  async read(tree) {
    const { file, node, where } = await declarationOf(tree, PDF_BUDGET);
    const text = tree.read(file);
    const first = node.body.body[0];
    const decl = first?.type === "VariableDeclaration" && first.declarations.length === 1 ? first.declarations[0] : null;
    if (decl?.id.type !== "ObjectPattern") throw new AnchorMissing(`${where} no longer opens with \`let { ... } = <options>;\``);
    const locals = {};
    for (const p of decl.id.properties) if (p.type === "ObjectProperty" && !p.computed && p.key.type === "Identifier") locals[p.key.name] = paramName(p.value);
    const missing = ["fullFilePath", "ext", "context", "io"].filter((k) => !locals[k]);
    if (missing.length) throw new AnchorMissing(`${where}: its options destructure no longer binds ${missing.join(", ")}`);
    const re = new RegExp(`^( +)let ${W} = ${W}\\((${W})\\.modelFacts\\(\\)\\.model\\);\\n\\1let ${W} = false;\\n\\1if \\((${W}) === ""\\) \\{\\n`, "gm");
    const body = text.slice(node.start, node.end);
    const hits = [...body.matchAll(re)].filter((m) => m[2] === locals.context && m[3] === locals.ext);
    if (hits.length !== 1) throw new AnchorMissing(`${where}: the image branch's lead-in (the model, the by-content flag, \`if (${locals.ext} === "")\`) occurs ${hits.length} times, not once`);
    const [m] = hits;
    const { context: c, ext, io, fullFilePath: full } = locals;
    return site("read", file, text, node.start + m.index + m[1].length, `if (mediaKindFor(actingModelStrict(${c}), ${ext})) return await readMediaResult(await ${io}(), ${c}, ${full}, ${ext});`, [["mediaKindFor", READ], ["readMediaResult", READ], ["actingModelStrict", ACTING]], where);
  },
  // the variant list: the pdf variant gives the builders' names, the notebook variant the place
  async schema(tree) {
    const { file, node, where } = await declarationOf(tree, PDF_SCHEMA);
    const text = tree.read(file);
    const body = text.slice(node.start, node.end);
    const names = new RegExp(`type: (${W})\\("pdf"\\),\\n\\s+file: (${W})\\(\\{\\n\\s+filePath: (${W})\\(\\)\\.describe\\("The path to the PDF file"\\),\\n\\s+base64: \\3\\(\\)\\.describe\\("${PDF_SCHEMA}"\\),\\n\\s+originalSize: (${W})\\(\\)\\.describe\\(`).exec(body);
    if (!names) throw new AnchorMissing(`${where}: the pdf variant no longer reads \`type: <literal>("pdf"), file: <object>({ filePath: <string>()..., base64, originalSize: <number>()...\``);
    const [, literal, object, string, number] = names;
    const hits = [...body.matchAll(new RegExp(`^( +)type: ${escapeRe(literal)}\\("notebook"\\),\\n`, "gm"))];
    if (hits.length !== 1) throw new AnchorMissing(`${where}: the notebook variant's \`type: ${literal}("notebook"),\` occurs ${hits.length} times, not once`);
    const [m] = hits;
    const variant = `type: ${literal}("meow_media"), file: ${object}({ filePath: ${string}(), base64: ${string}(), mediaType: ${string}(), kind: ${string}(), originalSize: ${number}(), tokens: ${number}() }) }), ${object}({`;
    const s = site("schema", file, text, node.start + m.index + m[1].length, variant, [], where);
    // the line goes between `}), <object>({` and the notebook's first key
    const opened = text.slice(0, s.done ? s.at - s.line.length : s.at).trimEnd();
    if (!opened.endsWith(`}), ${object}({`)) throw new AnchorMissing(`${where}: the notebook variant no longer follows \`}), ${object}({\` on a line of its own`);
    return s;
  },
  async map(tree) {
    const { file, node, where } = await methodOf(tree, "mapToolResultToToolResultBlockParam", PDF_PAGES);
    const [r, id] = node.params.map(paramName);
    if (!r || !id) throw new AnchorMissing(`${where} no longer takes (<result>, <toolUseId>, ...)`);
    return firstStatement("map", file, tree.read(file), node, `if (isMediaResult(${r})) return mediaToolResult(${r}, ${id});`, [["isMediaResult", READ], ["mediaToolResult", READ]], where);
  },
  async store(tree) {
    const { file, node, where } = await methodOf(tree, "stripForStorage", 'case "notebook":');
    const r = paramName(node.params[0]);
    if (!r || node.params.length !== 1) throw new AnchorMissing(`${where} no longer takes one <result>`);
    return firstStatement("store", file, tree.read(file), node, `if (isMediaResult(${r})) return stripMediaForStorage(${r});`, [["isMediaResult", READ], ["stripMediaForStorage", READ]], where);
  },
  async render(tree) {
    const { file, node, where } = await declarationOf(tree, PDF_LINE);
    const text = tree.read(file);
    const r = paramName(node.params[0]);
    const m = new RegExp(`return (${W})\\((${W}), \\{\\n\\s+tone: "plain",\\n\\s+oneRow: true,\\n\\s+children: \\[${escapeRe(PDF_LINE)}, `).exec(text.slice(node.start, node.end));
    if (!r || !m) throw new AnchorMissing(`${where}: the pdf line no longer reads \`return <jsxs>(<Text>, { tone: "plain", oneRow: true, children: ["Read PDF (", ...\``);
    return firstStatement("render", file, text, node, `if (isMediaResult(${r})) return ${m[1]}(${m[2]}, { tone: "plain", oneRow: true, children: [mediaResultLine(${r})] });`, [["isMediaResult", READ], ["mediaResultLine", READ]], where);
  },
  async estimate(tree) {
    const { file, node, where } = await declarationWithAll(tree, ESTIMATE_TESTS, "the block token estimate");
    const b = paramName(node.params[0]);
    if (!b) throw new AnchorMissing(`${where} no longer takes the block as a plain first parameter`);
    return firstStatement("estimate", file, tree.read(file), node, `if (isMediaBlock(${b})) return mediaBlockTokens(${b});`, [["isMediaBlock", MEDIA], ["mediaBlockTokens", MEDIA]], where);
  },
  async carry(tree) {
    const { file, node, where } = await declarationOf(tree, TOOL_REFERENCES);
    const e = node.params[0]?.type === "Identifier" ? node.params[0].name : null;
    if (!e) throw new AnchorMissing(`${where} no longer takes the request body as a plain first parameter`);
    return firstStatement("carry", file, tree.read(file), node, `${e} = carryMedia(${e});`, [["carryMedia", MEDIA]], where);
  },
  async description(tree) {
    const { file, node, where } = await declarationOf(tree, DESCRIPTION);
    const params = node.params.map(paramName);
    if (!params.length || params.some((p) => !p)) throw new AnchorMissing(`${where}: its parameters are no longer plain names`);
    const name = node.id.name;
    return firstStatement("description", file, tree.read(file), node, `if (mediaReadNote(${params[0]})) return describeMedia(${params[0]}, () => ${name}(${params.join(", ")}));`, [["mediaReadNote", MEDIA], ["describeMedia", MEDIA]], where);
  },
};

export const KEYS = Object.keys(SITES);

async function shapes(tree) {
  const out = [];
  for (const key of KEYS) out.push(await SITES[key](tree));
  return out;
}

const importOf = (file, name, module) => `import { ${name} } from "${specifier(file, module)}";`;
const count = (text, needle) => text.split(needle).length - 1;

export default {
  id: ID,
  description: "Read returns audio and video to a Gemini model that takes them, and the request carries them to it alone",
  async apply(tree) {
    const all = await shapes(tree);
    for (const file of new Set(all.map((s) => s.file))) {
      const edits = all.filter((s) => s.file === file && !s.done && count(s.text, `${mark(s.key)}\n`) === 0).sort((a, b) => b.at - a.at);
      let text = tree.read(file);
      for (const { at, line } of edits) text = text.slice(0, at) + line + text.slice(at);
      if (edits.length) tree.write(file, text);
    }
    for (const s of all) for (const [name, module] of s.imports) ensureImport(tree, s.file, importOf(s.file, name, module));
  },
  async assert(tree) {
    for (const s of await shapes(tree)) {
      const n = count(s.text, `${mark(s.key)}\n`);
      if (n !== 1) throw new AnchorMissing(`${s.file}: the ${ID} ${s.key} line occurs ${n} times, not once`);
      if (!s.done) throw new AnchorMissing(`${s.where}: the ${s.key} line is not in place, or no longer reads \`${s.line.trim()}\``);
      for (const [name, module] of s.imports) {
        const statement = importOf(s.file, name, module);
        const k = s.text.match(new RegExp(`^${escapeRe(statement)}$`, "gm"))?.length ?? 0;
        if (k !== 1) throw new AnchorMissing(`${s.file}: ${statement} occurs ${k} times, not once`);
      }
    }
  },
};
