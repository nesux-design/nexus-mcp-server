import test from "node:test";
import assert from "node:assert/strict";
import { getOAuthAccessToken } from "../src/oauth/token-refresh.js";
import { loadTokens, saveTokens } from "../src/oauth/store.js";

const ENCRYPTION_SECRET = "test-token-encryption-secret";

function memoryKv() {
  const data = new Map();
  return {
    async get(key) { return data.get(key) ?? null; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
  };
}

async function expiredToken(env, userId, overrides = {}) {
  await saveTokens(env, "notion", {
    access_token: `old-${userId}`,
    refresh_token: `refresh-${userId}`,
    expires_at: Date.now() - 120_000,
    token_endpoint: "https://provider.test/token",
    ...overrides,
  }, userId, ENCRYPTION_SECRET);
}

test("silent OAuth refresh rotates and persists tokens before returning the new access token", async () => {
  const env = Object.assign(memoryKv(), { NEXUS_TOKEN_ENCRYPTION_SECRET: ENCRYPTION_SECRET });
  await expiredToken(env, "alice");
  const originalFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_url, options) => {
    body = new URLSearchParams(options.body);
    return Response.json({ access_token: "fresh-alice", refresh_token: "rotated-alice", expires_in: 3600 });
  };
  try {
    assert.equal(await getOAuthAccessToken(env, "notion", "alice"), "fresh-alice");
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "refresh-alice");
    const stored = await loadTokens(env, "notion", "alice", ENCRYPTION_SECRET);
    assert.equal(stored.access_token, "fresh-alice");
    assert.equal(stored.refresh_token, "rotated-alice");
    assert.ok(stored.expires_at > Date.now() + 3_500_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parallel refreshes collapse to one upstream request per provider and user", async () => {
  const env = Object.assign(memoryKv(), { NEXUS_TOKEN_ENCRYPTION_SECRET: ENCRYPTION_SECRET });
  await expiredToken(env, "alice");
  await expiredToken(env, "bob");
  const originalFetch = globalThis.fetch;
  const refreshes = [];
  globalThis.fetch = async (_url, options) => {
    const params = new URLSearchParams(options.body);
    const token = params.get("refresh_token");
    refreshes.push(token);
    await new Promise((resolve) => setTimeout(resolve, 25));
    return Response.json({ access_token: `fresh-${token}`, refresh_token: `rotated-${token}`, expires_in: 3600 });
  };
  try {
    const results = await Promise.all([
      getOAuthAccessToken(env, "notion", "alice"),
      getOAuthAccessToken(env, "notion", "alice"),
      getOAuthAccessToken(env, "notion", "alice"),
      getOAuthAccessToken(env, "notion", "bob"),
    ]);
    assert.deepEqual(results, ["fresh-refresh-alice", "fresh-refresh-alice", "fresh-refresh-alice", "fresh-refresh-bob"]);
    assert.equal(refreshes.filter((token) => token === "refresh-alice").length, 1);
    assert.equal(refreshes.filter((token) => token === "refresh-bob").length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("expired credentials without a refresh token fail closed", async () => {
  const env = Object.assign(memoryKv(), { NEXUS_TOKEN_ENCRYPTION_SECRET: ENCRYPTION_SECRET });
  await saveTokens(env, "notion", { access_token: "expired", expires_at: Date.now() - 1 }, "alice", ENCRYPTION_SECRET);
  assert.equal(await getOAuthAccessToken(env, "notion", "alice"), null);
});

test("Durable Object token records keep the existing one-year encrypted retention", async () => {
  let saved;
  const env = {
    OAUTH_CODES: {
      idFromName: (name) => name,
      get: () => ({ fetch: async (_url, options) => {
        saved = JSON.parse(options.body);
        return Response.json({ ok: true });
      } }),
    },
  };
  await saveTokens(env, "notion", { access_token: "secret-token", refresh_token: "secret-refresh" }, "alice", ENCRYPTION_SECRET);
  assert.equal(saved.ttl, 31_536_000);
  assert.equal(saved.record.encrypted.includes("secret-token"), false);
});
