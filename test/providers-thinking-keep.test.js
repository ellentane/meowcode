import "./support/provider-env.js";
// Patch 87 (spec section 3 patch 8, section 11 "Switching provider mid-session"): no thinking
// signed by one provider is kept for a request to another. Upstream's foreign-thinking retention
// is `all` on the first-party route, and shouldKeepModelIncompatibleMessage then keeps any entry
// with a string model, so a switch back to Claude sent `meow1:` signatures to Anthropic, which
// rejects them (upstream then strips all thinking and retries). The guard answers false when the
// entry's provider and the request's differ; between two models of one provider upstream's rule
// stands, and native-only sessions are byte-identical (the round trip).
// Run against a built tree: MEOWCODE_SRC=<tree>. Skipped only where there is no tree at all.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import patch from "../customize/patches/87-provider-thinking-keep.js";
import { removeTrees, roundTrip } from "./support/patch-tree.js";
import { ENGINE, SRC, linked } from "./support/upstream.js";

const ID = "provider-thinking-keep";
const NEEDLE = "return isModelUpgrade(entry.message.model, model);";
const GUARD = "  if (foreignProviderOf(entry.message.model) !== foreignProviderOf(model)) return false; // meowcode: provider-thinking-keep guard";

const present = fs.existsSync(path.join(SRC, ENGINE));
const suite = present ? describe : describe.skip;
const read = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");

afterAll(() => removeTrees());

suite("no thinking is kept across a provider switch", () => {
  test("the guard is the first statement of shouldKeepModelIncompatibleMessage, and the import is there once", () => {
    const text = read(ENGINE);
    expect(text.split(`${GUARD}\n`).length).toBe(2);
    expect(text).toContain(`\nfunction shouldKeepModelIncompatibleMessage(entry, model, retentionMode) {\n${GUARD}\n  switch (retentionMode) {\n`);
    expect(text.match(/^import \{ foreignProviderOf \} from "\.\/meow-models\.js";$/gm)?.length).toBe(1);
  });

  test("retention never keeps a registry id's thinking for another provider's model", async () => {
    const keep = await linked(NEEDLE), e = (model) => ({ message: { model } });
    expect(keep(e("fake-sol"), "claude-opus-5-5", "all")).toBe(false);
    expect(keep(e("claude-opus-5-5"), "fake-sol", "all")).toBe(false);
    expect(keep(e("fake-sol"), "claude-opus-5-5", "upgrade")).toBe(false);
    expect(keep(e("fake-luna"), "fake-sol", "all")).toBe(true);            // one provider: upstream's rule stands
    expect(keep(e("claude-sonnet-5"), "claude-opus-5-5", "all")).toBe(true);
    expect(keep(e("claude-sonnet-5"), "claude-opus-5-5", "none")).toBe(false);
    expect(keep(e(undefined), "claude-opus-5-5", "all")).toBe(false);      // no model: upstream's answer
    expect(keep(e(undefined), "fake-sol", "all")).toBe(false);
  });

  test("round trip on the built tree", () => roundTrip(patch, { src: SRC, files: [ENGINE], patchId: ID }), 180000);
});
