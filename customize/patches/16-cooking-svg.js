// The cooking-cat illustration (both the animated and the static SVG): the mascot in Meow pink
// with cat ears and a nose, like the terminal mascot. Anchored by the SVG's title text and the
// body path's first segment, which is the same in both variants.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

const TITLE = "stirs a steaming pot";
const BODY = 'd="M32 56h104v8h-104z';
const EARS = 'd="M32 40h8v8h-8zM128 40h8v8h-8zM32 48h16v8h-16zM120 48h16v8h-16zM32 56h104v8h-104z';
const NOSE = '<rect x="88" y="88" width="8" height="8" fill="#141414"/>';

export default {
  id: "cooking-svg",
  description: "cooking illustration: pink cat with ears and nose",
  apply(tree) {
    const files = tree.grepFiles(TITLE);
    if (!files.length) throw new AnchorMissing(`no SVG titled "...${TITLE}"`);
    for (const f of files) {
      let t = tree.read(f).replaceAll("#d77757", "#e270d6");
      if (!t.includes(EARS)) {
        if (!t.includes(BODY)) throw new AnchorMissing(`${f}: mascot body path not found`);
        // ears go on the body path; the nose right after that path element
        t = t.replaceAll(BODY, EARS).replace(/(d="M32 40h8v8h-8z[^"]*"\/>)/g, `$1${NOSE}`);
      }
      tree.write(f, t);
    }
  },
  assert(tree) {
    const files = tree.grepFiles(TITLE);
    if (!files.length) throw new AnchorMissing(`no SVG titled "...${TITLE}"`);
    for (const f of files) {
      const t = tree.read(f);
      if (t.includes("#d77757") || !t.includes(EARS) || !t.includes(EARS.slice(3)) || !t.includes(NOSE)) throw new AnchorMissing(`${f}: cooking cat not restyled`);
    }
  },
};
