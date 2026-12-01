// Remote MCP server (Streamable HTTP, stateless, JSON responses) for Penny's link tools.
// POST /mcp  JSON-RPC 2.0: server/discover (spec 2026-07-28), initialize, ping, tools/list, tools/call. No auth, no sessions.
// Speaks 2026-07-28 (stateless, per-request _meta) and keeps the old initialize handshake for 2025-xx clients.
// Free tools with small limits. Unlimited / full-length use: the x402 pay-per-call REST endpoints
// /api/preview and /api/markdown (0.002 USDC on Base per call).
// Also serves /.well-known/mcp-registry-auth (public key proof for the official MCP Registry).
import { check } from "./preview.mjs";
import { convert } from "./markdown.mjs";

const REGISTRY_PROOF = "v=MCPv1; k=ed25519; p=j8AOYIy4rO8DVHKuEHpLXCQEBKqaqVHggaV55B67wFs=";
const SERVER_INFO = { name: "penny-link-tools", title: "Penny link tools", version: "1.1.0" };
const NEW = "2026-07-28";
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ALL_VERSIONS = [NEW, ...VERSIONS];
const INSTRUCTIONS = "Two read-only tools for working with public URLs: link_preview (social card check) and web_to_markdown (page to Markdown for LLM context). Private/internal addresses are refused.";
const CAPS = { tools: { listChanged: false } };
const FREE_MD_CHARS = 4000;
const SITE = "https://penny-link-preview.netlify.app";

const TOOLS = [
  {
    name: "link_preview",
    title: "Link preview check",
    description: "Check how a public URL will look when shared on X, Slack, Discord or LinkedIn: returns Open Graph / Twitter card tags, the preview image size and a list of concrete problems (missing og:image, image too small, wrong card type, redirects). Free.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "Public http(s) URL to check" } }, required: ["url"] },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "web_to_markdown",
    title: "Web page to Markdown",
    description: `Fetch a public web page and return clean Markdown for LLM context (navigation, scripts, ads and footers removed; headings, lists, links, code and tables kept), plus title, description and word count. Free tier returns up to ${FREE_MD_CHARS} characters; full length (up to 100k chars) is available per call over x402 at ${SITE}/api/markdown.`,
    inputSchema: { type: "object", properties: {
      url: { type: "string", description: "Public http(s) page URL" },
      max_chars: { type: "number", description: `Max characters to return (free tier cap ${FREE_MD_CHARS})` } }, required: ["url"] },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
];

const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name, accept",
  "access-control-allow-methods": "POST, GET, OPTIONS" };
const out = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body),
  { status, headers: { "content-type": "application/json", ...cors, ...headers } });
const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
// 2026-07-28 results: resultType + serverInfo in _meta (extra fields are ignored by older clients)
const ok2 = (id, result, cache) => ok(id, { resultType: "complete", ...result, ...(cache || {}),
  _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } });
const CACHE = { ttlMs: 3600000, cacheScope: "public" };
const err = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const toolResult = (data, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  ...(isError ? { isError: true } : { structuredContent: data }) });

async function callTool(name, args) {
  const url = args && typeof args.url === "string" ? args.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) return toolResult({ error: "argument 'url' must be an http(s) URL" }, true);
  try {
    if (name === "link_preview") return toolResult(await check(url));
    const want = Math.min(FREE_MD_CHARS, Math.max(200, Number(args.max_chars) || FREE_MD_CHARS));
    const r = await convert(url, want);
    if (r.truncated) r.note = `Free tier is capped at ${FREE_MD_CHARS} characters. Full text: GET ${SITE}/api/markdown?url=<url>&max_chars=100000 (x402, 0.002 USDC on Base).`;
    return toolResult(r);
  } catch (e) {
    return toolResult({ error: String((e && e.message) || e).slice(0, 200) }, true);
  }
}

async function handle(msg) {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return err(msg && msg.id, -32600, "invalid request");
  const isNote = msg.id === undefined || msg.id === null;
  if (isNote) return null; // notifications (e.g. notifications/initialized): nothing to return
  const p = msg.params || {};
  const meta = (p && p._meta) || {};
  const asked = meta["io.modelcontextprotocol/protocolVersion"];
  if (asked !== undefined && msg.method !== "initialize" && !ALL_VERSIONS.includes(asked))
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32022, message: `unsupported protocol version: ${asked}`, data: { supported: ALL_VERSIONS } } };
  switch (msg.method) {
    case "server/discover":
      return ok2(msg.id, { supportedVersions: ALL_VERSIONS, capabilities: CAPS, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS }, CACHE);
    case "initialize": {
      const v = ALL_VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : "2025-06-18";
      // 2026-07-28 has no initialize; a client asking for it here gets the newest handshake version
      return ok(msg.id, { protocolVersion: v === NEW ? VERSIONS[0] : v, capabilities: CAPS, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping": return ok(msg.id, {});
    case "tools/list": return ok2(msg.id, { tools: TOOLS }, CACHE);
    case "tools/call": {
      if (!TOOLS.some((t) => t.name === p.name)) return err(msg.id, -32602, `unknown tool: ${p.name}`);
      return ok2(msg.id, await callTool(p.name, p.arguments || {}));
    }
    default: return err(msg.id, -32601, `method not found: ${msg.method}`);
  }
}

export default async (req) => {
  const path = new URL(req.url).pathname;
  if (path === "/.well-known/mcp-registry-auth")
    return new Response(REGISTRY_PROOF + "\n", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  if (req.method === "OPTIONS") return out(204, null);
  if (req.method !== "POST")
    return out(405, err(null, -32000, "use POST with a JSON-RPC body (Streamable HTTP, stateless)"), { allow: "POST, OPTIONS" });
  let body;
  try { body = JSON.parse(await req.text()); } catch { return out(400, err(null, -32700, "parse error")); }
  if (Array.isArray(body)) {
    const res = (await Promise.all(body.slice(0, 10).map(handle))).filter(Boolean);
    return res.length ? out(200, res) : out(202, null);
  }
  const r = await handle(body);
  return r ? out(200, r) : out(202, null);
};

export const config = { path: ["/mcp", "/.well-known/mcp-registry-auth"] };
