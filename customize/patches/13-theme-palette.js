// The pink-purple palette: every built-in theme's brand/accent colours, the mascot body
// (`meow_body`, which src/meow-mascot.js reads), message backgrounds and the dark theme's
// subagent colours. Keys are set by name inside each theme object, so new keys upstream
// adds keep their stock values and a re-ordered object still patches cleanly.
import { setObjectStrings, objectStringsDiffer, AnchorMissing } from "../../tools/fork/lib/patch.js";

export const PALETTE = {
  LIGHT_THEME_COLORS: {
    autoAccept: "rgb(140,70,230)",
    autoAcceptShimmer: "rgb(200,170,255)",
    skill: "rgb(140,70,230)",
    claude: "rgb(184,60,170)",
    claudeBlue_FOR_SYSTEM_SPINNER: "rgb(100,100,235)",
    permission: "rgb(110,95,230)",
    ide: "rgb(50,120,210)",
    promptBorder: "rgb(180,150,190)",
    promptBorderShimmer: "rgb(215,195,222)",
    text: "rgb(45,28,55)",
    inactive: "rgb(125,105,135)",
    inactiveShimmer: "rgb(165,148,175)",
    subtle: "rgb(205,190,212)",
    suggestion: "rgb(110,95,230)",
    background: "rgb(0,150,150)",
    merged: "rgb(140,70,230)",
    meow_body: "rgb(226,112,214)",
    selectionBg: "rgb(236,205,246)",
    bashMessageBackgroundColor: "rgb(252,236,248)",
    memoryBackgroundColor: "rgb(226,244,246)",
    rate_limit_fill: "rgb(190,70,175)",
    fastMode: "rgb(200,60,170)",
    fastModeShimmer: "rgb(235,130,215)",
    effortUltra: "rgb(140,70,230)",
    briefLabelYou: "rgb(50,110,220)",
    briefLabelClaude: "rgb(190,70,175)",
  },
  LIGHT_ANSI_THEME_COLORS: {
    claude: "ansi:magentaBright",
    claudeShimmer: "ansi:whiteBright",
    meow_body: "ansi:magentaBright",
  },
  DARK_ANSI_THEME_COLORS: {
    claude: "ansi:magentaBright",
    claudeShimmer: "ansi:whiteBright",
    meow_body: "ansi:magentaBright",
  },
  LIGHT_DALTONIZED_THEME_COLORS: {
    claude: "rgb(184,60,170)",
    claudeShimmer: "rgb(222,120,212)",
    meow_body: "rgb(226,112,214)",
  },
  DARK_THEME_COLORS: {
    autoAccept: "rgb(196,160,255)",
    autoAcceptShimmer: "rgb(226,206,255)",
    skill: "rgb(196,160,255)",
    claude: "rgb(226,112,214)",
    permission: "rgb(180,170,255)",
    ide: "rgb(125,185,255)",
    promptBorder: "rgb(138,112,152)",
    promptBorderShimmer: "rgb(196,168,210)",
    text: "rgb(250,244,252)",
    inactive: "rgb(168,156,180)",
    inactiveShimmer: "rgb(208,196,220)",
    subtle: "rgb(92,80,104)",
    suggestion: "rgb(190,180,255)",
    remember: "rgb(190,180,255)",
    background: "rgb(110,222,215)",
    merged: "rgb(196,160,255)",
    red_FOR_SUBAGENTS_ONLY: "rgb(255,128,150)",
    blue_FOR_SUBAGENTS_ONLY: "rgb(130,180,255)",
    green_FOR_SUBAGENTS_ONLY: "rgb(128,220,160)",
    yellow_FOR_SUBAGENTS_ONLY: "rgb(255,212,115)",
    purple_FOR_SUBAGENTS_ONLY: "rgb(196,160,255)",
    orange_FOR_SUBAGENTS_ONLY: "rgb(255,170,120)",
    pink_FOR_SUBAGENTS_ONLY: "rgb(255,140,205)",
    cyan_FOR_SUBAGENTS_ONLY: "rgb(115,215,235)",
    meow_body: "rgb(226,112,214)",
    userMessageBackground: "rgb(58,44,64)",
    userMessageBackgroundHover: "rgb(74,58,82)",
    composerSidebarBackground: "rgb(40,32,46)",
    selectionBg: "rgb(92,58,116)",
    bashMessageBackgroundColor: "rgb(72,48,70)",
    memoryBackgroundColor: "rgb(40,64,72)",
    rate_limit_fill: "rgb(226,112,214)",
    fastMode: "rgb(240,150,230)",
    fastModeShimmer: "rgb(255,205,245)",
    effortUltra: "rgb(196,160,255)",
    briefLabelYou: "rgb(140,190,255)",
    briefLabelClaude: "rgb(226,112,214)",
  },
  DARK_DALTONIZED_THEME_COLORS: {
    claude: "rgb(226,112,214)",
    claudeShimmer: "rgb(247,182,242)",
    meow_body: "rgb(226,112,214)",
  },
};

export default {
  id: "theme-palette",
  description: "pink-purple theme palette (all built-in themes) + meow_body mascot colour",
  apply(tree) {
    const gone = [];
    for (const [name, props] of Object.entries(PALETTE)) {
      const { missing } = setObjectStrings(tree, name, props);
      gone.push(...missing.map((k) => `${name}.${k}`));
    }
    // a dropped colour key is upstream retiring that UI, not a broken anchor: report, don't fail
    if (gone.length) console.log(`    theme-palette: upstream no longer has ${gone.join(", ")}`);
  },
  assert(tree) {
    for (const [name, props] of Object.entries(PALETTE)) {
      // keys upstream removed may be absent; every key still present must carry our value
      const wrong = objectStringsDiffer(tree, name, props);
      if (wrong.length) throw new AnchorMissing(`${name}: ${wrong.length} colour(s) not applied (${wrong.slice(0, 4).join(", ")})`);
    }
    if (!tree.read("ui/theme/terminal-colors.js").includes("meow_body:")) throw new AnchorMissing("meow_body theme key missing (mascot would render uncoloured)");
  },
};
