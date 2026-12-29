/**
 * TinyFish API-Key MCP Bridge (official REST OpenAPI from docs.tinyfish.ai).
 * Used both as the dedicated /mcp/tinyfishApi connector and as the automatic
 * fallback on /mcp/tinyfish when OAuth 2.1 isn't authorized (or returns 401)
 * and TINYFISH_API_KEY is configured in Worker secrets.
 */

const MCP_PROTOCOL_VERSION = "2025-03-26";

export const TINYFISH_API_TOOLS = [
  {
    name: "tinyfish_search",
    description: "Search the live web using TinyFish Search API (GET https://api.search.tinyfish.ai). Returns ranked results with titles, URLs, and snippets.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (1-2000 chars)" },
        purpose: { type: "string", description: "Why this search is being run (improves ranking)" },
        location: { type: "string", description: "Country code, e.g. IN or US" },
        language: { type: "string", description: "Language code, e.g. en or hi" },
        domain_type: { type: "string", enum: ["web", "news", "research_paper"], description: "Type of results" },
        recency_minutes: { type: "integer", description: "Optional recency filter in minutes" },
        include_domains: { type: "string", description: "Comma-separated domains to include" },
        exclude_domains: { type: "string", description: "Comma-separated domains to exclude" }
      },
      required: ["query"]
    }
  },
  {
    name: "tinyfish_fetch",
    description: "Fetch and extract clean content from 1-10 URLs using TinyFish Fetch API (POST https://api.fetch.tinyfish.ai). Renders JS-heavy pages when needed.",
    inputSchema: {
      type: "object",
      properties: {
        urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10, description: "URLs to fetch (1-10)" },
        format: { type: "string", enum: ["markdown", "html", "json"], default: "markdown", description: "Output format" },
        purpose: { type: "string", description: "Goal for extracting these pages" }
      },
      required: ["urls"]
    }
  },
  {
    name: "tinyfish_agent_run",
    description: "Run a synchronous browser automation task using TinyFish TinyAgent (POST https://agent.tinyfish.ai/v1/automation/run).",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Target website URL" },
        goal: { type: "string", description: "Natural language instructions for the agent" },
        browser_profile: { type: "string", enum: ["lite", "stealth"], description: "Browser profile (lite or stealth)" },
        output_schema: { type: "object", description: "Optional JSON output schema" }
      },
      required: ["url", "goal"]
    }
  }
];

function isValidHttpUrl(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || /^127\.|^10\.|^192\.168\.|^169\.254\./.test(h)) return false;
    return true;
  } catch {
    return false;
  }
}

function rpcJson(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" }
  });
}

function toolResult(id, data, isError = false) {
  return rpcJson({
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data, null, 2) }],
      ...(isError ? { isError: true } : {})
    }
  });
}

async function callTinyFishTool(env, name, args = {}) {
  const apiKey = env?.TINYFISH_API_KEY;
  if (!apiKey) {
    return { error: true, data: "TINYFISH_API_KEY is not configured in Worker secrets." };
  }

  const controller = new AbortController();
  const timeoutMs = name === "tinyfish_agent_run" ? 28_000 : 12_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (name === "tinyfish_search") {
      const q = String(args.query || "").trim();
      if (!q) return { error: true, data: "query is required" };
      const params = new URLSearchParams({ query: q.slice(0, 2000) });
      for (const k of ["purpose", "location", "language", "domain_type", "include_domains", "exclude_domains"]) {
        if (args[k] != null && String(args[k]).trim()) params.set(k, String(args[k]).trim());
      }
      if (args.recency_minutes && Number(args.recency_minutes) > 0) {
        params.set("recency_minutes", String(Math.floor(Number(args.recency_minutes))));
      }
      const res = await fetch(`https://api.search.tinyfish.ai/?${params.toString()}`, {
        method: "GET",
        headers: { "Accept": "application/json", "X-API-Key": apiKey },
        signal: controller.signal
      });
      const text = await res.text();
      return { error: !res.ok, data: res.ok ? text : `TinySearch HTTP ${res.status}: ${text.slice(0, 400)}` };
    }

    if (name === "tinyfish_fetch") {
      const urls = (Array.isArray(args.urls) ? args.urls : [args.urls]).filter(isValidHttpUrl).slice(0, 10);
      if (!urls.length) return { error: true, data: "Provide 1-10 valid http(s) URLs" };
      const format = ["markdown", "html", "json"].includes(args.format) ? args.format : "markdown";
      const body = { urls, format };
      if (args.purpose) body.purpose = String(args.purpose).slice(0, 2000);
      const res = await fetch("https://api.fetch.tinyfish.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await res.text();
      return { error: !res.ok, data: res.ok ? text : `TinyFetch HTTP ${res.status}: ${text.slice(0, 400)}` };
    }

    if (name === "tinyfish_agent_run") {
      if (!isValidHttpUrl(args.url)) return { error: true, data: "A valid http(s) url is required" };
      const goal = String(args.goal || "").trim();
      if (!goal) return { error: true, data: "goal is required" };
      const body = { url: String(args.url).trim(), goal };
      if (["lite", "stealth"].includes(args.browser_profile)) body.browser_profile = args.browser_profile;
      if (args.output_schema && typeof args.output_schema === "object") body.output_schema = args.output_schema;
      const res = await fetch("https://agent.tinyfish.ai/v1/automation/run", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json", "X-API-Key": apiKey },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await res.text();
      return { error: !res.ok, data: res.ok ? text : `TinyAgent HTTP ${res.status}: ${text.slice(0, 400)}` };
    }

    return { error: true, data: `Unknown TinyFish API tool: ${name}` };
  } catch (err) {
    return { error: true, data: err?.name === "AbortError" ? "TinyFish API request timed out" : `TinyFish API error: ${err?.message || "network_error"}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function handleTinyFishApiMcp(request, env, rawBody = null, fallbackLabel = null) {
  if (!env?.TINYFISH_API_KEY) {
    return rpcJson({
      error: "api_key_not_configured",
      provider: "tinyfishApi",
      message: "TINYFISH_API_KEY is not configured in Worker secrets."
    }, 503);
  }

  let msg;
  try {
    const text = rawBody != null ? rawBody : await request.text();
    msg = text ? JSON.parse(text) : null;
  } catch {
    return rpcJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  if (!msg || typeof msg !== "object") {
    return rpcJson({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
  }

  const addFallbackHdr = (res) => {
    if (!fallbackLabel) return res;
    const h = new Headers(res.headers);
    h.set("x-nexus-fallback", fallbackLabel);
    return new Response(res.body, { status: res.status, headers: h });
  };

  if (msg.method === "initialize") {
    return addFallbackHdr(rpcJson({
      jsonrpc: "2.0",
      id: msg.id ?? 1,
      result: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "tinyfish-api-mcp", version: "1.0.0" }
      }
    }));
  }

  if (msg.method === "notifications/initialized") {
    return addFallbackHdr(new Response(null, { status: 202, headers: { "cache-control": "no-store" } }));
  }

  if (msg.method === "ping") {
    return addFallbackHdr(rpcJson({ jsonrpc: "2.0", id: msg.id ?? 1, result: {} }));
  }

  if (msg.method === "tools/list") {
    return addFallbackHdr(rpcJson({
      jsonrpc: "2.0",
      id: msg.id ?? 1,
      result: { tools: TINYFISH_API_TOOLS }
    }));
  }

  if (msg.method === "resources/list") {
    return addFallbackHdr(rpcJson({ jsonrpc: "2.0", id: msg.id ?? 1, result: { resources: [] } }));
  }

  if (msg.method === "prompts/list") {
    return addFallbackHdr(rpcJson({ jsonrpc: "2.0", id: msg.id ?? 1, result: { prompts: [] } }));
  }

  if (msg.method === "tools/call") {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments || {};
    const out = await callTinyFishTool(env, toolName, toolArgs);
    return addFallbackHdr(toolResult(msg.id ?? 1, out.data, out.error));
  }

  return addFallbackHdr(rpcJson({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code: -32601, message: `Method not found: ${msg.method}` }
  }, 400));
}
