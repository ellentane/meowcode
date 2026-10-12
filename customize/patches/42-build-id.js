// `--version` names the exact fork build: "2.1.296 (Meowcode 3c4ea43c)". The id is a global
// the build stage defines (bun build --define MEOWCODE_BUILD_ID='"<id>"'); run from source it
// is undefined and the banner reads "2.1.296 (Meowcode)". /update compares it to the installed
// build to tell a stale session from a current one.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

const FILE = "cli";
const FROM = "} (Meowcode)${";
const TO = '} (Meowcode${typeof MEOWCODE_BUILD_ID === "string" ? " " + MEOWCODE_BUILD_ID : ""})${';

export default {
  id: "build-id",
  description: "--version names the fork build",
  apply(tree) {
    const text = tree.read(FILE);
    if (text.includes(TO)) return;
    if (!text.includes(FROM)) throw new AnchorMissing(`${FILE}: version banner "(Meowcode)" not found`);
    tree.write(FILE, text.replace(FROM, TO));
  },
  assert(tree) {
    if (!tree.read(FILE).includes(TO)) throw new AnchorMissing(`${FILE}: build id not in the version banner`);
  },
};
