// The extract stage stops at once on a release built with `bun --aot`: it has no JS source, and
// names, customize and repair would only run on empty modules.
import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EXTRACT = path.resolve(import.meta.dir, "../tools/fork/stages/extract.py");
const RELEASES = path.join(os.homedir(), ".local/share/meowcode/fork/releases");
const MESSAGE = (v) => `upstream ${v} was built with bun --aot: it has no JS source to patch; the last release with source is 2.1.337`;

// a payload in the Bun layout: names and contents, a record table, the Offsets struct, the trailer.
// Each module is [loader, contents]; `aot` puts a BUNAOT01 image where no record points to.
const PY = `
import importlib.util, struct, sys, json
spec = importlib.util.spec_from_file_location("extract", ${JSON.stringify(EXTRACT)})
x = importlib.util.module_from_spec(spec); spec.loader.exec_module(x)
mods, aot, version = json.loads(sys.argv[1])
body = b"BUNAOT01" + bytes(56) if aot else b""
recs = []
for i, (loader, src) in enumerate(mods):
    name, data = f"/$bunfs/root/m{i}.js".encode(), src.encode()
    recs.append((len(body), len(name), len(body) + len(name), len(data), loader))
    body += name + data
table = len(body)
for r in recs:
    body += struct.pack("<12I4B", r[0], r[1], r[2], r[3], 0, 0, 0, 0, 0, 0, 0, 0, 0, r[4], 0, 0)
p = body + struct.pack("<QIII", len(body), table, len(recs) * x.REC, 0) + bytes(32 - 20) + x.TRAILER
rs, _ = x.parse(p)
try:
    x.check(p, rs, version); print("ok")
except x.AotRelease as e:
    print(e)
`;
const detect = (mods, aot = false) => {
  const r = Bun.spawnSync(["python3", "-c", PY, JSON.stringify([mods, aot, "2.1.999"])]);
  expect(r.stderr.toString()).toBe("");
  return r.stdout.toString().trim();
};

test("a graph whose JS records all have length 0 is an aot release", () => {
  expect(detect([[1, ""], [1, ""], [13, "text"]])).toBe(MESSAGE("2.1.999"));
});

test("a BUNAOT01 image ahead of the record contents is an aot release", () => {
  expect(detect([[1, "console.log(1)"]], true)).toBe(MESSAGE("2.1.999"));
});

test("a graph with JS source passes", () => {
  expect(detect([[1, "console.log(1)"], [1, ""], [13, "text"]])).toBe("ok");
  expect(detect([[13, "text"]])).toBe("ok"); // no JS records at all is not the aot signature
});

const bin = (v) => path.join(RELEASES, v, "meowcode");
const run = (v) => Bun.spawnSync(["python3", EXTRACT, "--check", bin(v), v]);

test.skipIf(!fs.existsSync(bin("2.1.330")))("the real 2.1.330 passes the check", () => {
  expect(run("2.1.330").exitCode).toBe(0);
});

test.skipIf(!fs.existsSync(bin("2.1.340")))("the real 2.1.340 fails the check with the aot message", () => {
  const r = run("2.1.340");
  expect(r.exitCode).toBe(3);
  expect(r.stderr.toString().trim()).toBe(MESSAGE("2.1.340"));
});
