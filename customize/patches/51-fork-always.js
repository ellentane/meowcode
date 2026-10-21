// Fork is always available. Upstream turns a fork subagent on by default for interactive
// sessions, but a non-interactive one (-p, the SDK) needs CLAUDE_CODE_FORK_SUBAGENT to be true
// unless a rollout flag (tengu_federated_ullman) happens to be off. That one check goes, so
// the function says "enabled" unless CLAUDE_CODE_FORK_SUBAGENT is explicitly "0" or "false"
// (upstream's own `=== false` check, kept) or one of the other off switches applies, which stay:
// coordinator mode, the jail setting that disables fork, and a source already decided.
// Anchored on the flag's name and the shape of the check.
import { fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

const CHECK_RE = /  if \(\w+\.CLAUDE_CODE_FORK_SUBAGENT !== true && isNonInteractive\(\) && getPinnedFeatureValue\(\w+, false\)\) \{\s*return "disabled";\s*\}\n/;
const MARK = "// meowcode: fork needs no env flag, also when non-interactive\n";

const target = (tree) => fileWith(tree, "CLAUDE_CODE_FORK_SUBAGENT === false", "meowcode-engine.js");

export default {
  id: "fork-always",
  description: "fork subagents are available unless CLAUDE_CODE_FORK_SUBAGENT is 0 or false",
  async apply(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (text.includes(MARK)) return;
    if (!CHECK_RE.test(text)) throw new AnchorMissing(`${file}: the non-interactive check in resolveForkSubagentEnabledSource`);
    tree.write(file, text.replace(CHECK_RE, "  " + MARK));
  },
  async assert(tree) {
    const file = tree.grepFiles(MARK.trim()).at(0);
    if (!file) throw new AnchorMissing("the fork availability edit is missing");
    const text = tree.read(file);
    if (CHECK_RE.test(text)) throw new AnchorMissing(`${file}: the non-interactive fork check is still there`);
    if (!/\.CLAUDE_CODE_FORK_SUBAGENT === false\) \{\s*return "disabled";/.test(text)) throw new AnchorMissing(`${file}: the explicit-off check is gone`);
  },
};
