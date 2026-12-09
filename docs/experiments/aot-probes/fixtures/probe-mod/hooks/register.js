/** @type {import('claude-code').Register} */
const env = {};
const tryIt = (k, f) => { try { env[k] = f(); } catch (e) { env[k] = "ERR " + (e && e.message); } };
tryIt("typeofProcess", () => typeof globalThis.process);
tryIt("typeofBun", () => typeof globalThis.Bun);
tryIt("typeofRequire", () => typeof globalThis.require);
tryIt("eval", () => globalThis.eval("1+1"));
tryIt("Function", () => new globalThis.Function("return 6*7")());
tryIt("globals", () => Object.getOwnPropertyNames(globalThis).sort().join(","));
tryIt("protoPollute", () => { Object.prototype.__probe = 1; return ({}).__probe; });
const steps = [];
const write = async ($, name, obj) => {
  try { const cwd = await $.session.cwd(); await $.fs.write({ path: cwd + "/" + name, text: JSON.stringify(obj, null, 1) }); return "ok"; }
  catch (err) { return "ERR " + err.message; }
};
export const register = (on) => {
  on("session.start", async ($, e, next) => {
    const r = await next(e);
    const wrote = await write($, "probe-session-start.json", { env, e });
    $.ui.status("probe-mod loaded: " + wrote);
    return r;
  });
  on("turn.step", async function* ($, e, next) {
    steps.push({ model: e.model, effort: e.effort, index: e.index, agentId: e.agentId, messageCount: e.messageCount });
    let msgs;
    try { const m = await $.session.messages(); msgs = { count: m.length, first: JSON.stringify(m[0]).slice(0, 300) }; } catch (err) { msgs = "ERR " + err.message; }
    await write($, "probe-turn-step.json", { steps, msgs });
    const answer = "MOD-ANSWER model=" + e.model + " effort=" + e.effort;
    yield { kind: "text", index: 0, text: answer };
    const usage = { model: "probe-foreign-model", input_tokens: 11, output_tokens: 7 };
    yield { kind: "stop", stopReason: "end_turn", usage: null };
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: "end_turn", usage: null };
  });
};
