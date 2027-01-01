// NEXUS MCP gateway connectors.
// Official remote MCP = upstream-oauth | provider-approved-oauth | api-key | oauth2+mcpUrl
// Local-only = oauth2|bridge|api-key with local:true (no vendor remote MCP exists)

export const CONNECTORS = {
  cloudflare: {
    name: "Cloudflare API MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.cloudflare.com/mcp",
    // CRITICAL: resource metadata is NOT at mcpUrl (401). Official path is /mcp suffix.
    resourceMetadataUrl: "https://mcp.cloudflare.com/.well-known/oauth-protected-resource/mcp"
  },
  vercel: {
    name: "Vercel API MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://mcp.vercel.com",
    oauthClientPolicy: "approved-only",
    note: "Vercel rejects generic DCR (invalid_redirect_uri). Needs pre-approved OAuth client."
  },
  netlify: { name: "Netlify API MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://netlify-mcp.netlify.app/mcp" },
  atlassian: { name: "Atlassian Rovo MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.atlassian.com/v2/mcp" },
  microsoft: {
    name: "Microsoft Release Communications MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://www.microsoft.com/releasecommunications/mcp",
    note: "No public OAuth protected-resource metadata; not DCR-ready."
  },
  googleDeveloperKnowledge: {
    name: "Google Developer Knowledge MCP",
    auth: "api-key",
    mcp: true,
    mcpUrl: "https://developerknowledge.googleapis.com/mcp",
    env: { apiKey: "DEVELOPERKNOWLEDGE_API_KEY" },
    userApiKeyHeader: "x-goog-api-key"
  },
  googleDrive: {
    name: "Google Drive MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://drivemcp.googleapis.com/mcp/v1",
    env: { clientId: "GOOGLE_MCP_CLIENT_ID", clientSecret: "GOOGLE_MCP_CLIENT_SECRET" },
    callback: "/oauth/googleDrive/callback",
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
      "openid",
      "email",
      "profile"
    ],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Google Drive remote MCP."
  },
  googleCalendar: {
    name: "Google Calendar MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    env: { clientId: "GOOGLE_MCP_CLIENT_ID", clientSecret: "GOOGLE_MCP_CLIENT_SECRET" },
    callback: "/oauth/googleCalendar/callback",
    scopes: [
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
      "openid",
      "email",
      "profile"
    ],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Google Calendar remote MCP."
  },
  gmail: {
    name: "Google Gmail MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    env: { clientId: "GOOGLE_MCP_CLIENT_ID", clientSecret: "GOOGLE_MCP_CLIENT_SECRET" },
    callback: "/oauth/gmail/callback",
    scopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.send",
      "https://www.googleapis.com/auth/gmail.modify"
    ],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Google-hosted Gmail remote MCP."
  },
  github: {
    name: "GitHub MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://api.githubcopilot.com/mcp/",
    env: { clientId: "GITHUB_CLIENT_ID", clientSecret: "GITHUB_CLIENT_SECRET" },
    callback: "/oauth/github/callback",
    scopes: ["repo", "read:user", "user:email", "workflow"],
    pkce: true,
    note: "Official remote GitHub MCP (api.githubcopilot.com)."
  },
  notion: { name: "Notion MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.notion.com/mcp" },
  linear: { name: "Linear MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.linear.app/mcp" },
  asana: {
    name: "Asana MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://mcp.asana.com/v2/mcp",
    env: { clientId: "ASANA_MCP_CLIENT_ID", clientSecret: "ASANA_MCP_CLIENT_SECRET" },
    callback: "/oauth/asana/callback",
    scopes: ["default"],
    pkce: true,
    note: "Official Asana MCP."
  },
  figma: {
    name: "Figma Remote MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://mcp.figma.com/mcp",
    resourceMetadataUrl: "https://mcp.figma.com/.well-known/oauth-protected-resource",
    env: { clientId: "FIGMA_CLIENT_ID", clientSecret: "FIGMA_CLIENT_SECRET" },
    callback: "/oauth/figma/callback",
    scopes: ["mcp:connect"],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Figma MCP. Create Figma OAuth app for MCP; secrets FIGMA_CLIENT_ID + FIGMA_CLIENT_SECRET. Redirect: .../oauth/figma/callback."
  },
  canva: {
    name: "Canva MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://mcp.canva.com/mcp",
    note: "Canva MCP returns 400 Invalid redirect URI for generic DCR callbacks at /authorize. Use nexus-a1 direct Canva Connect OAuth (/oauth/canva) with your Canva app credentials."
  },
  monday: {
    name: "monday.com MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://mcp.monday.com/mcp",
    note: "monday requires pre-approved redirect_uris."
  },
  hubspot: {
    name: "HubSpot MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://mcp.hubspot.com",
    resourceMetadataUrl: "https://mcp.hubspot.com/.well-known/oauth-protected-resource",
    env: { clientId: "HUBSPOT_MCP_CLIENT_ID", clientSecret: "HUBSPOT_MCP_CLIENT_SECRET" },
    callback: "/oauth/hubspot/callback",
    scopes: [],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official HubSpot MCP. Secrets: HUBSPOT_MCP_CLIENT_ID + HUBSPOT_MCP_CLIENT_SECRET. Redirect: .../oauth/hubspot/callback."
  },
  intercom: {
    name: "Intercom MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://mcp.intercom.com/mcp",
    note: "Intercom rejects unregistered redirect_uri."
  },
  stripe: { name: "Stripe MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.stripe.com" },
  slack: {
    name: "Slack MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.slack.com/mcp",
    resourceMetadataUrl: "https://mcp.slack.com/.well-known/oauth-protected-resource",
    env: { clientId: "SLACK_MCP_CLIENT_ID", clientSecret: "SLACK_MCP_CLIENT_SECRET" },
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Slack remote MCP + static Slack app."
  },
  dropbox: {
    name: "Dropbox MCP",
    auth: "provider-approved-oauth",
    mcp: true,
    mcpUrl: "https://mcp.dropbox.com/mcp",
    note: "Trusted partners only."
  },
  zapier: { name: "Zapier MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.zapier.com/api/v1/connect" },
  airtable: { name: "Airtable MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.airtable.com/mcp" },
  supabase: {
    name: "Supabase MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.supabase.com/mcp",
    projectRefEnv: "SUPABASE_PROJECT_REF",
    readOnlySupported: true
  },
  sentry: { name: "Sentry MCP", auth: "upstream-oauth", mcp: true, mcpUrl: "https://mcp.sentry.dev/mcp" },
  youcom: {
    name: "You.com MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://api.you.com/mcp",
    resourceMetadataUrl: "https://api.you.com/.well-known/oauth-protected-resource/mcp",
    env: { apiKey: "YOU_API_KEY" },
    note: "Official You.com remote MCP (api.you.com/mcp). Set YOU_API_KEY secret in nexus-mcp-server for Bearer auth, or leave unset to use upstream OAuth."
  },
  tinyfish: {
    name: "TinyFish MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://agent.tinyfish.ai/mcp",
    resourceMetadataUrl: "https://agent.tinyfish.ai/.well-known/oauth-protected-resource/mcp",
    env: { apiKey: "TINYFISH_API_KEY" },
    note: "Official TinyFish MCP (OAuth 2.1 via clerk.tinyfish.ai). Automatically falls back to TinyFish REST API (tinyfish_search, tinyfish_fetch, tinyfish_agent_run) when TINYFISH_API_KEY is set and OAuth returns 401."
  },
  tinyfishApi: {
    name: "TinyFish API MCP",
    auth: "api-key",
    mcp: true,
    local: true,
    env: { apiKey: "TINYFISH_API_KEY" },
    note: "Direct API-key TinyFish MCP (no OAuth). Uses TINYFISH_API_KEY (X-API-Key) against api.search.tinyfish.ai, api.fetch.tinyfish.ai, and agent.tinyfish.ai/v1/automation/run."
  },
  perplexity: {
    name: "Perplexity MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://api.perplexity.ai/mcp",
    env: { apiKey: "PERPLEXITY_API_KEY" },
    userApiKeyHeader: "Authorization",
    userApiKeyPrefix: "Bearer ",
    note: "Official Perplexity hosted MCP supports OAuth browser sign-in or PERPLEXITY_API_KEY."
  },
  firecrawl: {
    name: "Firecrawl MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.firecrawl.dev/v2/mcp-oauth",
    apiKeyMcpUrl: "https://mcp.firecrawl.dev/v2/mcp",
    env: { apiKey: "FIRECRAWL_API_KEY" },
    userApiKeyHeader: "Authorization",
    userApiKeyPrefix: "Bearer ",
    note: "Official hosted MCP supports Firecrawl account OAuth or an API key for scraping, crawling, search, and extraction."
  },
  twentyFirst: {
    name: "21st.dev MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://21st.dev/api/mcp",
    env: { apiKey: "API_KEY_21ST" },
    userApiKeyHeader: "x-api-key",
    note: "Official 21st.dev MCP supports OAuth browser sign-in or API_KEY_21ST."
  },
  higgsfield: {
    name: "Higgsfield MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.higgsfield.ai/mcp",
    env: {},
    note: "Official Higgsfield hosted MCP supports OAuth browser sign-in."
  },
  context7: {
    name: "Context7 Docs MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.context7.com/mcp/oauth",
    apiKeyMcpUrl: "https://mcp.context7.com/mcp",
    env: { apiKey: "CONTEXT7_API_KEY" },
    userApiKeyHeader: "Authorization",
    userApiKeyPrefix: "Bearer ",
    note: "Official Upstash Context7 MCP for up-to-date library & framework documentation. Supports OAuth or API key."
  },
  deepwiki: {
    name: "DeepWiki MCP",
    auth: "open",
    mcp: true,
    mcpUrl: "https://mcp.deepwiki.com/mcp",
    env: {},
    note: "Official Cognition DeepWiki hosted MCP for public GitHub repo architecture, docs, and Q&A (zero auth)."
  },
  exa: {
    name: "Exa Search MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://mcp.exa.ai/mcp?login",
    apiKeyMcpUrl: "https://mcp.exa.ai/mcp",
    env: { apiKey: "EXA_API_KEY" },
    userApiKeyHeader: "x-api-key",
    note: "Official Exa hosted MCP for neural web search, page fetch, and research agent. Supports OAuth or API key."
  },
  huggingface: {
    name: "Hugging Face MCP",
    auth: "upstream-oauth",
    mcp: true,
    mcpUrl: "https://huggingface.co/mcp?login",
    env: {},
    note: "Official Hugging Face Hub MCP for models, datasets, papers, docs, and Spaces via OAuth."
  },
  cloudflareDocs: {
    name: "Cloudflare Docs MCP",
    auth: "open",
    mcp: true,
    mcpUrl: "https://docs.mcp.cloudflare.com/mcp",
    env: {},
    note: "Official Cloudflare Documentation MCP (zero auth)."
  },

  twitter: {
    name: "X (Twitter) MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://api.x.com/mcp",
    resourceMetadataUrl: "https://api.x.com/.well-known/oauth-protected-resource/mcp",
    env: { clientId: "TWITTER_CLIENT_ID", clientSecret: "TWITTER_CLIENT_SECRET" },
    callback: "/oauth/twitter/callback",
    scopes: [
      "tweet.read",
      "users.read",
      "offline.access",
      "bookmark.read",
      "like.read",
      "list.read",
      "follows.read"
    ],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_basic",
    note: "Official X remote MCP. Secrets: TWITTER_CLIENT_ID + TWITTER_CLIENT_SECRET."
  },

  zoom: {
    name: "Zoom MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://mcp.zoom.us/mcp/zoom/streamable",
    resourceMetadataUrl: "https://zoom.us/.well-known/oauth-protected-resource/mcp/zoom/streamable",
    env: { clientId: "ZOOM_CLIENT_ID", clientSecret: "ZOOM_CLIENT_SECRET" },
    callback: "/oauth/zoom/callback",
    scopes: [
      "meeting:read:search",
      "meeting:read:assets",
      "meeting:write:meeting",
      "meeting:update:meeting",
      "meeting:delete:meeting",
      "cloud_recording:read:list_user_recordings",
      "cloud_recording:read:content",
      "docs:read:export",
      "docs:write:import",
      "hub:read:content",
      "hub:write:content",
      "agentic_search:read:search"
    ],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_basic",
    note: "Official Zoom remote MCP. Secrets: ZOOM_CLIENT_ID + ZOOM_CLIENT_SECRET."
  },

  salesforce: {
    name: "Salesforce Hosted MCP",
    auth: "oauth2",
    mcp: true,
    mcpUrl: "https://api.salesforce.com/platform/mcp/v1/platform/sobject-all",
    env: { clientId: "SALESFORCE_CLIENT_ID", clientSecret: "SALESFORCE_CLIENT_SECRET" },
    callback: "/oauth/salesforce/callback",
    scopes: ["mcp_api", "refresh_token", "api"],
    pkce: true,
    tokenEndpointAuthMethod: "client_secret_post",
    note: "Official Salesforce Hosted MCP (sobject-all). External Client App + mcp_api. Secrets: SALESFORCE_CLIENT_ID + SALESFORCE_CLIENT_SECRET."
  },

  // No vendor-hosted remote MCP — keep local/bridge only
  telegram: {
    name: "Telegram MCP",
    auth: "bridge",
    mcp: true,
    local: true,
    bridgeUrlEnv: "NEXUS_TELEGRAM_MCP_URL",
    bridgeSecretEnv: "NEXUS_TELEGRAM_BRIDGE_SECRET",
    note: "Bridge MCP (e.g. Render). Secrets: NEXUS_TELEGRAM_MCP_URL (full MCP endpoint) + NEXUS_TELEGRAM_BRIDGE_SECRET. No OAuth start — POST /mcp/telegram with X-Nexus-User-Id + Signature."
  },
  discord: { name: "Discord MCP", auth: "oauth2", mcp: true, local: true, note: "No official Discord remote MCP (use A1 plugins)" },
  reddit: { name: "Reddit MCP", auth: "oauth2", mcp: true, local: true, note: "No official remote MCP" },
  mailchimp: { name: "Mailchimp MCP", auth: "oauth2", mcp: true, local: true, note: "No official full Marketing remote MCP" },
  spotify: { name: "Spotify MCP", auth: "oauth2", mcp: true, local: true, note: "No official Spotify remote MCP (use A1 plugins)" },
  twitch: { name: "Twitch MCP", auth: "oauth2", mcp: true, local: true, note: "No official remote MCP" },
  wolfram: { name: "Wolfram Alpha MCP", auth: "api-key", mcp: true, local: true, note: "API key local tools" }
};

const CONNECTOR_META = {
  cloudflare: { shortName: "Cloudflare", category: "dev", featured: true, description: "Manage Workers, KV, D1, R2, Pages, DNS & logs" },
  vercel: { shortName: "Vercel", category: "dev", featured: true, description: "Deployments, projects, domains & runtime logs" },
  netlify: { shortName: "Netlify", category: "dev", featured: true, description: "Sites, deploys, builds, env vars & forms" },
  atlassian: { shortName: "Atlassian", category: "productivity", featured: true, description: "Jira issues, Confluence pages & Rovo search" },
  microsoft: { shortName: "Microsoft", category: "productivity", featured: false, description: "Microsoft 365 release communications & updates" },
  googleDeveloperKnowledge: { shortName: "Google Dev Docs", category: "dev", featured: false, description: "Search Android, Firebase, Cloud & Web developer docs" },
  googleDrive: { shortName: "Google Drive", category: "productivity", featured: true, description: "Search, read & organize Drive files and folders" },
  googleCalendar: { shortName: "Google Calendar", category: "productivity", featured: true, description: "Check schedules, events & book meetings" },
  gmail: { shortName: "Gmail", category: "communication", featured: true, description: "Read inbox, draft replies & search emails" },
  github: { shortName: "GitHub", category: "dev", featured: true, description: "Repositories, pull requests, issues, diffs & workflows" },
  notion: { shortName: "Notion", category: "productivity", featured: true, description: "Search pages, databases, docs & wikis" },
  linear: { shortName: "Linear", category: "dev", featured: true, description: "Track issues, cycles, projects & roadmaps" },
  asana: { shortName: "Asana", category: "productivity", featured: true, description: "Tasks, projects, portfolios & team updates" },
  figma: { shortName: "Figma", category: "design", featured: true, description: "Inspect frames, design tokens, components & specs" },
  canva: { shortName: "Canva", category: "design", featured: true, description: "Access designs, templates & brand assets" },
  monday: { shortName: "monday.com", category: "productivity", featured: false, description: "Boards, items, updates & project workflows" },
  hubspot: { shortName: "HubSpot", category: "crm", featured: true, description: "Contacts, deals, tickets & CRM pipelines" },
  intercom: { shortName: "Intercom", category: "crm", featured: false, description: "Customer conversations, tickets & help center" },
  stripe: { shortName: "Stripe", category: "crm", featured: true, description: "Customers, invoices, payments & subscriptions" },
  slack: { shortName: "Slack", category: "communication", featured: true, description: "Channels, threads, messages & workspace search" },
  dropbox: { shortName: "Dropbox", category: "productivity", featured: false, description: "Browse, search & summarize cloud files" },
  zapier: { shortName: "Zapier", category: "automation", featured: true, description: "Trigger 7,000+ app automations & Zaps" },
  airtable: { shortName: "Airtable", category: "productivity", featured: true, description: "Query bases, tables, records & schemas" },
  supabase: { shortName: "Supabase", category: "dev", featured: true, description: "SQL queries, tables, auth, storage & edge logs" },
  sentry: { shortName: "Sentry", category: "dev", featured: true, description: "Errors, stack traces, issues & release health" },
  youcom: { shortName: "You.com", category: "search", featured: true, description: "Live AI web search, citations & news research" },
  tinyfish: { shortName: "TinyFish", category: "search", featured: true, description: "Web extraction, search & autonomous browser agent" },
  tinyfishApi: { shortName: "TinyFish API", category: "search", featured: false, description: "Direct API-key web fetch & search (no OAuth)" },
  perplexity: { shortName: "Perplexity", category: "search", featured: true, description: "Live search, citations, page context, research and reasoning" },
  firecrawl: { shortName: "Firecrawl", category: "search", featured: true, description: "Connect with Firecrawl OAuth or an API key for crawl, scrape, map, search & extract" },
  twentyFirst: { shortName: "21st.dev", category: "design", featured: true, description: "Find real UI components, build canvases and check interfaces" },
  higgsfield: { shortName: "Higgsfield", category: "design", featured: true, description: "Generate images and video with Higgsfield OAuth" },
  context7: { shortName: "Context7", category: "dev", featured: true, description: "Live up-to-date library & SDK docs via OAuth or API key" },
  deepwiki: { shortName: "DeepWiki", category: "dev", featured: true, description: "Instant GitHub repo architecture, docs & Q&A (no login required)" },
  exa: { shortName: "Exa", category: "search", featured: true, description: "Neural web search, page fetch & research via OAuth or API key" },
  huggingface: { shortName: "Hugging Face", category: "dev", featured: true, description: "Search models, datasets, papers & Spaces via OAuth" },
  cloudflareDocs: { shortName: "Cloudflare Docs", category: "dev", featured: false, description: "Search official Cloudflare Workers, KV, D1 & R2 docs (no login required)" },
  twitter: { shortName: "X (Twitter)", category: "communication", featured: false, description: "Posts, bookmarks, profiles & timeline search" },
  zoom: { shortName: "Zoom", category: "communication", featured: false, description: "Meetings, recordings, transcripts & docs" },
  salesforce: { shortName: "Salesforce", category: "crm", featured: false, description: "CRM objects, leads, accounts & reports" },
  telegram: { shortName: "Telegram", category: "communication", featured: false, description: "Connected Telegram bridge & bot messaging" },
  discord: { shortName: "Discord", category: "communication", featured: false, description: "Direct plugin — manage via OAuth Plugins tab" },
  reddit: { shortName: "Reddit", category: "search", featured: false, description: "Direct plugin — manage via OAuth Plugins tab" },
  mailchimp: { shortName: "Mailchimp", category: "crm", featured: false, description: "Direct plugin — email campaigns & audiences" },
  spotify: { shortName: "Spotify", category: "other", featured: false, description: "Direct plugin — manage via OAuth Plugins tab" },
  twitch: { shortName: "Twitch", category: "other", featured: false, description: "Direct plugin — manage via OAuth Plugins tab" },
  wolfram: { shortName: "Wolfram Alpha", category: "search", featured: false, description: "Exact math, science & symbolic computation" }
};

export function connectorConfigured(id, value, env) {
  if (!env) return false;
  if (value.auth === "bridge") {
    return Boolean(value.bridgeUrlEnv && env[value.bridgeUrlEnv]);
  }
  if (value.auth === "api-key") {
    return Boolean(value.env?.apiKey && env[value.env.apiKey]);
  }
  if (value.auth === "oauth2") {
    return Boolean(value.env?.clientId && env[value.env.clientId] && (!value.env?.clientSecret || env[value.env.clientSecret]));
  }
  if (value.auth === "open") return true;
  if (value.auth === "upstream-oauth") {
    if (value.env?.apiKey && env[value.env.apiKey]) return true;
    return true;
  }
  return false;
}

export function publicConnectorList(env = null) {
  return Object.entries(CONNECTORS)
    .filter(([, value]) => value.mcp === true)
    .map(([id, value]) => {
      const meta = CONNECTOR_META[id] || {};
      const secrets = [];
      if (value.env?.clientId) secrets.push(value.env.clientId);
      if (value.env?.clientSecret) secrets.push(value.env.clientSecret);
      if (value.env?.apiKey) secrets.push(value.env.apiKey);
      if (value.bridgeUrlEnv) secrets.push(value.bridgeUrlEnv);
      if (value.bridgeSecretEnv) secrets.push(value.bridgeSecretEnv);
      const hasApiKey = Boolean(value.env?.apiKey && env && env[value.env.apiKey]);
      const configured = env ? connectorConfigured(id, value, env) : null;
      const providerApprovedOnly = value.auth === "provider-approved-oauth";
      const usePlugin = Boolean(value.local && value.auth === "oauth2");
      const authReady = !providerApprovedOnly && !usePlugin && (
        value.auth === "open" ||
        value.auth === "upstream-oauth" ||
        (value.auth === "oauth2" && (configured === null || configured === true)) ||
        (value.auth === "api-key" && (configured === null || configured === true)) ||
        (value.auth === "bridge" && configured === true)
      );
      return {
        id,
        name: value.name,
        shortName: meta.shortName || value.name.replace(/\s*(API\s*)?MCP$/i, "").trim(),
        category: meta.category || "other",
        featured: Boolean(meta.featured),
        description: meta.description || value.note || "Connect to use in chat",
        auth: value.auth,
        local: Boolean(value.local),
        usePlugin,
        remoteMcp: Boolean(value.mcpUrl),
        mcpUrl: value.mcpUrl || null,
        callback: value.callback || (value.mcpUrl ? `/oauth/${id}/callback` : null),
        requiredSecrets: secrets,
        note: value.note || null,
        hasServerApiKey: hasApiKey,
        configured,
        authReady,
        oauthReady:
          value.auth === "upstream-oauth" ||
          value.auth === "oauth2" ||
          value.auth === "api-key",
        providerApprovedOnly
      };
    });
}
