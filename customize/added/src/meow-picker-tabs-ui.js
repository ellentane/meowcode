// The /model picker's provider tabs in the picker itself (patch 89): the tab state, the rows the
// picker lists, Tab and Shift+Tab, and the strip under the heading with its prompt hint. Which
// rows go in which tab is meow-picker-tabs.js's; this module holds the React state and draws.
// Only the standalone /model dialog gets tabs, and only when another provider has rows: anywhere
// else (the picker inside another dialog, no other provider signed in) the hook hands upstream's
// rows back untouched, takes no key and draws nothing. Nothing here throws into a render.
import { jsx } from "./vendor/react/jsx-runtime.js";
import { useState } from "./vendor/react/react.js";
import { Box, Text } from "./vendor/ink/renderer.js";
import { chalkInstance } from "./vendor/chalk/chalk.js";
import { ColorizedText } from "./ui/components/colorized-text.js";
import { useDeclarePromptHints } from "./ui/components/use-declare-prompt-hints.js";
import { pickerTabKey, pickerTabView } from "./meow-picker-tabs.js";

// The prompt hint, in upstream's own form for a key with no action ("Tab to switch provider").
export const TAB_HINTS = Object.freeze([Object.freeze({ on: "tab", hint: "switch provider" })]);
// The colour a selected tab is drawn in, as upstream's own tab headers draw theirs.
const TAB_COLOR = "suggestion";

// Called in the picker right after its rows are built (`rows`, its option objects), with the
// value of the session's current model's row and whether the picker is the /model dialog.
// Gives { rows, onKeyDown, strip }: the rows to list (the shown tab's), the picker's key handler
// (true when it took the key), and the strip to draw under the heading (null for none).
export function usePickerTabs(rows, currentValue, standalone) {
  const [chosen, setChosen] = useState(null);
  let view = null;
  if (standalone === true) {
    try {
      const v = pickerTabView(rows, chosen, currentValue);
      if (v.tabs.length > 1) view = v;
    } catch {}
  }
  return {
    rows: view ? view.rows : rows,
    onKeyDown(event) {
      let next = null;
      try {
        next = pickerTabKey(view, event);
      } catch {}
      if (next === null) return false;
      event.preventDefault();
      setChosen(next);
      return true;
    },
    strip: view ? jsx(PickerTabStrip, { view }) : null,
  };
}

// One label per tab, the shown one as upstream draws a selected tab header: on the theme's
// colour, or inverse where there is no colour.
export function PickerTabStrip({ view }) {
  useDeclarePromptHints(TAB_HINTS);
  const plain = chalkInstance.level === 0;
  return jsx(Box, {
    flexDirection: "row",
    columnGap: 1,
    children: view.tabs.map(({ id, label }) => {
      if (id !== view.tab) return jsx(Text, { children: ` ${label} ` }, id);
      if (plain) return jsx(Text, { inverse: true, bold: true, children: ` ${label} ` }, id);
      return jsx(ColorizedText, { color: TAB_COLOR, bold: true, padded: true, children: label }, id);
    }),
  });
}
