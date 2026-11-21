import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openTree, AnchorMissing } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/73-resume-hint-launcher.js";

const roots = [];
afterAll(() => roots.forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

// the hint's builder as 2.1.330 wrote it: the launcher a bare "claude", or `${env} claude`
const BUILDER = `function buildResumeHint({
  sessionId,
  envAssignment: parseUuid2,
  launchFlags: l = ""
}) {
  let c = parseUuid2 === undefined ? "claude" : \`\${parseUuid2} claude\`;
  let resumeIdSuffix = " " + sessionId;
  let commandPrefix = l ? \`\${c} \${l}\` : c;
  return { command: \`\${commandPrefix} --resume\${resumeIdSuffix}\` };
}
var theme = { color: "claude" };
export { buildResumeHint, theme };
`;

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "resume-hint-"));
  roots.push(root);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return openTree(root);
}

for (const at of ["utils/command-search-index.js", "moved/elsewhere.js"]) test(`the resume hint names meowcode, with or without an env assignment (${at})`, async () => {
  const t = tree({ [at]: BUILDER, "other.js": 'export const program = "claude";\n' });
  await patch.apply(t);
  await patch.assert(t);
  const text = t.read(at);
  const { buildResumeHint } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
  expect(buildResumeHint({ sessionId: "abc" }).command).toBe("meowcode --resume abc");
  expect(buildResumeHint({ sessionId: "abc", envAssignment: "X=1" }).command).toBe("X=1 meowcode --resume abc");
  // other "claude" literals are functional and stay
  expect(text).toContain('color: "claude"');
  expect(t.read("other.js")).toContain('"claude"');
  // applying again changes nothing
  await patch.apply(t);
  expect(t.read(at)).toBe(text);
});

test("an unpatched tree fails the assert, and a builder it can't find fails the apply", async () => {
  await expect(patch.assert(tree({ "a.js": BUILDER }))).rejects.toBeInstanceOf(AnchorMissing);
  await expect(patch.apply(tree({ "a.js": BUILDER.replace(`"claude" : `, `"claude-x" : `) }))).rejects.toBeInstanceOf(AnchorMissing);
});
