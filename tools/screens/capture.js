#!/usr/bin/env bun
// Captures the screens in docs/assets from the installed build, under a pty, as SVG.
//
//   TMPDIR=$(mktemp -d /dev/shm/screens-XXXX) bun tools/screens/capture.js [name...]
//
// Every session runs in a throwaway home (lib.js) and talks to the test suite's fake provider
// (test/support/fake-provider.js): the model's replies are scripted, the GPT and Gemini sign-ins
// are the e2e tests' fake ones, and nothing reaches a network. MEOWCODE_BIN picks another build.
// The terminal shows kitty graphics, so the cat is the image cat, except in text-terminal.svg.
// Needs python with pyte, as the pty tests do.
import { startFakeProvider } from "../../test/support/fake-provider.js";
import { seedOpenAI } from "../../test/support/openai-env.js";
import { seedGoogle } from "../../test/support/gemini-env.js";
import { makeHome, session, toSvg, save, textOf, rowsBetween, sleep } from "./lib.js";

const KEY = "sk-ant-SCREENS";
const NET_OFF = { HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost" };
const approved = { customApiKeyResponses: { approved: [KEY], rejected: [] } };

// A scripted model reply as the Messages API streams it: `blocks` are { text } or { tool: { name,
// input } }. With `hold` the stream stops after its start and stays open that long, so the turn
// (a subagent's, say) is still running when the screen is taken.
let ids = 0;
function reply(blocks, { hold = 0 } = {}) {
  const id = ++ids;
  const usage = { input_tokens: 2400, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  const events = [{ type: "message_start", message: { id: `msg_screens${id}`, type: "message", role: "assistant", model: "claude-fake", content: [], stop_reason: null, stop_sequence: null, usage } }];
  if (hold) return { raw: [...events.map(sseLine), { sleep: hold }], headers: { "content-type": "text/event-stream", "request-id": `req_screens${id}` } };
  blocks.forEach((b, index) => {
    if (b.text !== undefined) {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_screens${id}_${index}`, name: b.tool.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.tool.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  const stop = blocks.some((b) => b.tool) ? "tool_use" : "end_turn";
  events.push({ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 120 } });
  events.push({ type: "message_stop" });
  return { raw: events.map(sseLine), headers: { "content-type": "text/event-stream", "request-id": `req_screens${id}` } };
}
const sseLine = (e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

// A turn's requests, told apart by the fake's filters: the session-title request quotes the prompt
// inside <session>; the turn's first request carries the prompt after a <system-reminder>; the
// requests after a tool call end on the tool's result, so they are told apart by model only.
const TITLE = { match: "<session>" };
const FIRST = { match: "<system-reminder>", model: "opus" };
const NEXT = { model: "opus" };

const fake = await startFakeProvider();
const apiEnv = { ANTHROPIC_BASE_URL: fake.anthropicUrl, ANTHROPIC_API_KEY: KEY, ...NET_OFF };
const prompt = (s) => /\/effort|shift\+tab to cycle/.test(s);

// The first screen: the banner's mascot, and the living cat asleep on the prompt box. In a
// terminal with kitty graphics the napping cat is an image with a z above it (an effect, placement
// 2); without, it is the text cat, eyes shut (‿ ω ‿) below the banner, whose mascot blinks too.
async function welcome({ kitty, name, title }) {
  const home = makeHome({ config: approved });
  const tui = session(home, { env: apiEnv, cols: 92, rows: 14, kitty, cat: [{ at: 2500, event: { type: "interact", action: "nap" } }] });
  const napping = (s) => (kitty ? tui.kitty()?.placements.some((p) => p.pid === 2) : s.split("\n").slice(4).some((l) => /‿ ω ‿/.test(l)));
  try {
    await tui.waitFor((s) => prompt(s) && napping(s), "the napping cat", 30000);
    await sleep(600);
    const styled = await tui.styled();
    console.log(textOf(styled));
    save(name, toSvg(styled, { title }));
  } finally { await tui.close(); home.cleanup(); }
}

const SHOTS = {
  welcome: () => welcome({ kitty: true, name: "welcome", title: "meowcode — ~/projects/cafe" }),

  // The same screen in a terminal without kitty graphics: the cat in block characters.
  text: () => welcome({ kitty: false, name: "text-terminal", title: "meowcode — a terminal without image support" }),

  // /cat: a name, a pet, the yarn ball, and how the cat is.
  async cat() {
    const home = makeHome({ config: approved });
    const tui = session(home, { env: apiEnv, cols: 92, rows: 24 });
    try {
      await tui.waitFor(prompt, "prompt", 30000);
      await tui.type("/cat name Miso");
      await tui.waitFor((s) => /Miso/.test(s) && prompt(s), "the name", 10000);
      await tui.type("/cat pet");
      await tui.waitFor((s) => /♥/.test(s), "hearts", 10000).catch(() => {});
      await tui.type("/cat play");
      await sleep(1500);
      await tui.type("/cat");
      await sleep(1200);
      const styled = await tui.styled();
      console.log(textOf(styled));
      save("cat-command", toSvg(styled, { title: "meowcode — /cat" }));
    } finally { await tui.close(); home.cleanup(); }
  },

  // A yolo session at work: a Bash call that ran without asking, then two subagents the model
  // launched with a model and an effort each, running in the footer.
  async subagents() {
    const files = {
      "README.md": "# cafe\n", "package.json": "{}\n", "src/brew.js": "", "src/orders.js": "", "src/menu.json": "{}\n", "test/orders.test.js": "",
    };
    const home = makeHome({ files, config: approved, settings: { skipDangerousModePermissionPrompt: true } });
    const ask = "the order tests started failing after the menu change";
    fake.script("anthropic", reply([
      { text: "I'll look at what changed first." },
      { tool: { name: "Bash", input: { command: "git status --short; ls src test", description: "List the project and what changed" } } },
    ]), FIRST);
    const explore = "Map how src/orders.js reads src/menu.json: every function that touches a menu item, with file:line, and what each expects of the item's shape. Return the list and one line on anything that looks like it assumes the old shape.";
    const review = "Run test/orders.test.js and read each failure. For each one, say which assertion fails, what the test expects and what it got, and whether the menu change explains it. Return the failures as a short list with the test name first.";
    fake.script("anthropic", reply([{ text: '{"title": "Fix the order tests"}' }]), TITLE);
    fake.script("anthropic", reply([
      { text: "Two things to check at once: where the menu is read, and what the failures say." },
      { tool: { name: "Agent", input: { description: "Map menu reads in orders", subagent_type: "Explore", model: "haiku", effort: "low", prompt: explore } } },
      { tool: { name: "Agent", input: { description: "Read the order test failures", subagent_type: "general-purpose", model: "sonnet", effort: "medium", prompt: review } } },
    ]), NEXT);
    fake.script("anthropic", reply([{ text: "Both are running. I'll read their reports when they're back." }]), NEXT);
    fake.script("anthropic", reply([], { hold: 120000 }), { match: "Map how src/orders.js" });
    fake.script("anthropic", reply([], { hold: 120000 }), { match: "Run test/orders.test.js" });
    const tui = session(home, { args: ["--permission-mode", "bypassPermissions"], env: apiEnv, cols: 100, rows: 30 });
    try {
      await tui.waitFor(prompt, "prompt", 30000);
      await tui.type(ask);
      await tui.waitFor((s) => /Map menu reads/.test(s) && /Read the order test/.test(s), "the subagent rows", 40000);
      await sleep(1500);
      const styled = await tui.styled();
      console.log(textOf(styled));
      save("subagents", toSvg(styled, { title: "meowcode — ~/projects/cafe" }));
    } finally { await tui.close(); home.cleanup(); }
  },

  // Yolo mode's guard: nothing asks, but a command that would wreck the machine comes back to
  // the model with the reason. Here a stray ~ in a cleanup.
  async yolo() {
    const home = makeHome({ files: { "build/app.js": "", "src/brew.js": "" }, config: approved, settings: { skipDangerousModePermissionPrompt: true } });
    fake.script("anthropic", reply([{ text: '{"title": "Clear out the build output"}' }]), TITLE);
    fake.script("anthropic", reply([
      { tool: { name: "Bash", input: { command: "rm -rf ./build ~", description: "Remove the build output" } } },
    ]), FIRST);
    fake.script("anthropic", reply([
      { text: "The guard caught a stray `~` that would have taken your home directory with it. Removing only the build folder:" },
      { tool: { name: "Bash", input: { command: "rm -rf ./build && ls", description: "Remove the build output" } } },
    ]), NEXT);
    fake.script("anthropic", reply([{ text: "Done: `build/` is gone and `src/` is untouched." }]), NEXT);
    const tui = session(home, { args: ["--permission-mode", "bypassPermissions"], env: apiEnv, cols: 100, rows: 30 });
    try {
      await tui.waitFor(prompt, "prompt", 30000);
      await tui.type("clear out the old build output, it's taking up space");
      await tui.waitFor((s) => /src\/ is untouched/.test(s) && prompt(s), "the turn's end", 40000);
      await sleep(1200);
      const styled = await tui.styled();
      console.log(textOf(styled));
      save("yolo-guard", toSvg(styled, { title: "meowcode — yolo mode" }));
    } finally { await tui.close(); home.cleanup(); }
  },

  // /model with ChatGPT and Gemini signed in (the e2e tests' fake sign-ins and model lists): a tab
  // per provider, opened on the tab of the session's model. The cat is sent to the right edge
  // (twice: one chase gives up after six seconds), and the screen is taken once it stands still
  // there, clear of the picker's text.
  async picker() {
    const home = makeHome({ config: approved });
    seedOpenAI(home.configDir);
    seedGoogle(home.configDir);
    const cat = [2500, 8000].map((at) => ({ at, event: { type: "interact", action: "spot", x: 990 } }));
    const tui = session(home, { args: ["--model", "gpt-6.2-sol"], env: apiEnv, cols: 100, rows: 30, cat });
    let was = "";
    const aside = () => {
      const p = tui.kitty()?.placements.find((q) => q.pid === 1);
      const at = p ? `${p.row} ${p.col} ${p.X} ${p.Y}` : "";
      const still = at === was;
      was = at;
      return p?.col >= 91 && still;
    };
    try {
      await tui.waitFor(prompt, "prompt", 30000);
      await tui.type("/model");
      await tui.waitFor((s) => s.includes("Select model") && /Esc to cancel/.test(s), "the picker", 15000);
      await tui.waitFor(aside, "the cat by the right edge", 20000);
      const styled = await tui.styled();
      console.log(textOf(styled));
      save("model-picker", toSvg(styled, { title: "meowcode — /model", rows: rowsBetween(styled, /▔▔▔/, /Esc to cancel/) }));
    } finally { await tui.close(); home.cleanup(); }
  },
};

try {
  const want = process.argv.slice(2);
  for (const [name, shot] of Object.entries(SHOTS)) {
    if (want.length && !want.includes(name)) continue;
    console.log(`-- ${name}`);
    fake.reset();
    await shot();
  }
} finally {
  await fake.close();
}
