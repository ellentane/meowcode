// An explicit shortcut to the native conversation rewind; no transcript rewriting.
import { fileWith, specifier, ensureImport, AnchorMissing } from "../../tools/fork/lib/patch.js";

const MARK = "// meowcode: reply rewind";
const commandFile = tree => fileWith(tree, 'type: "open_message_selector"', "tools/messaging/open-message-selector.js");
const sessionFile = tree => fileWith(tree, "\n  rewindConversationTo(", "ui/screens/main-session.js");
const engineFile = tree => fileWith(tree, 'name: "rewind",', "meowcode-engine.js");

function patchCommand(tree) {
  const file = commandFile(tree);
  let text = tree.read(file);
  if (text.includes(MARK)) return;
  const header = /^async function [\w$]+\(([\w$]+), ([\w$]+)\) \{\n/m.exec(text);
  if (!header) throw new AnchorMissing(`${file}: rewind command arguments`);
  const [, input, context] = header;
  const block = `  ${MARK}
  const meowRewindMode = parseRewindArgument(${input});
  if (meowRewindMode === "invalid") return { type: "text", value: "Usage: /rewind [last|reply]" };
  if (meowRewindMode === "reply") {
    await ${context}.onQueryEvent?.({ type: "meow_rewind_reply" });
    return { type: "skip" };
  }
`;
  text = text.slice(0, header.index + header[0].length) + block + text.slice(header.index + header[0].length);
  tree.write(file, text);
  const statement = `import { parseRewindArgument } from "${specifier(file, "meow-rewind-reply.js")}";`;
  if (/^import\s/m.test(text)) ensureImport(tree, file, statement);
  else {
    // The native rewind command is a tiny module with no existing imports.
    const at = /^(?:\/\/[^\n]*\n)*/.exec(text)[0].length;
    tree.write(file, text.slice(0, at) + statement + "\n" + text.slice(at));
  }
}

function humanBinding(text, file) {
  for (const match of text.matchAll(/^import \{([^}]+)\} from "[^"]+";/gm)) {
    for (const part of match[1].split(",")) {
      const named = /^isHumanUserMessage(?:\s+as\s+([\w$]+))?$/.exec(part.trim());
      if (named) return named[1] ?? "isHumanUserMessage";
    }
  }
  throw new AnchorMissing(`${file}: native human-message predicate import`);
}

function patchSession(tree) {
  const file = sessionFile(tree);
  let text = tree.read(file);
  if (text.includes(MARK)) return;
  const human = humanBinding(text, file);
  const event = /^( *)\} else if \(([\w$]+)\.type === "open_message_selector"\) \{\n *if \(!([\w$]+)\) \{/m.exec(text);
  if (!event) throw new AnchorMissing(`${file}: message-selector query event`);
  const [, indent, query, disabled] = event;
  const eventBlock = `${indent}} else if (${query}.type === "meow_rewind_reply") { ${MARK}
${indent}  if (!${disabled}) {
${indent}    const meowRewindHost = this._requireHost();
${indent}    return Promise.resolve(meowRewindHost.rewindLatestReply?.() ?? "Conversation rewind is not available in this session.").then(meowRewindText => {
${indent}      meowRewindHost.addNotification({ key: "meow-rewind-last", kind: "feedback", text: meowRewindText, priority: "medium" });
${indent}    });
${indent}  }
`;
  text = text.slice(0, event.index) + eventBlock + text.slice(event.index);

  const candidates = [];
  for (const resume of text.matchAll(/^( *)resume: ([\w$]+)\.resume,\n/gm)) {
    const bindings = [...text.slice(0, resume.index).matchAll(/([\w$]+)\.bindHost\(\{/g)];
    const bind = bindings.at(-1);
    if (!bind) continue;
    const region = text.slice(bind.index, resume.index);
    const storage = /^ *storageV5(?:: ([\w$]+))?,/m.exec(region);
    if (region.includes("messageQueue:") && region.includes("scope:") && storage) candidates.push({ resume, turn: bind[1], storage: storage[1] ?? "storageV5" });
  }
  if (candidates.length !== 1) throw new AnchorMissing(`${file}: ${candidates.length} turn-host resume bindings`);
  const { resume, turn, storage } = candidates[0];
  const [, hostIndent, controller] = resume;
  const binding = `${hostIndent}rewindLatestReply: () => rewindLatestReply(${controller}, ${turn}, ${human}, leaf => meowSetRewindLeaf(leaf, undefined, ${storage}), meowFilterRewindMessages), ${MARK}
`;
  text = text.slice(0, resume.index) + binding + text.slice(resume.index);
  tree.write(file, text);
  ensureImport(tree, file, `import { rewindLatestReply } from "${specifier(file, "meow-rewind-reply.js")}";`);
  ensureImport(tree, file, `import { setCurrentSessionLeaf as meowSetRewindLeaf, filterMessagesForPersistence as meowFilterRewindMessages } from "${specifier(file, engineFile(tree))}";`);
}

function patchHint(tree) {
  const file = engineFile(tree);
  const text = tree.read(file);
  const hint = /(name: "rewind",\n *aliases: \[[^\n]*\],\n *argumentHint: )""/;
  if (hint.test(text)) tree.write(file, text.replace(hint, '$1"[last|reply]"'));
  else if (!text.includes('argumentHint: "[last|reply]"')) throw new AnchorMissing(`${file}: rewind argument hint`);
}

export default {
  id: "rewind-reply",
  description: "/rewind last: remove the latest assistant response through native conversation rewind, keeping files",
  async apply(tree) { patchCommand(tree); patchSession(tree); patchHint(tree); },
  async assert(tree) {
    const command = tree.read(commandFile(tree));
    const session = tree.read(sessionFile(tree));
    if (!command.includes(MARK) || !command.includes('type: "meow_rewind_reply"')) throw new AnchorMissing("reply-rewind command missing");
    if ((session.match(/\/\/ meowcode: reply rewind/g) ?? []).length !== 2 || !session.includes("rewindLatestReply: () =>") || !session.includes("leaf => meowSetRewindLeaf(leaf, undefined,") || !session.includes("meowFilterRewindMessages)")) throw new AnchorMissing("reply-rewind host/event/persistence binding missing");
    if (!tree.read(engineFile(tree)).includes('argumentHint: "[last|reply]"')) throw new AnchorMissing("rewind argument hint missing");
  },
};
