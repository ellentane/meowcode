// guides: every docs source the subagent guide is generated from, run together. `bun fork guide`
// and `bun fork update` call these instead of one source's functions.
//
//   anthropic   the Claude families' entries (guide.js, meow-subagent-models.js)
//   openai      the GPT models' facts and entries (guide-openai.js, meow-models-facts.js)
//   google      the Gemini models' facts and entries (guide-google.js, the same facts module)
//
// The sources run in this order: the GPT and Gemini advice is condensed against the Claude lineup, so
// the foreign sources get the entries the anthropic source just wrote (else the committed ones). Each
// written file is settled once, with its own commit: the two foreign sources write one module.
// guide-openai.js imports guide.js, so guide.js must never import this module or guide-openai.js.
import { log } from "../lib/run.js";
import { refreshGuide, settleGuide, releaseModelsIn, MODULE, BUDGET } from "./guide.js";
import { refreshForeignFacts, FACTS_MODULE, OPENAI_SOURCE } from "./guide-openai.js";
import { refreshGoogleFacts } from "./guide-google.js";
import { MODEL_DOCS } from "../../../customize/added/src/meow-subagent-models.js";

// DocsSource: { provider, file, label, subject(version), refresh(opts) }
export const SOURCES = [
  {
    provider: "anthropic", file: MODULE, label: "subagent guide",
    subject: (version) => `chore(customize): regenerate the subagent guide's models for ${version}`,
    refresh: async ({ models, ...opts }) => ({ ...(await refreshGuide(models, opts)), file: opts.file ?? MODULE }),
  },
  {
    provider: "openai", file: FACTS_MODULE, label: "gpt docs facts",
    subject: (version) => `chore(customize): regenerate the gpt docs facts for ${version}`,
    refresh: (opts) => refreshForeignFacts({ ...opts, source: OPENAI_SOURCE }),
  },
  {
    provider: "google", file: FACTS_MODULE, label: "gemini docs facts",
    subject: (version) => `chore(customize): regenerate the gemini docs facts for ${version}`,
    refresh: (opts) => refreshGoogleFacts(opts),
  },
];

// The module two foreign sources write, when both wrote it in one run.
const FOREIGN_SUBJECT = (version) => `chore(customize): regenerate the foreign docs facts for ${version}`;

// A `listOverride` (tests) is the models of one or more providers; a source gets its own provider's,
// and an empty list when the override has none of its models (the source then names no model and
// fails, rather than reading the real list).
const listFor = (provider, list) => (Array.isArray(list) ? list.filter((m) => m?.provider === provider) : list);

// Each source's result, in SOURCES order, with its `provider` and `file`. `files` puts a source's
// module elsewhere (tests); the other options go to every source. `budget` is the whole step's,
// shared: each source gets what the ones before it left, so an update holding the run lock is held
// up by the docs and the model for `budget` at most, not once per source. A forced run (`bun fork
// guide`, by hand) gives each source the whole budget, so a slow first source can't starve the
// next. Never throws.
export async function refreshGuides(models, { files = {}, budget = BUDGET, ...opts } = {}) {
  let deadline = Date.now() + budget;
  const results = [];
  // the committed lineup as this process imported it; a fresher one when the anthropic source wrote it
  let claude = MODEL_DOCS;
  for (const s of SOURCES) {
    const file = files[s.provider] ?? s.file;
    if (opts.force) deadline = Date.now() + budget;
    let r;
    const listOverride = listFor(s.provider, opts.listOverride);
    try { r = await s.refresh({ ...opts, listOverride, models, file, claude, budget: Math.max(0, deadline - Date.now()) }); }
    catch (e) { r = { status: "failed", why: e.message, cost: 0 }; }
    r = { ...r, provider: s.provider, file };
    if (s.provider === "anthropic" && r.status === "written" && r.entries) claude = r.entries;
    results.push(r);
  }
  return results;
}

// What `bun fork update` does for a release (its named tree `dir`): every source, before customize.
// A failure keeps that source's committed file and logs why.
export async function guidesForUpdate(dir, version, opts = {}) {
  let models = [];
  try { models = releaseModelsIn(dir); }
  catch (e) { log(`subagent guide: couldn't read the release's models (${e.message})`); }
  const results = await refreshGuides(models, opts);
  for (const r of results) {
    const { label } = SOURCES.find((s) => s.provider === r.provider);
    if (r.status === "failed") log(`${label}: kept the committed file (${r.why})`);
    else if (r.status === "unchanged") log(`${label}: up to date`);
    else log(`${label}: regenerated from the docs ($${r.cost.toFixed(2)})`);
  }
  return results;
}

// After the update's build: each written file settled by settleGuide, once, with its source's subject
// (the foreign one when two sources wrote the file). Every result gets its file's outcome, null for
// a result that wrote nothing.
export function settleGuides(results, { ok, version, repo }) {
  const done = new Map();                                       // file -> the outcome of settling it
  const wrote = (file) => (results ?? []).filter((r) => r?.status === "written" && r.file === file);
  return (results ?? []).map((r) => {
    if (r?.status !== "written") return null;
    if (!done.has(r.file)) {
      const s = SOURCES.find((x) => x.provider === r.provider);
      const subject = wrote(r.file).length > 1 ? FOREIGN_SUBJECT(version) : s?.subject(version);
      done.set(r.file, settleGuide(r, { ok, version, ...(repo ? { repo } : {}), ...(subject ? { subject } : {}) }));
    }
    return done.get(r.file);
  });
}
