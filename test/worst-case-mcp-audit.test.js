import test from "node:test";
import assert from "node:assert/strict";
import { handleOAuth } from "../src/oauth/routes.js";
import { CONNECTORS } from "../config/connectors.js";
import { buildClientIdMetadataDocument } from "../src/mcp/protocol.js";
import { parseAuthBody, validateMcpUrl } from "../src/mcp/custom-connectors.js";

async function signUser(userId, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(userId));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

test("Worst-Case 1: POST-only MCP with ?login query and CIMD-only auth server completes OAuth start without Client ID/Secret", async () => {
  const originalFetch = globalThis.fetch;
  const secret = "test-internal-secret-1234567890";
  const userId = "user-worst-1";
  const sig = await signUser(userId, secret);
  let sawPostProbe = false;

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const method = (init?.method || "GET").toUpperCase();
    if (u === "https://mcp.exa.ai/mcp?login" && method === "GET") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (u === "https://mcp.exa.ai/mcp?login" && method === "POST") {
      sawPostProbe = true;
      return new Response("Unauthorized", {
        status: 401,
        headers: {
          "www-authenticate": 'Bearer resource_metadata="https://mcp.exa.ai/.well-known/oauth-protected-resource/mcp"'
        }
      });
    }
    if (u === "https://mcp.exa.ai/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: "https://mcp.exa.ai/mcp",
        authorization_servers: ["https://auth.exa.ai"]
      });
    }
    if (u === "https://auth.exa.ai/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.exa.ai",
        authorization_endpoint: "https://auth.exa.ai/oauth/authorize",
        token_endpoint: "https://auth.exa.ai/oauth/token",
        client_id_metadata_document_supported: true
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request("https://nexus-mcp-server.apikeyakhilka.workers.dev/oauth/exa/start?return_to=https://nexus-a1.apikeyakhilka.workers.dev/app", {
      method: "GET",
      headers: {
        "x-nexus-user-id": userId,
        "x-nexus-signature": sig
      }
    });
    const res = await handleOAuth(req, { NEXUS_INTERNAL_AUTH_SECRET: secret }, "/oauth/exa/start");
    assert.equal(sawPostProbe, true, "Should fall back to POST probe when GET returns 405");
    assert.equal(res.status, 302, "Should redirect to upstream OAuth consent page");
    const loc = new URL(res.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, "https://auth.exa.ai/oauth/authorize");
    assert.equal(loc.searchParams.get("client_id"), "https://nexus-mcp-server.apikeyakhilka.workers.dev/.well-known/mcp-client.json");
    assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
    assert.ok(loc.searchParams.get("code_challenge"));
    assert.ok(loc.searchParams.get("state"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Worst-Case 2: Open-auth connector OAuth start returns clean connected response & CIMD doc includes all new callbacks", async () => {
  const secret = "test-internal-secret-1234567890";
  const userId = "user-worst-2";
  const sig = await signUser(userId, secret);

  const req = new Request("https://nexus-mcp-server.apikeyakhilka.workers.dev/oauth/deepwiki/start?format=json", {
    method: "GET",
    headers: { "x-nexus-user-id": userId, "x-nexus-signature": sig }
  });
  const res = await handleOAuth(req, { NEXUS_INTERNAL_AUTH_SECRET: secret }, "/oauth/deepwiki/start");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.connected, true);
  assert.equal(body.mode, "open");

  const origin = "https://nexus-mcp-server.apikeyakhilka.workers.dev";
  const builtinCallbacks = Object.entries(CONNECTORS)
    .filter(([, c]) => c.mcp && c.mcpUrl && c.auth === "upstream-oauth")
    .map(([id, c]) => `${origin}${c.callback || `/oauth/${id}/callback`}`);
  const cimd = buildClientIdMetadataDocument(origin, [
    `${origin}/oauth/custom/callback`,
    `${origin}/oauth/callback`,
    ...builtinCallbacks,
  ]);
  for (const id of ["perplexity", "firecrawl", "twentyFirst", "higgsfield", "context7", "exa", "huggingface"]) {
    assert.ok(
      cimd.redirect_uris.includes(`${origin}/oauth/${id}/callback`),
      `CIMD doc missing callback URI for ${id}`
    );
  }
});

test("Worst-Case 3: Custom MCP credentials preserve non-Bearer headers, block CRLF injection, and block SSRF URLs", () => {
  const xApiKey = parseAuthBody({ type: "api_key", headerName: "X-API-Key", apiKey: "raw-secret-123" });
  assert.equal(xApiKey.headerName, "X-API-Key");
  assert.equal(xApiKey.value, "raw-secret-123", "Must never prepend Bearer to X-API-Key");

  const authKey = parseAuthBody({ type: "api_key", headerName: "Authorization", apiKey: "tok-999" });
  assert.equal(authKey.value, "Bearer tok-999");

  assert.equal(parseAuthBody({ type: "api_key", headerName: "X-API-Key", apiKey: "bad\r\nX-Injected: 1" }), null, "Must reject CRLF injection");
  assert.equal(validateMcpUrl("https://127.0.0.1/mcp").ok, false, "Must reject loopback SSRF");
  assert.equal(validateMcpUrl("http://169.254.169.254/latest/meta-data").ok, false, "Must reject metadata SSRF");
});


test("Worst-Case 4: Vercel DCR rejection (invalid_redirect_uri) falls back cleanly to CIMD client_id", async () => {
  const { startUpstreamMcpOAuth } = await import("../src/oauth/routes.js");
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = String(input);
    if (u === "https://mcp.vercel.com" || u.includes("oauth-protected-resource")) {
      return Response.json({
        resource: "https://mcp.vercel.com",
        authorization_servers: ["https://vercel.com"],
      });
    }
    if (u.includes("oauth-authorization-server") || u.includes("openid-configuration")) {
      return Response.json({
        issuer: "https://vercel.com",
        authorization_endpoint: "https://vercel.com/oauth/authorize",
        token_endpoint: "https://api.vercel.com/login/oauth/token",
        registration_endpoint: "https://api.vercel.com/login/oauth/register",
        client_id_metadata_document_supported: true,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (u.includes("/register")) {
      return Response.json({ error: "invalid_redirect_uri", error_description: "DCR rejected" }, { status: 400 });
    }
    return new Response("not found", { status: 404 });
  };
  try {
    const req = new Request("https://nexus-mcp-server.apikeyakhilka.workers.dev/oauth/vercel/start");
    const env = { NEXUS_INTERNAL_AUTH_SECRET: "test-secret-32-chars-minimum-123456" };
    const resp = await startUpstreamMcpOAuth(req, env, "vercel", "user_1", null);
    assert.equal(resp.status, 302);
    const loc = new URL(resp.headers.get("location"));
    assert.equal(loc.origin, "https://vercel.com");
    assert.equal(loc.searchParams.get("client_id"), "https://nexus-mcp-server.apikeyakhilka.workers.dev/.well-known/mcp-client.json");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Worst-Case 5: Canva/Monday/Vercel are upstream-oauth in CIMD, Microsoft is open, and any remote MCP accepts user Bearer token", async () => {
  const { CONNECTORS } = await import("../config/connectors.js");
  const { buildClientIdMetadataDocument } = await import("../src/mcp/protocol.js");
  const { saveTokens } = await import("../src/oauth/store.js");
  const { mcpToolsList } = await import("../src/mcp/proxy.js");

  assert.equal(CONNECTORS.canva.auth, "upstream-oauth");
  assert.equal(CONNECTORS.monday.auth, "upstream-oauth");
  assert.equal(CONNECTORS.vercel.auth, "upstream-oauth");
  assert.equal(CONNECTORS.microsoft.auth, "open");

  // Verify CIMD callback generation covers canva, monday, vercel
  const origin = "https://nexus-mcp-server.apikeyakhilka.workers.dev";
  const builtinCallbacks = Object.entries(CONNECTORS)
    .filter(([, c]) => c.mcp && c.mcpUrl && c.auth === "upstream-oauth")
    .map(([id, c]) => `${origin}${c.callback || `/oauth/${id}/callback`}`);
  const cimd = buildClientIdMetadataDocument(origin, builtinCallbacks);
  for (const id of ["canva", "monday", "vercel"]) {
    assert.ok(cimd.redirect_uris.includes(`${origin}/oauth/${id}/callback`), `Missing CIMD callback for ${id}`);
  }

  // Verify user-saved Bearer token works directly on oauth2 (figma) and provider-approved-oauth (intercom)
  const kvStore = new Map();
  const secret = "test-secret-32-chars-minimum-123456";
  const env = {
    NEXUS_INTERNAL_AUTH_SECRET: secret,
    NEXUS_TOKEN_ENCRYPTION_SECRET: secret,
    async get(k) { return kvStore.get(k) ?? null; },
    async put(k, v) { kvStore.set(k, v); },
    async delete(k) { kvStore.delete(k); },
    TOKENS_KV: {
      async get(k) { return kvStore.get(k) ?? null; },
      async put(k, v) { kvStore.set(k, v); },
      async delete(k) { kvStore.delete(k); },
    },
  };
  await saveTokens(env, "connector-creds:figma", { apiKey: "figd_user_pat_123" }, "user_pat_1", secret);
  await saveTokens(env, "connector-creds:intercom", { apiKey: "ic_user_pat_456" }, "user_pat_1", secret);

  const seenAuth = {};
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = String(input);
    const hdrs = new Headers(init?.headers || {});
    if (u.includes("mcp.figma.com")) seenAuth.figma = hdrs.get("authorization");
    if (u.includes("mcp.intercom.com")) seenAuth.intercom = hdrs.get("authorization");
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "ping", description: "ok" }] } });
  };
  try {
    const exp = String(Math.floor(Date.now() / 1000) + 300);
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("user_pat_1"));
    const sig = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");

    for (const id of ["figma", "intercom"]) {
      const req = new Request(`${origin}/gateway/${id}/tools`, {
        method: "POST",
        headers: {
          "x-nexus-user-id": "user_pat_1",
          "x-nexus-user-exp": exp,
          "x-nexus-signature": sig,
        },
      });
      const resp = await mcpToolsList(req, env, id);
      assert.equal(resp.status, 200, `Expected 200 for ${id} with user Bearer token`);
    }
    assert.equal(seenAuth.figma, "Bearer figd_user_pat_123");
    assert.equal(seenAuth.intercom, "Bearer ic_user_pat_456");
  } finally {
    globalThis.fetch = origFetch;
  }
});
