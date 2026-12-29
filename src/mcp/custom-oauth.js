import { getCustomConnector } from "./custom-connectors.js";
import { loadTokens, saveTokens } from "../oauth/store.js";
import { requireInternalUser } from "../security/internal-auth.js";

import { sanitizeReturnTo } from "../oauth/routes.js";
import { validatePublicHttpsUrl } from "./url-validation.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const STATE_TTL = 600;
const ERR_PREFIX = "mcp_err:";

function b64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function bytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}
async function key(env) {
  const secret = env.NEXUS_INTERNAL_AUTH_SECRET;
  if (!secret) throw new Error("NEXUS_INTERNAL_AUTH_SECRET is required");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function makeState(env, record) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(env), encoder.encode(JSON.stringify({ ...record, exp: Math.floor(Date.now() / 1000) + STATE_TTL })));
  return `${b64(iv)}.${b64(new Uint8Array(encrypted))}`;
}
async function readState(env, value, connectorId = null) {
  try {
    const [iv, ciphertext] = String(value || "").split(".");
    const record = JSON.parse(decoder.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv) }, await key(env), bytes(ciphertext))));
    if (!record.userId || !record.connectorId || Number(record.exp) < Math.floor(Date.now() / 1000)) return null;
    if (connectorId && record.connectorId !== connectorId) return null;
    return record;
  } catch {
    return null;
  }
}
function headers() { return { "cache-control": "no-store", "pragma": "no-cache", "x-content-type-options": "nosniff" }; }
function json(data, status = 200) { return Response.json(data, { status, headers: { ...headers(), "content-type": "application/json" } }); }
function prefersJson(request) {
  const url = new URL(request.url);
  if (url.searchParams.get("format") === "json") return true;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}
function redirectReturn(returnTo, params) {
  const u = new URL(sanitizeReturnTo(returnTo));
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== "") u.searchParams.set(k, String(v).slice(0, 240));
  }
  return new Response(null, { status: 302, headers: { ...headers(), Location: u.toString() } });
}
async function saveErr(env, userId, connectorId, message) {
  if (!env?.TOKENS_KV || !userId) return;
  try {
    await env.TOKENS_KV.put(`${ERR_PREFIX}${userId}:custom:${connectorId}`, JSON.stringify({ code: "oauth_error", message: String(message || "Authorization failed").slice(0, 300), at: Date.now() }), { expirationTtl: 600 });
  } catch {}
}
async function clearErr(env, userId, connectorId) {
  if (!env?.TOKENS_KV || !userId) return;
  try { await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:custom:${connectorId}`); } catch {}
}
async function register(connector, redirectUri) {
  if (!connector.registrationEndpoint) return null;
  const endpoint = validatePublicHttpsUrl(connector.registrationEndpoint);
  if (!endpoint.ok) throw new Error("Client registration endpoint is not a public HTTPS URL");
  const response = await fetch(endpoint.url, { method: "POST", redirect: "manual", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ client_name: "Nexus AI", redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" } ) });
  if (!response.ok) throw new Error(`Client registration failed (${response.status})`);
  const body = await response.json();
  if (!body.client_id) throw new Error("Client registration returned no client_id");
  return { clientId: body.client_id, clientSecret: body.client_secret || null, authMethod: body.token_endpoint_auth_method || "none" };
}
async function exchange(connector, client, code, verifier, redirectUri) {
  const endpoint = validatePublicHttpsUrl(connector.tokenEndpoint);
  if (!endpoint.ok) throw new Error("Token endpoint is not a public HTTPS URL");
  const params = new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.clientId, redirect_uri: redirectUri, code_verifier: verifier, resource: connector.url });
  const reqInit = { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: params };
  if (client.authMethod === "client_secret_basic") reqInit.headers.authorization = `Basic ${btoa(`${client.clientId}:${client.clientSecret || ""}`)}`;
  else if (client.clientSecret) params.set("client_secret", client.clientSecret);
  let response = await fetch(endpoint.url, { ...reqInit, redirect: "manual" });
  let body = await response.json().catch(() => ({}));
  if ((!response.ok || !body.access_token) && /invalid_target|invalid_resource|resource/i.test(`${body.error || ""} ${body.error_description || ""}`)) {
    params.delete("resource");
    response = await fetch(endpoint.url, { ...reqInit, body: params, redirect: "manual" });
    body = await response.json().catch(() => ({}));
  }
  if (!response.ok || !body.access_token) throw new Error(body.error_description || body.error || `Token exchange failed (${response.status})`);
  return body;
}
export async function handleCustomOAuth(request, env, path) {
  const sharedCallback = path === "/oauth/custom/callback";
  const match = sharedCallback ? null : path.match(/^\/oauth\/custom\/([A-Za-z0-9_-]+)\/(start|callback)$/);
  if (!sharedCallback && !match) return null;
  let connectorId = match ? match[1] : null;
  const mode = sharedCallback ? "callback" : match[2];
  const url = new URL(request.url);
  const internalUser = mode === "start" ? await requireInternalUser(request, env) : null;
  const connector = internalUser ? await getCustomConnector(env, internalUser, connectorId) : null;
  if (mode === "start") {
    if (!internalUser || !connector) return json({ error: "Unauthorized or connector not found" }, 401);
    const authEndpoint = validatePublicHttpsUrl(connector.authorizationEndpoint);
    const tokenEndpoint = validatePublicHttpsUrl(connector.tokenEndpoint);
    if (connector.authMode !== "oauth" || !authEndpoint.ok || !tokenEndpoint.ok) return json({ error: "This connector has no safe, complete OAuth discovery metadata" }, 422);
    const verifier = b64(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
    const origin = new URL(request.url).origin;
    let redirectUri = new URL(`/oauth/custom/${connectorId}/callback`, request.url).toString();
    let client = null;
    if (connector.cimdSupported) {
      // MCP 2026-07-28: prefer Client ID Metadata Documents (CIMD) with exact shared callback URI
      redirectUri = `${origin}/oauth/custom/callback`;
      client = {
        clientId: `${origin}/.well-known/mcp-client.json`,
        clientSecret: null,
        authMethod: "none",
        mode: "cimd",
      };
    } else {
      client = await register(connector, redirectUri);
    }
    if (!client) return json({ error: "Upstream supports neither CIMD nor dynamic client registration" }, 422);
    const returnTo = sanitizeReturnTo(url.searchParams.get("return_to"));
    const state = await makeState(env, { connectorId, userId: internalUser, verifier, client, redirectUri, returnTo, expectedIssuer: connector.issuer || null });
    const target = new URL(authEndpoint.url);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("client_id", client.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("state", state);
    target.searchParams.set("code_challenge", challenge);
    target.searchParams.set("code_challenge_method", "S256");
    target.searchParams.set("resource", connector.url);
    if (connector.scopes?.length) target.searchParams.set("scope", connector.scopes.join(" "));
    return Response.redirect(target.toString(), 302);
  }
  const state = await readState(env, url.searchParams.get("state"), connectorId);
  if (!state) {
    if (prefersJson(request)) return json({ error: "Invalid or expired OAuth state" }, 400);
    return redirectReturn(null, { mcp_error: `custom:${connectorId || "unknown"}`, reason: "Authorization link expired. Try again." });
  }
  connectorId = state.connectorId;
  // RFC 9207: validate `iss` query parameter whenever present and an expected issuer was recorded
  const callbackIss = url.searchParams.get("iss");
  if (callbackIss && state.expectedIssuer && callbackIss.replace(/\/$/, "") !== state.expectedIssuer.replace(/\/$/, "")) {
    const reason = "OAuth issuer mismatch detected (RFC 9207 validation failed).";
    await saveErr(env, state.userId, connectorId, reason);
    if (prefersJson(request)) return json({ error: "invalid_issuer", description: reason }, 400);
    return redirectReturn(state.returnTo, { mcp_error: `custom:${connectorId}`, reason });
  }
  if (url.searchParams.get("error")) {
    const reason = url.searchParams.get("error_description") || url.searchParams.get("error");
    await saveErr(env, state.userId, connectorId, reason);
    if (prefersJson(request)) return json({ error: url.searchParams.get("error"), description: reason }, 400);
    return redirectReturn(state.returnTo, { mcp_error: `custom:${connectorId}`, reason });
  }
  const connectorForUser = await getCustomConnector(env, state.userId, connectorId);
  if (!connectorForUser) {
    if (prefersJson(request)) return json({ error: "Connector not found" }, 404);
    return redirectReturn(state.returnTo, { mcp_error: `custom:${connectorId}`, reason: "Connector not found" });
  }
  try {
    const tokens = await exchange(connectorForUser, state.client, url.searchParams.get("code"), state.verifier, state.redirectUri);
    const secret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
    await saveTokens(env, `custom:${connectorId}`, {
      ...tokens,
      client_id: state.client && state.client.clientId,
      client_secret: state.client && state.client.clientSecret,
      token_endpoint: connectorForUser.tokenEndpoint,
      token_endpoint_auth_method: (state.client && state.client.authMethod) || "none",
      resource: connectorForUser.url,
    }, state.userId, secret);
    await clearErr(env, state.userId, connectorId);
    if (prefersJson(request)) {
      return json({ ok: true, connectorId, message: "Custom MCP authorization completed. You can return to Nexus AI." });
    }
    return redirectReturn(state.returnTo, { mcp_connected: `custom:${connectorId}`, name: connectorForUser.name, status: "success" });
  } catch (error) {
    await saveErr(env, state.userId, connectorId, error.message);
    if (prefersJson(request)) return json({ error: "OAuth token exchange failed", description: error.message }, 502);
    return redirectReturn(state.returnTo, { mcp_error: `custom:${connectorId}`, reason: error.message || "Token exchange failed" });
  }
}
