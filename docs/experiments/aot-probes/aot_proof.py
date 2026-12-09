#!/usr/bin/env python3
"""Show why extract gets no JS out of a Bun --aot executable.

    python3 -I aot_proof.py <meowcode binary>

Pure Python, read-only. Parses the ELF the same way tools/fork/stages/extract.py
does, prints the first module's first 200 bytes, then looks for a BUNAOT01
image ahead of the module contents and shows which ELF segment maps it.
"""
import struct
import sys

TRAILER = b"\n---- Bun! ----\n"
REC = 52
LOADERS = {1: "js", 5: "file", 10: "napi", 13: "text"}

b = open(sys.argv[1], "rb").read()
shoff, = struct.unpack_from("<Q", b, 0x28)
phoff, = struct.unpack_from("<Q", b, 0x20)
phentsize, phnum, shentsize, shnum, shstrndx = struct.unpack_from("<HHHHH", b, 0x36)
sh = [struct.unpack_from("<IIQQQQIIQQ", b, shoff + i * shentsize) for i in range(shnum)]
strtab_off = sh[shstrndx][4]
name = lambda e: b[strtab_off + e[0]:b.index(b"\0", strtab_off + e[0])].decode()
bun = next(e for e in sh if name(e) == ".bun")
sec_off, sec_addr = bun[4], bun[3]

n, = struct.unpack_from("<Q", b, sec_off)
p = b[sec_off + 8:sec_off + 8 + n]
assert p.endswith(TRAILER), "no Bun trailer"
_, mod_off, mod_len, entry = struct.unpack_from("<QIII", p, len(p) - len(TRAILER) - 32)
recs = [struct.unpack_from("<12I4B", p, mod_off + i * REC) for i in range(mod_len // REC)]
js = [r for r in recs if r[13] == 1]
first_contents = min(r[2] for r in recs if r[2])  # zero-length records still carry an offset

print(f".bun at file 0x{sec_off:x} / vaddr 0x{sec_addr:x}, payload {n} bytes, {len(recs)} records")
print(f"JS records: {len(js)}, with contents: {sum(r[3] > 0 for r in js)}, with bytecode: {sum(r[7] > 0 for r in js)}")
r0 = recs[0]
print(f"first module {p[r0[0]:r0[0] + r0[1]].decode()!r}: contents ({r0[3]} bytes) first 200 = {p[r0[2]:r0[2] + 200][:r0[3]]!r}")
print(f"payload bytes before the first record contents: {first_contents}")

i = p.find(b"BUNAOT01", 0, first_contents)
if i < 0:
    print("no BUNAOT01 image: JS source is in the records (pre-AOT layout)")
    sys.exit(0)
size, data_size, word3, vaddr, code_size = struct.unpack_from("<5Q", p, i + 32)
img_vaddr = sec_addr + 8 + i
print(f"\nBUNAOT01 image at payload +{i} (vaddr 0x{img_vaddr:x}), id {p[i + 8:i + 32].hex()}")
print(f"  image size   {size:>11}  (= unreferenced region {first_contents - i}: {size == first_contents - i})")
print(f"  stored vaddr 0x{vaddr:x}  (= its own load address: {vaddr == img_vaddr})")
print(f"  data part    {data_size:>11}  ends at 0x{img_vaddr + data_size:x}")
print(f"  code part    {code_size:>11}")
print(f"  word @+48    0x{word3:x}  (vaddr 0x{img_vaddr + word3:x}; meaning unknown, lies in the code part)")
print("ELF LOAD segments over the image:")
for k in range(phnum):
    t, fl, off, va, _, fsz, msz, _ = struct.unpack_from("<IIQQQQQQ", b, phoff + k * phentsize)
    if t == 1 and va < img_vaddr + size and va + fsz > sec_addr:
        perm = ("R" if fl & 4 else "-") + ("W" if fl & 2 else "-") + ("X" if fl & 1 else "-")
        tag = "  <- compiled JS (machine code)" if fl & 1 and fsz == code_size else ""
        print(f"  vaddr 0x{va:x} size 0x{fsz:x} ({fsz / 1e6:.1f} MB) {perm}{tag}")
print("first 64 bytes of the image:", p[i:i + 64].hex(" ", 8))
