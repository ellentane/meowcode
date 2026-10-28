// The living cat on the whole screen in fullscreen (customize/added/src/meow-pet/screen-view.js):
//   - the frame loop: right before patch 45's scrim call (which stays last before the frame's
//     damage is widened, and fades the cat with the rest under a dialog), catFrame(...) draws the
//     cat into the rendered frame with the renderer's own cell reader (the one the scrim line
//     passes) and cell writer (the function that writes a cell's char through
//     `.setCell(<screen>.cells, `), and gets the frame's cursor and the renderer's scheduleRender
//     to ask for frames when the cat moves;
//   - the frame's overlay flag (`overlayActive` in the renderer call) is also set while the cat is
//     on screen, so a scrolling frame isn't made by copying the last one, cat and all;
//   - the pointer: handlePointerPress (after its `altScreenActive` check), handlePointerDrag and
//     handlePointerRelease (first thing) give the event to the cat first; a press on the cat picks
//     it up, a drag carries it, a release drops or pets it;
//   - clicks: in dispatchMouseClick, right after the click's blank-cell flag is computed (the
//     binding the click event takes third, `new <Event>(col, row, <blank>, ...)`),
//     a click on the cat is handled there; a click on the yarn or on blank space is told to the cat
//     and goes on as before.
// Everything the cat does in the renderer is guarded inside screen-view.js: a throw turns the cat
// off for the session and leaves the frame as the renderer drew it.
import { ensureImport, fileWith, specifier, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: the cat";
const SCRIM_RE = /^( *)scrimFrame\(([\w$]+)\.screen, this\.stylePool, ([\w$]+), [\w$]+\); \/\/ meowcode: dialog scrim\n/m;
const WRITER_RE = /^function ([\w$]+)\(([\w$]+), [\w$]+, [\w$]+, [\w$]+\) \{\n(?:(?!\n\})[\s\S])*?\.setCell\(\2\.cells, /m;
const importOf = (file) => `import { catFrame, catPointer, catClick, catOverlay } from "${specifier(file, "meow-pet/screen-view.js")}";`;
// the frame's overlay flag in the renderer call: `this.renderer({ ..., overlayActive: <x>\n })`
const OVERLAY_RE = /(this\.renderer\(\{\n(?:[ \t]+[^\n]*\n)*?[ \t]+overlayActive: )([\w$]+)\n/;

const target = (tree) => fileWith(tree, "// meowcode: dialog scrim", "vendor/ink/screen-renderer.js");

// a class method's signature line and the text right after it
function method(text, name, file) {
  const re = new RegExp(`^( *)${name}\\(([\\w$]+), ([\\w$]+)(?:, [\\w$]+)*\\) \\{\\n`, "gm");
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
  const [line, indent, frame, cellAt] = scrim;
  const frameLine = `${indent}catFrame(${frame}.screen, this.stylePool, ${cellAt}, ${writer[1]}, { alt: this.altScreenActive, cursor: ${frame}.cursor, schedule: this.scheduleRender }); ${MARK}\n`;
  const out = [{ at: scrim.index, text: frameLine }];
  // a frame with the cat in it is not scroll-copied: the copy would shift the cat's cells with it
  const ov = OVERLAY_RE.exec(text);
  if (!ov) throw new AnchorMissing(`${file}: the renderer call's overlayActive (this.renderer({ ..., overlayActive: x }))`);
  out.push({ at: ov.index + ov[1].length + ov[2].length, text: " || catOverlay()" });

  const press = method(text, "handlePointerPress", file);
  const guard = /^ *if \(!this\.altScreenActive\) \{\n *return false;\n *\}\n/.exec(text.slice(press.at));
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
  return out;
}

export default {
  id: "cat-screen",
  description: "in fullscreen the living cat roams the whole screen, drawn in the frame loop, and answers the mouse",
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
    if ((text.match(new RegExp(escapeRe(MARK), "g")) ?? []).length !== 5) throw new AnchorMissing(`${file}: the cat is wired in ${(text.match(new RegExp(escapeRe(MARK), "g")) ?? []).length} places, not 5`);
  },
};
