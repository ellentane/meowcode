// The store is a cache: everything in it can be rebuilt from the repo + upstream's releases.
//   releases/<v>/meowcode     verified upstream binaries (fetch)
//   trees/<key>/              extracted, unminified, normalized trees and their indexes
//   builds/<id>/meowcode      self-contained fork builds; ../meowcode-current points at one
//   state.json                small shared state (atomic writes)
import path from "node:path";
import os from "node:os";

export const HOME = path.join(os.homedir(), ".local/share/meowcode");
export const STORE = path.resolve(process.env.MEOWCODE_FORK_STORE ?? path.join(HOME, "fork"));
export const CURRENT = path.join(HOME, "meowcode-current");
export const at = (...p) => path.join(STORE, ...p);
