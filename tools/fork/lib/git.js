// Commit a directory as `src/` on a branch with plumbing only: no worktree, no checkout, the
// user's index and working tree are never touched.
import fs from "node:fs";
import path from "node:path";
import { git, sh } from "./run.js";
import { at } from "./store.js";

// `parent`: the commit the branch must still be at (compare-and-swap); default: wherever it is
export function commitDir(dir, { branch, message, prefix = "src", exclude = [".complete"], parent: expect }) {
  fs.mkdirSync(at("work"), { recursive: true });
  const index = path.join(fs.mkdtempSync(at("work", "index-")), "index");
  const env = { GIT_INDEX_FILE: index };
  try {
    git(["--work-tree", dir, "add", "-A", "-f", "."], { env });
    for (const x of exclude) git(["rm", "-q", "--cached", "--ignore-unmatch", "--", x], { env });
    const tree = git(["write-tree"], { env });
    const root = git(["mktree"], { input: `040000 tree ${tree}\t${prefix}\n` });
    const parent = expect ?? git(["rev-parse", "-q", "--verify", `refs/heads/${branch}`], { allowFail: true });
    const ident = ["-c", `user.name=${git(["config", "user.name"])}`, "-c", `user.email=${git(["config", "user.email"])}`];
    const commit = git([...ident, "commit-tree", root, ...(parent ? ["-p", parent] : []), "-m", message]);
    const r = sh("git", ["update-ref", `refs/heads/${branch}`, commit, ...(parent ? [parent] : [])], { allowFail: true });
    if (r.status !== 0) throw new Error(`${branch} moved while this was being made (expected ${parent?.slice(0, 10)}): ${r.stderr.trim()}`);
    return commit;
  } finally { fs.rmSync(path.dirname(index), { recursive: true, force: true }); }
}

// a file's content at a ref, or null
export function show(ref, file) {
  try { return git(["show", `${ref}:${file}`]); } catch { return null; }
}
