/**
 * Universal MCP OAuth token lifecycle for ALL native providers:
 * - oauth2 (Google, GitHub, Zoom, …) via oauth2.refreshAccessToken
 * - upstream-oauth (Cloudflare, Netlify, Notion, Linear, …) via refreshUpstreamToken
 * Silent refresh + optional forceRefresh after upstream 401.
 */
import { CONNECTORS } from "../../config/connectors.js";
import { loadTokens, saveTokens } from "./store.js";
import { refreshAccessToken, isOAuthProvider } from "./oauth2.js";
import { refreshUpstreamToken, discoverUpstreamOAuth } from "./upstream-mcp-oauth.js";

const TOKEN_REFRESH_SKEW_MS = 60_000;
const tokenRefreshesInFlight = new Map();

export function isTokenRefreshDue(record, now = Date.now(), refreshAheadMs = TOKEN_REFRESH_SKEW_MS) {
  const expiresAt = Number(record?.expires_at || 0);
  return Boolean(record?.refresh_token && expiresAt > 0 && expiresAt <= now + Math.max(0, refreshAheadMs));
}

export function refreshDueOAuthTokensInBackground(env, userId, connectors, ctx, refreshAheadMs = 10 * 60 * 1000) {
  if (!userId || !Array.isArray(connectors) || typeof ctx?.waitUntil !== "function") return 0;
  const providers = connectors
    .filter((connector) => connector?.refreshPending && CONNECTORS[connector.id]?.auth && ["oauth2", "upstream-oauth"].includes(CONNECTORS[connector.id].auth))
    .map((connector) => connector.id);
  if (!providers.length) return 0;

  const refreshTask = (async () => {
    let nextProvider = 0;
    const workerCount = Math.min(4, providers.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (nextProvider < providers.length) {
        const provider = providers[nextProvider++];
        await getOAuthAccessToken(env, provider, userId, { refreshAheadMs })
          .catch((err) => console.error("Background OAuth refresh failed", provider, err && err.message));
      }
    }));
  })();
  ctx.waitUntil(refreshTask);
  return providers.length;
}

export async function refreshProviderTokens(env, provider, record) {
  if (!record?.refresh_token) throw new Error("No refresh_token stored for " + provider);
  if (isOAuthProvider(provider)) {
    return refreshAccessToken(env, provider, record.refresh_token);
  }
  let tokenEndpoint = record.token_endpoint || record.tokenEndpoint || null;
  let resource = record.resource || null;
  if (!tokenEndpoint) {
    const connector = CONNECTORS[provider];
    if (connector?.mcpUrl) {
      const candidates = [
        connector.resourceMetadataUrl,
        new URL("/.well-known/oauth-protected-resource", connector.mcpUrl).toString(),
        connector.mcpUrl,
      ].filter(Boolean);
      for (const metadataUrl of [...new Set(candidates)]) {
        try {
          const discovery = await discoverUpstreamOAuth(metadataUrl, connector.mcpUrl);
          tokenEndpoint = discovery.tokenEndpoint;
          resource = resource || discovery.resource;
          if (tokenEndpoint) break;
        } catch (e) {
          console.error("discoverUpstreamOAuth for refresh", provider, metadataUrl, e && e.message);
        }
      }
    }
  }
  if (!tokenEndpoint) throw new Error("No token_endpoint stored for upstream provider " + provider);
  return refreshUpstreamToken({
    tokenEndpoint,
    clientId: record.client_id || record.clientId || null,
    clientSecret: record.client_secret || record.clientSecret || null,
    tokenEndpointAuthMethod: record.token_endpoint_auth_method || record.tokenEndpointAuthMethod || "none",
    refreshToken: record.refresh_token,
    resource,
  });
}

/** Universal access token with silent refresh for every native MCP OAuth provider. */
export async function getOAuthAccessToken(env, provider, userId, { forceRefresh = false, refreshAheadMs = TOKEN_REFRESH_SKEW_MS } = {}) {
  const encryptionSecret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
  const record = await loadTokens(env, provider, userId, encryptionSecret);
  if (!record?.access_token) return null;
  const expiresAt = Number(record.expires_at || 0);
  const fresh = expiresAt > Date.now() + Math.max(0, refreshAheadMs);
  if (!forceRefresh && (!expiresAt || fresh)) return record.access_token;
  if (!record.refresh_token) {
    if (expiresAt && expiresAt <= Date.now()) return null;
    return forceRefresh ? null : record.access_token;
  }
  // Multiple tool calls from the same account can receive 401/expiry at once.
  // Share one refresh per provider + user so rotating refresh tokens are not
  // consumed concurrently or overwritten by a slower response.
  const refreshKey = `${provider}\u0000${userId}`;
  const inFlight = tokenRefreshesInFlight.get(refreshKey);
  if (inFlight) return inFlight;
  const refreshPromise = (async () => {
    try {
      const refreshed = await refreshProviderTokens(env, provider, record);
      if (!refreshed?.access_token) throw new Error("Refresh response missing access_token");
      const refreshedExpiresAt = Number(refreshed.expires_at) > 0
        ? Number(refreshed.expires_at)
        : Number(refreshed.expires_in) > 0
          ? Date.now() + Number(refreshed.expires_in) * 1000
          : null;
      const merged = {
        ...record,
        ...refreshed,
        // Do not carry an expired timestamp forward when a provider returned a
        // new access token. Some providers omit expires_in, which means unknown
        // lifetime rather than “still expired”.
        expires_at: refreshedExpiresAt,
        refresh_token: refreshed.refresh_token || record.refresh_token,
        client_id: record.client_id || record.clientId,
        client_secret: record.client_secret || record.clientSecret,
        token_endpoint: record.token_endpoint || record.tokenEndpoint,
        token_endpoint_auth_method: record.token_endpoint_auth_method || record.tokenEndpointAuthMethod || "none",
        resource: record.resource || refreshed.resource || null,
      };
      await saveTokens(env, provider, merged, userId, encryptionSecret);
      return merged.access_token;
    } catch (err) {
      console.error("OAuth refresh failed", provider, err && err.message);
      if (expiresAt && expiresAt <= Date.now()) return null;
      if (forceRefresh) return null;
      return record.access_token;
    }
  })();
  tokenRefreshesInFlight.set(refreshKey, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    if (tokenRefreshesInFlight.get(refreshKey) === refreshPromise) tokenRefreshesInFlight.delete(refreshKey);
  }
}
