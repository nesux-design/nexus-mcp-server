export { getOAuthAccessToken } from "../oauth/token-refresh.js";
import { CONNECTORS } from "../../config/connectors.js";
import { loadTokens } from "../oauth/store.js";
import { requireInternalUser } from "../security/internal-auth.js";
import { getOAuthAccessToken } from "../oauth/token-refresh.js";
import {
  MCP_PROTOCOL_VERSION,
  MCP_LEGACY_PROTOCOL_VERSION,
  MAX_PAGINATION_PAGES,
  MAX_LIST_ITEMS,
  buildMcpHeaders,
  attachRequestMeta,
  enrichAndSortTools,
  sortResources,
  sortPrompts,
  normalizeMcpToolResult,
  needsMcpSessionInit,
  parseMcpPayload,
} from "./protocol.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);
const TOOLS_CACHE_TTL_MS = 120_000;
const MAX_CACHE_ENTRIES = 120;
const toolsMemoryCache = new Map();

function toolsCacheKey(userId, provider) {
  return `${userId}\u0000${provider}`;
}

function getCachedTools(userId, provider) {
  const key = toolsCacheKey(userId, provider);
  const entry = toolsMemoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    toolsMemoryCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCachedTools(userId, provider, value) {
  if (!userId || !provider) return;
  if (toolsMemoryCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = toolsMemoryCache.keys().next().value;
    if (oldest) toolsMemoryCache.delete(oldest);
  }
  toolsMemoryCache.set(toolsCacheKey(userId, provider), {
    exp: Date.now() + TOOLS_CACHE_TTL_MS,
    value,
  });
}

export function invalidateToolsCache(userId, provider) {
  if (userId && provider) toolsMemoryCache.delete(toolsCacheKey(userId, provider));
}

function projectScopedUrl(connector, env, requestUrl, useApiKeyEndpoint = false) {
  const base = new URL(useApiKeyEndpoint && connector.apiKeyMcpUrl ? connector.apiKeyMcpUrl : connector.mcpUrl);
  if (connector.projectRefEnv && env[connector.projectRefEnv]) base.searchParams.set("project_ref", env[connector.projectRefEnv]);
  const requestedReadOnly = new URL(requestUrl).searchParams.get("read_only");
  if (requestedReadOnly === "true" && connector.readOnlySupported) base.searchParams.set("read_only", "true");
  return base;
}

function filteredHeaders(request) {
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  for (const name of [
    "authorization",
    "cookie",
    "x-nexus-user-id",
    "x-nexus-user-exp",
    "x-nexus-signature",
    "x-nexus-mcp-access-token",
    "x-nexus-mcp-refresh-token",
  ]) {
    headers.delete(name);
  }
  return headers;
}

function responseHeaders(source) {
  const headers = new Headers();
  for (const [name, value] of source) if (!HOP_BY_HOP.has(name.toLowerCase())) headers.set(name, value);
  headers.set("x-content-type-options", "nosniff");
  headers.set("cache-control", "no-store");
  return headers;
}

function oauthRequired(provider, connector) {
  return Response.json(
    {
      error: "provider_authorization_required",
      provider,
      authorization: `/oauth/${provider}/start`,
      location_hint: `Open GET /oauth/${provider}/start with X-Nexus-User-Id + X-Nexus-Signature to receive 302 Location (official MCP consent page).`,
      upstreamMcp: connector.mcpUrl,
      mode: connector.auth,
      message: "No authorized provider token is stored for this NEXUS user. Complete OAuth via /oauth/" + provider + "/start",
    },
    { status: 401, headers: { "cache-control": "no-store" } }
  );
}

function buildUpstreamHeaders(request, connector, env, provider, accessToken, extraHeaders = null, userApiKey = null) {
  const headers = filteredHeaders(request);
  const serverApiKey = connector.env?.apiKey && !["tinyfish", "youcom"].includes(provider)
    ? env[connector.env.apiKey]
    : null;
  const apiKey = userApiKey || serverApiKey;

  if (connector.auth === "open") {
    // Public zero-auth remote MCP server — pass optional API key if user/server provided one.
    if (apiKey && connector.userApiKeyHeader) {
      headers.set(connector.userApiKeyHeader, `${connector.userApiKeyPrefix || ""}${apiKey}`);
    }
  } else if (connector.auth === "api-key" || ((connector.env?.apiKey || userApiKey) && apiKey)) {
    if (apiKey) {
      const headerName = connector.userApiKeyHeader || "Authorization";
      const prefix = connector.userApiKeyHeader
        ? (connector.userApiKeyPrefix || "")
        : (connector.userApiKeyPrefix || "Bearer ");
      headers.set(headerName, `${prefix}${apiKey}`);
    } else if (connector.auth === "api-key" && provider !== "tinyfishApi") {
      return null;
    }
  } else if (provider === "googleDeveloperKnowledge") {
    throw new Error("Google Developer Knowledge API key is not configured");
  } else if (provider === "youcom" && env.YOU_API_KEY) {
    headers.set("authorization", `Bearer ${env.YOU_API_KEY}`);
  } else if (connector.auth === "upstream-oauth" || connector.auth === "oauth2" || connector.auth === "provider-approved-oauth") {
    if (!accessToken) return null;
    headers.set("authorization", `Bearer ${accessToken}`);
  }

  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v != null && v !== "") headers.set(k, String(v));
    }
  }

  return headers;
}

async function fetchUpstreamMcp(
  request,
  env,
  provider,
  body,
  method = request.method,
  contentType = null,
  authenticatedUserId = null,
  extraHeaders = null
) {
  const connector = CONNECTORS[provider];
  if (connector?.oauthClientPolicy === "approved-only") {
    return {
      response: Response.json(
        {
          error: "provider_client_approval_required",
          provider,
          message:
            "This MCP provider only accepts approved OAuth clients. Nexus cannot complete generic OAuth/DCR until the provider approves the Nexus client.",
        },
        { status: 501, headers: { "cache-control": "no-store" } }
      ),
      userId: null,
    };
  }
  if (!connector?.mcp || !connector.mcpUrl) {
    return {
      response: Response.json({ error: "Connector is not an implemented remote MCP provider" }, { status: 404 }),
      userId: null,
    };
  }

  const userId = authenticatedUserId || (await requireInternalUser(request, env));
  if (!userId) {
    return {
      response: Response.json({ error: "Unauthorized" }, { status: 401, headers: { "cache-control": "no-store" } }),
      userId: null,
    };
  }

  let userApiKey = null;
  if ((connector.auth === "api-key" || connector.env?.apiKey || connector.mcpUrl) && userId) {
    const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
    if (secret && (env?.OAUTH_CODES || env?.TOKENS_KV)) {
      const credential = await loadTokens(env, `connector-creds:${provider}`, userId, secret).catch(() => null);
      userApiKey = typeof credential?.apiKey === "string" ? credential.apiKey : null;
    }
  }

  const serverApiKey = connector.env?.apiKey && !["tinyfish", "youcom"].includes(provider)
    ? env[connector.env.apiKey]
    : null;
  const hasConnectorApiKey = Boolean(userApiKey || serverApiKey);
  const target = projectScopedUrl(connector, env, request.url, hasConnectorApiKey);
  const hasProviderApiKey = provider === "youcom" && Boolean(env.YOU_API_KEY);
  const needsOauth = !hasProviderApiKey && !hasConnectorApiKey && (connector.auth === "oauth2" || connector.auth === "upstream-oauth");
  let accessToken = needsOauth ? await getOAuthAccessToken(env, provider, userId) : null;

  if (connector.auth === "api-key") {
    if (!userApiKey && !serverApiKey) {
      return {
        response: Response.json({
          error: "provider_api_key_required",
          provider,
          message: `Add the ${provider} API key in NEXUS Apps & Connectors.`,
          upstreamMcp: connector.mcpUrl
        }, { status: 401, headers: { "cache-control": "no-store" } }),
        userId
      };
    }
  }

  const headers = buildUpstreamHeaders(request, connector, env, provider, accessToken, extraHeaders, userApiKey);
  if (!headers) return { response: oauthRequired(provider, connector), userId };

  if (contentType) headers.set("content-type", contentType);

  async function doFetch(hdrs) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      return await fetch(target.toString(), {
        method,
        headers: hdrs,
        body: ["GET", "HEAD", "DELETE"].includes(method) ? undefined : body,
        signal: controller.signal,
        redirect: "manual",
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  try {
    let response = await doFetch(headers);
    if (response.status >= 300 && response.status < 400) {
      return {
        response: Response.json({ error: "Upstream MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } }),
        userId,
      };
    }
    if (needsOauth && response.status === 401) {
      const renewed = await getOAuthAccessToken(env, provider, userId, { forceRefresh: true });
      if (renewed && renewed !== accessToken) {
        const hdrs2 = buildUpstreamHeaders(request, connector, env, provider, renewed, extraHeaders, userApiKey);
        if (hdrs2) {
          if (contentType) hdrs2.set("content-type", contentType);
          response = await doFetch(hdrs2);
          if (response.status >= 300 && response.status < 400) {
            return {
              response: Response.json({ error: "Upstream MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } }),
              userId,
            };
          }
        }
      } else if (!renewed) {
        return { response: oauthRequired(provider, connector), userId };
      }
    }
    return {
      response: new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: responseHeaders(response.headers),
      }),
      userId,
    };
  } catch (error) {
    if (error?.name === "AbortError") {
      return { response: Response.json({ error: "Upstream MCP request timed out" }, { status: 504 }), userId };
    }
    return {
      response: Response.json(
        { error: "Upstream MCP request failed", detail: String(error?.message || "network_error").slice(0, 200) },
        { status: 502 }
      ),
      userId,
    };
  }
}

export async function proxyRemoteMcp(request, env, provider, authenticatedUserId = null) {
  const body = ["GET", "HEAD", "DELETE"].includes(request.method) ? null : await request.arrayBuffer();
  const contentType = request.headers.get("content-type");
  const { response } = await fetchUpstreamMcp(request, env, provider, body, request.method, contentType, authenticatedUserId);
  return response;
}

function jsonRpcHeaders(extra = {}) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "cache-control": "no-store",
    "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    ...extra,
  };
}

export { parseMcpPayload as parseMcpResponse };

/**
 * Dual-era MCP runner:
 * 1) Sends stateless MCP 2026-07-28 POST with SEP-2243 headers (`Mcp-Method`, `Mcp-Name`, `MCP-Protocol-Version`) and `_meta`.
 * 2) If server rejects stateless request (legacy 2025-* server needing session handshake), automatically executes
 *    `initialize` -> `notifications/initialized` -> retry RPC with `Mcp-Session-Id` + negotiated version.
 * 3) Optionally closes temporary stateful session via `DELETE` when requested.
 */
export async function executeDualEraMcpRpc(sendFn, rpcObj, { closeSession = false } = {}) {
  const t0 = Date.now();
  const modernRpc = attachRequestMeta(rpcObj, {
    protocolVersion: MCP_PROTOCOL_VERSION,
    clientName: "nexus-mcp-server",
    clientVersion: "0.12.0",
  });
  const modernHeaders = buildMcpHeaders({
    method: modernRpc.method,
    params: modernRpc.params,
    protocolVersion: MCP_PROTOCOL_VERSION,
  });

  const first = await sendFn("POST", JSON.stringify(modernRpc), modernHeaders);
  const firstPayload = await parseMcpPayload(first.response, modernRpc.id);

  if (
    (first.response.ok && !firstPayload?.error) ||
    first.response.status === 401 ||
    first.response.status === 501 ||
    !needsMcpSessionInit(first.response.status, firstPayload)
  ) {
    return {
      response: first.response,
      payload: firstPayload,
      userId: first.userId,
      protocolVersion: first.response.headers.get("mcp-protocol-version") || MCP_PROTOCOL_VERSION,
      transport: "stateless-2026",
      latencyMs: Date.now() - t0,
    };
  }

  // Legacy 2025-* stateful Streamable HTTP fallback
  const initRpc = {
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "initialize",
    params: {
      protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "nexus-mcp-server", version: "0.12.0" },
    },
  };
  const initHeaders = buildMcpHeaders({
    method: "initialize",
    protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
  });
  const initRes = await sendFn("POST", JSON.stringify(initRpc), initHeaders);
  if (!initRes.response.ok) {
    return {
      response: first.response,
      payload: firstPayload,
      userId: first.userId,
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: "stateless-2026",
      latencyMs: Date.now() - t0,
    };
  }
  const sessionId = initRes.response.headers.get("mcp-session-id") || null;
  const initPayload = await parseMcpPayload(initRes.response, initRpc.id);
  if (initPayload?.error) {
    return {
      response: initRes.response,
      payload: initPayload,
      userId: initRes.userId,
      protocolVersion: MCP_LEGACY_PROTOCOL_VERSION,
      transport: "session-fallback",
      latencyMs: Date.now() - t0,
    };
  }
  const negotiatedVersion = initPayload?.result?.protocolVersion || MCP_LEGACY_PROTOCOL_VERSION;
  const notifyHeaders = buildMcpHeaders({
    method: "notifications/initialized",
    protocolVersion: negotiatedVersion,
    sessionId,
  });
  await sendFn("POST", JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), notifyHeaders).catch(() => null);

  const retryHeaders = buildMcpHeaders({
    method: rpcObj.method,
    params: rpcObj.params,
    protocolVersion: negotiatedVersion,
    sessionId,
  });
  const retryRes = await sendFn("POST", JSON.stringify(rpcObj), retryHeaders);
  const retryPayload = await parseMcpPayload(retryRes.response, rpcObj.id);

  if (closeSession && sessionId) {
    sendFn("DELETE", undefined, buildMcpHeaders({ protocolVersion: negotiatedVersion, sessionId })).catch(() => null);
  }

  return {
    response: retryRes.response,
    payload: retryPayload,
    userId: retryRes.userId || initRes.userId,
    protocolVersion: negotiatedVersion,
    capabilities: initPayload?.result?.capabilities || null,
    serverInfo: initPayload?.result?.serverInfo || null,
    transport: "session-fallback",
    latencyMs: Date.now() - t0,
  };
}

/** Execute paginated list RPC (`tools/list`, `resources/list`, `prompts/list`) following `nextCursor`. */
export async function executePaginatedList(sendFn, method, listKey, initialCursor = null) {
  const collected = [];
  const seenCursors = new Set();
  let cursor = initialCursor || null;
  let lastMeta = { protocolVersion: MCP_PROTOCOL_VERSION, transport: "stateless-2026", latencyMs: 0 };
  let pages = 0;

  while (pages < MAX_PAGINATION_PAGES && collected.length < MAX_LIST_ITEMS) {
    pages++;
    const params = cursor ? { cursor } : {};
    const rpcObj = { jsonrpc: "2.0", id: crypto.randomUUID(), method, params };
    const out = await executeDualEraMcpRpc(sendFn, rpcObj, { closeSession: true });
    lastMeta = out;
    if (!out.response.ok || out.payload?.error) {
      if (pages === 1) return { ...out, items: [], truncated: false, pages };
      break;
    }
    const items = out.payload?.result?.[listKey] || out.payload?.[listKey] || [];
    if (Array.isArray(items)) collected.push(...items);
    const nextCursor = out.payload?.result?.nextCursor || null;
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    ...lastMeta,
    items: collected.slice(0, MAX_LIST_ITEMS),
    truncated: collected.length > MAX_LIST_ITEMS || pages >= MAX_PAGINATION_PAGES,
    pages,
  };
}

function makeProviderSender(request, env, provider) {
  return (method, body, extraHeaders) =>
    fetchUpstreamMcp(
      request,
      env,
      provider,
      body,
      method,
      body !== undefined ? "application/json" : null,
      null,
      extraHeaders
    );
}

export async function mcpToolsList(request, env, provider) {
  let reqBody = {};
  try { reqBody = (await request.json()) || {}; } catch {}
  const userId = await requireInternalUser(request, env);
  const refresh = reqBody.refresh === true;
  if (userId && !refresh && !reqBody.cursor) {
    const cached = getCachedTools(userId, provider);
    if (cached) {
      return Response.json(cached, {
        status: 200,
        headers: jsonRpcHeaders({ "x-mcp-cache": "HIT" }),
      });
    }
  }

  const out = await executePaginatedList(makeProviderSender(request, env, provider), "tools/list", "tools", reqBody.cursor || null);
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP tools/list failed" }, {
      status: out.response.status,
      headers: jsonRpcHeaders(),
    });
  }
  const tools = enrichAndSortTools(out.items);
  const payload = {
    jsonrpc: "2.0",
    id: out.payload?.id || null,
    result: { tools },
    tools,
    protocolVersion: out.protocolVersion,
    transport: out.transport,
    latencyMs: out.latencyMs,
    pages: out.pages,
    truncated: out.truncated,
  };
  if (userId && !reqBody.cursor && !out.payload?.error) {
    setCachedTools(userId, provider, payload);
  }
  return Response.json(payload, { status: 200, headers: jsonRpcHeaders({ "x-mcp-cache": "MISS" }) });
}

export async function mcpToolCall(request, env, provider) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 512) return Response.json({ error: "Tool name is required" }, { status: 400 });
  const rpcObj = {
    jsonrpc: "2.0",
    id: body.id || crypto.randomUUID(),
    method: "tools/call",
    params: { name, arguments: body.arguments && typeof body.arguments === "object" ? body.arguments : {} },
  };
  const out = await executeDualEraMcpRpc(makeProviderSender(request, env, provider), rpcObj, { closeSession: true });
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP tools/call failed" }, {
      status: out.response.status,
      headers: jsonRpcHeaders(),
    });
  }
  const rawResult = out.payload?.result ?? out.payload;
  const normalized = normalizeMcpToolResult(rawResult);
  return Response.json(
    {
      ...out.payload,
      normalized,
      isError: normalized.isError,
      protocolVersion: out.protocolVersion,
      transport: out.transport,
      latencyMs: out.latencyMs,
    },
    { status: 200, headers: jsonRpcHeaders() }
  );
}

export async function mcpResourcesList(request, env, provider) {
  let reqBody = {};
  try { reqBody = (await request.json()) || {}; } catch {}
  const out = await executePaginatedList(makeProviderSender(request, env, provider), "resources/list", "resources", reqBody.cursor || null);
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP resources/list failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
  }
  const resources = sortResources(out.items);
  return Response.json(
    {
      jsonrpc: "2.0",
      id: out.payload?.id || null,
      result: { resources },
      resources,
      protocolVersion: out.protocolVersion,
      transport: out.transport,
      latencyMs: out.latencyMs,
    },
    { status: 200, headers: jsonRpcHeaders() }
  );
}

export async function mcpResourceRead(request, env, provider) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const uri = typeof body?.uri === "string" ? body.uri.trim() : "";
  if (!uri || uri.length > 2048) return Response.json({ error: "Resource uri is required" }, { status: 400 });
  const rpcObj = { jsonrpc: "2.0", id: body.id || crypto.randomUUID(), method: "resources/read", params: { uri } };
  const out = await executeDualEraMcpRpc(makeProviderSender(request, env, provider), rpcObj, { closeSession: true });
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP resources/read failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
  }
  return Response.json(
    { ...out.payload, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs },
    { status: 200, headers: jsonRpcHeaders() }
  );
}

export async function mcpPromptsList(request, env, provider) {
  let reqBody = {};
  try { reqBody = (await request.json()) || {}; } catch {}
  const out = await executePaginatedList(makeProviderSender(request, env, provider), "prompts/list", "prompts", reqBody.cursor || null);
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP prompts/list failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
  }
  const prompts = sortPrompts(out.items);
  return Response.json(
    {
      jsonrpc: "2.0",
      id: out.payload?.id || null,
      result: { prompts },
      prompts,
      protocolVersion: out.protocolVersion,
      transport: out.transport,
      latencyMs: out.latencyMs,
    },
    { status: 200, headers: jsonRpcHeaders() }
  );
}

export async function mcpPromptGet(request, env, provider) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name || name.length > 512) return Response.json({ error: "Prompt name is required" }, { status: 400 });
  const rpcObj = {
    jsonrpc: "2.0",
    id: body.id || crypto.randomUUID(),
    method: "prompts/get",
    params: { name, ...(body.arguments && typeof body.arguments === "object" ? { arguments: body.arguments } : {}) },
  };
  const out = await executeDualEraMcpRpc(makeProviderSender(request, env, provider), rpcObj, { closeSession: true });
  if (!out.response.ok) {
    return Response.json(out.payload || { error: "MCP prompts/get failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
  }
  return Response.json(
    { ...out.payload, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs },
    { status: 200, headers: jsonRpcHeaders() }
  );
}

export async function mcpHealthCheck(request, env, provider) {
  const userId = await requireInternalUser(request, env);
  if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401, headers: jsonRpcHeaders() });
  const connector = CONNECTORS[provider];
  if (!connector) return Response.json({ error: "Unknown provider" }, { status: 404, headers: jsonRpcHeaders() });

  const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  const tok = secret ? await loadTokens(env, provider, userId, secret).catch(() => null) : null;
  const tokenStatus = {
    hasOAuthToken: Boolean(tok?.access_token),
    hasRefreshToken: Boolean(tok?.refresh_token),
    expiresAt: tok?.expires_at || null,
    isExpired: Boolean(tok?.expires_at && Number(tok.expires_at) <= Date.now()),
  };

  const t0 = Date.now();
  const pingRpc = { jsonrpc: "2.0", id: crypto.randomUUID(), method: "ping", params: {} };
  const sender = makeProviderSender(request, env, provider);
  const pingOut = await executeDualEraMcpRpc(sender, pingRpc, { closeSession: true });
  const healthy = pingOut.response.ok && !pingOut.payload?.error;

  return Response.json(
    {
      ok: true,
      provider,
      healthy,
      status: pingOut.response.status,
      protocolVersion: pingOut.protocolVersion,
      transport: pingOut.transport,
      latencyMs: Date.now() - t0,
      capabilities: pingOut.capabilities || null,
      serverInfo: pingOut.serverInfo || null,
      tokenStatus,
      error: healthy ? null : (pingOut.payload?.error?.message || pingOut.payload?.error || `HTTP ${pingOut.response.status}`),
    },
    { status: 200, headers: jsonRpcHeaders() }
  );
}
