import test from "node:test";
import assert from "node:assert/strict";
import { handleMcpAuthorize } from "../src/mcp/oauth-authorization.js";
import { handleMcpToken } from "../src/mcp/oauth-token.js";
import { saveTokens } from "../src/oauth/store.js";

async function sign(secret, value) { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))); return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }
function durableStore({ failPut = false } = {}) {
  const records = new Map();
  return { idFromName(name) { return name; }, get(name) { return { async fetch(_url, options) {
    if (options?.method !== "POST") return new Response("method not allowed", { status: 405 });
    const body = JSON.parse(options.body); const key = name.split(":").slice(1).join(":");
    if (body.op === "put") { if (failPut && body.kind === "authorization_code") return Response.json({ error: "simulated durable storage failure" }, { status: 500 }); records.set(key, { kind: body.kind, record: { v: 1, ...body.record, createdAt: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + (body.ttl || 120) } }); return Response.json({ ok: true }); }
    if (body.op === "delete") { records.delete(key); return Response.json({ ok: true }); }
    const entry = records.get(key); if (!entry || entry.kind !== body.kind || entry.record.exp <= Math.floor(Date.now() / 1000)) { records.delete(key); return Response.json({ record: null }); }
    if (body.op === "consume") records.delete(key); return Response.json({ record: entry.record });
  } }; } };
}
function baseAuthorizeUrl(resource = "https://mcp.example/mcp/vercel") { const url = new URL("https://mcp.example/oauth/authorize"); url.searchParams.set("response_type", "code"); url.searchParams.set("client_id", "client-1"); url.searchParams.set("redirect_uri", "https://client.example/callback"); url.searchParams.set("state", "state-1"); url.searchParams.set("code_challenge", "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~"); url.searchParams.set("code_challenge_method", "S256"); url.searchParams.set("resource", resource); url.searchParams.set("scope", "mcp"); return url; }
async function authorizedRequest(oauthCodes, overrides = {}) {
  const secret = "secret";
  const exp = String(Math.floor(Date.now() / 1000) + 120);
  const userId = overrides.userId || "user-123";
  const provider = overrides.provider || "vercel";
  const signature = await sign(secret, `${userId}.${exp}`);
  const env = {
    OAUTH_CODES: oauthCodes,
    NEXUS_INTERNAL_AUTH_SECRET: secret,
    NEXUS_TOKEN_ENCRYPTION_SECRET: "encryption-secret",
    MCP_TRUSTED_CLIENT_ID: "client-1",
    MCP_TRUSTED_CLIENT_REDIRECT_URI: "https://client.example/callback",
    GITHUB_CLIENT_ID: "test-github-client",
    GITHUB_CLIENT_SECRET: "test-github-secret",
    CLOUDFLARE_CLIENT_ID: "test-cloudflare-client",
    CLOUDFLARE_CLIENT_SECRET: "test-cloudflare-secret"
  };
  if (!overrides.skipProviderToken) await saveTokens(env, provider, { access_token: "provider-token", token_type: "Bearer", expires_in: 3600 }, userId, "encryption-secret");
  return handleMcpAuthorize(new Request(overrides.url || baseAuthorizeUrl(`https://mcp.example/mcp/${provider}`), { headers: { "x-nexus-user-id": userId, "x-nexus-user-exp": exp, "x-nexus-signature": signature } }), env);
}

test("MCP authorization rejects missing trusted NEXUS identity", async () => { const response = await handleMcpAuthorize(new Request("https://mcp.example/oauth/authorize"), { OAUTH_CODES: durableStore(), NEXUS_INTERNAL_AUTH_SECRET: "secret", MCP_TRUSTED_CLIENT_ID: "client-1", MCP_TRUSTED_CLIENT_REDIRECT_URI: "https://client.example/callback" }); assert.equal(response.status, 400); });
test("MCP authorization creates a PKCE-bound per-user code and returns issuer", async () => { const response = await authorizedRequest(durableStore(), { userId: "user-456" }); assert.equal(response.status, 302); const location = new URL(response.headers.get("location")); assert.equal(location.origin, "https://client.example"); assert.equal(location.searchParams.get("state"), "state-1"); assert.equal(location.searchParams.get("iss"), "https://mcp.example/oauth"); assert.ok(location.searchParams.get("code")); });
test("MCP authorization redirects oauth2 connector directly to provider authorization endpoint when not connected", async () => { const response = await authorizedRequest(durableStore(), { provider: "github", skipProviderToken: true }); assert.equal(response.status, 302); const location = new URL(response.headers.get("location")); assert.equal(location.origin, "https://github.com"); assert.equal(location.pathname, "/login/oauth/authorize"); assert.equal(location.searchParams.get("client_id"), "test-github-client"); assert.equal(location.searchParams.get("redirect_uri"), "https://mcp.example/oauth/github/callback"); assert.ok(location.searchParams.get("state")); });
test("upstream-oauth connector (Cloudflare) fails closed with 409 when upstream token is missing", async () => { const response = await authorizedRequest(durableStore(), { provider: "cloudflare", skipProviderToken: true }); assert.equal(response.status, 409); assert.equal((await response.json()).error, "provider_authorization_required"); });
test("MCP authorization returns 503 when OAuth storage is unavailable", async () => { const response = await authorizedRequest(durableStore({ failPut: true })); assert.equal(response.status, 503); assert.equal((await response.json()).error, "server_error"); });
test("MCP authorization returns 503 when Durable Object storage is not configured", async () => { const secret = "secret"; const exp = String(Math.floor(Date.now() / 1000) + 120); const userId = "user-123"; const signature = await sign(secret, `${userId}.${exp}`); const response = await handleMcpAuthorize(new Request(baseAuthorizeUrl(), { headers: { "x-nexus-user-id": userId, "x-nexus-user-exp": exp, "x-nexus-signature": signature } }), { NEXUS_INTERNAL_AUTH_SECRET: secret, MCP_TRUSTED_CLIENT_ID: "client-1", MCP_TRUSTED_CLIENT_REDIRECT_URI: "https://client.example/callback" }); assert.equal(response.status, 503); assert.equal((await response.json()).error, "server_error"); });
test("MCP token endpoint rejects an unknown authorization code", async () => { const tokenRequest = new Request("https://mcp.example/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: "placeholder-code", client_id: "client-1", redirect_uri: "https://client.example/callback", resource: "https://mcp.example/mcp/vercel", code_verifier: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~" }) }); const response = await handleMcpToken(tokenRequest, { OAUTH_CODES: durableStore() }); assert.equal(response.status, 400); assert.equal((await response.json()).error, "invalid_grant"); });
