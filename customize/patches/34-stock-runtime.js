// Upstream's binary runs on its own Bun build, which doubles as ripgrep, bfs, ugrep and the
// sandbox's apply-seccomp helper: the code re-runs its own executable under those names
// (`ARGV0=rg <binary> ...`). The fork compiles with stock Bun, where every such call just starts
// Meowcode again: the Bash tool's `find` and `grep` (shadowed by functions that do this) and
// every internal ripgrep search printed the version, and Glob and Grep, which that build drops
// in favour of the shadowed commands, were missing. Here the code takes the paths upstream uses
// when it doesn't run on its own build: Glob and Grep come back, find/grep and rg are the
// system's, and the sandbox looks for an installed apply-seccomp. Anchored by the literals next
// to each self-invocation, never by (carried) binding names.
import { functionContaining, replaceFunction, AnchorMissing } from "../../tools/fork/lib/patch.js";

const OFF = "/* meowcode: stock Bun has no built-in tools */";

// guards to flip inside one function: [needle, guard regex, replacement, applied regex]
const GUARDS = [
  // ripgrep: the "embedded" config (process.execPath as rg) is never chosen; the system rg is
  ['mode: "embedded"', /if \([\w$]+\(\)\) \{(\s*let [\w$]+ = \{\s*mode: "embedded")/, `if (false ${OFF}) {$1`, /if \(false \/\* meowcode[^*]*\*\/\) \{\s*let [\w$]+ = \{\s*mode: "embedded"/],
  // sandbox: no embedded apply-seccomp helper (the code then looks for an installed one)
  ['argv0: "apply-seccomp"', /if \(![\w$]+\(\)\) \{(\s*return;)/, `if (true ${OFF}) {$1`, /if \(true \/\* meowcode[^*]*\*\/\) \{\s*return;/],
  ["embedded apply-seccomp helper", /if \(![\w$]+\(\)\) \{(\s*return;)/, `if (true ${OFF}) {$1`, /if \(true \/\* meowcode[^*]*\*\/\) \{\s*return;/],
];

// Glob/Grep vs. shadowed find/grep: one flag function, found through the "bfs" wrapper's guard
const SHADOW_NEEDLE = '"find", "bfs"';
const FLAG_BODY = `return false; ${OFF}`;

async function flagName(tree) {
  const fn = await functionContaining(tree, SHADOW_NEEDLE);
  const body = tree.read(fn.file).slice(fn.bodyStart, fn.bodyEnd);
  const m = /^\s*if \(!([\w$]+)\(\)\) \{\s*return null;/.exec(body);
  if (!m) throw new AnchorMissing(`${fn.file}:${fn.name}: no search-tools guard before the find/grep wrappers`);
  const files = tree.grepFiles(`function ${m[1]}() {`);
  if (files.length !== 1) throw new AnchorMissing(`search-tools flag ${m[1]} declared in ${files.length} files`);
  return { name: m[1], file: files[0] };
}

const flagSource = (name) => `function ${name}() {\n  ${FLAG_BODY}\n}`;

export default {
  id: "stock-runtime",
  description: "no self-invocation as rg/bfs/ugrep/apply-seccomp; Glob and Grep are back",
  async apply(tree) {
    // locate every guard first, then edit each file back to front: one parse per file
    const edits = [];
    for (const [needle, from, to, done] of GUARDS) {
      const fn = await functionContaining(tree, needle);
      const body = tree.read(fn.file).slice(fn.bodyStart, fn.bodyEnd);
      if (done.test(body)) continue;
      if (!from.test(body)) throw new AnchorMissing(`${fn.file}:${fn.name}: guard before ${needle} not found`);
      edits.push({ ...fn, body: body.replace(from, to) });
    }
    for (const e of edits.sort((a, b) => b.bodyStart - a.bodyStart)) {
      const text = tree.read(e.file);
      tree.write(e.file, text.slice(0, e.bodyStart) + e.body + text.slice(e.bodyEnd));
    }
    const flag = await flagName(tree);
    const text = tree.read(flag.file);
    if (!text.includes(flagSource(flag.name))) tree.write(flag.file, replaceFunction(text, flag.name, `function ${flag.name}()`, FLAG_BODY));
  },
  async assert(tree) {
    for (const [needle, , , done] of GUARDS) {
      const fn = await functionContaining(tree, needle);
      if (!done.test(tree.read(fn.file).slice(fn.bodyStart, fn.bodyEnd))) throw new AnchorMissing(`${fn.file}:${fn.name}: still runs itself (${needle})`);
    }
    const flag = await flagName(tree);
    if (!tree.read(flag.file).includes(flagSource(flag.name))) throw new AnchorMissing(`${flag.file}: ${flag.name} still shadows find/grep`);
  },
};
