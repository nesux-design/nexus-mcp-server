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
