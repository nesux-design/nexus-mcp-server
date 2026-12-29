import test from "node:test";
import assert from "node:assert/strict";
import { fetchClientIdMetadata } from "../src/mcp/oauth-client-metadata.js";

test("OAuth client metadata refuses private-network client_id URLs before fetching", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({}); };
  try {
    await assert.rejects(fetchClientIdMetadata("https://[::ffff:127.0.0.1]/client.json"), /HTTPS URL/);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OAuth client metadata fetches use HTTPS with redirect following disabled", async (t) => {
  let captured = null;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    captured = { url: String(url), init };
    return Response.json({ client_id: String(url), client_name: "Test client", redirect_uris: ["https://client.example/callback"] });
  });
  const metadata = await fetchClientIdMetadata("https://client.example/.well-known/oauth-client");
  assert.equal(metadata.client_name, "Test client");
  assert.equal(captured.url, "https://client.example/.well-known/oauth-client");
  assert.equal(captured.init.redirect, "manual");
});

test("OAuth client metadata explicitly blocks 3xx redirects", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/secret" } }));
  await assert.rejects(fetchClientIdMetadata("https://client.example/.well-known/oauth-client"), /redirect blocked/i);
});
