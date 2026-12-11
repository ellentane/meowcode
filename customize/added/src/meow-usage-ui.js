// The other providers' plan usage in /usage (patch 90): one section per provider signed in, under
// upstream's own usage, each a heading ("ChatGPT", "Plus plan") and a bar per window drawn as
// upstream draws its own (the title, a 50-cell bar with "<n>% used", and "Resets <when>" dim; one
// line of title and reset above a full-width bar when the pane is narrower than 62 columns).
// The data is meow-usage-providers.js's: ChatGPT's at once, Gemini's after its one quota call,
// made when the section mounts (the Usage tab is shown), through the proxy-aware transport that
// meow-provider-client.js installs at start-up (cli-startup imports it; importing it from here
// would load the provider seam from inside the settings dialog's import graph). With no other provider signed in,
// providerUsageSection gives null and the Usage tab is upstream's. Nothing here throws into a
// render.
import { jsx, jsxs } from "./vendor/react/jsx-runtime.js";
import { useEffect, useState } from "./vendor/react/react.js";
import { Box, Decorative, Text } from "./vendor/ink/renderer.js";
import { formatDate } from "./ink/ansi/ansi-sequences.js";
import { ProgressBar } from "./ui/components/status/progress-bar.js";
import { Subtitle } from "./ui/components/subtitle.js";
import { sectionHeading, usedLabel } from "./meow-usage-limits.js";
import { initialSections, providerSections, signedInProviders } from "./meow-usage-providers.js";

const WIDE = 62;
const BAR_WIDTH = 50;
const DOT = " \u00b7 ";

// Called in upstream's Usage tab with its reading width: the providers' sections, or null.
export function providerUsageSection(maxWidth) {
  let any = false;
  try { any = signedInProviders().length > 0; } catch {}
  return any ? jsx(ProviderUsage, { maxWidth }) : null;
}

function startSections() {
  try { return initialSections(); } catch { return []; }
}

export function ProviderUsage({ maxWidth }) {
  const [sections, setSections] = useState(startSections);
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => providerSections()).then((next) => { if (live) setSections(next); }, () => {});
    return () => { live = false; };
  }, []);
  return jsxs(Box, {
    flexDirection: "column",
    gap: 1,
    flexShrink: 0,
    children: sections.map((section) => jsx(UsageSection, { section, maxWidth }, section.provider)),
  });
}

export function UsageSection({ section, maxWidth }) {
  const heading = sectionHeading(section);
  const head = jsxs(Text, { children: [
    jsx(Text, { bold: true, color: "meow_body", children: heading.title }),
    heading.plan ? jsx(Text, { dimColor: true, children: `${DOT}${heading.plan}` }) : null,
  ] });
  const rows = [head];
  if (section.loading) rows.push(jsx(Text, { dimColor: true, children: `Loading ${section.title} usage\u2026` }, "loading"));
  else if (section.error) rows.push(jsx(Text, { dimColor: true, children: section.error }, "error"));
  else {
    for (const bar of section.bars) rows.push(jsx(UsageBar, { bar, maxWidth }, bar.title));
    for (const note of section.notes) rows.push(jsx(Text, { dimColor: true, children: note }, note));
  }
  return jsx(Box, { flexDirection: "column", flexShrink: 0, gap: section.bars.length && !section.error && !section.loading ? 1 : 0, children: rows });
}

// "Resets <when>" as upstream words it (its own formatDate: the time, and the date when the
// window is a week), or "Reset <when>" for a window whose reset has passed since the numbers.
export function resetLine(bar) {
  if (!bar.resetsAt) return null;
  let when;
  try { when = formatDate(bar.resetsAt, true, true, bar.weekly); } catch { return null; }
  return bar.reset ? `Reset ${when}; nothing reported since` : `Resets ${when}`;
}

export function UsageBar({ bar, maxWidth }) {
  const ratio = bar.utilization / 100;
  const label = usedLabel(bar.utilization);
  const reset = resetLine(bar);
  const progress = (width) => jsx(Decorative, { children: jsx(ProgressBar, { ratio, width, variant: "block", fillColor: "rate_limit_fill", emptyColor: "rate_limit_empty" }) });
  if (maxWidth >= WIDE) {
    return jsxs(Box, { flexDirection: "column", flexShrink: 0, children: [
      jsx(Subtitle, { children: bar.title }),
      jsxs(Box, { flexDirection: "row", gap: 1, children: [progress(BAR_WIDTH), jsx(Text, { children: label })] }),
      reset ? jsx(Text, { dimColor: true, children: reset }) : null,
    ] });
  }
  return jsxs(Box, { flexDirection: "column", flexShrink: 0, children: [
    jsxs(Text, { children: [jsx(Text, { bold: true, children: bar.title }), reset ? jsxs(Text, { dimColor: true, children: [DOT, reset] }) : null] }),
    progress(Math.max(1, maxWidth)),
    jsx(Text, { children: label }),
  ] });
}
