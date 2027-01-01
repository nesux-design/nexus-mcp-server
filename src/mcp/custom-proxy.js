import { getCustomConnector, loadCustomCreds } from "./custom-connectors.js";
import { loadTokens } from "../oauth/store.js";
import { getOAuthAccessToken } from "../oauth/token-refresh.js";
import {
  MCP_PROTOCOL_VERSION,
  buildMcpHeaders,
  enrichAndSortTools,
  sortResources,
  sortPrompts,
  normalizeMcpToolResult,
} from "./protocol.js";
import { executeDualEraMcpRpc, executePaginatedList } from "./proxy.js";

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

function filteredHeaders(request) {
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  for (const name of [
    "x-nexus-user-id",
    "x-nexus-user-exp",
    "x-nexus-signature",
    "x-nexus-mcp-access-token",
    "x-nexus-mcp-refresh-token",
    "cookie",
  ]) {
    headers.delete(name);
  }
  return headers;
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

async function fetchWithTimeout(url, init, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "manual" });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveCustomAuthHeaders(env, userId, connectorId, headers) {
  const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  let storedToken = null;
  if (!headers.has("authorization")) {
    storedToken = await loadTokens(env, `custom:${connectorId}`, userId, secret).catch(() => null);
    if (storedToken?.access_token) {
      const accessToken = await getOAuthAccessToken(env, `custom:${connectorId}`, userId);
      storedToken = await loadTokens(env, `custom:${connectorId}`, userId, secret).catch(() => storedToken);
      if (accessToken) headers.set("authorization", `${storedToken?.token_type || "Bearer"} ${accessToken}`);
    } else {
      const creds = await loadCustomCreds(env, userId, connectorId).catch(() => null);
      if (creds?.type === "oauth_client") {
        // Static OAuth client credentials are only used during OAuth authorization/token exchange.
      } else if (creds?.type === "headers" && creds.headers && typeof creds.headers === "object") {
        for (const [hk, hv] of Object.entries(creds.headers)) {
          if (hk && hv) headers.set(hk, String(hv));
        }
      } else if (creds?.type === "bearer" && creds.value) {
        headers.set("authorization", creds.value);
      } else if (creds?.type === "api_key" && creds.value) {
        headers.set(creds.headerName || "Authorization", creds.value);
      } else if (creds?.type === "header" && creds.headerName && creds.value) {
        headers.set(creds.headerName, creds.value);
      }
    }
  }
  return { storedToken, secret };
}

async function sendCustomUpstream(env, userId, connectorId, method, body, extraHeaders = {}, baseHeaders = null) {
  const connector = await getCustomConnector(env, userId, connectorId);
  if (!connector?.url) {
    return { response: Response.json({ error: "Custom MCP connector not found" }, { status: 404 }), userId };
  }
  const headers = baseHeaders ? new Headers(baseHeaders) : new Headers();
  const { storedToken, secret } = await resolveCustomAuthHeaders(env, userId, connectorId, headers);
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    if (v != null && v !== "") headers.set(k, String(v));
  }
  if (body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream");

  try {
    let upstream = await fetchWithTimeout(connector.url, {
      method,
      headers,
      body: ["GET", "HEAD", "DELETE"].includes(method) ? undefined : body,
    });
    if (upstream.status >= 300 && upstream.status < 400) {
      return {
        response: Response.json({ error: "Upstream custom MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } }),
        userId,
      };
    }

    // Silent OAuth refresh + single retry on 401 for custom OAuth MCP connectors
    if (upstream.status === 401 && storedToken?.refresh_token && (storedToken.token_endpoint || connector.tokenEndpoint)) {
      try {
        const accessToken = await getOAuthAccessToken(env, `custom:${connectorId}`, userId, { forceRefresh: true });
        if (accessToken) {
          const refreshed = await loadTokens(env, `custom:${connectorId}`, userId, secret).catch(() => storedToken);
          headers.set("authorization", `${refreshed?.token_type || "Bearer"} ${accessToken}`);
          upstream = await fetchWithTimeout(connector.url, {
            method,
            headers,
            body: ["GET", "HEAD", "DELETE"].includes(method) ? undefined : body,
          });
          if (upstream.status >= 300 && upstream.status < 400) {
            return {
              response: Response.json({ error: "Upstream custom MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } }),
              userId,
            };
          }
        }
      } catch (refreshErr) {
        console.error("Custom MCP OAuth refresh failed", connectorId, refreshErr?.message);
      }
    }

    if (upstream.status === 401 && connector.authMode === "oauth") {
      return {
        response: Response.json(
          {
            error: "provider_authorization_required",
            connectorId,
            oauthStartPath: `/oauth/custom/${connectorId}/start`,
            message: "Custom MCP requires OAuth authorization. Click Connect OAuth to sign in.",
          },
          { status: 401, headers: { "cache-control": "no-store" } }
        ),
        userId,
        connector,
      };
    }

    const outHeaders = new Headers();
    for (const [k, v] of upstream.headers) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders.set(k, v);
    }
    outHeaders.set("cache-control", "no-store");
    outHeaders.set("x-content-type-options", "nosniff");
    return {
      response: new Response(upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: outHeaders,
      }),
      userId,
      connector,
    };
  } catch (e) {
    if (e?.name === "AbortError") {
      return { response: Response.json({ error: "Upstream custom MCP request timed out" }, { status: 504 }), userId };
    }
    return {
      response: Response.json(
        { error: "Upstream custom MCP request failed", message: e?.message || String(e) },
        { status: 502 }
      ),
      userId,
    };
  }
}

export async function proxyCustomMcp(request, env, userId, connectorId) {
  const headers = filteredHeaders(request);
  const method = request.method;
  const body = ["GET", "HEAD", "DELETE"].includes(method) ? undefined : await request.arrayBuffer();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  // Inject SEP-2243 MCP 2026-07-28 headers automatically on JSON-RPC POSTs when missing
  let extra = {};
  if (method === "POST" && body && contentType?.includes("application/json")) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body));
      if (parsed?.method && !headers.has("mcp-method")) {
        extra = buildMcpHeaders({
          method: parsed.method,
          params: parsed.params,
          protocolVersion: headers.get("mcp-protocol-version") || MCP_PROTOCOL_VERSION,
          sessionId: headers.get("mcp-session-id") || null,
        });
      }
    } catch {}
  }

  const out = await sendCustomUpstream(env, userId, connectorId, method, body, extra, headers);
  return out.response;
}

/**
 * Full MCP 2026-07-28 gateway handler for user-added Custom MCP connectors:
 * op = "tools" | "call" | "resources" | "resources/read" | "prompts" | "prompts/get" | "health"
 */
export async function customMcpGatewayRpc(request, env, userId, connectorId, op) {
  const connector = await getCustomConnector(env, userId, connectorId);
  if (!connector?.url) return Response.json({ error: "Custom MCP connector not found" }, { status: 404, headers: jsonRpcHeaders() });

  let body = {};
  try { body = (await request.json()) || {}; } catch {}

  const sender = (method, payloadBody, extraHeaders) =>
    sendCustomUpstream(env, userId, connectorId, method, payloadBody, extraHeaders);

  if (op === "tools") {
    const out = await executePaginatedList(sender, "tools/list", "tools", body.cursor || null);
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP tools/list failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    const tools = enrichAndSortTools(out.items);
    return Response.json(
      {
        jsonrpc: "2.0",
        id: out.payload?.id || null,
        result: { tools },
        tools,
        protocolVersion: out.protocolVersion,
        transport: out.transport,
        latencyMs: out.latencyMs,
        pages: out.pages,
        truncated: out.truncated,
      },
      { status: 200, headers: jsonRpcHeaders() }
    );
  }

  if (op === "call") {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 512) return Response.json({ error: "Tool name is required" }, { status: 400, headers: jsonRpcHeaders() });
    const rpcObj = { jsonrpc: "2.0", id: body.id || crypto.randomUUID(), method: "tools/call", params: { name, arguments: body.arguments && typeof body.arguments === "object" ? body.arguments : {} } };
    const out = await executeDualEraMcpRpc(sender, rpcObj, { closeSession: true });
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP tools/call failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    const normalized = normalizeMcpToolResult(out.payload?.result ?? out.payload);
    return Response.json(
      { ...out.payload, normalized, isError: normalized.isError, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs },
      { status: 200, headers: jsonRpcHeaders() }
    );
  }

  if (op === "resources") {
    const out = await executePaginatedList(sender, "resources/list", "resources", body.cursor || null);
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP resources/list failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    const resources = sortResources(out.items);
    return Response.json(
      { jsonrpc: "2.0", id: out.payload?.id || null, result: { resources }, resources, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs },
      { status: 200, headers: jsonRpcHeaders() }
    );
  }

  if (op === "resources/read") {
    const uri = typeof body?.uri === "string" ? body.uri.trim() : "";
    if (!uri || uri.length > 2048) return Response.json({ error: "Resource uri is required" }, { status: 400, headers: jsonRpcHeaders() });
    const out = await executeDualEraMcpRpc(sender, { jsonrpc: "2.0", id: body.id || crypto.randomUUID(), method: "resources/read", params: { uri } }, { closeSession: true });
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP resources/read failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    return Response.json({ ...out.payload, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs }, { status: 200, headers: jsonRpcHeaders() });
  }

  if (op === "prompts") {
    const out = await executePaginatedList(sender, "prompts/list", "prompts", body.cursor || null);
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP prompts/list failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    const prompts = sortPrompts(out.items);
    return Response.json(
      { jsonrpc: "2.0", id: out.payload?.id || null, result: { prompts }, prompts, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs },
      { status: 200, headers: jsonRpcHeaders() }
    );
  }

  if (op === "prompts/get") {
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 512) return Response.json({ error: "Prompt name is required" }, { status: 400, headers: jsonRpcHeaders() });
    const out = await executeDualEraMcpRpc(
      sender,
      { jsonrpc: "2.0", id: body.id || crypto.randomUUID(), method: "prompts/get", params: { name, ...(body.arguments && typeof body.arguments === "object" ? { arguments: body.arguments } : {}) } },
      { closeSession: true }
    );
    if (!out.response.ok) return Response.json(out.payload || { error: "Custom MCP prompts/get failed" }, { status: out.response.status, headers: jsonRpcHeaders() });
    return Response.json({ ...out.payload, protocolVersion: out.protocolVersion, transport: out.transport, latencyMs: out.latencyMs }, { status: 200, headers: jsonRpcHeaders() });
  }

  if (op === "health") {
    const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
    const tok = secret ? await loadTokens(env, `custom:${connectorId}`, userId, secret).catch(() => null) : null;
    const t0 = Date.now();
    const out = await executeDualEraMcpRpc(sender, { jsonrpc: "2.0", id: crypto.randomUUID(), method: "ping", params: {} }, { closeSession: true });
    const healthy = out.response.ok && !out.payload?.error;
    return Response.json(
      {
        ok: true,
        connectorId,
        healthy,
        status: out.response.status,
        protocolVersion: out.protocolVersion,
        transport: out.transport,
        latencyMs: Date.now() - t0,
        capabilities: out.capabilities || null,
        serverInfo: out.serverInfo || null,
        tokenStatus: {
          hasOAuthToken: Boolean(tok?.access_token),
          hasRefreshToken: Boolean(tok?.refresh_token),
          expiresAt: tok?.expires_at || null,
          isExpired: Boolean(tok?.expires_at && Number(tok.expires_at) <= Date.now()),
        },
        error: healthy ? null : (out.payload?.error?.message || out.payload?.error || `HTTP ${out.response.status}`),
      },
      { status: 200, headers: jsonRpcHeaders() }
    );
  }

  return Response.json({ error: "Unknown gateway operation" }, { status: 404, headers: jsonRpcHeaders() });
}
