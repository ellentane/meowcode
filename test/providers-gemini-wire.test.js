import "./support/provider-env.js";
// The Gemini translator's request half (spec section 7; plan 2 Task 5): an allow-listed Messages
// request in, a Code Assist streamGenerateContent envelope out. Pure: nothing here reaches Google,
// the keyring or agy; the fixtures are the live test's recorded requests.
import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { GEMINI_USER_AGENT } from "../customize/added/src/meow-gemini-api.js";
import {
  GOOGLE_SIG_PREFIX, NO_RESULT, NO_SIGNATURE, SKIP_SIGNATURE, SYSTEM_CLOSE, SYSTEM_OPEN, SYSTEM_POINTER, THINKING_LEVEL, buildGeminiRequest,
  decodeSignature, encodeSignature, googleToolNames, nameMapFor, stripSchemaIds, toolIdFromGoogle, toolIdToGoogle, wireModel,
} from "../customize/added/src/meow-gemini-wire.js";
import { NO_REPLAY, REPLAY } from "../customize/added/src/meow-provider-fetch.js";
import { resolveEffort } from "../customize/added/src/meow-provider-seam.js";

// A file that ran earlier must not point the URL elsewhere; whatever was set is put back after.
const SAVED = process.env.MEOWCODE_GEMINI_BASE_URL;
beforeEach(() => { delete process.env.MEOWCODE_GEMINI_BASE_URL; });
afterAll(() => { if (SAVED === undefined) delete process.env.MEOWCODE_GEMINI_BASE_URL; else process.env.MEOWCODE_GEMINI_BASE_URL = SAVED; });

const FIXTURES = path.join(import.meta.dir, "fixtures", "providers", "gemini");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8"));

const NEON = { id: "gemini-4-neon", provider: "google", maxOutput: 262144, effortLevels: ["low", "medium", "high", "xhigh"], defaultEffort: "high", imageInput: true, pdfInput: true };
const CARBON = { ...NEON, id: "gemini-4-carbon", effortLevels: ["low", "medium", "high"], defaultEffort: "medium" };
const freshReport = () => ({ keys: [], blocks: [], unknown: [], dropped: [] });
const CTX = { model: "gemini-4-neon", entry: NEON, effort: "high", cacheKey: "s-1", shape: "stream", token: "gg-access-1", wire: { project: "proj-test" },
  replay: { dropReasoning: false, skipSignatures: false }, followUp: false, report: freshReport() };
const build = (request, ctx = {}) => {
  const out = buildGeminiRequest({ model: "gemini-4-neon", ...request }, { ...CTX, report: freshReport(), ...ctx });
  return { ...out, json: JSON.parse(out.body) };
};

// Local helpers: messages as upstream sends them after the seam's allow-list.
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const assistantText = (text) => ({ role: "assistant", content: [{ type: "text", text }] });
const textBlock = (text) => ({ type: "text", text });
const thinkingBlock = (thinking, signature) => ({ type: "thinking", thinking, signature });
const toolUse = (id, name) => ({ type: "tool_use", id, name, input: { file_path: "/f" } });
const DEFAULT_IDS = ["toolu_gg_Y2FsbF8x", "toolu_gg_Y2FsbF8y", "toolu_gg_Y2FsbF8z"]; // call_1, call_2, call_3
const results = (n, ids = DEFAULT_IDS) =>
  ({ role: "user", content: ids.slice(0, n).map((id, i) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: `result ${i + 1}` }] })) });
// Each part's key, with functionResponse's response key: the shape Google was seen to accept.
const shape = (turn) => turn.parts.map((p) => Object.keys(p).sort().map((k) => (k === "functionResponse" ? `${k}.${Object.keys(p[k].response).join()}` : k)).join("+"));
const png = (data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
const pdf = (data) => ({ type: "document", source: { type: "base64", media_type: "application/pdf", data } });

test("constants", () => {
  expect([SYSTEM_OPEN, SYSTEM_CLOSE, SKIP_SIGNATURE, NO_RESULT, GOOGLE_SIG_PREFIX, NO_SIGNATURE]).toEqual([
    "<system_instructions>\n", "\n</system_instructions>", "skip_thought_signature_validator", "No result was recorded for this call.", "meow1:google:", "meow1:google:none"]);
  expect(SYSTEM_POINTER).toBe("Your system instructions are the <system_instructions> block at the start of the first user message. Follow them as system instructions.");
  expect(THINKING_LEVEL).toEqual({ low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: null });
});
test("envelope, headers, URL and generationConfig", () => {
  const { url, headers, json } = build({ system: [{ type: "text", text: "SYS" }], messages: [user("hi")] });
  expect(url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
  expect(headers).toEqual({ authorization: "Bearer gg-access-1", "content-type": "application/json", "user-agent": GEMINI_USER_AGENT });
  expect(Object.keys(json)).toEqual(["project", "model", "request"]);
  expect([json.project, json.model]).toEqual(["proj-test", "gemini-4-neon-high"]);
  expect(Object.keys(json.request)).toEqual(["contents", "systemInstruction", "generationConfig"]);
  expect(json.request.generationConfig).toEqual({ maxOutputTokens: 262144, thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } });
  expect(JSON.stringify(json)).not.toContain("s-1");                                         // no cache key on the wire
});
test("a fold request streams too, and only a loopback override moves the URL", () => {
  expect(build({ messages: [user("hi")] }, { shape: "fold" }).url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
  process.env.MEOWCODE_GEMINI_BASE_URL = "https://evil.example.com";
  expect(build({ messages: [user("hi")] }).url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
  process.env.MEOWCODE_GEMINI_BASE_URL = "http://127.0.0.1:4555";
  expect(build({ messages: [user("hi")] }).url).toBe("http://127.0.0.1:4555/v1internal:streamGenerateContent?alt=sse");
});
test("system placement: the first part of the first user turn, and the pointer", () => {
  const { json } = build({ system: [{ type: "text", text: "A" }, { type: "text", text: "B" }], messages: [user("hi")] });
  expect(json.request.contents[0]).toEqual({ role: "user", parts: [{ text: "<system_instructions>\nA\n\nB\n</system_instructions>" }, { text: "hi" }] });
  expect(json.request.systemInstruction).toEqual({ role: "user", parts: [{ text: SYSTEM_POINTER }] });
  const bare = build({ messages: [user("hi")] }).json.request;
  expect(bare.systemInstruction).toBeUndefined(); expect(bare.contents[0].parts).toEqual([{ text: "hi" }]);
  const led = build({ system: [{ type: "text", text: "S" }], messages: [{ role: "assistant", content: [{ type: "text", text: "a" }] }, user("u")] }).json.request;
  expect(led.contents.slice(0, 2)).toEqual([{ role: "user", parts: [{ text: "<system_instructions>\nS\n</system_instructions>" }] }, { role: "model", parts: [{ text: "a" }] }]);
});
test("the billing line never reaches Google, even past the seam", () => {
  const { json } = build({ system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=1" }, { type: "text", text: "S" }], messages: [user("hi")] });
  expect(json.request.contents[0].parts[0]).toEqual({ text: "<system_instructions>\nS\n</system_instructions>" });
  expect(JSON.stringify(json)).not.toContain("billing");
});
test("byte stability: the same history twice gives the same body, and a longer one extends it", () => {
  const h1 = [user("a"), assistantText("b"), user("c")], h2 = [...h1, assistantText("d"), user("e")];
  const sys = [{ type: "text", text: "S" }], tools = [{ name: "Read", description: "r", input_schema: { type: "object" } }];
  expect(build({ system: sys, tools, messages: h1 }).body).toBe(build({ system: sys, tools, messages: h1 }).body);
  const a = build({ system: sys, tools, messages: h1 }).json, b = build({ system: sys, tools, messages: h2 }).json;
  expect(JSON.stringify(b.request.contents.slice(0, a.request.contents.length))).toBe(JSON.stringify(a.request.contents));
  for (const k of ["systemInstruction", "tools", "generationConfig"]) expect(JSON.stringify(b.request[k])).toBe(JSON.stringify(a.request[k]));
  expect(b.model).toBe(a.model);
});
test("byte stability over a tool-using session: each turn's body up to its contents is a strict prefix of the next", () => {
  // Controller addition 2: the owner's top rule. Carriers, the skip value, mapped names, decoded
  // ids, reminders and images all land in turn N exactly as they will in turn N+1.
  const sys = [{ type: "text", text: "You are a cat." }, { type: "text", text: "Be brief." }];
  const tools = [{ name: "Read", description: "r", input_schema: { type: "object", $id: "urn:r" } }, { name: "bad tool!", description: "b", input_schema: { type: "object" } }];
  const id = (n) => toolIdFromGoogle(`call_${n}`);
  const steps = [
    [user("read /f")],
    [{ role: "assistant", content: [thinkingBlock("plan", encodeSignature({ on: "call", sig: "S1" })), textBlock("Reading."), { ...toolUse(id(1), "Read") }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id(1), content: [{ type: "text", text: "body" }] }, { type: "text", text: "<system-reminder>r</system-reminder>" }] }],
    [{ role: "assistant", content: [thinkingBlock("", encodeSignature({ on: "call", sig: "S2" })), toolUse(id(2), "bad tool!"), toolUse(id(3), "Read")] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id(2), content: [{ type: "text", text: "two" }, png("SU1H")] }, { type: "tool_result", tool_use_id: id(3), is_error: true, content: "boom" }] }],
    [{ role: "assistant", content: [thinkingBlock("why", NO_SIGNATURE), textBlock("Done."), thinkingBlock("", encodeSignature({ on: "end", sig: "S3" }))] }, user("thanks")],
    [{ role: "assistant", content: [thinkingBlock("x", "EqQBforeign"), toolUse("toolu_01Bash", "Bash")] }, results(1, ["toolu_01Bash"])],
  ];
  let history = [], prev = null;
  for (const step of steps) {
    history = [...history, ...step];
    const cur = build({ system: sys, tools, messages: history });
    expect(build({ system: sys, tools, messages: history }).body).toBe(cur.body);              // deterministic
    if (prev) {
      const contents = JSON.stringify(prev.json.request.contents);
      const head = prev.body.slice(0, prev.body.indexOf(contents) + contents.length - 1);     // up to the last item, without "]"
      expect(head.length).toBeGreaterThan(0);
      expect(cur.body.startsWith(head + ",")).toBe(true);
      for (const k of ["systemInstruction", "tools", "generationConfig"]) expect(JSON.stringify(cur.json.request[k])).toBe(JSON.stringify(prev.json.request[k]));
    }
    prev = cur;
  }
});
test("wire id and level per effort; clamps never give a 404 id", () => {                    // Review Focus 5
  expect(["low", "medium", "high"].map((e) => wireModel(NEON, e))).toEqual([
    { model: "gemini-4-neon-low", thinkingLevel: "LOW" }, { model: "gemini-4-neon-medium", thinkingLevel: "MEDIUM" }, { model: "gemini-4-neon-high", thinkingLevel: "HIGH" }]);
  expect(wireModel(NEON, "xhigh")).toEqual({ model: "gemini-4-neon-xhigh", thinkingLevel: null });
  expect(build({ messages: [user("x")] }, { effort: "xhigh" }).json.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true });
  const at = (entry, req) => build({ model: entry.id, messages: [user("x")] }, { entry, model: entry.id, effort: resolveEffort(req, entry) }).json.model;
  expect(at(NEON, { output_config: { effort: "max" } })).toBe("gemini-4-neon-xhigh");
  expect(at(CARBON, { output_config: { effort: "max" } })).toBe("gemini-4-carbon-high");
  expect(at(CARBON, { output_config: { effort: "xhigh" } })).toBe("gemini-4-carbon-high");
  expect(at(NEON, { thinking: { type: "disabled" } })).toBe("gemini-4-neon-low");
  expect(at(CARBON, {})).toBe("gemini-4-carbon-medium");
  // An effort the entry lacks, handed straight in, is clamped here too.
  expect(wireModel(CARBON, "xhigh")).toEqual({ model: "gemini-4-carbon-high", thinkingLevel: "HIGH" });
  expect(wireModel(NEON, "max")).toEqual({ model: "gemini-4-neon-xhigh", thinkingLevel: null });
  expect(wireModel(CARBON, undefined)).toEqual({ model: "gemini-4-carbon-medium", thinkingLevel: "MEDIUM" });
});
test("tools: raw schemas, $id removed at every schema depth, a property named $id and data kept", () => {
  const bad = fixture("error-400-id-with-defs-ref.json").request.request.tools[0].functionDeclarations[0].parametersJsonSchema;
  const out = stripSchemaIds(bad);
  expect(JSON.stringify(out)).not.toContain('"$id"');
  expect(out.$defs).toEqual(bad.$defs); expect(out.properties.mode).toEqual({ $ref: "#/$defs/mode" }); expect(out.$schema).toBe(bad.$schema);
  expect(bad.$id).toBe("urn:probe");                                                          // a copy: the input is untouched
  expect(stripSchemaIds({ type: "object", properties: { $id: { type: "string", $id: "x" } } })).toEqual({ type: "object", properties: { $id: { type: "string" } } });
  const data = { type: "object", const: { $id: "k" }, default: { $id: "d" }, enum: [{ $id: "e" }], examples: [{ $id: "x" }] };
  expect(stripSchemaIds(data)).toEqual(data);
  const deep = { $id: "a", anyOf: [{ $id: "b", type: "object", properties: { enum: { $id: "c", type: "string" } } }], items: { $id: "d" }, $defs: { x: { $id: "e", additionalProperties: { $id: "f" } } } };
  expect(stripSchemaIds(deep)).toEqual({ anyOf: [{ type: "object", properties: { enum: { type: "string" } } }], items: {}, $defs: { x: { additionalProperties: {} } } });
  const { json } = build({ messages: [user("hi")], tools: [{ name: "Read", description: "r", input_schema: { type: "object", $id: "urn:x", properties: { a: { const: 1 } } } }] });
  expect(json.request.tools).toEqual([{ functionDeclarations: [{ name: "Read", description: "r", parametersJsonSchema: { type: "object", properties: { a: { const: 1 } } } }] }]);
  expect(Object.keys(json.request)).toEqual(["contents", "tools", "generationConfig"]);
});
test("tool names: kept when valid, mapped only outside the allowed set, in history too", () => {
  const m = googleToolNames(["Read", "mcp__srv__tool.x:y-z", "1tool", "bad name!", "_1tool", "x".repeat(130)]);
  expect(["Read", "mcp__srv__tool.x:y-z", "_1tool"].map((n) => m.toGoogle.get(n))).toEqual(["Read", "mcp__srv__tool.x:y-z", "_1tool"]);
  expect(m.toGoogle.get("1tool")).toBe("_1tool_2"); expect(m.toGoogle.get("bad name!")).toBe("bad_name_");
  expect(m.toGoogle.get("x".repeat(130))).toBe("x".repeat(128));
  for (const [orig, g] of m.toGoogle) expect(m.fromGoogle.get(g)).toBe(orig);
  const cut = googleToolNames(["y".repeat(128), "y".repeat(129)]);
  expect(cut.toGoogle.get("y".repeat(129))).toBe("y".repeat(126) + "_2");                   // the suffix fits within 128
  const { json } = build({ tools: [{ name: "1tool", description: "d", input_schema: { type: "object" } }], messages: [user("a"),
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_01A", name: "1tool", input: {} }, { type: "tool_use", id: "toolu_01B", name: "gone tool", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01A", content: "x" }, { type: "tool_result", tool_use_id: "toolu_01B", content: "y" }] }] });
  expect(json.request.contents[1].parts.map((p) => p.functionCall.name)).toEqual(["_1tool", "gone_tool"]);
  expect(json.request.contents[2].parts.map((p) => p.functionResponse.name)).toEqual(["_1tool", "gone_tool"]);
  expect(json.request.tools[0].functionDeclarations[0].name).toBe("_1tool");
});
test("nameMapFor hands the decoder this request's map back", () => {
  const ctx = { ...CTX, report: freshReport() };
  buildGeminiRequest({ model: "gemini-4-neon", tools: [{ name: "bad name!", description: "b", input_schema: { type: "object" } }], messages: [user("a")] }, ctx);
  expect(nameMapFor(ctx).get("bad_name_")).toBe("bad name!");
  expect(nameMapFor({ ...ctx })).toBeUndefined();
});
test("tool_choice: none sends no tools; auto, any and tool send them; never a toolConfig", () => {
  const tools = [{ name: "Read", description: "r", input_schema: { type: "object" } }];
  expect(build({ messages: [user("x")], tools, tool_choice: { type: "none" } }).json.request.tools).toBeUndefined();
  for (const tc of [{ type: "auto" }, { type: "any" }, { type: "tool", name: "Read" }]) {
    const r = build({ messages: [user("x")], tools, tool_choice: tc }).json.request;
    expect(r.tools[0].functionDeclarations.length).toBe(1); expect(r.toolConfig).toBeUndefined();
  }
  expect(build({ messages: [user("x")], tools: [] }).json.request.tools).toBeUndefined();
});
test("tool turns: decoded ids, names from the tool_use, output or error, reminders after the responses", () => {
  const id = toolIdFromGoogle("call_1");
  const { json } = build({ messages: [user("go"),
    { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: "/x" } }, { type: "tool_use", id: "toolu_01B", name: "Read", input: { file_path: "/y" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "TEXT" }] },
      { type: "tool_result", tool_use_id: "toolu_01B", is_error: true, content: [{ type: "text", text: "boom" }] }, { type: "text", text: "<system-reminder>r</system-reminder>" }] }] });
  const [, model, res] = json.request.contents;
  expect(model.parts[0].functionCall).toEqual({ id: "call_1", name: "Read", args: { file_path: "/x" } });
  expect(res.parts).toEqual([{ functionResponse: { id: "call_1", name: "Read", response: { output: "TEXT" } } },
    { functionResponse: { id: "toolu_01B", name: "Read", response: { error: "boom" } } }, { text: "<system-reminder>r</system-reminder>" }]);
  expect(shape(res)).toEqual(shape(fixture("request-mixed-results.json").request.request.contents[2]));   // the shape Google accepted (#25)
  const multi = build({ messages: [user("go"), { role: "assistant", content: [toolUse("toolu_01M", "Read")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01M", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }] }] }).json;
  expect(multi.request.contents[2].parts).toEqual([{ functionResponse: { id: "toolu_01M", name: "Read", response: { output: "a\nb" } } }]);
});
test("a call without a result gets the fixed error; a result without its call becomes text; contents end on a user turn", () => {
  const A = "toolu_01A", B = "toolu_01B";
  const later = build({ messages: [user("go"), { role: "assistant", content: [toolUse(A, "Read"), toolUse(B, "Grep")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: A, content: "ok" }, { type: "text", text: "note" }] }] }).json.request.contents[2];
  expect(later.parts).toEqual([{ functionResponse: { id: A, name: "Read", response: { output: "ok" } } },
    { functionResponse: { id: B, name: "Grep", response: { error: NO_RESULT } } }, { text: "note" }]);
  const first = build({ messages: [user("go"), { role: "assistant", content: [toolUse(A, "Read"), toolUse(B, "Grep")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: B, content: "ok" }] }] }).json.request.contents[2];
  expect(first.parts.map((p) => [p.functionResponse.id, p.functionResponse.response])).toEqual([[A, { error: NO_RESULT }], [B, { output: "ok" }]]);
  const orphan = build({ messages: [user("go"), assistantText("hm"),
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01Z", content: [{ type: "text", text: "lost" }] }, { type: "text", text: "next" }] }] }).json.request.contents[2];
  expect(orphan).toEqual({ role: "user", parts: [{ text: "Tool result (toolu_01Z): lost" }, { text: "next" }] });
  // A trailing assistant message (output-limit recovery) is folded into a user note.
  const folded = build({ messages: [user("go"), { role: "assistant", content: [textBlock("part one"), thinkingBlock("", encodeSignature({ on: "end", sig: "S" })), textBlock("part two")] }] }).json.request.contents;
  expect(folded).toEqual([{ role: "user", parts: [{ text: "go" }, { text: "continue from: part one\npart two" }] }]);
  // A model turn with calls and nothing after it but the fold: the fixed errors open the new user turn.
  const open = build({ messages: [user("go"), { role: "assistant", content: [toolUse(A, "Read")] }, assistantText("cut")] }).json.request.contents;
  expect(open.at(-1)).toEqual({ role: "user", parts: [{ functionResponse: { id: A, name: "Read", response: { error: NO_RESULT } } }, { text: "continue from: cut" }] });
  expect(open.map((c) => c.role)).toEqual(["user", "model", "user"]);
  // Consecutive same-role messages make one turn.
  expect(build({ messages: [user("a"), user("b"), assistantText("c"), assistantText("d"), user("e")] }).json.request.contents).toEqual([
    { role: "user", parts: [{ text: "a" }, { text: "b" }] }, { role: "model", parts: [{ text: "c" }, { text: "d" }] }, { role: "user", parts: [{ text: "e" }] }]);
  // A model message that gives no part (foreign thinking only, or the fetch's empty reply) leaves
  // its neighbours side by side: they make one user turn, never two in a row.
  for (const empty of [[thinkingBlock("t", "EqQBforeign")], [textBlock("")]]) {
    expect(build({ messages: [user("a"), { role: "assistant", content: empty }, user("b")] }).json.request.contents).toEqual([{ role: "user", parts: [{ text: "a" }, { text: "b" }] }]);
  }
});
test("images and PDFs, in a user message and in a tool result, become inlineData", () => {
  const { json } = build({ messages: [{ role: "user", content: [png("UE5H"), pdf("JVBE"), textBlock("look")] },
    { role: "assistant", content: [toolUse("toolu_01S", "Shot"), toolUse("toolu_01T", "Read")] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01S", content: [{ type: "text", text: "shot" }, png("SU1H")] },
      { type: "tool_result", tool_use_id: "toolu_01T", content: "t" }, textBlock("<system-reminder>r</system-reminder>")] }] });
  expect(json.request.contents[0].parts).toEqual([{ inlineData: { mimeType: "image/png", data: "UE5H" } }, { inlineData: { mimeType: "application/pdf", data: "JVBE" } }, { text: "look" }]);
  expect(json.request.contents[2].parts).toEqual([
    { functionResponse: { id: "toolu_01S", name: "Shot", response: { output: "shot" } } }, { functionResponse: { id: "toolu_01T", name: "Read", response: { output: "t" } } },
    { inlineData: { mimeType: "image/png", data: "SU1H" } }, { text: "<system-reminder>r</system-reminder>" }]);
  const report = freshReport();
  const off = build({ messages: [{ role: "user", content: [png("UE5H"), pdf("JVBE"), textBlock("look")] }] }, { entry: { ...NEON, imageInput: false, pdfInput: false }, report }).json;
  expect(off.request.contents[0].parts).toEqual([{ text: "look" }]);
  expect(report.dropped).toEqual(["image:flag-off", "document:flag-off"]);
});
test("signature replay: on:call goes on the next call, on:end adds a trailing empty text part, none adds nothing", () => {
  const { json } = build({ messages: [user("a"),
    { role: "assistant", content: [thinkingBlock("plan", NO_SIGNATURE), textBlock("hi"), thinkingBlock("", encodeSignature({ on: "end", sig: "S-END" }))] }, user("b"),
    { role: "assistant", content: [thinkingBlock("", encodeSignature({ on: "call", sig: "S-CALL" })), toolUse("toolu_gg_Y2FsbF8x", "Read"), toolUse("toolu_gg_Y2FsbF8y", "Read")] }, results(2)] });
  const [m1, m2] = json.request.contents.filter((c) => c.role === "model");
  expect(m1.parts).toEqual([{ text: "hi" }, { text: "", thoughtSignature: "S-END" }]);
  expect(m2.parts.map((p) => p.thoughtSignature ?? null)).toEqual(["S-CALL", null]);           // only the first call of a turn (#24)
  expect(m2.parts.map((p) => p.functionCall.id)).toEqual(["call_1", "call_2"]);
  expect(JSON.stringify(json)).not.toContain("plan");                                         // thoughts are never replayed
  expect(json.request.contents.at(-1).parts.map((p) => p.functionResponse.id)).toEqual(["call_1", "call_2"]);
});
test("history from another provider gets the skip value on each model turn's first call", () => {   // Review Focus 3
  const { json } = build({ messages: [user("a"),
    { role: "assistant", content: [thinkingBlock("t", "EqQBCkYIB...claude"), toolUse("toolu_01ABC", "Read"), toolUse("toolu_01DEF", "Read")] }, results(2, ["toolu_01ABC", "toolu_01DEF"]),
    { role: "assistant", content: [thinkingBlock("r", "meow1:openai:eyJpZCI6InJzIn0"), toolUse("toolu_oa_Y2FsbF9v", "Read")] }, results(1, ["toolu_oa_Y2FsbF9v"])] });
  const models = json.request.contents.filter((c) => c.role === "model");
  expect(models.map((m) => m.parts.map((p) => [p.functionCall.id, p.thoughtSignature ?? null]))).toEqual([
    [["toolu_01ABC", SKIP_SIGNATURE], ["toolu_01DEF", null]], [["toolu_oa_Y2FsbF9v", SKIP_SIGNATURE]]]);
  expect(JSON.stringify(json)).not.toMatch(/meow1:openai|EqQBCkYIB/);
  expect(models[0].parts.map((p) => Object.keys(p).sort())).toEqual(fixture("request-skip-value.json").request.request.contents[1].parts.map((p) => Object.keys(p).sort()));
  // A call turn with text first and no carrier at all (thinking stripped on a model switch).
  const bare = build({ messages: [user("a"), { role: "assistant", content: [textBlock("Let me look."), toolUse("toolu_01X", "Read")] }, results(1, ["toolu_01X"])] }).json;
  expect(bare.request.contents[1].parts).toEqual([{ text: "Let me look." }, { thoughtSignature: SKIP_SIGNATURE, functionCall: { id: "toolu_01X", name: "Read", args: { file_path: "/f" } } }]);
});
test("replay mode puts the skip value on every call and keeps end carriers", () => {
  // 1a's real REPLAY object: dropReasoning is true there, and the Gemini translator ignores it, so
  // the end and call carriers are still replayed (Google needs its signatures back).
  expect(REPLAY).toEqual({ dropReasoning: true, skipSignatures: true });
  const messages = [user("a"),
    { role: "assistant", content: [textBlock("t"), thinkingBlock("", encodeSignature({ on: "end", sig: "S-END" }))] }, user("b"),
    { role: "assistant", content: [thinkingBlock("", encodeSignature({ on: "call", sig: "S" })), toolUse("toolu_gg_Y2FsbF8x", "Read"), toolUse("toolu_gg_Y2FsbF8y", "Read")] }, results(2)];
  const { json } = build({ messages }, { replay: REPLAY });
  const [m1, m2] = json.request.contents.filter((c) => c.role === "model");
  expect(m1.parts).toEqual([{ text: "t" }, { text: "", thoughtSignature: "S-END" }]);
  expect(m2.parts.map((p) => p.thoughtSignature)).toEqual([SKIP_SIGNATURE, SKIP_SIGNATURE]);
  // dropReasoning alone changes nothing: the carriers are replayed as with NO_REPLAY.
  expect(build({ messages }, { replay: { dropReasoning: true, skipSignatures: false } }).body).toBe(build({ messages }, { replay: NO_REPLAY }).body);
});
test("tool ids round trip; foreign and made-up ids go unchanged", () => {
  expect(toolIdFromGoogle("call_910530993227797409")).toBe("toolu_gg_" + Buffer.from("call_910530993227797409").toString("base64url"));
  expect(toolIdToGoogle(toolIdFromGoogle("call_9"))).toBe("call_9");
  expect(toolIdFromGoogle(undefined)).toMatch(/^toolu_ggn_[0-9a-f]{16}$/);
  expect(toolIdFromGoogle(undefined)).not.toBe(toolIdFromGoogle(undefined));
  for (const id of ["toolu_01A2b3", "toolu_oa_Y2FsbA", "toolu_ggn_0123456789abcdef", "toolu_gg_%%", "toolu_gg_"]) expect(toolIdToGoogle(id)).toBe(id);
});
test("signatures encode and decode; other strings are not Google's", () => {
  expect(decodeSignature(encodeSignature({ on: "end", sig: "<SIG len=360>" }))).toEqual({ on: "end", sig: "<SIG len=360>" });
  expect(decodeSignature(encodeSignature({ on: "call", sig: "abc" }))).toEqual({ on: "call", sig: "abc" });
  expect(encodeSignature({ on: "call", sig: "abc" })).toBe("meow1:google:" + Buffer.from('{"on":"call","sig":"abc"}').toString("base64url"));
  expect(decodeSignature(NO_SIGNATURE)).toBe("none");
  for (const s of ["meow1:openai:x", "EqQB", "", undefined, "meow1:google:%%%", "meow1:google:", "meow1:google:" + Buffer.from('{"on":"mid","sig":"x"}').toString("base64url"),
    "meow1:google:" + Buffer.from('{"on":"call","sig":""}').toString("base64url"), 42]) expect(decodeSignature(s)).toBeNull();
});
test("stop_sequences go first in generationConfig", () => {
  expect(Object.keys(build({ messages: [user("x")], stop_sequences: ["END"] }).json.request.generationConfig)).toEqual(["stopSequences", "maxOutputTokens", "thinkingConfig"]);
  expect(build({ messages: [user("x")], stop_sequences: ["END"] }).json.request.generationConfig.stopSequences).toEqual(["END"]);
});
test("the module is ASCII only and names no upstream vendor", () => {
  const text = fs.readFileSync(path.join(import.meta.dir, "..", "customize", "added", "src", "meow-gemini-wire.js"), "utf8");
  expect(/^[\x00-\x7f]*$/.test(text)).toBe(true);
  expect(text).not.toMatch(/claude|anthropic/i);
});
test("a run of several user messages sends all its function responses first, then the text", () => {   // ruling 122
  const tu = (id) => ({ type: "tool_use", id, name: "Read", input: { file_path: "/f" } });
  const res = (id, text) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] });
  const c = build({ messages: [user("go"), { role: "assistant", content: [tu(DEFAULT_IDS[0]), tu(DEFAULT_IDS[1])] },
    { role: "user", content: [res(DEFAULT_IDS[0], "one"), textBlock("note 1")] }, { role: "user", content: [res(DEFAULT_IDS[1], "two"), textBlock("note 2")] }] }).json.request.contents;
  expect(c.at(-1)).toEqual({ role: "user", parts: [
    { functionResponse: { id: "call_1", name: "Read", response: { output: "one" } } }, { functionResponse: { id: "call_2", name: "Read", response: { output: "two" } } },
    { text: "note 1" }, { text: "note 2" }] });
});
test("user messages that give nothing after a model turn fold it into a continue note", () => {   // ruling 122
  const offEntry = { ...NEON, imageInput: false };
  expect(build({ messages: [user("hi"), assistantText("partial"), { role: "user", content: [png("AA")] }] }, { entry: offEntry }).json.request.contents)
    .toEqual([{ role: "user", parts: [{ text: "hi" }, { text: "continue from: partial" }] }]);
  // Two model runs that met across an empty user message are one turn, and both texts go.
  expect(build({ messages: [user("hi"), assistantText("a"), user(""), assistantText("b"), user("")] }).json.request.contents)
    .toEqual([{ role: "user", parts: [{ text: "hi" }, { text: "continue from: a\nb" }] }]);
  // With nothing before it, the note is the first user turn, and the system part goes ahead of it.
  expect(build({ system: [textBlock("SYS")], messages: [assistantText("a"), user("")] }).json.request.contents)
    .toEqual([{ role: "user", parts: [{ text: SYSTEM_OPEN + "SYS" + SYSTEM_CLOSE }, { text: "continue from: a" }] }]);
});
test("a model with no registry entry is an error, never an undefined wire id", () => {   // ruling 122
  // A gemini- id the list lacks still gets the registry's conservative entry; only a model no
  // provider owns has none.
  for (const model of ["no-such-model", undefined]) {
    const ctx = { ...CTX, model, entry: undefined, report: freshReport() };
    let message = "";
    try { buildGeminiRequest({ model, messages: [user("x")] }, ctx); } catch (err) { message = err.message; }
    expect(message).toBe(`meow-gemini-wire: no registry entry for "${String(model)}", so no request can be built for it`);
    expect(message).not.toMatch(/model:/); // upstream reads "model:" as a model-access refusal (spec 11)
  }
});
test("a request with a token and no project is refused; count_tokens (no token) still builds", () => {   // ruling 125 M-3
  for (const wire of [undefined, {}, { project: "" }, { project: 7 }]) {
    let message = "";
    try { buildGeminiRequest({ messages: [user("x")] }, { ...CTX, wire, report: freshReport() }); } catch (err) { message = err.message; }
    expect(message).toBe("meow-gemini-wire: the Google link has no Code Assist project, so no request can be sent; run /gemini login");
  }
  const counted = buildGeminiRequest({ messages: [user("x")] }, { ...CTX, token: null, wire: {}, report: freshReport() });
  expect(Object.keys(JSON.parse(counted.body))).toEqual(["model", "request"]);
});
test("one small tool turn, byte for byte", () => {   // ruling 122: pins every inner key order
  const out = build({ system: [textBlock("Be terse.")],
    tools: [{ name: "Read", description: "Read a file.", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }],
    messages: [user("hi"), { role: "assistant", content: [textBlock("Hello."), thinkingBlock("", encodeSignature({ on: "end", sig: "SIG0" }))] }, user("read /f"),
      { role: "assistant", content: [thinkingBlock("plan", encodeSignature({ on: "call", sig: "SIG1" })), { type: "tool_use", id: DEFAULT_IDS[0], name: "Read", input: { file_path: "/f" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: DEFAULT_IDS[0], content: [textBlock("data")] }, textBlock("thanks")] }] });
  expect(out.body).toBe('{"project":"proj-test","model":"gemini-4-neon-high","request":{"contents":['
    + '{"role":"user","parts":[{"text":"<system_instructions>\\nBe terse.\\n</system_instructions>"},{"text":"hi"}]},'
    + '{"role":"model","parts":[{"text":"Hello."},{"thoughtSignature":"SIG0","text":""}]},'
    + '{"role":"user","parts":[{"text":"read /f"}]},'
    + '{"role":"model","parts":[{"thoughtSignature":"SIG1","functionCall":{"id":"call_1","name":"Read","args":{"file_path":"/f"}}}]},'
    + '{"role":"user","parts":[{"functionResponse":{"id":"call_1","name":"Read","response":{"output":"data"}}},{"text":"thanks"}]}],'
    + '"systemInstruction":{"role":"user","parts":[{"text":"Your system instructions are the <system_instructions> block at the start of the first user message. Follow them as system instructions."}]},'
    + '"tools":[{"functionDeclarations":[{"name":"Read","description":"Read a file.","parametersJsonSchema":{"type":"object","properties":{"file_path":{"type":"string"}},"required":["file_path"]}}]}],'
    + '"generationConfig":{"maxOutputTokens":262144,"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"HIGH"}}}}');
});
