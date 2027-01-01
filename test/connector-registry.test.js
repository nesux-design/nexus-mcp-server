import test from "node:test";
import assert from "node:assert/strict";
import { CONNECTORS, publicConnectorList } from "../config/connectors.js";

const VALID_AUTH_MODES = new Set([
  "upstream-oauth",
  "provider-approved-oauth",
  "oauth2",
  "api-key",
  "bridge", "open"
]);

test("registry exposes valid public MCP entries for every MCP-enabled connector", () => {
  const mcpIds = Object.entries(CONNECTORS)
    .filter(([, item]) => item.mcp === true)
    .map(([id]) => id)
    .sort();
  const list = publicConnectorList();
  assert.deepEqual(
    list.map((item) => item.id).sort(),
    mcpIds
  );
  assert.ok(list.length >= 20, `Expected full MCP catalog, got ${list.length}`);
  for (const item of list) {
    assert.ok(VALID_AUTH_MODES.has(item.auth), `${item.id} has unexpected auth mode ${item.auth}`);
    assert.equal(typeof item.name, "string");
    assert.ok(item.name.length > 0);
  }
});

test("every advertised MCP connector has either a local adapter or an upstream HTTPS MCP URL", () => {
  for (const [id, connector] of Object.entries(CONNECTORS).filter(([, item]) => item.mcp)) {
    const hasRemote = typeof connector.mcpUrl === "string" && connector.mcpUrl.startsWith("https://");
    assert.equal(
      Boolean(connector.local) || hasRemote,
      true,
      `${id} must declare local MCP support or an HTTPS upstream MCP URL`
    );
  }
});

test("core remote vs local/bridge MCP classifications stay consistent", () => {
  for (const id of ["cloudflare", "vercel", "netlify", "atlassian", "googleDeveloperKnowledge", "airtable", "supabase", "sentry", "github", "notion", "linear", "figma", "slack", "perplexity", "firecrawl", "twentyFirst", "higgsfield"]) {
    assert.equal(typeof CONNECTORS[id]?.mcpUrl, "string", `${id} should advertise remote mcpUrl`);
    assert.match(CONNECTORS[id].mcpUrl, /^https:\/\//);
  }
  for (const id of ["telegram", "discord", "reddit", "spotify", "twitch", "wolfram"]) {
    assert.equal(CONNECTORS[id]?.local, true, `${id} should remain local/bridge`);
  }
});

test("OAuth callbacks and bridge env declarations are well-formed", () => {
  assert.equal(CONNECTORS.atlassian.mcpUrl, "https://mcp.atlassian.com/v2/mcp");
  assert.equal(CONNECTORS.atlassian.auth, "upstream-oauth");
  assert.equal(CONNECTORS.perplexity.mcpUrl, "https://api.perplexity.ai/mcp");
  assert.equal(CONNECTORS.perplexity.auth, "upstream-oauth");
  assert.equal(CONNECTORS.firecrawl.auth, "upstream-oauth");
  assert.equal(CONNECTORS.firecrawl.mcpUrl, "https://mcp.firecrawl.dev/v2/mcp-oauth");
  assert.equal(CONNECTORS.firecrawl.apiKeyMcpUrl, "https://mcp.firecrawl.dev/v2/mcp");
  assert.equal(CONNECTORS.twentyFirst.mcpUrl, "https://21st.dev/api/mcp");
  assert.equal(CONNECTORS.twentyFirst.auth, "upstream-oauth");
  const atlassianPublic = publicConnectorList().find((c) => c.id === "atlassian");
  assert.equal(atlassianPublic?.callback, "/oauth/atlassian/callback");
  assert.equal(CONNECTORS.telegram.bridgeUrlEnv, "NEXUS_TELEGRAM_MCP_URL");
  assert.equal(CONNECTORS.telegram.bridgeSecretEnv, "NEXUS_TELEGRAM_BRIDGE_SECRET");
  for (const [id, c] of Object.entries(CONNECTORS)) {
    if (c.callback) {
      assert.match(c.callback, /^\/oauth\/[a-zA-Z0-9_-]+\/callback$/, `${id} callback malformed`);
    }
  }
});
