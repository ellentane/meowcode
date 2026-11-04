// The cat's mount in the session (patch 69 puts it with the live status rows). It draws nothing:
// in both renderers the renderer draws the cat (screen-view.js) with the runtime and the looks
// this component hands it. It tells the runtime what it knows: the terminal's size and cell,
// focus, reduced motion, and that the session's screen is drawn at all (while it is mounted). With
// a screen reader there is no cat. Anything that throws in it hides
// it for the session instead of reaching the session.

import { jsx } from "../vendor/react/jsx-runtime.js";
import { useEffect, ComponentExport, ReactExports } from "../vendor/react/react.js";
import { useIsScreenReaderEnabled, useIsFullscreen } from "../ink/renderer/renderer.js";
import { useResolvedTheme } from "../ui/theme/theme-provider.js";
import { usePrefersReducedMotion } from "../ui/hooks/flags/reduced-motion.js";
import { useTerminalSize } from "../ui/hooks/terminal/use-terminal-size.js";
import { useTerminalFocus, useTerminalFocusState } from "../ui/hooks/terminal/terminal-focus-clock.js";
import { getTerminalInfo } from "../ink/terminal/terminal-capabilities.js";
import { detectMascotStyle, restingPaint } from "../meow-mascot.js";
import { petSprite } from "./sprites.js";
import { palette } from "./neko.js";
import { emit } from "./senses.js";
import { useCatRuntime } from "./runtime.js";
import { setCatLook, setScreenRuntime, cellOf } from "./screen-view.js";

ReactExports();

const STYLE = detectMascotStyle();

// The text cat's effects in theme colours.
const EFFECT_COLOR = { "♥": "meow_body", "♪": "suggestion", "!": "warning", "?": "permission", z: "subtle" };

function Mount() {
  const hidden = useIsScreenReaderEnabled();
  const fullscreen = useIsFullscreen();
  const { columns, rows } = useTerminalSize();
  const reducedMotion = usePrefersReducedMotion();
  const focused = useTerminalFocus();
  const focusState = useTerminalFocusState(); // "unknown" until the terminal reports focus
  const theme = useResolvedTheme();
  const rt = useCatRuntime(!hidden); // with a screen reader there is no cat at all

  useEffect(() => {
    if (focused !== undefined) emit({ type: "focus", focused: focused !== false, known: focusState !== "unknown" });
  }, [focused, focusState]);
  // while this is mounted the session's screen is drawn: when it goes (the screen was handed to
  // another session) the window stops being one of the cat's rooms
  useEffect(() => rt?.mount?.(), [rt]);
  useEffect(() => {
    // the cell once the terminal has told it (the renderer tells the runtime when it changes)
    const cell = cellOf(getTerminalInfo().cellPixels);
    rt?.setScreen({ columns, rows, renderer: fullscreen ? "fullscreen" : "default", reducedMotion: Boolean(reducedMotion), ...(cell ? { cell } : {}) });
  }, [rt, columns, rows, fullscreen, reducedMotion]);

  // the renderer draws the cat (screen-view.js); it needs the runtime and the looks
  useEffect(() => {
    setScreenRuntime(rt);
    setCatLook({
      sprite: (pose, facing) => petSprite(pose, facing, STYLE),
      paint: restingPaint(theme),
      eyes: theme?.meow_background,
      yarn: theme?.meow_body,
      subtle: theme?.subtle,
      effects: Object.fromEntries(Object.entries(EFFECT_COLOR).map(([g, name]) => [g, theme?.[name]])),
      palette: palette(theme),
    });
  }, [rt, theme]);

  return null;
}

// Hides the cat for the rest of the session after a throw.
let Boundary = null;
function boundary() {
  if (!Boundary)
    Boundary = class MeowCatBoundary extends ComponentExport {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch() {}
      render() {
        return this.state.failed ? null : this.props.children;
      }
    };
  return Boundary;
}

export function MeowCat() {
  return jsx(boundary(), { children: jsx(Mount, {}) });
}

// The element patch 69 adds to the live status rows: one, made on first use, so their memo holds.
let element = null;
export function meowCat() {
  element ??= jsx(MeowCat, {});
  return element;
}
