// The living cat's floor (customize/added/src/meow-pet/floor-view.js): in the default renderer the
// cat lives in a 4-row band right above the prompt box. The band is the last of the live status
// rows: in the function that renders them (the one holding `liveStateRowMounted`), the Fragment
// listing them (`children: [<retry banner>, ..., <spinner row>, ...]`, the list with the spinner
// row the same function builds behind `!liveStateRowMounted`) gains `meowFloor()` at its end. The
// element is made once by floor-view.js, so the rows' memo holds and only the band redraws for the
// cat. In fullscreen, on small terminals and with a screen reader the band draws nothing.
import { fileWith, specifier, ensureImport, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = "liveStateRowMounted";
const importOf = (file) => `import { meowFloor } from "${specifier(file, "meow-pet/floor-view.js")}";`;
// the spinner row: `<row> = <show> && !liveStateRowMounted && ...`
const SPINNER_RE = /^ *([\w$]+) = [\w$]+ && !liveStateRowMounted && /m;
const LIST_RE = (spinner) => new RegExp(`^( *)children: \\[((?:[\\w$]+, )*${escapeRe(spinner)}(?:, [\\w$]+)*)(, meowFloor\\(\\))?\\]\\n`, "m");

// [start, end) of the function holding the live status rows, with its text
function span(tree) {
  const file = fileWith(tree, NEEDLE, "ui/screens/main-session.js");
  const text = tree.read(file);
  const hits = [];
  for (let at = text.indexOf("\nfunction "); at >= 0; at = text.indexOf("\nfunction ", at + 1)) {
    const end = text.indexOf("\n}\n", at);
    const body = text.slice(at, end);
    if (end > 0 && body.includes(NEEDLE) && SPINNER_RE.test(body)) hits.push([at + 1, end]);
  }
  if (hits.length !== 1) throw new AnchorMissing(`${file}: ${hits.length} functions build the spinner row behind !liveStateRowMounted`);
  const [start, end] = hits[0];
  const body = text.slice(start, end);
  const spinner = SPINNER_RE.exec(body)[1];
  const list = LIST_RE(spinner).exec(body);
  if (!list) throw new AnchorMissing(`${file}: the live status rows' list (children: [..., ${spinner}, ...])`);
  return { file, text, start, list, at: start + list.index + list[0].length - 2 };
}

export default {
  id: "cat-floor",
  description: "the living cat's floor, a band above the prompt box in the default renderer",
  async apply(tree) {
    const s = span(tree);
    if (!s.list[3]) tree.write(s.file, s.text.slice(0, s.at) + ", meowFloor()" + s.text.slice(s.at));
    ensureImport(tree, s.file, importOf(s.file));
  },
  async assert(tree) {
    const s = span(tree);
    if (!s.list[3]) throw new AnchorMissing(`${s.file}: the live status rows do not end with the cat's floor`);
    if ((s.text.match(/meowFloor\(\)/g) ?? []).length !== 1) throw new AnchorMissing(`${s.file}: the floor is placed more than once`);
    if (!s.text.includes(importOf(s.file))) throw new AnchorMissing(`${s.file}: missing ${importOf(s.file)}`);
  },
};
