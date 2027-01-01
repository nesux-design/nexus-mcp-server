import { validatePublicHttpsUrl } from "../mcp/url-validation.js";

const encoder = new TextEncoder();

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createPkceVerifier() {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function createPkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function authorizationServerMetadataCandidates(authorizationServer) {
  const url = new URL(authorizationServer);
  const path = url.pathname.replace(/\/+$/, "");
  const cands = [];
  if (path && path !== "/") {
    cands.push(`${url.origin}/.well-known/oauth-authorization-server${path}`);
    cands.push(`${url.origin}/.well-known/openid-configuration${path}`);
    cands.push(`${url.origin}${path}/.well-known/openid-configuration`);
  }
  cands.push(`${url.origin}/.well-known/oauth-authorization-server`);
  cands.push(`${url.origin}/.well-known/openid-configuration`);
  return [...new Set(cands)];
}

async function jsonFetch(url, options = {}) {
  const checked = validatePublicHttpsUrl(url);
  if (!checked.ok) throw new Error("Upstream OAuth endpoint must use public HTTPS");
  const headers = {
    "user-agent": "NEXUS-MCP-Gateway/1.0",
    accept: "application/json",
    ...(options.headers || {}),
  };
  const response = await fetch(checked.url, { ...options, headers, redirect: "manual", signal: options.signal || AbortSignal.timeout(10000) });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Upstream OAuth redirect blocked (${response.status})`);
  }
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`Upstream OAuth request failed (${response.status}): ${text.slice(0, 500)}`);
  }
  return body;
}

function normalizeResource(url) {
  if (!url) return "";
  try {
    const u = new URL(String(url).trim());
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "") || "";
    return `${u.origin}${path}`.toLowerCase();
  } catch {
    return String(url).trim().replace(/\/+$/, "").toLowerCase();
  }
}

function extractResourceMetadataUrlFromWwwAuth(wwwAuthHeader) {
  if (!wwwAuthHeader) return null;
  const m = String(wwwAuthHeader).match(/resource_metadata\s*=\s*"([^"]+)"/i)
    || String(wwwAuthHeader).match(/resource_metadata\s*=\s*([^\s,]+)/i);
  if (!m?.[1]) return null;
  try {
    const checked = validatePublicHttpsUrl(m[1].trim());
    return checked.ok ? checked.url : null;
  } catch {
    return null;
  }
}

function protectedResourceCandidates(entryUrl, expectedResource) {
  const cands = [];
  if (entryUrl && /\.well-known\/oauth-protected-resource/i.test(entryUrl)) {
    cands.push(entryUrl);
  }
  for (const base of [entryUrl, expectedResource].filter(Boolean)) {
    try {
      const u = new URL(base);
      const p = u.pathname.replace(/\/+$/, "");
      if (p && p !== "/") {
        cands.push(`${u.origin}/.well-known/oauth-protected-resource${p}`);
      }
      cands.push(`${u.origin}/.well-known/oauth-protected-resource`);
    } catch {}
  }
  if (entryUrl && !cands.includes(entryUrl)) cands.push(entryUrl);
  return [...new Set(cands)];
}

async function fetchFirstValidMetadata(urls, validator) {
  let lastErr = null;
  for (const u of urls) {
    try {
      const data = await jsonFetch(u);
      if (validator(data)) return data;
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr) throw lastErr;
  throw new Error("No valid OAuth metadata found");
}

async function discoverUpstreamOAuth(resourceMetadataUrl, expectedResource) {
  // RFC 9728 step 1: probe explicit metadata URL or well-known paths (never assume bare mcpUrl returns 200 JSON)
  let candidates = protectedResourceCandidates(resourceMetadataUrl, expectedResource);
  let protectedResource = null;

  // Try direct known metadata URL first if explicitly given
  if (resourceMetadataUrl && /\.well-known\/oauth-protected-resource/i.test(resourceMetadataUrl)) {
    protectedResource = await jsonFetch(resourceMetadataUrl).catch(() => null);
  }

  // RFC 9728 step 2: probe mcpUrl to read WWW-Authenticate: Bearer resource_metadata="..."
  if (!protectedResource && expectedResource) {
    try {
      const probe = await fetch(expectedResource, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: {
          "user-agent": "NEXUS-MCP-Gateway/1.0",
          accept: "application/json, text/event-stream",
        },
      });
      if (probe.status >= 300 && probe.status < 400) {
        // Do not follow redirects during discovery; fall through to well-known metadata candidates.
      } else {
        let wwwUrl = extractResourceMetadataUrlFromWwwAuth(probe.headers.get("www-authenticate"));
        if (!wwwUrl && (probe.status === 405 || probe.status === 400 || probe.status === 401 || probe.status === 404)) {
          try {
            const postProbe = await fetch(expectedResource, {
              method: "POST",
              redirect: "manual",
              signal: AbortSignal.timeout(10000),
              headers: {
                "user-agent": "NEXUS-MCP-Gateway/1.0",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
              },
              body: JSON.stringify({ jsonrpc: "2.0", id: "probe", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "nexus-mcp-server", version: "0.12.1" } } }),
            });
            wwwUrl = extractResourceMetadataUrlFromWwwAuth(postProbe.headers.get("www-authenticate"));
          } catch {}
        }
        if (wwwUrl) {
          candidates = [wwwUrl, ...candidates.filter((c) => c !== wwwUrl)];
        } else if (probe.ok) {
          const ct = probe.headers.get("content-type") || "";
          if (ct.includes("application/json")) {
            const maybe = await probe.json().catch(() => null);
            if (maybe?.authorization_servers?.length) protectedResource = maybe;
          }
        }
      }
    } catch {}
  }

  // RFC 9728 step 3: fetch first valid protected-resource metadata JSON
  if (!protectedResource) {
    const wkOnly = candidates.filter((c) => /\.well-known\/oauth-protected-resource/i.test(c));
    protectedResource = await fetchFirstValidMetadata(
      wkOnly.length ? wkOnly : candidates,
      (d) => d && typeof d === "object" && Array.isArray(d.authorization_servers) && d.authorization_servers.length > 0
    );
  }

  const resource = protectedResource.resource || expectedResource;
  // Accept trailing-slash / path variants (Vercel returns https://mcp.vercel.com/)
  if (expectedResource && resource) {
    const a = normalizeResource(resource);
    const b = normalizeResource(expectedResource);
    if (a !== b && !(a.startsWith(b) || b.startsWith(a))) {
      throw new Error("Protected-resource metadata returned an unexpected resource");
    }
  }
  const authorizationServer = protectedResource.authorization_servers?.[0];
  if (typeof authorizationServer !== "string" || !authorizationServer) {
    throw new Error("OAuth authorization server was not advertised");
  }
  if (!validatePublicHttpsUrl(authorizationServer).ok) {
    throw new Error("OAuth authorization server must use public HTTPS");
  }

  const metadata = await fetchFirstValidMetadata(
    authorizationServerMetadataCandidates(authorizationServer),
    (d) => d && typeof d === "object" && Boolean(d.authorization_endpoint) && Boolean(d.token_endpoint)
  );
  if (!metadata.authorization_endpoint || !metadata.token_endpoint) {
    throw new Error("OAuth server metadata is missing authorization or token endpoint");
  }
  if (!validatePublicHttpsUrl(metadata.authorization_endpoint).ok || !validatePublicHttpsUrl(metadata.token_endpoint).ok) {
    throw new Error("OAuth authorization and token endpoints must use public HTTPS");
  }

  // Do NOT throw when registration_endpoint is missing — static client credentials may be configured!
  const registrationEndpoint = metadata.registration_endpoint || null;
  if (registrationEndpoint && !validatePublicHttpsUrl(registrationEndpoint).ok) {
    throw new Error("OAuth registration endpoint must use public HTTPS");
  }
  const dcrSupported = Boolean(registrationEndpoint);
  const cimdSupported = Boolean(metadata.client_id_metadata_document_supported);
  return {
    resource,
    authorizationServer,
    authorizationEndpoint: metadata.authorization_endpoint,
    tokenEndpoint: metadata.token_endpoint,
    registrationEndpoint,
    dcrSupported,
    cimdSupported,
    scopes: Array.isArray(metadata.scopes_supported)
      ? metadata.scopes_supported
      : (Array.isArray(protectedResource.scopes_supported) ? protectedResource.scopes_supported : []),
  };
}

async function registerOAuthClient(discovery, redirectUri, clientName) {
  const body = {
    client_name: clientName || "NEXUS MCP",
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
  const registration = await jsonFetch(discovery.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!registration.client_id) throw new Error("DCR response did not include client_id");
  return {
    clientId: registration.client_id,
    clientSecret: registration.client_secret || null,
    tokenEndpointAuthMethod: registration.token_endpoint_auth_method || "none",
  };
}

async function buildUpstreamAuthorizationUrl({
  discovery,
  clientId,
  redirectUri,
  state,
  codeChallenge,
  requestedScopes = [],
  extraParams = {},
}) {
  const url = new URL(discovery.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  if (url.hostname === "accounts.google.com" || url.hostname === "oauth2.googleapis.com") {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  }
  if (discovery.resource) url.searchParams.set("resource", discovery.resource);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  const scopes = Array.isArray(requestedScopes) && requestedScopes.length
    ? requestedScopes
    : (Array.isArray(discovery.scopes) ? discovery.scopes : []);
  if (scopes.length) {
    url.searchParams.set("scope", scopes.join(" "));
  }
  for (const [key, value] of Object.entries(extraParams)) {
    url.searchParams.set(key, value);
  }
  return url;
}

async function exchangeUpstreamCode({
  discovery,
  clientId,
  clientSecret,
  tokenEndpointAuthMethod,
  code,
  verifier,
  redirectUri,
}) {
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });
  if (discovery.resource) params.set("resource", discovery.resource);
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (tokenEndpointAuthMethod === "client_secret_basic") {
    if (!clientSecret) throw new Error("DCR requires a client secret but none was returned");
    headers.authorization = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
  } else if (clientSecret && tokenEndpointAuthMethod === "client_secret_post") {
    params.set("client_secret", clientSecret);
  }
  try {
    return await jsonFetch(discovery.tokenEndpoint, {
      method: "POST",
      headers,
      body: params,
    });
  } catch (err) {
    const msg = String(err?.message || "");
    if (discovery.resource && /invalid_target|invalid_resource|unknown.*resource|unsupported.*resource|resource.*not/i.test(msg)) {
      params.delete("resource");
      return await jsonFetch(discovery.tokenEndpoint, {
        method: "POST",
        headers,
        body: params,
      });
    }
    throw err;
  }
}

async function refreshUpstreamToken({
  tokenEndpoint,
  clientId,
  clientSecret,
  tokenEndpointAuthMethod = "none",
  refreshToken,
  resource,
}) {
  if (!tokenEndpoint) throw new Error("Upstream token endpoint is required for refresh");
  if (!refreshToken) throw new Error("refresh_token is required");
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  if (clientId) params.set("client_id", clientId);
  if (resource) params.set("resource", resource);
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  if (tokenEndpointAuthMethod === "client_secret_basic") {
    if (!clientSecret) throw new Error("client_secret required for client_secret_basic refresh");
    headers.authorization = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
  } else if (clientSecret && (tokenEndpointAuthMethod === "client_secret_post" || tokenEndpointAuthMethod === "none")) {
    params.set("client_secret", clientSecret);
  }
  return jsonFetch(tokenEndpoint, {
    method: "POST",
    headers,
    body: params,
  });
}

export {
  createPkceVerifier,
  createPkceChallenge,
  discoverUpstreamOAuth,
  registerOAuthClient,
  buildUpstreamAuthorizationUrl,
  exchangeUpstreamCode,
  refreshUpstreamToken,
};
