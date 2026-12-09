"""Classify upstream linux-x64 releases as source-bearing or --aot, with a few HTTP range reads."""
import struct, sys, urllib.request
BASE = "https://downloads.claude.ai/claude-code-releases"
def rng(url, a, n):
    r = urllib.request.Request(url, headers={"Range": f"bytes={a}-{a+n-1}", "User-Agent": "range-probe"})
    return urllib.request.urlopen(r, timeout=60).read()
for v in sys.argv[1:]:
    u = f"{BASE}/{v}/linux-x64/claude"
    try:
        h = rng(u, 0, 64)
        shoff, = struct.unpack_from("<Q", h, 0x28); shentsize, shnum, shstrndx = struct.unpack_from("<HHH", h, 0x3A)
        sh = rng(u, shoff, shentsize * shnum)
        ent = [struct.unpack_from("<IIQQQQIIQQ", sh, i * shentsize) for i in range(shnum)]
        st = ent[shstrndx]; strtab = rng(u, st[4], st[5])
        name = lambda e: strtab[e[0]:strtab.index(b"\0", e[0])].decode()
        bun = next(e for e in ent if name(e) == ".bun")
        off, size = bun[4], bun[5]
        head = rng(u, off, 8 + 16384 + 8)
        n, = struct.unpack_from("<Q", head, 0)
        tail = rng(u, off + 8 + n - 48, 48)
        assert tail.endswith(b"\n---- Bun! ----\n")
        _, mo, ml, entry = struct.unpack_from("<QIII", tail, 0)
        aot = head[8 + 16376: 8 + 16384]
        print(v, "modules", ml // 52, "AOT image" if aot == b"BUNAOT01" else "no AOT image", aot)
    except Exception as e:
        print(v, "error", e)
