// The append-only check of the cache discipline (spec section 6 "Cache discipline" (b)): within
// one session and effort, each provider request keeps its head (model, effort, system or
// instructions, tools) equal to the previous request's and only appends to its items. A request
// that does neither is a break: a prefix cache misses there. The allowed restarts (compaction,
// an effort change, a model switch, /rewind, the replay recovery, a tool-list change) show up as
// breaks too; a caller decides which of its breaks are allowed.
//
// A view turns one recorded request into { head, items }, or null for a request that is not
// history (a wire-only follow-up).

// The fake wire's body (meow-fake-wire.js): head { model, effort, system, tools }, items messages.
export function fakeView(q) {
  const body = q?.body;
  if (!body || typeof body !== "object" || body.followUp === true) return null;
  return { head: { model: body.model, effort: body.effort, system: body.system, tools: body.tools }, items: body.messages };
}

// A user item whose only part is the text of one of the two wire-only tails (spec 6 (b)): the
// skipped-stop follow-up's "continue" (meow-provider-fetch.js) and the "continue from: ..." fold
// of a trailing assistant message (meow-openai-wire.js).
function isWireOnlyTail(item) {
  if (item?.role !== "user" || !Array.isArray(item.content) || item.content.length !== 1) return false;
  const [part] = item.content;
  return part?.type === "input_text" && typeof part.text === "string" && (part.text === "continue" || part.text.startsWith("continue from: "));
}

// An OpenAI Responses body (meow-openai-wire.js): head { model, effort, instructions, tools },
// items input. The body carries no follow-up flag, so a request is wire-only when its last input
// item is one of the two tails.
export function openaiView(q) {
  const body = q?.body;
  if (!body || typeof body !== "object") return null;
  const input = Array.isArray(body.input) ? body.input : [];
  if (input.length && isWireOnlyTail(input.at(-1))) return null;
  return { head: { model: body.model, effort: body.reasoning?.effort, instructions: body.instructions, tools: body.tools }, items: body.input };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const listOf = (items) => (Array.isArray(items) ? items : []);

// The indices into `requests` of every request whose head differs from the previous non-null
// view's, or whose items do not start with the previous view's items. Compared by
// JSON.stringify, so key order counts.
export function appendOnlyBreaks(requests, view = fakeView) {
  const breaks = [];
  let previous = null;
  requests.forEach((q, index) => {
    const current = view(q);
    if (!current) return;
    if (previous) {
      const before = listOf(previous.items), now = listOf(current.items);
      const extendsPrevious = now.length >= before.length && before.every((item, i) => same(item, now[i]));
      if (!same(current.head, previous.head) || !extendsPrevious) breaks.push(index);
    }
    previous = current;
  });
  return breaks;
}
