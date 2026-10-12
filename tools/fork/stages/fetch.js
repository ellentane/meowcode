// fetch: upstream releases, verified the way the official installer verifies them.
//
//   latest()        the newest version number (a few bytes: safe to call from the TUI)
//   fetch(version)  download (resuming) and verify -> releases/<v>/meowcode
//
// The manifest is checked against its RSA-SHA512 signature sidecar and the pinned public key
// (both from upstream's native installer); the binary must match the signed manifest's sha256.
// Nothing unverified is kept.
//
//   bun tools/fork/stages/fetch.js latest | <version>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { at, HOME } from "../lib/store.js";

const BASE = "https://downloads.claude.ai/claude-code-releases";
const PLATFORM = "linux-x64";
const PREFIX = Buffer.from("claude-code-manifest-v1\x00");
const PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEAp28rSV5I8HmK8CK9GixB
UZR/gtJxeOCsRXO4EJiej40jzBmQA3cWXGosVO82ZfFsRKVTtMC5iB/HH9sxjncr
mYNWGroJNbx29m/FgYQBgkCXT4AfFl6rnnXqRGLZOerj/4AqE4yQ1GZbhBgR55Z7
ro0ieKK8RHYUspBKAFHyWRhCCz6THW6YRbf0p/hG/08TOY6Sj3cJ7/AEoTRf9ZmV
NX1k0KvbUSiVGpGY9OIHWgxRJUF2pArU4o/hk+sqGAgEUh8Bjvjwvz6+quLXPg+y
0Y8Ugb1Fg6BUppam/zydYY/Q/+yNjnuF154gD1jEeeir8R5czs6zUHSbo2yXUpAs
IdWYo5End8vGsluVmFExnUWm/fTVMGoM5Wm3v1VRepMydEnJ+atz4oQdmPQcKNAi
p5GJO2uyk++xFr9CpKvlR5jral92toYV/m+mur3va8ydamWBo/qG7/wt0sdS81Iw
H6lcu0SQ39rgKD+bdoPLv05EqVMYTFRI2QZEsWGYTMs0DOrfCIJFH50qyD0x4sWw
1gEWeG3jDgY8cj2StZz+zjqzUd05CibcCzEAGm1EQg5y9D40tIsAU1OI7bpgQ9V0
lC8lrqE7zJY66UK9Z1daA8jrdDi6migNjHFrXfT3V4QvMthCIO05q05SS3x2G3Zp
IgmI+CePUPB1pDf+lhPkU1MCAwEAAQ==
-----END PUBLIC KEY-----
`;

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

// Returns the verified manifest object; throws on any mismatch.
async function signedManifest(version) {
  const dir = at("releases", version);
  fs.mkdirSync(dir, { recursive: true });
  const mf = path.join(dir, "manifest.json"), sf = path.join(dir, "manifest.sig.json");
  const bytes = fs.existsSync(mf) ? fs.readFileSync(mf) : await get(`${BASE}/${version}/manifest.json`);
  const sidecarBytes = fs.existsSync(sf) ? fs.readFileSync(sf) : await get(`${BASE}/${version}/manifest.json.raw-sig.json`);
  const sidecar = JSON.parse(sidecarBytes.toString("utf8"));
  if (sidecar.schema !== 1 || sidecar.algorithm !== "RSASSA-PKCS1-v1_5-SHA512") throw new Error("unexpected signature sidecar format");
  const key = crypto.createPublicKey(PUBLIC_KEY);
  const keySha = crypto.createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
  if (sidecar.publicKeySha256 !== keySha) throw new Error("signature made with a different key");
  if (!crypto.verify("sha512", Buffer.concat([PREFIX, bytes]), key, Buffer.from(sidecar.signature, "base64"))) throw new Error("manifest signature invalid");
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (manifest.version !== version) throw new Error(`manifest is for ${manifest.version}, not ${version}`);
  if (!manifest.platforms?.[PLATFORM]?.checksum) throw new Error(`manifest has no ${PLATFORM} build`);
  fs.writeFileSync(mf, bytes);
  fs.writeFileSync(sf, sidecarBytes);
  return manifest;
}

const sha256File = (p) => new Promise((res, rej) => {
  const h = crypto.createHash("sha256");
  fs.createReadStream(p).on("data", (d) => h.update(d)).on("end", () => res(h.digest("hex"))).on("error", rej);
});

export async function latest() {
  const v = (await get(`${BASE}/latest`)).toString("utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`bad version ${JSON.stringify(v)}`);
  return v;
}

export async function fetchRelease(version) {
  const manifest = await signedManifest(version);
  const want = manifest.platforms[PLATFORM].checksum;
  const bin = at("releases", version, "meowcode");
  if (fs.existsSync(bin)) {
    if ((await sha256File(bin)) !== want) throw new Error(`stored ${bin} does not match the signed manifest`);
    return bin;
  }
  // a binary the old pipeline already downloaded: verify it, then hard-link instead of re-downloading
  const old = path.join(HOME, "upstream/bin", version);
  if (fs.existsSync(old) && (await sha256File(old)) === want) {
    try { fs.linkSync(old, bin); } catch { fs.copyFileSync(old, bin); }
    return bin;
  }
  const part = bin + ".part";
  // curl resumes across stalls; the bucket is known to stall mid-download
  for (let attempt = 1; attempt <= 30; attempt++) {
    const r = spawnSync("curl", ["-fsS", "-C", "-", "--speed-limit", "20000", "--speed-time", "30", "-o", part, `${BASE}/${version}/${PLATFORM}/claude`], { stdio: "inherit" });
    if (r.status === 0) break;
    if (attempt === 30) throw new Error("download kept failing");
  }
  const got = await sha256File(part);
  if (got !== want) { fs.rmSync(part); throw new Error(`checksum mismatch: got ${got}, signed manifest says ${want}`); }
  fs.renameSync(part, bin);
  fs.chmodSync(bin, 0o555);
  return bin;
}

if (import.meta.main) {
  const arg = process.argv[2] ?? "latest";
  try { console.log(arg === "latest" ? await latest() : await fetchRelease(arg)); }
  catch (e) { console.error(`fetch: ${e.message}`); process.exit(1); }
}
