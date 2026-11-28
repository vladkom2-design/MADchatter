import assert from "node:assert/strict";
import test from "node:test";

import { resolveServerApiUrl } from "./serverApi";

test("resolveServerApiUrl keeps same-origin paths when no API origin is configured", () => {
  assert.equal(resolveServerApiUrl("/api/me", ""), "/api/me");
});

test("resolveServerApiUrl joins paths to an explicit HTTPS origin", () => {
  assert.equal(
    resolveServerApiUrl("/api/chat/events", "https://api.example.test"),
    "https://api.example.test/api/chat/events",
  );
});

test("resolveServerApiUrl rejects credentials, paths, and insecure remote origins", () => {
  assert.throws(() => resolveServerApiUrl("/api/me", "https://user:pass@api.example.test"));
  assert.throws(() => resolveServerApiUrl("/api/me", "https://api.example.test/v1"));
  assert.throws(() => resolveServerApiUrl("/api/me", "http://api.example.test"));
});
