import test from "node:test";
import assert from "node:assert/strict";
import {
  getOAuthAccessToken,
  isTokenRefreshDue,
  refreshDueOAuthTokensInBackground
} from "../src/oauth/token-refresh.js";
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

test("OAuth tokens refresh proactively before expiry when requested by the background connector check", async () => {
  const env = Object.assign(memoryKv(), { NEXUS_TOKEN_ENCRYPTION_SECRET: ENCRYPTION_SECRET });
  await saveTokens(env, "notion", {
    access_token: "near-expiry",
    refresh_token: "refresh-near-expiry",
    expires_at: Date.now() + 5 * 60 * 1000,
    token_endpoint: "https://provider.test/token",
  }, "alice", ENCRYPTION_SECRET);
  const originalFetch = globalThis.fetch;
  let refreshCount = 0;
  globalThis.fetch = async () => {
    refreshCount++;
    return Response.json({ access_token: "fresh-before-expiry", refresh_token: "rotated", expires_in: 3600 });
  };
  try {
    assert.equal(isTokenRefreshDue({ refresh_token: "r", expires_at: 5_000 }, 0, 10_000), true);
    assert.equal(isTokenRefreshDue({ refresh_token: "r", expires_at: 20_000 }, 0, 10_000), false);
    assert.equal(isTokenRefreshDue({ expires_at: 5_000 }, 0, 10_000), false);
    assert.equal(await getOAuthAccessToken(env, "notion", "alice", { refreshAheadMs: 10 * 60 * 1000 }), "fresh-before-expiry");
    assert.equal(refreshCount, 1);
    assert.equal((await loadTokens(env, "notion", "alice", ENCRYPTION_SECRET)).refresh_token, "rotated");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("background connector refresh schedules only due OAuth providers and does not block the caller", async () => {
  const env = Object.assign(memoryKv(), { NEXUS_TOKEN_ENCRYPTION_SECRET: ENCRYPTION_SECRET });
  for (const provider of ["notion", "linear"]) {
    await saveTokens(env, provider, {
      access_token: `old-${provider}`,
      refresh_token: `refresh-${provider}`,
      expires_at: Date.now() + 2 * 60 * 1000,
      token_endpoint: "https://provider.test/token",
    }, "alice", ENCRYPTION_SECRET);
  }
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const body = new URLSearchParams(options.body);
    calls.push(body.get("refresh_token"));
    return Response.json({ access_token: `new-${body.get("refresh_token")}`, expires_in: 3600 });
  };
  const background = [];
  try {
    const scheduled = refreshDueOAuthTokensInBackground(env, "alice", [
      { id: "notion", refreshPending: true },
      { id: "linear", refreshPending: true },
      { id: "telegram", refreshPending: true },
      { id: "github", refreshPending: false },
    ], { waitUntil: (promise) => background.push(promise) });
    assert.equal(scheduled, 2);
    assert.equal(background.length, 1);
    await Promise.all(background);
    assert.deepEqual(calls.sort(), ["refresh-linear", "refresh-notion"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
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
