// The pink-purple palette: every built-in theme's brand/accent colours, the mascot body
// (`meow_body`, which src/meow-mascot.js reads), message backgrounds and the dark theme's
// subagent colours. Keys are set by name inside each theme object, so new keys upstream
// adds keep their stock values and a re-ordered object still patches cleanly.
import { setObjectStrings, objectStringsDiffer, fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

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
    // folded in from the old learned rebrand map
    bashBorder: "rgb(225,40,140)",
    claudeShimmer: "rgb(222,120,212)",
    claudeBlueShimmer_FOR_SYSTEM_SPINNER: "rgb(140,140,255)",
    permissionShimmer: "rgb(160,150,255)",
    planMode: "rgb(0,135,120)",
    remember: "rgb(110,95,230)",
    success: "rgb(25,140,90)",
    error: "rgb(205,40,110)",
    warning: "rgb(175,115,0)",
    warningShimmer: "rgb(215,165,60)",
    diffAdded: "rgb(200,240,218)",
    diffRemoved: "rgb(255,212,230)",
    diffAddedDimmed: "rgb(225,245,234)",
    diffRemovedDimmed: "rgb(255,230,240)",
    diffAddedWord: "rgb(140,222,180)",
    diffRemovedWord: "rgb(255,165,205)",
    rate_limit_empty: "rgb(240,210,236)",
    composerSidebarBackground: "rgb(248,240,248)",
    userMessageBackgroundHover: "rgb(253,245,252)",
    userMessageBackground: "rgb(250,236,248)",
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
    // folded in from the old learned rebrand map
    rate_limit_empty: "rgb(84,62,92)",
    diffRemovedWord: "rgb(150,58,104)",
    diffAddedWord: "rgb(44,128,98)",
    diffRemovedDimmed: "rgb(82,56,72)",
    diffAddedDimmed: "rgb(50,72,66)",
    diffRemoved: "rgb(90,34,62)",
    diffAdded: "rgb(26,72,58)",
    warningShimmer: "rgb(255,232,170)",
    warning: "rgb(255,208,115)",
    error: "rgb(255,122,155)",
    success: "rgb(125,222,165)",
    planMode: "rgb(110,215,190)",
    permissionShimmer: "rgb(218,210,255)",
    claudeBlueShimmer_FOR_SYSTEM_SPINNER: "rgb(200,206,255)",
    claudeBlue_FOR_SYSTEM_SPINNER: "rgb(160,170,255)",
    claudeShimmer: "rgb(247,182,242)",
    bashBorder: "rgb(255,135,200)",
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
    if (!tree.read(fileWith(tree, "LIGHT_THEME_COLORS = {", "ui/theme/terminal-colors.js")).includes("meow_body:")) throw new AnchorMissing("meow_body theme key missing (mascot would render uncoloured)");
  },
};
