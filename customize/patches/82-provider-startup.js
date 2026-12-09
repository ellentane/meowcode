// Provider start-up (Plan 1b Task 7, controller ruling 43): once upstream has decided whether the
// session is interactive, the provider seam is told, so an interactive session lists a stale
// account model cache and a -p run lists nothing. Upstream decides in initializeClientState,
// from the launch's interactivity and the command line, and records it with a one-argument call
// on the negated decision (`<record>(!<nonInteractive>);`, or from 2.1.337 through a local,
// `let <interactive> = !<nonInteractive>; <record>(<interactive>);`); upstream's isNonInteractive()
// answers true until then, which is why the seam cannot ask at import.
//   decided   startUpDecided(!<nonInteractive>) right after that record call
// One inserted line ending `// meowcode: provider-startup decided`, anchored by the shape of the
// decision statement; both names in it are read from that shape. It never asks for a token or
// refreshes one (controller ruling 14).
import { AnchorMissing, ensureImport, fileWith, specifier } from "../../tools/fork/lib/patch.js";

const ID = "provider-startup";
const MARK = `// meowcode: ${ID} decided`;
const NEEDLE = '.kind === "non-interactive" || ';

// `let <decided> = <interactivity>.kind === "non-interactive" || <argsCheck>(<args>);`
const DECISION_RE = /^( *)let ([\w$]+) = [\w$]+\.kind === "non-interactive" \|\| [\w$]+\([\w$]+\);$/m;

// The decision, the record call after it and the line to insert.
function shapeOf(tree) {
  const file = fileWith(tree, NEEDLE, "app/startup/cli-startup.js");
  const text = tree.read(file);
  const decision = DECISION_RE.exec(text);
  if (!decision) throw new AnchorMissing(`${file}: no \`let <x> = <interactivity>.kind === "non-interactive" || <check>(<args>);\` statement`);
  const [, indent, name] = decision;
  const after = text.slice(decision.index + decision[0].length);
  // the first statement of the form `<record>(!<decided>);` at the same indent, before the function
  // ends, or `let <i> = !<decided>;` and `<record>(<i>);` right after it
  const n = name.replace(/\$/g, "\\$");
  const record = new RegExp(`^${indent}(?:let ([\\w$]+) = !${n};\\n${indent}[\\w$]+\\(\\1\\)|[\\w$]+\\(!${n}\\));$`, "m").exec(after);
  const end = after.search(new RegExp(`^${indent.slice(2)}\\}$`, "m"));
  if (!record || (end >= 0 && record.index > end)) throw new AnchorMissing(`${file}: the interactivity decision is no longer recorded with \`<record>(!${name});\` in the same function`);
  const at = decision.index + decision[0].length + record.index + record[0].length;
  const line = `startUpDecided(!${name}); ${MARK}`;
  return { file, at, indent, line, import: `import { startUpDecided } from "${specifier(file, "meow-provider-client.js")}";` };
}

export default {
  id: ID,
  description: "the provider seam hears whether the session is interactive, once upstream has decided",
  async apply(tree) {
    const shape = shapeOf(tree);
    const text = tree.read(shape.file);
    if (!text.includes(MARK)) tree.write(shape.file, text.slice(0, shape.at) + `\n${shape.indent}${shape.line}` + text.slice(shape.at));
    ensureImport(tree, shape.file, shape.import);
  },
  async assert(tree) {
    const shape = shapeOf(tree);
    const text = tree.read(shape.file);
    const marks = text.split(MARK).length - 1;
    if (marks !== 1) throw new AnchorMissing(`${shape.file}: the provider start-up line occurs ${marks} times, not once`);
    if (!text.startsWith(`\n${shape.indent}${shape.line}\n`, shape.at))
      throw new AnchorMissing(`${shape.file}: the provider start-up line is not right after the interactivity record call, or no longer reads ${JSON.stringify(shape.line)}`);
    if (!text.includes(`\n${shape.import}\n`) && !text.startsWith(`${shape.import}\n`)) throw new AnchorMissing(`${shape.file}: missing ${shape.import}`);
  },
};
