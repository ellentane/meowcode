// What the subagent guide says about the models that the vendor's docs don't: our own scores by
// effort and the comparisons drawn from them, and which model to reach for. Kept by hand; the
// rest of each model's entry (name, price, description, advice) is generated from the docs into
// meow-subagent-models.js.
//
// Each entry names the exact model ids it was measured on or compares (`ids`). The guide shows
// it only while every one of those is the current model of its family, the one the generated
// entries describe, so a new model never inherits an older one's scores or standing: once the
// release knows Claude Fable 5.2, nothing tagged claude-fable-5-1 appears. Re-measure and
// re-tag to bring an entry back.
//
//   family  the model entry it goes under
//   slot    where in that entry: lead (after the description), scores, useFor, notFor,
//           failureModes, effort; or param, the family's clause in the Agent tool's `model`
//           parameter (without one, the clause is the docs' description)
//   text    the sentence(s), ending in a period (param: a phrase, no period)
//   mode    "replace": the text stands in for the generated advice of its slot rather than
//           following it (where our measurements and the docs disagree); while the entry is
//           dropped, the docs' text is back
//
// Scores are Artificial Analysis Intelligence Index / Terminal-Bench 4.0 / AutomationBench-AA and
// cost per index task, as of October 2026.

// said once in the Models section, when any scores are shown
export const SCORES_NOTE = "Scores by effort are Artificial Analysis Intelligence Index / Terminal-Bench 4.0 / AutomationBench-AA, with cost per task.";

const HAIKU = "claude-haiku-5-5", SONNET = "claude-sonnet-5-5", OPUS = "claude-opus-5-5", FABLE = "claude-fable-5-1";

export const MEASURED = [
  // haiku
  { ids: [HAIKU], family: "haiku", slot: "param", text: "lookups, reading, extraction, small specified edits" },
  { ids: [HAIKU], family: "haiku", slot: "scores", text: "low 29 / 12.6 / 22.9 ($0.02), medium 34 / 15.2 / 28.6 ($0.05), high 38 / 21.7 / 33.7 ($0.08), xhigh 41 / 29.3 / 36.0 ($0.12)." },
  // the docs' routing without what our scores contradict: "at medium it can also take routine
  // agentic coding" (its agentic score stays below Sonnet at low) and "if a task seems to need
  // xhigh, try sonnet" (raise Haiku's effort first)
  { ids: [HAIKU], family: "haiku", slot: "useFor", mode: "replace", text: "high-volume, latency-sensitive work such as classification, extraction, routing, short tool tasks and simple lookups." },
  { ids: [HAIKU], family: "haiku", slot: "notFor", mode: "replace", text: "demanding reasoning or long-horizon agentic work, which goes to fable; long-running agentic coding and knowledge work, which goes to opus." },
  { ids: [HAIKU, SONNET], family: "haiku", slot: "useFor", text: "For reasoning without many tool steps, Haiku at high or xhigh matches Sonnet at low or medium for about a quarter of the price: raise Haiku's effort before switching to Sonnet." },
  { ids: [HAIKU, SONNET], family: "haiku", slot: "notFor", text: "Its agentic score levels off near 36, below Sonnet at low." },
  { ids: [HAIKU], family: "haiku", slot: "failureModes", text: "Going from low to medium roughly halves early stopping and more than doubles output." },

  // sonnet
  { ids: [SONNET], family: "sonnet", slot: "param", text: "multistep tool use and specified repo work" },
  { ids: [SONNET], family: "sonnet", slot: "scores", text: "low 36 / 20.7 / 49.4 ($0.35), medium 41 / 29.8 / 54.9 ($0.48), high 47 / 43.9 / 59.4 ($0.88), xhigh 52 / 57.1 / 65.5 ($2.01)." },
  { ids: [HAIKU, SONNET, OPUS], family: "sonnet", slot: "useFor", text: "Sonnet medium is the cheapest strong agent and beats Opus low on agentic work for less." },
  { ids: [HAIKU, SONNET, OPUS, FABLE], family: "sonnet", slot: "useFor", text: "Sonnet xhigh has the best agentic score of any option at about 40% less than Opus xhigh." },
  { ids: [SONNET, OPUS], family: "sonnet", slot: "notFor", text: "Opus high scores higher than Sonnet xhigh and costs less, and Opus medium beats Sonnet high by 8.6 points on Terminal-Bench." },
  { ids: [SONNET], family: "sonnet", slot: "failureModes", text: 'It takes "minimize tool calls" literally and under-explores; asking it to think less does nothing.' },

  // opus
  { ids: [OPUS], family: "opus", slot: "param", text: "judgment, hard coding, review, verification" },
  { ids: [OPUS], family: "opus", slot: "scores", text: "low 42 / 31.3 / 52.9 ($0.55), medium 51 / 52.5 / 61.2 ($1.34), high 54 / 56.6 / 63.2 ($1.82), xhigh 56 / 59.6 / 65.0 ($3.46)." },
  { ids: [HAIKU, SONNET, OPUS], family: "opus", slot: "notFor", text: "Bulk reading and mechanical edits cost a fraction on Haiku or Sonnet." },
  { ids: [OPUS], family: "opus", slot: "failureModes", text: 'It thinks more per turn than earlier Opus at the same setting, so lower effort rather than writing "be brief".' },
  { ids: [OPUS], family: "opus", slot: "effort", mode: "replace", text: "low for routine coding and lookups, where it comes close to medium for less; medium, its default, for most coding and knowledge work; high for work that must be right, the best value for important work; xhigh adds about 2 points for about 1.9× the cost, so only where that is clearly worth it." },

  // fable
  { ids: [OPUS, FABLE], family: "fable", slot: "param", text: "only when the user asks for it by name" },
  { ids: [OPUS, FABLE], family: "fable", slot: "lead", text: "Only when the user asks for Fable by name. Opus scores higher at every effort for less: Opus medium beats Fable low, Opus high beats Fable xhigh at 30% of the cost." },
];
