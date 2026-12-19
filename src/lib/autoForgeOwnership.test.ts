import assert from "node:assert/strict";
import test from "node:test";

import { shouldRunBrowserAutoForge } from "./autoForgeOwnership";

test("Twitch AutoForge is exclusively server-owned", () => {
  assert.equal(shouldRunBrowserAutoForge("twitch"), false);
});

test("legacy platforms keep their browser AutoForge path during migration", () => {
  assert.equal(shouldRunBrowserAutoForge("kick"), true);
  assert.equal(shouldRunBrowserAutoForge("joystick"), true);
});

test("unknown and missing platforms retain legacy behavior rather than disabling unrelated clients", () => {
  assert.equal(shouldRunBrowserAutoForge("unknown"), true);
  assert.equal(shouldRunBrowserAutoForge(null), true);
  assert.equal(shouldRunBrowserAutoForge(undefined), true);
});
