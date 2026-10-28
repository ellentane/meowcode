// The pastel syntax palette for code and diffs ("Meow Pastel" dark, "Meow Pastel Light"):
// token colours for both truecolor themes, and the add/delete line, word and gutter
// colours of the non-daltonized diff themes (daltonized and ANSI keep upstream's
// accessible colours on purpose). Without truecolor the backgrounds are 256-colour picks: left to
// chalk, the light theme's added-word green came out a grey cyan (#afd7d7).
import { setVarLine, swapSnippets, fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

// found by content, last release's path first
const target = (tree) => fileWith(tree, "DARK_SYNTAX_COLORS =", "ui/theme/syntax-highlight.js");
const DARK = "new Map([[\"keyword\", rgbColor(255, 121, 198)], [\"_storage\", rgbColor(196, 160, 255)], [\"built_in\", rgbColor(125, 220, 232)], [\"type\", rgbColor(125, 220, 232)], [\"literal\", rgbColor(255, 184, 140)], [\"number\", rgbColor(255, 184, 140)], [\"string\", rgbColor(150, 228, 170)], [\"title\", rgbColor(140, 182, 255)], [\"title.function\", rgbColor(140, 182, 255)], [\"title.class\", rgbColor(255, 214, 130)], [\"title.class.inherited\", rgbColor(255, 214, 130)], [\"params\", rgbColor(255, 200, 160)], [\"comment\", rgbColor(140, 124, 160)], [\"meta\", rgbColor(140, 124, 160)], [\"attr\", rgbColor(125, 220, 232)], [\"attribute\", rgbColor(125, 220, 232)], [\"variable\", rgbColor(245, 238, 250)], [\"variable.language\", rgbColor(196, 160, 255)], [\"property\", rgbColor(245, 238, 250)], [\"operator\", rgbColor(255, 121, 198)], [\"punctuation\", rgbColor(220, 206, 232)], [\"symbol\", rgbColor(255, 184, 140)], [\"regexp\", rgbColor(150, 228, 170)], [\"subst\", rgbColor(245, 238, 250)]])";
const LIGHT = "new Map([[\"keyword\", rgbColor(200, 40, 130)], [\"_storage\", rgbColor(130, 60, 210)], [\"built_in\", rgbColor(0, 125, 145)], [\"type\", rgbColor(0, 125, 145)], [\"literal\", rgbColor(195, 85, 20)], [\"number\", rgbColor(195, 85, 20)], [\"string\", rgbColor(20, 130, 80)], [\"title\", rgbColor(70, 90, 210)], [\"title.function\", rgbColor(70, 90, 210)], [\"title.class\", rgbColor(160, 100, 0)], [\"title.class.inherited\", rgbColor(160, 100, 0)], [\"params\", rgbColor(195, 85, 20)], [\"comment\", rgbColor(150, 130, 160)], [\"meta\", rgbColor(150, 130, 160)], [\"attr\", rgbColor(0, 125, 145)], [\"attribute\", rgbColor(0, 125, 145)], [\"variable\", rgbColor(60, 40, 70)], [\"variable.language\", rgbColor(130, 60, 210)], [\"property\", rgbColor(0, 125, 145)], [\"operator\", rgbColor(200, 40, 130)], [\"punctuation\", rgbColor(90, 70, 100)], [\"symbol\", rgbColor(195, 85, 20)], [\"regexp\", rgbColor(20, 130, 80)], [\"subst\", rgbColor(60, 40, 70)]])";
const SNIPPETS = [
  // getDiffThemeName: the dark theme's display name
  ['    return "Monokai Extended";', '    return "Meow Pastel";'],
  // getDiffThemeName: the light theme's display name
  ['  return "GitHub";\n}', '  return "Meow Pastel Light";\n}'],
  // getDiffTheme, dark non-daltonized
  ["      addLine: isTruecolor ? rgbColor(2, 40, 0) : ansiColor(22),\n      addWord: isTruecolor ? rgbColor(4, 71, 0) : ansiColor(28),\n      addDecoration: rgbColor(80, 200, 80),\n      deleteLine,\n      deleteWord,\n      deleteDecoration,\n      foreground,",
   "      addLine: isTruecolor ? rgbColor(26, 72, 58) : ansiColor(23),\n      addWord: isTruecolor ? rgbColor(44, 128, 98) : ansiColor(29),\n      addDecoration: rgbColor(125, 222, 165),\n      deleteLine: isTruecolor ? rgbColor(90, 34, 62) : ansiColor(53),\n      deleteWord: isTruecolor ? rgbColor(150, 58, 104) : ansiColor(89),\n      deleteDecoration: rgbColor(255, 125, 165),\n      foreground: rgbColor(245, 238, 250),"],
  // getDiffTheme, light non-daltonized
  ["    addLine: rgbColor(220, 255, 220),\n    addWord: rgbColor(178, 255, 178),\n    addDecoration: rgbColor(36, 138, 61),\n    deleteLine,\n    deleteWord,\n    deleteDecoration,\n    foreground,",
   "    addLine: isTruecolor ? rgbColor(200, 240, 218) : ansiColor(194),\n    addWord: isTruecolor ? rgbColor(140, 222, 180) : ansiColor(157),\n    addDecoration: rgbColor(25, 135, 85),\n    deleteLine: isTruecolor ? rgbColor(255, 212, 230) : ansiColor(225),\n    deleteWord: isTruecolor ? rgbColor(255, 165, 205) : ansiColor(218),\n    deleteDecoration: rgbColor(200, 40, 115),\n    foreground: rgbColor(60, 40, 70),"],
];

export default {
  id: "syntax-palette",
  description: "pastel syntax highlighting + diff colours",
  apply(tree) {
    const file = target(tree);
    setVarLine(tree, file, "DARK_SYNTAX_COLORS", DARK);
    setVarLine(tree, file, "LIGHT_SYNTAX_COLORS", LIGHT);
    const missing = swapSnippets(tree, SNIPPETS, file);
    if (missing.length) throw new AnchorMissing(`${missing.length} diff-colour block(s) changed upstream: ${missing.map(([f]) => JSON.stringify(f.trim().split("\n")[0])).join(", ")}`);
  },
  assert(tree) {
    const t = tree.read(target(tree));
    if (!t.includes(`var DARK_SYNTAX_COLORS = ${DARK};`) || !t.includes(`var LIGHT_SYNTAX_COLORS = ${LIGHT};`)) throw new AnchorMissing("pastel syntax maps not applied");
    for (const [, to] of SNIPPETS) if (!t.includes(to)) throw new AnchorMissing(`diff colours not applied: ${JSON.stringify(to.trim().split("\n")[0])}`);
  },
};
