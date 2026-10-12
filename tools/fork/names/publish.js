// Publish each module's final (collision-resolved) module-level names into its names file,
// computed exactly as apply.js will: importers read them to rename their imports. name.js
// does this as it goes; carry-only naming has no name.js, so this runs before apply.
//
//   DEMINIFY_SRC=<tree> DEMINIFY_WORK=<work> bun publish.js <module...>
import fs from "node:fs";
import path from "node:path";
import { SRC, WORK, readJSON } from "../../deminify/lib.js";
import { ModuleModel } from "../../deminify/model.js";
import { finalTopNames } from "../../deminify/plan.js";

const nfile = (mod) => path.join(WORK, "names", mod.replaceAll("/", "__") + ".json");
let n = 0;
for (const mod of process.argv.slice(2)) {
  const names = readJSON(nfile(mod), null);
  if (!names || !Object.keys(names.top ?? {}).length) continue;
  const model = new ModuleModel(fs.readFileSync(path.join(SRC, mod), "utf8"), mod);
  names.final = finalTopNames(model, names.top, names.carried ? new Set(names.carried) : null);
  fs.writeFileSync(nfile(mod), JSON.stringify(names));
  n++;
}
console.log(`publish: ${n} modules`);
