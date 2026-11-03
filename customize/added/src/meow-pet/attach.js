// Whether a background session has a terminal to draw the cat on. A background session
// (CLAUDE_CODE_SESSION_KIND=bg) runs under the daemon's pty host and is on a screen only while a
// terminal is attached to it. Upstream keeps what the attaching terminal said about itself, its
// attacher caps (null while nothing is attached), and says when they change. They are read
// lazily, so a tree that moved them leaves the session detached instead of failing to load.

// The attached terminal shows kitty graphics when upstream would say so of it: kitty or ghostty,
// outside tmux or screen.
const KITTY = /^(kitty|ghostty)(\(| |$)/;

// -> null for a session in its own terminal, else { attached(), kitty(), generation(),
// subscribe(fn) -> unsubscribe }: generation counts the attaches (each a terminal without the
// pictures the last one had). `load` imports upstream's session state (tests give their own).
export function attachState(env = process.env, load = () => import("../vendor/lodash/is-equal.js")) {
  if (env.CLAUDE_CODE_SESSION_KIND !== "bg") return null;
  let session = null;
  let generation = 0;
  let was = false;
  const subs = new Set();
  const tell = () => {
    const now = caps() !== null;
    if (now && !was) generation++;
    was = now;
    for (const fn of subs)
      try {
        fn();
      } catch {}
  };
  Promise.resolve()
    .then(load)
    .then((m) => {
      if (typeof m?.getAttacherCaps !== "function") return;
      session = m;
      m.subscribeAttacherCapsChanged?.(tell);
      tell();
    })
    .catch(() => {});
  const caps = () => {
    try {
      return session?.getAttacherCaps() ?? null;
    } catch {
      return null;
    }
  };
  return {
    attached: () => caps() !== null,
    kitty() {
      const c = caps();
      return Boolean(c && !c.mux && typeof c.terminal === "string" && KITTY.test(c.terminal));
    },
    generation: () => generation,
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}
