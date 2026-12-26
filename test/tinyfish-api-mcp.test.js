import assert from "node:assert/strict";
import { test } from "node:test";
import { handleTinyFishApiMcp } from "../src/mcp/tinyfish-api-mcp.js";
import { handleRealMcp } from "../src/mcp/real-server.js";

test("tinyfish-api-mcp lists 3 official tools and handles initialize/call cleanly", async () => {
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body });
    if (String(url).startsWith("https://api.search.tinyfish.ai/")) {
      return new Response(JSON.stringify({ query: "ai", results: [{ title: "Hit", url: "https://example.com" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [{ url: "https://example.com", text: "Clean markdown" }] }), { status: 200 });
  };
  try {
    const env = { TINYFISH_API_KEY: "tf_secret_test" };
    const initRes = await handleTinyFishApiMcp(new Request("https://gw.test/mcp/tinyfishApi", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })
    }), env);
    assert.equal(initRes.status, 200);
    assert.equal((await initRes.json()).result.serverInfo.name, "tinyfish-api-mcp");

    const listRes = await handleTinyFishApiMcp(new Request("https://gw.test/mcp/tinyfishApi", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    }), env);
    const names = (await listRes.json()).result.tools.map((t) => t.name);
    assert.deepEqual(names, ["tinyfish_search", "tinyfish_fetch", "tinyfish_agent_run"]);

    const searchRes = await handleTinyFishApiMcp(new Request("https://gw.test/mcp/tinyfishApi", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tinyfish_search", arguments: { query: "ai", location: "IN" } } })
    }), env);
    assert.equal(searchRes.status, 200);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].headers["X-API-Key"], "tf_secret_test");

    const ssrfRes = await handleTinyFishApiMcp(new Request("https://gw.test/mcp/tinyfishApi", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tinyfish_fetch", arguments: { urls: ["http://127.0.0.1/secret"] } } })
    }), env);
    assert.equal((await ssrfRes.json()).result.isError, true);

    const noKeyRes = await handleTinyFishApiMcp(new Request("https://gw.test/mcp/tinyfishApi", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" })
    }), {});
    assert.equal(noKeyRes.status, 503);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("handleRealMcp on /mcp/tinyfish auto-falls back to TINYFISH_API_KEY when OAuth is missing", async () => {
  const secret = "hmac-test-secret";
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode("u_test"));
  const sig = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  const fakeKv = { get: async () => null, put: async () => {} };
  const env = {
    NEXUS_INTERNAL_AUTH_SECRET: secret,
    TOKENS_KV: fakeKv,
    TINYFISH_API_KEY: "tf_fallback_key"
  };

  const res = await handleRealMcp(new Request("https://gw.test/mcp/tinyfish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Nexus-User-Id": "u_test", "X-Nexus-Signature": sig },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  }), env, "tinyfish");

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-nexus-fallback"), "tinyfish-api-key");
  const json = await res.json();
  assert.deepEqual(json.result.tools.map((t) => t.name), ["tinyfish_search", "tinyfish_fetch", "tinyfish_agent_run"]);
});
