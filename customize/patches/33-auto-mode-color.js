// Auto mode in the brand pink (theme key `claude`) instead of upstream's warning yellow, at every
// place it is shown: the footer indicator ("⏵⏵ auto mode on"), the mode list, and the "auto"
// labels in the /permissions help. Real warnings keep the yellow. Anchored by the visible text.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

const SITES = [
  // footer indicator
  { needle: 'indicator: "auto mode"', from: /(indicator: "auto mode",\s*symbol: [\w$]+,\s*color: )"(?!claude")\w+"/g, ok: /indicator: "auto mode",\s*symbol: [\w$]+,\s*color: "claude"/ },
  // mode list
  { needle: 'label: "auto mode on"', from: /(label: "auto mode on",\s*symbol: [\w$]+,\s*color: )"(?!claude")\w+"/g, ok: /label: "auto mode on",\s*symbol: [\w$]+,\s*color: "claude"/ },
  // "auto" labels in the permissions help
  { needle: 'children: "auto"', from: /(color: )"warning"(?=,\s*children: "auto")/g, ok: /color: "claude",\s*children: "auto"/ },
];

export default {
  id: "auto-mode-color",
  description: "auto mode in brand pink everywhere it is shown",
  apply(tree) {
    for (const { needle, from, ok } of SITES) {
      let hit = false;
      for (const f of tree.grepFiles(needle)) {
        const t = tree.read(f);
        if (ok.test(t)) hit = true;
        const next = t.replace(from, '$1"claude"');
        if (next !== t) { tree.write(f, next); hit = true; }
      }
      if (!hit) throw new AnchorMissing(`auto-mode colour site not found: ${needle}`);
    }
  },
  assert(tree) {
    for (const { needle, from, ok } of SITES) {
      const texts = tree.grepFiles(needle).map((f) => tree.read(f));
      if (!texts.some((t) => ok.test(t)) || texts.some((t) => new RegExp(from.source).test(t))) throw new AnchorMissing(`auto-mode colour not applied: ${needle}`);
    }
  },
};
