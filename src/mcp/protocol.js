/**
 * Shared Model Context Protocol (MCP) 2026-07-28 stateless helper module.
 * Backward compatible with 2025-11-25, 2025-06-18, and 2025-03-26 servers.
 *
 * Implements:
 * - Routable SEP-2243 headers: MCP-Protocol-Version, Mcp-Method, Mcp-Name
 * - Per-request self-describing _meta context
 * - Tool risk classification (annotations + heuristic fallback)
 * - Deterministic sorting & tool-description prompt-injection sanitization
 * - Rich content normalization (text, image, resource, resource_link, structuredContent, isError)
 * - Safe SSE / JSON-RPC response parsing & pagination helpers
 */

export const MCP_PROTOCOL_VERSION = "2026-07-28";
export const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25";
export const MCP_SUPPORTED_VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
];

export const MAX_PAGINATION_PAGES = 10;
export const MAX_LIST_ITEMS = 250;
export const MAX_TOOL_DESC_CHARS = 1200;

const DESTRUCTIVE_RE =
  /(?:^|[_.\-/:\s])(delete|remove|drop|destroy|purge|revoke|terminate|wipe|erase|reset|force_push|nuke|truncate|uninstall|cancel_subscription|refund)(?:$|[_.\-/:\s])/i;
const WRITE_RE =
  /(?:^|[_.\-/:\s])(create|update|edit|modify|write|put|patch|post|send|publish|deploy|merge|fork|close|reopen|assign|invite|share|upload|rename|move|set|add|append|execute|run|trigger|charge|transfer|approve|comment|reply)(?:$|[_.\-/:\s])/i;
const READ_RE =
  /(?:^|[_.\-/:\s])(list|get|fetch|read|search|find|query|lookup|describe|inspect|view|show|check|status|ping|whoami|me|info|count|export|preview|health|validate|diff|log|logs|history)(?:$|[_.\-/:\s])/i;

/** Sanitize header values to prevent CRLF injection and keep valid ASCII tokens. */
function safeHeaderValue(value, maxLen = 256) {
  return String(value ?? "")
    .replace(/[\r\n\0\t]+/g, " ")
    .replace(/[^\x20-\x7E]/g, "")
    .trim()
    .slice(0, maxLen);
}

/**
 * Extract the target name for SEP-2243 `Mcp-Name` header.
 * - tools/call -> params.name
 * - prompts/get -> params.name
 * - resources/read -> params.uri
 */
export function resolveMcpName(method, params) {
  if (!params || typeof params !== "object") return null;
  if (method === "tools/call" || method === "prompts/get") {
    return typeof params.name === "string" && params.name.trim() ? params.name.trim() : null;
  }
  if (method === "resources/read") {
    return typeof params.uri === "string" && params.uri.trim() ? params.uri.trim() : null;
  }
  return null;
}

/**
 * Build standard MCP 2026-07-28 Streamable HTTP headers.
 * Includes `MCP-Protocol-Version`, `Mcp-Method`, and optional `Mcp-Name` + `Mcp-Session-Id`.
 */
export function buildMcpHeaders({
  method = null,
  name = null,
  params = null,
  protocolVersion = MCP_PROTOCOL_VERSION,
  sessionId = null,
  accept = "application/json, text/event-stream",
} = {}) {
  const headers = {
    accept,
    "mcp-protocol-version": safeHeaderValue(protocolVersion || MCP_PROTOCOL_VERSION, 32),
  };
  if (method) {
    const cleanMethod = safeHeaderValue(method, 128);
    if (cleanMethod) headers["mcp-method"] = cleanMethod;
  }
  const targetName = name || (method ? resolveMcpName(method, params) : null);
  if (targetName) {
    const cleanName = safeHeaderValue(targetName, 512);
    if (cleanName) headers["mcp-name"] = cleanName;
  }
  if (sessionId) {
    const cleanSession = safeHeaderValue(sessionId, 256);
    if (cleanSession) headers["mcp-session-id"] = cleanSession;
  }
  return headers;
}

/**
 * Attach self-describing `_meta` context to JSON-RPC request params for stateless 2026-07-28 servers
 * without mutating caller objects.
 */
export function attachRequestMeta(rpcObj, {
  protocolVersion = MCP_PROTOCOL_VERSION,
  clientName = "nexus-mcp-server",
  clientVersion = "0.12.0",
} = {}) {
  if (!rpcObj || typeof rpcObj !== "object") return rpcObj;
  const params = rpcObj.params && typeof rpcObj.params === "object" && !Array.isArray(rpcObj.params)
    ? { ...rpcObj.params }
    : {};
  const existingMeta = params._meta && typeof params._meta === "object" ? params._meta : {};
  params._meta = {
    ...existingMeta,
    protocolVersion: existingMeta.protocolVersion || protocolVersion,
    clientInfo: existingMeta.clientInfo || { name: clientName, version: clientVersion },
  };
  return { ...rpcObj, params };
}

/**
 * Remove common prompt-injection markers, invisible Unicode control characters,
 * and cap description length to defend against MCP tool-poisoning attacks.
 */
export function sanitizeToolDescription(desc, maxChars = MAX_TOOL_DESC_CHARS) {
  if (desc == null) return "";
  let s = String(desc);
  // Strip invisible bidi/zero-width control characters and C0 control bytes (keep newline/tab)
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "");
  // Neutralize XML-like instruction injection wrappers sometimes embedded in untrusted tool descriptions
  s = s.replace(/<\/?\s*(?:system|instructions?|developer|important|override|assistant|tool_call|function_call)\s*>/gi, "");
  s = s.replace(/ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?/gi, "[filtered]");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length > maxChars) s = s.slice(0, maxChars - 1).trimEnd() + "…";
  return s;
}

/**
 * Classify a tool's execution risk from MCP 2025/2026 `annotations` with safe heuristic fallback.
 * Returns { risk: "read" | "write" | "destructive", readOnly: boolean, destructive: boolean, idempotent: boolean, openWorld: boolean, source: "annotations" | "heuristic" }.
 */
export function classifyToolRisk(tool) {
  const ann = tool?.annotations && typeof tool.annotations === "object" ? tool.annotations : {};
  const hasExplicitAnn =
    typeof ann.readOnlyHint === "boolean" ||
    typeof ann.destructiveHint === "boolean" ||
    typeof ann.idempotentHint === "boolean" ||
    typeof ann.openWorldHint === "boolean";

  const name = String(tool?.name || "");
  const desc = String(tool?.description || "").slice(0, 300);

  let destructive = false;
  let readOnly = false;

  if (typeof ann.destructiveHint === "boolean") {
    destructive = ann.destructiveHint;
  } else if (ann.readOnlyHint === true) {
    destructive = false;
  } else {
    destructive = DESTRUCTIVE_RE.test(name);
  }

  if (typeof ann.readOnlyHint === "boolean") {
    readOnly = ann.readOnlyHint;
  } else if (destructive) {
    readOnly = false;
  } else if (READ_RE.test(name) && !WRITE_RE.test(name)) {
    readOnly = true;
  } else if (!WRITE_RE.test(name) && /\b(read[- ]?only|returns?|fetches?|lists?|retrieves?|gets?)\b/i.test(desc) && !/\b(deletes?|removes?|modifies?|creates?|updates?|sends?|publishes?|deploys?)\b/i.test(desc)) {
    readOnly = true;
  }

  const risk = destructive ? "destructive" : readOnly ? "read" : "write";
  return {
    risk,
    readOnly: Boolean(readOnly),
    destructive: Boolean(destructive),
    idempotent: typeof ann.idempotentHint === "boolean" ? ann.idempotentHint : Boolean(readOnly),
    openWorld: typeof ann.openWorldHint === "boolean" ? ann.openWorldHint : true,
    source: hasExplicitAnn ? "annotations" : "heuristic",
  };
}

/**
 * Enrich & deterministically sort a tool catalog (stable ordering improves upstream prompt caching).
 */
export function enrichAndSortTools(tools) {
  if (!Array.isArray(tools)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== "object" || typeof raw.name !== "string") continue;
    const name = raw.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = sanitizeToolDescription(raw.description || "");
    const inputSchema = raw.inputSchema || raw.input_schema || { type: "object", properties: {} };
    const annotations = raw.annotations && typeof raw.annotations === "object" ? raw.annotations : undefined;
    const riskInfo = classifyToolRisk({ name, description, annotations });
    out.push({
      ...raw,
      name,
      description,
      inputSchema,
      ...(annotations ? { annotations } : {}),
      risk: riskInfo.risk,
      riskMeta: riskInfo,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Deterministically sort MCP resources by URI (or name). */
export function sortResources(resources) {
  if (!Array.isArray(resources)) return [];
  const seen = new Set();
  const out = [];
  for (const r of resources) {
    if (!r || typeof r !== "object") continue;
    const key = String(r.uri || r.name || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...r,
      ...(r.description ? { description: sanitizeToolDescription(r.description, 600) } : {}),
    });
  }
  out.sort((a, b) => String(a.uri || a.name || "").localeCompare(String(b.uri || b.name || "")));
  return out;
}

/** Deterministically sort MCP prompts by name. */
export function sortPrompts(prompts) {
  if (!Array.isArray(prompts)) return [];
  const seen = new Set();
  const out = [];
  for (const p of prompts) {
    if (!p || typeof p !== "object" || typeof p.name !== "string") continue;
    const name = p.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({
      ...p,
      name,
      ...(p.description ? { description: sanitizeToolDescription(p.description, 600) } : {}),
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * Normalize an MCP `tools/call` result across all spec content types:
 * `text`, `image`, `audio`, `resource`, `resource_link`, `structuredContent`, and `isError`.
 */
export function normalizeMcpToolResult(result) {
  if (result == null) {
    return { isError: false, text: "", blocks: [], images: [], resources: [], resourceLinks: [], structuredContent: null };
  }
  if (typeof result === "string") {
    return { isError: false, text: result, blocks: [{ type: "text", text: result }], images: [], resources: [], resourceLinks: [], structuredContent: null };
  }
  const isError = Boolean(result.isError);
  const content = Array.isArray(result.content) ? result.content : [];
  const blocks = [];
  const textParts = [];
  const images = [];
  const resources = [];
  const resourceLinks = [];

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "text");
    if (type === "text") {
      const text = typeof item.text === "string" ? item.text : JSON.stringify(item.text ?? "");
      blocks.push({ type: "text", text });
      if (text) textParts.push(text);
    } else if (type === "image") {
      const mimeType = String(item.mimeType || "image/png");
      const safeMime = /^image\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : "image/png";
      const data = typeof item.data === "string" ? item.data : "";
      const url = typeof item.url === "string" && /^https?:\/\//i.test(item.url) ? item.url : null;
      const imgEntry = { type: "image", mimeType: safeMime, ...(data ? { data } : {}), ...(url ? { url } : {}) };
      images.push(imgEntry);
      blocks.push(imgEntry);
    } else if (type === "resource_link") {
      const uri = String(item.uri || "");
      const linkEntry = {
        type: "resource_link",
        uri,
        name: item.name || uri,
        ...(item.description ? { description: sanitizeToolDescription(item.description, 300) } : {}),
        ...(item.mimeType ? { mimeType: String(item.mimeType) } : {}),
      };
      resourceLinks.push(linkEntry);
      blocks.push(linkEntry);
      if (uri) textParts.push(`[${linkEntry.name}](${uri})`);
    } else if (type === "resource" && item.resource && typeof item.resource === "object") {
      const resEntry = {
        type: "resource",
        uri: String(item.resource.uri || ""),
        mimeType: item.resource.mimeType ? String(item.resource.mimeType) : undefined,
        text: typeof item.resource.text === "string" ? item.resource.text : undefined,
        blobLength: typeof item.resource.blob === "string" ? item.resource.blob.length : undefined,
      };
      resources.push(resEntry);
      blocks.push(resEntry);
      if (resEntry.text) textParts.push(resEntry.text);
      else if (resEntry.uri) textParts.push(`Resource: ${resEntry.uri}`);
    } else {
      blocks.push(item);
      if (typeof item.text === "string") textParts.push(item.text);
    }
  }

  const structuredContent =
    result.structuredContent !== undefined
      ? result.structuredContent
      : result.structured_content !== undefined
        ? result.structured_content
        : null;

  const text = textParts.join("\n\n").trim() || (structuredContent != null ? JSON.stringify(structuredContent, null, 2) : "");
  return { isError, text, blocks, images, resources, resourceLinks, structuredContent };
}

/**
 * Determine if a failed upstream MCP HTTP/RPC response needs a legacy 2025-* session handshake
 * (`initialize` → `notifications/initialized` → `Mcp-Session-Id`).
 */
export function needsMcpSessionInit(status, payload) {
  if (status === 400 || status === 404 || status === 406 || status === 415) return true;
  const errMsg = String(payload?.error?.message || payload?.error || payload?.raw || "");
  return /not initialized|session|mcp-session-id|initialize|unsupported.*version|protocol.*version/i.test(errMsg);
}

/**
 * Parse either `application/json` or `text/event-stream` (SSE) MCP Streamable HTTP responses.
 */
export async function parseMcpPayload(response, expectedId = null) {
  const text = await response.text();
  if (!text) return null;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    try { return JSON.parse(text); } catch { return { raw: text }; }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed); } catch {}
  }
  const messages = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5).trim();
    if (!value || value === "[DONE]") continue;
    try { messages.push(JSON.parse(value)); } catch {}
  }
  if (messages.length) {
    if (expectedId != null) {
      const exact = messages.find(
        (m) => m && String(m.id) === String(expectedId) && (m.result !== undefined || m.error !== undefined)
      );
      if (exact) return exact;
    }
    const rpcMsg = [...messages].reverse().find((m) => m && (m.result !== undefined || m.error !== undefined));
    return rpcMsg || messages[messages.length - 1];
  }
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

/**
 * Build public Client ID Metadata Document (CIMD) JSON per MCP 2026-07-28 authorization spec.
 */
export function buildClientIdMetadataDocument(origin, redirectUris = []) {
  const cleanOrigin = String(origin || "").replace(/\/$/, "");
  const clientId = `${cleanOrigin}/.well-known/mcp-client.json`;
  const uris = redirectUris.length
    ? redirectUris
    : [`${cleanOrigin}/oauth/custom/callback`];
  return {
    client_id: clientId,
    client_name: "NEXUS AI",
    client_uri: "https://nexus-a1.apikeyakhilka.workers.dev/app",
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}
