// Audio and video for Gemini (patch 91-gemini-media.js): when the model making a Read call is a
// Gemini model whose registry entry takes audio or video, Read returns the media file itself
// (meow-gemini-read.js), and the Gemini translator (meow-gemini-wire.js) sends it as inlineData.
// This module holds what both share and imports nothing of upstream's. ASCII only.
//
// The media travels as a block type of our own, MEDIA_BLOCK, inside the Read call's tool_result:
//   { type: "meow_media", kind: "audio" | "video", path, bytes, tokens,
//     source: { type: "base64", media_type, data } }
// Read makes one only when the acting model takes that kind (actingModelStrict: the main loop's
// model, or a subagent's own). Upstream's own API never sees one: carryMedia runs on every request
// body upstream sends (the patch puts it at the head of the step that inlines tool references) and
// turns each block the request's model does not take into a text note that says what was left out,
// so a session that moves to a first-party or GPT model after a Gemini model listened to a file
// still sends a valid request. On any other model Read behaves as upstream's: the binary-file refusal.
//
// Formats: the extension picks the format, and the first bytes must match it (a magic-number
// check), so a renamed or broken file gets a clear tool error, never a request Google refuses.
// Limits: MEDIA_FILE_LIMIT per file, read inline (the Code Assist route has no upload path), and
// REQUEST_MEDIA_BUDGET for all the media one request carries: the translator leaves the oldest
// media out, with a note in its place, when a conversation holds more.
// Tokens: each block carries an estimate (Gemini's documented rates: 32 tokens per second of audio,
// about 100 per second of video at the default resolution), so upstream's context meter counts it
// at its cost and not at the length of its base64 text.
import { foreignProviderOf, registryEntry } from "./meow-models.js";

export const MEDIA_BLOCK = "meow_media";
export const MEDIA_RESULT = "meow_media";

const MIB = 1024 * 1024;
export const MEDIA_FILE_LIMIT = 20 * MIB;
export const REQUEST_MEDIA_BUDGET = 20 * MIB;

export const AUDIO_TOKENS_PER_SECOND = 32;
export const VIDEO_TOKENS_PER_SECOND = 100;
// Rates for a file whose length can't be read from its header: 128 kbit/s audio, 1 Mbit/s video.
const AUDIO_BYTES_PER_SECOND = 16000;
const VIDEO_BYTES_PER_SECOND = 125000;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---- formats -----------------------------------------------------------------------------------

const ascii = (bytes, at, text) => bytes.length >= at + text.length && bytes.toString("latin1", at, at + text.length) === text;
const riff = (form) => (b) => ascii(b, 0, "RIFF") && ascii(b, 8, form);
const iff = (b) => ascii(b, 0, "FORM") && (ascii(b, 8, "AIFF") || ascii(b, 8, "AIFC"));
const mp3 = (b) => ascii(b, 0, "ID3") || (b.length > 2 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && ((b[1] >> 1) & 3) === 1);
const adts = (b) => ascii(b, 0, "ADIF") || (b.length > 1 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0);
const ogg = (b) => ascii(b, 0, "OggS");
const flac = (b) => ascii(b, 0, "fLaC");
const isoBox = (b) => ascii(b, 4, "ftyp");
// QuickTime files may open on another top-level atom than ftyp.
const quicktime = (b) => ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].some((atom) => ascii(b, 4, atom));
const ebml = (b) => b.length > 3 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
const flv = (b) => ascii(b, 0, "FLV");
const mpegPs = (b) => b.length > 3 && b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] === 0xba || b[3] === 0xb3);
const asf = (b) => b.length > 7 && b.subarray(0, 8).equals(Buffer.from([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]));

// extension -> { kind, mimeType, label, sniff, length }; mime types as Gemini's audio and video
// understanding pages list them.
const F = (kind, mimeType, label, sniff, length = null) => Object.freeze({ kind, mimeType, label, sniff, length });
export const MEDIA_FORMATS = Object.freeze({
  wav: F("audio", "audio/wav", "WAV", riff("WAVE"), "wav"),
  mp3: F("audio", "audio/mp3", "MP3", mp3, "mp3"),
  aif: F("audio", "audio/aiff", "AIFF", iff),
  aiff: F("audio", "audio/aiff", "AIFF", iff),
  aac: F("audio", "audio/aac", "AAC", adts),
  ogg: F("audio", "audio/ogg", "Ogg", ogg),
  oga: F("audio", "audio/ogg", "Ogg", ogg),
  opus: F("audio", "audio/ogg", "Ogg Opus", ogg),
  flac: F("audio", "audio/flac", "FLAC", flac, "flac"),
  m4a: F("audio", "audio/m4a", "M4A", isoBox, "iso"),
  mp4: F("video", "video/mp4", "MP4", isoBox, "iso"),
  m4v: F("video", "video/mp4", "MP4", isoBox, "iso"),
  mov: F("video", "video/mov", "QuickTime", quicktime, "iso"),
  "3gp": F("video", "video/3gpp", "3GP", isoBox, "iso"),
  webm: F("video", "video/webm", "WebM", ebml),
  avi: F("video", "video/avi", "AVI", riff("AVI ")),
  flv: F("video", "video/x-flv", "FLV", flv),
  mpeg: F("video", "video/mpeg", "MPEG", mpegPs),
  mpg: F("video", "video/mpg", "MPEG", mpegPs),
  wmv: F("video", "video/wmv", "WMV", asf),
});

export const extensionsOf = (kind) => Object.keys(MEDIA_FORMATS).filter((ext) => MEDIA_FORMATS[ext].kind === kind);

// The format an extension names ("wav", ".WAV"), or null.
export function formatOfExtension(ext) {
  const key = String(ext ?? "").toLowerCase().replace(/^\./, "");
  return Object.hasOwn(MEDIA_FORMATS, key) ? MEDIA_FORMATS[key] : null;
}

// The format a path's extension names, or null.
export function mediaFormatOf(filePath) {
  const name = String(filePath ?? "").split(/[\\/]/).pop();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? formatOfExtension(name.slice(dot + 1)) : null;
}

// Whether `bytes` start as `format` says they must.
export const sniffMedia = (format, bytes) => Buffer.isBuffer(bytes) && bytes.length > 0 && format.sniff(bytes) === true;

// What the first bytes look like, for a refusal: a known media format, text, or unknown binary.
export function describeBytes(bytes) {
  if (isoBox(bytes)) return "MP4-family (ISO media) data";
  const seen = Object.values(MEDIA_FORMATS).find((f) => f.sniff(bytes));
  if (seen) return `${seen.label} data`;
  const head = bytes.subarray(0, 512);
  return head.length && head.every((c) => c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127)) ? "text" : "unknown binary data";
}

// ---- length and tokens -------------------------------------------------------------------------

function wavSeconds(b) {
  let byteRate = 0;
  for (let at = 12; at + 8 <= b.length;) {
    const id = b.toString("latin1", at, at + 4), size = b.readUInt32LE(at + 4);
    if (id === "fmt " && at + 20 <= b.length) byteRate = b.readUInt32LE(at + 16);
    if (id === "data") return byteRate > 0 ? Math.min(size, b.length - at - 8) / byteRate : null;
    at += 8 + size + (size & 1);
  }
  return null;
}

const MP3_KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
// A constant bit rate read from the first frame header (a VBR file is estimated at that rate too).
function mp3Seconds(b) {
  let at = 0;
  if (ascii(b, 0, "ID3") && b.length >= 10) at = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f));
  for (const end = Math.min(b.length - 3, at + 65536); at < end; at++) {
    if (b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0 || ((b[at + 1] >> 1) & 3) !== 1) continue;
    const version = (b[at + 1] >> 3) & 3;
    const kbps = MP3_KBPS[version === 3 ? 1 : 2][b[at + 2] >> 4];
    if (kbps) return ((b.length - at) * 8) / (kbps * 1000);
  }
  return null;
}

function flacSeconds(b) {
  if (b.length < 8 + 18 || (b[4] & 0x7f) !== 0) return null; // STREAMINFO is the first block
  const s = 8;
  const rate = (b[s + 10] << 12) | (b[s + 11] << 4) | (b[s + 12] >> 4);
  const samples = (b[s + 13] & 0x0f) * 2 ** 32 + b.readUInt32BE(s + 14);
  return rate > 0 && samples > 0 ? samples / rate : null;
}

// The movie header's duration of an ISO base media file (MP4, M4A, MOV, 3GP).
function isoSeconds(b) {
  const boxes = function* (from, to) {
    for (let at = from; at + 8 <= to;) {
      let size = b.readUInt32BE(at), head = 8;
      if (size === 1 && at + 16 <= to) { size = Number(b.readBigUInt64BE(at + 8)); head = 16; }
      else if (size === 0) size = to - at;
      if (size < head || at + size > to) return;
      yield { type: b.toString("latin1", at + 4, at + 8), start: at + head, end: at + size };
      at += size;
    }
  };
  for (const box of boxes(0, b.length)) {
    if (box.type !== "moov") continue;
    for (const child of boxes(box.start, box.end)) {
      if (child.type !== "mvhd") continue;
      const v = b[child.start];
      const [scaleAt, long] = v === 1 ? [child.start + 20, true] : [child.start + 12, false];
      if (scaleAt + (long ? 12 : 8) > child.end) return null;
      const scale = b.readUInt32BE(scaleAt);
      const duration = long ? Number(b.readBigUInt64BE(scaleAt + 4)) : b.readUInt32BE(scaleAt + 4);
      return scale > 0 && duration > 0 && duration !== 0xffffffff ? duration / scale : null;
    }
  }
  return null;
}

const LENGTH = { wav: wavSeconds, mp3: mp3Seconds, flac: flacSeconds, iso: isoSeconds };

// The media's length in seconds from its header, or null when the format's header gives none.
export function mediaSeconds(format, bytes) {
  try {
    const read = format.length ? LENGTH[format.length] : null;
    const seconds = read ? read(bytes) : null;
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch {
    return null;
  }
}

// Gemini's tokens for `kind` media of `seconds` (or, without a length, of `bytes` at a common rate).
export function mediaTokens(kind, seconds, bytes) {
  const video = kind === "video";
  const length = Number.isFinite(seconds) && seconds > 0 ? seconds : Math.max(0, bytes || 0) / (video ? VIDEO_BYTES_PER_SECOND : AUDIO_BYTES_PER_SECOND);
  return Math.max(1, Math.ceil(length * (video ? VIDEO_TOKENS_PER_SECOND : AUDIO_TOKENS_PER_SECOND)));
}

// ---- the block ---------------------------------------------------------------------------------

export const isMediaBlock = (block) => isObject(block) && block.type === MEDIA_BLOCK;

const base64Bytes = (data) => (typeof data === "string" ? Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0) : 0);

// The media's size in bytes: as recorded, else from its base64.
export const mediaBlockBytes = (block) => (Number.isFinite(block?.bytes) && block.bytes >= 0 ? block.bytes : base64Bytes(block?.source?.data));

// The block's tokens for upstream's estimate: as recorded, else from its size.
export const mediaBlockTokens = (block) =>
  Number.isFinite(block?.tokens) && block.tokens > 0 ? Math.ceil(block.tokens) : mediaTokens(block?.kind, null, mediaBlockBytes(block));

export function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.floor(bytes || 0))} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MIB).toFixed(1)} MB`;
}

const KIND_NAME = { audio: "Audio", video: "Video" };
const kindName = (kind) => KIND_NAME[kind] ?? "Media";

// The text that stands for a media block that is not sent: `why` is "model" (the request's model
// does not take its kind) or "budget" (newer media filled the request's budget).
export function mediaLeftOut(block, why) {
  const what = `${kindName(block?.kind)} file ${typeof block?.path === "string" ? block.path : "(unknown path)"} (${formatSize(mediaBlockBytes(block))})`;
  if (why === "budget")
    return `[${what} is left out of this request: the audio and video one request carries stay under ${formatSize(REQUEST_MEDIA_BUDGET)}, and newer media came after it. Read the file again to ${block?.kind === "video" ? "watch" : "hear"} it.]`;
  return `[${what} is not included: the model answering now does not take ${block?.kind === "video" ? "video" : "audio"}.]`;
}

// The model turn the translator puts between a tool result and the media it read (the shape
// gemini-cli gives read_file's audio and video on the same Code Assist route).
export const MEDIA_ACK = "Media received. Proceeding with analysis.";

// ---- which models take it ----------------------------------------------------------------------

// Whether `model` is a Gemini model whose registry entry takes `kind` ("audio" or "video").
export function takesMedia(model, kind) {
  if (kind !== "audio" && kind !== "video") return false;
  let entry = null;
  try {
    entry = foreignProviderOf(model) === "google" ? registryEntry(model) : null;
  } catch {
    return false;
  }
  return isObject(entry) && entry[kind === "audio" ? "audioInput" : "videoInput"] === true;
}

// ---- the tool description ----------------------------------------------------------------------

let describing = false;

// The line Read's description gains for `model`: the kinds it takes, or "" when none.
export function mediaReadNote(model) {
  if (describing) return "";
  const kinds = ["audio", "video"].filter((kind) => takesMedia(model, kind));
  if (!kinds.length) return "";
  const list = kinds.map((kind) => `${kind} files (${extensionsOf(kind).join(", ")})`).join(" and ");
  const sense = kinds.length === 2 ? "you hear the audio and watch the video" : kinds[0] === "video" ? "you watch the video" : "you hear the audio";
  return `\n- This tool can read ${list}, up to ${formatSize(MEDIA_FILE_LIMIT)} each. The file itself comes back, so ${sense} rather than read a description of it.`;
}

// `describe()` (upstream's description builder, called for `model`) with the media line after it.
export function describeMedia(model, describe) {
  const note = mediaReadNote(model);
  describing = true;
  try {
    return describe() + note;
  } finally {
    describing = false;
  }
}

// ---- every request upstream sends --------------------------------------------------------------

// `body` with every media block its model does not take turned into a text note; `body` itself when
// there is none to turn (so a request without media is the very same object).
export function carryMedia(body) {
  if (!isObject(body) || !Array.isArray(body.messages)) return body;
  let changed = false;
  const keep = new Map();
  const map = (block) => {
    if (!isMediaBlock(block)) return block;
    if (!keep.has(block.kind)) keep.set(block.kind, takesMedia(body.model, block.kind));
    if (keep.get(block.kind)) return block;
    changed = true;
    return { type: "text", text: mediaLeftOut(block, "model") };
  };
  const messages = body.messages.map((message) => {
    if (!isObject(message) || !Array.isArray(message.content) || !message.content.some((b) => isMediaBlock(b) || (b?.type === "tool_result" && Array.isArray(b.content) && b.content.some(isMediaBlock)))) return message;
    const content = message.content.map((block) => (block?.type === "tool_result" && Array.isArray(block.content) && block.content.some(isMediaBlock) ? { ...block, content: block.content.map(map) } : map(block)));
    return { ...message, content };
  });
  return changed ? { ...body, messages } : body;
}
