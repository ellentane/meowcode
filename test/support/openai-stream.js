// The OpenAI live test's recordings, scrubbed and committed under test/fixtures/providers/openai
// (test/providers-fixtures.test.js keeps them free of account data). Each file holds `row`,
// `case`, the `request` as sent ({ method, url, body }) and the `response`: `status`, `headers`
// (only `content-type`, and only when OpenAI sent one) and either `stream` (the SSE text as it
// arrived) or `body` (an error reply's text). SIWC streams carry no Content-Type, so a reader
// treats `stream` as SSE because a stream was requested, never because of the header.
import fs from "node:fs";

export const FIXTURES = Object.freeze([
  "1-first-inference",
  "14-replay-no-item-id-tools",
  "15-parallel-true",
  "16-long-name-ref-anyof-format",
  "18-input-file-pdf",
  "18-input-image",
  "22-context-overflow",
  "22-invalid-token",
  "22-system-role-item",
  "23-gpt-6.2-sol-max",
  "23-gpt-6.2-sol-none",
  "37-claude-id",
]);

const DIR = new URL("../fixtures/providers/openai/", import.meta.url);

// A fresh copy on every call, so a test that changes what it loaded changes nothing else.
export function loadFixture(name) {
  if (!FIXTURES.includes(name)) throw new Error(`openai-stream: no fixture named ${name}`);
  const { request, response } = JSON.parse(fs.readFileSync(new URL(`${name}.json`, DIR), "utf8"));
  return { request, response };
}
