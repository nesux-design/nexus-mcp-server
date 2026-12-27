import test from "node:test";
import assert from "node:assert/strict";
import {
  connectorInitial,
  connectorLogo,
  handleCustomConnectorApi,
  loadCustomCreds,
  parseAuthBody,
  validateMcpUrl
} from "../src/mcp/custom-connectors.js";

const SECRET = "custom-mcp-credential-encryption-test-secret";

function memoryKv() {
  const values = new Map();
  return {
    values,
    async get(key) { return values.get(key) ?? null; },
    async put(key, value) { values.set(key, String(value)); },
    async delete(key) { values.delete(key); },
  };
}

test("custom connector initials use the first Unicode character", () => {
  assert.equal(connectorInitial("Vercel MCP"), "V");
  assert.equal(connectorInitial("  cloud tools"), "C");
  assert.equal(connectorInitial(""), "M");
});

test("custom connector logo prefers a secure explicit logo", () => {
  const result = connectorLogo("https://example.com/mcp", "https://cdn.example.com/logo.png");
  assert.equal(result.logoUrl, "https://cdn.example.com/logo.png");
  assert.equal(result.logoSource, "custom");
});

test("custom connector logo falls back to a domain favicon", () => {
  const result = connectorLogo("https://mcp.example.com/mcp");
  assert.match(result.logoUrl, /domain=mcp\.example\.com/);
  assert.equal(result.logoSource, "favicon");
});

test("custom MCP credentials reject invalid header names and header injection", () => {
  assert.equal(parseAuthBody({ type: "header", headerName: "X-Key\r\nAuthorization", value: "secret" }), null);
  assert.equal(parseAuthBody({ type: "header", headerName: "X-Key", value: "secret\r\nAuthorization: Bearer bad" }), null);
  assert.equal(parseAuthBody({ type: "bearer", token: "token\nInjected: yes" }), null);
});

test("custom MCP URLs remain HTTPS-only and reject local, reserved, and private IP ranges", () => {
  assert.equal(validateMcpUrl("http://example.com/mcp").ok, false);
  assert.equal(validateMcpUrl("https://127.0.0.1/mcp").ok, false);
  assert.equal(validateMcpUrl("https://127.255.1.2/mcp").ok, false);
  assert.equal(validateMcpUrl("https://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateMcpUrl("https://10.0.0.5/mcp").ok, false);
  assert.equal(validateMcpUrl("https://192.0.2.10/mcp").ok, false);
  assert.equal(validateMcpUrl("https://[::1]/mcp").ok, false);
  assert.equal(validateMcpUrl("https://[fd00::1]/mcp").ok, false);
  assert.equal(validateMcpUrl("https://[fe80::1]/mcp").ok, false);
  assert.equal(validateMcpUrl("https://[::ffff:127.0.0.1]/mcp").ok, false);
  assert.equal(validateMcpUrl("https://foo.localhost/mcp").ok, false);
  assert.equal(validateMcpUrl("https://user:pass@example.com/mcp").ok, false);
  assert.equal(validateMcpUrl("https://example.com/mcp").ok, true);
  assert.equal(validateMcpUrl("https://[2606:4700:4700::1111]/mcp").ok, true);
});

test("custom MCP credentials are encrypted, user-scoped, and never kept in the legacy plaintext key", async () => {
  const TOKENS_KV = memoryKv();
  const env = { TOKENS_KV, NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET };
  const userId = "alice";
  await TOKENS_KV.put(`custom-mcp-list:${userId}`, JSON.stringify([{ id: "workspace", name: "Workspace", url: "https://mcp.example.test", authMode: "none", hasCredentials: false }]));

  const response = await handleCustomConnectorApi(
    new Request("https://nexus.example.test/custom-mcp/workspace/credentials", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ bearer: "sensitive-bearer-value" }) }),
    env,
    userId,
  );
  assert.equal(response.status, 200);
  const encryptedKey = "oauth:custom-creds:workspace:alice";
  const raw = await TOKENS_KV.get(encryptedKey);
  assert.ok(raw);
  assert.equal(raw.includes("sensitive-bearer-value"), false);
  assert.equal(await TOKENS_KV.get(`custom-mcp-cred:${userId}:workspace`), null);
  assert.deepEqual(await loadCustomCreds(env, userId, "workspace"), { type: "bearer", value: "Bearer sensitive-bearer-value", updatedAt: (await loadCustomCreds(env, userId, "workspace")).updatedAt });
  assert.equal(await loadCustomCreds(env, "bob", "workspace"), null);
});

test("legacy custom MCP plaintext credentials migrate to encrypted storage before use", async () => {
  const TOKENS_KV = memoryKv();
  const env = { TOKENS_KV, NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET };
  const legacyKey = "custom-mcp-cred:alice:legacy";
  await TOKENS_KV.put(legacyKey, JSON.stringify({ type: "header", headerName: "X-API-Key", value: "old-secret" }));
  const loaded = await loadCustomCreds(env, "alice", "legacy");
  assert.equal(loaded.type, "header");
  assert.equal(loaded.value, "old-secret");
  assert.equal(await TOKENS_KV.get(legacyKey), null);
  const encrypted = await TOKENS_KV.get("oauth:custom-creds:legacy:alice");
  assert.ok(encrypted);
  assert.equal(encrypted.includes("old-secret"), false);
});

test("custom MCP disconnect deletes credentials and clears the displayed connected state", async () => {
  const TOKENS_KV = memoryKv();
  const env = { TOKENS_KV, NEXUS_TOKEN_ENCRYPTION_SECRET: SECRET };
  await TOKENS_KV.put("custom-mcp-list:alice", JSON.stringify([{ id: "workspace", name: "Workspace", url: "https://mcp.example.test", authMode: "api_key", hasCredentials: true }]));
  const response = await handleCustomConnectorApi(new Request("https://nexus.example.test/custom-mcp/workspace/disconnect", { method: "POST" }), env, "alice");
  assert.equal(response.status, 200);
  const connector = JSON.parse(await TOKENS_KV.get("custom-mcp-list:alice"))[0];
  assert.equal(connector.hasCredentials, false);
  assert.equal(await loadCustomCreds(env, "alice", "workspace"), null);
});
