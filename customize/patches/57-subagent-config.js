// Eleven /config entries, right after "Dynamic workflow size" and built
// the same way (an enum row, saved to the global config, the row's value re-read on each draw):
//   Subagent max model            off / haiku / sonnet / opus / fable      subagentMaxModel
//   Subagent max effort           off / low / medium / high / xhigh        subagentMaxEffort
//   Subagent providers            default / none / openai / google / openai + google  subagentProviders
//   Foreign classifier model      haiku / sonnet / opus / fable            foreignClassifierModel
//   Foreign models in auto mode   yolo / classifier                        foreignAutoMode
//   Subagent prompt check         on / warn only / off                     subagentPromptCheck
//   Effort router                 off / shadow / on                        routerMode
//   Router model                  the keys of ROUTER_MODELS                routerModel
//   Router timing                 step / points                            routerTiming
//   Router transcript rows        on / off (saved as true / false)         routerRows
//   Cat                           off / calm / adaptive / lively           meowCat
// The rows are not behind the workflow switches the size row sits behind: they govern every
// subagent and the main session's effort router. The router's budgets and audit model have no
// row; they are set by hand. The values are read by customize/added/src/meow-subagent-settings.js
// (the cat's by
// meow-pet/settings.js, which the living cat reads on every heartbeat). The names the
// size row uses for saving, updating the open dialog and the change log are read from its code.
import { specifier, ensureImport, escapeRe, AnchorMissing } from "../../tools/fork/lib/patch.js";
import { ROUTER_MODELS } from "../added/src/meow-router-client.js";

const ANCHOR = '"Dynamic workflow size"';
const LABELS = ["Subagent max model", "Subagent max effort", "Subagent providers", "Foreign classifier model", "Foreign models in auto mode", "Subagent prompt check", "Effort router", "Router model", "Router timing", "Router transcript rows", "Cat"];
// the same lists meow-subagent-settings.js exports (that module imports upstream files, so a patch
// can't load it); the settings test checks they agree
const SUBAGENT_PROVIDER_CHOICES = ["default", "none", "openai", "google", "openai + google"];
const FOREIGN_AUTO_MODE_CHOICES = ["yolo", "classifier"];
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
const importOf = (file, name = "readSubagentSettings") => `import { ${name} } from "${specifier(file, "meow-subagent-settings.js")}";`;
const EXTRA_IMPORTS = ["subagentProvidersChoice", "subagentProvidersValue"];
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

// each entry's id, label and options, in order: what the assert checks the applied rows against
const ROWS = [
  { id: "subagentMaxModel", label: LABELS[0], options: ["off", "haiku", "sonnet", "opus", "fable"] },
  { id: "subagentMaxEffort", label: LABELS[1], options: ["off", "low", "medium", "high", "xhigh"] },
  { id: "subagentProviders", label: LABELS[2], options: SUBAGENT_PROVIDER_CHOICES },
  { id: "foreignClassifierModel", label: LABELS[3], options: ["haiku", "sonnet", "opus", "fable"] },
  { id: "foreignAutoMode", label: LABELS[4], options: FOREIGN_AUTO_MODE_CHOICES },
  { id: "subagentPromptCheck", label: LABELS[5], options: ["on", "warn only", "off"] },
  { id: "routerMode", label: LABELS[6], options: ["off", "shadow", "on"] },
  { id: "routerModel", label: LABELS[7], options: Object.keys(ROUTER_MODELS) },
  { id: "routerTiming", label: LABELS[8], options: ["step", "points"] },
  { id: "routerRows", label: LABELS[9], options: ["on", "off"] },
  { id: "meowCat", label: LABELS[10], options: ["off", "calm", "adaptive", "lively"] },
];
const head = ({ id, label, options }) => `id: ${escapeRe(JSON.stringify(id))},\\s*label: ${escapeRe(JSON.stringify(label))},\\s*value: [^\\n]*,\\s*options: ${escapeRe(JSON.stringify(options))},\\s*type: "enum"`;

function rows(save, update, log) {
  const common = { save, update, log };
  return [
    row({ ...common, ...ROWS[0], key: "subagentMaxModel",
      shownExpr: `readSubagentSettings().maxModel ?? "off"`, storedExpr: `choice === "off" ? null : choice` }),
    row({ ...common, ...ROWS[1], key: "subagentMaxEffort",
      shownExpr: `readSubagentSettings().maxEffort ?? "off"`, storedExpr: `choice === "off" ? null : choice` }),
    row({ ...common, ...ROWS[2], key: "subagentProviders",
      shownExpr: `subagentProvidersChoice(readSubagentSettings().subagentProviders)`, storedExpr: `subagentProvidersValue(choice)` }),
    row({ ...common, ...ROWS[3], key: "foreignClassifierModel", shownExpr: `readSubagentSettings().foreignClassifierModel`, storedExpr: `choice` }),
    row({ ...common, ...ROWS[4], key: "foreignAutoMode", shownExpr: `readSubagentSettings().foreignAutoMode`, storedExpr: `choice` }),
    row({ ...common, ...ROWS[5], key: "subagentPromptCheck",
      shownExpr: `readSubagentSettings().promptCheck === "warn" ? "warn only" : readSubagentSettings().promptCheck`, storedExpr: `choice === "warn only" ? "warn" : choice` }),
    row({ ...common, ...ROWS[6], key: "routerMode", shownExpr: `readSubagentSettings().routerMode`, storedExpr: `choice` }),
    row({ ...common, ...ROWS[7], key: "routerModel", shownExpr: `readSubagentSettings().routerModel`, storedExpr: `choice` }),
    row({ ...common, ...ROWS[8], key: "routerTiming", shownExpr: `readSubagentSettings().routerTiming`, storedExpr: `choice` }),
    row({ ...common, ...ROWS[9], key: "routerRows", shownExpr: `readSubagentSettings().routerRows ? "on" : "off"`, storedExpr: `choice === "on"` }),
    row({ ...common, ...ROWS[10], key: "meowCat", shownExpr: `readCatSetting()`, storedExpr: `choice` }),
  ].join(", ");
}

export default {
  id: "subagent-config",
  description: "/config entries for the subagent model and effort caps, the prompt check and the effort router",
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
    for (const name of EXTRA_IMPORTS) ensureImport(tree, file, importOf(file, name));
    ensureImport(tree, file, catImportOf(file));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    const m = ROW_RE.exec(text);
    if (!m || !oneRow(m[0])) throw new AnchorMissing(`${file}: the "Dynamic workflow size" row is not one enum row`);
    if (!text.startsWith(MARK, m.index + m[0].length)) throw new AnchorMissing(`${file}: the entries do not follow the size row's own end`);
    for (const label of LABELS) if (!text.includes(`label: ${JSON.stringify(label)},`)) throw new AnchorMissing(`${file}: the ${JSON.stringify(label)} entry is missing`);
    // the entries follow the mark in order, each with its id, label and options
    const entries = new RegExp(`${escapeRe(MARK)}\\s*\\{\\s*` + ROWS.map(head).join(`[\\s\\S]*?\\},\\s*\\{\\s*`));
    if (!entries.test(text)) throw new AnchorMissing(`${file}: the entries after the size row are not ${ROWS.map((r) => r.id).join(", ")} with their labels and options`);
    if (text.includes('label: "Self-routing (experimental)",')) throw new AnchorMissing(`${file}: the old self-routing entry is still there`);
    if (!text.includes(importOf(file))) throw new AnchorMissing(`${file}: meow-subagent-settings import missing`);
    for (const name of EXTRA_IMPORTS) if (!text.includes(importOf(file, name))) throw new AnchorMissing(`${file}: meow-subagent-settings import of ${name} missing`);
    if (!text.includes(catImportOf(file))) throw new AnchorMissing(`${file}: meow-pet/settings import missing`);
  },
};
