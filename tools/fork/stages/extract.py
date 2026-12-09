#!/usr/bin/env python3
"""Extract the embedded module graph of a Bun standalone executable.

    python3 extract.py <binary> <outdir> [<version>]
    python3 extract.py --check <binary> [<version>]     (only the check below, writes nothing)

Linux layout (Bun 1.3/1.4): ELF section `.bun` = u64 payload length, then the
payload, which ends with an Offsets struct (32 bytes) and the trailer
"\\n---- Bun! ----\\n". Offsets.modules points at an array of 52-byte records:
six StringPointers {u32 offset, u32 length} (name, contents, sourcemap,
bytecode, module_info, bytecode_origin_path) and four u8 enums (encoding,
loader, format, side). Only names and contents are written; `/$bunfs/root/`
is stripped from names.

A release built with `bun --aot` has no JS source (see check()): nothing is written and the exit
status is 3, with the reason on stderr.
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

LAST_WITH_SOURCE = "2.1.337"
AOT_MAGIC = b"BUNAOT01"

class AotRelease(Exception):
    pass

def parse(p):
    """Module records of a payload: a list of (name, contents, enums, is_entry), plus the check."""
    assert p.endswith(TRAILER), "no Bun trailer"
    off = len(p) - len(TRAILER) - 32
    _bytes, mod_off, mod_len, entry = struct.unpack_from("<QIII", p, off)
    assert mod_len % REC == 0, f"module table {mod_len} not a multiple of {REC}"
    recs = [struct.unpack_from("<12I4B", p, mod_off + i * REC) for i in range(mod_len // REC)]
    return recs, entry

def is_aot(p, recs):
    """A `bun --aot` executable keeps no JS source: every JS record (loader 1) is empty, and a
    BUNAOT01 image sits in the payload ahead of the first record contents, which no record points to."""
    js = [r for r in recs if r[13] == 1]
    if js and all(r[3] == 0 for r in js):
        return True
    first_contents = min((r[2] for r in recs if r[2]), default=0)
    return p.find(AOT_MAGIC, 0, first_contents) >= 0

def check(p, recs, version="this release"):
    if is_aot(p, recs):
        raise AotRelease(f"upstream {version} was built with bun --aot: it has no JS source to patch; "
                         f"the last release with source is {LAST_WITH_SOURCE}")

def graph(binary, version="this release"):
    sec = section(binary)
    (n,) = struct.unpack_from("<Q", sec, 0)
    p = sec[8:8 + n]
    recs, entry = parse(p)
    check(p, recs, version)
    return p, recs, entry

def modules(binary, version="this release"):
    p, recs, entry = graph(binary, version)
    for i, f in enumerate(recs):
        sp = lambda k: p[f[2 * k]:f[2 * k] + f[2 * k + 1]]
        yield i == entry, sp(0).decode(), sp(1), f[12:]

def main(argv):
    if argv[0] == "--check":
        graph(argv[1], *argv[2:3])
        print("ok: JS source present")
        return
    binary, out = argv[0], argv[1]
    count = size = 0
    for is_entry, name, data, enums in modules(binary, *argv[2:3]):
        rel = name.split("/$bunfs/root/", 1)[-1].lstrip("/")
        dst = os.path.join(out, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        open(dst, "wb").write(data)
        count += 1
        size += len(data)
        if is_entry:
            print("entry:", rel)
    print(f"{count} modules, {size / 1e6:.1f} MB -> {out}")

if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except AotRelease as e:
        print(e, file=sys.stderr)
        sys.exit(3)
