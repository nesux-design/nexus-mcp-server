import test from "node:test";
import assert from "node:assert/strict";
import { proxyRemoteMcp } from "../src/mcp/proxy.js";

test("provider MCP proxy refuses redirects and does not follow them", async (t) => {
  let calls = 0;
  let redirectMode = null;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls++;
    redirectMode = init.redirect;
    return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } });
  });
  const response = await proxyRemoteMcp(
    new Request("https://nexus.example.test/mcp/googleDeveloperKnowledge", { method: "GET" }),
    { DEVELOPERKNOWLEDGE_API_KEY: "test-api-key" },
    "googleDeveloperKnowledge",
    "alice",
  );
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /redirect blocked/i);
  assert.equal(redirectMode, "manual");
  assert.equal(calls, 1);
});
