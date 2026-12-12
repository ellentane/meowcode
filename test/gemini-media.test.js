import "./support/gemini-env.js";
// Gemini hears and watches media files (patch 90; meow-gemini-media.js, meow-gemini-read.js):
// which files are audio or video (the extension, checked by the first bytes), how long they are
// and what they cost, the per-file limit and the refusals, which models take them (the list's
// word, else the docs facts), the tool_result a read maps to, the note every other model gets in
// its place, and the line Read's description gains. No tree or binary needed.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  MEDIA_FILE_LIMIT, MEDIA_FORMATS, carryMedia, describeBytes, extensionsOf, formatOfExtension, isMediaBlock, mediaBlockTokens, mediaFormatOf,
  mediaLeftOut, mediaReadNote, mediaSeconds, mediaTokens, sniffMedia, takesMedia, describeMedia,
} from "../customize/added/src/meow-gemini-media.js";
import { isMediaResult, mediaKindFor, mediaResultLine, mediaToolResult, readMediaResult, readsMedia, stripMediaForStorage } from "../customize/added/src/meow-gemini-read.js";
import { googleListedRows } from "../customize/added/src/meow-gemini-models.js";
import { _resetRegistry, buildRegistry, registryEntry } from "../customize/added/src/meow-models.js";
import { CONSERVATIVE } from "../customize/added/src/meow-models-hand.js";
import { GOOGLE_ROWS, configDir, fixture, seedGoogle } from "./support/gemini-env.js";

const MEDIA = path.join(import.meta.dir, "fixtures", "media");
const WAV = fs.readFileSync(path.join(MEDIA, "tone.wav"));
const MP4 = fs.readFileSync(path.join(MEDIA, "clip.mp4"));

const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : Buffer.from(p))));
// A minimal header of each format, as its sniffer reads it.
const HEADS = {
  wav: bytes("RIFF", [0, 0, 0, 0], "WAVE"),
  mp3: bytes("ID3", [4, 0, 0, 0, 0, 0, 0]),
  aiff: bytes("FORM", [0, 0, 0, 0], "AIFF"),
  aac: bytes([0xff, 0xf1, 0x50, 0x80]),
  ogg: bytes("OggS", [0]),
  flac: bytes("fLaC", [0]),
  m4a: bytes([0, 0, 0, 0x20], "ftypM4A "),
  mp4: bytes([0, 0, 0, 0x20], "ftypisom"),
  mov: bytes([0, 0, 0, 0x08], "wide"),
  "3gp": bytes([0, 0, 0, 0x20], "ftyp3gp4"),
  webm: bytes([0x1a, 0x45, 0xdf, 0xa3, 0]),
  avi: bytes("RIFF", [0, 0, 0, 0], "AVI "),
  flv: bytes("FLV", [1]),
  mpeg: bytes([0, 0, 1, 0xba]),
  wmv: bytes([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]),
};

describe("formats", () => {
  test("the extension names the format and its mime type; case and a leading dot don't matter", () => {
    expect(mediaFormatOf("/a/b/Tone.WAV")).toMatchObject({ kind: "audio", mimeType: "audio/wav" });
    expect(mediaFormatOf("/a/clip.mp4")).toMatchObject({ kind: "video", mimeType: "video/mp4" });
    expect(formatOfExtension(".MOV")).toMatchObject({ kind: "video", mimeType: "video/mov" });
    expect(formatOfExtension("opus")).toMatchObject({ kind: "audio", mimeType: "audio/ogg" });
    for (const p of ["/a/notes.txt", "/a/pic.png", "/a/doc.pdf", "/a/noext", "/a/.wav", "/a/x.wav.txt"]) expect(mediaFormatOf(p)).toBeNull();
    expect(extensionsOf("audio")).toEqual(["wav", "mp3", "aif", "aiff", "aac", "ogg", "oga", "opus", "flac", "m4a"]);
    expect(extensionsOf("video")).toEqual(["mp4", "m4v", "mov", "3gp", "webm", "avi", "flv", "mpeg", "mpg", "wmv"]);
  });

  test("Gemini's own mime types: every one is on its audio or video understanding list", () => {
    const AUDIO = ["audio/wav", "audio/mp3", "audio/aiff", "audio/aac", "audio/ogg", "audio/flac", "audio/mpeg", "audio/m4a", "audio/l16", "audio/opus", "audio/alaw", "audio/mulaw", "audio/webm"];
    const VIDEO = ["video/mp4", "video/mpeg", "video/mov", "video/avi", "video/x-flv", "video/mpg", "video/webm", "video/wmv", "video/3gpp"];
    for (const f of Object.values(MEDIA_FORMATS)) expect(f.kind === "audio" ? AUDIO : VIDEO).toContain(f.mimeType);
  });

  test("the magic number must match the extension's format", () => {
    for (const [ext, head] of Object.entries(HEADS)) {
      expect({ ext, ok: sniffMedia(formatOfExtension(ext), head) }).toEqual({ ext, ok: true });
      // a text file, and another format's bytes, under this extension
      expect(sniffMedia(formatOfExtension(ext), Buffer.from("<html>not media</html>"))).toBe(false);
    }
    expect(sniffMedia(formatOfExtension("wav"), HEADS.avi)).toBe(false);   // RIFF, but AVI
    expect(sniffMedia(formatOfExtension("mp4"), HEADS.webm)).toBe(false);
    expect(sniffMedia(formatOfExtension("wav"), Buffer.alloc(0))).toBe(false);
    expect(sniffMedia(formatOfExtension("wav"), WAV)).toBe(true);
    expect(sniffMedia(formatOfExtension("mp4"), MP4)).toBe(true);
    expect([describeBytes(Buffer.from("hello\n")), describeBytes(HEADS.webm), describeBytes(Buffer.from([0, 1, 2, 3]))]).toEqual(["text", "WebM data", "unknown binary data"]);
  });
});

describe("length and tokens", () => {
  test("the fixtures' lengths come from their headers", () => {
    expect(mediaSeconds(formatOfExtension("wav"), WAV)).toBeCloseTo(0.25, 3);
    expect(mediaSeconds(formatOfExtension("mp4"), MP4)).toBeCloseTo(1, 2);
    expect(mediaSeconds(formatOfExtension("webm"), HEADS.webm)).toBeNull();   // no length reader: by size
    expect(mediaSeconds(formatOfExtension("mp4"), Buffer.from("junk"))).toBeNull();
  });

  test("an mp3's length from its first frame's bit rate, a flac's from STREAMINFO", () => {
    const frame = bytes([0xff, 0xfb, 0x90, 0x64]);   // MPEG-1 layer III, 128 kbit/s
    const mp3 = Buffer.concat([frame, Buffer.alloc(16000 * 3 - 4)]);
    expect(mediaSeconds(formatOfExtension("mp3"), mp3)).toBeCloseTo(3, 3);
    const info = Buffer.alloc(18);
    // 44100 Hz, 441000 samples: 10 s
    info[10] = 0x0a; info[11] = 0xc4; info[12] = 0x40; info.writeUInt32BE(441000, 14);
    const flac = Buffer.concat([Buffer.from("fLaC"), Buffer.from([0x80, 0, 0, 18]), info]);
    expect(mediaSeconds(formatOfExtension("flac"), flac)).toBeCloseTo(10, 3);
  });

  test("Gemini's rates: 32 tokens a second of audio, 100 of video; by size when the length is unknown", () => {
    expect(mediaTokens("audio", 60, 0)).toBe(1920);
    expect(mediaTokens("video", 10, 0)).toBe(1000);
    expect(mediaTokens("audio", null, 16000 * 10)).toBe(320);
    expect(mediaTokens("video", null, 125000 * 2)).toBe(200);
    expect(mediaTokens("audio", 0.01, 0)).toBe(1);
    // a block counts as its recorded tokens, else by size; never as its base64's length
    expect(mediaBlockTokens({ type: "meow_media", kind: "audio", tokens: 8 })).toBe(8);
    expect(mediaBlockTokens({ type: "meow_media", kind: "video", source: { data: "A".repeat(4 * 125000) } })).toBeLessThan(400);
  });
});

// A file handle over `buf`, as upstream's io() gives one.
const handleOver = (buf, { file = true } = {}) => ({
  handle: {
    stat: async () => ({ isFile: () => file, size: buf.length }),
    read: async (into, at, length, position) => {
      const n = Math.max(0, Math.min(length, buf.length - position));
      buf.copy(into, at, position, position + n);
      return { bytesRead: n };
    },
  },
});

describe("Read's media result", () => {
  test("a wav and an mp4 come back whole, with their mime types and an estimate", async () => {
    const a = await readMediaResult(handleOver(WAV), {}, "/w/tone.wav", "wav");
    expect(a.data).toEqual({ type: "meow_media", file: { filePath: "/w/tone.wav", base64: WAV.toString("base64"), mediaType: "audio/wav", kind: "audio", originalSize: WAV.length, tokens: 8 } });
    const v = await readMediaResult(handleOver(MP4), {}, "/w/clip.mp4", "mp4");
    expect(v.data.file).toMatchObject({ mediaType: "video/mp4", kind: "video", originalSize: MP4.length, tokens: 100 });
    expect(Buffer.from(v.data.file.base64, "base64").equals(MP4)).toBe(true);
  });

  test("refusals are errors with the reason: over the limit (size and limit named), empty, not a file, wrong content", async () => {
    const big = { handle: { stat: async () => ({ isFile: () => true, size: MEDIA_FILE_LIMIT + 1 }), read: async () => { throw new Error("must not read"); } } };
    await expect(readMediaResult(big, {}, "/w/long.mp4", "mp4")).rejects.toThrow("Video file is too large to read: /w/long.mp4 is 20.0 MB, and Gemini takes audio and video inline up to 20.0 MB per file");
    await expect(readMediaResult(handleOver(Buffer.alloc(0)), {}, "/w/e.wav", "wav")).rejects.toThrow("Audio file is empty: /w/e.wav");
    await expect(readMediaResult(handleOver(WAV, { file: false }), {}, "/w/d.wav", "wav")).rejects.toThrow("is not a regular file");
    await expect(readMediaResult(handleOver(Buffer.from("<html>login</html>")), {}, "/w/x.mp3", "mp3")).rejects.toThrow("/w/x.mp3 has a .mp3 extension, but its content is not MP3 (it looks like text), so it was not sent.");
    await expect(readMediaResult(handleOver(MP4), {}, "/w/clip.wav", "wav")).rejects.toThrow("its content is not WAV (it looks like MP4-family (ISO media) data)");
  });

  test("the tool_result: a line, then the media block; stored without its bytes", async () => {
    const { data } = await readMediaResult(handleOver(WAV), {}, "/w/tone.wav", "wav");
    expect(isMediaResult(data)).toBe(true);
    const block = mediaToolResult(data, "toolu_1");
    expect(block.tool_use_id).toBe("toolu_1");
    expect(block.content[0]).toEqual({ type: "text", text: "Audio file read: /w/tone.wav (3.9 KB, audio/wav). The audio itself follows." });
    expect(block.content[1]).toEqual({ type: "meow_media", kind: "audio", path: "/w/tone.wav", bytes: WAV.length, tokens: 8, source: { type: "base64", media_type: "audio/wav", data: WAV.toString("base64") } });
    const stored = stripMediaForStorage(data);
    expect(stored.file.base64).toBe("");
    expect(stripMediaForStorage(stored)).toBe(stored);
    expect(mediaToolResult(stored, "toolu_1").content).toBe("Audio file read: /w/tone.wav (3.9 KB, audio/wav). The audio is no longer held here; read the file again to hear it.");
    expect(mediaResultLine(data)).toBe("Read audio (3.9 KB)");
    expect(isMediaResult({ type: "image", file: {} })).toBe(false);
  });
});

describe("which models take media", () => {
  beforeEach(() => { seedGoogle(configDir); _resetRegistry(); });
  afterEach(() => {
    fs.rmSync(path.join(configDir, "providers"), { recursive: true, force: true });
    _resetRegistry();
  });

  test("Antigravity's list states video (supportsVideo), not audio: a row carries videoInput only", () => {
    const rows = googleListedRows(fixture("fetchAvailableModels.json"));
    for (const row of rows) expect([row.videoInput, "audioInput" in row]).toEqual([true, false]);
    const body = structuredClone(fixture("fetchAvailableModels.json"));
    for (const id of ["gemini-4-carbon-low", "gemini-4-carbon-medium", "gemini-4-carbon-high"]) {
      body.models[id].supportsVideo = false;
      body.models[id].supportedMimeTypes["audio/mpeg"] = true;
    }
    const carbon = googleListedRows(body).find((r) => r.id === "gemini-4-carbon");
    expect([carbon.videoInput, carbon.audioInput]).toEqual([false, true]);
  });

  test("the list's word wins; where it says nothing, the docs page's input kinds decide; else no", () => {
    const facts = { "gemini-x": { provider: "google", modalities: ["text", "image", "audio", "video"] }, "gemini-y": { provider: "google", modalities: ["text", "image"] } };
    const reg = buildRegistry({
      handKept: {}, facts, fakeEnabled: false,
      listed: { google: [{ id: "gemini-x", effortLevels: ["low"], defaultEffort: "low", imageInput: true, pdfInput: true, videoInput: false }, { id: "gemini-z", effortLevels: ["low"], defaultEffort: "low", imageInput: true, pdfInput: true }] },
    });
    expect([reg.get("gemini-x").audioInput, reg.get("gemini-x").videoInput]).toEqual([true, false]);
    expect([reg.get("gemini-y").audioInput, reg.get("gemini-y").videoInput]).toEqual([false, false]);
    expect([reg.get("gemini-z").audioInput, reg.get("gemini-z").videoInput]).toEqual([CONSERVATIVE.google.audioInput, CONSERVATIVE.google.videoInput]);
  });

  test("the listed Gemini models take both; first-party, GPT, fake and unknown models take none", () => {
    expect(GOOGLE_ROWS.length).toBe(3);
    for (const { id } of GOOGLE_ROWS) {
      expect([registryEntry(id).audioInput, registryEntry(id).videoInput]).toEqual([true, true]);
      expect([takesMedia(id, "audio"), takesMedia(id, "video"), takesMedia(`${id}[1m]`, "video")]).toEqual([true, true, true]);
    }
    for (const model of ["claude-opus-5-5", "opus", "gpt-6.2-sol", "fake-sol", undefined, "", { model: "claude-opus-5-5" }]) {
      expect([takesMedia(model, "audio"), takesMedia(model, "video")]).toEqual([false, false]);
    }
    expect(takesMedia("gemini-4-neon", "image")).toBe(false);
  });

  // The patch passes the acting model (actingModelStrict of the call's context: a subagent's own
  // model, else the main loop's); test/gemini-media-patch.test.js runs it on the built tree.
  test("the model making the call decides, by the file's kind", () => {
    expect([readsMedia("gemini-4-neon", "/w/a.wav"), readsMedia("gemini-4-neon", "/w/a.MP4"), mediaKindFor("gemini-4-neon", "mp4"), mediaKindFor("gemini-4-carbon", "wav")]).toEqual([true, true, "video", "audio"]);
    for (const model of ["claude-opus-5-5", "gpt-6.2-sol", "fake-sol", undefined]) expect([readsMedia(model, "/w/a.wav"), mediaKindFor(model, "mp4")]).toEqual([false, null]);
    expect([readsMedia("gemini-4-neon", "/w/a.txt"), readsMedia("gemini-4-neon", "/w/a.png"), mediaKindFor("gemini-4-neon", "pdf")]).toEqual([false, false, null]);
  });

  test("Read's description names the media only for a model that takes it", () => {
    const base = () => "Reads a file.";
    expect(describeMedia("gemini-4-neon", base)).toBe("Reads a file.\n- This tool can read audio files (wav, mp3, aif, aiff, aac, ogg, oga, opus, flac, m4a) and video files (mp4, m4v, mov, 3gp, webm, avi, flv, mpeg, mpg, wmv), up to 20.0 MB each. The file itself comes back, so you hear the audio and watch the video rather than read a description of it.");
    for (const model of ["claude-opus-5-5", "gpt-6.2-sol", "fake-sol"]) expect(mediaReadNote(model)).toBe("");
    // inside the builder the guard says no, so the builder's own call does not recurse
    expect(describeMedia("gemini-4-neon", () => `x${mediaReadNote("gemini-4-neon")}`).startsWith("x\n- This tool")).toBe(true);
  });
});

describe("every request upstream sends: carryMedia", () => {
  beforeEach(() => { seedGoogle(configDir); _resetRegistry(); });
  afterEach(() => {
    fs.rmSync(path.join(configDir, "providers"), { recursive: true, force: true });
    _resetRegistry();
  });
  const media = (kind) => ({ type: "meow_media", kind, path: `/w/f.${kind === "video" ? "mp4" : "wav"}`, bytes: 4044, tokens: 8, source: { type: "base64", media_type: kind === "video" ? "video/mp4" : "audio/wav", data: "AAAA" } });
  const body = (model) => ({
    model,
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "read" }, media("audio")] }, media("video")] },
    ],
  });

  test("a model that takes media gets the body as it is, the same object", () => {
    const b = body("gemini-4-neon");
    expect(carryMedia(b)).toBe(b);
    const plain = { model: "claude-opus-5-5", messages: [{ role: "user", content: "hi" }] };
    expect(carryMedia(plain)).toBe(plain);
    expect(carryMedia(null)).toBeNull();
  });

  test("any other model gets a note in each one's place, and the body it was given is left as it was", () => {
    for (const model of ["claude-opus-5-5", "gpt-6.2-sol"]) {
      const b = body(model);
      const before = JSON.stringify(b);
      const out = carryMedia(b);
      expect(JSON.stringify(b)).toBe(before);
      expect(JSON.stringify(out)).not.toContain("meow_media");
      expect(out.messages[2].content[0].content[1]).toEqual({ type: "text", text: "[Audio file /w/f.wav (3.9 KB) is not included: the model answering now does not take audio.]" });
      expect(out.messages[2].content[1]).toEqual({ type: "text", text: "[Video file /w/f.mp4 (3.9 KB) is not included: the model answering now does not take video.]" });
      expect(out.messages[0]).toBe(b.messages[0]);
    }
    expect(isMediaBlock(media("audio"))).toBe(true);
    expect(mediaLeftOut(media("video"), "budget")).toBe("[Video file /w/f.mp4 (3.9 KB) is left out of this request: the audio and video one request carries stay under 20.0 MB, and newer media came after it. Read the file again to watch it.]");
  });
});
