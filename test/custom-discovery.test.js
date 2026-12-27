import test from "node:test";
import assert from "node:assert/strict";
import { discoverCustomMcp, discoveryStatus } from "../src/mcp/custom-discovery.js";

test("custom discovery classifies OAuth metadata as oauth_ready", () => {
  assert.equal(discoveryStatus({ ok: true, authMode: "oauth" }), "oauth_ready");
});

test("custom discovery classifies reachable endpoints without OAuth metadata as unverified", () => {
  assert.equal(discoveryStatus({ ok: true, authMode: "unknown" }), "unverified");
});

test("custom discovery classifies failed probes as errors", () => {
  assert.equal(discoveryStatus({ ok: false, error: "timeout" }), "error");
});

test("custom discovery refuses private OAuth metadata endpoints from an untrusted server", async () => {
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url, init) => {
    requested.push(String(url));
    if (String(url).includes("oauth-protected-resource")) {
      return Response.json({ authorization_servers: ["https://127.0.0.1/oauth"] });
    }
    return new Response("", { status: 404 });
  };
  try {
    const result = await discoverCustomMcp("https://mcp.example.test/mcp");
    assert.equal(result.ok, true);
    assert.equal(result.authMode, "unknown");
    assert.equal(result.authorizationEndpoint, null);
    assert.equal(requested.some((url) => url.includes("127.0.0.1")), false);
    assert.ok(requested.every((url) => url.startsWith("https://mcp.example.test/")));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
