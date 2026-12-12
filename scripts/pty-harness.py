#!/usr/bin/env python3
"""Run a TUI under a pty, answer its terminal capability queries, and dump the
screen it painted.

The TUI blocks at startup until the terminal answers XTVERSION, primary DA,
the kitty keyboard query, the kitty graphics query, DECRQM 2026/1016 and
`CSI 16 t`; this harness answers them the way a plain xterm-compatible
terminal would, feeds everything else through pyte, and prints the screen.
A Harness made with `kitty` set also shows kitty graphics (KittyGraphics),
for test/support/pty-tui.js's screen captures.

    python3 scripts/pty-harness.py --cols 100 --rows 30 --seconds 8 \
        --keys '3:hello\\r' -- bun src/cli

Needs `pyte` (pip install pyte). Raw output can be kept with --raw for
diffing escape streams between two builds.
"""
import argparse
import codecs
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

try:
    import pyte
except ImportError:  # pragma: no cover
    sys.exit("pyte is required: pip install pyte")

ESC = b"\x1b"
ST = b"\x1b\\"

# (pattern, reply). `reply` may be a callable(match, harness) -> bytes.
QUERIES = [
    (re.compile(rb"\x1b\[>0?q"), b"\x1bP>|pty-harness 1.0" + ST),  # XTVERSION
    (re.compile(rb"\x1b\[0?c"), b"\x1b[?62;22c"),  # primary DA: no 4, pyte draws no sixel
    (re.compile(rb"\x1b\[>0?c"), b"\x1b[>41;380;0c"),  # secondary DA
    (re.compile(rb"\x1b\[\?u"), b"\x1b[?0u"),  # kitty keyboard flags
    (re.compile(rb"\x1b_G([^\x1b]*?)\x1b\\"),  # kitty graphics: OK when the harness shows them
     lambda m, h: (b"\x1b_Gi=" + (re.search(rb"i=(\d+)", m.group(1)) or [None, b"0"])[1]
                   + (b";OK" if h.kitty else b";ENOTSUPPORTED") + ST) if b"a=q" in m.group(1) else b""),
    (re.compile(rb"\x1b\[\?(\d+)\$p"),  # DECRQM
     lambda m, h: b"\x1b[?" + m.group(1) + (b";2$y" if m.group(1) in (b"2026", b"1016", b"2004", b"1049") else b";0$y")),
    (re.compile(rb"\x1b\[16t"), lambda m, h: b"\x1b[6;%d;%dt" % (h.cell_h, h.cell_w)),
    (re.compile(rb"\x1b\[14t"), lambda m, h: b"\x1b[4;%d;%dt" % (h.rows * h.cell_h, h.cols * h.cell_w)),
    (re.compile(rb"\x1b\[18t"), lambda m, h: b"\x1b[8;%d;%dt" % (h.rows, h.cols)),
    (re.compile(rb"\x1b\[6n"), lambda m, h: b"\x1b[%d;%dR" % (h.screen.cursor.y + 1, h.screen.cursor.x + 1)),
    (re.compile(rb"\x1b\]10;\?(?:\x07|\x1b\\)"), b"\x1b]10;rgb:ffff/ffff/ffff" + ST),
    (re.compile(rb"\x1b\]11;\?(?:\x07|\x1b\\)"), b"\x1b]11;rgb:0000/0000/0000" + ST),
]
QUERY_RE = re.compile(b"|".join(b"(?:%s)" % q[0].pattern for q in QUERIES), re.DOTALL)

# Sequences pyte does not understand and would otherwise render as text.
FILTER_RE = re.compile(
    rb"\x1b[P_^X][^\x1b]*?\x1b\\"  # DCS / APC / PM / SOS
    rb"|\x1b\[[<>=?][0-9;]*[a-zA-Z]"  # private-prefixed CSI (kitty kbd, DECSET handled below)
    rb"|\x1b\[[0-9;]*\$p"  # DECRQM
    rb"|\x1b\[[0-9;]*t"  # window ops
    rb"|\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)",  # OSC 8 hyperlinks
    re.DOTALL,
)
# DECSET/DECRST that pyte does handle (cursor, mouse are harmless either way).
KEEP_PRIVATE_RE = re.compile(rb"\x1b\[\?(?:25|1049|1047|47|7)[hl]")

# A trailing partial escape sequence: hold it back until the rest arrives.
INCOMPLETE_RE = re.compile(
    rb"\x1b(?:\[[0-9;:<>=?]*[ -/]*|\][^\x07\x1b]*(?:\x1b)?|[P_^X][^\x1b]*(?:\x1b)?|[ -/]*)?$", re.DOTALL
)


KITTY_RE = re.compile(rb"\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\")


class KittyGraphics:
    """What a kitty terminal would show of the graphics protocol: the images uploaded (a=t, a=T,
    in chunks with m=1 .. m=0), the placements made (a=p, a=T) at the cursor's cell, and the
    deletes (a=d). Placements move with the text when the screen scrolls and go when it is
    cleared. Images are kept as the TUI sent them (format, compression, base64 data); a reader
    of the screen decodes them."""

    def __init__(self):
        self.images = {}  # id -> {"f", "o", "s", "v", "data"}
        self.placements = {}  # (id, pid) -> placement
        self.loading = None  # the upload whose chunks are still coming: [keys, [data, ...]]

    @staticmethod
    def keys(control):
        out = {}
        for kv in control.decode("ascii", "replace").split(","):
            k, _, v = kv.partition("=")
            if k:
                out[k] = v
        return out

    def apc(self, control, payload, cursor):
        if self.loading is not None:
            # a continuation chunk carries only m= (and q=)
            keys, parts = self.loading
            parts.append(payload)
            if self.keys(control).get("m", "0") != "1":
                self.loading = None
                self.finish(keys, b"".join(parts), cursor)
            return
        keys = self.keys(control)
        action = keys.get("a", "t")
        if action in ("t", "T"):
            if keys.get("m") == "1":
                self.loading = (keys, [payload])
            else:
                self.finish(keys, payload, cursor)
        elif action == "p":
            self.place(keys, cursor)
        elif action == "d":
            self.delete(keys)

    def finish(self, keys, data, cursor):
        if keys.get("t", "d") != "d":
            return  # files and shared memory: nothing the screen needs
        iid = int(keys.get("i", "0"))
        self.images[iid] = {"f": int(keys.get("f", "32")), "o": keys.get("o", ""),
                            "s": int(keys.get("s", "0")), "v": int(keys.get("v", "0")),
                            "data": data.decode("ascii")}
        if keys.get("a") == "T":
            self.place(keys, cursor)

    def place(self, keys, cursor):
        iid, pid = int(keys.get("i", "0")), int(keys.get("p", "0"))
        if iid not in self.images:
            return
        num = lambda k: int(keys.get(k, "0"))
        self.placements[(iid, pid)] = {
            "id": iid, "pid": pid, "row": cursor.y, "col": cursor.x, "X": num("X"), "Y": num("Y"),
            "x": num("x"), "y": num("y"), "w": num("w"), "h": num("h"),
            "c": num("c"), "r": num("r"), "z": num("z"),
        }

    def delete(self, keys):
        what = keys.get("d", "a")
        if what in ("a", "A"):
            self.placements.clear()
            if what == "A":
                self.images.clear()
        elif what in ("i", "I"):
            iid, pid = int(keys.get("i", "0")), int(keys.get("p", "0"))
            for key in [k for k in self.placements if k[0] == iid and (not pid or k[1] == pid)]:
                del self.placements[key]
            if what == "I":
                self.images.pop(iid, None)

    def scroll(self, top, bottom, by):
        """The lines top..bottom moved by `by` rows (-1: up, as on an index at the bottom)."""
        for p in self.placements.values():
            if top <= p["row"] <= bottom:
                p["row"] += by

    def state(self, cell):
        """The live placements and the images they show, for the screen request."""
        placed = sorted(self.placements.values(), key=lambda p: (p["z"], p["id"], p["pid"]))
        return {"cell": list(cell), "placements": placed,
                "images": {str(i): self.images[i] for i in {p["id"] for p in placed}}}


def kitty_screen(kitty, *args):
    """A pyte screen whose scrolls and clears move or delete kitty's placements, as in kitty."""

    class Screen(pyte.Screen):
        def index(self):
            top, bottom = self.margins or pyte.screens.Margins(0, self.lines - 1)
            if self.cursor.y == bottom:
                kitty.scroll(top, bottom, -1)
            super().index()

        def reverse_index(self):
            top, bottom = self.margins or pyte.screens.Margins(0, self.lines - 1)
            if self.cursor.y == top:
                kitty.scroll(top, bottom, 1)
            super().reverse_index()

        def erase_in_display(self, how=0, *a, **kw):
            if how in (2, 3):
                kitty.placements.clear()
            super().erase_in_display(how, *a, **kw)

        def reset(self):
            kitty.placements.clear()
            super().reset()

    return Screen(*args)


def parse_keys(spec):
    """'2.5:hello\\r' -> (2.5, b'hello\\r')"""
    delay, _, text = spec.partition(":")
    return float(delay), codecs.decode(text, "unicode_escape").encode("utf-8")


class Harness:
    def __init__(self, args):
        self.cols, self.rows = args.cols, args.rows
        self.cell_w, self.cell_h = getattr(args, "cell_w", 8), getattr(args, "cell_h", 16)
        # with `kitty` set the terminal shows kitty graphics: it answers the graphics query with OK
        # and keeps the images and placements (KittyGraphics) instead of dropping them
        self.kitty = KittyGraphics() if getattr(args, "kitty", False) else None
        self.screen = kitty_screen(self.kitty, self.cols, self.rows) if self.kitty else pyte.Screen(self.cols, self.rows)
        self.stream = pyte.ByteStream(self.screen)
        self.raw = bytearray()
        self.replies = []
        self.pending = b""
        self.fed = 0

    def respond(self, fd, data):
        buf = self.pending + data
        last = 0
        for m in QUERY_RE.finditer(buf):
            for pat, reply in QUERIES:
                sm = pat.match(buf, m.start())
                if sm and sm.end() == m.end():
                    out = reply(sm, self) if callable(reply) else reply
                    if out:
                        os.write(fd, out)
                        self.replies.append((sm.group(0), out))
                    break
            last = m.end()
        self.pending = buf[last:][-128:]

    def feed(self):
        chunk = bytes(self.raw[self.fed:])
        m = INCOMPLETE_RE.search(chunk)
        if m and m.start() < len(chunk) and chunk[m.start():m.start() + 1] == ESC:
            chunk = chunk[:m.start()]
        if not chunk:
            return
        self.fed += len(chunk)

        def repl(mm):
            s = mm.group(0)
            return s if KEEP_PRIVATE_RE.match(s) else b""

        if not self.kitty:
            self.stream.feed(FILTER_RE.sub(repl, chunk))
            return
        # the text up to each graphics command first, so a placement lands at the cursor's cell
        at = 0
        for m in KITTY_RE.finditer(chunk):
            self.stream.feed(FILTER_RE.sub(repl, chunk[at:m.start()]))
            self.kitty.apc(m.group(1), m.group(2) or b"", self.screen.cursor)
            at = m.end()
        self.stream.feed(FILTER_RE.sub(repl, chunk[at:]))

    def dump(self):
        lines = []
        for y, line in enumerate(self.screen.display):
            lines.append("%3d|%s|" % (y, line.rstrip()))
        return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cols", type=int, default=100)
    ap.add_argument("--rows", type=int, default=30)
    ap.add_argument("--seconds", type=float, default=8, help="how long to run before dumping (with --until: at most)")
    ap.add_argument("--until", action="append", default=[], metavar="TEXT",
                    help="dump as soon as the screen shows every TEXT and output has been quiet for --settle seconds")
    ap.add_argument("--settle", type=float, default=0.6)
    ap.add_argument("--keys", action="append", default=[], metavar="DELAY:TEXT",
                    help="send TEXT (python escapes allowed) DELAY seconds after start; repeatable")
    ap.add_argument("--raw", help="write the raw output stream here")
    ap.add_argument("--replies", action="store_true", help="print the queries answered")
    ap.add_argument("--env", action="append", default=[], metavar="K=V")
    ap.add_argument("--snap", action="append", default=[], type=float, metavar="SECONDS",
                    help="also print the screen this many seconds after start (to stderr); repeatable")
    ap.add_argument("--cells", action="store_true",
                    help="print the screen as JSON rows of [char, fg, bg] cells (colours as pyte gives them: "
                         "a hex string for truecolor, a name for palette colours, 'default')")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    args = ap.parse_args()
    cmd = args.cmd[1:] if args.cmd[:1] == ["--"] else args.cmd
    if not cmd:
        ap.error("no command given")

    h = Harness(args)
    keys = sorted(parse_keys(k) for k in args.keys)
    snaps = sorted(args.snap)

    pid, fd = pty.fork()
    if pid == 0:
        os.environ.update({"TERM": "xterm-256color", "COLORTERM": "truecolor",
                           "LINES": str(args.rows), "COLUMNS": str(args.cols)})
        for kv in args.env:
            k, _, v = kv.partition("=")
            os.environ[k] = v
        os.execvp(cmd[0], cmd)

    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", args.rows, args.cols, args.cols * 8, args.rows * 16))
    start = time.monotonic()
    deadline = start + args.seconds
    last_output = start
    exited = False
    try:
        while True:
            now = time.monotonic()
            while keys and now - start >= keys[0][0]:
                os.write(fd, keys.pop(0)[1])
            while snaps and now - start >= snaps[0]:
                print("== %.1fs\n%s" % (snaps.pop(0), h.dump()), file=sys.stderr)
            if now >= deadline:
                break
            if args.until and not keys and now - last_output >= args.settle:
                shown = "\n".join(h.screen.display)
                if all(t in shown for t in args.until):
                    break
            timeout = min(deadline - now, (keys[0][0] - (now - start)) if keys else 1.0,
                          (snaps[0] - (now - start)) if snaps else 1.0, 0.25)
            r, _, _ = select.select([fd], [], [], max(timeout, 0))
            if fd in r:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    exited = True
                    break
                if not data:
                    exited = True
                    break
                last_output = time.monotonic()
                h.raw.extend(data)
                h.respond(fd, data)
                h.feed()
    finally:
        h.fed = max(0, h.fed)
        try:
            h.feed()
        except Exception:
            pass
        if not exited:
            try:
                os.kill(pid, signal.SIGTERM)
                time.sleep(0.3)
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass
        os.close(fd)

    if args.raw:
        with open(args.raw, "wb") as f:
            f.write(h.raw)
    if args.replies:
        for q, a in h.replies:
            print("query %r -> %r" % (q, a), file=sys.stderr)
    if args.cells:
        import json
        rows = []
        for y in range(h.screen.lines):
            line = h.screen.buffer[y]
            rows.append([[line[x].data, line[x].fg, line[x].bg] for x in range(h.screen.columns)])
        print(json.dumps(rows))
    else:
        print(h.dump())
    print("-- %d bytes of output, %d queries answered, process %s" % (
        len(h.raw), len(h.replies), "exited" if exited else "killed"), file=sys.stderr)


if __name__ == "__main__":
    main()
