import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeReturnTo, handleOAuth } from "../src/oauth/routes.js";
import { authorizationUrl } from "../src/oauth/oauth2.js";
import { buildUpstreamAuthorizationUrl } from "../src/oauth/upstream-mcp-oauth.js";
import { parseAuthBody } from "../src/mcp/custom-connectors.js";
import { publicConnectorList } from "../config/connectors.js";

test("sanitizeReturnTo strictly allowlists Nexus origin", () => {
  assert.equal(sanitizeReturnTo(null), "https://nexus-a1.apikeyakhilka.workers.dev/app");
  assert.equal(
    sanitizeReturnTo("https://nexus-a1.apikeyakhilka.workers.dev/app?foo=1#bar"),
    "https://nexus-a1.apikeyakhilka.workers.dev/app"
  );
  assert.equal(
    sanitizeReturnTo("https://evil.example.com/phish"),
    "https://nexus-a1.apikeyakhilka.workers.dev/app"
  );
  assert.equal(
    sanitizeReturnTo("javascript:alert(1)"),
    "https://nexus-a1.apikeyakhilka.workers.dev/app"
  );
});

test("parseAuthBody does not prepend Bearer for non-Authorization headers", () => {
  const xKey = parseAuthBody({ type: "api_key", headerName: "X-API-Key", apiKey: "secret_123" });
  assert.equal(xKey.headerName, "X-API-Key");
  assert.equal(xKey.value, "secret_123");

  const authKey = parseAuthBody({ type: "api_key", headerName: "Authorization", apiKey: "secret_456" });
  assert.equal(authKey.headerName, "Authorization");
  assert.equal(authKey.value, "Bearer secret_456");

  const bearer = parseAuthBody({ type: "bearer", token: "tok_789" });
  assert.equal(bearer.value, "Bearer tok_789");

  assert.equal(parseAuthBody({ type: "none" }), null);
});

test("publicConnectorList enriches ChatGPT-style catalog metadata", () => {
  const list = publicConnectorList({ TINYFISH_API_KEY: "test", YOU_API_KEY: "you" });
  const netlify = list.find((c) => c.id === "netlify");
  assert.ok(netlify);
  assert.equal(netlify.shortName, "Netlify");
  assert.equal(netlify.category, "dev");
  assert.ok(netlify.description.length > 5);

  const tfApi = list.find((c) => c.id === "tinyfishApi");
  assert.equal(tfApi.hasServerApiKey, true);
  assert.equal(tfApi.configured, true);

  const you = list.find((c) => c.id === "youcom");
  assert.equal(you.hasServerApiKey, true);

  const vercel = list.find((c) => c.id === "vercel");
  assert.equal(vercel.providerApprovedOnly, false);
  assert.equal(vercel.authReady, true);

  const intercom = list.find((c) => c.id === "intercom");
  assert.equal(intercom.providerApprovedOnly, true);
  assert.equal(intercom.authReady, false);
});

test("Google OAuth requests offline access and consent so eligible accounts receive refresh tokens", () => {
  for (const provider of ["googleDrive", "googleCalendar"]) {
    const request = new Request("https://nexus.example/oauth/start");
    const url = authorizationUrl(request, {
      GOOGLE_MCP_CLIENT_ID: "google-client",
      GOOGLE_MCP_CLIENT_SECRET: "google-secret"
    }, provider, "state");
    assert.equal(url.searchParams.get("access_type"), "offline", provider);
    assert.equal(url.searchParams.get("prompt"), "consent", provider);
  }
});

test("Google-hosted upstream MCP OAuth requests offline access for refresh-token support", async () => {
  const url = await buildUpstreamAuthorizationUrl({
    discovery: {
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      resource: "https://gmailmcp.googleapis.com/mcp/v1",
      scopes: ["email"]
    },
    clientId: "google-client",
    redirectUri: "https://nexus.example/callback",
    state: "state",
    codeChallenge: "challenge"
  });
  assert.equal(url.searchParams.get("access_type"), "offline");
  assert.equal(url.searchParams.get("prompt"), "consent");
});

test("handleOAuth callback redirects browsers back to Nexus app on missing params", async () => {
  const req = new Request("https://nexus-mcp-server.apikeyakhilka.workers.dev/oauth/netlify/callback", {
    headers: { Accept: "text/html,application/xhtml+xml" }
  });
  const res = await handleOAuth(req, { NEXUS_INTERNAL_AUTH_SECRET: "secret" }, "/oauth/netlify/callback");
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("location"));
  assert.equal(loc.origin, "https://nexus-a1.apikeyakhilka.workers.dev");
  assert.equal(loc.pathname, "/app");
  assert.equal(loc.searchParams.get("mcp_error"), "netlify");
});

test("handleOAuth callback returns 400 when caller explicitly requests JSON only", async () => {
  const req = new Request("https://nexus-mcp-server.apikeyakhilka.workers.dev/oauth/netlify/callback", {
    headers: { Accept: "application/json" }
  });
  const res = await handleOAuth(req, { NEXUS_INTERNAL_AUTH_SECRET: "secret" }, "/oauth/netlify/callback");
  assert.equal(res.status, 400);
});
