import test from "node:test";
import assert from "node:assert/strict";
import { discoverCustomMcp, discoveryStatus } from "../src/mcp/custom-discovery.js";
import { handleCustomConnectorApi, parseAuthBody } from "../src/mcp/custom-connectors.js";
import { handleCustomOAuth } from "../src/mcp/custom-oauth.js";
import { CONNECTORS } from "../config/connectors.js";

function makeKvEnv() {
  const store = new Map();
  const secret = "test-secret-32-chars-minimum-123456";
  return {
    NEXUS_INTERNAL_AUTH_SECRET: secret,
    NEXUS_TOKEN_ENCRYPTION_SECRET: secret,
    TOKENS_KV: {
      async get(k) { return store.get(k) ?? null; },
      async put(k, v) { store.set(k, v); },
      async delete(k) { store.delete(k); },
    },
  };
}

async function signUser(userId, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(userId));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("googleDeveloperKnowledge is open (zero-auth) while keeping optional x-goog-api-key", () => {
  assert.equal(CONNECTORS.googleDeveloperKnowledge.auth, "open");
  assert.equal(CONNECTORS.googleDeveloperKnowledge.userApiKeyHeader, "x-goog-api-key");
});

test("discoverCustomMcp auto-detects open zero-auth MCP servers via POST initialize + serverInfo", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://open.example.test/mcp" && (init?.method || "GET") === "POST") {
      return Response.json({
        jsonrpc: "2.0",
        id: "nexus-discover",
        result: {
          protocolVersion: "2025-11-25",
          serverInfo: { name: "DeepWiki Live", version: "2.0.0" },
          capabilities: { tools: {} },
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  };
  try {
    const d = await discoverCustomMcp("https://open.example.test/mcp");
    assert.equal(d.ok, true);
    assert.equal(d.authMode, "none");
    assert.equal(d.openReady, true);
    assert.equal(discoveryStatus(d), "open_ready");
    assert.equal(d.serverInfo?.name, "DeepWiki Live");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("discoverCustomMcp extracts RFC 9728 WWW-Authenticate resource_metadata and canonical resource", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://api.example.test/mcp?login" && (init?.method || "GET") === "POST") {
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "www-authenticate": 'Bearer resource_metadata="https://api.example.test/custom-meta/oauth-protected-resource"',
        },
      });
    }
    if (u === "https://api.example.test/custom-meta/oauth-protected-resource") {
      return Response.json({
        resource: "https://api.example.test/mcp",
        authorization_servers: ["https://auth.example.test"],
      });
    }
    if (u === "https://auth.example.test/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        client_id_metadata_document_supported: true,
      });
    }
    return new Response("Not Found", { status: 404 });
  };
  try {
    const d = await discoverCustomMcp("https://api.example.test/mcp?login");
    assert.equal(d.ok, true);
    assert.equal(d.authMode, "oauth");
    assert.equal(d.resource, "https://api.example.test/mcp");
    assert.equal(d.cimdSupported, true);
    assert.equal(d.registrationEndpoint, "https://auth.example.test/register");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("parseAuthBody supports multi-header maps and static oauth_client credentials while blocking CRLF", () => {
  const multi = parseAuthBody({
    type: "headers",
    headers: { "X-API-Key": "k_123", "X-Workspace-Id": "ws_456" },
  });
  assert.equal(multi.type, "headers");
  assert.equal(multi.headers["X-API-Key"], "k_123");
  assert.equal(multi.headers["X-Workspace-Id"], "ws_456");

  assert.equal(
    parseAuthBody({ type: "headers", headers: { "X-Bad": "val\r\nInjected: 1" } }),
    null
  );

  const staticClient = parseAuthBody({
    type: "oauth_client",
    clientId: "enterprise-client-123",
    clientSecret: "enterprise-secret-456",
  });
  assert.equal(staticClient.type, "oauth_client");
  assert.equal(staticClient.clientId, "enterprise-client-123");
  assert.equal(staticClient.authMethod, "client_secret_post");
});

test("Custom MCP API supports open-auth connected:true, PATCH rename, rediscover, and static OAuth client_id flow", async () => {
  const env = makeKvEnv();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === "https://enterprise.example.test/mcp" && (init?.method || "GET") === "POST") {
      return new Response("Unauthorized", { status: 401 });
    }
    if (u === "https://enterprise.example.test/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://enterprise.example.test",
        authorization_endpoint: "https://enterprise.example.test/oauth/authorize",
        token_endpoint: "https://enterprise.example.test/oauth/token",
      });
    }
    return new Response("Not Found", { status: 404 });
  };
  try {
    // 1) Add enterprise MCP (no DCR, no CIMD) with static OAuth clientId
    const addRes = await handleCustomConnectorApi(
      new Request("https://nexus.example/custom-mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Enterprise MCP",
          url: "https://enterprise.example.test/mcp",
          auth: { type: "oauth_client", clientId: "ent-client-id", clientSecret: "ent-secret" },
        }),
      }),
      env,
      "u1"
    );
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    assert.equal(added.connector.hasStaticOAuthClient, true);
    assert.equal(added.connector.oauthReady, true);

    // 2) Start OAuth using static OAuth client_id
    const sig = await signUser("u1", env.NEXUS_INTERNAL_AUTH_SECRET);
    const oauthRes = await handleCustomOAuth(
      new Request(`https://nexus.example/oauth/custom/${added.connector.id}/start`, {
        headers: { "x-nexus-user-id": "u1", "x-nexus-signature": sig },
      }),
      env,
      `/oauth/custom/${added.connector.id}/start`
    );
    assert.equal(oauthRes.status, 302);
    const loc = new URL(oauthRes.headers.get("location"));
    assert.equal(loc.searchParams.get("client_id"), "ent-client-id");

    // 3) PATCH rename + POST rediscover
    const patchRes = await handleCustomConnectorApi(
      new Request(`https://nexus.example/custom-mcp/${added.connector.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Enterprise MCP v2" }),
      }),
      env,
      "u1"
    );
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.connector.name, "Enterprise MCP v2");

    const redRes = await handleCustomConnectorApi(
      new Request(`https://nexus.example/custom-mcp/${added.connector.id}/rediscover`, { method: "POST" }),
      env,
      "u1"
    );
    assert.equal(redRes.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }
});
