import test from "node:test";
import assert from "node:assert/strict";
import { CONNECTORS, publicConnectorList } from "../config/connectors.js";
import { proxyRemoteMcp } from "../src/mcp/proxy.js";

test("new official remote MCP connectors are registered with valid HTTPS endpoints", () => {
  const list = publicConnectorList({});
  const byId = new Map(list.map((c) => [c.id, c]));
  for (const id of ["perplexity", "firecrawl", "twentyFirst", "higgsfield", "context7", "deepwiki", "exa", "huggingface", "cloudflareDocs"]) {
    const item = byId.get(id);
    assert.ok(item, `${id} should be in publicConnectorList`);
    assert.equal(item.remoteMcp, true, `${id} should be remoteMcp`);
    assert.match(item.mcpUrl, /^https:\/\//, `${id} should have https mcpUrl`);
    assert.equal(item.authReady, true, `${id} should be authReady`);
  }
  assert.equal(CONNECTORS.context7.apiKeyMcpUrl, "https://mcp.context7.com/mcp");
  assert.equal(CONNECTORS.exa.apiKeyMcpUrl, "https://mcp.exa.ai/mcp");
  assert.equal(CONNECTORS.deepwiki.auth, "open");
  assert.equal(CONNECTORS.cloudflareDocs.auth, "open");
});

test("open-auth remote MCP connector proxies without requiring OAuth token or API key", async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = null;
  let capturedAuth = "unset";
  globalThis.fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedAuth = new Headers(init?.headers).get("authorization");
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "ask_wiki_question" }] } });
  };
  try {
    const req = new Request("https://nexus-mcp-server.example/mcp/deepwiki", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    const res = await proxyRemoteMcp(req, {}, "deepwiki", "user-123");
    assert.equal(res.status, 200);
    assert.equal(capturedUrl, "https://mcp.deepwiki.com/mcp");
    assert.equal(capturedAuth, null);
    const data = await res.json();
    assert.equal(data.result.tools[0].name, "ask_wiki_question");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
