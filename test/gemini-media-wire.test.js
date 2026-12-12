import "./support/provider-env.js";
// The Gemini translator's half of audio and video (patch 90; meow-gemini-wire.js): a `meow_media`
// block a Read returned goes to Google as inlineData with its own mime type. gemini-cli sends
// read_file's audio and video on this route (Code Assist) as a user turn after the function
// responses, never inside one (generateContentResponseUtilities.ts, geminiChat.ts), and so does
// this: the results' turn, a fixed model turn, then a user turn of the media. A model whose entry
// does not take the kind, and media past the request's budget, get a note in its place. The
// seam carries the block through its allow-list, and the fetch's estimate counts it at its
// tokens. Pure: nothing reaches Google.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { MEDIA_ACK, REQUEST_MEDIA_BUDGET } from "../customize/added/src/meow-gemini-media.js";
import { buildGeminiRequest, toolIdFromGoogle } from "../customize/added/src/meow-gemini-wire.js";
import { estimateTokens, sanitizeInbound } from "../customize/added/src/meow-provider-seam.js";

const SAVED = process.env.MEOWCODE_GEMINI_BASE_URL;
beforeEach(() => { delete process.env.MEOWCODE_GEMINI_BASE_URL; });
afterAll(() => { if (SAVED === undefined) delete process.env.MEOWCODE_GEMINI_BASE_URL; else process.env.MEOWCODE_GEMINI_BASE_URL = SAVED; });

const NEON = { id: "gemini-4-neon", provider: "google", maxOutput: 262144, effortLevels: ["low", "medium", "high"], defaultEffort: "high", imageInput: true, pdfInput: true, audioInput: true, videoInput: true };
const report = () => ({ keys: [], blocks: [], unknown: [], dropped: [] });
const build = (messages, entry = NEON, rep = report()) => {
  const out = buildGeminiRequest({ model: entry.id, messages }, { model: entry.id, entry, effort: "high", token: "t", wire: { project: "p" }, report: rep });
  return { ...out, json: JSON.parse(out.body), report: rep };
};

const ID = toolIdFromGoogle("call_1");
const media = (kind, data, extra = {}) => ({
  type: "meow_media", kind, path: kind === "video" ? "/w/clip.mp4" : "/w/tone.wav", bytes: Math.floor((data.length * 3) / 4), tokens: kind === "video" ? 100 : 8,
  source: { type: "base64", media_type: kind === "video" ? "video/mp4" : "audio/wav", data }, ...extra,
});
const readCall = (id = ID) => ({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "/w/tone.wav" } }] });
const readResult = (block, id = ID) => ({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "Audio file read: /w/tone.wav (3.9 KB, audio/wav). The audio itself follows." }, block] }] });
const response = (output) => ({ functionResponse: { id: "call_1", name: "Read", response: { output } } });

test("a Read's audio: its function response, the fixed model turn, then a user turn holding the inlineData", () => {
  const { json } = build([{ role: "user", content: "listen" }, readCall(), readResult(media("audio", "UklGRg=="))]);
  expect(json.request.contents.slice(1)).toEqual([
    { role: "model", parts: [{ functionCall: { id: "call_1", name: "Read", args: { file_path: "/w/tone.wav" } }, thoughtSignature: "skip_thought_signature_validator" }] },
    { role: "user", parts: [response("Audio file read: /w/tone.wav (3.9 KB, audio/wav). The audio itself follows.")] },
    { role: "model", parts: [{ text: MEDIA_ACK }] },
    { role: "user", parts: [{ text: "Audio file /w/tone.wav:" }, { inlineData: { mimeType: "audio/wav", data: "UklGRg==" } }] },
  ]);
});

test("a video the same way, with its own mime type; a user turn's text after the result stays in the results' turn", () => {
  const msgs = [{ role: "user", content: "watch" }, readCall(), { ...readResult(media("video", "AAAAIGZ0eXA=")), content: [...readResult(media("video", "AAAAIGZ0eXA=")).content, { type: "text", text: "<system-reminder>r</system-reminder>" }] }];
  const { json } = build(msgs);
  expect(json.request.contents.at(-3).parts.at(-1)).toEqual({ text: "<system-reminder>r</system-reminder>" });
  expect(json.request.contents.at(-1)).toEqual({ role: "user", parts: [{ text: "Video file /w/clip.mp4:" }, { inlineData: { mimeType: "video/mp4", data: "AAAAIGZ0eXA=" } }] });
  expect(json.request.contents.at(-2)).toEqual({ role: "model", parts: [{ text: MEDIA_ACK }] });
});

test("a model whose entry does not take the kind gets a note among the results, and no inlineData", () => {
  const { json, report: rep } = build([{ role: "user", content: "listen" }, readCall(), readResult(media("audio", "UklGRg=="))], { ...NEON, audioInput: false });
  const last = json.request.contents.at(-1);
  expect(last.parts).toEqual([response("Audio file read: /w/tone.wav (3.9 KB, audio/wav). The audio itself follows."), { text: "[Audio file /w/tone.wav (6 B) is not included: the model answering now does not take audio.]" }]);
  expect(JSON.stringify(json)).not.toContain("inlineData");
  expect(rep.dropped).toEqual(["meow_media:flag-off"]);
});

test("the same history always sends the same body, and the next turn extends it (the cache prefix holds)", () => {
  const first = [{ role: "user", content: "listen" }, readCall(), readResult(media("audio", "UklGRg=="))];
  const a = build(first).body, b = build(first).body;
  expect(a).toBe(b);
  const next = build([...first, { role: "assistant", content: [{ type: "text", text: "a tone" }] }, { role: "user", content: "and?" }]).json;
  expect(JSON.stringify(next.request.contents.slice(0, 5))).toBe(JSON.stringify(JSON.parse(a).request.contents));
});

test("the request's media stay under the budget: the newest go, an older one gets a note", () => {
  const big = "A".repeat(Math.ceil((REQUEST_MEDIA_BUDGET * 0.6 * 4) / 3));
  const id2 = toolIdFromGoogle("call_2");
  const msgs = [
    { role: "user", content: "two" }, readCall(), readResult(media("video", big, { path: "/w/old.mp4" })),
    { role: "assistant", content: [{ type: "text", text: "seen" }] }, { role: "user", content: "next" }, readCall(id2), readResult(media("video", big, { path: "/w/new.mp4" }), id2),
  ];
  const { json, report: rep } = build(msgs);
  const text = JSON.stringify(json);
  expect(text).toContain("[Video file /w/old.mp4 (12.0 MB) is left out of this request");
  expect(text.split('"inlineData"').length - 1).toBe(1);
  expect(text).toContain('"text":"Video file /w/new.mp4:"');
  expect(rep.dropped).toEqual(["meow_media:budget"]);
});

test("the estimate counts each medium at its tokens, not its base64's length", () => {
  const data = "A".repeat(400000);
  const out = build([{ role: "user", content: "listen" }, readCall(), readResult(media("audio", data))]);
  expect(out.estimate).toBeLessThan(2000);
  expect(out.estimate).toBe(estimateTokens(out.body.slice(0, out.body.length - data.length)) + 8);
  expect(build([{ role: "user", content: "hi" }]).estimate).toBeUndefined();
});

test("the seam's allow-list keeps a media block in a tool result and at top level, with its fields", () => {
  const block = media("audio", "UklGRg==");
  const { request, report: rep } = sanitizeInbound({ model: "gemini-4-neon", messages: [readResult({ ...block, extra: "dropped" }), { role: "user", content: [block] }] });
  expect(request.messages[0].content[0].content[1]).toEqual(block);
  expect(request.messages[1].content[0]).toEqual(block);
  expect(rep.unknown).toEqual([]);
  // a url source is not carried: the provider would fetch it on its own
  const url = sanitizeInbound({ messages: [{ role: "user", content: [{ ...block, source: { type: "url", url: "http://x" } }] }] });
  expect(url.request.messages[0].content).toEqual([]);
  expect(url.report.dropped).toEqual(["meow_media:url"]);
});
