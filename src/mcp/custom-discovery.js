import { validatePublicHttpsUrl } from "./url-validation.js";

const DISCOVERY_TIMEOUT_MS = 10_000;

function safeUrl(raw) {
  const checked = validatePublicHttpsUrl(raw);
  return checked.ok ? new URL(checked.url) : null;
}

function stripQueryAndHash(raw) {
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return String(raw || "").replace(/\/$/, "");
  }
}

function extractResourceMetadataFromWwwAuth(wwwAuth) {
  if (!wwwAuth) return null;
  const m = String(wwwAuth).match(/resource_metadata\s*=\s*"([^"]+)"/i)
    || String(wwwAuth).match(/resource_metadata\s*=\s*([^\s,]+)/i);
  if (!m?.[1]) return null;
  const checked = validatePublicHttpsUrl(m[1].trim());
  return checked.ok ? checked.url : null;
}

async function getJson(url, signal) {
  const response = await fetch(url, {
    method: "GET",
    headers: { accept: "application/json" },
    redirect: "manual",
    signal
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, headers: response.headers, body };
}

/**
 * Probe the MCP endpoint directly to:
 * 1) Detect open / zero-auth Streamable HTTP MCP servers (200 JSON-RPC result on initialize)
 * 2) Capture RFC 9728 `WWW-Authenticate: Bearer resource_metadata="..."` on 401
 */
async function probeMcpEndpoint(endpointUrl, signal) {
  const initBody = JSON.stringify({
    jsonrpc: "2.0",
    id: "nexus-discover",
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "nexus-mcp-server", version: "0.13.0" }
    }
  });
  try {
    const postRes = await fetch(endpointUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25"
      },
      body: initBody,
      redirect: "manual",
      signal
    });
    const wwwMeta = extractResourceMetadataFromWwwAuth(postRes.headers?.get?.("www-authenticate"));
    if (postRes.status >= 200 && postRes.status < 300) {
      const text = await postRes.text().catch(() => "");
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // Handle SSE `data: {...}` frame on initialize
        const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data:"));
        if (dataLine) {
          try { parsed = JSON.parse(dataLine.slice(5).trim()); } catch {}
        }
      }
      if (parsed?.result && !parsed.error) {
        const si = parsed.result.serverInfo;
        return {
          openReady: true,
          wwwResourceMetadata: wwwMeta,
          protocolVersion: typeof parsed.result.protocolVersion === "string" ? parsed.result.protocolVersion : null,
          serverInfo: si && typeof si === "object"
            ? { name: typeof si.name === "string" ? si.name.slice(0, 80) : null, version: typeof si.version === "string" ? si.version.slice(0, 40) : null }
            : null,
        };
      }
    }
    if (wwwMeta) return { openReady: false, wwwResourceMetadata: wwwMeta, protocolVersion: null, serverInfo: null };
  } catch {
    // Fall through to well-known metadata discovery
  }
  return { openReady: false, wwwResourceMetadata: null, protocolVersion: null, serverInfo: null };
}

function metadataCandidates(endpoint, wwwResourceMetadata = null) {
  const url = new URL(endpoint);
  const base = `${url.origin}`;
  const path = url.pathname.replace(/\/+$/, "");
  const list = [];
  if (wwwResourceMetadata) list.push(wwwResourceMetadata);
  if (path && path !== "/") {
    list.push(`${base}/.well-known/oauth-protected-resource${path}`);
  }
  list.push(`${base}/.well-known/oauth-protected-resource`);
  if (path && path !== "/") {
    list.push(`${base}/.well-known/oauth-authorization-server${path}`);
  }
  list.push(`${base}/.well-known/oauth-authorization-server`);
  return [...new Set(list)];
}

export async function discoverCustomMcp(endpoint) {
  const url = safeUrl(endpoint);
  if (!url) return { ok: false, error: "Only HTTPS MCP endpoints can be discovered" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const probe = await probeMcpEndpoint(url.toString(), controller.signal);
    const metadata = {};
    for (const candidate of metadataCandidates(url.toString(), probe.wwwResourceMetadata)) {
      try {
        const result = await getJson(candidate, controller.signal);
        if (result.status >= 200 && result.status < 300 && result.body && typeof result.body === "object") {
          if (candidate.includes("oauth-protected-resource") && !metadata.protectedResource) {
            metadata.protectedResource = result.body;
          }
          if (candidate.includes("oauth-authorization-server") && !metadata.authorizationServer) {
            metadata.authorizationServer = result.body;
          }
        }
      } catch {
        // A provider may expose only one of the optional discovery documents.
      }
    }
    const protectedResource = metadata.protectedResource || null;
    let authorizationServer = metadata.authorizationServer || null;
    // RFC 9728: if protected-resource metadata advertises an external authorization server origin, discover it!
    if (!authorizationServer && Array.isArray(protectedResource?.authorization_servers) && protectedResource.authorization_servers[0]) {
      try {
        const checkedAs = validatePublicHttpsUrl(String(protectedResource.authorization_servers[0]));
        if (checkedAs.ok) {
          const asUrl = new URL(checkedAs.url);
          const asPath = asUrl.pathname.replace(/\/+$/, "");
          const asCands = [];
          if (asPath && asPath !== "/") {
            asCands.push(`${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`);
            asCands.push(`${asUrl.origin}/.well-known/openid-configuration${asPath}`);
            asCands.push(`${asUrl.origin}${asPath}/.well-known/openid-configuration`);
          }
          asCands.push(`${asUrl.origin}/.well-known/oauth-authorization-server`);
          asCands.push(`${asUrl.origin}/.well-known/openid-configuration`);
          for (const cand of [...new Set(asCands)]) {
            try {
              const res = await getJson(cand, controller.signal);
              if (res.status >= 200 && res.status < 300 && res.body?.authorization_endpoint && res.body?.token_endpoint) {
                authorizationServer = res.body;
                break;
              }
            } catch {}
          }
        }
      } catch {}
    }
    const authorizationEndpoint = authorizationServer?.authorization_endpoint ? validatePublicHttpsUrl(authorizationServer.authorization_endpoint) : null;
    const tokenEndpoint = authorizationServer?.token_endpoint ? validatePublicHttpsUrl(authorizationServer.token_endpoint) : null;
    const registrationEndpoint = authorizationServer?.registration_endpoint ? validatePublicHttpsUrl(authorizationServer.registration_endpoint) : null;
    const safeAuthorizationServer = authorizationEndpoint?.ok && tokenEndpoint?.ok;
    const scopes = Array.isArray(authorizationServer?.scopes_supported)
      ? authorizationServer.scopes_supported.filter((value) => typeof value === "string").slice(0, 100)
      : (Array.isArray(protectedResource?.scopes_supported)
          ? protectedResource.scopes_supported.filter((value) => typeof value === "string").slice(0, 100)
          : []);
    const authMode = safeAuthorizationServer ? "oauth" : (probe.openReady ? "none" : "unknown");
    const issuer = typeof authorizationServer?.issuer === "string" && /^https:\/\//i.test(authorizationServer.issuer)
      ? authorizationServer.issuer.replace(/\/$/, "")
      : null;
    const cimdSupported = Boolean(authorizationServer?.client_id_metadata_document_supported);
    const canonicalResource = typeof protectedResource?.resource === "string" && /^https:\/\//i.test(protectedResource.resource)
      ? protectedResource.resource.replace(/\/$/, "")
      : stripQueryAndHash(url.toString());
    const tokenEndpointAuthMethods = Array.isArray(authorizationServer?.token_endpoint_auth_methods_supported)
      ? authorizationServer.token_endpoint_auth_methods_supported.filter((v) => typeof v === "string").slice(0, 10)
      : [];
    return {
      ok: true,
      endpoint: url.toString().replace(/\/$/, ""),
      resource: canonicalResource,
      authMode,
      openReady: probe.openReady,
      serverInfo: probe.serverInfo,
      protocolVersion: probe.protocolVersion,
      protectedResource,
      authorizationServer,
      issuer,
      cimdSupported,
      tokenEndpointAuthMethods,
      authorizationEndpoint: safeAuthorizationServer ? authorizationEndpoint.url : null,
      tokenEndpoint: safeAuthorizationServer ? tokenEndpoint.url : null,
      registrationEndpoint: registrationEndpoint?.ok ? registrationEndpoint.url : null,
      scopes
    };
  } catch (error) {
    if (error?.name === "AbortError") return { ok: false, error: "MCP discovery timed out" };
    return { ok: false, error: "MCP discovery failed" };
  } finally {
    clearTimeout(timer);
  }
}

export function discoveryStatus(result) {
  if (!result?.ok) return "error";
  if (result.authMode === "oauth") return "oauth_ready";
  if (result.authMode === "none") return "open_ready";
  return "unverified";
}
