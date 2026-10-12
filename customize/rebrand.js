// Declarative, string-safe rebrand rules, replayed on each release.
//
// Four tiers, applied in this order by apply.js:
//
//   HEADER   — whole-line removals in each module's leading comment block.
//   PHRASES  — literal substring swaps. Every phrase contains a space, dot or apostrophe,
//              so it can only land inside a string/template/comment, never an identifier
//              (those can't hold one). Fast, no parsing.
//   WORDS    — single-word swaps ("Claude", "Anthropic", the `claude` launcher in command
//              hints). A bare word *can* be an identifier, so these run only inside string,
//              template and JSX-text tokens and comments (via the parser), with lookarounds
//              for the exceptions the fork keeps on purpose (model names, header tokens,
//              functional path/ID literals).
//   RENAMES  — whole-tree identifier renames (the clawd mascot -> meow). Internal names only:
//              every occurrence moves together, so imports and property reads stay consistent.
//
// Model product names stay (they are real product names, not our branding):
//   Claude Opus / Sonnet / Haiku / Fable / Mythos / Claude <version>
// Lowercase hostnames, env vars and header tokens stay by construction.

export const HEADER = [
  // upstream's per-file copyright/legal line (and the blank line after it)
  /^\/\/ \(c\) Anthropic PBC\. All rights reserved\.[^\n]*\n(?:\n)?/m,
];

export const PHRASES = [
  ["Claude Code", "Meowcode"],
  ["Claude in Chrome", "Meow in Chrome"],
  ["Claude Tag", "Meow Tag"],
  ["Claude Desktop", "Meow Desktop"],
  ["Claude Agent", "Meow Agent"],
  ["Claude Design", "Meow Design"],
  ["Claude Git", "Meow Git"],
  ["Claude Max", "Meow Max"],
  ["Anthropic's", "Meow's"],
  ["Anthropic’s", "Meow’s"], // curly apostrophe
  ["Anthropic\\u2019s", "Meow\\u2019s"], // escaped curly apostrophe (as the minifier emits it)
  ["Claude\\u2019s", "Meow\\u2019s"],
  ["claude auth login", "meowcode auth login"],
  ["Claude.ai", "Meow"],
];

// Model names that follow "Claude" and keep it (product names, not our brand).
const MODEL = String.raw`(?:Opus|Sonnet|Haiku|Fable|Mythos|Instant|\d)`;

// { word, re, to }. Patterns run with the "g" flag on token text only.
// A token whose whole text is exactly the word (e.g. the path segment "Claude" in
// AppData/Roaming/Claude, or groupLabel: "Anthropic") is a functional value and is skipped.
export const WORDS = [
  // "Claude" the assistant/product -> "Meow". Not: model names ("Claude Opus 4", "Claude 5
  // family"), header/ID fragments ("X-Claude-Code-…", "Meow/Claude"), possessive handled above.
  { word: "Claude", re: new RegExp(String.raw`(?<![\w$./@\-])Claude(?![\w$\-])(?! ${MODEL})`, "g"), to: "Meow" },
  // "Anthropic" the company -> "Meow". Not: header tokens ("X-Anthropic-Client"), dotted IDs
  // ("Anthropic.Meowcode" winget id).
  { word: "Anthropic", re: /(?<![\w$./@\-])Anthropic(?![\w$])(?![.\-][A-Z])/g, to: "Meow" },
  // the launcher in command hints: `claude --resume …`, "Run claude doctor", `claude ${verb}`,
  // "| claude -p". Not: ~/.claude, claude.ai, claude-* model ids, CLAUDE_*, claude_code,
  // the bare literal "claude" (program/process names), or "claude code" prose.
  { word: "claude", re: /(?<=^|[\s`"'(|>])claude(?=(?: (?!code\b)(?:--?|\$\{|\/|<|\[|[a-z]|$))|\\?`)/g, to: "meowcode" },
];

// Whole-tree identifier/key renames: [from, to], case-sensitive substrings.
export const RENAMES = [
  ["clawd", "meow"],
  ["Clawd", "Meow"],
  ["CLAWD", "MEOW"],
];

// After applying, none of these may remain. PHRASE and RENAME terms are checked across the
// whole tree; WORDS are checked inside string/comment tokens with the same exceptions.
export const FORBIDDEN = [...PHRASES.map(([from]) => from), ...RENAMES.map(([from]) => from)];
