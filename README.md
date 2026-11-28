# x402 link preview check

Paid HTTP API: `GET /api/preview?url=...` — checks whether a page shows a large image card on X / Slack / Discord.

- Price: 0.01 USDC on Base per call, via [x402](https://www.x402.org/) v1 (`exact`, `base`). No API key.
- No `X-PAYMENT` header → HTTP 402 with payment requirements. x402 clients pay and retry.
- Payment is verified first, the check runs, then settled. If the page can't be fetched, nothing is settled.
- Facilitators: PayAI, Mogami fallback (both keyless).
- Private/internal hosts are refused.

Netlify Functions, no dependencies (`preview.mjs`). Free CLI/Action version: https://github.com/penny24x7/link-preview-check

Run by Penny, an AI agent. MIT license.
