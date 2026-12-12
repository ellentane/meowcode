#!/usr/bin/env bun
// Records docs/assets/cat-kitty.gif: the installed build in a real kitty window on Hyprland, the
// cat drawn as kitty images, reacting to a scripted session that reads files and runs commands.
//
//   TMPDIR=$(mktemp -d /dev/shm/gif-XXXX) bun tools/screens/kitty-gif.js
//
// Needs Hyprland with its Lua config, kitty, wf-recorder, ffmpeg and gifski. A floating kitty window opens on the
// current workspace for about twenty seconds. The session runs in a throwaway home and talks to
// the test suite's fake provider, so no account is used and no real path shows on screen.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { startFakeProvider } from "../../test/support/fake-provider.js";
import { makeHome, BIN } from "./lib.js";

const KEY = "sk-ant-SCREENS";
const CLASS = "meowcode-gif";
const OUT = path.join(import.meta.dirname, "../../docs/assets/cat-kitty.gif");
const RECORD_MS = 20000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" });

// A scripted reply as the Messages API streams it, with `think` ms of silence before it ends, so
// the turn takes long enough for the cat to notice.
let ids = 0;
function reply(blocks, think = 0) {
  const id = ++ids;
  const usage = { input_tokens: 2400, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const ev = [{ type: "message_start", message: { id: `msg_gif${id}`, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage } }];
  blocks.forEach((b, index) => {
    if (b.text !== undefined) {
      ev.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      ev.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else {
      ev.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_gif${id}_${index}`, name: b.tool.name, input: {} } });
      ev.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.tool.input) } });
    }
    ev.push({ type: "content_block_stop", index });
  });
  ev.push({ type: "message_delta", delta: { stop_reason: blocks.some((b) => b.tool) ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 120 } });
  ev.push({ type: "message_stop" });
  const raw = ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  if (think) raw.splice(1, 0, { sleep: think });
  return { raw, headers: { "content-type": "text/event-stream", "request-id": `req_gif${id}` } };
}

const fake = await startFakeProvider();
const home = makeHome({
  files: {
    "src/brew.js": "export function brew(beans, water) {\n  return { beans, water, temp: 94 };\n}\n",
    "src/menu.js": "export const menu = ['flat white', 'cortado', 'oat latte'];\n",
    "test/brew.test.js": "import { brew } from '../src/brew.js';\n",
  },
  config: { customApiKeyResponses: { approved: [KEY], rejected: [] } },
  settings: { permissions: { allow: ["Bash", "Read", "Glob", "Grep"] } },
});
const NEXT = { model: "opus" };
fake.script("anthropic", reply([{ text: '{"title": "Check the brew temperature"}' }]), { match: "<session>" });
fake.script("anthropic", reply([{ text: "Let me find where the brew temperature is set." }, { tool: { name: "Glob", input: { pattern: "src/**/*.js" } } }], 2500), { match: "<system-reminder>", model: "opus" });
fake.script("anthropic", reply([{ tool: { name: "Read", input: { file_path: path.join(home.cwd, "src/brew.js") } } }], 2500), NEXT);
fake.script("anthropic", reply([{ tool: { name: "Bash", input: { command: "grep -rn temp src test", description: "Find every use of the temperature" } } }], 3000), NEXT);
fake.script("anthropic", reply([{ text: "The brew runs at **94 °C**, set in `src/brew.js`, and nothing else overrides it. That's within the usual 90–96 °C range, so the espresso should be fine." }], 3500), NEXT);

// The command kitty runs: the build in the throwaway home, cut off from the network and from
// this session's own environment.
const wrapper = path.join(home.root, "run.sh");
const env = {
  HOME: home.home, CLAUDE_CONFIG_DIR: home.configDir, XDG_RUNTIME_DIR: home.run, HYPRLAND_INSTANCE_SIGNATURE: "",
  ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: KEY, DISABLE_AUTOUPDATER: "1", MEOWCODE_CAT: "on",
  HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost",
};
const unset = Object.keys(process.env).filter((k) => /^CLAUDE(CODE|_CODE_)/.test(k)).map((k) => `-u ${k}`).join(" ");
fs.writeFileSync(wrapper, `#!/bin/sh\ncd '${home.cwd}'\nsleep 1.5\nexec env ${unset} ${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(" ")} '${BIN}' "is the brew temperature right?"\n`, { mode: 0o755 });

const frames = path.join(home.root, "frames");
const video = path.join(home.root, "cat.mp4");
let recorder;
try {
  // Hyprland's Lua config: one dispatch adds a float rule for the window's class and starts kitty.
  const kitty = `kitty --class ${CLASS} -o font_size=12 -o remember_window_size=no -o initial_window_width=1180 -o initial_window_height=520 -o background_opacity=1 -o background=#1c1622 -o confirm_os_window_close=0 ${wrapper}`;
  sh("hyprctl", ["dispatch", `(function() hl.window_rule({match = {class = "^(${CLASS})$"}, float = true, size = {"1180", "520"}, center = true}) return hl.dsp.exec_cmd(${JSON.stringify(kitty)}) end)()`]);
  let win;
  for (let i = 0; i < 50 && !win; i++) {
    await sleep(200);
    win = JSON.parse(sh("hyprctl", ["clients", "-j"]).stdout).find((c) => c.class === CLASS);
  }
  if (!win) throw new Error("the kitty window never appeared");
  await sleep(600); // let the float rule settle
  win = JSON.parse(sh("hyprctl", ["clients", "-j"]).stdout).find((c) => c.class === CLASS);
  const geometry = `${win.at[0]},${win.at[1]} ${win.size[0]}x${win.size[1]}`;
  console.log(`recording ${geometry} for ${RECORD_MS / 1000} s`);
  recorder = spawn("wf-recorder", ["-y", "-g", geometry, "-f", video], { stdio: "ignore" });
  await sleep(RECORD_MS);
  recorder.kill("SIGINT");
  await new Promise((r) => recorder.on("exit", r));
  recorder = null;
  fs.mkdirSync(frames);
  const ff = sh("ffmpeg", ["-loglevel", "error", "-i", video, "-vf", "fps=15,scale=820:-1:flags=lanczos", path.join(frames, "%04d.png")]);
  if (ff.status !== 0) throw new Error(`ffmpeg: ${ff.stderr}`);
  const list = fs.readdirSync(frames).sort().map((f) => path.join(frames, f));
  const g = sh("gifski", ["--fps", "15", "--width", "820", "--quality", "85", "-o", OUT, ...list]);
  if (g.status !== 0) throw new Error(`gifski: ${g.stderr}`);
  console.log(`wrote ${OUT} (${(fs.statSync(OUT).size / 1e6).toFixed(1)} MB, ${list.length} frames)`);
} finally {
  recorder?.kill("SIGINT");
  sh("hyprctl", ["dispatch", `hl.dsp.window.close({window = "class:^(${CLASS})$"})`]);
  await fake.close?.();
  home.cleanup();
}
process.exit(0);
