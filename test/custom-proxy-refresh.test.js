import test from "node:test";
import assert from "node:assert/strict";
import { proxyCustomMcp } from "../src/mcp/custom-proxy.js";
import { saveTokens, loadTokens } from "../src/oauth/store.js";

const SECRET = "custom-mcp-refresh-test-secret";

function memoryKv() {
  const values = new Map();
  return {
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, value); },
    async delete(key) { values.delete(key); },
  };
}

test("custom MCP proxy refreshes an expired OAuth token once and reuses the rotated token", async () => {
  const userId = "alice";
  const connectorId = "custom-workspace";
  const env = Object.assign(memoryKv(), {
    NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET,
    TOKENS_KV: memoryKv(),
  });
  await env.TOKENS_KV.put(`custom-mcp-list:${userId}`, JSON.stringify([{
    id: connectorId,
    name: "Workspace MCP",
    url: "https://mcp.example.test/mcp",
    authMode: "oauth",
    tokenEndpoint: "https://oauth.example.test/token",
  }]));
  await saveTokens(env, `custom:${connectorId}`, {
    access_token: "expired-access",
    refresh_token: "refresh-before",
    expires_at: Date.now() - 60_000,
    token_endpoint: "https://oauth.example.test/token",
    resource: "https://mcp.example.test/mcp",
  }, userId, SECRET);

  const originalFetch = globalThis.fetch;
  let refreshCount = 0;
  const seenAuthorization = [];
  globalThis.fetch = async (url, init) => {
    if (String(url) === "https://oauth.example.test/token") {
      refreshCount++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ access_token: "fresh-access", refresh_token: "refresh-after", expires_in: 3600 });
    }
    seenAuthorization.push(new Headers(init.headers).get("authorization"));
    return Response.json({ jsonrpc: "2.0", result: { ok: true } });
  };
  try {
    const requests = [1, 2].map(() => proxyCustomMcp(
      new Request("https://nexus.example.test/mcp/custom/custom-workspace", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      env,
      userId,
      connectorId,
    ));
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    assert.equal(refreshCount, 1);
    assert.deepEqual(seenAuthorization, ["Bearer fresh-access", "Bearer fresh-access"]);
    const stored = await loadTokens(env, `custom:${connectorId}`, userId, SECRET);
    assert.equal(stored.refresh_token, "refresh-after");
    assert.ok(stored.expires_at > Date.now() + 3_500_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom MCP proxy blocks upstream redirects without sending auth to the redirect target", async () => {
  const env = Object.assign(memoryKv(), { TOKENS_KV: memoryKv(), NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET });
  await env.TOKENS_KV.put("custom-mcp-list:alice", JSON.stringify([{
    id: "redirector", name: "Redirector", url: "https://mcp.example.test/mcp", authMode: "none"
  }]));
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let redirectMode = null;
  globalThis.fetch = async (_url, init) => {
    calls++;
    redirectMode = init.redirect;
    return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } });
  };
  try {
    const response = await proxyCustomMcp(new Request("https://nexus.example.test/mcp/custom/redirector", { method: "POST", body: "{}" }), env, "alice", "redirector");
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /redirect blocked/i);
    assert.equal(redirectMode, "manual");
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("custom MCP proxy strips NEXUS handoff credentials before forwarding to providers", async (t) => {
  const env = Object.assign(memoryKv(), { TOKENS_KV: memoryKv(), NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET });
  await env.TOKENS_KV.put("custom-mcp-list:alice", JSON.stringify([{
    id: "headers", name: "Headers", url: "https://mcp.example.test/mcp", authMode: "none"
  }]));
  let seenHeaders = null;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    seenHeaders = new Headers(init.headers);
    return Response.json({ jsonrpc: "2.0", result: { ok: true } });
  });
  const response = await proxyCustomMcp(new Request("https://nexus.example.test/mcp/custom/headers", {
    method: "POST",
    headers: {
      "x-nexus-user-id": "alice",
      "x-nexus-user-exp": "9999999999",
      "x-nexus-signature": "internal-signature",
      "x-nexus-mcp-access-token": "internal-access",
      "x-nexus-mcp-refresh-token": "internal-refresh",
      "content-type": "application/json"
    },
    body: "{}"
  }), env, "alice", "headers");
  assert.equal(response.status, 200);
  for (const name of ["x-nexus-user-id", "x-nexus-user-exp", "x-nexus-signature", "x-nexus-mcp-access-token", "x-nexus-mcp-refresh-token"]) {
    assert.equal(seenHeaders.has(name), false, `${name} must not reach the custom provider`);
  }
});
