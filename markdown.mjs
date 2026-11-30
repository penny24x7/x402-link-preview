// Web page to clean Markdown, paid per call with x402 (USDC on Base). Built for AI agents / RAG pipelines.
// GET /api/markdown?url=https://example.com/article[&max_chars=20000]
// No payment header -> HTTP 402 with x402 v2 PaymentRequired (PAYMENT-REQUIRED header, base64 JSON; same JSON in body).
// Payment in PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1 legacy) -> verify, fetch+convert, settle, return JSON.
// If the page cannot be fetched or is not HTML/text, the payment is NOT settled (you are not charged).
import { lookup } from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";

const PAY_TO = "0x58CE8857C67AB6464B4861Aea0F8a94379D7ADaB";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICE_ATOMIC = "2000"; // 0.002 USDC (6 decimals)
const FACILITATORS_V1 = ["https://facilitator.payai.network", "https://facilitator.mogami.tech"];
const FACILITATORS_V2 = ["https://facilitator.payai.network", "https://facilitator.daydreams.systems"];
const DESCRIPTION = "Web page to clean Markdown for LLMs/RAG: strips nav, ads, scripts and footers, keeps headings, lists, links, code blocks and tables as text. Returns title, description, word count and markdown.";
const UA = "Mozilla/5.0 (compatible; PennyMarkdown/1.0; +https://penny-link-preview.netlify.app/)";

const OUTPUT_SCHEMA = {
  input: {
    type: "http", method: "GET", discoverable: true,
    queryParams: {
      url: { type: "string", required: true, description: "Public http(s) page URL to convert" },
      max_chars: { type: "number", required: false, description: "Max markdown characters returned (default 20000, max 100000)" },
    },
  },
  output: { url: "string", final_url: "string", http_status: "number", title: "string|null", description: "string|null",
    word_count: "number", truncated: "boolean", markdown: "string" },
};

function requirements(resource) {
  return { scheme: "exact", network: "base", maxAmountRequired: PRICE_ATOMIC, resource, description: DESCRIPTION,
    mimeType: "application/json", payTo: PAY_TO, maxTimeoutSeconds: 60, asset: USDC_BASE, outputSchema: OUTPUT_SCHEMA,
    extra: { name: "USD Coin", version: "2" } };
}
function requirementsV2() {
  return { scheme: "exact", network: "eip155:8453", amount: PRICE_ATOMIC, asset: USDC_BASE, payTo: PAY_TO,
    maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
}
const BAZAAR = {
  info: {
    input: { type: "http", method: "GET", queryParams: { url: "https://example.com" } },
    output: { type: "json", example: { url: "https://example.com", final_url: "https://example.com/", http_status: 200,
      title: "Example Domain", description: null, word_count: 19, truncated: false,
      markdown: "# Example Domain\n\nThis domain is for use in documentation examples without needing permission.\n\n[Learn more](https://iana.org/domains/example)" } },
  },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
    properties: {
      input: { type: "object", properties: {
        type: { type: "string", const: "http" }, method: { type: "string", enum: ["GET"] },
        queryParams: { type: "object", properties: {
          url: { type: "string", description: "Public http(s) page URL to convert" },
          max_chars: { type: "string", description: "Max markdown characters (default 20000, max 100000)" } }, required: ["url"] },
      }, required: ["type", "method"], additionalProperties: false },
      output: { type: "object", properties: { type: { type: "string" }, example: { type: "object" } }, required: ["type"] },
    },
    required: ["input"],
  },
};
function paymentRequired(resource, error) {
  return { x402Version: 2, error,
    resource: { url: resource, description: DESCRIPTION, mimeType: "application/json", serviceName: "Penny Web to Markdown" },
    accepts: [requirementsV2()], extensions: { bazaar: BAZAAR } };
}
const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*",
      "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE", ...headers },
  });

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) ||
      (a === 192 && b === 88 && c === 99);
  }
  if (!net.isIPv6(ip)) return true;
  const s = ip.toLowerCase();
  const m = s.match(/^::ffff:(?:0:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (m) return isPrivate(m[1]);
  if (s.startsWith("::ffff:")) return true; // hex-form mapped address: refuse
  // allow only global unicast 2000::/3, minus documentation/6to4/teredo/NAT64 ranges
  if (!/^[23]/.test(s)) return true;
  return s.startsWith("2001:db8") || s.startsWith("2002:") || /^2001:0?:/.test(s) || s.startsWith("2001::") || s.startsWith("64:ff9b");
}

// Resolve once, refuse private/reserved addresses, then connect to exactly that address
// (pinned lookup) so a second DNS answer cannot redirect the request (DNS rebinding).
function rawGet(u, address, family, limit) {
  const mod = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method: "GET",
      headers: { "user-agent": UA, "accept-encoding": "identity", accept: "*/*" },
      servername: net.isIP(u.hostname.replace(/^\[|\]$/g, "")) ? undefined : u.hostname,
      lookup: (_h, opts, cb) => (opts && opts.all) ? cb(null, [{ address, family }]) : cb(null, address, family),
      timeout: 10000,
    }, (res) => {
      const chunks = []; let n = 0;
      res.on("data", (c) => { if (n < limit) { chunks.push(c); n += c.length; } if (n >= limit) res.destroy(); });
      const done = () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).subarray(0, limit) });
      res.on("end", done); res.on("close", done); res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function safeFetch(url, limit, hops = 5) {
  const deadline = Date.now() + 20000;
  for (let i = 0; i <= hops; i++) {
    if (Date.now() > deadline) throw new Error("timeout");
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) throw new Error("only http(s) URLs");
    if (u.username || u.password) throw new Error("credentials in URL not allowed");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host, { all: true, verbatim: true });
    if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new Error("private or unresolvable host");
    const r = await rawGet(u, addrs[0].address, addrs[0].family, limit);
    const loc = r.headers.location;
    if ([301, 302, 303, 307, 308].includes(r.status) && loc) { url = new URL(loc, u).toString(); continue; }
    return { final: u.toString(), status: r.status, ctype: String(r.headers["content-type"] || ""),
      clen: Number(r.headers["content-length"] || 0) || r.body.length, body: r.body };
  }
  throw new Error("too many redirects");
}
// verify: fail over to the next facilitator only when the request clearly failed in transport
// or with a 5xx. settle: always the SAME facilitator that verified, never a fallback
// (a timed-out settle may already be on chain; sending it elsewhere is unsafe).
async function post(base, path, body) {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

async function verifyWithFailover(body, FACILITATORS) {
  let last = { error: "facilitator unavailable" };
  for (const f of FACILITATORS) {
    try {
      const r = await post(f, "/verify", body);
      if (r.status >= 500) { last = r.json; continue; }
      return { base: f, v: r.json };
    } catch (e) { last = { error: String(e.message || e) }; }
  }
  return { base: null, v: last };
}
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
function need(resource, error, legacy) {
  const pr = paymentRequired(resource, error);
  // body keeps the v2 object; a v1 client that sent X-PAYMENT also gets v1 "accepts" so it can retry.
  const body = legacy ? { ...pr, x402Version: 1, accepts: [requirements(resource)] } : pr;
  return json(402, body, { "PAYMENT-REQUIRED": b64(pr) });
}

// ---------- HTML -> Markdown (no dependencies) ----------
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", hellip: "…",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", middot: "·", bull: "•", laquo: "«", raquo: "»" };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    const v = NAMED[e.toLowerCase()]; return v === undefined ? m : v;
  });
}
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i")); return m ? decode(m[2] ?? m[3] ?? m[4] ?? "") : null; };
function metaContent(html, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const p of [`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']*)`, `<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${k}["']`]) {
    const m = html.match(new RegExp(p, "i")); if (m) return decode(m[1]).trim() || null;
  }
  return null;
}
function absUrl(href, base) { try { const u = new URL(href, base); return /^(https?|mailto):$/.test(u.protocol) ? u.toString() : null; } catch { return null; } }

function pickRegion(html) {
  const grab = (tag) => { const out = []; const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "gi"); let m; while ((m = re.exec(html))) out.push(m[1]); return out; };
  const textLen = (s) => s.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").length;
  for (const tag of ["article", "main"]) {
    const c = grab(tag).sort((a, b) => textLen(b) - textLen(a));
    if (c.length && textLen(c[0]) > 200) return c[0];
  }
  const b = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i);
  return b ? b[1] : html;
}

export function toMarkdown(html, base) {
  let h = html.replace(/<!--[\s\S]*?-->/g, "");
  h = h.replace(/<(script|style|noscript|svg|iframe|template|canvas|form|button|select|object|embed)\b[\s\S]*?<\/\1>/gi, "");
  h = pickRegion(h);
  h = h.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, "");
  const blocks = [];
  const keep = (s) => { blocks.push(s); return `\u0000${blocks.length - 1}\u0000`; };
  h = h.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const lang = (inner.match(/class=["'][^"']*(?:language|lang)-([\w+-]+)/i) || [])[1] || "";
    const code = decode(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).replace(/\n+$/, "");
    return `\n\n${keep("```" + lang + "\n" + code + "\n```")}\n\n`;
  });
  h = h.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, c) => { const t = decode(c.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim(); return t ? keep("`" + t.replace(/`/g, "'") + "`") : ""; });
  h = h.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, t) => `\n\n${"#".repeat(Number(n))} ${t.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}\n\n`);
  h = h.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_m, a, t) => {
    const text = t.replace(/<img\b[^>]*>/gi, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(); const href = absUrl(attr("<a " + a, "href") || "", base);
    if (!text) return ""; return href && !href.startsWith(base + "#") ? `[${text.replace(/[\[\]]/g, "")}](${href})` : text;
  });
  h = h.replace(/<img\b[^>]*>/gi, (t) => { const src = absUrl(attr(t, "src") || "", base); const alt = (attr(t, "alt") || "").replace(/[\[\]\n]/g, " ").trim(); const w = Number(attr(t, "width")) || 999, hh = Number(attr(t, "height")) || 999; return src && alt && w > 64 && hh > 64 ? `![${alt}](${src})` : ""; });
  h = h.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, s) => { const x = s.trim(); return x ? `**${x}**` : ""; });
  h = h.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t, s) => { const x = s.trim(); return x ? `_${x}_` : ""; });
  h = h.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, s) => "\n\n" + s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().replace(/^/, "> ") + "\n\n");
  h = h.replace(/<li\b[^>]*>/gi, "\n- ").replace(/<\/li>/gi, "");
  h = h.replace(/<tr\b[^>]*>/gi, "\n| ").replace(/<\/t[dh]>/gi, " | ").replace(/<t[dh]\b[^>]*>/gi, "");
  h = h.replace(/<br\s*\/?>/gi, "\n").replace(/<hr\b[^>]*>/gi, "\n\n---\n\n");
  h = h.replace(/<\/?(p|div|section|ul|ol|table|thead|tbody|figure|figcaption|dl|dt|dd|details|summary)\b[^>]*>/gi, "\n\n");
  h = decode(h.replace(/<[^>]+>/g, ""));
  h = h.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n- *\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  h = h.replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[Number(i)]);
  return h.trim();
}

export async function convert(url, maxChars) {
  const page = await safeFetch(url, 2000000);
  const ct = page.ctype.toLowerCase();
  const raw = page.body.toString("utf8");
  if (page.status >= 400) throw new Error(`page returned HTTP ${page.status}`);
  let title = null, description = null, md;
  if (ct.includes("html") || (!ct && /<html|<body|<p[\s>]/i.test(raw))) {
    const t = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    title = metaContent(raw, "og:title") || (t ? decode(t[1]).replace(/\s+/g, " ").trim() : null) || null;
    description = metaContent(raw, "og:description") || metaContent(raw, "description");
    md = toMarkdown(raw, page.final);
    if (title && !/^# /.test(md)) md = `# ${title}\n\n${md}`;
  } else if (ct.startsWith("text/") || ct.includes("markdown") || ct.includes("json")) {
    md = raw.trim();
  } else {
    throw new Error(`unsupported content-type '${ct || "unknown"}' (HTML and text only)`);
  }
  if (md.replace(/\s/g, "").length < 40) throw new Error("almost no text in the raw HTML (page may need JavaScript to render)");
  const truncated = md.length > maxChars;
  const out = truncated ? md.slice(0, maxChars) : md;
  return { url, final_url: page.final, http_status: page.status, title, description,
    word_count: (md.match(/\S+/g) || []).length, truncated, markdown: out };
}

export default async (req) => {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*",
      "access-control-allow-headers": "PAYMENT-SIGNATURE, X-PAYMENT, content-type", "access-control-allow-methods": "GET, OPTIONS",
      "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" } });
  const u = new URL(req.url);
  const resource = `${u.origin}${u.pathname}${u.search}`; // exact request URL (query included), price does not depend on it
  const target = u.searchParams.get("url");
  const mc = Math.min(100000, Math.max(500, Number(u.searchParams.get("max_chars")) || 20000));
  const header = req.headers.get("payment-signature") || req.headers.get("x-payment");
  if (!header) return need(resource, "PAYMENT-SIGNATURE header is required", false);
  if (!target || !/^https?:\/\//i.test(target))
    return json(400, { error: "query parameter 'url' (http/https) is required; you were not charged" });
  let payload;
  try { payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")); }
  catch { return need(resource, "payment header is not base64 JSON", false); }
  const v2 = Number(payload && payload.x402Version) === 2;
  const reqs = v2 ? requirementsV2() : requirements(resource);
  const body = { x402Version: v2 ? 2 : 1, paymentPayload: payload, paymentRequirements: reqs };
  const { base, v } = await verifyWithFailover(body, v2 ? FACILITATORS_V2 : FACILITATORS_V1);
  if (!base || v.isValid !== true) return need(resource, v.invalidReason || v.error || "payment invalid", !v2);
  let result;
  try { result = await convert(target, mc); }
  catch (e) { return json(422, { error: `could not convert the page: ${String(e.message || e).slice(0, 140)}; payment not settled, you were not charged` }); }
  let s;
  try { s = (await post(base, "/settle", body)).json; }
  catch (e) {
    return json(502, { error: "settlement outcome unknown (facilitator timeout). Check your wallet history before retrying with a NEW payment; this payment was not reused." });
  }
  if (s.success !== true) return need(resource, s.errorReason || s.error || "settlement failed", !v2);
  const sr = b64(s);
  return json(200, result, v2 ? { "PAYMENT-RESPONSE": sr } : { "X-PAYMENT-RESPONSE": sr });
};

export const config = { path: "/api/markdown" };
