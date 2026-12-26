import { discoverCustomMcp, discoveryStatus } from "./custom-discovery.js";
import { loadTokens, deleteTokens } from "../oauth/store.js";

/**
 * User-defined custom remote MCP connectors (Claude / Grok style).
 * Store: TOKENS_KV key custom-mcp-list:{userId}
 * Creds: TOKENS_KV key custom-mcp-cred:{userId}:{connectorId}
 */

const LIST_PREFIX = "custom-mcp-list:";
const CRED_PREFIX = "custom-mcp-cred:";
const ERR_PREFIX = "mcp_err:";
const MAX_PER_USER = 25;

async function saveCustomCreds(env, userId, connectorId, creds) {
  if (!env?.TOKENS_KV || !creds) return;
  await env.TOKENS_KV.put(`${CRED_PREFIX}${userId}:${connectorId}`, JSON.stringify({ ...creds, updatedAt: Date.now() }));
}

export async function loadCustomCreds(env, userId, connectorId) {
  if (!env?.TOKENS_KV) return null;
  const raw = await env.TOKENS_KV.get(`${CRED_PREFIX}${userId}:${connectorId}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function deleteCustomCreds(env, userId, connectorId) {
  if (!env?.TOKENS_KV) return;
  await env.TOKENS_KV.delete(`${CRED_PREFIX}${userId}:${connectorId}`);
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
  const oauthReady = Boolean(c.authMode === "oauth" && c.authorizationEndpoint && c.tokenEndpoint && c.registrationEndpoint);
  const hasOAuthToken = Boolean(status?.hasOAuthToken);
  const hasCredentials = Boolean(c.hasCredentials);
  const connectionSource = hasOAuthToken ? "oauth" : (hasCredentials ? "api_key" : (c.authMode === "none" ? "open" : null));
  return {
    id: c.id,
    name: c.name,
    url: c.url,
    logoUrl: identity.logoUrl,
    logoSource: c.logoSource || identity.logoSource,
    initial: c.initial || connectorInitial(c.name),
    authMode: c.authMode || "unknown",
    discoveryStatus: c.discoveryStatus || "unverified",
    authorizationEndpoint: c.authorizationEndpoint || null,
    tokenEndpoint: c.tokenEndpoint || null,
    registrationEndpoint: c.registrationEndpoint || null,
    scopes: Array.isArray(c.scopes) ? c.scopes : [],
    createdAt: c.createdAt,
    hasCredentials,
    oauthReady,
    connected: Boolean(hasOAuthToken || hasCredentials),
    connectionSource,
    lastError: status?.lastError || null,
    oauthStartPath: c.authMode === "oauth" ? `/oauth/custom/${c.id}/start` : null,
    mcpPath: `/mcp/custom/${c.id}`,
  };
}

export function validateMcpUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return { ok: false, error: "Invalid URL" };
  }
  if (u.protocol !== "https:") return { ok: false, error: "Only HTTPS MCP URLs are allowed" };
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host === "127.0.0.1" || host === "::1") {
    return { ok: false, error: "Localhost MCP endpoints are blocked" };
  }
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(host)) {
    return { ok: false, error: "Private network MCP endpoints are blocked" };
  }
  if (u.username || u.password) return { ok: false, error: "URL must not contain credentials" };
  return { ok: true, url: u.toString().replace(/\/$/, "") };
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
  const rawType = String(authIn.type || (authIn.headerName && authIn.headerName.toLowerCase() !== "authorization" ? "header" : (authIn.apiKey ? "api_key" : authIn.bearer || authIn.token ? "bearer" : "header"))).toLowerCase();
  if (rawType === "none") return null;
  if (rawType === "api_key" || rawType === "apikey") {
    const key = String(authIn.apiKey || authIn.value || authIn.key || "").trim();
    if (!key) return null;
    const headerName = String(authIn.headerName || "Authorization").trim().slice(0, 64) || "Authorization";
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
    if (!token) return null;
    return { type: "bearer", value: token.startsWith("Bearer ") ? token : `Bearer ${token}` };
  }
  if (rawType === "header") {
    const hn = String(authIn.headerName || authIn.name || "").trim().slice(0, 64);
    const hv = String(authIn.value || authIn.apiKey || authIn.key || "").trim();
    if (!hn || !hv) return null;
    return { type: "header", headerName: hn, value: hv };
  }
  return null;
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
    const name = String(body?.name || "").trim().slice(0, 80) || "Custom MCP";
    const creds = parseAuthBody(body?.auth && typeof body.auth === "object" ? body.auth : null);
    const checked = validateMcpUrl(body?.url);
    if (!checked.ok) return json({ error: checked.error }, 400);
    const discovery = await discoverCustomMcp(checked.url);
    if (!discovery.ok) return json({ error: discovery.error }, 422);

    const list = await readList(env, userId);
    if (list.length >= MAX_PER_USER) {
      return json({ error: `Maximum ${MAX_PER_USER} custom MCP connectors per user` }, 400);
    }
    const existing = list.find((c) => c.url === checked.url);
    if (existing) {
      if (creds) {
        existing.hasCredentials = true;
        if (existing.authMode !== "oauth") existing.authMode = creds.type;
        await saveCustomCreds(env, userId, existing.id, creds);
        await writeList(env, userId, list);
      }
      return json({ connector: publicConnector(existing, await enrichStatus(env, userId, existing)), existing: true });
    }

    const id = `${slugify(name)}-${crypto.randomUUID().slice(0, 8)}`;
    const identity = connectorLogo(checked.url, body?.logoUrl);
    const requestedNone = body?.auth?.type === "none";
    const entry = {
      id,
      name,
      url: checked.url,
      logoUrl: identity.logoUrl,
      logoSource: identity.logoSource,
      initial: connectorInitial(name),
      authMode: creds ? creds.type : (requestedNone ? "none" : discovery.authMode),
      discoveryStatus: discoveryStatus(discovery),
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      registrationEndpoint: discovery.registrationEndpoint,
      scopes: discovery.scopes,
      createdAt: Date.now(),
      hasCredentials: false,
    };
    if (creds) {
      entry.hasCredentials = true;
      await saveCustomCreds(env, userId, id, creds);
    }
    list.push(entry);
    await writeList(env, userId, list);

    return json({
      connector: publicConnector(entry, await enrichStatus(env, userId, entry)),
      message:
        entry.authMode === "oauth"
          ? "Custom MCP added. Click Connect OAuth to authorize, then Test Tools."
          : entry.hasCredentials
            ? "Custom MCP added with API credentials. Click Test Tools to verify."
            : "Custom MCP added. Click Test Tools (or add Bearer/API Key credentials if required).",
    });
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
    if (!creds) return json({ error: "Provide auth.apiKey, auth.bearer, or auth.headerName+value" }, 400);
    await saveCustomCreds(env, userId, parts[1], creds);
    const list = await readList(env, userId);
    const idx = list.findIndex((c) => c.id === parts[1]);
    if (idx >= 0) {
      list[idx].hasCredentials = true;
      await writeList(env, userId, list);
    }
    return json({ ok: true, connectorId: parts[1], hasCredentials: true, message: "Credentials saved. Click Test Tools to verify." });
  }

  // POST /custom-mcp/:id/disconnect
  if (request.method === "POST" && parts.length === 3 && parts[2] === "disconnect") {
    await deleteTokens(env, `custom:${parts[1]}`, userId).catch(() => {});
    if (env?.TOKENS_KV) await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:custom:${parts[1]}`).catch(() => {});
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
