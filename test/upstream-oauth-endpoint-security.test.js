import test from "node:test";
import assert from "node:assert/strict";
import { discoverUpstreamOAuth, registerOAuthClient } from "../src/oauth/upstream-mcp-oauth.js";

test("upstream OAuth discovery does not fetch a private authorization server", async (t) => {
  const requested = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    requested.push(String(url));
    if (String(url) === "https://mcp.example.test/mcp") return new Response("", { status: 401 });
    if (String(url).includes("oauth-protected-resource")) return Response.json({ authorization_servers: ["https://127.0.0.1/oauth"] });
    return new Response("", { status: 404 });
  });
  await assert.rejects(discoverUpstreamOAuth(null, "https://mcp.example.test/mcp"), /public HTTPS/i);
  assert.equal(requested.some((url) => url.includes("127.0.0.1")), false);
});

test("OAuth dynamic registration validates the endpoint before sending a request", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({ client_id: "client" }); });
  await assert.rejects(registerOAuthClient({ registrationEndpoint: "https://[::1]/register" }, "https://nexus.example/callback"), /public HTTPS/i);
  assert.equal(calls, 0);
});
