// The living cat in the renderer, in both renderers (customize/added/src/meow-pet/screen-view.js):
//   - the frame loop: right before patch 45's scrim call (which stays last before the frame's
//     damage is widened, and fades the cat with the rest under a dialog), catFrame(...) draws the
//     cat into the rendered frame with the renderer's own cell reader (the one the scrim line
//     passes) and cell writer (the function that writes a cell's char through
//     `.setCell(<screen>.cells, `), and gets the frame's cursor, the renderer's scheduleRender
//     to ask for frames when the cat moves, the terminal's cell in pixels (cellPixels of the
//     terminal info, through the imported getter the renderer reads the info's fields with:
//     `<info>().cellPixels`, `<info>().tmuxPaneAnsweredAt`, `<info>().isTmuxPaneAsked`),
//     askDa1() asking the terminal's DA1 (its parameters say whether it draws sixel), askCell() asking the terminal for it (upstream's cell query, the function
//     sending `createCellSizeQuery()`, through the renderer's querier: the terminal's
//     (`this.terminal.querier`), or the app's where the app holds it (`this.appRef.current?.querier`),
//     whichever the renderer reads: a background session never asks
//     on its own, and each terminal attached to it may have another cell) and the frame's top row
//     on the terminal (frameTop, from the rows scrolled out by the last frame, the latest the
//     renderer knows at that point);
//   - the frame write: right before the frame's image uploads are drained (the drain after the
//     `this.terminalImages.placeIterm(` call, whose output is put ahead of the frame's), the kitty
//     cat's escapes from catOutput(...) are added after the frame's own, so this frame's uploads
//     go before the cat's placements; the sixel cat's erase of its last pictures (catPrelude(),
//     asked right after) is put ahead of the frame's own output, from where the last frame left the
//     cursor. They are placed with placeIterm's own positions: its third
//     argument, copied as text (its helpers are minified), and the frame's top row from this
//     frame's own scrolled-out count (frameTop, as for catFrame but with the count that exists by
//     now; where the frame loop hands the frame to the method holding the scrim, `this.<method>(
//     <frame>, ...)`, the frame it hands). kitty graphics: what the terminal answered, and never inside tmux. While the renderer
//     is exiting (`this.isExiting`, set before the last frame unmount draws) catOutput deletes the
//     kitty cat instead, as no frame follows to do it;
//   - the frame's overlay flag (`overlayActive` in the renderer call, or in the paint call handed
//     the renderer, or in that call's options object built just before it) is also set while the
//     cat is on screen, so a scrolling frame isn't made by copying the last one, cat and all;
//   - the pointer: handlePointerPress (after its alt-screen check), handlePointerDrag and
//     handlePointerRelease (first thing) give the event to the cat first; a press on the cat picks
//     it up, a drag carries it, a release drops or pets it;
//   - clicks: in dispatchMouseClick, right after the click's blank-cell flag is computed (the
//     binding the click event takes third, `new <Event>(col, row, <blank>, ...)`),
//     a click on the cat is handled there; a click on the yarn or on blank space is told to the cat
//     and goes on as before;
//   - suspend (ctrl+z): in handleSuspend, before upstream writes its own suspend sequence to the
//     terminal (`if (<stdout>.isTTY) { <stdout>.write(`), catSuspend()'s deletes of the kitty cat
//     are written, so a stopped session leaves no cat on screen.
// Everything the cat does in the renderer is guarded inside screen-view.js: a throw turns the cat
// off for the session and leaves the frame as the renderer drew it.
import { ensureImport, fileWith, specifier, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: the cat";
const SITES = 7;
const SCRIM_RE = /^( *)scrimFrame\(([\w$]+)\.screen, this\.stylePool, ([\w$]+), [\w$]+\); \/\/ meowcode: dialog scrim\n/m;
const WRITER_RE = /^function ([\w$]+)\(([\w$]+), [\w$]+, [\w$]+, [\w$]+\) \{\n(?:(?!\n\})[\s\S])*?\.setCell\(\2\.cells, /m;
const importOf = (file) => `import { catFrame, catOutput, catPrelude, catPointer, catClick, catOverlay, catSuspend, frameTop } from "${specifier(file, "meow-pet/screen-view.js")}";`;
const PLACE = "this.terminalImages.placeIterm(";
// the frame's uploads, put ahead of its operations: `let <x> = this.terminalImages.drain();
// if (<x> !== "") { <operations>.unshift(`, or (2.1.337) through a helper that puts it first,
// `<prepend>(<operations>, `
const DRAIN_RE = /^( *)let ([\w$]+) = this\.terminalImages\.drain\(\);\n *if \(\2 !== ""\) \{\n *(?:([\w$]+)\.unshift\(|[\w$]+\(([\w$]+), )/m;
// the frame's overlay flag in the renderer call: `this.renderer({ ..., overlayActive: <x>\n })`, or in
// the paint call handed the renderer: `this.<layout>.paint(this.renderer, <x>, { ..., overlayActive: <x>,\n`
const OVERLAY_RE = /((?:this\.renderer\(|this\.[\w$]+\.paint\(this\.renderer, [\w$]+, )\{\n(?:[ \t]+[^\n]*\n)*?[ \t]+overlayActive: )([\w$]+),?\n/;
// or (2.1.337) in the paint call's options built just before it: `let <opts> = { ..., overlayActive: <x>,\n`
// and then `this.<layout>.paint(this.renderer, <x>, <opts>)`
const OVERLAY_LET_RE = /(^( *)let ([\w$]+) = \{\n(?:\2  [^\n]*\n)*?\2  overlayActive: )([\w$]+),?\n/gm;

// where the frame's overlay flag is given: [match, the text before its value, its value]
function overlayFlag(text) {
  const inline = OVERLAY_RE.exec(text);
  if (inline) return inline;
  const built = [...text.matchAll(OVERLAY_LET_RE)].filter((m) => new RegExp(`\\bthis\\.[\\w$]+\\.paint\\(this\\.renderer, [\\w$]+, ${escapeRe(m[3])}\\)`).test(text));
  if (built.length !== 1) return null;
  const [m] = built;
  return Object.assign([m[0], m[1], m[4]], { index: m.index });
}
// the renderer's exiting flag, a field of the class: `isExiting = false;`
const EXITING_RE = /^ +isExiting = false;$/m;
// the suspend handler, and upstream's write to the terminal in it
const SUSPEND_RE = /^( *)handleSuspend = \(\) => \{\n/m;
const SUSPEND_TTY_RE = /^( *)if \(([\w$.]+)\.isTTY\) \{\n/m;
// upstream's cell query: `async function <f>(<querier>) {\n let [<cell>] = await Promise.all([<querier>.send(<createCellSizeQuery>()), ...`
const ASK_CELL_RE = (query) => new RegExp(`^async function ([\\w$]+)\\(([\\w$]+)\\) \\{\\n *let \\[[\\w$]+\\] = await Promise\\.all\\(\\[\\2\\.send\\(${escapeRe(query)}\\(\\)\\)`, "m");
// the renderer's querier: its terminal's, or (before upstream moved it there) its app's; exactly one is read
const QUERIERS = ["this.terminal.querier", "this.appRef.current?.querier"];

const target = (tree) => fileWith(tree, "// meowcode: dialog scrim", "vendor/ink/screen-renderer.js");

// the name the module binds an imported `name` to (`name`, or `name as <local>`)
function imported(text, name, file) {
  for (const m of text.matchAll(/^import \{([^}]*)\} from /gm))
    for (const spec of m[1].split(",")) {
      const [from, local] = spec.trim().split(/\s+as\s+/);
      if (from === name) return local ?? from;
    }
  throw new AnchorMissing(`${file}: ${name} is not imported`);
}

// the terminal info's getter, by the fields upstream keeps: the one imported function the renderer
// reads the terminal info's fields from (`<info>().cellPixels`, and the tmux pane's
// `<info>().tmuxPaneAnsweredAt` and `<info>().isTmuxPaneAsked`, which it read before it read the
// cell itself)
function cellInfo(text, file) {
  const names = new Set([...text.matchAll(/(?<![\w$.])([\w$]+)\(\)\.(?:cellPixels|tmuxPaneAnsweredAt|isTmuxPaneAsked)\b/g)].map((m) => m[1]));
  if (names.size !== 1) throw new AnchorMissing(`${file}: ${names.size} getters the terminal info is read from (info().cellPixels, info().tmuxPaneAnsweredAt), not one`);
  const [name] = names;
  if (!new RegExp(`^import \\{[^}]*(?<![\\w$])${escapeRe(name)}(?![\\w$])[^}]*\\} from `, "m").test(text))
    throw new AnchorMissing(`${file}: the terminal info's getter ${name} is not imported`);
  return name;
}

// the arguments of the call whose "(" is at `open`, as text: split at its top-level commas,
// skipping strings and whatever is nested in brackets
function callArgs(text, open, file) {
  const args = [];
  let depth = 0, start = open + 1;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
    } else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (--depth === 0) return [...args, text.slice(start, i)].map((a) => a.trim());
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  throw new AnchorMissing(`${file}: the placeIterm call's arguments are unbalanced`);
}

// the kitty cat's output, right before the frame's uploads are drained
function outputSite(text, file, frame) {
  const at = text.indexOf(PLACE);
  if (at < 0 || text.indexOf(PLACE, at + 1) >= 0) throw new AnchorMissing(`${file}: not one ${PLACE}...) call in the frame loop`);
  const pos = callArgs(text, at + PLACE.length - 1, file)[2];
  if (!pos) throw new AnchorMissing(`${file}: placeIterm's call has no third argument (where images go)`);
  const drain = DRAIN_RE.exec(text.slice(at));
  if (!drain) throw new AnchorMissing(`${file}: the frame's image drain after placeIterm (let x = this.terminalImages.drain(); if (x !== "") { operations.unshift( or prepend(operations, `);
  const [, indent, , unshifted, prepended] = drain;
  const ops = unshifted ?? prepended;
  const caps = imported(text, "getTerminalCapabilities", file);
  const env = imported(text, "env", file);
  // the rows scrolled out, read the way placeIterm's positions read them, and the frame it reads
  // them for: this frame's own count is known here, unlike in catFrame's call
  const scrolledOut = /(this\.[\w$]+\.scrolledOutRowsOf)\(/.exec(pos)?.[1];
  if (!scrolledOut) throw new AnchorMissing(`${file}: the rows scrolled out (this.log.scrolledOutRowsOf(frame)) in placeIterm's positions`);
  if (!new RegExp(`(?<![\\w$])${escapeRe(frame)}(?![\\w$])`).test(pos)) throw new AnchorMissing(`${file}: placeIterm's positions are not for the frame ${frame} the cat was drawn into`);
  const top = `this.altScreenActive ? 0 : frameTop(${frame}, ${scrolledOut}(${frame}) ?? 0)`;
  if (!EXITING_RE.test(text)) throw new AnchorMissing(`${file}: the renderer's exiting flag (isExiting = false;)`);
  const out = `${indent}{ const catOut = catOutput({ alt: this.altScreenActive, pos: ${pos}, top: ${top}, images: this.terminalImages, kitty: ${caps}().now("kittyGraphics") && !${env}.TMUX, exiting: this.isExiting }); if (catOut) ${ops}.push({ type: "stdout", content: catOut }); const catPre = catPrelude(); if (catPre) ${ops}.unshift({ type: "stdout", content: catPre }); } ${MARK}\n`;
  return { at: at + drain.index, text: out, scrolledOut };
}

// the frame as the frame write knows it: the scrim's own frame, or, where the scrim is in a method
// taking the frame first (`<method>(<frame>, ...) {`), the frame the frame loop hands it
// (`this.<method>(<frame>, `, the last call before the image placement)
function framePlaced(text, at, frame) {
  const head = [...text.slice(0, at).matchAll(/^  ([\w$]+)\(([\w$]+)(?:, [\w$]+)*\) \{\n/gm)].at(-1);
  if (!head || head[2] !== frame) return frame;
  const place = text.indexOf(PLACE);
  const call = [...text.slice(0, place).matchAll(new RegExp(`\\bthis\\.${escapeRe(head[1])}\\(([\\w$]+), `, "g"))].at(-1);
  return call ? call[1] : frame;
}

// a class method's signature line and the text right after it; a method that only hands the call
// on to its namesake elsewhere (`return this.<x>.<name>(...);`) is not the one
function method(text, name, file) {
  // (later parameters may have defaults: `dispatchMouseClick(col, row, blank, mods, at, trails = false)`)
  const re = new RegExp(`^( *)${name}\\(([\\w$]+), ([\\w$]+)(?:, [\\w$]+(?: = [\\w$"]+)?)*\\) \\{\\n(?! *return this\\.[\\w$]+\\.${name}\\()`, "gm");
  const all = [...text.matchAll(re)];
  if (all.length !== 1) throw new AnchorMissing(`${file}: ${all.length} methods ${name}(col, row, ...)`);
  const m = all[0];
  return { at: m.index + m[0].length, indent: `${m[1]}  `, col: m[2], row: m[3] };
}

function sites(text, file) {
  const scrim = SCRIM_RE.exec(text);
  if (!scrim) throw new AnchorMissing(`${file}: patch 45's scrim call in the frame loop`);
  const writer = WRITER_RE.exec(text);
  if (!writer) throw new AnchorMissing(`${file}: the cell writer (function f(screen, x, y, cell) { ... .setCell(screen.cells, ...)`);
  const [, indent, frame, cellAt] = scrim;
  const output = outputSite(text, file, framePlaced(text, scrim.index, frame));
  // the rows the last frame scrolled out, for catFrame, which runs before this frame's count exists
  const { scrolledOut } = output;
  if (!/\bthis\.frontFrame\b/.test(text)) throw new AnchorMissing(`${file}: the rows scrolled out (this.log.scrolledOutRowsOf(frame)) or this.frontFrame`);
  const info = cellInfo(text, file);
  const ask = ASK_CELL_RE(imported(text, "createCellSizeQuery", file)).exec(text)?.[1];
  if (!ask) throw new AnchorMissing(`${file}: upstream's cell query (async function f(querier) { let [cell] = await Promise.all([querier.send(createCellSizeQuery()), ...`);
  const read = QUERIERS.filter((q) => text.includes(q));
  if (read.length !== 1) throw new AnchorMissing(`${file}: the renderer's querier (one of ${QUERIERS.join(", ")})`);
  const querier = read[0];
  const askCell = `() => { const q = ${querier}; return q ? ${ask}(q) : undefined; }`;
  // DA1, for the sixel cat: the answer's parameters say whether the terminal draws sixel (4)
  const askDa1 = `() => { const q = ${querier}; return q ? q.send({ request: "\\x1b[c", match: (r) => r.type === "da1" }) : undefined; }`;
  const ctx = `{ alt: this.altScreenActive, cursor: ${frame}.cursor, schedule: this.scheduleRender, cell: ${info}().cellPixels, askCell: ${askCell}, askDa1: ${askDa1}, top: this.altScreenActive ? 0 : frameTop(${frame}, ${scrolledOut}(this.frontFrame) ?? 0) }`;
  const frameLine = `${indent}catFrame(${frame}.screen, this.stylePool, ${cellAt}, ${writer[1]}, ${ctx}); ${MARK}\n`;
  const out = [{ at: scrim.index, text: frameLine }, { at: output.at, text: output.text }];
  // a frame with the cat in it is not scroll-copied: the copy would shift the cat's cells with it
  const ov = overlayFlag(text);
  if (!ov) throw new AnchorMissing(`${file}: the renderer call's overlayActive (this.renderer({ ..., overlayActive: x }), or the paint call's options: let opts = { ..., overlayActive: x }; this.layout.paint(this.renderer, root, opts))`);
  out.push({ at: ov.index + ov[1].length + ov[2].length, text: " || catOverlay()" });

  const press = method(text, "handlePointerPress", file);
  // (`if (!this.altScreenActive) {`, or the host's: `if (!this.host.isAltScreenActive() || ...) {`)
  const guard = /^ *if \(!this\.(?:altScreenActive|host\.isAltScreenActive\(\))(?: \|\| [^\n]*)?\) \{\n *return false;\n *\}\n/.exec(text.slice(press.at));
  if (!guard) throw new AnchorMissing(`${file}: handlePointerPress does not open with its altScreenActive check`);
  out.push({ at: press.at + guard[0].length, text: `${press.indent}if (catPointer("down", ${press.col}, ${press.row})) return true; ${MARK}\n` });
  for (const [name, kind] of [["handlePointerDrag", "move"], ["handlePointerRelease", "up"]]) {
    const m = method(text, name, file);
    out.push({ at: m.at, text: `${m.indent}if (catPointer("${kind}", ${m.col}, ${m.row})) return true; ${MARK}\n` });
  }

  // the click event takes the blank-cell flag third: `new <Event>(col, row, <blank>, ...)`
  const click = method(text, "dispatchMouseClick", file);
  const body = text.slice(click.at, text.indexOf("\n  }\n", click.at));
  const flag = new RegExp(`new [\\w$]+\\(${escapeRe(click.col)}, ${escapeRe(click.row)}, ([\\w$]+), `).exec(body)?.[1];
  const blank = flag && new RegExp(`^( *)let ${escapeRe(flag)} = [^\\n]*;\\n`, "m").exec(body);
  if (!blank) throw new AnchorMissing(`${file}: dispatchMouseClick's blank-cell flag (let blank = ...; new Event(col, row, blank, ...))`);
  out.push({ at: click.at + blank.index + blank[0].length, text: `${blank[1]}if (catClick(${click.col}, ${click.row}, ${flag}) === "cat") return "handled"; ${MARK}\n` });

  // the kitty cat goes before upstream's suspend sequence: after it, the process is stopped
  const suspend = SUSPEND_RE.exec(text);
  if (!suspend) throw new AnchorMissing(`${file}: the suspend handler (handleSuspend = () => {)`);
  const start = suspend.index + suspend[0].length;
  const end = text.indexOf(`\n${suspend[1]}};\n`, start);
  // its first terminal check, which must open with the write (a later one is the resume's)
  const handler = end < 0 ? "" : text.slice(start, end);
  const write = SUSPEND_TTY_RE.exec(handler);
  if (!write || !handler.slice(write.index + write[0].length).trimStart().startsWith(`${write[2]}.write(`))
    throw new AnchorMissing(`${file}: handleSuspend's write to the terminal (if (stdout.isTTY) { stdout.write(...)`);
  const stdout = write[2];
  out.push({ at: start + write.index, text: `${write[1]}{ const catOut = catSuspend(); if (catOut && ${stdout}.isTTY) ${stdout}.write(catOut); } ${MARK}\n` });
  return out;
}

export default {
  id: "cat-screen",
  description: "the living cat roams the screen, drawn in the frame loop or as kitty or sixel images after it, and answers the mouse",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      // from the last insertion back, so the earlier offsets hold
      for (const s of sites(text, file).sort((a, b) => b.at - a.at)) text = text.slice(0, s.at) + s.text + text.slice(s.at);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: missing ${importOf(file)}`);
    // each insertion is where sites() would put it in the text without them
    const bare = text.split("\n").filter((l) => !l.endsWith(MARK)).join("\n").replace(" || catOverlay()", "");
    for (const s of sites(bare, file)) if (!text.includes(s.text)) throw new AnchorMissing(`${file}: missing ${JSON.stringify(s.text.trim())}`);
    const marks = (text.match(new RegExp(escapeRe(MARK), "g")) ?? []).length;
    if (marks !== SITES) throw new AnchorMissing(`${file}: the cat is wired in ${marks} places, not ${SITES}`);
  },
};
