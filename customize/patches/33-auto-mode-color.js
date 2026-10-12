// "▶▶ auto mode on" in the footer: the brand pink (theme key `claude`) instead of
// upstream's warning yellow.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

const RE = /(indicator: "auto mode",\s*symbol: [\w$]+,\s*color: )"[\w]+"/;

export default {
  id: "auto-mode-color",
  description: "auto-mode indicator in brand pink",
  apply(tree) {
    const files = tree.grepFiles('indicator: "auto mode"').filter((f) => RE.test(tree.read(f)));
    if (!files.length) throw new AnchorMissing("auto permission-mode entry not found");
    for (const f of files) tree.write(f, tree.read(f).replace(RE, '$1"claude"'));
  },
  assert(tree) {
    const files = tree.grepFiles('indicator: "auto mode"');
    if (!files.some((f) => /indicator: "auto mode",\s*symbol: [\w$]+,\s*color: "claude"/.test(tree.read(f)))) throw new AnchorMissing("auto-mode colour not applied");
  },
};
