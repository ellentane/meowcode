import struct, sys
TRAILER = b"\n---- Bun! ----\n"; REC = 52
LOADERS = {0:"?",1: "js", 2:"jsx",3:"ts",4:"tsx",5: "file", 6:"json",7:"toml",8:"wasm",9:"css",10: "napi", 11:"base64",12:"dataurl",13: "text",14:"bunsh",15:"sqlite",16:"sqlite_embedded",17:"html"}
b = open(sys.argv[1], "rb").read()
shoff, = struct.unpack_from("<Q", b, 0x28)
shentsize, shnum, shstrndx = struct.unpack_from("<HHH", b, 0x3A)
sh = [struct.unpack_from("<IIQQQQIIQQ", b, shoff + i * shentsize) for i in range(shnum)]
so = sh[shstrndx][4]
name = lambda e: b[so + e[0]:b.index(b"\0", so + e[0])].decode()
print([name(e) for e in sh])
bun = next(e for e in sh if name(e) == ".bun")
n, = struct.unpack_from("<Q", b, bun[4]); p = b[bun[4] + 8:bun[4] + 8 + n]
_, mo, ml, entry = struct.unpack_from("<QIII", p, len(p) - len(TRAILER) - 32)
print("entry", entry, "flags tail", p[len(p)-len(TRAILER)-12:len(p)-len(TRAILER)].hex())
for i in range(ml // REC):
    f = struct.unpack_from("<12I4B", p, mo + i * REC)
    nm = p[f[0]:f[0]+f[1]].decode(errors="replace")
    print(i, nm, "contents", f[3], "sourcemap", f[5], "bytecode", f[7], "loader", LOADERS.get(f[13], f[13]), "enc", f[12], "fmt", f[14], "side", f[15])
