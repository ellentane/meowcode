// Read's side of audio and video for Gemini (patch 90-gemini-media.js; meow-gemini-media.js holds
// the formats, the block and the rules the translator shares): whether a Read call reads a file
// as media, the read itself, the tool_result it maps to, and how the transcript stores and shows
// it. `model` is the model making the call: the patch passes actingModelStrict of the call's
// context (meow-acting-model.js: the main loop's model, or a subagent's own). ASCII only.
import {
  MEDIA_BLOCK, MEDIA_FILE_LIMIT, MEDIA_RESULT, describeBytes, formatOfExtension, formatSize, mediaFormatOf, mediaSeconds, mediaTokens,
  sniffMedia, takesMedia,
} from "./meow-gemini-media.js";

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const KIND_NAME = { audio: "Audio", video: "Video" };
const kindName = (kind) => KIND_NAME[kind] ?? "Media";

// Whether a Read call made by `model` reads `filePath` as media.
export function readsMedia(model, filePath) {
  const format = mediaFormatOf(filePath);
  return format !== null && takesMedia(model, format.kind);
}

// The kind a Read call made by `model` reads a file with extension `ext` as, or null (upstream's
// own read).
export function mediaKindFor(model, ext) {
  const format = formatOfExtension(ext);
  return format !== null && takesMedia(model, format.kind) ? format.kind : null;
}

// ---- Read --------------------------------------------------------------------------------------

async function readAll(handle, size, signal) {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size;) {
    signal?.throwIfAborted?.();
    const { bytesRead } = await handle.read(bytes, at, size - at, at);
    if (bytesRead === 0) return bytes.subarray(0, at);
    at += bytesRead;
  }
  return bytes;
}

// Read's result for a media file: `io` is the handle upstream opened for the approved path.
// A refusal throws an Error whose message the model gets as the tool error.
export async function readMediaResult(io, context, filePath, ext) {
  const format = formatOfExtension(ext);
  if (!format) throw new Error(`${filePath} is not an audio or video file this tool reads.`);
  const handle = io?.handle;
  const stat = await handle.stat();
  if (!stat.isFile()) throw new Error(`${filePath} is not a regular file, so it cannot be read as ${format.kind}.`);
  const size = Number(stat.size);
  if (size === 0) throw new Error(`${kindName(format.kind)} file is empty: ${filePath}`);
  if (size > MEDIA_FILE_LIMIT) {
    throw new Error(`${kindName(format.kind)} file is too large to read: ${filePath} is ${formatSize(size)}, and Gemini takes audio and video inline up to ${formatSize(MEDIA_FILE_LIMIT)} per file (this sign-in has no upload path for larger media). Cut or compress it below that, for example with ffmpeg, and read the smaller file.`);
  }
  const bytes = await readAll(handle, size, context?.signal);
  if (!sniffMedia(format, bytes)) {
    throw new Error(`${filePath} has a .${String(ext).toLowerCase()} extension, but its content is not ${format.label} (it looks like ${describeBytes(bytes)}), so it was not sent. Check the file, for example with \`file\`.`);
  }
  const seconds = mediaSeconds(format, bytes);
  return {
    data: {
      type: MEDIA_RESULT,
      file: { filePath, base64: bytes.toString("base64"), mediaType: format.mimeType, kind: format.kind, originalSize: bytes.length, tokens: mediaTokens(format.kind, seconds, bytes.length) },
    },
  };
}

export const isMediaResult = (result) => isObject(result) && result.type === MEDIA_RESULT && isObject(result.file);

// The tool_result a media read maps to: a line saying what was read, then the media block. A result
// whose base64 was stripped for storage maps to the line alone.
export function mediaToolResult(result, toolUseId) {
  const f = result.file;
  const line = `${kindName(f.kind)} file read: ${f.filePath} (${formatSize(f.originalSize)}, ${f.mediaType}).`;
  if (!f.base64) return { tool_use_id: toolUseId, type: "tool_result", content: `${line} The ${f.kind === "video" ? "video" : "audio"} is no longer held here; read the file again to ${f.kind === "video" ? "watch" : "hear"} it.` };
  return {
    tool_use_id: toolUseId,
    type: "tool_result",
    content: [
      { type: "text", text: `${line} The ${f.kind === "video" ? "video" : "audio"} itself follows.` },
      { type: MEDIA_BLOCK, kind: f.kind, path: f.filePath, bytes: f.originalSize, tokens: f.tokens, source: { type: "base64", media_type: f.mediaType, data: f.base64 } },
    ],
  };
}

// The result as the transcript stores it: without the media's bytes (as upstream stores an image).
export const stripMediaForStorage = (result) => (result.file.base64 === "" ? result : { ...result, file: { ...result.file, base64: "" } });

// The one-line summary the transcript view shows for a media read.
export const mediaResultLine = (result) => `Read ${result.file.kind === "video" ? "video" : "audio"} (${formatSize(result.file.originalSize)})`;
