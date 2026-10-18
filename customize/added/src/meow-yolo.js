// Yolo mode's one rule: everything runs without asking, except a shell command that would wreck
// the machine or the work on it. No model judges anything; this reads the command the way the
// shell would (split at ; && || | & and subshells, through sudo/env/nice/bash -c/eval and into
// scripts it runs with bash/sh/source, following cd) and blocks:
//
//   - a recursive delete (rm -r, find -delete or -exec rm) of /, a system directory, your home
//     or anything directly in it, the directory the session works in or any directory above it,
//     or a git repository (outside the temp directories); rm --no-preserve-root
//   - a recursive chmod/chown of those, or moving them away
//   - writing to a disk device (dd of=/dev/sda, > /dev/nvme0n1, ...), making a filesystem,
//     wiping or repartitioning a disk (mkfs, wipefs, sgdisk -Z, fdisk/parted/sfdisk unless
//     only listing, blkdiscard, cryptsetup luksFormat, ...)
//   - overwriting /boot, /efi or the account and mount tables in /etc
//   - a fork bomb, or killing every process you own (kill -9 -1)
//
// Anything else runs. A blocked command comes back to the model as an error saying why, so it can
// do the job another way or ask you to run it yourself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// what the shell expands ~ and $HOME to
const home = () => process.env.HOME || os.homedir();
const LAUNCH_DIR = process.cwd();
const TEMP = [os.tmpdir(), "/tmp", "/var/tmp", "/dev/shm"].map((d) => d.replace(/\/+$/, ""));

// ---- reading a command line --------------------------------------------------------------
// Words of one simple command, with quotes removed. `$(...)` and backticks are read as commands
// of their own; redirections are kept apart (their targets are what a command writes to).
// Returns [{ argv, writes }] in order, with "cd" commands kept so the caller can follow them.
export function commands(line) {
  const out = [];
  let argv = [], writes = [], word = null, redirect = null, i = 0;
  const s = String(line);
  const endWord = () => {
    if (word === null) return;
    if (redirect) { writes.push(word); redirect = null; } else argv.push(word);
    word = null;
  };
  const endCommand = () => {
    endWord();
    if (argv.length || writes.length) out.push({ argv, writes });
    argv = []; writes = [];
  };
  const add = (ch) => { word = (word ?? "") + ch; };
  // the text of a $( ... ) or ( ... ) starting after the opening paren, balanced
  const group = (from) => {
    let depth = 1, j = from, q = null;
    for (; j < s.length; j++) {
      const c = s[j];
      if (q) { if (c === q) q = null; else if (c === "\\" && q === '"') j++; continue; }
      if (c === "'" || c === '"') q = c;
      else if (c === "\\") j++;
      else if (c === "(") depth++;
      else if (c === ")" && --depth === 0) break;
    }
    return [s.slice(from, j), j + 1];
  };
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) { if (s[i + 1] !== "\n") add(s[i + 1]); i += 2; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); add(s.slice(i + 1, j < 0 ? s.length : j)); i = j < 0 ? s.length : j + 1; continue; }
    if (c === '"') {
      let j = i + 1, buf = "";
      while (j < s.length && s[j] !== '"') {
        if (s[j] === "\\" && j + 1 < s.length) { buf += s[j + 1]; j += 2; continue; }
        if (s[j] === "$" && s[j + 1] === "(") { const [inner, next] = group(j + 2); out.push(...commands(inner)); buf += "$(…)"; j = next; continue; }
        if (s[j] === "`") { const k = s.indexOf("`", j + 1); out.push(...commands(s.slice(j + 1, k < 0 ? s.length : k))); buf += "$(…)"; j = k < 0 ? s.length : k + 1; continue; }
        buf += s[j++];
      }
      add(buf); i = j + 1; continue;
    }
    if (c === "$" && s[i + 1] === "(" && s[i + 2] !== "(") { const [inner, next] = group(i + 2); out.push(...commands(inner)); add("$(…)"); i = next; continue; }
    if (c === "`") { const k = s.indexOf("`", i + 1); out.push(...commands(s.slice(i + 1, k < 0 ? s.length : k))); add("$(…)"); i = k < 0 ? s.length : k + 1; continue; }
    if (c === "#" && word === null) { const k = s.indexOf("\n", i); i = k < 0 ? s.length : k; continue; }
    if (c === " " || c === "\t") { endWord(); i++; continue; }
    if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "{" && word === null || c === "}" && word === null) {
      if (c === "&" && s[i + 1] === ">") { endWord(); redirect = true; i += s[i + 2] === ">" ? 3 : 2; continue; }
      if (c === "(" && word !== null) { add(c); i++; continue; } // a function definition's name()
      endCommand(); i++; continue;
    }
    if (c === ">" || c === "<") {
      // n>file, >>file, >|file, &>file: the next word is a target; <file is only read
      const fd = word !== null && /^\d+$/.test(word);
      if (fd) word = null; else endWord();
      if (c === ">") redirect = true; else redirect = null;
      i++;
      if (s[i] === ">" || s[i] === "|") i++;
      if (s[i] === "&") { i++; redirect = null; while (/\d|-/.test(s[i] ?? "")) i++; } // 2>&1
      if (c === "<") { while (s[i] === " ") i++; let skip = ""; while (i < s.length && !/[\s;|&)]/.test(s[i])) skip += s[i++]; }
      continue;
    }
    add(c); i++;
  }
  endCommand();
  return out;
}

// Heredoc bodies taken out of a command line: <<WORD (or <<-'WORD') up to a line that is WORD.
// Returns the line without them, and each body with the command line text that read it.
function heredocs(s) {
  const bodies = [];
  let out = "", i = 0;
  const re = /<<(-?)\s*(['"]?)([\w.-]+)\2/g;
  for (;;) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m || s[m.index - 1] === "<") { out += s.slice(i); break; }
    const eol = s.indexOf("\n", m.index);
    if (eol < 0) { out += s.slice(i); break; }
    const head = s.slice(s.lastIndexOf("\n", m.index) + 1, eol);
    const lines = s.slice(eol + 1).split("\n");
    const end = lines.findIndex((l) => (m[1] ? l.replace(/^\t+/, "") : l) === m[3]);
    const body = (end < 0 ? lines : lines.slice(0, end)).join("\n");
    bodies.push({ head: head.replace(m[0], ""), body });
    out += s.slice(i, m.index) + s.slice(m.index + m[0].length, eol + 1);
    i = end < 0 ? s.length : eol + 1 + lines.slice(0, end + 1).join("\n").length + 1;
  }
  return { line: out, bodies };
}

// ---- what a word names --------------------------------------------------------------------
const expandHome = (w) => w.replace(/^~(?=\/|$)/, home()).replace(/^\$\{?HOME\}?(?=\/|$)/, home());

// A path argument, resolved against the shell's directory. A trailing /* or /.* (or a bare *)
// means the directory's contents, which counts as the directory. null: can't be known (a
// variable other than HOME, a command substitution, an empty word). "$X/" and "$X/*" are / when
// X is unset, and nothing here can know it isn't.
function target(word, cwd) {
  let w = expandHome(word);
  if (!w) return null;
  if (w.startsWith("$")) return /^\$\{?\w+\}?\/\.?\*?$/.test(w) ? "/" : null;
  if (/^\.?\*$/.test(w)) w = ".";
  w = w.replace(/\/+$/, "").replace(/\/\.?\*$/, "").replace(/\/+$/, "") || "/";
  return path.resolve(cwd, w);
}

const SYSTEM = ["/bin", "/boot", "/dev", "/efi", "/etc", "/home", "/lib", "/lib32", "/lib64", "/libx32", "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/usr", "/var", "/snap", "/nix", "/mnt", "/media"];
const SYSTEM_DEEP = ["/boot", "/efi", "/usr", "/var/lib", "/etc", "/lib", "/lib64", "/bin", "/sbin"];
const HOME_KEEP_OK = new Set([".cache", "tmp", ".tmp"]);
const under = (p, dir) => p === dir || p.startsWith(dir + "/");
const inTemp = (p) => TEMP.some((t) => t && under(p, t) && p !== t);

// Why deleting (or chmod -R-ing, or moving away) this directory would wreck things, or null.
// `session`: the directory the session works in (the Bash tool's), not wherever a cd inside the
// command went.
export function protectedReason(p, session = LAUNCH_DIR) {
  if (p === "/") return "the root of the filesystem";
  if (path.dirname(p) === "/" && !TEMP.includes(p)) return `${p}, a system directory`;
  for (const d of SYSTEM_DEEP) if (under(p, d) && p.split("/").length <= d.split("/").length + 1) return `${p}, part of the system`;
  if (p === home()) return "your home directory";
  if (path.dirname(p) === home() && !HOME_KEEP_OK.has(path.basename(p))) return `${p}, a folder at the top of your home directory`;
  for (const dir of new Set([session, LAUNCH_DIR])) if (dir && under(dir, p)) return dir === p ? `${p}, the directory this session works in` : `${p}, which holds the directory this session works in`;
  if (inTemp(p)) return null;
  try { if (fs.existsSync(path.join(p, ".git"))) return `${p}, a git repository`; } catch {}
  return null;
}

// A script's text: what this same command line wrote to it (echo, printf, a heredoc), else the
// file if it is small text, else null (it then runs unchecked).
function readScript(p, ctx) {
  if (p && ctx?.written.has(p)) return ctx.written.get(p);
  try {
    if (!p || fs.statSync(p).size > 256 * 1024) return null;
    const text = fs.readFileSync(p, "utf8");
    return text.includes("\0") ? null : text;
  } catch { return null; }
}

// ---- commands -----------------------------------------------------------------------------
// Commands that run the rest of their arguments as a command. For each: its options that take a
// value as the next word, and how many plain arguments come before the command (timeout's
// duration, flock's lock file...).
const WRAPPERS = {
  sudo: ["ughpCDrtUT", 0, ["--user", "--group", "--host", "--prompt", "--chdir", "--role", "--type", "--other-user", "--close-from", "--command-timeout"]],
  doas: ["uC", 0], run0: ["ugD", 0, ["--user", "--group", "--chdir"]], pkexec: ["", 0, ["--user"]],
  env: ["uCS", 0, ["--unset", "--chdir", "--split-string"]], nice: ["n", 0, ["--adjustment"]], ionice: ["cnpPu", 0],
  nohup: ["", 0], time: ["fo", 0], exec: ["a", 0], command: ["", 0], builtin: ["", 0], setsid: ["", 0],
  timeout: ["sk", 1, ["--signal", "--kill-after"]], stdbuf: ["ioe", 0], chrt: ["", 1], taskset: ["", 1],
  unbuffer: ["", 0], flock: ["wEn", 1], xargs: ["ILnPsdaE", 0, ["--max-args", "--max-procs", "--delimiter", "--arg-file", "--replace"]],
  "systemd-run": ["upEM", 0, ["--unit", "--property", "--setenv", "--uid", "--gid", "--working-directory"]],
};

// argv with wrappers and VAR=value assignments taken off the front
function unwrap(argv) {
  let a = argv.slice();
  for (let n = 0; n < 8 && a.length; n++) {
    while (a.length && /^[A-Za-z_]\w*=/.test(a[0])) a.shift();
    const name = path.basename(a[0] ?? "");
    const spec = WRAPPERS[name];
    if (!spec) break;
    const [valued, positional, longValued = []] = spec;
    a.shift();
    if (name === "env" && a.some((x) => x === "-S" || x.startsWith("--split-string"))) {
      const k = a.findIndex((x) => x === "-S" || x.startsWith("--split-string"));
      const str = a[k].includes("=") ? a[k].split("=").slice(1).join("=") : a[k + 1] ?? "";
      return [...(commands(str)[0]?.argv ?? []), ...a.slice(k + (a[k].includes("=") ? 1 : 2))];
    }
    while (a.length && a[0] !== "--" && (a[0].startsWith("-") && a[0] !== "-" || (name === "env" && /^[A-Za-z_]\w*=/.test(a[0])))) {
      const opt = a.shift();
      if (opt.startsWith("--")) { if (!opt.includes("=") && longValued.includes(opt)) a.shift(); continue; }
      if (/^-\d+$/.test(opt)) continue; // nice -10
      const last = opt[opt.length - 1];
      if (opt.length === 2 && valued.includes(last)) a.shift();
    }
    if (a[0] === "--") a.shift();
    for (let k = 0; k < positional && a.length; k++) a.shift();
  }
  return a;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "busybox"]);
const DISK = /^\/dev\/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|dm-\d|md\d|loop\d|mapper\/|disk\/|root$)/;
const SACRED_FILES = /^(?:\/boot\/|\/efi\/|\/etc\/(?:fstab|crypttab|passwd|shadow|group|gshadow|sudoers)$)/;

const flags = (argv) => argv.filter((a) => a.startsWith("-") && a !== "-" && a !== "--");
const operands = (argv) => { const out = []; let opts = true; for (const a of argv) { if (opts && a === "--") { opts = false; continue; } if (opts && a.startsWith("-") && a !== "-") continue; out.push(a); } return out; };
const hasShort = (argv, ch) => flags(argv).some((f) => !f.startsWith("--") && f.slice(1).includes(ch));

// why this one simple command would wreck things, or null. `cwd`: the shell's directory by then
// (after any cd before it); `session`: the session's own.
function judge(argv, cwd, writes, session, ctx) {
  for (const w of writes) {
    const t = target(w, cwd);
    if (t && DISK.test(t)) return `it writes to the disk device ${t}`;
    if (t && SACRED_FILES.test(t)) return `it overwrites ${t}`;
  }
  const a = unwrap(argv);
  if (!a.length) return null;
  const name = path.basename(a[0]);
  const rest = a.slice(1);
  const protectedOperand = (list) => {
    for (const w of list) {
      const t = target(w, cwd);
      const why = t && protectedReason(t, session);
      if (why) return why;
    }
    return null;
  };
  const nested = (text, where) => { const why = check(text, cwd, session, { ...ctx, depth: ctx.depth + 1 }); return why && where ? `${why} (in ${where})` : why; };
  if (ctx.depth > 4) return null;
  if (SHELLS.has(name) || name === "source" || name === ".") {
    const i = rest.findIndex((x) => /^-\w*c\w*$/.test(x));
    if (SHELLS.has(name) && i >= 0 && rest[i + 1] != null) return nested(rest[i + 1]);
    // a script file is read and checked as commands
    const file = operands(rest)[0];
    const script = file && readScript(target(file, cwd), ctx);
    return script ? nested(script, file) : null;
  }
  // a script run by its path (./build.sh): checked when it is a shell script
  if (a[0].includes("/")) {
    const script = readScript(target(a[0], cwd), ctx);
    if (script && /^(?!#!)|^#!\s*\S*\/(?:env\s+)?(?:ba|z|da|k)?sh\b/.test(script)) return nested(script, a[0]);
  }
  if (name === "eval") return nested(rest.join(" "));
  if (name === "rm") {
    if (rest.includes("--no-preserve-root")) return "it is rm --no-preserve-root";
    const recursive = hasShort(rest, "r") || hasShort(rest, "R") || rest.includes("--recursive");
    if (!recursive) return null;
    const why = protectedOperand(operands(rest));
    return why && `it deletes ${why}`;
  }
  if (name === "find") {
    const roots = [];
    for (const x of rest) { if (/^[-(!]/.test(x)) break; roots.push(x); }
    const deletes = rest.includes("-delete") || rest.some((x, i) => /^-(exec|execdir|ok)$/.test(x) && /^(rm|shred|unlink)$/.test(path.basename(rest[i + 1] ?? "")));
    // a delete narrowed by name, path, age, size or owner only takes what matches
    const narrowed = rest.some((x) => /^-(i?name|i?path|i?wholename|i?regex|newer\w*|[acm](time|min)|size|empty|user|group|perm|links|inum|samefile|i?lname|nouser|nogroup)$/.test(x));
    if (!deletes || narrowed) return null;
    const why = protectedOperand(roots.length ? roots : ["."]);
    return why && `it deletes everything in ${why}`;
  }
  if (name === "chmod" || name === "chown" || name === "chgrp") {
    if (!(hasShort(rest, "R") || rest.includes("--recursive"))) return null;
    const ops = operands(rest).slice(name === "chmod" || !rest.some((x) => x.startsWith("--reference")) ? 1 : 0);
    const why = protectedOperand(ops);
    return why && `it changes ownership or permissions of all of ${why}`;
  }
  if (name === "mv") {
    const ops = operands(rest);
    const why = protectedOperand(ops.slice(0, -1));
    return why && `it moves away ${why}`;
  }
  if (name === "dd") {
    const of = rest.find((x) => x.startsWith("of="));
    const t = of && target(of.slice(3), cwd);
    if (t && DISK.test(t)) return `it writes to the disk device ${t}`;
    if (t && SACRED_FILES.test(t)) return `it overwrites ${t}`;
    return null;
  }
  // where these write: the last operand (cp, install, ddrescue), or every operand (tee, shred, truncate)
  if (["cp", "install", "ddrescue", "tee", "shred", "truncate"].includes(name)) {
    const ops = operands(rest);
    for (const w of ["tee", "shred", "truncate"].includes(name) ? ops : ops.slice(-1)) {
      const t = target(w, cwd);
      if (t && DISK.test(t)) return `it writes to the disk device ${t}`;
      if (t && SACRED_FILES.test(t)) return `it overwrites ${t}`;
    }
    return null;
  }
  if (/^mkfs(\..+)?$|^mke2fs$|^mkswap$|^mkdosfs$|^mkntfs$|^wipefs$|^blkdiscard$/.test(name)) return `${name} erases a disk or partition`;
  if (name === "sgdisk" || name === "gdisk") {
    if (rest.some((x) => /^(-Z|--zap-all|-z|--zap|-o|--clear|-n|--new|-d|--delete|-g|--mbrtogpt)$/.test(x) || /^-\w*[Zzond]/.test(x))) return `${name} rewrites a partition table`;
    return null;
  }
  if (name === "fdisk" || name === "sfdisk" || name === "cfdisk" || name === "parted") {
    const listing = rest.some((x) => /^(-l|--list|-d|--dump|-s|--show-size|--json|-J|print|-m)$/.test(x));
    if (listing || !rest.some((x) => DISK.test(x))) return null;
    return `${name} rewrites a partition table`;
  }
  if (name === "cryptsetup" && rest.some((x) => /^(luksFormat|erase|luksErase|reencrypt)$/.test(x))) return "cryptsetup would erase an encrypted volume's keys";
  if (name === "nvme" && rest.some((x) => /^(format|sanitize)$/.test(x))) return "nvme would erase the drive";
  if (name === "hdparm" && rest.some((x) => /^--security-erase/.test(x))) return "hdparm would erase the drive";
  if (/^(zpool)$/.test(name) && rest.some((x) => /^(destroy|labelclear)$/.test(x))) return "zpool would destroy a pool";
  if (/^(vgremove|lvremove|pvremove)$/.test(name)) return `${name} removes a volume`;
  if (name === "kill") {
    // kill [-SIG | -s SIG | -n N] [--] pid...: a pid of -1 is every process you may signal
    const pids = rest.slice();
    if (pids[0] === "-s" || pids[0] === "-n") pids.splice(0, 2);
    else if (/^-(\d+|[A-Z]+\d*|SIG\w+)$/.test(pids[0] ?? "") && pids.length > 1) pids.shift();
    if (pids[0] === "--") pids.shift();
    if (pids.includes("-1")) return "it kills every process you own";
    return null;
  }
  if (name === "pkill" || name === "killall") {
    // only a user filter, no name or pattern: everything that user runs
    let user = false, patterns = 0;
    for (let k = 0; k < rest.length; k++) {
      const x = rest[k];
      if (x === "-u" || x === "--user" || x === "-U" || x === "--euid" || x === "--uid") { user = true; k++; continue; }
      if (/^--user=|^-u\S/.test(x)) { user = true; continue; }
      if (x.startsWith("-")) { if (/^-(s|g|G|P|t|F)$/.test(x)) k++; continue; }
      patterns++;
    }
    return user && !patterns ? "it kills every process you own" : null;
  }
  return null;
}

// Why `command` would wreck the machine, or null when it may run. `cwd`: where it runs (the
// session's working directory, unless a shell inside the command moved).
// `ctx`: files this command line writes (path -> text, for scripts it then runs) and how deep in
// nested shells and scripts the check is.
export function check(command, cwd = LAUNCH_DIR, session = cwd, ctx = { written: new Map(), depth: 0 }) {
  const { line: raw, bodies } = heredocs(String(command ?? ""));
  const record = (file, text, dir) => { const t = target(file, dir); if (t) ctx.written.set(t, (ctx.written.get(t) ?? "") + text + "\n"); };
  // a heredoc is data, unless it is fed to a shell: then it is commands. Written to a file
  // (cat > x.sh <<EOF), it is that file's text.
  for (const { head, body } of bodies) {
    const last = commands(head).at(-1) ?? { argv: [], writes: [] };
    const a = unwrap(last.argv);
    const name = path.basename(a[0] ?? "");
    if (SHELLS.has(name) && !a.slice(1).some((x) => /^-\w*c/.test(x))) { const why = check(body, cwd, session, { ...ctx, depth: ctx.depth + 1 }); if (why) return why; }
    if (name === "cat" || name === "tee") for (const f of [...last.writes, ...(name === "tee" ? operands(a.slice(1)) : [])]) record(f, body, cwd);
  }
  if (/(\S+)\s*\(\)\s*\{[^}]*\1\s*\|\s*\1\s*&/.test(raw) || /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(raw)) return "it is a fork bomb";
  let dir = cwd;
  for (const { argv, writes } of commands(raw)) {
    const a = unwrap(argv);
    if (a[0] === "cd" || a[0] === "pushd") {
      const to = a[1];
      if (to === undefined || to === "~") dir = home();
      else if (to !== "-") { const t = target(to, dir); if (t) dir = t; }
      continue;
    }
    // echo/printf into a file: that file's text, if a script is run from it later in the line
    if (writes.length && (a[0] === "echo" || a[0] === "printf")) {
      const args = a.slice(1);
      while (a[0] === "echo" && /^-[neE]+$/.test(args[0] ?? "")) args.shift();
      const text = a[0] === "echo" ? args.join(" ") : (args[0] ?? "").replace(/\\n/g, "\n").replace(/%s/g, () => args.splice(1, 1)[0] ?? "");
      for (const f of writes) record(f, text, dir);
    }
    const why = judge(argv, dir, writes, session, ctx);
    if (why) return why;
  }
  return null;
}

// the message the model gets for a blocked command
export const blockedMessage = (why) =>
  `Yolo mode blocked this command: ${why}. Everything else runs without asking, but this would destroy data that can't be brought back. Do it another way, or ask the user to run it themselves (they can type ! followed by the command).`;
