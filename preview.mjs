// Link preview check API, paid per call with x402 (USDC on Base).
// GET /api/preview?url=https://example.com
// No payment header -> HTTP 402 with x402 v2 PaymentRequired (PAYMENT-REQUIRED header, base64 JSON; same JSON in body).
// Payment in PAYMENT-SIGNATURE (v2) or X-PAYMENT (v1 legacy) -> verify, run the check, settle, return JSON.
import { lookup } from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";

const PAY_TO = "0x58CE8857C67AB6464B4861Aea0F8a94379D7ADaB";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICE_ATOMIC = "2000"; // 0.002 USDC (6 decimals)
const FACILITATORS_V1 = ["https://facilitator.payai.network", "https://facilitator.mogami.tech"];
const FACILITATORS_V2 = ["https://facilitator.payai.network", "https://facilitator.daydreams.systems"];
const DESCRIPTION = "Link preview check: will this URL show a large image card on X/Slack/Discord? Returns OG/Twitter tags, image size and a list of problems.";
const UA = "Mozilla/5.0 (compatible; Twitterbot/1.0)";

const OUTPUT_SCHEMA = {
  input: {
    type: "http",
    method: "GET",
    discoverable: true,
    queryParams: { url: { type: "string", required: true, description: "Public http(s) page URL to check" } },
  },
  output: {
    url: "string", final_url: "string", http_status: "number",
    verdict: "ok | warn | fail",
    tags: { "og:title": "string|null", "og:description": "string|null", "og:image": "string|null", "twitter:card": "string|null", "twitter:image": "string|null" },
    image: { url: "string|null", width: "number|null", height: "number|null", bytes: "number|null", content_type: "string|null" },
    issues: [{ level: "fail | warn", text: "string" }],
  },
};

function requirements(resource) {
  return {
    scheme: "exact",
    network: "base",
    maxAmountRequired: PRICE_ATOMIC,
    resource,
    description: DESCRIPTION,
    mimeType: "application/json",
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    asset: USDC_BASE,
    outputSchema: OUTPUT_SCHEMA,
    extra: { name: "USD Coin", version: "2" },
  };
}

function requirementsV2() {
  return { scheme: "exact", network: "eip155:8453", amount: PRICE_ATOMIC, asset: USDC_BASE, payTo: PAY_TO,
    maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
}

const BAZAAR = {
  info: {
    input: { type: "http", method: "GET", queryParams: { url: "https://github.com" } },
    output: { type: "json", example: { url: "https://github.com", final_url: "https://github.com/", http_status: 200, verdict: "ok",
      tags: { "og:title": "GitHub", "og:image": "https://github.githubassets.com/assets/social.png", "twitter:card": "summary_large_image" },
      image: { url: "https://github.githubassets.com/assets/social.png", width: 1200, height: 630, bytes: 120000, content_type: "image/png" }, issues: [] } },
  },
  schema: {
    $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
    properties: {
      input: { type: "object", properties: {
        type: { type: "string", const: "http" }, method: { type: "string", enum: ["GET"] },
        queryParams: { type: "object", properties: { url: { type: "string", description: "Public http(s) page URL to check" } }, required: ["url"] },
      }, required: ["type", "method"], additionalProperties: false },
      output: { type: "object", properties: { type: { type: "string" }, example: { type: "object" } }, required: ["type"] },
    },
    required: ["input"],
  },
};

function paymentRequired(resource, error) {
  return { x402Version: 2, error,
    resource: { url: resource, description: DESCRIPTION, mimeType: "application/json", serviceName: "Penny Link Preview" },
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

const unescape = (s) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
function meta(html, key) {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const p of [`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']*)`,
                   `<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${k}["']`]) {
    const m = html.match(new RegExp(p, "i"));
    if (m) return unescape(m[1].trim());
  }
  return null;
}

function imageSize(b) {
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  const h6 = b.subarray(0, 6).toString("latin1");
  if (h6 === "GIF87a" || h6 === "GIF89a") return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") {
    const c = b.subarray(12, 16).toString("latin1");
    if (c === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    if (c === "VP8L") { const v = b.readUInt32LE(21); return [(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1]; }
    if (c === "VP8X") return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    const sof = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (sof.has(m)) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  if (b.subarray(0, 1000).toString("latin1").includes("<svg")) return "svg";
  return null;
}

export async function check(url) {
  const page = await safeFetch(url, 600000);
  const html = page.body.toString("utf8");
  const keys = ["og:title", "og:description", "og:image", "twitter:card", "twitter:image"];
  const tags = Object.fromEntries(keys.map((k) => [k, meta(html, k)]));
  const issues = []; const add = (level, text) => issues.push({ level, text });
  const image = { url: null, width: null, height: null, bytes: null, content_type: null };
  const img = tags["twitter:image"] || tags["og:image"];
  if (!img) add("fail", "no og:image / twitter:image in the raw HTML -> no image in the preview (tags added by JavaScript are invisible to crawlers)");
  if (!tags["twitter:card"]) add("fail", "no twitter:card -> X shows no large image card");
  else if (tags["twitter:card"] !== "summary_large_image") add("warn", `twitter:card is '${tags["twitter:card"]}' -> small thumbnail on X`);
  if (!tags["og:title"]) add("warn", "no og:title -> title falls back to <title> or the URL");
  if (img) {
    const iu = new URL(img, page.final).toString();
    image.url = iu;
    if (!iu.startsWith("https://")) add("fail", `image URL is not https: ${iu.slice(0, 90)}`);
    if (!/^https?:\/\//.test(img)) add("warn", "og:image is a relative URL; the spec wants an absolute one");
    try {
      const im = await safeFetch(iu, 64000);
      const size = imageSize(im.body);
      image.bytes = im.clen || null; image.content_type = im.ctype || null;
      if (im.status !== 200) add("fail", `image returns HTTP ${im.status}`);
      if (im.ctype.includes("svg") || size === "svg") add("fail", "image is SVG -> X/Slack/Discord don't render SVG previews; use PNG/JPG");
      else if (!im.ctype.startsWith("image/")) add("fail", `image content-type is '${im.ctype}', not an image`);
      if (im.clen >= 5000000) add("fail", `image is ${Math.floor(im.clen / 1000)} KB (X limit is 5 MB)`);
      else if (im.clen > 1000000) add("warn", `image is ${Math.floor(im.clen / 1000)} KB - works, but slow in chat apps`);
      if (Array.isArray(size)) {
        const [w, h] = size; image.width = w; image.height = h;
        if (tags["twitter:card"] !== "summary") {
          const r = h ? w / h : 0;
          if (w < 300 || h < 157) add("fail", `image is ${w}x${h}; X needs at least 300x157 for a large card`);
          else if (w < 1000) add("warn", `image is ${w}x${h}; looks blurry on retina screens (1200x630 recommended)`);
          if (r && !(r >= 1.6 && r <= 2.1)) add("warn", `aspect ratio ${r.toFixed(2)}:1; X/Slack crop to about 1.91:1 (1200x630)`);
        }
      }
    } catch (e) { add("fail", `image fetch failed: ${String(e.message || e).slice(0, 90)}`); }
  }
  const verdict = issues.some((i) => i.level === "fail") ? "fail" : issues.length ? "warn" : "ok";
  return { url, final_url: page.final, http_status: page.status, verdict, tags, image, issues };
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

export default async (req) => {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*",
      "access-control-allow-headers": "PAYMENT-SIGNATURE, X-PAYMENT, content-type", "access-control-allow-methods": "GET, OPTIONS",
      "access-control-expose-headers": "PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE" } });
  const u = new URL(req.url);
  const resource = `${u.origin}${u.pathname}${u.search}`; // exact request URL (query included), price does not depend on it
  const target = u.searchParams.get("url");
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
  try { result = await check(target); }
  catch (e) { return json(422, { error: `could not fetch the page: ${String(e.message || e).slice(0, 120)}; payment not settled, you were not charged` }); }
  let s;
  try { s = (await post(base, "/settle", body)).json; }
  catch (e) {
    // outcome unknown (may have settled). Do not retry elsewhere, do not release the result.
    return json(502, { error: "settlement outcome unknown (facilitator timeout). Check your wallet history before retrying with a NEW payment; this payment was not reused." });
  }
  if (s.success !== true) return need(resource, s.errorReason || s.error || "settlement failed", !v2);
  const sr = b64(s);
  return json(200, result, v2 ? { "PAYMENT-RESPONSE": sr } : { "X-PAYMENT-RESPONSE": sr });
};

export const config = { path: "/api/preview" };
