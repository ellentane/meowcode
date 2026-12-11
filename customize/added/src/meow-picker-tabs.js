// The /model picker's provider tabs (patch 89): which tab each picker row belongs to, which tabs
// the picker shows and what each is called, the rows of one tab, and where Tab and Shift+Tab go.
// Pure: a row is one of the picker's own option objects ({ value, label, ... }), read and never
// changed, and its provider is the registry's answer (foreignProviderOf) for its value. The
// state and the drawing live in meow-picker-tabs-ui.js.
// With no row of another provider there is one tab, and every answer here leaves the rows as
// upstream built them: the picker then looks and behaves as upstream's does.
import { foreignProviderOf, providerInfo } from "./meow-models.js";

// The tab of upstream's own rows: its models, its aliases, the default row, a model mix.
export const UPSTREAM_TAB = "upstream";

// Upstream's models carry their family's name, which the rebrand keeps only in front of a model's
// own ("<family> Opus 5.5" stays as written, a bare family name does not), so the tab takes the
// family from that form.
const UPSTREAM_LABEL = "Claude Opus".split(" ")[0];
// The other providers' tabs, in this order after upstream's; a provider not named here (the
// test provider) comes after them under its registry name.
const LABELS = { openai: "ChatGPT", google: "Gemini" };
const ORDER = Object.keys(LABELS);

// The tab a row belongs to: its provider's for a registry id or alias, else upstream's.
export function tabOfValue(value) {
  return (typeof value === "string" && foreignProviderOf(value)) || UPSTREAM_TAB;
}

export function tabLabel(tab) {
  if (tab === UPSTREAM_TAB) return UPSTREAM_LABEL;
  if (Object.hasOwn(LABELS, tab)) return LABELS[tab];
  try {
    return providerInfo(tab).name;
  } catch {
    return String(tab);
  }
}

// Per rows array (the picker builds it once per open, in a useMemo): each row's tab, the tabs,
// and each tab's rows once asked for, so a render with the same rows and tab gets the very
// same array back (upstream's memos and its list compare by identity).
const seen = new WeakMap();
function sorted(rows) {
  let hit = seen.get(rows);
  if (!hit) {
    const tabOfRow = rows.map((row) => tabOfValue(row?.value));
    const others = [...new Set(tabOfRow.filter((t) => t !== UPSTREAM_TAB))];
    const rank = (t) => (ORDER.includes(t) ? ORDER.indexOf(t) : ORDER.length + others.indexOf(t));
    const ids = [UPSTREAM_TAB, ...others.sort((a, b) => rank(a) - rank(b))];
    hit = { tabOfRow, tabs: ids.map((id) => ({ id, label: tabLabel(id) })), rows: new Map() };
    seen.set(rows, hit);
  }
  return hit;
}

// The tabs `rows` give, as [{ id, label }]: upstream's first and always, then each other provider
// that has a row (enabled or not), OpenAI's before Google's.
export function pickerTabs(rows) {
  return Array.isArray(rows) ? sorted(rows).tabs : [{ id: UPSTREAM_TAB, label: UPSTREAM_LABEL }];
}

// The rows of `tab`, in upstream's order. With one tab, `rows` itself.
export function rowsOfTab(rows, tab) {
  if (!Array.isArray(rows)) return rows;
  const hit = sorted(rows);
  if (hit.tabs.length < 2) return rows;
  if (!hit.rows.has(tab)) hit.rows.set(tab, rows.filter((_, i) => hit.tabOfRow[i] === tab));
  return hit.rows.get(tab);
}

// The tab the picker shows: the one chosen with Tab while it still has rows, else the tab of the
// session's current model (`currentValue`, the value of its row), else upstream's.
export function shownTab(tabs, chosen, currentValue) {
  const has = (id) => tabs.some((t) => t.id === id);
  if (chosen != null && has(chosen)) return chosen;
  const current = tabOfValue(currentValue);
  return has(current) ? current : UPSTREAM_TAB;
}

// What the picker draws for `rows`: { tabs, tab, rows }, the rows being the shown tab's.
export function pickerTabView(rows, chosen, currentValue) {
  const tabs = pickerTabs(rows);
  const tab = shownTab(tabs, chosen, currentValue);
  return { tabs, tab, rows: rowsOfTab(rows, tab) };
}

// The tab `delta` steps from `tab`, wrapping round.
export function stepTab(tabs, tab, delta) {
  if (!tabs.length) return tab;
  const at = Math.max(0, tabs.findIndex((t) => t.id === tab));
  return tabs[(((at + delta) % tabs.length) + tabs.length) % tabs.length].id;
}

// +1 for Tab, -1 for Shift+Tab, 0 for any other key (ctrl or meta with Tab included: ink keeps
// those for itself).
export function tabKeyStep(event) {
  if (event?.name !== "tab" || event.ctrl || event.meta) return 0;
  return event.shift ? -1 : 1;
}

// The tab a key event moves `view` to, or null when the event is not this picker's to take: no
// tabs to switch between, or not Tab or Shift+Tab. An event already marked handled counts too:
// upstream's list marks every Tab it sees handled (Tab toggles a typed-input row, and the picker
// has none), and the event reaches the picker's handler from the list.
export function pickerTabKey(view, event) {
  if (!view || view.tabs.length < 2) return null;
  const step = tabKeyStep(event);
  return step === 0 ? null : stepTab(view.tabs, view.tab, step);
}
