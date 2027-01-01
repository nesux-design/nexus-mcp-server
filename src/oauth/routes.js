import { CONNECTORS } from "../../config/connectors.js";
import { authorizationUrl, exchangeCode } from "./oauth2.js";
import { saveTokens, loadTokens } from "./store.js";
import { requireInternalUser } from "../security/internal-auth.js";
import { createAuthorizationCode } from "../mcp/oauth-code-store.js";
import {
  createPkceVerifier,
  createPkceChallenge,
  discoverUpstreamOAuth,
  registerOAuthClient,
  buildUpstreamAuthorizationUrl,
  exchangeUpstreamCode,
} from "./upstream-mcp-oauth.js";

const PATH_TO_PROVIDER = {
  cloud: "cloudflare",
  cloudflare: "cloudflare",
  vercel: "vercel",
  netlify: "netlify",
  sentry: "sentry",
  atlassian: "atlassian",
  google: "google",
  googleDrive: "googleDrive",
  googleCalendar: "googleCalendar",
  gmail: "gmail",
  airtable: "airtable",
  supabase: "supabase",
  github: "github",
  notion: "notion",
  linear: "linear",
  asana: "asana",
  figma: "figma",
  canva: "canva",
  monday: "monday",
  hubspot: "hubspot",
  intercom: "intercom",
  microsoft: "microsoft",
  slack: "slack",
  dropbox: "dropbox",
  stripe: "stripe",
  zapier: "zapier",
  twitter: "twitter",
  x: "twitter",
  zoom: "zoom",
  salesforce: "salesforce",
  youcom: "youcom",
  tinyfish: "tinyfish",
  perplexity: "perplexity",
  firecrawl: "firecrawl",
  twentyFirst: "twentyFirst",
  higgsfield: "higgsfield",
  context7: "context7",
  deepwiki: "deepwiki",
  exa: "exa",
  huggingface: "huggingface",
  cloudflareDocs: "cloudflareDocs",
};

const STATE_TTL_SECONDS = 600;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function securityHeaders() {
  return { "cache-control": "no-store", "pragma": "no-cache", "x-content-type-options": "nosniff" };
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlBytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function stateKey(env) {
  const secret = env.NEXUS_INTERNAL_AUTH_SECRET;
  if (!secret) throw new Error("NEXUS_INTERNAL_AUTH_SECRET is required for OAuth state");
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function createState(env, provider, userId, extra = {}) {
  const key = await stateKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = JSON.stringify({
    v: 3,
    provider,
    userId,
    ...extra,
    exp: Math.floor(Date.now() / 1000) + STATE_TTL_SECONDS,
    nonce: crypto.randomUUID(),
  });
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(payload));
  return `${base64Url(iv)}.${base64Url(new Uint8Array(ciphertext))}`;
}

async function consumeState(env, state, provider) {
  if (!state) return null;
  try {
    const [ivPart, ciphertextPart] = state.split(".");
    if (!ivPart || !ciphertextPart) return null;
    const key = await stateKey(env);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: base64UrlBytes(ivPart) },
      key,
      base64UrlBytes(ciphertextPart)
    );
    const record = JSON.parse(decoder.decode(plaintext));
    const now = Math.floor(Date.now() / 1000);
    if (![1, 2, 3].includes(record.v) || record.provider !== provider || !record.userId || record.exp < now) {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

const DEFAULT_RETURN_TO = "https://nexus-a1.apikeyakhilka.workers.dev/app";
const ALLOWED_RETURN_ORIGINS = new Set(["https://nexus-a1.apikeyakhilka.workers.dev"]);
const ERR_PREFIX = "mcp_err:";

export function sanitizeReturnTo(raw) {
  if (!raw) return DEFAULT_RETURN_TO;
  try {
    const u = new URL(String(raw).trim());
    if (ALLOWED_RETURN_ORIGINS.has(u.origin)) {
      u.search = "";
      u.hash = "";
      return u.toString();
    }
  } catch {}
  return DEFAULT_RETURN_TO;
}

function prefersJson(request) {
  const url = new URL(request.url);
  if (url.searchParams.get("format") === "json") return true;
  const accept = (request.headers.get("accept") || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/html");
}

function buildReturnRedirect(returnTo, params) {
  const u = new URL(sanitizeReturnTo(returnTo));
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== "") u.searchParams.set(k, String(v).slice(0, 240));
  }
  return new Response(null, {
    status: 302,
    headers: { ...securityHeaders(), Location: u.toString() },
  });
}

async function saveOAuthError(env, userId, provider, code, message) {
  if (!env?.TOKENS_KV || !userId || !provider) return;
  try {
    await env.TOKENS_KV.put(
      `${ERR_PREFIX}${userId}:${provider}`,
      JSON.stringify({ code: String(code || "oauth_error"), message: String(message || "Authorization failed").slice(0, 300), at: Date.now() }),
      { expirationTtl: 600 }
    );
  } catch {}
}

async function clearOAuthError(env, userId, provider) {
  if (!env?.TOKENS_KV || !userId || !provider) return;
  try { await env.TOKENS_KV.delete(`${ERR_PREFIX}${userId}:${provider}`); } catch {}
}

function mcpAuthFromUrl(url) {
  const clientId = url.searchParams.get("mcp_client_id");
  const redirectUri = url.searchParams.get("mcp_redirect_uri");
  const resource = url.searchParams.get("mcp_resource");
  const scope = url.searchParams.get("mcp_scope") || "mcp";
  const codeChallenge = url.searchParams.get("mcp_code_challenge");
  const codeChallengeMethod = url.searchParams.get("mcp_code_challenge_method");
  const state = url.searchParams.get("mcp_state");
  if (!clientId || !redirectUri || !resource || !codeChallenge || codeChallengeMethod !== "S256") return null;
  return { clientId, redirectUri, resource, scope, codeChallenge, codeChallengeMethod, state };
}

async function finishMcpAuthorization(request, env, provider, mcpAuth, userId) {
  if (!mcpAuth || !env.OAUTH_CODES) return null;
  const issuer = new URL("/oauth", request.url).toString().replace(/\/$/, "");
  const code = await createAuthorizationCode(env, {
    clientId: mcpAuth.clientId,
    redirectUri: mcpAuth.redirectUri,
    resource: mcpAuth.resource,
    scope: mcpAuth.scope,
    codeChallenge: mcpAuth.codeChallenge,
    codeChallengeMethod: "S256",
    userId,
    issuer,
    provider,
  });
  const callback = new URL(mcpAuth.redirectUri);
  callback.searchParams.set("code", code);
  if (mcpAuth.state) callback.searchParams.set("state", mcpAuth.state);
  callback.searchParams.set("iss", issuer);
  return Response.redirect(callback.toString(), 302);
}

export async function startUpstreamMcpOAuth(request, env, provider, userId, mcpAuth, returnTo = DEFAULT_RETURN_TO) {
  const connector = CONNECTORS[provider];
  if (!connector?.mcpUrl) throw new Error(`No mcpUrl for ${provider}`);

  const discovery = await discoverUpstreamOAuth(
    connector.resourceMetadataUrl || connector.mcpUrl,
    connector.mcpUrl
  );
  const redirectUri = new URL(`/oauth/${provider}/callback`, request.url).toString();

  let registration;
  if (discovery.dcrSupported && discovery.registrationEndpoint) {
    try {
      registration = await registerOAuthClient(
        discovery,
        redirectUri,
        `NEXUS MCP (${provider})`
      );
    } catch (e) {
      const msg = e?.message || String(e);
      if (/invalid_redirect_uri|redirect_uris are not allowed|registration_not_supported|403|Forbidden/i.test(msg)) {
        if (discovery.cimdSupported) {
          registration = {
            clientId: new URL("/.well-known/mcp-client.json", request.url).toString(),
            clientSecret: null,
            tokenEndpointAuthMethod: "none",
          };
        } else if (connector.env?.clientId && env[connector.env.clientId]) {
          registration = {
            clientId: env[connector.env.clientId],
            clientSecret: connector.env.clientSecret ? env[connector.env.clientSecret] || null : null,
            tokenEndpointAuthMethod:
              connector.tokenEndpointAuthMethod ||
              (connector.env.clientSecret ? "client_secret_post" : "none"),
          };
        } else {
          const err = new Error(msg);
          err.code = "provider_approved_oauth_required";
          throw err;
        }
      } else {
        throw e;
      }
    }
  } else if (discovery.cimdSupported) {
    registration = {
      clientId: new URL("/.well-known/mcp-client.json", request.url).toString(),
      clientSecret: null,
      tokenEndpointAuthMethod: "none",
    };
  } else if (connector.env?.clientId && env[connector.env.clientId]) {
    registration = {
      clientId: env[connector.env.clientId],
      clientSecret: connector.env.clientSecret ? env[connector.env.clientSecret] || null : null,
      tokenEndpointAuthMethod:
        connector.tokenEndpointAuthMethod ||
        (connector.env.clientSecret ? "client_secret_post" : "none"),
    };
  } else {
    const err = new Error(
      `Provider ${provider} does not support dynamic client registration. Set ${connector.env?.clientId || "CLIENT_ID"} secret, or use a provider that supports MCP DCR.`
    );
    err.code = "static_oauth_client_required";
    throw err;
  }

  const verifier = createPkceVerifier();
  const challenge = await createPkceChallenge(verifier);
  const state = await createState(env, provider, userId, {
    upstream: true,
    verifier,
    clientId: registration.clientId,
    clientSecret: registration.clientSecret,
    tokenEndpointAuthMethod: registration.tokenEndpointAuthMethod,
    discovery: {
      resource: discovery.resource,
      tokenEndpoint: discovery.tokenEndpoint,
      authorizationEndpoint: discovery.authorizationEndpoint,
    },
    redirectUri,
    mcpAuth: mcpAuth || null,
    returnTo: sanitizeReturnTo(returnTo),
  });
  const authUrl = await buildUpstreamAuthorizationUrl({
    discovery,
    clientId: registration.clientId,
    redirectUri,
    state,
    codeChallenge: challenge,
    requestedScopes: connector.scopes || [],
  });
  return new Response(null, {
    status: 302,
    headers: { ...securityHeaders(), Location: authUrl.toString() },
  });
}

export async function startProviderOAuth(request, env, provider, userId, mcpAuth, returnTo = DEFAULT_RETURN_TO) {
  const connector = CONNECTORS[provider];
  if (!connector) throw new Error(`Unsupported OAuth provider: ${provider}`);

  if (connector.auth === "upstream-oauth") {
    return startUpstreamMcpOAuth(request, env, provider, userId, mcpAuth, returnTo);
  }
  if (connector.auth !== "oauth2") throw new Error(`Unsupported OAuth provider: ${provider}`);
  if (!env.OAUTH_CODES) throw new Error("OAuth durable storage is not configured");

  const safeReturnTo = sanitizeReturnTo(returnTo);
  if (connector.pkce) {
    const verifier = createPkceVerifier();
    const challenge = await createPkceChallenge(verifier);
    const state = await createState(env, provider, userId, { verifier, mcpAuth, returnTo: safeReturnTo });
    return Response.redirect(authorizationUrl(request, env, provider, state, challenge).toString(), 302);
  }
  const state = await createState(env, provider, userId, { mcpAuth, returnTo: safeReturnTo });
  return Response.redirect(authorizationUrl(request, env, provider, state).toString(), 302);
}

export async function handleOAuth(request, env, path) {
  const match = path.match(/^\/oauth\/([^/]+)(?:\/(start|callback))?$/);
  if (!match) return null;

  const provider = PATH_TO_PROVIDER[match[1]] || match[1];
  const connector = CONNECTORS[provider];
  if (!connector) return new Response("Unknown OAuth provider", { status: 404, headers: securityHeaders() });

  const url = new URL(request.url);
  const isCallback =
    match[2] === "callback" ||
    (!match[2] && (url.searchParams.has("code") || url.searchParams.has("error")));

  if (!isCallback) {
    const userId = await requireInternalUser(request, env);
    if (!userId) {
      return Response.json(
        { error: "Unauthorized", message: "X-Nexus-User-Id + X-Nexus-Signature required" },
        { status: 401, headers: securityHeaders() }
      );
    }
    const mcpAuth = mcpAuthFromUrl(url);
    const returnTo = sanitizeReturnTo(url.searchParams.get("return_to"));
    const encryptionSecret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;

    if (mcpAuth) {
      const existing = await loadTokens(env, provider, userId, encryptionSecret);
      if (existing?.access_token) {
        return (
          (await finishMcpAuthorization(request, env, provider, mcpAuth, userId)) ||
          Response.json({ ok: true, provider, message: "Already authorized" }, { headers: securityHeaders() })
        );
      }
    }

    if (connector.auth === "provider-approved-oauth") {
      return Response.json(
        {
          error: "provider_approved_oauth_required",
          provider,
          mcpUrl: connector.mcpUrl,
          message:
            connector.note ||
            "This MCP only allows approved OAuth clients. Generic DCR is rejected by the provider.",
          tip: "Register Nexus redirect URI with the provider, or use DCR-ready providers (Cloudflare, Netlify, Linear, Atlassian).",
          redirectUri: new URL(`/oauth/${provider}/callback`, request.url).toString(),
        },
        { status: 409, headers: securityHeaders() }
      );
    }

    if (connector.auth === "open") {
      if (prefersJson(request)) {
        return Response.json({ ok: true, provider, connected: true, mode: "open", message: `${connector.name} requires no login and is ready to use.` }, { headers: securityHeaders() });
      }
      return buildReturnRedirect(returnTo, { mcp_connected: provider });
    }

    if (connector.local) {
      return Response.json(
        {
          error: "use_nexus_a1_oauth",
          provider,
          message: `${connector.name} has no vendor remote MCP endpoint; connect it directly via nexus-a1 OAuth plugins.`,
          a1OAuthPath: `/oauth/${provider}`,
        },
        { status: 409, headers: securityHeaders() }
      );
    }

    if (connector.auth !== "oauth2" && connector.auth !== "upstream-oauth") {
      return new Response("Provider does not use gateway OAuth", { status: 404, headers: securityHeaders() });
    }

    try {
      return await startProviderOAuth(request, env, provider, userId, mcpAuth, returnTo);
    } catch (err) {
      console.error("OAuth start failed", provider, err?.message || err);
      const code = err?.code || "oauth_start_failed";
      await saveOAuthError(env, userId, provider, code, err?.message || String(err));
      const status =
        code === "provider_approved_oauth_required" || code === "static_oauth_client_required" ? 409 : 502;
      return Response.json(
        {
          error: code,
          provider,
          message: err?.message || String(err),
          redirectUri: new URL(`/oauth/${provider}/callback`, request.url).toString(),
          tip:
            code === "static_oauth_client_required"
              ? "This provider requires a server-side pre-registered OAuth client. End users do not enter credentials; configure the provider client once in Worker secrets."
              : "Check provider MCP OAuth discovery / DCR / NEXUS_INTERNAL_AUTH_SECRET",
        },
        { status, headers: securityHeaders() }
      );
    }
  }

  const state = url.searchParams.get("state");
  const error = url.searchParams.get("error");
  if (error) {
    const desc = url.searchParams.get("error_description") || error;
    const maybeState = state ? await consumeState(env, state, provider).catch(() => null) : null;
    if (maybeState?.userId) await saveOAuthError(env, maybeState.userId, provider, error, desc);
    if (prefersJson(request)) {
      return Response.json(
        { error, description: desc },
        { status: 400, headers: securityHeaders() }
      );
    }
    return buildReturnRedirect(maybeState?.returnTo, { mcp_error: provider, reason: desc });
  }
  const code = url.searchParams.get("code");
  if (!code || !state) {
    if (prefersJson(request)) {
      return new Response("Missing OAuth code or state", { status: 400, headers: securityHeaders() });
    }
    return buildReturnRedirect(DEFAULT_RETURN_TO, { mcp_error: provider, reason: "Missing OAuth code or state" });
  }

  const stateRecord = await consumeState(env, state, provider);
  if (!stateRecord) {
    if (prefersJson(request)) {
      return new Response("Invalid or expired OAuth state", { status: 400, headers: securityHeaders() });
    }
    return buildReturnRedirect(DEFAULT_RETURN_TO, { mcp_error: provider, reason: "Authorization link expired. Please try again." });
  }

  try {
    let tokens;
    if (stateRecord.upstream) {
      tokens = await exchangeUpstreamCode({
        discovery: stateRecord.discovery,
        clientId: stateRecord.clientId,
        clientSecret: stateRecord.clientSecret,
        tokenEndpointAuthMethod: stateRecord.tokenEndpointAuthMethod || "none",
        code,
        verifier: stateRecord.verifier,
        redirectUri: stateRecord.redirectUri,
      });
    } else {
      tokens = await exchangeCode(request, env, provider, code, stateRecord.verifier);
    }
    if (!tokens?.access_token) throw new Error("OAuth token response did not include access_token");

    const encryptionSecret = env.NEXUS_TOKEN_ENCRYPTION_SECRET || env.NEXUS_INTERNAL_AUTH_SECRET;
    // Persist client + token_endpoint so silent refresh works for upstream MCP OAuth (all native providers)
    const tokenRecord = {
      ...tokens,
      client_id: stateRecord.clientId || tokens.client_id || null,
      client_secret: stateRecord.clientSecret || tokens.client_secret || null,
      token_endpoint: (stateRecord.discovery && stateRecord.discovery.tokenEndpoint) || tokens.token_endpoint || null,
      token_endpoint_auth_method: stateRecord.tokenEndpointAuthMethod || "none",
      resource: (stateRecord.discovery && stateRecord.discovery.resource) || null,
    };
    await saveTokens(env, provider, tokenRecord, stateRecord.userId, encryptionSecret);
    await clearOAuthError(env, stateRecord.userId, provider);

    const mcpResp = await finishMcpAuthorization(request, env, provider, stateRecord.mcpAuth, stateRecord.userId);
    if (mcpResp) return mcpResp;

    if (prefersJson(request)) {
      return Response.json(
        {
          ok: true,
          provider,
          userId: stateRecord.userId,
          message: "OAuth authorization completed. You can return to NEXUS AI.",
        },
        { headers: securityHeaders() }
      );
    }
    return buildReturnRedirect(stateRecord.returnTo, { mcp_connected: provider, status: "success" });
  } catch (err) {
    console.error("TOKEN EXCHANGE ERROR:", provider, err?.message || err);
    await saveOAuthError(env, stateRecord.userId, provider, "token_exchange_failed", err?.message || "Token exchange failed");
    if (prefersJson(request)) {
      return Response.json(
        { error: "OAuth token exchange failed", debugMessage: err.message },
        { status: 502, headers: securityHeaders() }
      );
    }
    return buildReturnRedirect(stateRecord.returnTo, { mcp_error: provider, reason: err?.message || "Token exchange failed" });
  }
}
