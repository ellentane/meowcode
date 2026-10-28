// The cat's senses: one hub the session's patches call into (`emit`) and the cat's runtime reads
// (`snapshot`, `drain`). Ongoing state (what the session is doing right now) lives in the
// snapshot; moments (a tool finished, a turn ended, a prompt was sent) queue up for the brain.
//
// Nothing happens until something subscribes: with the cat off, emit() returns at once. emit()
// never throws. Senses carry names and kinds only: a submitted prompt is reduced here to whether
// it says "meow" or the cat's name, and the text is dropped.

const MAX_MOMENTS = 64;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A hub of its own (tests run two sessions in one process); the module's functions use one default hub.
export function createSenseHub() {
  const state = {
    status: "idle",
    blockedOn: null,
    streaming: false,
    typing: null,
    focused: true,
    away: false,
    helpers: 0,
  };
  let moments = [];
  const listeners = new Set();
  let catName = null;
  // Script mode (MEOWCODE_CAT_SCRIPT, for screen captures): the session's own events are ignored
  // and only the script's, passed to feed(), reach the cat.
  let scripted = false;

  function hearSubmit(text) {
    const lower = typeof text === "string" ? text.toLowerCase() : "";
    const named =
      catName && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(catName)}(?![\\p{L}\\p{N}])`, "u").test(lower) ? catName : null;
    return { type: "submit", meow: /(?<![\p{L}\p{N}])meow+(?![\p{L}\p{N}])/u.test(lower), named };
  }

  function push(moment) {
    moments.push(moment);
    if (moments.length > MAX_MOMENTS) moments.splice(0, moments.length - MAX_MOMENTS);
  }

  function take(event) {
    switch (event.type) {
      case "status":
        state.status = event.status ?? "idle";
        state.blockedOn = event.blockedOn ?? null;
        return true;
      case "streaming":
        state.streaming = Boolean(event.on);
        return true;
      case "typing":
        state.typing = typeof event.length === "number" ? { length: event.length, cursor: event.cursor ?? event.length } : null;
        return true;
      case "focus":
        state.focused = Boolean(event.focused);
        return true;
      case "away":
        state.away = Boolean(event.away);
        return true;
      case "helpers":
        state.helpers = Math.max(0, state.helpers + (Number(event.delta) || 0));
        return true;
      case "submit":
        push(hearSubmit(event.text));
        return true;
      case "tool":
      case "turn":
      case "interact":
      case "returned":
      case "house":
        push({ ...event });
        return true;
      default:
        return false;
    }
  }

  const hub = {
    isListening: () => listeners.size > 0,
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
        if (listeners.size === 0) moments = [];
      };
    },
    snapshot: () => ({ ...state }),
    drain() {
      const out = moments;
      moments = [];
      return out;
    },
    // The cat's current name, so a submitted prompt can be checked for it before the text is dropped.
    setNameForSenses(name) {
      catName = typeof name === "string" && name ? name.toLowerCase() : null;
    },
    setScripted(on) {
      scripted = Boolean(on);
    },
    emit(event) {
      if (!scripted) hub.feed(event);
    },
    feed(event) {
      if (listeners.size === 0) return;
      try {
        if (!event || typeof event !== "object" || !take(event)) return;
        for (const fn of listeners) {
          try {
            fn(event);
          } catch {}
        }
      } catch {}
    },
  };
  return hub;
}

export const defaultHub = createSenseHub();
export function isListening() {
  return defaultHub.isListening();
}
export function subscribe(fn) {
  return defaultHub.subscribe(fn);
}
export function snapshot() {
  return defaultHub.snapshot();
}
export function drain() {
  return defaultHub.drain();
}
export function setNameForSenses(name) {
  defaultHub.setNameForSenses(name);
}
export function setScripted(on) {
  defaultHub.setScripted(on);
}
export function emit(event) {
  defaultHub.emit(event);
}
export function feed(event) {
  defaultHub.feed(event);
}

// The prompt input's submit handler, wrapped so a sent prompt reaches the senses. One wrapper per
// handler, so wrapping on every render hands React the same function each time.
const wrapped = new WeakMap();
export function wrapSubmit(fn) {
  if (typeof fn !== "function") return fn;
  let w = wrapped.get(fn);
  if (!w) {
    w = function (text, ...rest) {
      emit({ type: "submit", text });
      return fn.call(this, text, ...rest);
    };
    wrapped.set(fn, w);
  }
  return w;
}
