import { CONNECTORS, publicConnectorList } from "./config/connectors.js";
import { loadTokens, saveTokens, deleteTokens } from "./src/oauth/store.js";
import {
  getOAuthAccessToken,
  isTokenRefreshDue,
  refreshDueOAuthTokensInBackground
} from "./src/oauth/token-refresh.js";
import {
  mcpToolCall,
  mcpToolsList,
  mcpResourcesList,
  mcpResourceRead,
  mcpPromptsList,
  mcpPromptGet,
  mcpHealthCheck,
} from "./src/mcp/proxy.js";
import { handleRealMcp } from "./src/mcp/real-server.js";
import { handleMcpTokenSync } from "./src/mcp/token-sync.js";
import { handleOAuth } from "./src/oauth/routes.js";
import { oauthProtectedResourceMetadata } from "./src/mcp/oauth-resource.js";
import { oauthAuthorizationServerMetadata } from "./src/mcp/oauth-server-metadata.js";
import { handleMcpAuthorize } from "./src/mcp/oauth-authorization.js";
import { handleMcpToken } from "./src/mcp/oauth-token.js";
import { OAuthCodeStore } from "./src/mcp/oauth-code-store-do.js";
import { handleCustomConnectorApi } from "./src/mcp/custom-connectors.js";
import { proxyCustomMcp, customMcpGatewayRpc } from "./src/mcp/custom-proxy.js";
import { handleCustomOAuth } from "./src/mcp/custom-oauth.js";
import { requireInternalUser } from "./src/security/internal-auth.js";
import {
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
  buildClientIdMetadataDocument,
} from "./src/mcp/protocol.js";

const VERSION = "0.12.1";
const ERR_PREFIX = "mcp_err:";

async function readLastOAuthError(env, userId, id) {
  if (!env?.TOKENS_KV || !userId) return null;
  try {
    const raw = await env.TOKENS_KV.get(`${ERR_PREFIX}${userId}:${id}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

async function resolveConnectorState(env, userId, item) {
  const cfg = CONNECTORS[item.id] || {};
  const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  const hasApiKey = Boolean(cfg.env?.apiKey && env[cfg.env.apiKey]);
  const hasBridge = Boolean(cfg.auth === "bridge" && cfg.bridgeUrlEnv && env[cfg.bridgeUrlEnv]);
  const needsOAuthToken = cfg.auth === "upstream-oauth" || cfg.auth === "oauth2";
  const [tok, lastError] = await Promise.all([
    (needsOAuthToken && userId && secret) ? loadTokens(env, item.id, userId, secret).catch(() => null) : null,
    userId ? readLastOAuthError(env, userId, item.id) : null
  ]);
  let hasUserApiKey = false;
  if ((cfg.auth === "api-key" || cfg.env?.apiKey || cfg.mcpUrl) && userId && secret && (env?.OAUTH_CODES || env?.TOKENS_KV)) {
    const credential = await loadTokens(env, `connector-creds:${item.id}`, userId, secret).catch(() => null);
    hasUserApiKey = Boolean(credential?.apiKey);
  }
  const hasOAuth = Boolean(tok?.access_token);
  const expired = Boolean(tok?.expires_at && Number(tok.expires_at) <= Date.now() && !tok?.refresh_token);
  const refreshPending = isTokenRefreshDue(tok, Date.now(), 10 * 60 * 1000);
  const isOpen = cfg.auth === "open";
  const connected = isOpen || (hasOAuth && !expired) || hasApiKey || hasUserApiKey;
  const connectionSource = isOpen ? "open" : ((hasOAuth && !expired) ? "oauth" : ((hasApiKey || hasUserApiKey) ? "api_key" : null));
  return {
    ...item,
    connected,
    bridgeConfigured: hasBridge,
    connectionSource,
    hasOAuthToken: hasOAuth,
    hasRefreshToken: Boolean(tok?.refresh_token),
    expiresAt: tok?.expires_at || null,
    refreshPending,
    lastError: lastError || null
  };
}

function baseHeaders(requestId) {
  return {
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-request-id": requestId,
    "x-nexus-version": VERSION,
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
  };
}

function jsonHeaders(requestId) {
  return { ...baseHeaders(requestId), "content-type": "application/json" };
}

function oauthServerError(requestId, description) {
  return Response.json(
    { error: "temporarily_unavailable", error_description: description },
    { status: 503, headers: jsonHeaders(requestId) }
  );
}

function withMeta(response, requestId) {
  const headers = new Headers(response.headers);
  headers.set("x-request-id", requestId);
  headers.set("x-nexus-version", VERSION);
  if (!headers.has("mcp-protocol-version")) headers.set("mcp-protocol-version", MCP_PROTOCOL_VERSION);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export { OAuthCodeStore };

export default {
  async fetch(request, env, ctx) {
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: baseHeaders(requestId) });
      }

      if (pathname === "/") {
        return Response.json(
          {
            server: "nexus-mcp-server",
            status: "ok",
            version: VERSION,
            mcpProtocolVersion: MCP_PROTOCOL_VERSION,
            supportedProtocolVersions: MCP_SUPPORTED_VERSIONS,
            features: [
              "stateless-streamable-http-2026-07-28",
              "sep-2243-routable-headers",
              "legacy-session-handshake-fallback",
              "cimd-client-metadata",
              "rfc-9207-issuer-check",
              "paginated-deterministic-lists",
              "resources-prompts-health-primitives",
              "tool-risk-annotations",
              "prompt-injection-sanitization",
              "catalog-mcp",
              "custom-mcp-connect",
              "oauth-return-redirect",
              "live-status"
            ]
          },
          { headers: jsonHeaders(requestId) }
        );
      }

      // MCP 2026-07-28 public Client ID Metadata Document (CIMD)
      if (pathname === "/.well-known/mcp-client.json" && request.method === "GET") {
        const origin = url.origin;
        const builtinCallbacks = Object.entries(CONNECTORS)
          .filter(([, c]) => c.mcp && c.mcpUrl && c.auth === "upstream-oauth")
          .map(([id, c]) => `${origin}${c.callback || `/oauth/${id}/callback`}`);
        const doc = buildClientIdMetadataDocument(origin, [
          `${origin}/oauth/custom/callback`,
          `${origin}/oauth/callback`,
          ...builtinCallbacks,
        ]);
        return Response.json(doc, {
          status: 200,
          headers: {
            ...jsonHeaders(requestId),
            "cache-control": "public, max-age=3600",
          }
        });
      }

      if (pathname === "/connectors" && request.method === "GET") {
        const baseList = publicConnectorList(env);
        const userId = await requireInternalUser(request, env).catch(() => null);
        const connectors = userId
          ? await Promise.all(baseList.map((item) => resolveConnectorState(env, userId, item)))
          : baseList;
        if (userId) refreshDueOAuthTokensInBackground(env, userId, connectors, ctx);
        return Response.json(
          {
            server: "nexus-mcp-server",
            version: VERSION,
            mcpProtocolVersion: MCP_PROTOCOL_VERSION,
            authenticated: Boolean(userId),
            connectors,
            gatewayPrimitives: ["tools", "call", "resources", "resources/read", "prompts", "prompts/get", "health"],
            customMcp: {
              list: "GET /custom-mcp",
              add: "POST /custom-mcp",
              credentials: "POST /custom-mcp/:id/credentials",
              disconnect: "POST /custom-mcp/:id/disconnect",
              remove: "DELETE /custom-mcp/:id",
              use: "POST /mcp/custom/:id",
              gateway: "POST /gateway/custom/:id/{tools,call,resources,resources/read,prompts,prompts/get,health}"
            }
          },
          { headers: jsonHeaders(requestId) }
        );
      }

      const disconnectMatch = pathname.match(/^\/connectors\/([a-zA-Z0-9_:-]+)\/disconnect$/);
      if (disconnectMatch && request.method === "POST") {
        const userId = await requireInternalUser(request, env);
        if (!userId) {
          return Response.json({ error: "Unauthorized" }, { status: 401, headers: jsonHeaders(requestId) });
        }
        const id = disconnectMatch[1];
        await deleteTokens(env, id, userId).catch(() => {});
        await deleteTokens(env, `connector-creds:${id}`, userId).catch(() => {});
        if (env?.TOKENS_KV) await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:${id}`).catch(() => {});
        return Response.json({ ok: true, id, disconnected: true }, { headers: jsonHeaders(requestId) });
      }

      const credentialMatch = pathname.match(/^\/connectors\/([a-zA-Z0-9_:-]+)\/credentials$/);
      if (credentialMatch && request.method === "POST") {
        const userId = await requireInternalUser(request, env);
        if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: jsonHeaders(requestId) });
        const id = credentialMatch[1];
        const cfg = CONNECTORS[id];
        if (!cfg || (cfg.auth !== "api-key" && cfg.auth !== "upstream-oauth" && !cfg.mcpUrl)) {
          return Response.json({ error: "This connector does not accept a user API key or Bearer token" }, { status: 400, headers: jsonHeaders(requestId) });
        }
        let body;
        try { body = await request.json(); }
        catch { return Response.json({ error: "Invalid JSON" }, { status: 400, headers: jsonHeaders(requestId) }); }
        const apiKey = String(body?.apiKey || body?.value || body?.credential?.apiKey || "").trim();
        if (!apiKey || /[\r\n\0]/.test(apiKey)) {
          return Response.json({ error: "A valid API key is required" }, { status: 400, headers: jsonHeaders(requestId) });
        }
        const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
        if (!secret) return Response.json({ error: "Credential encryption is not configured" }, { status: 503, headers: jsonHeaders(requestId) });
        await saveTokens(env, `connector-creds:${id}`, { apiKey }, userId, secret);
        await env.TOKENS_KV?.delete(`${ERR_PREFIX}${userId}:${id}`).catch?.(() => {});
        return Response.json({ ok: true, id, connected: true, connectionSource: "api_key" }, { headers: jsonHeaders(requestId) });
      }

      const statusMatch = pathname.match(/^\/connectors\/([a-zA-Z0-9_:-]+)\/status$/);
      if (statusMatch && request.method === "GET") {
        const userId = await requireInternalUser(request, env);
        if (!userId) {
          return Response.json({ error: "Unauthorized" }, { status: 401, headers: jsonHeaders(requestId) });
        }
        const id = statusMatch[1];
        const base = publicConnectorList(env).find((c) => c.id === id) || { id, auth: "oauth" };
        const state = await resolveConnectorState(env, userId, base);
        return Response.json(
          {
            ok: true,
            id,
            connected: state.connected,
            refreshPending: state.refreshPending,
            connectionSource: state.connectionSource,
            hasOAuthToken: state.hasOAuthToken,
            hasRefreshToken: state.hasRefreshToken,
            expiresAt: state.expiresAt,
            lastError: state.lastError
          },
          { headers: jsonHeaders(requestId) }
        );
      }

      if (pathname === "/custom-mcp" || pathname.startsWith("/custom-mcp/")) {
        const userId = await requireInternalUser(request, env);
        if (!userId) {
          return Response.json(
            { error: "Unauthorized", message: "X-Nexus-User-Id + X-Nexus-Signature required" },
            { status: 401, headers: jsonHeaders(requestId) }
          );
        }
        const response = await handleCustomConnectorApi(request, env, userId);
        return withMeta(response, requestId);
      }

      // Custom MCP full 2026-07-28 gateway endpoints
      const customGwMatch = pathname.match(/^\/gateway\/custom\/([a-zA-Z0-9_-]+)\/(tools|call|resources\/read|resources|prompts\/get|prompts|health)$/);
      if (customGwMatch && request.method === "POST") {
        const userId = await requireInternalUser(request, env);
        if (!userId) {
          return Response.json({ error: "Unauthorized" }, { status: 401, headers: jsonHeaders(requestId) });
        }
        const response = await customMcpGatewayRpc(request, env, userId, customGwMatch[1], customGwMatch[2]);
        return withMeta(response, requestId);
      }

      const customMcpMatch = pathname.match(/^\/mcp\/custom\/([a-zA-Z0-9_-]+)$/);
      if (customMcpMatch) {
        const userId = await requireInternalUser(request, env);
        if (!userId) {
          return Response.json(
            { error: "Unauthorized" },
            { status: 401, headers: jsonHeaders(requestId) }
          );
        }
        const response = await proxyCustomMcp(request, env, userId, customMcpMatch[1]);
        return withMeta(response, requestId);
      }

      if (
        [
          "/.well-known/oauth-authorization-server",
          "/.well-known/oauth-authorization-server/oauth",
          "/.well-known/openid-configuration/oauth",
          "/oauth/.well-known/openid-configuration"
        ].includes(pathname) &&
        request.method === "GET"
      ) {
        const response = oauthAuthorizationServerMetadata(request);
        return withMeta(response, requestId);
      }

      if (pathname === "/oauth/authorize") {
        try {
          const response = await handleMcpAuthorize(request, env);
          return withMeta(response, requestId);
        } catch {
          return oauthServerError(requestId, "OAuth authorization is temporarily unavailable");
        }
      }

      if (pathname === "/oauth/token") {
        try {
          const response = await handleMcpToken(request, env);
          return withMeta(response, requestId);
        } catch {
          return oauthServerError(requestId, "OAuth token service is temporarily unavailable");
        }
      }

      const customOAuthResponse = await handleCustomOAuth(request, env, pathname);
      if (customOAuthResponse) return withMeta(customOAuthResponse, requestId);

      const metadataMatch = pathname.match(
        /^\/\.well-known\/oauth-protected-resource\/mcp\/([a-zA-Z0-9_-]+)$/
      );
      if (metadataMatch && request.method === "GET") {
        if (!publicConnectorList().some((item) => item.id === metadataMatch[1])) {
          return new Response("Not Found", { status: 404, headers: baseHeaders(requestId) });
        }
        const response = oauthProtectedResourceMetadata(request, metadataMatch[1]);
        return withMeta(response, requestId);
      }

      const tokenSync = pathname.match(/^\/internal\/mcp-token\/([a-zA-Z0-9_-]+)$/);
      if (tokenSync) {
        const response = await handleMcpTokenSync(request, env);
        return withMeta(response, requestId);
      }

      const oauthResponse = await handleOAuth(request, env, pathname);
      if (oauthResponse) return withMeta(oauthResponse, requestId);

      const realMcpMatch = pathname.match(/^\/mcp\/([a-zA-Z0-9_-]+)$/);
      if (realMcpMatch) {
        if (realMcpMatch[1] === "custom") {
          return new Response("Not Found", { status: 404, headers: baseHeaders(requestId) });
        }
        const response = await handleRealMcp(request, env, realMcpMatch[1]);
        return withMeta(response, requestId);
      }

      const gwMatch = pathname.match(/^\/gateway\/([a-zA-Z0-9_-]+)\/(tools|call|resources\/read|resources|prompts\/get|prompts|health)$/);
      if (gwMatch && request.method === "POST") {
        const provider = gwMatch[1];
        const op = gwMatch[2];
        let response;
        if (op === "tools") response = await mcpToolsList(request, env, provider);
        else if (op === "call") response = await mcpToolCall(request, env, provider);
        else if (op === "resources") response = await mcpResourcesList(request, env, provider);
        else if (op === "resources/read") response = await mcpResourceRead(request, env, provider);
        else if (op === "prompts") response = await mcpPromptsList(request, env, provider);
        else if (op === "prompts/get") response = await mcpPromptGet(request, env, provider);
        else if (op === "health") response = await mcpHealthCheck(request, env, provider);
        if (response) return withMeta(response, requestId);
      }

      return new Response("Not Found", { status: 404, headers: baseHeaders(requestId) });
    } catch (err) {
      console.error("Worker fetch error:", err);
      return Response.json(
        { error: "Internal server error", requestId },
        { status: 500, headers: jsonHeaders(requestId) }
      );
    }
  }
};
