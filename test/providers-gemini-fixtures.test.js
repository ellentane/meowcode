import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const DIR = path.join(import.meta.dir, "fixtures/providers/gemini");
// String values with a long token-like run that are known not to be secrets (filled in from a scan).
const OPAQUE_OK = new Set([
  "mode-ANY-allowed-read_file-weather-prompt", "mixed-functionResponse-and-text-with-error",
  "keywords-const-ref-defs-schema-id-default-examples-64char-name", "mcp__probe_server_with_a_long_name__tool_name_exactly_64_chars_x",
  "Call mcp__probe_server_with_a_long_name__tool_name_exactly_64_chars_x with kind fixed and mode b.",
  "https://cloud.google.com/gemini/docs/codeassist/request-license"]);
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
    for (const m of t.matchAll(/"continuationToken"\s*:\s*"([^"]*)"/g)) expect(m[1]).toMatch(/^<CONTINUATION len=\d+>$/);
    // a backstop for any other opaque server blob: no long run of token characters in a string value
    for (const m of t.matchAll(/"((?:[^"\\]|\\.)*)"/g)) expect(OPAQUE_OK.has(m[1]) || !/[A-Za-z0-9+\/_=-]{40,}/.test(m[1])).toBe(true);
  }
});
test("JSON fixtures parse; .sse fixtures are data: lines of JSON", () => {
  for (const f of FILES.filter(f => f.endsWith(".json"))) expect(() => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"))).not.toThrow();
  for (const f of FILES.filter(f => f.endsWith(".sse"))) {
    const lines = fs.readFileSync(path.join(DIR, f), "utf8").split(/\r?\n/).filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) { expect(l).toMatch(/^data: /); expect(() => JSON.parse(l.replace(/^data: /, ""))).not.toThrow(); }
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
