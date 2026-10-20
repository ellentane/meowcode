// Yolo mode, reachable from anywhere. Upstream only makes bypass mode "available" (in the
// shift+tab cycle, and enterable) when the session was launched into it — with
// --dangerously-skip-permissions, --permission-mode bypassPermissions, or the bypass default.
// So a session that started in another mode, or a resumed one, could not shift+tab to yolo.
// Here yolo is always available, so it is always in the cycle, still off when an organization
// policy disables it (disableBypassPermissionsMode) or the session is restricted.
//
// This only governs reachability; the starting mode is still whatever settings resolve to.
// Anchored on the availability assignment's text (binding names around it are upstream's own).
import { fileWith, AnchorMissing } from "../../tools/fork/lib/patch.js";

// upstream: `(permissionMode === "bypassPermissions" || allowDangerouslySkipPermissions && !bypassUnconsentedIgnored) && !bypassPermissionsDisabled && !restricted && true`
const FROM = /let isBypassPermissionsModeAvailable = \(permissionMode === "bypassPermissions" \|\| allowDangerouslySkipPermissions && !bypassUnconsentedIgnored\) && !bypassPermissionsDisabled && !restricted && true;/;
const TO = "let isBypassPermissionsModeAvailable = !bypassPermissionsDisabled && !restricted; // meowcode: yolo is always reachable";
const DONE = "let isBypassPermissionsModeAvailable = !bypassPermissionsDisabled && !restricted;";
const NEEDLE = "let isBypassPermissionsModeAvailable = ";

const target = (tree) => fileWith(tree, "!bypassPermissionsDisabled && !restricted", "config/permissions/permission-modes.js");

export default {
  id: "yolo-always-available",
  description: "yolo mode is always in the shift+tab cycle (off only by org policy)",
  async apply(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (text.includes(DONE)) return;
    if (!FROM.test(text)) throw new AnchorMissing(`${file}: the bypass-availability assignment not found`);
    tree.write(file, text.replace(FROM, TO));
  },
  async assert(tree) {
    const file = target(tree);
    const text = tree.read(file);
    if (!text.includes(DONE)) throw new AnchorMissing(`${file}: yolo availability not forced on`);
    // the old gated form must be gone
    if (FROM.test(text)) throw new AnchorMissing(`${file}: the gated bypass-availability assignment is still present`);
  },
};
