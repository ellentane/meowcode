// Five /config entries, right after "Dynamic workflow size" and built
// the same way (an enum row, saved to the global config, the row's value re-read on each draw):
//   Subagent max model            off / haiku / sonnet / opus / fable      subagentMaxModel
//   Subagent max effort           off / low / medium / high / xhigh        subagentMaxEffort
//   Subagent prompt check         on / warn only / off                     subagentPromptCheck
//   Self-routing (experimental)   off / on                                 subagentSelfRouting
//   Cat                           off / calm / adaptive / lively           meowCat
// The rows are not behind the workflow switches the size row sits behind: they govern every
// subagent. The values are read by customize/added/src/meow-subagent-settings.js (the cat's by
// meow-pet/settings.js, which the living cat reads on every heartbeat). The names the
// size row uses for saving, updating the open dialog and the change log are read from its code.
import { specifier, ensureImport, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";

const ANCHOR = '"Dynamic workflow size"';
const LABELS = ["Subagent max model", "Subagent max effort", "Subagent prompt check", "Self-routing (experimental)", "Cat"];
const MARK = "// meowcode: subagent config";

// the size row, to its closing `}] : []), `: no other row's `id:` in between, and exactly one
// `type: "enum"` and one `onChange(` in it (checked where it is used), so the match can't run on
// into the rows after it
const ROW_RE = /id: "workflowSizeGuideline",\s*label: "Dynamic workflow size",(?:(?!\bid: ")[\s\S])*?\}\] : \[\]\), /;
const oneRow = (row) => (row.match(/type: "enum"/g) ?? []).length === 1 && (row.match(/\bonChange\(/g) ?? []).length === 1;
const SAVE_RE = /(\w+)\(config => \{\s*if \(config\.workflowSizeGuideline === /;
const UPDATE_RE = /(\w+)\(settings => \(\{\s*\.\.\.settings,\s*workflowSizeGuideline: /;
const LOG_RE = /(\w+)\.record\("workflowSizeGuideline", /;

// the literal also sits in the option list and the search index: the file is the one holding the row
function target(tree) {
  const hits = tree.grepFiles(ANCHOR).filter((f) => ROW_RE.test(tree.read(f)));
  if (hits.length !== 1) throw new AnchorMissing(`${hits.length} files hold the "Dynamic workflow size" row${hits.length ? `: ${hits.join(", ")}` : ""}`);
  return hits[0];
}
const importOf = (file) => `import { readSubagentSettings } from "${specifier(file, "meow-subagent-settings.js")}";`;
const catImportOf = (file) => `import { readCatSetting } from "${specifier(file, "meow-pet/settings.js")}";`;

// one enum row. `shown` maps a stored value to its option label, `stored` the other way.
function row({ id, label, key, options, shownExpr, storedExpr, save, update, log }) {
  return `{
    id: ${JSON.stringify(id)},
    label: ${JSON.stringify(label)},
    value: ${shownExpr},
    options: ${JSON.stringify(options)},
    type: "enum",
    onChange(choice) {
      let stored = ${storedExpr};
      ${save}(config => {
        if ((config.${key} ?? null) === stored) {
          return config;
        }
        return {
          ...config,
          ${key}: stored
        };
      });
      ${update}(settings => ({
        ...settings,
        ${key}: stored
      }));
      ${log}.record(${JSON.stringify(id)}, String(choice));
    }
  }`;
}

function rows(save, update, log) {
  const common = { save, update, log };
  return [
    row({ ...common, id: "subagentMaxModel", label: LABELS[0], key: "subagentMaxModel", options: ["off", "haiku", "sonnet", "opus", "fable"],
      shownExpr: `readSubagentSettings().maxModel ?? "off"`, storedExpr: `choice === "off" ? null : choice` }),
    row({ ...common, id: "subagentMaxEffort", label: LABELS[1], key: "subagentMaxEffort", options: ["off", "low", "medium", "high", "xhigh"],
      shownExpr: `readSubagentSettings().maxEffort ?? "off"`, storedExpr: `choice === "off" ? null : choice` }),
    row({ ...common, id: "subagentPromptCheck", label: LABELS[2], key: "subagentPromptCheck", options: ["on", "warn only", "off"],
      shownExpr: `readSubagentSettings().promptCheck === "warn" ? "warn only" : readSubagentSettings().promptCheck`, storedExpr: `choice === "warn only" ? "warn" : choice` }),
    row({ ...common, id: "subagentSelfRouting", label: LABELS[3], key: "subagentSelfRouting", options: ["off", "on"],
      shownExpr: `readSubagentSettings().selfRouting ? "on" : "off"`, storedExpr: `choice === "on"` }),
    row({ ...common, id: "meowCat", label: LABELS[4], key: "meowCat", options: ["off", "calm", "adaptive", "lively"],
      shownExpr: `readCatSetting()`, storedExpr: `choice` }),
  ].join(", ");
}

export default {
  id: "subagent-config",
  description: "/config entries for the subagent model and effort caps, the prompt check and self-routing",
  async apply(tree) {
    const file = target(tree);
    let text = tree.read(file);
    if (!text.includes(MARK)) {
      const m = ROW_RE.exec(text);
      if (!m || !oneRow(m[0])) throw new AnchorMissing(`${file}: the "Dynamic workflow size" row (one enum row, ending in \`}] : []), \`)`);
      const names = [SAVE_RE, UPDATE_RE, LOG_RE].map((re) => re.exec(m[0])?.[1]);
      if (names.some((n) => !n)) throw new AnchorMissing(`${file}: how the "Dynamic workflow size" row saves, updates and logs`);
      const at = m.index + m[0].length;
      text = text.slice(0, at) + `${MARK}\n  ` + rows(...names) + ", " + text.slice(at);
      tree.write(file, text);
    }
    ensureImport(tree, file, importOf(file));
    ensureImport(tree, file, catImportOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const m = ROW_RE.exec(text);
    if (!m || !oneRow(m[0])) throw new AnchorMissing(`${file}: the "Dynamic workflow size" row is not one enum row`);
    if (!text.startsWith(MARK, m.index + m[0].length)) throw new AnchorMissing(`${file}: the entries do not follow the size row's own end`);
    for (const label of LABELS) if (!text.includes(`label: ${JSON.stringify(label)},`)) throw new AnchorMissing(`${file}: the ${JSON.stringify(label)} entry is missing`);
    if (!new RegExp(`${escapeRe(MARK)}\\s*\\{\\s*id: "subagentMaxModel"`).test(text)) throw new AnchorMissing(`${file}: the entries are not where the size row ends`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: meow-subagent-settings import missing`);
    if (!text.includes(catImportOf(file))) throw new AnchorMissing(`${file}: meow-pet/settings import missing`);
  },
};
