import test from "node:test";
import assert from "node:assert/strict";
import { proxyRemoteMcp } from "../src/mcp/proxy.js";
import { saveTokens } from "../src/oauth/store.js";

function createKv() {
  const values = new Map();
  const oauthRecords = new Map();
  return {
    TOKENS_KV: {
      async get(key) { return values.get(key) || null; },
      async put(key, value) { values.set(key, value); },
      async delete(key) { values.delete(key); }
    },
    OAUTH_CODES: {
      idFromName(name) { return name; },
      get(name) {
        return {
          async fetch(_url, init) {
            const data = JSON.parse(init.body);
            if (data.op === "put") oauthRecords.set(name, data.record);
            if (data.op === "delete") oauthRecords.delete(name);
            return Response.json({ ok: true, record: oauthRecords.get(name) || null });
          }
        };
      }
    }
  };
}

function mcpRequest() {
  return new Request("https://gateway.example.test/mcp/firecrawl", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  });
}

test("Firecrawl API key uses the hosted key endpoint and is never placed in the URL", async (t) => {
  const secret = "test-encryption-secret";
  const env = { ...createKv(), NEXUS_TOKEN_ENCRYPTION_SECRET: secret };
  await saveTokens(env, "connector-creds:firecrawl", { apiKey: "fc-private-key" }, "alice", secret);
  let upstream;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    upstream = { url: String(url), headers: new Headers(init.headers) };
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  });

  const response = await proxyRemoteMcp(mcpRequest(), env, "firecrawl", "alice");
  assert.equal(response.status, 200);
  assert.equal(upstream.url, "https://mcp.firecrawl.dev/v2/mcp");
  assert.equal(upstream.headers.get("authorization"), "Bearer fc-private-key");
  assert.equal(upstream.url.includes("fc-private-key"), false);
});

test("Firecrawl OAuth uses the OAuth endpoint and the user's access token", async (t) => {
  const secret = "test-encryption-secret";
  const env = { ...createKv(), NEXUS_TOKEN_ENCRYPTION_SECRET: secret };
  await saveTokens(env, "firecrawl", {
    access_token: "firecrawl-oauth-token",
    expires_at: Date.now() + 60_000
  }, "alice", secret);
  let upstream;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    upstream = { url: String(url), headers: new Headers(init.headers) };
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  });

  const response = await proxyRemoteMcp(mcpRequest(), env, "firecrawl", "alice");
  assert.equal(response.status, 200);
  assert.equal(upstream.url, "https://mcp.firecrawl.dev/v2/mcp-oauth");
  assert.equal(upstream.headers.get("authorization"), "Bearer firecrawl-oauth-token");
});
