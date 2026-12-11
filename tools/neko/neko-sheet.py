# Builds our neko: the 1990 oneko frames (xneko by Masayuki Koba, oneko by Tatsuya Kato; public
# domain per oneko's README and Debian's copyright file) with our edits, as role grids in
# customize/added/src/meow-pet/neko-sheet.json. With --preview it also writes neko-sheet.png here.
#
#   python3 -I tools/neko/neko-sheet.py [--preview]
import json, colorsys, sys
from collections import deque
from pathlib import Path
from PIL import Image
HERE = Path(__file__).resolve().parent
OUT = HERE.parent.parent / "customize/added/src/meow-pet/neko-sheet.json"
im = Image.open(HERE / "oneko.gif").convert("RGBA")
N = 32
CLEAR, INK, FILL, BLUSH, SHADES, SHINE, COLLAR, BELL, EAR, TIP, SOCK, SHADE, LIGHT, LINE, EYE, NOSE = range(16)
TILES = {"idle": (3, 3), "alert": (7, 3), "tired": (3, 2), "sleep1": (2, 0), "sleep2": (2, 1),
         "groom1": (5, 0), "groom2": (6, 0), "groom3": (7, 0), "E1": (3, 0), "E2": (3, 1),
         "SE1": (5, 1), "SE2": (5, 2), "S1": (6, 3), "S2": (7, 2), "NE1": (0, 2), "NE2": (0, 3),
         "N1": (1, 2), "N2": (1, 3), "wallE1": (2, 2), "wallE2": (2, 3), "wallN1": (0, 0), "wallN2": (0, 1), "loaf": (2, 1)}
def base(c, r):
    return [[CLEAR if im.getpixel((c*N+x, r*N+y))[3] == 0 else (INK if im.getpixel((c*N+x, r*N+y))[0] < 128 else FILL) for x in range(N)] for y in range(N)]
def at(g, x, y): return g[y][x] if 0 <= x < N and 0 <= y < N else CLEAR
NB4 = ((1, 0), (-1, 0), (0, 1), (0, -1))
def flood(g, x, y, role, limit):
    if at(g, x, y) != FILL: raise ValueError(f"seed {x},{y} is not fill")
    q, seen = deque([(x, y)]), {(x, y)}
    while q and len(seen) <= limit:
        cx, cy = q.popleft(); g[cy][cx] = role
        for dx, dy in NB4:
            p = (cx+dx, cy+dy)
            if p not in seen and at(g, *p) == FILL and len(seen) < limit: seen.add(p); q.append(p)
def keep_largest(g):
    seen, comps = set(), []
    for y in range(N):
        for x in range(N):
            if g[y][x] != CLEAR and (x, y) not in seen:
                comp, q = [], deque([(x, y)]); seen.add((x, y))
                while q:
                    cx, cy = q.popleft(); comp.append((cx, cy))
                    for dx, dy in NB4:
                        p = (cx+dx, cy+dy)
                        if p not in seen and at(g, *p) != CLEAR: seen.add(p); q.append(p)
                comps.append(comp)
    comps.sort(key=len)
    for comp in comps[:-1]:
        for x, y in comp: g[y][x] = CLEAR
def eye(g, x, y, h, widen):
    # a neko slit at column x, rows y..y+h-1 becomes a 2-wide eye with a highlight on top
    for k in range(h):
        g[y+k][x] = EYE
        if at(g, x+widen, y+k) == FILL: g[y+k][x+widen] = EYE
    g[y][x+widen if at(g, x+widen, y) == EYE else x] = SHINE
def px(g, pts, role):
    for x, y in pts:
        if 0 <= x < N and 0 <= y < N and g[y][x] != CLEAR: g[y][x] = role
def collar(g, pts, bell):
    px(g, [(x, y) for x, y in pts if at(g, x, y) == FILL], COLLAR)
    if bell: px(g, [bell], BELL)
def socks(g, rows=2):
    ys = [y for y in range(N) if FILL in g[y]]
    for y in ys[-rows:]:
        for x in range(N):
            if g[y][x] == FILL: g[y][x] = SOCK
def shade(g):
    # volume: fill under-hung by outline/clear at the bottom gets a shadow, at the top a light rim;
    # outline pixels inside the body (no clear neighbour) become softer lines
    out = [r[:] for r in g]
    for y in range(N):
        for x in range(N):
            v = g[y][x]
            if v == FILL:
                if at(g, x, y+1) in (CLEAR, INK) or (at(g, x+1, y) in (CLEAR, INK) and at(g, x, y+2) in (CLEAR, INK)): out[y][x] = SHADE
                elif at(g, x, y-1) in (CLEAR, INK) and at(g, x-1, y) != CLEAR: out[y][x] = LIGHT
            elif v == INK and all(at(g, x+dx, y+dy) != CLEAR for dx, dy in NB4):
                out[y][x] = LINE
    return out
FACE_IDLE = lambda g: (eye(g, 13, 10, 3, -1), eye(g, 19, 10, 3, 1), px(g, [(16, 14)], NOSE),
                       px(g, [(14, 15), (16, 15), (18, 15), (15, 16), (17, 16)], INK), px(g, [(11, 13), (21, 13)], BLUSH))
EARS_FRONT = lambda g: (flood(g, 12, 5, EAR, 5), flood(g, 20, 5, EAR, 5))
def edit(name, g):
    if name in ("idle", "alert"):
        if name == "alert": keep_largest(g)
        FACE_IDLE(g); EARS_FRONT(g); collar(g, [(15, 18), (16, 18), (17, 18)], (16, 19))
        flood(g, 30, 27, TIP, 3) if name == "idle" else flood(g, 25, 18, TIP, 4)
        socks(g)
    elif name == "tired":
        EARS_FRONT(g); px(g, [(11, 13), (21, 13)], BLUSH); collar(g, [(15, 18), (16, 18), (17, 18)], (16, 19)); flood(g, 30, 27, TIP, 3); socks(g)
    elif name in ("sleep1", "sleep2"):
        if name == "sleep1":
            # the drawn z letters: everything above the ears, and the first z's bottom stroke
            for y in range(0, 14):
                for x in range(N):
                    if x < 23: g[y][x] = CLEAR
            for x in [*range(8, 14), 18, 19, 20]: g[14][x] = CLEAR
        keep_largest(g); flood(g, 27, 18, TIP, 3)
    elif name == "groom1":
        flood(g, 5, 8, EAR, 4); flood(g, 13, 6, EAR, 4); px(g, [(7, 13)], BLUSH); flood(g, 30, 27, TIP, 3); socks(g)
    elif name == "groom2":
        flood(g, 4, 10, EAR, 3); flood(g, 10, 6, EAR, 4); flood(g, 30, 27, TIP, 3); socks(g)
    elif name == "groom3":
        flood(g, 13, 4, EAR, 4); flood(g, 29, 26, TIP, 3); socks(g)
    elif name == "E1":
        flood(g, 25, 6, EAR, 5); flood(g, 1, 4, TIP, 5); px(g, [(28, 15)], BLUSH)
        collar(g, [(21, y) for y in range(12, 17)] + [(22, y) for y in range(12, 17)], (22, 17))
    elif name in ("E3", "Ewalk1", "Ewalk2"):
        flood(g, 25, 6, EAR, 5); flood(g, 1, 4, TIP, 5); px(g, [(28, 15)], BLUSH)
        collar(g, [(21, y) for y in range(12, 17)] + [(22, y) for y in range(12, 17)], (22, 17)); socks(g)
    elif name == "E2":
        flood(g, 28, 10, EAR, 4); flood(g, 1, 16, TIP, 4); px(g, [(29, 18)], BLUSH)
        collar(g, [(22, y) for y in range(13, 19)] + [(23, y) for y in range(13, 19)], (23, 19))
    elif name == "loaf":
        # curled up like sleep2, but awake: our eyes over its closed ones, blush
        keep_largest(g)
        for ex in (15, 24):
            for x in (ex, ex + 1):
                for y in (22, 23): g[y][x] = EYE
            g[22][ex] = SHINE
        px(g, [(14, 24), (27, 24)], BLUSH); flood(g, 27, 18, TIP, 3) if at(g, 27, 18) == FILL else None
    elif name in ("S1", "S2"):
        # running toward you: the face is low on the frame
        eye(g, 13, 20, 3, -1); eye(g, 19, 20, 3, 1); px(g, [(16, 22)], NOSE); px(g, [(11, 22), (21, 22)], BLUSH)
    elif name in ("wallE1", "wallE2"):
        flood(g, 24, 2, EAR, 5)
        flood(g, 1, 18, TIP, 4) if name == "wallE1" else flood(g, 1, 23, TIP, 3)
    return g
DRAWN = {}
def from_text(path):
    return [[{".": CLEAR, "#": INK, "o": FILL}[ch] for ch in row] for row in open(path).read().split("\n")]
sheet = {}
for name, (c, r) in TILES.items():
    sheet[name] = shade(edit(name, base(c, r)))
for name, path in DRAWN.items():
    sheet[name] = shade(edit(name, from_text(path)))
# mirrored directions: our west is the east mirrored, so every edit carries over
mirror = lambda g: [row[::-1] for row in g]
for a, b in (("W1", "E1"), ("W2", "E2"), ("SW1", "SE1"), ("SW2", "SE2"), ("NW1", "NE1"), ("NW2", "NE2"), ("wallW1", "wallE1"), ("wallW2", "wallE2")):
    sheet[a] = mirror(sheet[b])
OUT.write_text(json.dumps(sheet, separators=(",", ":")))
print(len(sheet), "frames")
if "--preview" not in sys.argv: sys.exit()
body = (226, 112, 214)
h, l, s = colorsys.rgb_to_hls(*[v/255 for v in body])
partner = tuple(v*255 for v in colorsys.hls_to_rgb(((h*360-45) % 360)/360, l, min(1, s*1.05)))
mix = lambda a, b, u: tuple(int(a[i]+(b[i]-a[i])*u) for i in range(3))
ink = mix(partner, (20, 8, 30), 0.68)
def color(v, x, y):
    b = mix(body, partner, min(1, max(0, (x + y*1.3)/85)))
    return {INK: ink, LINE: mix(partner, (20, 8, 30), 0.6), BLUSH: mix(body, (255, 255, 255), 0.5), SHADES: (25, 20, 35), SHINE: (240, 242, 255),
            COLLAR: mix(partner, (20, 8, 30), 0.3), BELL: (250, 205, 90), EAR: mix(body, (255, 255, 255), 0.5), TIP: mix(b, (255, 255, 255), 0.6),
            SOCK: mix(b, (255, 255, 255), 0.55), SHADE: mix(b, (40, 10, 60), 0.25), LIGHT: mix(b, (255, 255, 255), 0.3), EYE: (35, 20, 45),
            NOSE: mix(body, (255, 255, 255), 0.35)}.get(v, b)
names = list(sheet)
Z = 5
out = Image.new("RGB", (8*(N*Z+6)+6, ((len(names)+7)//8)*(N*Z+6)+6), (60, 60, 60))
for i, n in enumerate(names):
    t = Image.new("RGB", (N, N), (29, 26, 36))
    for y in range(N):
        for x in range(N):
            if sheet[n][y][x] != CLEAR: t.putpixel((x, y), color(sheet[n][y][x], x, y))
    out.paste(t.resize((N*Z, N*Z), Image.NEAREST), (6+(i % 8)*(N*Z+6), 6+(i//8)*(N*Z+6)))
out.save(HERE / "neko-sheet.png")
