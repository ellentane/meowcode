// Upstream's self-updater downloads stock upstream builds over the `claude` link. It was held
// off only by the launcher's DISABLE_AUTOUPDATER environment variable, so running the binary any
// other way left it armed (it ran once, on 2026-10-07). Make its gate always answer "disabled":
// this fork updates through `bun fork update` (/update), never through upstream's channel.
// Anchored by the env-var literal the gate checks, not by its (carried) name.
import { functionContaining, AnchorMissing } from "../../tools/fork/lib/patch.js";

const NEEDLE = 'envVar: "DISABLE_AUTOUPDATER"';
const LINE = '\n  return { type: "env", envVar: "DISABLE_UPDATES" }; // meowcode: updates come from tools/fork\n';

export default {
  id: "no-upstream-updater",
  description: "upstream's self-updater is disabled in code",
  async apply(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    const text = tree.read(fn.file);
    if (text.slice(fn.bodyStart, fn.bodyStart + LINE.length) === LINE) return;
    tree.write(fn.file, text.slice(0, fn.bodyStart) + LINE + text.slice(fn.bodyStart));
  },
  async assert(tree) {
    const fn = await functionContaining(tree, NEEDLE);
    if (tree.read(fn.file).slice(fn.bodyStart, fn.bodyStart + LINE.length) !== LINE) throw new AnchorMissing(`${fn.file}:${fn.name}: update gate not short-circuited`);
  },
};
