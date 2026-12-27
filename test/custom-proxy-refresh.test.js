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
