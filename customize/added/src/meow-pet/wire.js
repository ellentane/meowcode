// How the keeper and the views talk: newline-delimited JSON over a Unix socket. Binding the socket
// is the election: whoever binds runs the cat (keeper.js) and every session, the keeper's own
// included, connects to it as a view. The protocol's version is in the socket's name, so a
// Meowcode speaking another version keeps a cat of its own.
//
// The socket is a file in $XDG_RUNTIME_DIR/meowcode, a directory only its user may enter (0700),
// so no other user can reach the keeper, listen in on what the sessions tell it or take its name.
// (An abstract socket would vanish with its process, but anyone on the machine can connect to one.)
//
// A message is an object with a `type`. View to keeper, each sent when it changes:
//   hello   { id, title, renderer, cell, reducedMotion }
//   window  { rect, grid, address, workspace, shown }   grid in desktop px (world.js gridOf)
//   ledges  { ledges, keepOut, scrolled?, prompt?, floor? }   ledges null: /cat off in that
//                                window; floor: the row the cat's floor is on (the prompt's rule)
//   focus   { focused }          waiting { waiting }
//   senses  { snapshot }         the sense hub's snapshot
//   moment  { moment }           one moment the sense hub drained
//   pointer { action, x, y }     pet | hold | drop | bat | spot, desktop px
//   command { name, arg }        pet, play, treat, name, nap, wake, come
// Keeper to views: cat, trace and status (see keeper.js).

import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const PROTOCOL = 1;
const MAX_LINE = 64 * 1024;

// The socket every session of this user meets on, or null without $XDG_RUNTIME_DIR.
export function socketPath(env = process.env) {
  return env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "meowcode", `cat-v${PROTOCOL}.sock`) : null;
}

// Makes the cat's directory under the runtime dir (the socket's, the failure count's) its user's
// alone: created 0700, and put back to 0700 if it was made otherwise. Throws when it can't be.
export function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

export const encode = (msg) => `${JSON.stringify(msg)}\n`;

// A socket's "data" handler: whole lines to onMsg as objects. A line over 64 KiB, one that isn't
// JSON and one that isn't an object are dropped.
export function lines(onMsg) {
  const decoder = new StringDecoder("utf8");
  let buf = "";
  let skipping = false; // inside a line already too long: dropped up to its newline
  return (chunk) => {
    buf += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      if (Buffer.byteLength(line) > MAX_LINE) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && typeof msg === "object" && !Array.isArray(msg)) onMsg(msg);
    }
    if (Buffer.byteLength(buf) > MAX_LINE) {
      buf = "";
      skipping = true;
    }
  };
}
