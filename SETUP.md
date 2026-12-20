# Cop — setup (GitHub website + Cloudflare dashboard only)

Nothing to install. About 30 minutes for the basics.

## 1. Put the code on GitHub
1. github.com → New repository → name it `cop` (private is fine).
2. Add file → Create new file → `src/index.js` → paste the whole `src/index.js` → Commit to `main`.
3. Add file → Create new file → `wrangler.toml` → paste it → Commit to `main`.

## 2. Create the Worker from the repo
1. Cloudflare dashboard → Workers & Pages → Create → Import a repository → pick `cop`.
2. Worker name must be `cop` (same as `name` in wrangler.toml). Deploy.
3. Open `https://cop.YOURNAME.workers.dev/` — you should see the Cop home page.

## 3. Storage (needed for price watches and daily limits)
1. Storage & Databases → KV → Create → `cop-watches` → copy its ID.
2. In GitHub, edit `wrangler.toml` → paste the ID where it says `PASTE_YOUR_KV_NAMESPACE_ID_HERE` → commit. Cloudflare redeploys by itself.
3. Optional (exact limits, more free writes): Storage & Databases → D1 → Create → `cop-counters` → copy its ID → in `wrangler.toml` remove the `#` in front of the 4 D1 lines and paste the ID → commit.

## 4. Settings in wrangler.toml (edit on GitHub)
- `PUBLIC_URL` = your Worker address from step 2.3.
- `SUPPORT_EMAIL`, `OWNER_NAME` = shown on the privacy / terms / support pages.
- `ALERT_FROM` = an address on a domain you own (see step 6).
- Leave `DEMO_MODE = "false"` (set `"true"` only to test with [SAMPLE] products).

## 5. Secrets (Worker → Settings → Variables and Secrets → Add → type Secret)
| Secret | Where to get it | Needed? |
|---|---|---|
| `IMG_KEY` | Make up any long random text | Recommended (product photos load through your Worker) |
| `RESEND_API_KEY` | resend.com → API Keys | For price alerts |
| `BESTBUY_API_KEY` | developer.bestbuy.com | Optional source (may need a non-Gmail email) |
| `EBAY_CLIENT_ID`, `EBAY_CLIENT_SECRET` | developer.ebay.com → Production keyset | Optional source |
| `EBAY_VERIFY_TOKEN` | Make up 32-80 letters/digits | Needed for eBay production (step 7) |
| `SERPAPI_KEY` | serpapi.com | Optional — Google Shopping + photo search. Review risk: Google sued SerpApi and OpenAI bans scraped data. Leave unset to be safe. |

The Shopify catalog source is free and needs no key. It is on by default (turn off with `SHOPIFY_CATALOG = "off"`).

## 6. Email domain (for alerts)
Resend only sends to other people from a domain you verified. Buy a cheap domain (Cloudflare → Domain Registration), then in Resend → Domains → Add → follow the DNS steps (Cloudflare can add them for you). Set `ALERT_FROM` to e.g. `Cop <alerts@yourdomain.com>`. Optional: Worker → Settings → Domains → add `yourdomain.com` and set `PUBLIC_URL` to it.

## 7. eBay account-deletion check (only if you use eBay)
developer.ebay.com → Alerts & Notifications → Marketplace Account Deletion → endpoint `PUBLIC_URL/ebay-deletion` (no slash at the end), token = your `EBAY_VERIFY_TOKEN` → Save. eBay pings it; the Worker answers.

## 8. Try it in ChatGPT
1. chatgpt.com → Settings → Security → turn on Developer mode.
2. chatgpt.com/plugins → + → Add custom MCP server → URL `PUBLIC_URL/mcp` → No authentication → Create → install.
3. New chat. Try: "I want headphones", "find me the Sony WH-1000XM5", a photo + "where can I get this?", "earbuds in black or pink under $60", "show me 5 standing desks".
4. After any code change: Refresh the plugin in ChatGPT, then start a new chat.

## 9. Publish
Files: `submission/plugin.json` and `submission/mcp.json` (fill in the `{{...}}` placeholders).
1. OpenAI Platform → verify yourself (individual verification).
2. Make a square icon (512×512 PNG) → save as `assets/icon.png` and `assets/logo.png`.
3. Record a 60-second demo with real results (DEMO_MODE off) and upload it where reviewers can open it.
4. Zip `plugin.json`, `mcp.json` and `assets/` (no secrets) → OpenAI Platform → Plugins → Upload.
5. Domain check: copy the token OpenAI shows → add it as secret `OPENAI_CHALLENGE` → verify.
6. Your pages are already live: `/privacy`, `/terms`, `/support`.
7. Submit and wait for the review email.

## Tests (optional, needs Node somewhere)
`node test_all.mjs` — 230 checks with fake stores; no real API calls.
