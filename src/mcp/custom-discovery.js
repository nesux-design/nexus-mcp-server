import { validatePublicHttpsUrl } from "./url-validation.js";

const DISCOVERY_TIMEOUT_MS = 10_000;

function safeUrl(raw) {
  const checked = validatePublicHttpsUrl(raw);
  return checked.ok ? new URL(checked.url) : null;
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

function metadataCandidates(endpoint) {
  const url = new URL(endpoint);
  const base = `${url.origin}`;
  return [
    `${base}/.well-known/oauth-protected-resource${url.pathname}`,
    `${base}/.well-known/oauth-protected-resource`,
    `${base}/.well-known/oauth-authorization-server${url.pathname}`,
    `${base}/.well-known/oauth-authorization-server`
  ];
}

export async function discoverCustomMcp(endpoint) {
  const url = safeUrl(endpoint);
  if (!url) return { ok: false, error: "Only HTTPS MCP endpoints can be discovered" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  try {
    const metadata = {};
    for (const candidate of metadataCandidates(url.toString())) {
      try {
        const result = await getJson(candidate, controller.signal);
        if (result.status >= 200 && result.status < 300 && result.body && typeof result.body === "object") {
          if (candidate.includes("oauth-protected-resource")) metadata.protectedResource = result.body;
          if (candidate.includes("oauth-authorization-server")) metadata.authorizationServer = result.body;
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
    const authMode = safeAuthorizationServer ? "oauth" : "unknown";
    const issuer = typeof authorizationServer?.issuer === "string" && /^https:\/\//i.test(authorizationServer.issuer)
      ? authorizationServer.issuer.replace(/\/$/, "")
      : null;
    const cimdSupported = Boolean(authorizationServer?.client_id_metadata_document_supported);
    return {
      ok: true,
      endpoint: url.toString().replace(/\/$/, ""),
      authMode,
      protectedResource,
      authorizationServer,
      issuer,
      cimdSupported,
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
  return "unverified";
}
