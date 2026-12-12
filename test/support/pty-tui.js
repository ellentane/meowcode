// An interactive session of the built binary under a pty, for the end-to-end tests that need the
// TUI (-p runs none of the dialogs or the slash commands that open one).
// The driver below runs scripts/pty-harness.py's terminal (it answers the start-up capability
// queries and keeps the screen with pyte), steered over stdin from here, so a case waits on the
// fakes' requests and on the screen, never on a fixed delay. The fakes answer from the test's
// event loop, so the driver runs async (Bun.spawn). It needs python with pyte:
// MEOWCODE_PTY_PYTHON, else the fork tooling's venv, else python3.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BIN, baseEnv } from "./run-meowcode.js";

const HARNESS = new URL("../../scripts/pty-harness.py", import.meta.url).pathname;
const PTY_PYTHON = [process.env.MEOWCODE_PTY_PYTHON, path.join(os.homedir(), ".local/share/meowcode/fork/venv/bin/python"), "python3"]
  .filter(Boolean).find((py) => py === "python3" || fs.existsSync(py));
// Whether the pty cases can run: a binary, and a python with pyte.
export const PYTE = Boolean(BIN) && Bun.spawnSync([PTY_PYTHON, "-c", "import pyte"]).exitCode === 0;
// A screen request with `styles` also gets each row's cells as [char, fg, bg, bold, reverse], and
// one with `kitty` the kitty graphics on screen (the harness's KittyGraphics.state()).
const DRIVER = String.raw`
import importlib.util, json, os, pty, select, signal, struct, sys, fcntl, termios
harness_path, cols, rows, opts = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), json.loads(sys.argv[4])
cmd = sys.argv[5:]
spec = importlib.util.spec_from_file_location("pty_harness", harness_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Size: pass
size = Size(); size.cols = cols; size.rows = rows
size.cell_w, size.cell_h = opts["cell"]; size.kitty = opts["kitty"]
h = mod.Harness(size)
pid, fd = pty.fork()
if pid == 0:
    os.environ.update({"TERM": "xterm-256color", "COLORTERM": "truecolor", "LINES": str(rows), "COLUMNS": str(cols)})
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, cols * h.cell_w, rows * h.cell_h))
def emit(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
def styles():
    out = []
    for y in range(h.screen.lines):
        line = h.screen.buffer[y]
        out.append([[line[x].data, line[x].fg, line[x].bg, line[x].bold, line[x].reverse] for x in range(h.screen.columns)])
    return out
buf, alive, stdin = b"", True, sys.stdin.fileno()
try:
    while True:
        r, _, _ = select.select([fd, stdin] if alive else [stdin], [], [], 0.5)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b""
            if not data:
                alive = False
                emit({"exited": True})
            else:
                h.raw.extend(data); h.respond(fd, data); h.feed()
        if stdin in r:
            chunk = os.read(stdin, 65536)
            if not chunk:
                break
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                c = json.loads(line)
                if "send" in c and alive:
                    os.write(fd, c["send"].encode())
                if "screen" in c:
                    o = {"screen": c["screen"], "text": "\n".join(h.screen.display)}
                    if c.get("styles"):
                        o["styles"] = styles()
                    if c.get("kitty") and h.kitty:
                        o["kitty"] = h.kitty.state((h.cell_w, h.cell_h))
                    emit(o)
finally:
    if alive:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Starts BIN with `args` on a `cols` x `rows` terminal of `cell` pixel cells. The environment is
// baseEnv(configDir) plus `env`. With `kitty` the terminal shows kitty graphics: the build is told
// so (CLAUDE_CODE_FORCE_TERMINAL_IMAGES), and the screen keeps the images it places.
export function startTui({ args, env = {}, cwd, configDir, cols = 140, rows = 45, cell = { w: 8, h: 16 }, kitty = false }) {
  const opts = JSON.stringify({ cell: [cell.w, cell.h], kitty });
  const proc = Bun.spawn([PTY_PYTHON, "-c", DRIVER, HARNESS, String(cols), String(rows), opts, BIN, ...args], {
    cwd, env: { ...baseEnv(configDir), ...(kitty && { CLAUDE_CODE_FORCE_TERMINAL_IMAGES: "1" }), ...env }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const waiting = new Map();
  let serial = 0, exited = false, last = "", lastStyled = { text: "", styles: [] }, lastKitty = null;
  (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of proc.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let at;
      while ((at = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.exited) exited = true;
        if (msg.screen !== undefined) waiting.get(msg.screen)?.(msg);
      }
    }
    exited = true;
    for (const resolve of waiting.values()) resolve(null);
  })();
  const command = (o) => { proc.stdin.write(JSON.stringify(o) + "\n"); proc.stdin.flush(); };
  const request = (styles) => new Promise((resolve) => {
    const id = ++serial;
    waiting.set(id, (msg) => {
      waiting.delete(id);
      if (msg) {
        last = msg.text;
        if (msg.kitty) lastKitty = msg.kitty;
        if (styles) lastStyled = { text: msg.text, styles: msg.styles, ...(kitty && { kitty: lastKitty }) };
      }
      resolve(styles ? lastStyled : last);
    });
    command({ screen: id, ...(styles && { styles: true }), ...(kitty && { kitty: true }) });
  });
  const tui = {
    send: (keys) => command({ send: keys }),
    screen: () => (exited ? Promise.resolve(last) : request(false)),
    // The screen's text and, per row, its cells as [char, fg, bg, bold, reverse]; with `kitty`,
    // also `kitty`: { cell: [w, h], placements, images } (the harness's KittyGraphics.state()).
    styled: () => (exited ? Promise.resolve(lastStyled) : request(true)),
    // With `kitty`: the kitty graphics as of the last screen read ({ cell, placements, images }).
    kitty: () => lastKitty,
    // Waits until `ready(screen)` holds, checking every 150 ms.
    async waitFor(ready, what, ms = 20000) {
      const until = Date.now() + ms;
      for (;;) {
        const screen = await tui.screen();
        if (await ready(screen)) return screen;
        if (exited || Date.now() > until) throw new Error(`tui: no ${what} after ${ms} ms${exited ? " (the session exited)" : ""}\n${screen}`);
        await sleep(150);
      }
    },
    // Types a line and submits it once the prompt shows it, so it is never taken for a paste.
    async type(line) {
      tui.send(line);
      await tui.waitFor((s) => s.includes(line.slice(0, 40)), `typed "${line}"`, 5000);
      await sleep(150);
      tui.send("\r");
    },
    async close() {
      if (!exited) {
        tui.send("\x03");
        await sleep(200);
        tui.send("\x03");
        const until = Date.now() + 5000;
        while (!exited && Date.now() < until) await sleep(100);
      }
      try { proc.stdin.end(); } catch {}
      if (!exited) proc.kill("SIGKILL");
      await proc.exited;
    },
  };
  return tui;
}
