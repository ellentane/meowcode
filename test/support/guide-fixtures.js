// What the guide tests share: the model step's stand-in, scratch directories and repositories, and
// a fetch that serves the recorded docs pages of all three vendors (never the network).
import { userInfo } from "node:os";
import { afterAll, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LLMS_URL, OVERVIEW_URL } from "../../tools/fork/stages/guide.js";
import { removeWhenGone } from "./temp-dir.js";

const FIXTURES = new URL("../fixtures/guide-docs", import.meta.url).pathname;

export const ADVICE = { useFor: "hard multistep work", notFor: "routine edits, which go to a cheaper model", failureModes: "it may stop early; say to finish", effort: "high for hard coding" };
// the model step: every prompt is kept in `prompts`, every answer is ADVICE
export function fakeAsk() {
  const prompts = [];
  const ask = async (prompt, opts) => { prompts.push(prompt); expect(opts.schema.required).toEqual(["useFor", "notFor", "failureModes", "effort"]); return { answer: ADVICE, cost: 0.25 }; };
  return Object.assign(ask, { prompts });
}

export const HAIKU = { family: "haiku", id: "claude-haiku-5-5" };

// every temp directory a test makes, removed once the test file is done; they sit in one
// directory of this process's, which a watcher removes when the process ends, so none outlives a
// run whose afterAll never came (a `bun test --parallel` worker)
const made = [];
let base = null;
export const tmp = (p) => {
  if (base === null) {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "meowcode-guide-tmp-"));
    removeWhenGone(base);
  }
  const d = fs.mkdtempSync(path.join(base, p));
  made.push(d);
  return d;
};
afterAll(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (repo, ...args) => {
  const r = Bun.spawnSync(["git", "-C", repo, ...args]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
// A scratch repository on main holding `names` (paths inside it), each committed as PLACEHOLDER,
// so a regenerated file written there afterwards has something to commit. The placeholder reads
// as an empty facts module (and the guide's module takes any text).
export const PLACEHOLDER = "// committed\nexport const DOCS_FACTS = {};\n";
export function gitRepo(names) {
  const repo = tmp("guide-repo-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "user.email", "test@example.invalid");
  for (const n of names) {
    fs.mkdirSync(path.dirname(path.join(repo, n)), { recursive: true });
    fs.writeFileSync(path.join(repo, n), PLACEHOLDER);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}
// the last `n` commit subjects, newest first
export const gitLog = (repo, n) => git(repo, "log", `-${n}`, "--format=%s").split("\n");

// The recorded pages of the three vendors, by URL; anything else is a 404. `fetched` lists what was
// asked for.
const GOOGLE_PAGES = "https://aistudio.google.com/docs/";
const OPENAI_GUIDE = "https://developers.openai.com/api/docs/guides/latest-model/gpt-6-astra.md";
function fileFor(url) {
  let m;
  if (url === LLMS_URL) return "llms.txt";
  if (url === OVERVIEW_URL) return "models-overview.md";
  if ((m = /^https:\/\/platform\.claude\.com\/docs\/en\/models\/([\w-]+)\/overview\.md$/.exec(url))) return `model-${m[1]}.md`;
  if ((m = /\/prompting-claude-([\w-]+)\.md$/.exec(url))) return `prompting-${m[1]}.md`;
  if (url === OPENAI_GUIDE) return "openai/gpt-6-astra-guide.md";
  if ((m = /^https:\/\/developers\.openai\.com\/api\/docs\/models\/([\w.-]+)\.md$/.exec(url))) return `openai/${m[1]}.md`;
  if (url === `${GOOGLE_PAGES}thinking`) return "google/thinking.md";
  if ((m = /^https:\/\/aistudio\.google\.com\/docs\/models\/([\w.-]+)$/.exec(url))) return `google/${m[1]}.md`;
  return null;
}
export function bothFetch() {
  const fetched = [];
  const impl = async (url, opts) => {
    fetched.push(url);
    expect(opts.headers["user-agent"]).not.toMatch(new RegExp(`meow|${userInfo().username}`, "i"));
    const file = fileFor(url);
    if (!file || !fs.existsSync(path.join(FIXTURES, file))) return new Response("not found", { status: 404 });
    return new Response(fs.readFileSync(path.join(FIXTURES, file), "utf8"));
  };
  return Object.assign(impl, { fetched });
}
