import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const DIR = path.join(import.meta.dir, "fixtures/providers/gemini");
const FILES = ["stream-call-parallel.json", "stream-call-single.json", "stream-text-thought.json", "stream-text-thoughts.json",
  "stream-max-tokens.json", "agy-call-turn.sse", "agy-text-turn-cached.sse", "error-403-subscription.json", "error-404-bare-id.json",
  "error-400-missing-signature.json", "error-429-bare.json", "error-400-function-name.json", "error-400-id-with-defs-ref.json",
  "error-400-system-string.json", "request-mixed-results.json", "request-skip-value.json", "load-code-assist.json",
  "quota-summary.json", "fetchAvailableModels.json"];
test("the fixture set is exactly the list", () => expect(fs.readdirSync(DIR).sort()).toEqual([...FILES].sort()));
test("no fixture holds a token, an email, a JWT, a project id, a raw signature or a home path", () => {
  for (const f of FILES) {
    const t = fs.readFileSync(path.join(DIR, f), "utf8");
    expect(t).not.toMatch(/ya29\.|1\/\/0[A-Za-z0-9_-]{10}|eyJ[A-Za-z0-9_-]{10,}\./);
    expect(t).not.toMatch(/[A-Za-z0-9._%+-]+(@|%40)[A-Za-z0-9-]+\.[A-Za-z]{2,}/);
    expect(t).not.toMatch(/-home-|\/home\//);
    for (const m of t.matchAll(/"thoughtSignature"\s*:\s*"([^"]*)"/g)) expect(m[1]).toMatch(/^(<SIG len=\d+>|skip_thought_signature_validator)$/);
    for (const m of t.matchAll(/"(project|cloudaicompanionProject)"\s*:\s*"([^"]*)"/g)) expect(m[2]).toBe("<PROJECT>");
    for (const m of t.matchAll(/"(traceId|responseId)"\s*:\s*"([^"]*)"/g)) expect(m[2]).toMatch(/^<(TRACE|RESPONSE)_ID>$/);
  }
});
test("JSON fixtures parse; .sse fixtures are data: lines of JSON", () => {
  for (const f of FILES.filter(f => f.endsWith(".json"))) expect(() => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"))).not.toThrow();
  for (const f of FILES.filter(f => f.endsWith(".sse"))) {
    const lines = fs.readFileSync(path.join(DIR, f), "utf8").split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(() => JSON.parse(l.replace(/^data: /, ""))).not.toThrow();
  }
});
test("the model list keeps only image and PDF mime types and no experiments", () => {
  const body = JSON.parse(fs.readFileSync(path.join(DIR, "fetchAvailableModels.json"), "utf8"));
  expect(body.sharedModelExperiments).toBeUndefined(); expect(body.experimentIds).toBeUndefined();
  for (const m of Object.values(body.models)) {
    expect(m.modelExperiments).toBeUndefined();
    for (const k of Object.keys(m.supportedMimeTypes ?? {})) expect(k.startsWith("image/") || k === "application/pdf").toBe(true);
  }
  expect(body.models["gemini-4-neon-high"].supportedMimeTypes["application/pdf"]).toBe(true);
});
test("the agy call turn's path argument is the neutral one", () => {
  expect(fs.readFileSync(path.join(DIR, "agy-call-turn.sse"), "utf8")).toContain('"Path": "/tmp/agyws/hello.txt"');
});
