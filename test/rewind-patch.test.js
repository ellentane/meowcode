import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openTree } from "../tools/fork/lib/patch.js";
import patch from "../customize/patches/72-rewind-reply.js";

const roots = [];
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));

for (const moved of [false, true]) test(`rewind command reaches native conversation reset${moved ? " after files/bindings move" : ""}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rewind-patch-"));
  roots.push(root);
  const uiPath = moved ? "ui/moved.js" : "ui/screens/main-session.js";
  const commandPath = moved ? "commands/moved.js" : "tools/messaging/open-message-selector.js";
  const nativePath = path.join(path.dirname(uiPath), "native.js");
  const files = {
    "meowcode-engine.js": 'import fs from "node:fs";\nexport const filterMessagesForPersistence = rows => rows.filter(row => row.persist !== false);\nexport async function setCurrentSessionLeaf(leaf, options, storage) { await fs.promises.writeFile(storage, JSON.stringify({leaf})); }\nvar rewindLocalCommand = {\n  name: "rewind",\n  aliases: ["checkpoint", "undo"],\n  argumentHint: "",\n};\n',
    [nativePath]: 'export const isHumanUserMessage = m => m.type === "user" && m.origin?.kind === "human" && !m.isMeta && !m.isCompactSummary;\n',
    [uiPath]: `import { isHumanUserMessage as realHuman } from "./native.js";
export class UI {
  constructor() { this.pickers = 0; this.notices = []; }
  rewindConversationTo(target, source) {}
  _requireHost() { return this.host; }
  query(queryEvent) {
    const isDisabled = false;
    const openMessageSelector = () => this.pickers++;
    if (queryEvent.type === "conversation_reset") {
    } else if (queryEvent.type === "open_message_selector") {
      if (!isDisabled) {
        openMessageSelector();
      }
    }
  }
  bind(turn, sessionController) {
    const storageV5 = this.checkpoint;
    turn.bindHost({
      storageV5,
      messageQueue: {},
      scope: {},
      resume: sessionController.resume,
      addNotification: note => this.notices.push(note)
    });
  }
}
`,
    [commandPath]: 'async function renamedCommand(args, ctx) {\n  ctx.onQueryEvent?.({\n    type: "open_message_selector"\n  });\n  return { type: "skip" };\n}\nexport { renamedCommand as call };\n',
    "meow-rewind-reply.js": fs.readFileSync(new URL("../customize/added/src/meow-rewind-reply.js", import.meta.url), "utf8"),
  };
  for (const [file, source] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), source); }
  const tree = openTree(root);
  await patch.apply(tree);
  await patch.assert(tree);
  await patch.apply(tree);
  await patch.assert(tree);
  const { UI } = await import(pathToFileURL(path.join(root, uiPath)).href);
  const command = await import(pathToFileURL(path.join(root, commandPath)).href);
  const ui = new UI();
  ui.checkpoint = path.join(root, "saved-head.json");
  const request = { type: "user", uuid: "u", origin: { kind: "human" }, message: { content: "Task" } };
  const virtual = { type: "user", uuid: "virtual-result", persist: false, message: { content: [{ type: "tool_result", tool_use_id: "repl", content: "result" }] } };
  let rows = [request, virtual, { type: "assistant", uuid: "a", message: { id: "r", content: [{ type: "text", text: "Answer" }] } }];
  const file = path.join(root, "work.txt"); fs.writeFileSync(file, "uncommitted");
  const controller = { conversationOrigin: "local", transcript: { getSnapshot: () => rows }, resume() {}, rewindConversationTo(target) { rows = rows.slice(0, rows.findIndex(m => m.uuid === target.uuid)); }, restoreCode() { fs.writeFileSync(file, "checkpoint"); } };
  const turn = { cancel() {}, bindHost(host) { ui.host = host; } };
  ui.bind(turn, controller);
  const context = { onQueryEvent: event => ui.query(event) };
  await command.call("", context);
  expect(ui.pickers).toBe(1);
  await command.call("last", context);
  expect(rows).toEqual([request, virtual]);
  expect(ui.notices.at(-1).text).toContain("Working files");
  expect(fs.readFileSync(file, "utf8")).toBe("uncommitted");
  expect(JSON.parse(fs.readFileSync(ui.checkpoint, "utf8"))).toEqual({ leaf: "u" });
  expect((await command.call("typo", context)).value).toContain("Usage");
});
