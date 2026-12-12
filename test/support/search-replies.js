// Fake native web search replies (meow-provider-search.js), in the shapes the public docs and
// Codex's and gemini-cli's parsers give:
//   OpenAI  Responses SSE: a `web_search_call` item per search (action {type: "search", query}),
//           then the answer message whose output_text carries `url_citation` annotations, both as
//           `response.output_text.annotation.added` events and on the finished part
//   Google  Code Assist SSE: the answer's parts, with candidate.groundingMetadata
//           ({webSearchQueries, groundingChunks[].web {uri, title}, groundingSupports}) and the
//           finish reason and usage on the last event
import { oaEvent } from "./openai-stream.js";

export function oaSearchCall({ id = "ws_1", query, outputIndex = 0 } = {}) {
  const item = (status, action) => ({ type: "web_search_call", id, status, ...(action && { action }) });
  return oaEvent("response.output_item.added", { output_index: outputIndex, item: item("in_progress") })
    + oaEvent("response.web_search_call.in_progress", { output_index: outputIndex, item_id: id })
    + oaEvent("response.web_search_call.searching", { output_index: outputIndex, item_id: id })
    + oaEvent("response.web_search_call.completed", { output_index: outputIndex, item_id: id })
    + oaEvent("response.output_item.done", { output_index: outputIndex, item: item("completed", { type: "search", query }) });
}

// An answer message whose text cites `citations` ({ url, title }).
export function oaCitedText(text, citations, { outputIndex = 1 } = {}) {
  const id = `msg_${outputIndex}`, at = { item_id: id, output_index: outputIndex, content_index: 0 };
  const annotations = citations.map((c, i) => ({ type: "url_citation", start_index: i, end_index: i + 1, url: c.url, title: c.title }));
  const part = (t, a) => ({ type: "output_text", text: t, annotations: a, logprobs: [] });
  const item = (status, content) => ({ type: "message", id, role: "assistant", status, content });
  return oaEvent("response.output_item.added", { output_index: outputIndex, item: item("in_progress", []) })
    + oaEvent("response.content_part.added", { ...at, part: part("", []) })
    + oaEvent("response.output_text.delta", { ...at, delta: text.slice(0, 10) })
    + oaEvent("response.output_text.delta", { ...at, delta: text.slice(10) })
    + annotations.map((annotation, i) => oaEvent("response.output_text.annotation.added", { ...at, annotation_index: i, annotation })).join("")
    + oaEvent("response.output_text.done", { ...at, text })
    + oaEvent("response.content_part.done", { ...at, part: part(text, annotations) })
    + oaEvent("response.output_item.done", { output_index: outputIndex, item: item("completed", [part(text, annotations)]) });
}

// Grounding metadata for `queries` and `chunks` ([uri, title] pairs).
export const grounding = (queries, chunks) => ({
  webSearchQueries: queries,
  groundingChunks: chunks.map(([uri, title]) => ({ web: { uri, title } })),
  groundingSupports: chunks.map((_, i) => ({ segment: { startIndex: 0, endIndex: 5 }, groundingChunkIndices: [i] })),
});

// A Code Assist stream: one data event per part, the last with the finish reason, the usage and
// (when given) the grounding metadata on its candidate.
export function geminiSearchSse(parts, { metadata, finish = "STOP", usage = { promptTokenCount: 400, candidatesTokenCount: 60, thoughtsTokenCount: 20 } } = {}) {
  return parts.map((part, i) => {
    const last = i === parts.length - 1;
    const candidate = { content: { role: "model", parts: [part] }, ...(last && { finishReason: finish, ...(metadata && { groundingMetadata: metadata }) }) };
    return `data: ${JSON.stringify({ response: { candidates: [candidate], ...(last && { usageMetadata: usage }), modelVersion: "gemini-fake" }, traceId: "t" })}\r\n\r\n`;
  }).join("");
}
