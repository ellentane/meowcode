// Outbound docs/marketing links in UI text and messages. These point at upstream's
// documentation, legal pages and repos, which describe upstream's product rather than
// this fork, so they are dropped. Functional URLs (OAuth, billing, API keys, user agent,
// allowlists, updater, the docs the guide agent fetches, privacy settings, schema ids,
// generated workflow config) are deliberately untouched.
//
// Two layers:
//  - JSX: any <Link>/<LearnMore> element whose url is on a docs/marketing host renders as
//    nothing. Generic, so links a new release adds are caught too.
//  - prose: exact snippets ("... see https://code.claude.com/docs/en/x.") replayed from the
//    fork's own edits; a snippet upstream rewrote is reported, not fatal.
import { swapSnippets, AnchorMissing } from "../../tools/fork/lib/patch.js";

const DOC_HOSTS = String.raw`(?:code\.claude\.com/docs|docs\.anthropic\.com|platform\.claude\.com/docs|(?:www\.)?anthropic\.com/(?:legal|news)|claude\.com/(?:blog|enterprise|claude-code))`;
const JSX_LINK = new RegExp(String.raw`jsx\((?:Link|LearnMore), \{\s*url: "https://${DOC_HOSTS}[^"]*"(?:,\s*children: (?:"[^"]*"|[\w$.]+))?\s*\}\)`, "g");

export const PROSE = [
  ["g. See docs for more: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking`;",
   "g. See docs for more`;"],
  ["dModels[body.model]}\nPlease migrate to a newer model. Visit https://docs.anthropic.com/en/docs/resources/model-deprecations for more information.`);",
   "dModels[body.model]}\\nPlease migrate to a newer model.`);"],
  ["        console.warn(`Using Meow with ${body.model} and 'thinking.type=enabled' is deprecated. Use 'thinking.type=adaptive' instead which results in better model performance in our testing: https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking`);",
   "        console.warn(`Using Meow with ${body.model} and 'thinking.type=enabled' is deprecated. Use 'thinking.type=adaptive' instead which results in better model performance in our testing`);"],
  ["_MODELS[body.model]}\nPlease migrate to a newer model. Visit https://docs.anthropic.com/en/docs/resources/model-deprecations for more information.`);",
   "_MODELS[body.model]}\\nPlease migrate to a newer model.`);"],
  ["      })} See https://code.claude.com/docs/en/ultrareview.`;",
   "      })}`;"],
  ["h login\\` to use it; see https://code.claude.com/docs/en/ultrareview.`;",
   "h login\\` to use it;`;"],
  ["          # See https://github.com/anthropics/claude-code-action/blob/main/docs/usage.md\n          # or https://code.claude.com/docs/en/cli-reference for available options",
   "          #\n          # or for available options"],
  ["[Meowcode](https://claude.com/claude-code) is an AI coding age",
   "Meowcode is an AI coding age"],
  [" information in the [Meowcode action repo](https://github.com/anthropics/claude-code-action).",
   " information in the Meowcode action repo."],
  ["https://code.claude.com/docs/en/jetbrains` : \"No available ID",
   "` : \"No available ID"],
  ["the Meow mobile app. Learn more: https://code.claude.com/docs/en/remote-control",
   "the Meow mobile app."],
  ["flagged this message (https://www.anthropic.com/legal/aup). ${SAFEGUARD_CATEGORY_MESSAGES[refusalDetails.category]}` : `${modelName}'s safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes hap",
   "flagged this message. ${SAFEGUARD_CATEGORY_MESSAGES[refusalDetails.category]}` : `${modelName}'s safeguards flagged this message. This sometimes hap"],
  [" date with a link to https://code.claude.com/docs.",
   " date with a link to"],
  [" * See https://code.claude.com/docs/en/channels-reference.",
   " *"],
  [" an argument-scoped [permission rule](https://code.claude.com/docs/en/permissions#permission-rule-syntax) such as \\`Bash(curl",
   " an argument-scoped permission rule such as \\`Bash(curl"],
  ["The Meow Messages API (https://platform.claude.com/docs/en/api/messages),",
   "The Meow Messages API,"],
  ["see https://code.claude.com/docs/en/settings for the key reference. A \\`200\\`",
   " for the key reference. A \\`200\\`"],
  ["doesn't have \\u2014 see https://code.claude.com/docs/en/ultrareview. Falling back to a lo",
   "doesn't have \\u2014 Falling back to a lo"],
  [" environment \\u2014 see https://code.claude.com/docs/en/ultrareview. Falling back to a lo",
   " environment \\u2014 Falling back to a lo"],
  ["rtificate store \\xB7 see https://code.claude.com/docs/en/network-config`;",
   "rtificate store \\xB7`;"],
  ["If you are using React Native, this API is not yet supported, see: https://react-native.canny.io/feature-requests/p/fetch-streaming-body`);",
   "React Native does not yet support this API.`);"]
];

export default {
  id: "strip-docs-links",
  description: "drop upstream docs/marketing links from UI text",
  apply(tree) {
    let jsx = 0;
    for (const f of tree.grepFiles("url: \"https://")) {
      const text = tree.read(f);
      const next = text.replace(JSX_LINK, () => { jsx++; return "null"; });
      if (next !== text) tree.write(f, next);
    }
    const missing = swapSnippets(tree, PROSE);
    console.log(`    strip-docs-links: ${jsx} link element(s), ${PROSE.length - missing.length}/${PROSE.length} prose snippet(s)`);
    if (missing.length) console.log(`    strip-docs-links: rewritten upstream, review by hand: ${missing.map(([f]) => JSON.stringify(f.slice(0, 60))).join(", ")}`);
  },
  assert(tree) {
    const left = tree.grepFiles("url: \"https://").filter((f) => { JSX_LINK.lastIndex = 0; return JSX_LINK.test(tree.read(f)); });
    if (left.length) throw new AnchorMissing(`docs link elements remain in ${left.slice(0, 3).join(", ")}`);
    const stale = PROSE.filter(([from]) => tree.grepFiles(from).length);
    if (stale.length) throw new AnchorMissing(`${stale.length} docs link(s) remain in prose`);
  },
};
