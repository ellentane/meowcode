// The "Resume this session with:" hint names the program meowcode. From 2.1.330 upstream builds the
// hint's launcher from a bare "claude" literal (or `${env} claude` with an env assignment) and adds
// " --resume <id>" to it later, so the rebrand's launcher rule, which renames `claude --resume ...`
// inside one string and leaves a bare "claude" alone as a program name, never sees it. Anchored on
// the launcher's own statement in the module that builds the hint's `--resume${...}` commands, by
// its shape, not by carried binding names.
import { AnchorMissing } from "../../tools/fork/lib/patch.js";

// `let <c> = <env> === undefined ? "claude" : `${<env>} claude`;`
const LAUNCHER_RE = /^( *)let ([\w$]+) = ([\w$]+) === undefined \? "claude" : `\$\{\3\} claude`;$/m;
const DONE_RE = /^ *let [\w$]+ = ([\w$]+) === undefined \? "meowcode" : `\$\{\1\} meowcode`;$/m;
const NEEDLE = " --resume${";

const builders = (tree) => tree.grepFiles(NEEDLE);

export default {
  id: "resume-hint-launcher",
  description: "the resume hint names meowcode, not the upstream launcher",
  async apply(tree) {
    const hits = builders(tree).filter((f) => LAUNCHER_RE.test(tree.read(f)) || DONE_RE.test(tree.read(f)));
    if (hits.length !== 1) throw new AnchorMissing(`${hits.length} modules build the resume hint from a "claude" launcher (let c = env === undefined ? "claude" : \`\${env} claude\`), not one`);
    const [file] = hits;
    const text = tree.read(file);
    if (DONE_RE.test(text)) return;
    tree.write(file, text.replace(LAUNCHER_RE, (m, i, c, env) => `${i}let ${c} = ${env} === undefined ? "meowcode" : \`\${${env}} meowcode\`;`));
  },
  async assert(tree) {
    const files = builders(tree);
    if (!files.some((f) => DONE_RE.test(tree.read(f)))) throw new AnchorMissing("the resume hint's launcher is not meowcode");
    const left = files.filter((f) => LAUNCHER_RE.test(tree.read(f)));
    if (left.length) throw new AnchorMissing(`${left.join(", ")}: the resume hint still names claude`);
  },
};
