#!/usr/bin/env python3
"""Extract the embedded module graph of a Bun standalone executable.

    python3 extract.py <binary> <outdir>

Linux layout (Bun 1.3/1.4): ELF section `.bun` = u64 payload length, then the
payload, which ends with an Offsets struct (32 bytes) and the trailer
"\\n---- Bun! ----\\n". Offsets.modules points at an array of 52-byte records:
six StringPointers {u32 offset, u32 length} (name, contents, sourcemap,
bytecode, module_info, bytecode_origin_path) and four u8 enums (encoding,
loader, format, side). Only names and contents are written; `/$bunfs/root/`
is stripped from names.
"""
import os
import struct
import subprocess
import sys
import tempfile

TRAILER = b"\n---- Bun! ----\n"
REC = 52

def section(binary):
    with tempfile.NamedTemporaryFile() as t:
        subprocess.run(["objcopy", "-O", "binary", "--only-section=.bun", binary, t.name], check=True)
        return open(t.name, "rb").read()

def modules(binary):
    sec = section(binary)
    (n,) = struct.unpack_from("<Q", sec, 0)
    p = sec[8:8 + n]
    assert p.endswith(TRAILER), "no Bun trailer"
    off = len(p) - len(TRAILER) - 32
    _bytes, mod_off, mod_len, entry = struct.unpack_from("<QIII", p, off)
    assert mod_len % REC == 0, f"module table {mod_len} not a multiple of {REC}"
    for i in range(mod_len // REC):
        f = struct.unpack_from("<12I4B", p, mod_off + i * REC)
        sp = lambda k: p[f[2 * k]:f[2 * k] + f[2 * k + 1]]
        yield i == entry, sp(0).decode(), sp(1), f[12:]

if __name__ == "__main__":
    binary, out = sys.argv[1], sys.argv[2]
    count = size = 0
    for is_entry, name, data, enums in modules(binary):
        rel = name.split("/$bunfs/root/", 1)[-1].lstrip("/")
        dst = os.path.join(out, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        open(dst, "wb").write(data)
        count += 1
        size += len(data)
        if is_entry:
            print("entry:", rel)
    print(f"{count} modules, {size / 1e6:.1f} MB -> {out}")
