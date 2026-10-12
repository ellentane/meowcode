// Prompt-cache requests 400 whenever a system block carries
// cache_control.scope "global" after narrower content. Tool definitions render
// before system blocks, so a "global" system block is never a true prefix when
// tools are present -- and upstream only skips it for MCP tools, not builtin
// ones. Never emit the global scope; ephemeral caching and TTL are untouched.
// Anchored by the helper's function name plus the spread shape (whitespace
// tolerant, so deminify reformats don't break it). If upstream ever makes
// global scope prefix-safe, retire this patch and let theirs through.
//
// NOTE: overlay lib's replaceFunction() cannot be used here -- it takes the
// first "{" after the function name, which lands on a destructured parameter
// ({\n scope,\n ttl\n} = {}) instead of the body brace, and mangles the file.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

const NAME = "createEphemeralCacheControl";
// the ",\n    ...(scope === \"global\" && {\n      scope\n    })" spread,
// tolerant to indentation and line breaks
const SPREAD = /,?\s*\.\.\.\(\s*scope\s*===\s*"global"\s*&&\s*\{\s*scope\s*\}\)/;

export default {
  id: "cache-scope",
  description: 'never emit cache_control global scope (400 when tools present)',
  apply(tree) {
    const files = tree.grepFiles(`function ${NAME}(`);
    if (files.length === 0) throw new AnchorMissing(`function ${NAME} not found`);
    let fixed = 0;
    for (const f of files) {
      const text = tree.read(f);
      if (!SPREAD.test(text)) continue;
      tree.write(f, text.replace(SPREAD, ""));
      fixed++;
    }
    // nothing to strip: fine if it is already gone (re-applying to a patched tree), but a
    // helper that no longer mentions scope at all means upstream restructured it
    if (fixed === 0 && !files.some((f) => tree.read(f).includes("scope"))) throw new AnchorMissing(`${NAME}: global-scope spread not found`);
  },
  assert(tree) {
    const files = tree.grepFiles(`function ${NAME}(`);
    if (files.length === 0) throw new AnchorMissing(`function ${NAME} not found`);
    for (const f of files) {
      if (SPREAD.test(tree.read(f)))
        throw new AnchorMissing(`${f}: global-scope spread still present`);
    }
  },
};
