// The compiled binary's bun runtime has no native Bun.ant.CellSegmenter, which the
// ink screen renderer requires. src/cell-segmenter.js (added-files) is a pure-JS
// polyfill that installs itself on import; pull it in as the very first thing the
// entry does, before any renderer code runs.
import { ensureImport, specifier, AnchorMissing } from "../../tools/fork/lib/patch.js";

const ENTRY = "cli"; // the bundle's entry: extracted and built under this name
const IMPORT = `import "${specifier(ENTRY, "cell-segmenter.js")}";`;

export default {
  id: "cell-segmenter",
  description: "entry imports the CellSegmenter polyfill",
  apply(tree) {
    ensureImport(tree, ENTRY, IMPORT);
  },
  assert(tree) {
    if (!tree.read(ENTRY).includes(IMPORT)) throw new AnchorMissing("cell-segmenter import missing from entry");
  },
};
