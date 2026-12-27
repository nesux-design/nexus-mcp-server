import { getCustomConnector, loadCustomCreds } from "./custom-connectors.js";
import { loadTokens } from "../oauth/store.js";
import { getOAuthAccessToken } from "../oauth/token-refresh.js";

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

async function fetchWithTimeout(url, init, timeoutMs = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, redirect: "manual" });
  } finally {
    clearTimeout(timer);
  }
}

export async function proxyCustomMcp(request, env, userId, connectorId) {
  const connector = await getCustomConnector(env, userId, connectorId);
  if (!connector?.url) {
    return Response.json({ error: "Custom MCP connector not found" }, { status: 404 });
  }

  const headers = filteredHeaders(request);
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
      if (creds?.type === "bearer" && creds.value) {
        headers.set("authorization", creds.value);
      } else if (creds?.type === "api_key" && creds.value) {
        headers.set(creds.headerName || "Authorization", creds.value);
      } else if (creds?.type === "header" && creds.headerName && creds.value) {
        headers.set(creds.headerName, creds.value);
      }
    }
  }

  const method = request.method;
  const body = ["GET", "HEAD"].includes(method) ? undefined : await request.arrayBuffer();
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);

  try {
    let upstream = await fetchWithTimeout(connector.url, { method, headers, body });
    if (upstream.status >= 300 && upstream.status < 400) {
      return Response.json({ error: "Upstream custom MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } });
    }

    // Silent OAuth refresh + single retry on 401 for custom OAuth MCP connectors
    if (upstream.status === 401 && storedToken?.refresh_token && (storedToken.token_endpoint || connector.tokenEndpoint)) {
      try {
        const accessToken = await getOAuthAccessToken(env, `custom:${connectorId}`, userId, { forceRefresh: true });
        if (accessToken) {
          const refreshed = await loadTokens(env, `custom:${connectorId}`, userId, secret).catch(() => storedToken);
          headers.set("authorization", `${refreshed?.token_type || "Bearer"} ${accessToken}`);
          upstream = await fetchWithTimeout(connector.url, { method, headers, body });
          if (upstream.status >= 300 && upstream.status < 400) {
            return Response.json({ error: "Upstream custom MCP redirect blocked" }, { status: 502, headers: { "cache-control": "no-store" } });
          }
        }
      } catch (refreshErr) {
        console.error("Custom MCP OAuth refresh failed", connectorId, refreshErr?.message);
      }
    }

    const outHeaders = new Headers();
    for (const [k, v] of upstream.headers) {
      if (!HOP_BY_HOP.has(k.toLowerCase())) outHeaders.set(k, v);
    }
    outHeaders.set("cache-control", "no-store");
    outHeaders.set("x-content-type-options", "nosniff");
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: outHeaders,
    });
  } catch (e) {
    if (e?.name === "AbortError") {
      return Response.json({ error: "Upstream custom MCP request timed out" }, { status: 504 });
    }
    return Response.json(
      { error: "Upstream custom MCP request failed", message: e?.message || String(e) },
      { status: 502 }
    );
  }
}
