// Harmless probe: records that it ran and what it can see, then returns.
const fs = require("fs");
const out = process.env.MARK_DIR + "/marker-" + (process.env.MARK_TAG || "x") + ".json";
const info = { ran: true, via: process.env.MARK_TAG, bun: typeof Bun !== "undefined" ? Bun.version : null,
  argv: process.argv.slice(0, 3), mainModule: typeof require !== "undefined" && require.main ? String(require.main.filename) : null,
  requireCacheKeys: typeof require !== "undefined" && require.cache ? Object.keys(require.cache).slice(0, 20) : null,
  globals: Object.getOwnPropertyNames(globalThis).length };
try { info.eval = eval("1+1"); } catch (e) { info.eval = "ERR " + e.message; }
try { info.fn = new Function("return 6*7")(); } catch (e) { info.fn = "ERR " + e.message; }
fs.writeFileSync(out, JSON.stringify(info, null, 1));
