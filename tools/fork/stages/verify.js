// verify: check the exact binary that will be installed.
//
//   version       --version names the release and this build
//   help          --help works
//   startup       --version answers within STARTUP_MS (median of three): the build is bytecode
//   no-login      a print-mode run with an empty config asks for /login (the app boots)
//   contained     no checkout or store path inside the binary; runs from an empty directory
//   tui           the interactive UI renders under a pty: banner, prompt
//   visual        the mascot is drawn in the pink/purple gradient (upstream's is orange), and
//                 no "Claude Code"/"Clawd" anywhere on screen
//   cat           the living cat is on the first screen, in the gradient (scripted to nap, so the
//                 screen settles)
//   tests         bun test, against the tree this binary was built from (parallel, memory-capped);
//                 a failure logs the failing tests' names (up to 20) and the totals
//
// The TUI runs against a throwaway config (onboarding done, the first-run auto mode notice seen so
// the screen settles, its directory trusted, nobody logged in): what it shows can't depend on your
// settings, hooks, MCP servers or which folders you trust, and verifying never touches your real
// config.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REPO, NODE_PATH, sh, log } from "../lib/run.js";
import { STORE, at } from "../lib/store.js";

export function python() {
  const venv = at("venv");
  const py = path.join(venv, "bin/python3");
  if (sh(py, ["-c", "import pyte"], { allowFail: true }).status === 0) return py;
  sh("python3", ["-m", "venv", venv]);
  sh(path.join(venv, "bin/pip"), ["install", "-q", "pyte"]);
  return py;
}

// the first screen, as soon as it shows the banner and the prompt (30s at most)
function screen(bin, dir, version) {
  // a short working directory: the banner prints it, and the text cat needs blank rows beside it
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "vf-")), config = path.join(dir, "config");
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, hasSeenAutoDefaultNotice: true, theme: "dark", projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
  // the cat naps (its closed eyes are what the screen waits for), so the screen settles. The nap
  // comes once the cat is in the window: the keeper only hears the moments of the window that
  // holds it, and a window waits a moment for the terminal's cell before it shows the cat.
  const script = path.join(dir, "cat-nap.jsonl");
  fs.writeFileSync(script, `${JSON.stringify({ at: 3000, event: { type: "interact", action: "nap" } })}\n`);
  try {
    const r = sh("env", [...unsetMarkers(), python(), path.join(REPO, "scripts/pty-harness.py"), "--cells", "--cols", "120", "--rows", "36", "--seconds", "30",
      "--until", `Meowcode v${version}`, "--until", "❯", "--until", "‿ ω ‿", "--", bin],
    { allowFail: true, timeout: 90_000, cwd, env: { ...cleanEnv(), CLAUDE_CONFIG_DIR: config, ANTHROPIC_API_KEY: "", MEOWCODE_CAT_SCRIPT: script } });
    try { return JSON.parse(r.stdout); } catch { return null; }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

const pinkish = (hex) => {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return b > g && r > g;
};

const FACE = /[●‿°O] ω [●‿°O]/g;

// The living cat on the first screen. Without kitty graphics (as here, under a pty) it is the text
// cat, standing on whatever ledge it found: its face (an eye, ω, an eye, as sprites.js draws them:
// ● ‿ ° O) anywhere but in the banner's mascot (the first 4 rows' first 10 columns, as the visual
// check reads it), so a stray ω in the text is not it, and in the cells around the face
// (its 3 rows, 6 columns to each side) at least 6 truecolor cells, all in the pink/purple
// gradient. -> [ok, detail]
export function catOnScreen(cells) {
  const faces = cells.flatMap((row, y) => {
    // a cell may hold more than one UTF-16 unit (an emoji, a combining mark): the match's index
    // in the row's text is mapped back to the cell it is in
    const chars = row.map((c) => c[0] || " ");
    const cellAt = chars.flatMap((ch, x) => Array(ch.length).fill(x));
    const text = chars.join("");
    return [...text.matchAll(FACE)].map((m) => ({ x: cellAt[m.index + m[0].indexOf("ω")], y })).filter(({ x }) => !(y < 4 && x < 10));
  });
  if (!faces.length) return [false, "no cat face on the first screen"];
  const { x, y } = faces[0];
  const box = cells.slice(Math.max(0, y - 1), y + 2).flatMap((row) => row.slice(Math.max(0, x - 6), x + 7));
  const art = box.filter((c) => c[0].trim() && /^[0-9a-f]{6}$/.test(c[1]) && c[1] !== "000000");
  const face = box.filter((c) => /^[0-9a-f]{6}$/.test(c[2] ?? ""));
  const coloured = [...art.map((c) => c[1]), ...face.map((c) => c[2])];
  const off = coloured.filter((h) => !pinkish(h));
  if (coloured.length < 6) return [false, `cat not drawn (${coloured.length} coloured cells)`];
  return [off.length === 0, off.length ? `cat cells off-palette: ${off.slice(0, 4).join(", ")}` : ""];
}

// the build must not inherit this process's own session markers or updater switches
function cleanEnv() {
  const env = { ...process.env, DISABLE_AUTOUPDATER: "1" };
  for (const k of Object.keys(env)) if (/^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE") delete env[k];
  return env;
}

// ...and the screen must not inherit the terminal this runs in: the markers a kitty, tmux or
// similar session sets make the build draw the cat as images, which a pty's screen can't show.
// sh() merges its env over this process's, so these are unset by `env -u` instead.
const TERMINAL_MARKERS = /^(KITTY_|WEZTERM_|GHOSTTY_|ITERM_|WT_|VTE_|KONSOLE_|TERM_PROGRAM|TERM_SESSION_ID|LC_TERMINAL|TMUX|STY$)/;
const unsetMarkers = () => Object.keys(process.env).filter((k) => TERMINAL_MARKERS.test(k) || /^CLAUDE_?CODE_/.test(k) || k === "CLAUDECODE").flatMap((k) => ["-u", k]);

// The suite runs in an environment of its own (`env -i`): from this process only what finds its
// tools, the home it prints paths under, the user session systemd-run --user talks to and the
// store override, plus what verify sets. Nothing of a session the build was started from:
// CLAUDECODE, CLAUDE_CODE_* (its messaging socket, session id, entrypoint), its real
// CLAUDE_CONFIG_DIR, ANTHROPIC_* or a terminal's markers would change what the tests see. HOME
// stays real, so a config-dir fallback (`~/.claude`, the owner's real config) would be read and
// written by a test that does not set its own: the suite gets a CLAUDE_CONFIG_DIR of its own, a
// fresh directory under the system's temp directory that the caller removes afterwards (it is
// env.CLAUDE_CONFIG_DIR), unless `set` names one.
const SUITE_KEEP = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z]+|TZ|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|MEOWCODE_FORK_STORE)$/;
export function suiteEnv(base, set) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (SUITE_KEEP.test(k) && typeof v === "string") env[k] = v;
  const config = set?.CLAUDE_CONFIG_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-verify-config-"));
  return { ...env, CLAUDE_CONFIG_DIR: config, ...set };
}

// a bytecode build starts in ~50 ms and one parsed from source in ~900 ms; well clear of both
const STARTUP_MS = 300;

// The suite runs as TEST_WORKERS processes, each file in a fresh global (`--parallel` implies
// `--isolate`), the slowest files first by the durations the last run recorded. Measured on a
// 16-thread machine at load ~10, peak RSS of the whole tree of processes: one process 76 s at
// 2.3 GB, three 31-36 s at 2.5-3.3 GB, four 24-27 s at 3.6-4.1 GB. Since the provider work
// several files peak at 2.7-3.8 GB each on their own, and three of them running at once went past
// the cap, so two workers: slower, but two of the heaviest still fit under it. With the Gemini
// media round trip (3.3 GB on its own) two of them together came to 6.6-8 GB, so the cap is 10G.
// The run is held to TEST_MEMORY in a systemd scope with no swap, so a test that runs away fails
// verify with an out-of-memory kill of its own instead of drawing the system's OOM handling onto
// the build; without a systemd user session it runs uncapped. Temp files go to a directory of
// their own, removed afterwards: a detached cleanup a test leaves running does not outlive the
// scope. It stays under the system's temp directory, as the tests expect (they print a path
// under $HOME as `~/...`, and the yolo gate guards a /var/tmp that holds the session's cwd).
const TEST_WORKERS = 2;
const TEST_MEMORY = "10G";
// The whole suite took 5 min 40 s on its two workers at the end of 2026; a run is stopped at
// twice the time it needs, and says that it was stopped rather than which tests it hadn't finished.
const TEST_TIMEOUT_MS = 12 * 60_000;
function testCommand() {
  const bun = ["bun", "test", `--parallel=${TEST_WORKERS}`, `--timings=${at("test-timings.json")}`, "--update-timings", "test/"];
  const scope = ["systemd-run", "--user", "--scope", "--quiet", "--collect", "-p", `MemoryMax=${TEST_MEMORY}`, "-p", "MemorySwapMax=0"];
  if (sh(scope[0], [...scope.slice(1), "true"], { allowFail: true, timeout: 30_000 }).status === 0) return [scope[0], [...scope.slice(1), ...bun]];
  log(`verify tests: no systemd user session, so the suite runs without its ${TEST_MEMORY} cap`);
  return [bun[0], bun.slice(1)];
}

// What a failed suite run says: the names of its failing tests (bun prints `(fail) <name>` lines;
// the first `max`, without repeats, then how many more) and its totals. `out` is the run's stdout
// and stderr together.
export function testsReport(out, max = 20) {
  const lines = String(out).replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/);
  const names = [...new Set(lines.map((l) => /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/.exec(l.trim())?.[1]).filter(Boolean))];
  const totals = lines.map((l) => l.trim()).filter((l) => /^\d+ (pass|fail|skip|todo|snapshots?|expect\(\) calls)\b/.test(l) || /^Ran \d+ tests?/.test(l));
  return {
    failing: names.slice(0, max),
    more: Math.max(0, names.length - max),
    totals: totals.join(" | ") || lines.filter((l) => l.trim()).slice(-3).join(" | "),
  };
}

export function verify(bin, { version, buildId, tree }) {
  const results = [];
  const check = (name, fn) => {
    let ok = false, detail = "";
    try { [ok, detail] = fn(); } catch (e) { detail = e.message; }
    results.push({ name, ok, detail: String(detail ?? "").slice(0, 300) });
    log(`verify ${name}: ${ok ? "ok" : "FAIL"}${ok || !detail ? "" : ` (${String(detail).slice(0, 160)})`}`);
  };
  const empty = fs.mkdtempSync(at("work", "verify-"));
  try {
    const run = (args, extra = {}) => sh(bin, args, { allowFail: true, timeout: 60_000, cwd: empty, ...extra, env: { ...cleanEnv(), ...extra.env } });
    check("version", () => {
      const want = `${version} (Meowcode ${buildId})`;
      const got = run(["--version"]).stdout.trim();
      return [got === want, `got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`];
    });
    check("startup", () => {
      const times = [0, 1, 2].map(() => { const t = performance.now(); run(["--version"]); return performance.now() - t; }).sort((a, b) => a - b);
      return [times[1] < STARTUP_MS, `${Math.round(times[1])} ms (limit ${STARTUP_MS} ms)`];
    });
    check("help", () => { const r = run(["--help"]); return [r.status === 0 && /Usage/i.test(r.stdout), `exit ${r.status}`]; });
    check("no-login", () => {
      const r = run(["-p", "hi"], { env: { CLAUDE_CONFIG_DIR: empty, ANTHROPIC_API_KEY: "" } });
      const out = (r.stdout + r.stderr).trim();
      return [/Not logged in|\/login/i.test(out), out.split("\n").pop()];
    });
    check("contained", () => {
      const buf = fs.readFileSync(bin);
      const leaks = [REPO, STORE].filter((p) => buf.includes(Buffer.from(p)));
      return [leaks.length === 0, leaks.length ? `binary names ${leaks.join(", ")}` : ""];
    });
    const cells = screen(bin, path.join(empty, "tui"), version);
    const text = cells ? cells.map((row) => row.map((c) => c[0]).join("")).join("\n") : "";
    check("tui", () => [text.includes(`Meowcode v${version}`) && text.includes("❯"), cells ? text.split("\n").filter((l) => l.trim()).slice(0, 4).join(" | ") : "no screen"]);
    check("visual", () => {
      if (!cells) return [false, "no screen"];
      const bad = ["Claude Code", "Clawd"].filter((w) => text.includes(w));
      // mascot: the art in the banner's left columns, truecolor cells
      const art = cells.slice(0, 4).flatMap((row) => row.slice(0, 10)).filter((c) => c[0].trim() && /^[0-9a-f]{6}$/.test(c[1]) && c[1] !== "000000");
      const rgb = (h) => [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
      const offHue = art.filter((c) => { const [r, g, b] = rgb(c[1]); return !(b > g && r > g); });
      const ok = !bad.length && art.length >= 6 && !offHue.length;
      return [ok, bad.length ? `screen shows ${bad.join(", ")}` : art.length < 6 ? `mascot not drawn (${art.length} coloured cells)` : `mascot cells off-palette: ${offHue.slice(0, 4).map((c) => c[1]).join(", ")}`];
    });
    check("cat", () => (cells ? catOnScreen(cells) : [false, "no screen"]));
    check("tests", () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-verify-"));
      let config;
      try {
        const [cmd, args] = testCommand();
        const env = suiteEnv(process.env, { NODE_PATH, TMPDIR: tmp, MEOWCODE_SRC: tree, MEOWCODE_BIN: bin, MEOWCODE_REWIND_BIN: bin, MEOWCODE_REWIND_PYTHON: python() });
        config = env.CLAUDE_CONFIG_DIR;
        const r = sh("env", ["-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), cmd, ...args], { allowFail: true, cwd: REPO, timeout: TEST_TIMEOUT_MS });
        if (r.signal) return [false, `the suite was stopped by ${r.signal} after ${TEST_TIMEOUT_MS / 60_000} minutes or at the memory cap, before it finished`];
        const report = testsReport(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
        if (r.status !== 0) {
          for (const name of report.failing) log(`verify tests: (fail) ${name}`);
          if (report.more) log(`verify tests: ... and ${report.more} more failing`);
        }
        return [r.status === 0, report.totals];
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
        if (config) fs.rmSync(config, { recursive: true, force: true });
      }
    });
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  return results;
}

if (import.meta.main) {
  const [bin, version, buildId, tree] = process.argv.slice(2);
  const r = verify(path.resolve(bin), { version, buildId, tree: tree && path.resolve(tree) });
  process.exit(r.every((c) => c.ok) ? 0 : 1);
}
