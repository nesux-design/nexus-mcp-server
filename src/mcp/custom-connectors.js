import { discoverCustomMcp, discoveryStatus } from "./custom-discovery.js";
import { loadTokens, saveTokens, deleteTokens } from "../oauth/store.js";
import { validatePublicHttpsUrl } from "./url-validation.js";

/**
 * User-defined custom remote MCP connectors (Streamable HTTP + OAuth DCR/CIMD/Static-Client / Multi-Header / API Key / Open).
 * Store: TOKENS_KV key custom-mcp-list:{userId}
 * Custom API & static OAuth client credentials are encrypted in TOKENS_KV through the shared OAuth store.
 * Legacy plaintext records are migrated on first successful read.
 */

const LIST_PREFIX = "custom-mcp-list:";
const CRED_PREFIX = "custom-mcp-cred:";
const ERR_PREFIX = "mcp_err:";
const MAX_PER_USER = 25;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

async function saveCustomCreds(env, userId, connectorId, creds) {
  if (!env?.TOKENS_KV || !creds) throw new Error("Custom credential storage is unavailable");
  const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  if (!secret) throw new Error("Custom credential encryption is not configured");
  await saveTokens(env.TOKENS_KV, `custom-creds:${connectorId}`, { credential: { ...creds, updatedAt: Date.now() } }, userId, secret);
  await env.TOKENS_KV.delete(`${CRED_PREFIX}${userId}:${connectorId}`).catch(() => {});
}

export async function loadCustomCreds(env, userId, connectorId) {
  if (!env?.TOKENS_KV) return null;
  const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  if (!secret) return null;
  const stored = await loadTokens(env.TOKENS_KV, `custom-creds:${connectorId}`, userId, secret).catch(() => null);
  if (stored?.credential && typeof stored.credential === "object") return stored.credential;

  // Migrate credentials written by older releases in plaintext. Do not use the
  // legacy value unless the encrypted replacement has been persisted first.
  const raw = await env.TOKENS_KV.get(`${CRED_PREFIX}${userId}:${connectorId}`).catch(() => null);
  if (!raw) return null;
  try {
    const legacy = parseAuthBody(JSON.parse(raw));
    if (!legacy) return null;
    await saveCustomCreds(env, userId, connectorId, legacy);
    return legacy;
  } catch (error) {
    console.error("Custom MCP credential migration failed", connectorId, error?.message || error);
    return null;
  }
}

export async function deleteCustomCreds(env, userId, connectorId) {
  if (!env?.TOKENS_KV) return;
  await deleteTokens(env.TOKENS_KV, `custom-creds:${connectorId}`, userId).catch(() => {});
  await env.TOKENS_KV.delete(`${CRED_PREFIX}${userId}:${connectorId}`).catch(() => {});
}

async function readLastError(env, userId, keyId) {
  if (!env?.TOKENS_KV) return null;
  try {
    const raw = await env.TOKENS_KV.get(`${ERR_PREFIX}${userId}:${keyId}`);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });
}

function listKey(userId) {
  return `${LIST_PREFIX}${userId}`;
}

function slugify(name) {
  return String(name || "mcp")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "mcp";
}

export function connectorInitial(name) {
  const value = String(name || "MCP").trim();
  return (Array.from(value)[0] || "M").toUpperCase();
}

export function connectorLogo(url, explicitLogo) {
  if (explicitLogo) {
    try {
      const logo = new URL(String(explicitLogo));
      if (logo.protocol === "https:") {
        return { logoUrl: logo.toString().slice(0, 2048), logoSource: "custom" };
      }
    } catch {
      // Fall through
    }
  }
  try {
    const u = new URL(url);
    return { logoUrl: `https://www.google.com/s2/favicons?domain=${u.hostname}&sz=64`, logoSource: "favicon" };
  } catch {
    return { logoUrl: null, logoSource: null };
  }
}

function publicConnector(c, status = null) {
  const identity = connectorLogo(c.url, c.logoUrl);
  const hasStaticOAuthClient = Boolean(c.hasStaticOAuthClient);
  const oauthReady = Boolean(
    c.authMode === "oauth" &&
    c.authorizationEndpoint &&
    c.tokenEndpoint &&
    (c.registrationEndpoint || c.cimdSupported || hasStaticOAuthClient)
  );
  const hasOAuthToken = Boolean(status?.hasOAuthToken);
  const hasCredentials = Boolean(c.hasCredentials);
  const isOpen = c.authMode === "none";
  const connectionSource = hasOAuthToken
    ? "oauth"
    : (hasCredentials ? "api_key" : (isOpen ? "open" : null));
  return {
    id: c.id,
    name: c.name,
    url: c.url,
    resource: c.resource || null,
    serverInfo: c.serverInfo || null,
    logoUrl: identity.logoUrl,
    logoSource: c.logoSource || identity.logoSource,
    initial: c.initial || connectorInitial(c.name),
    authMode: c.authMode || "unknown",
    discoveryStatus: c.discoveryStatus || "unverified",
    issuer: c.issuer || null,
    cimdSupported: Boolean(c.cimdSupported),
    hasStaticOAuthClient,
    tokenEndpointAuthMethods: Array.isArray(c.tokenEndpointAuthMethods) ? c.tokenEndpointAuthMethods : [],
    authorizationEndpoint: c.authorizationEndpoint || null,
    tokenEndpoint: c.tokenEndpoint || null,
    registrationEndpoint: c.registrationEndpoint || null,
    scopes: Array.isArray(c.scopes) ? c.scopes : [],
    createdAt: c.createdAt,
    hasCredentials,
    oauthReady,
    connected: Boolean(hasOAuthToken || hasCredentials || isOpen),
    usable: Boolean(hasOAuthToken || hasCredentials || isOpen || c.authMode === "unknown"),
    connectionSource,
    lastError: status?.lastError || null,
    oauthStartPath: c.authMode === "oauth" ? `/oauth/custom/${c.id}/start` : null,
    mcpPath: `/mcp/custom/${c.id}`,
  };
}

export function validateMcpUrl(raw) {
  const checked = validatePublicHttpsUrl(raw);
  if (!checked.ok) return { ...checked, error: checked.error.replace("endpoints", "MCP endpoints") };
  return { ok: true, url: checked.url.replace(/\/$/, "") };
}

async function readList(env, userId) {
  if (!env?.TOKENS_KV) return [];
  const raw = await env.TOKENS_KV.get(listKey(userId));
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function writeList(env, userId, list) {
  if (!env?.TOKENS_KV) return;
  await env.TOKENS_KV.put(listKey(userId), JSON.stringify(list.slice(0, MAX_PER_USER)));
}

export async function getCustomConnector(env, userId, id) {
  const list = await readList(env, userId);
  return list.find((c) => c.id === id) || null;
}

export function parseAuthBody(authIn) {
  if (!authIn || typeof authIn !== "object") return null;
  if (authIn.type === "oauth_client" || (authIn.clientId && !authIn.apiKey && !authIn.bearer && !authIn.token && !authIn.headerName)) {
    const clientId = String(authIn.clientId || "").trim();
    const clientSecret = authIn.clientSecret != null ? String(authIn.clientSecret).trim() : null;
    if (!clientId || /[\r\n\0]/.test(clientId) || clientId.length > 512) return null;
    if (clientSecret && (/[\r\n\0]/.test(clientSecret) || clientSecret.length > 1024)) return null;
    const rawMethod = String(authIn.tokenEndpointAuthMethod || "").trim();
    const authMethod = ["none", "client_secret_post", "client_secret_basic"].includes(rawMethod)
      ? rawMethod
      : (clientSecret ? "client_secret_post" : "none");
    return {
      type: "oauth_client",
      clientId,
      clientSecret: clientSecret || null,
      authMethod,
    };
  }
  if (authIn.type === "headers" || (authIn.headers && typeof authIn.headers === "object" && !Array.isArray(authIn.headers))) {
    const map = authIn.headers && typeof authIn.headers === "object" ? authIn.headers : {};
    const cleaned = {};
    for (const [k, v] of Object.entries(map)) {
      const hn = String(k || "").trim().slice(0, 64);
      const hv = String(v ?? "").trim();
      if (!hn || !hv || !HEADER_NAME_RE.test(hn) || /[\r\n\0]/.test(hv)) return null;
      if (hn.toLowerCase() === "host" || hn.toLowerCase() === "cookie") continue;
      cleaned[hn] = hv;
      if (Object.keys(cleaned).length >= 10) break;
    }
    if (!Object.keys(cleaned).length) return null;
    return { type: "headers", headers: cleaned };
  }
  const rawType = String(authIn.type || (authIn.headerName && authIn.headerName.toLowerCase() !== "authorization" ? "header" : (authIn.apiKey ? "api_key" : authIn.bearer || authIn.token ? "bearer" : "header"))).toLowerCase();
  if (rawType === "none") return null;
  if (rawType === "api_key" || rawType === "apikey") {
    const key = String(authIn.apiKey || authIn.value || authIn.key || "").trim();
    if (!key || /[\r\n\0]/.test(key)) return null;
    const headerName = String(authIn.headerName || "Authorization").trim().slice(0, 64) || "Authorization";
    if (!HEADER_NAME_RE.test(headerName)) return null;
    const isAuthHeader = headerName.toLowerCase() === "authorization";
    return {
      type: "api_key",
      headerName,
      // Only prepend Bearer for Authorization header — never corrupt X-API-Key or custom headers!
      value: isAuthHeader ? (key.startsWith("Bearer ") ? key : `Bearer ${key}`) : key,
      rawKey: key,
    };
  }
  if (rawType === "bearer") {
    const token = String(authIn.bearer || authIn.token || authIn.value || "").trim();
    if (!token || /[\r\n\0]/.test(token)) return null;
    return { type: "bearer", value: token.startsWith("Bearer ") ? token : `Bearer ${token}` };
  }
  if (rawType === "header") {
    const hn = String(authIn.headerName || authIn.name || "").trim().slice(0, 64);
    const hv = String(authIn.value || authIn.apiKey || authIn.key || "").trim();
    if (!HEADER_NAME_RE.test(hn) || !hv || /[\r\n\0]/.test(hv)) return null;
    return { type: "header", headerName: hn, value: hv };
  }
  return null;
}

function applyDiscoveryToEntry(entry, discovery) {
  entry.resource = discovery.resource || null;
  entry.serverInfo = discovery.serverInfo || entry.serverInfo || null;
  entry.discoveryStatus = discoveryStatus(discovery);
  entry.issuer = discovery.issuer || null;
  entry.cimdSupported = Boolean(discovery.cimdSupported);
  entry.tokenEndpointAuthMethods = Array.isArray(discovery.tokenEndpointAuthMethods) ? discovery.tokenEndpointAuthMethods : [];
  entry.authorizationEndpoint = discovery.authorizationEndpoint;
  entry.tokenEndpoint = discovery.tokenEndpoint;
  entry.registrationEndpoint = discovery.registrationEndpoint;
  entry.scopes = discovery.scopes;
  if (discovery.authMode === "oauth") entry.authMode = "oauth";
  else if (discovery.authMode === "none" && !entry.hasCredentials) entry.authMode = "none";
}

async function enrichStatus(env, userId, connector) {
  const secret = env?.NEXUS_TOKEN_ENCRYPTION_SECRET || env?.NEXUS_INTERNAL_AUTH_SECRET;
  const [tok, lastError] = await Promise.all([
    secret ? loadTokens(env, `custom:${connector.id}`, userId, secret).catch(() => null) : null,
    readLastError(env, userId, `custom:${connector.id}`)
  ]);
  return { hasOAuthToken: Boolean(tok?.access_token), lastError };
}

export async function handleCustomConnectorApi(request, env, userId) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);

  if (request.method === "GET" && parts.length === 1) {
    const list = await readList(env, userId);
    const enriched = await Promise.all(
      list.map(async (c) => publicConnector(c, await enrichStatus(env, userId, c)))
    );
    return json({ connectors: enriched });
  }

  if (request.method === "GET" && parts.length === 2) {
    const connector = await getCustomConnector(env, userId, parts[1]);
    if (!connector) return json({ error: "Not found" }, 404);
    return json({ connector: publicConnector(connector, await enrichStatus(env, userId, connector)) });
  }

  if (request.method === "POST" && parts.length === 1) {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    const rawCredsInput = body?.auth && typeof body.auth === "object"
      ? body.auth
      : (body?.headers && typeof body.headers === "object" ? { type: "headers", headers: body.headers } : null);
    const creds = parseAuthBody(rawCredsInput);
    const checked = validateMcpUrl(body?.url);
    if (!checked.ok) return json({ error: checked.error }, 400);
    const discovery = await discoverCustomMcp(checked.url);
    if (!discovery.ok) return json({ error: discovery.error }, 422);

    const name = String(body?.name || discovery.serverInfo?.name || "").trim().slice(0, 80) || "Custom MCP";
    const list = await readList(env, userId);
    if (list.length >= MAX_PER_USER) {
      return json({ error: `Maximum ${MAX_PER_USER} custom MCP connectors per user` }, 400);
    }
    const existing = list.find((c) => c.url === checked.url);
    if (existing) {
      applyDiscoveryToEntry(existing, discovery);
      if (creds) {
        if (creds.type === "oauth_client") {
          existing.hasStaticOAuthClient = true;
        } else {
          existing.hasCredentials = true;
          if (existing.authMode !== "oauth") existing.authMode = creds.type;
        }
        try { await saveCustomCreds(env, userId, existing.id, creds); }
        catch (error) { return json({ error: error?.message || "Could not securely save MCP credentials" }, 503); }
      }
      await writeList(env, userId, list);
      return json({ connector: publicConnector(existing, await enrichStatus(env, userId, existing)), existing: true });
    }

    const id = `${slugify(name)}-${crypto.randomUUID().slice(0, 8)}`;
    const identity = connectorLogo(checked.url, body?.logoUrl);
    const requestedNone = body?.auth?.type === "none";
    const isStaticOAuth = creds?.type === "oauth_client";
    const entry = {
      id,
      name,
      url: checked.url,
      resource: discovery.resource || null,
      serverInfo: discovery.serverInfo || null,
      logoUrl: identity.logoUrl,
      logoSource: identity.logoSource,
      initial: connectorInitial(name),
      authMode: isStaticOAuth
        ? (discovery.authMode === "oauth" ? "oauth" : "oauth")
        : (creds ? creds.type : (requestedNone ? "none" : discovery.authMode)),
      discoveryStatus: discoveryStatus(discovery),
      issuer: discovery.issuer || null,
      cimdSupported: Boolean(discovery.cimdSupported),
      tokenEndpointAuthMethods: Array.isArray(discovery.tokenEndpointAuthMethods) ? discovery.tokenEndpointAuthMethods : [],
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      registrationEndpoint: discovery.registrationEndpoint,
      scopes: discovery.scopes,
      createdAt: Date.now(),
      hasCredentials: false,
      hasStaticOAuthClient: false,
    };
    if (creds) {
      try { await saveCustomCreds(env, userId, id, creds); }
      catch (error) { return json({ error: error?.message || "Could not securely save MCP credentials" }, 503); }
      if (isStaticOAuth) entry.hasStaticOAuthClient = true;
      else entry.hasCredentials = true;
    }
    list.push(entry);
    await writeList(env, userId, list);

    return json({
      connector: publicConnector(entry, await enrichStatus(env, userId, entry)),
      message:
        entry.authMode === "oauth"
          ? "Custom MCP added. Click Connect OAuth to authorize, then Test Tools."
          : entry.authMode === "none"
            ? "Public MCP server detected and ready! Click Inspect to browse live tools."
            : entry.hasCredentials
              ? "Custom MCP added with API credentials. Click Test Tools to verify."
              : "Custom MCP added. Click Test Tools (or add Bearer/API Key credentials if required).",
    });
  }

  // PATCH /custom-mcp/:id (edit name, url, logoUrl)
  if ((request.method === "PATCH" || request.method === "PUT") && parts.length === 2) {
    const list = await readList(env, userId);
    const idx = list.findIndex((c) => c.id === parts[1]);
    if (idx < 0) return json({ error: "Not found" }, 404);
    let body;
    try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
    const entry = list[idx];
    if (typeof body?.name === "string" && body.name.trim()) {
      entry.name = body.name.trim().slice(0, 80);
      entry.initial = connectorInitial(entry.name);
    }
    if (typeof body?.url === "string" && body.url.trim() && body.url.trim().replace(/\/$/, "") !== entry.url) {
      const checked = validateMcpUrl(body.url);
      if (!checked.ok) return json({ error: checked.error }, 400);
      const discovery = await discoverCustomMcp(checked.url);
      if (!discovery.ok) return json({ error: discovery.error }, 422);
      entry.url = checked.url;
      applyDiscoveryToEntry(entry, discovery);
    }
    if (body?.logoUrl !== undefined) {
      const identity = connectorLogo(entry.url, body.logoUrl);
      entry.logoUrl = identity.logoUrl;
      entry.logoSource = identity.logoSource;
    }
    await writeList(env, userId, list);
    return json({ ok: true, connector: publicConnector(entry, await enrichStatus(env, userId, entry)) });
  }

  // POST /custom-mcp/:id/rediscover
  if (request.method === "POST" && parts.length === 3 && parts[2] === "rediscover") {
    const list = await readList(env, userId);
    const idx = list.findIndex((c) => c.id === parts[1]);
    if (idx < 0) return json({ error: "Not found" }, 404);
    const entry = list[idx];
    const discovery = await discoverCustomMcp(entry.url);
    if (!discovery.ok) return json({ error: discovery.error }, 422);
    applyDiscoveryToEntry(entry, discovery);
    await writeList(env, userId, list);
    return json({ ok: true, connector: publicConnector(entry, await enrichStatus(env, userId, entry)) });
  }

  // POST /custom-mcp/:id/credentials
  if (request.method === "POST" && parts.length === 3 && parts[2] === "credentials") {
    const connector = await getCustomConnector(env, userId, parts[1]);
    if (!connector) return json({ error: "Not found" }, 404);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    const creds = parseAuthBody(body?.auth && typeof body.auth === "object" ? body.auth : body);
    if (!creds) return json({ error: "Provide auth.apiKey, auth.bearer, auth.headerName+value, auth.headers, or auth.clientId" }, 400);
    try { await saveCustomCreds(env, userId, parts[1], creds); }
    catch (error) { return json({ error: error?.message || "Could not securely save MCP credentials" }, 503); }
    const list = await readList(env, userId);
    const idx = list.findIndex((c) => c.id === parts[1]);
    if (idx >= 0) {
      if (creds.type === "oauth_client") {
        list[idx].hasStaticOAuthClient = true;
      } else {
        list[idx].hasCredentials = true;
      }
      await writeList(env, userId, list);
    }
    return json({
      ok: true,
      connectorId: parts[1],
      hasCredentials: creds.type !== "oauth_client",
      hasStaticOAuthClient: creds.type === "oauth_client",
      message: creds.type === "oauth_client"
        ? "OAuth Client ID saved. Click Connect OAuth to authorize."
        : "Credentials saved. Click Test Tools to verify.",
    });
  }

  // POST /custom-mcp/:id/disconnect
  if (request.method === "POST" && parts.length === 3 && parts[2] === "disconnect") {
    const list = await readList(env, userId);
    const idx = list.findIndex((c) => c.id === parts[1]);
    if (idx < 0) return json({ error: "Not found" }, 404);
    await deleteCustomCreds(env, userId, parts[1]);
    await deleteTokens(env, `custom:${parts[1]}`, userId).catch(() => {});
    if (env?.TOKENS_KV) await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:custom:${parts[1]}`).catch(() => {});
    list[idx].hasCredentials = false;
    list[idx].hasStaticOAuthClient = false;
    await writeList(env, userId, list);
    return json({ ok: true, connectorId: parts[1], disconnected: true });
  }

  if (request.method === "DELETE" && parts.length === 2) {
    const list = await readList(env, userId);
    await deleteCustomCreds(env, userId, parts[1]);
    await deleteTokens(env, `custom:${parts[1]}`, userId).catch(() => {});
    if (env?.TOKENS_KV) await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:custom:${parts[1]}`).catch(() => {});
    const next = list.filter((c) => c.id !== parts[1]);
    await writeList(env, userId, next);
    return json({ ok: true, deleted: parts[1] });
  }

  return json({ error: "Method not allowed" }, 405);
}
