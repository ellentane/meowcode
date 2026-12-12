import "./support/gemini-env.js";
// Patch 90 (gemini-media) on the built tree, and Gemini hearing and watching media end to end.
//   - the round trip: taking the marked lines out and applying the patch again rebuilds the files,
//     a second apply changes nothing, and the assert fails on the files without it;
//   - Read's description gains the media line for a Gemini model only;
//   - under the pty harness, a session on a Gemini model reads a small wav and mp4
//     (test/fixtures/media, made for these tests) and the Code Assist stub receives each as
//     inlineData with its mime type; a session on one of upstream's models reads the same wav as
//     today: the binary-file refusal, and no media in any request.
// Run against a built tree: MEOWCODE_SRC=<tree> MEOWCODE_BIN=<binary>. Skipped where there is none.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/91-gemini-media.js";
import { MEDIA_ACK } from "../customize/added/src/meow-gemini-media.js";
import { claudeReply, startFakeProvider } from "./support/fake-provider.js";
import { configDir, geminiHome, geminiReply, isGenerate, seedGoogle } from "./support/gemini-env.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { PYTE, startTui } from "./support/pty-tui.js";
import { freshHome } from "./support/run-meowcode.js";
import { ENGINE, SRC, freshCatalog, linked } from "./support/upstream.js";

const ID = "gemini-media";
const FILES = [ENGINE, "tools/file-read/read-file-renderer.js", "services/api/model-catalog/is-read-reminder.js", "tools/web-fetch/estimate-text-tokens.js"];
const present = FILES.every((rel) => fs.existsSync(path.join(SRC, rel))) && fs.existsSync(path.join(SRC, "meow-gemini-read.js"));
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
const MEDIA = path.join(import.meta.dir, "fixtures", "media");
const WAV = fs.readFileSync(path.join(MEDIA, "tone.wav"));
const MP4 = fs.readFileSync(path.join(MEDIA, "clip.mp4"));

afterAll(() => removeTrees());

describe.skipIf(!present)("patch 90 on the built tree", () => {
  test("each line is in place once", () => {
    const all = FILES.map(read).join("\n");
    for (const key of ["validate", "read", "schema", "map", "store", "render", "estimate", "carry", "description"]) {
      expect({ key, n: all.split(`// meowcode: ${ID} ${key}\n`).length - 1 }).toEqual({ key, n: 1 });
    }
    expect(read(ENGINE)).toContain("if (readsMedia(actingModelStrict(readContext), stablePath)) return { result: true }; // meowcode: gemini-media validate");
  });

  test("round trip", () => roundTrip(patch, { src: SRC, files: FILES, patchId: ID }), 300000);

  test("Read's description names audio and video for a Gemini model only", async () => {
    seedGoogle(configDir);
    await freshCatalog();
    try {
      // the edit-reminder constant is a template over two lines, which the linker cannot lift
      const readDoc = await linked("Reads a file from the local filesystem. You can access any file directly by using this tool.", { FILE_READ_REMINDER: "" });
      const gemini = readDoc("gemini-4-neon", "- hint", false);
      expect(gemini).toContain("\n- This tool can read audio files (wav, mp3,");
      expect(gemini.split("This tool can read audio files").length - 1).toBe(1);
      for (const model of ["claude-opus-5-5", "gpt-6.2-sol"]) expect(readDoc(model, "- hint", false)).not.toContain("audio");
    } finally {
      fs.rmSync(path.join(configDir, "providers"), { recursive: true, force: true });
      await freshCatalog();
    }
  }, 120000);
});

// ---- end to end, under the pty harness ---------------------------------------------------------

function setGlobalConfig(home, extra) {
  const file = path.join(home.configDir, ".claude.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...extra }));
}

// The tool_result content blocks of every request a face got, flattened.
const toolResults = (q) => (q.body.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_result") : []));
const readDescription = (tools, name) => tools?.find((t) => t.name === name)?.description ?? "";

describe.skipIf(!PYTE)("media through the built binary", () => {
  let fake, home, wav, mp4;
  const BASE = () => ({
    MEOWCODE_FAKE_PROVIDER: fake.fakeUrl,
    ANTHROPIC_BASE_URL: fake.anthropicUrl,
    ANTHROPIC_API_KEY: "sk-ant-SEAMKEY",
    MEOWCODE_PROVIDER_TIME_SCALE: "0.01",
    HOME: home.root,
  });

  async function session(args, env, drive) {
    setGlobalConfig(home, { customApiKeyResponses: { approved: [env.ANTHROPIC_API_KEY], rejected: [] } });
    const tui = startTui({ args, env, ...home });
    try {
      await tui.waitFor((s) => /\/effort|shift\+tab to cycle/.test(s), "prompt", 40000);
      await drive(tui);
    } finally {
      await tui.close();
    }
  }

  beforeAll(async () => { fake = await startFakeProvider(); });
  beforeEach(() => {
    fake.reset();
    home = freshHome();
    wav = path.join(home.cwd, "tone.wav");
    mp4 = path.join(home.cwd, "clip.mp4");
    fs.writeFileSync(wav, WAV);
    fs.writeFileSync(mp4, MP4);
  });
  afterEach(() => home.cleanup());
  afterAll(async () => { await fake?.close(); });

  test("a Gemini session hears the wav and watches the mp4: each reaches Google as inlineData", async () => {
    const { env } = await geminiHome(home, fake);
    const call = (id, file) => ({ functionCall: { id, name: "Read", args: { file_path: file } } });
    fake.script("google", geminiReply([{ ...call("call_1", wav), thoughtSignature: "SIG-1" }, call("call_2", mp4)]));
    fake.script("google", geminiReply([{ text: "HEARD_AND_SEEN" }, { text: "", thoughtSignature: "SIG-2" }]));
    await session(["--model", "gemini-4-neon"], { ...BASE(), ...env }, async (tui) => {
      await tui.type("listen to tone.wav and watch clip.mp4");
      await tui.waitFor((s) => s.includes("HEARD_AND_SEEN"), "the answer", 60000);
      // the two parallel reads fold into "Read 2 files"; the transcript (ctrl+o) shows each result
      expect(await tui.screen()).toContain("Read 2 files");
      tui.send("\x0f");
      const screen = await tui.waitFor((s) => s.includes("Read video"), "the transcript", 10000);
      expect(screen).toMatch(/Read audio \(3\.9 KB\)/);
      expect(screen).toMatch(/Read video \(3\.3 KB\)/);
    });
    const [q1, q2] = fake.requests("google").filter(isGenerate);
    // the description the Gemini model sees names audio and video
    const decl = q1.body.request.tools[0].functionDeclarations;
    expect(readDescription(decl, "Read")).toContain("This tool can read audio files (wav, mp3,");
    // the results, the fixed model turn, then the media as inlineData with their mime types
    const contents = q2.body.request.contents;
    // the reads run in parallel, so their results come in either order; the media follow that order
    const inline = contents.flatMap((c) => c.parts.filter((p) => p.inlineData).map((p) => ({ role: c.role, ...p.inlineData })));
    expect([...inline].sort((a, b) => a.mimeType.localeCompare(b.mimeType))).toEqual([
      { role: "user", mimeType: "audio/wav", data: WAV.toString("base64") },
      { role: "user", mimeType: "video/mp4", data: MP4.toString("base64") },
    ]);
    const responses = contents.flatMap((c) => c.parts.filter((p) => p.functionResponse)).map((p) => p.functionResponse.response.output);
    expect([...responses].sort()).toEqual([
      `Audio file read: ${wav} (3.9 KB, audio/wav). The audio itself follows.`,
      `Video file read: ${mp4} (3.3 KB, video/mp4). The video itself follows.`,
    ]);
    const order = responses.map((r) => (r.startsWith("Audio") ? [`Audio file ${wav}:`, "audio/wav"] : [`Video file ${mp4}:`, "video/mp4"]));
    const at = contents.findIndex((c) => c.role === "model" && c.parts.length === 1 && c.parts[0].text === MEDIA_ACK);
    expect(at).toBeGreaterThan(0);
    expect(contents[at + 1].parts.map((p) => p.text ?? p.inlineData.mimeType)).toEqual(order.flat());
    // nothing of it went to the first-party face
    expect(JSON.stringify(fake.requests("anthropic"))).not.toContain("meow_media");
  }, 120000);

  test("a session on one of upstream's models reads the wav as today: the binary-file refusal", async () => {
    seedGoogle(home.configDir);   // signed in to Google too: the acting model decides, not the sign-in
    // the session title is asked of the same model with the prompt inside it, so it gets its own
    // reply first: the main loop's prompt never holds "Write the title"
    fake.script("anthropic", claudeReply({ text: "Tone" }), { match: "Write the title" });
    fake.script("anthropic", claudeReply({ tool: { id: "toolu_m1", name: "Read", input: { file_path: wav } } }), { match: "listen to tone.wav", model: "opus" });
    fake.script("anthropic", claudeReply({ text: "REFUSED_AS_TODAY" }), { model: "opus" });
    await session(["--model", "claude-opus-5-5"], BASE(), async (tui) => {
      await tui.type("listen to tone.wav");
      await tui.waitFor((s) => s.includes("REFUSED_AS_TODAY"), "the answer", 60000);
    });
    const main = fake.requests("anthropic").filter((q) => String(q.body.model ?? "").includes("opus") && q.path.endsWith("/v1/messages"));
    expect(readDescription(main[0].body.tools, "Read")).not.toContain("audio");
    const result = main.flatMap(toolResults).find((b) => b.tool_use_id === "toolu_m1");
    expect(result.is_error).toBe(true);
    expect(JSON.stringify(result.content)).toContain("This tool cannot read binary files. The file appears to be a binary .wav file.");
    expect(JSON.stringify(fake.requests("anthropic"))).not.toContain("meow_media");
    expect(fake.requests("google").filter(isGenerate)).toEqual([]);
  }, 120000);
});
