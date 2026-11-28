import assert from "node:assert/strict";

// Simulate a v36 browser profile with legacy Twitch tokens both in the
// dedicated key and nested inside the multi-bot roster.
const storage = new Map<string, string>();
const local = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};
Object.assign(globalThis, {
  localStorage: local,
  window: Object.assign(new EventTarget(), { localStorage: local }),
});

storage.set("twitch_session", JSON.stringify({
  accessToken: "legacy-dedicated-access-secret",
  refreshToken: "legacy-dedicated-refresh-secret",
  username: "legacybot",
  userId: "12345",
}));
storage.set("madchatter-storage", JSON.stringify({
  version: 36,
  state: {
    platform: "twitch",
    multiBotEnabled: true,
    manualSendBotId: "legacy-twitch-bot",
    bots: [{
      id: "legacy-twitch-bot",
      platform: "twitch",
      active: true,
      session: {
        accessToken: "legacy-roster-access-secret",
        refreshToken: "legacy-roster-refresh-secret",
        username: "legacybot",
        userId: "12345",
      },
    }],
  },
}));

const { useAppStore, partializeAppState } = await import("./store");
const state = useAppStore.getState();

assert.equal(state.platform, "twitch");
assert.equal(state.multiBotEnabled, false);
assert.equal(state.manualSendBotId, null);
assert.equal(state.bots[0]?.session, null);
assert.equal(storage.has("twitch_session"), false);

const persisted = JSON.parse(storage.get("madchatter-storage")!);
assert.equal(persisted.version, 37);
assert.equal(persisted.state.multiBotEnabled, false);
assert.equal(persisted.state.bots[0]?.session, null);
assert.equal(JSON.stringify(persisted).includes("legacy-dedicated-access-secret"), false);
assert.equal(JSON.stringify(persisted).includes("legacy-dedicated-refresh-secret"), false);
assert.equal(JSON.stringify(persisted).includes("legacy-roster-access-secret"), false);
assert.equal(JSON.stringify(persisted).includes("legacy-roster-refresh-secret"), false);

const projected = partializeAppState({
  ...state,
  bots: [{
    ...state.bots[0],
    platform: "twitch",
    session: {
      accessToken: "must-not-persist",
      refreshToken: "must-not-persist",
      username: "legacybot",
      userId: "12345",
    },
  }],
} as any);
assert.equal(projected.bots[0]?.session, null);
assert.equal(JSON.stringify(projected).includes("must-not-persist"), false);

console.log("PASS: v37 migration purges browser Twitch tokens and disables legacy Twitch multi-bot sessions.");
