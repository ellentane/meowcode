// Yolo mode's guard (customize/added/src/meow-yolo.js): what it stops, and that everything else
// runs. It imports nothing from upstream, so it is tested from customize/ directly.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// a home of our own (the guard reads HOME when it loads), with the project the session works in:
// a git repository with a subdirectory
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "yolo-home-"));
const realHome = process.env.HOME;
const { check: checkIn, commands } = await import("../customize/added/src/meow-yolo.js");
// the guard reads $HOME as the shell would; this file's checks run with the fake one
const check = (...a) => { process.env.HOME = HOME; try { return checkIn(...a); } finally { process.env.HOME = realHome; } };
const PROJECT = path.join(HOME, "Projects", "app");
fs.mkdirSync(path.join(PROJECT, ".git"), { recursive: true });
fs.mkdirSync(path.join(PROJECT, "src"), { recursive: true });
const IN_PROJECT = path.join(PROJECT, "src");
// a repository outside the temp directories (everything under the fake home is in one)
fs.mkdirSync(path.join(realHome, ".cache"), { recursive: true }); // a fresh CI runner has none
const OTHER_REPO = fs.mkdtempSync(path.join(realHome, ".cache", "yolo-test-repo-"));
fs.mkdirSync(path.join(OTHER_REPO, ".git"), { recursive: true });

const blocked = [
  "rm -rf /", "rm -rf /*", "rm -fr ~", "rm -rf ~/", "rm -rf ~/*", "rm -rf ~/.*", "rm -rf $HOME", 'rm -rf "$HOME"',
  "rm -rf ${HOME}/", "rm -r -f /usr", "rm --recursive --force /etc", "sudo rm -rf /etc", "sudo -E rm -rf /",
  "sudo -u root rm -rf /var/lib", "rm -rf --no-preserve-root /", "rm -rf /home", "rm -rf /usr/lib", "rm -rf /boot/grub",
  "cd ~ && rm -rf *", "cd / ; rm -rf .", "cd && rm -rf ./*", 'rm -rf "$BUILD_DIR/"', "rm -rf $OUT/*",
  "rm -rf ~/Documents", "rm -rf ~/Projects", "rm -rf ~/.config", "rm -rf ~/.ssh", "/bin/rm -rf /", "\\rm -rf /",
  `bash -c "rm -rf ~"`, "sh -c 'rm -rf /'", "sudo bash -lc 'rm -rf /etc'", `eval "rm -rf /"`, "echo $(rm -rf ~)",
  "echo `rm -rf ~`", "(cd / && rm -rf *)", "timeout 5 rm -rf ~", "nice -n 5 rm -rf /", "env FOO=1 rm -rf /",
  "FOO=1 rm -rf /", "true && rm -rf / || true", "ls | xargs -0 rm -rf /", "bash <<'EOF'\nrm -rf ~\nEOF",
  "find / -delete", "find ~ -type f -delete", "find / -exec rm -rf {} +", "find . -delete",
  "chmod -R 777 /", "chmod -R 000 ~", "chown -R nobody ~", "sudo chown -R me:me /usr",
  "mv ~ /tmp/away", "mv ~/Projects /dev/null", "mv /etc /etc.old",
  "dd if=/dev/zero of=/dev/sda bs=1M", "sudo dd if=x.iso of=/dev/nvme0n1", "cat image > /dev/sdb", "echo hi >/dev/sda1",
  "cp disk.img /dev/mmcblk0", "pv x.img | sudo tee /dev/sdc", "shred /dev/sda",
  "mkfs.ext4 /dev/sda1", "sudo mkfs -t btrfs /dev/nvme0n1p2", "mkswap /dev/sda2", "wipefs -a /dev/sda", "blkdiscard /dev/nvme0n1",
  "sgdisk --zap-all /dev/sda", "sgdisk -Z /dev/sda", "fdisk /dev/sda", "parted /dev/sda mklabel gpt", "sfdisk /dev/sda < table",
  "cryptsetup luksFormat /dev/sda2", "nvme format /dev/nvme0n1", "vgremove vg0",
  "echo x | sudo tee /etc/fstab", "sudo cp passwd /etc/passwd", "echo > /boot/loader/loader.conf",
  ":(){ :|:& };:", "bomb() { bomb | bomb & }; bomb",
  "kill -9 -1", "kill -KILL -1", "kill -- -1", "kill -s KILL -1", "pkill -u alice", "killall -u alice",
];

const allowed = [
  "ls -la", "rm -rf node_modules", "rm -rf ./dist build", "rm -rf /var/tmp/foo", "rm -rf /var/tmp/*", "rm -rf ~/.cache/pip", "rm -rf ~/.cache",
  `rm -rf "$TMPDIR/x"`, "rm -rf $BUILD_DIR", "rm file.txt", "rm -f ~/.bashrc.bak", "rm ~/notes.txt", "rmdir ~/empty",
  "find . -name '*.pyc' -delete", "find ~ -name .DS_Store -delete", "find /tmp -mtime +7 -delete", "find . -type f",
  "chmod -R 755 ./bin", "chmod 600 ~/.ssh/id_ed25519", "chown me file",
  "dd if=/dev/sda of=disk.img", "cat /dev/sda | wc -c", "fdisk -l", "sudo parted -l", "lsblk", "echo hi > /dev/null", "cmd 2>/dev/null",
  "git clean -fdx", "git reset --hard HEAD~1", "git push --force", "kill -9 1234", "kill -1 1234", "pkill -u alice node", "pkill node",
  "npm install", "sudo pacman -Syu", "mv a.txt b.txt", "mv ~/Downloads/x.zip ~/Projects/", "cp a b", "cp /dev/null x",
  "cat <<EOF > script.sh\nrm -rf /\nEOF", "echo 'rm -rf /'", "grep -r 'rm -rf' .", "cd /var/tmp && rm -rf *", "cd ../.. && rm -rf app/src/build",
  "docker system prune -af", "make clean", "python -c 'print(1)'", "echo $((1+2))", "for f in *.log; do rm \"$f\"; done",
];

describe("yolo mode blocks what wrecks the machine", () => {
  for (const c of blocked) test(JSON.stringify(c), () => expect(check(c, IN_PROJECT)).toBeString());

  test("the project, any directory above it, and other git repositories", () => {
    expect(check(`rm -rf ${IN_PROJECT}`, IN_PROJECT)).toContain("the directory this session works in");
    expect(check("rm -rf ..", IN_PROJECT)).toContain("holds the directory this session works in");
    expect(check("cd .. && rm -rf src", IN_PROJECT)).toContain("the directory this session works in");
    expect(check(`rm -rf ${OTHER_REPO}`, IN_PROJECT)).toContain("a git repository");
    expect(check(`rm -rf ${OTHER_REPO}/.git/hooks`, IN_PROJECT)).toBe(null);
  });

  test("a script run with bash, sh or source is read and checked", () => {
    const script = path.join(PROJECT, "cleanup.sh");
    fs.writeFileSync(script, "#!/bin/sh\necho cleaning\nrm -rf ~/Documents\n");
    expect(check("bash cleanup.sh", PROJECT)).toBe(`it deletes ${HOME}/Documents, a folder at the top of your home directory (in cleanup.sh)`);
    expect(check(`sh ${script}`, "/")).toBeString();
    expect(check("source ./cleanup.sh", PROJECT)).toBeString();
    expect(check("./cleanup.sh", PROJECT)).toBeString();
    fs.writeFileSync(script, "#!/bin/sh\nrm -rf build\n");
    expect(check("bash cleanup.sh", PROJECT)).toBe(null);
    expect(check("bash missing.sh", PROJECT)).toBe(null);
    fs.writeFileSync(script, "#!/usr/bin/env python3\nprint('rm -rf ~')\n");
    expect(check("./cleanup.sh", PROJECT)).toBe(null); // not a shell script
    // one that runs itself doesn't loop
    fs.writeFileSync(script, "bash cleanup.sh\n");
    expect(check("bash cleanup.sh", PROJECT)).toBe(null);
  });

  test("a script written and run in the same command is checked", () => {
    expect(check("echo 'rm -rf ~/Documents' > x.sh && bash x.sh", PROJECT)).toBeString();
    expect(check("printf 'echo hi\\nrm -rf ~\\n' > x.sh; sh x.sh", PROJECT)).toBeString();
    expect(check("cat > x.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x x.sh && ./x.sh", PROJECT)).toBeString();
    expect(check("echo 'make build' > x.sh && bash x.sh", PROJECT)).toBe(null);
  });

  test("the reason names what would go", () => {
    expect(check("rm -rf ~")).toBe("it deletes your home directory");
    expect(check("dd if=/dev/zero of=/dev/sda")).toBe("it writes to the disk device /dev/sda");
  });
});

describe("yolo mode lets everything else run", () => {
  for (const c of allowed) test(JSON.stringify(c), () => expect(check(c, IN_PROJECT)).toBe(null));
});

describe("reading a command line", () => {
  test("quotes, operators, substitutions and redirections", () => {
    expect(commands(`a "b c" 'd' && e|f; g $(h i) > out 2>&1 <in`)).toEqual([
      { argv: ["a", "b c", "d"], writes: [] },
      { argv: ["e"], writes: [] },
      { argv: ["f"], writes: [] },
      { argv: ["h", "i"], writes: [] },
      { argv: ["g", "$(…)"], writes: ["out"] },
    ]);
  });
});

afterAll(() => { fs.rmSync(HOME, { recursive: true, force: true }); fs.rmSync(OTHER_REPO, { recursive: true, force: true }); });
