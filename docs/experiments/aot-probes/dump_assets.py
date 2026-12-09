import struct, sys, os
TRAILER = b"\n---- Bun! ----\n"; REC = 52
b = open(sys.argv[1], "rb").read(); out = sys.argv[2]
shoff, = struct.unpack_from("<Q", b, 0x28)
shentsize, shnum, shstrndx = struct.unpack_from("<HHH", b, 0x3A)
sh = [struct.unpack_from("<IIQQQQIIQQ", b, shoff + i * shentsize) for i in range(shnum)]
so = sh[shstrndx][4]
name = lambda e: b[so + e[0]:b.index(b"\0", so + e[0])].decode()
bun = next(e for e in sh if name(e) == ".bun")
n, = struct.unpack_from("<Q", b, bun[4]); p = b[bun[4] + 8:bun[4] + 8 + n]
_, mo, ml, entry = struct.unpack_from("<QIII", p, len(p) - len(TRAILER) - 32)
for i in range(ml // REC):
    f = struct.unpack_from("<12I4B", p, mo + i * REC)
    nm = p[f[0]:f[0]+f[1]].decode().split("/$bunfs/root/")[-1].replace("/", "__")
    if f[3]:
        open(os.path.join(out, nm), "wb").write(p[f[2]:f[2]+f[3]])
