// The committed OpenAI recordings must carry nothing of the owner's account: no tokens, emails,
// client or host ids, safety identifiers, turn-state blobs, reasoning ciphertext or local paths,
// and no response header but content-type. Reads files only, so no temp-config helper.
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FIXTURES } from "./support/openai-stream.js";

const DIR = path.join(new URL(".", import.meta.url).pathname, "fixtures", "providers", "openai");

// Every pattern matches the raw text of a file, where a stream's JSON sits escaped inside a JSON
// string (so a key may be written \"key\").
const LEAKS = [
  /\/home\/|\/Users\//,                                              // local paths
  /eyJ[A-Za-z0-9_-]{4,}\.eyJ/,                                       // JWTs (id and access tokens)
  /gAAAAA/,                                                          // Fernet blobs: x-codex-turn-state
  /oaiapp_(?!SCRUBBED)/,                                             // issued client ids
  /urn:uuid:(?!SCRUBBED)/,                                           // ext_agent_host_id
  /safety_identifier\\?"\s*:\s*\\?"user-(?!SCRUBBED)/,               // the account's safety id
  /encrypted_content\\?"\s*:\s*\\?"(?!<SCRUBBED)/,                   // reasoning ciphertext
  /(?:access|refresh|id)_token\\?"\s*:\s*\\?"(?!SCRUBBED)/,           // stored tokens
  /Bearer [A-Za-z0-9._~+\/-]{8,}/,                                   // a sent authorization
  /chatgpt_account_id|chatgpt_user_id|account_id\\?"\s*:\s*\\?"[^\\"]/, // account ids
];

function leaks(text) {
  const found = LEAKS.filter((re) => re.test(text)).map(String);
  for (const m of text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []) if (!/@example\.(com|org)$/.test(m)) found.push(`email ${m}`);
  try {
    const extra = Object.keys(JSON.parse(text).response?.headers ?? {}).filter((h) => h !== "content-type");
    if (extra.length) found.push(`headers ${extra.join(",")}`);
  } catch {
    found.push("not JSON");
  }
  return found;
}

test("the copied OpenAI fixtures carry no account data", () => {
  expect(fs.readdirSync(DIR).sort()).toEqual(FIXTURES.map((f) => `${f}.json`).sort());
  for (const f of fs.readdirSync(DIR)) expect({ f, leaks: leaks(fs.readFileSync(path.join(DIR, f), "utf8")) }).toEqual({ f, leaks: [] });
});

// Synthetic values only: each line is a leak of the kind the guard exists for, in the form the
// live test's raw recordings had it.
test("the guard sees every kind of leak", () => {
  const wrap = (stream, headers = {}) => JSON.stringify({ request: {}, response: { status: 200, headers, stream } });
  for (const bad of [
    wrap('data: {"safety_identifier":"user-AbCdEf0123456789"}'),
    wrap('data: {"type":"reasoning","encrypted_content":"QUJD"}'),
    wrap("x", { "content-type": "text/event-stream", "x-codex-turn-state": "x" }),
    wrap("turn gAAAAABx"),
    wrap("from /home/someone/project"),
    wrap("eyJhbGciOi.eyJzdWIiOi"),
    wrap("client oaiapp_abc123"),
    wrap("host urn:uuid:0000"),
    wrap("mail someone@mail.test.dev"),
    wrap('{"refresh_token":"rt-live"}'),
    wrap("Authorization: Bearer abcdefgh1234"),
    wrap('{"chatgpt_account_id":"x"}'),
  ]) expect(leaks(bad).length).toBeGreaterThan(0);
  expect(leaks(wrap('{"safety_identifier":"user-SCRUBBED","encrypted_content":"<SCRUBBED_ENCRYPTED_CONTENT>","e":"a@example.com"}', { "content-type": "application/json" }))).toEqual([]);
});
