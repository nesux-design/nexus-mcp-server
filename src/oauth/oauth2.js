import { CONNECTORS } from "../../config/connectors.js";

const PROVIDER_CONFIG = {
  cloudflare: { authorize: "https://dash.cloudflare.com/oauth2/auth", token: "https://dash.cloudflare.com/oauth2/token" },
  vercel: { authorize: "https://vercel.com/oauth/authorize", token: "https://api.vercel.com/v2/oauth/access_token" },
  netlify: { authorize: "https://app.netlify.com/authorize", token: "https://api.netlify.com/oauth/token" },
  sentry: { authorize: "https://sentry.io/oauth/authorize/", token: "https://sentry.io/oauth/token/" },
  atlassian: { authorize: "https://auth.atlassian.com/authorize", token: "https://auth.atlassian.com/oauth/token" },
  google: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
  googleDrive: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
  googleCalendar: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
  gmail: { authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token" },
  airtable: { authorize: "https://airtable.com/oauth2/v1/authorize", token: "https://airtable.com/oauth2/v1/token" },
  github: { authorize: "https://github.com/login/oauth/authorize", token: "https://github.com/login/oauth/access_token" },
  asana: { authorize: "https://app.asana.com/-/oauth_authorize", token: "https://app.asana.com/-/oauth_token" },
  twitter: { authorize: "https://x.com/i/oauth2/authorize", token: "https://api.x.com/2/oauth2/token" },
  zoom: { authorize: "https://zoom.us/oauth/authorize", token: "https://zoom.us/oauth/token" },
  salesforce: {
    authorize: "https://login.salesforce.com/services/oauth2/authorize",
    token: "https://login.salesforce.com/services/oauth2/token"
  },
  hubspot: {
    authorize: "https://mcp.hubspot.com/oauth/authorize/user",
    token: "https://mcp.hubspot.com/oauth/v3/token"
  },
  figma: {
    authorize: "https://www.figma.com/oauth/mcp",
    token: "https://api.figma.com/v1/oauth/token"
  }
};

function cfg(provider, env) {
  const connector = CONNECTORS[provider];
  const oauth = PROVIDER_CONFIG[provider];
  if (!connector || connector.auth !== "oauth2" || !oauth) throw new Error(`Unsupported OAuth provider: ${provider}`);
  const clientId = env[connector.env.clientId];
  const clientSecret = env[connector.env.clientSecret];
  if (!clientId || !clientSecret) throw new Error(`${provider} OAuth credentials are not configured`);
  return { connector, oauth, clientId, clientSecret };
}

export function authorizationUrl(request, env, provider, state, codeChallenge) {
  const { connector, oauth, clientId } = cfg(provider, env);
  const url = new URL(oauth.authorize);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", new URL(connector.callback, request.url).toString());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);

  if (connector.pkce && codeChallenge) {
    url.searchParams.set("code_challenge", codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
  }

  if (connector.scopes?.length) {
    url.searchParams.set("scope", connector.scopes.join(" "));
    url.search = url.search.replace(/([?&]scope=)([^&]*)/, (_, prefix, value) => {
      return `${prefix}${value.replace(/\+/g, "%20")}`;
    });
  }

  if (provider === "atlassian") {
    url.searchParams.set("audience", "api.atlassian.com");
    url.searchParams.set("prompt", "consent");
  }
  if (["googleDrive", "googleCalendar"].includes(provider)) {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
  }
  if (provider === "twitter") {
    url.searchParams.set("force_login", "false");
  }
  if (connector.mcpUrl) {
    url.searchParams.set("resource", connector.mcpUrl);
  }
  return url;
}

async function tokenRequest(oauth, body, auth) {
  const headers = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (auth?.method === "client_secret_basic") {
    if (!auth.clientId || !auth.clientSecret) throw new Error("OAuth client credentials are required for client_secret_basic");
    headers.authorization = `Basic ${btoa(`${auth.clientId}:${auth.clientSecret}`)}`;
  }

  const response = await fetch(oauth.token, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`OAuth token redirect blocked (${response.status})`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`OAuth token request failed (${response.status}): ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

export async function exchangeCode(request, env, provider, code, codeVerifier) {
  const { connector, oauth, clientId, clientSecret } = cfg(provider, env);
  const redirectUri = new URL(connector.callback, request.url).toString();
  const authMethod = connector.tokenEndpointAuthMethod || "client_secret_post";
  const params = {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri
  };
  if (authMethod === "client_secret_post") {
    params.client_id = clientId;
    params.client_secret = clientSecret;
  } else if (authMethod === "client_secret_basic") {
    params.client_id = clientId;
  } else {
    params.client_id = clientId;
  }
  if (connector.pkce && codeVerifier) params.code_verifier = codeVerifier;
  if (connector.mcpUrl) params.resource = connector.mcpUrl;
  return tokenRequest(oauth, new URLSearchParams(params), {
    method: authMethod,
    clientId,
    clientSecret
  });
}

export async function refreshAccessToken(env, provider, refreshToken) {
  if (!refreshToken) throw new Error(`${provider} does not have a refresh token`);
  const { connector, oauth, clientId, clientSecret } = cfg(provider, env);
  const authMethod = connector.tokenEndpointAuthMethod || "client_secret_post";
  const params = {
    grant_type: "refresh_token",
    refresh_token: refreshToken
  };
  if (authMethod === "client_secret_post") {
    params.client_id = clientId;
    params.client_secret = clientSecret;
  } else if (authMethod === "client_secret_basic") {
    params.client_id = clientId;
  } else {
    params.client_id = clientId;
  }
  if (connector.mcpUrl) params.resource = connector.mcpUrl;
  return tokenRequest(oauth, new URLSearchParams(params), {
    method: authMethod,
    clientId,
    clientSecret
  });
}

export function isOAuthProvider(provider) {
  return Boolean(PROVIDER_CONFIG[provider]);
}
