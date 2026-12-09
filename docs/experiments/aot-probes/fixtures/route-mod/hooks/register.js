export const register = (on) => {
  on("http.fetch", async ($, e, next) => {
    if (!next.origin || next.origin.plugin !== "engine") return next(e);
    let model = "";
    try { model = JSON.parse(e.init && e.init.body || "{}").model || ""; } catch {}
    if (!/^(gpt|gemini)/.test(model)) return next(e);
    const u = new URL(e.url);
    const to = "http://127.0.0.1:8765" + u.pathname + u.search;
    $.ui.status("route-mod: " + model + " -> " + to);
    const r = await next({ ...e, url: to });
    $.ui.status("route-mod: answer status " + r.value?.status + " streaming " + r.value?.isStreaming);
    return r;
  });
};
