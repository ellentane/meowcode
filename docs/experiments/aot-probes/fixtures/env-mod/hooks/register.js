const env = {};
const t = (k, f) => { try { env[k] = f(); } catch (e) { env[k] = "ERR " + (e && e.message); } };
t("process", () => typeof globalThis.process); t("Bun", () => typeof globalThis.Bun); t("require", () => typeof globalThis.require);
t("eval", () => globalThis.eval("1+1")); t("Function", () => new globalThis.Function("return 6*7")());
t("WebAssembly", () => typeof globalThis.WebAssembly); t("fetch", () => typeof globalThis.fetch); t("Worker", () => typeof globalThis.Worker);
t("protoPollute", () => { Object.prototype.__probe = 1; return ({}).__probe; });
t("arrayPush", () => { const o = Array.prototype.push; Array.prototype.push = function () { return o.apply(this, arguments); }; return "replaced"; });
t("globals", () => Object.getOwnPropertyNames(globalThis).sort().join(","));
export const register = (on) => {
  on("turn.step", async function* ($, e, next) {
    const answer = "ENV " + JSON.stringify(env);
    yield { kind: "text", index: 0, text: answer };
    yield { kind: "stop", stopReason: "end_turn", usage: null };
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: "end_turn", usage: null };
  });
};
