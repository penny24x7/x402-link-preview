// Link preview check API, paid per call with x402 (USDC on Base).
// GET /api/preview?url=https://example.com
// No X-PAYMENT header -> HTTP 402 with payment requirements (x402 v1, scheme "exact", network "base").
// With a valid X-PAYMENT header -> verify with facilitator, run the check, settle, return JSON.
import { lookup } from "node:dns/promises";
import net from "node:net";

const PAY_TO = "0x58CE8857C67AB6464B4861Aea0F8a94379D7ADaB";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PRICE_ATOMIC = "10000"; // 0.01 USDC (6 decimals)
const FACILITATORS = ["https://facilitator.payai.network", "https://facilitator.mogami.tech"];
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
    description: "Link preview check: will this URL show a large image card on X/Slack/Discord? Returns OG/Twitter tags, image size and a list of problems.",
    mimeType: "application/json",
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    asset: USDC_BASE,
    outputSchema: OUTPUT_SCHEMA,
    extra: { name: "USD Coin", version: "2" },
  };
}

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*",
      "access-control-expose-headers": "X-PAYMENT-RESPONSE", ...headers },
  });

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const s = ip.toLowerCase();
  return s === "::1" || s === "::" || s.startsWith("fc") || s.startsWith("fd") || s.startsWith("fe80") ||
    s.startsWith("::ffff:") && isPrivate(s.slice(7));
}

async function safeFetch(url, limit, hops = 5) {
  for (let i = 0; i <= hops; i++) {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) throw new Error("only http(s) URLs");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivate(a.address))) throw new Error("private or unresolvable host");
    const r = await fetch(u, { redirect: "manual", headers: { "user-agent": UA }, signal: AbortSignal.timeout(12000) });
    if ([301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location")) {
      url = new URL(r.headers.get("location"), u).toString();
      continue;
    }
    const reader = r.body?.getReader();
    const chunks = []; let n = 0;
    while (reader && n < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); n += value.length;
    }
    reader?.cancel().catch(() => {});
    return { final: u.toString(), status: r.status, ctype: r.headers.get("content-type") || "",
      clen: Number(r.headers.get("content-length") || 0), body: Buffer.concat(chunks).subarray(0, limit) };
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

async function facilitator(path, body) {
  let last;
  for (const f of FACILITATORS) {
    try {
      const r = await fetch(f + path, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (r.ok) return j;
      last = j;
    } catch (e) { last = { error: String(e.message || e) }; }
  }
  return last || { error: "facilitator unavailable" };
}

export default async (req) => {
  if (req.method === "OPTIONS")
    return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*",
      "access-control-allow-headers": "X-PAYMENT, content-type", "access-control-allow-methods": "GET, OPTIONS" } });
  const u = new URL(req.url);
  const resource = `${u.origin}${u.pathname}`;
  const reqs = requirements(resource);
  const target = u.searchParams.get("url");
  const header = req.headers.get("x-payment");
  if (!header) return json(402, { x402Version: 1, error: "X-PAYMENT header is required", accepts: [reqs] });
  if (!target || !/^https?:\/\//i.test(target))
    return json(400, { error: "query parameter 'url' (http/https) is required; you were not charged" });
  let payload;
  try { payload = JSON.parse(Buffer.from(header, "base64").toString("utf8")); }
  catch { return json(402, { x402Version: 1, error: "X-PAYMENT is not base64 JSON", accepts: [reqs] }); }
  const body = { x402Version: 1, paymentPayload: payload, paymentRequirements: reqs };
  const v = await facilitator("/verify", body);
  if (!v.isValid) return json(402, { x402Version: 1, error: v.invalidReason || v.error || "payment invalid", accepts: [reqs] });
  let result;
  try { result = await check(target); }
  catch (e) { return json(422, { error: `could not fetch the page: ${String(e.message || e).slice(0, 120)}; payment not settled, you were not charged` }); }
  const s = await facilitator("/settle", body);
  if (!s.success) return json(402, { x402Version: 1, error: s.errorReason || s.error || "settlement failed", accepts: [reqs] });
  return json(200, result, { "X-PAYMENT-RESPONSE": Buffer.from(JSON.stringify(s)).toString("base64") });
};

export const config = { path: "/api/preview" };
