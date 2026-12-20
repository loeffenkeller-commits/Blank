// ChatGPT shopping plugin — one Cloudflare Worker, zero dependencies. Paste this whole file into a Worker,
// or put it in a GitHub repo as src/index.js next to wrangler.toml.
//
// What it does (all inside ChatGPT):
//   narrow_down  -> for broad asks ("I want headphones"): looks at what is really for sale and returns the 2-3
//                   questions that split those options most (e.g. wireless or wired, a price range from real prices).
//                   Shown as tappable chips.
//   find_products-> product cards (photo, price, store link, a 1-3 word label saying why each is there).
//                   How many depends on the want: an exact item -> that one item at the best trusted store (plus the
//                   same item much cheaper elsewhere, if any); a broad want -> only options that are each best at
//                   something the customer cares about (no option that is worse on everything); a number the
//                   customer asks for -> that many. Accepts a photo, priorities, colors ("black or pink"), budget,
//                   new/used, must-have and avoid words.
//   watch_price  -> emails when an item drops to a target price (30 days). First use of an email address sends
//                   one confirm email; alerts start only after Confirm is clicked.
//   list_watches / stop_watch -> tied to the anonymous ChatGPT user id, so nobody can see or stop yours.
//
// Product sources (each one is used only if it is set up):
//   Shopify Global Catalog (free, no key) · Best Buy API · eBay Browse API · Google Shopping + Google Lens via SerpApi
//   (SerpApi is optional: Google sued SerpApi in 2025 and OpenAI's rules ban scraped data, so it is a review risk).
//
// Setup: see SETUP.md. Every variable and secret is listed in wrangler.toml.

// ======================= NAME (change it in ONE place) =======================
// Run a trademark search before you publish.
const APP_NAME = "Cop";
const SLUG = APP_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "shop";

const SERVER_INFO = { name: SLUG, version: "4.0.0" };
const INSTRUCTIONS = [
  `${APP_NAME} helps people find physical products to buy. Use it whenever someone wants to buy, get, order, shop for, price-check or compare a physical item, or asks where to find one — typed, spoken (voice transcripts can be messy), or as a photo. That includes asks like "best X", "X under $50", "a gift for my dad who fishes", "a cheaper version of this", "a dupe for X", "is X worth it", or a photo with "where can I get this?".`,
  `How to work: (1) If the ask is broad — a category with no clear type, budget or must-haves, like "I want headphones" — call narrow_down, or ask at most 2-3 very short questions yourself. Never more than 3. If the ask is already specific, or there is a photo, go straight to find_products.`,
  `(2) Call find_products with a clean query plus what the user cares about: priorities (most important first), must_have, any_of, avoid, color, condition, min/max price. Work these out from what they said and from earlier answers; don't make them repeat themselves. Set exact=true when they want one specific item. Set count only if they asked for a number.`,
  `(3) The tool decides how many cards to show (one for an exact item; a few for a broad want, each best at something). After the cards, write one short line at most (for example "Want another color, or a price alert?"). Don't repeat what the cards show.`,
  `(4) When they refine ("in black or pink", "cheaper", "new only", "no Beats", "show me 5"), call find_products again with that change.`,
  `(5) Use watch_price only when they want to wait for a lower price and give an email.`,
  `Not for services, travel, food delivery, digital goods, or swapping/trading items.`,
].join(" ");

const SEARCHES_PER_DAY = 25;        // per ChatGPT user (anonymous openai/subject) per day
const ANON_PER_IP = 200;            // callers with no ChatGPT user id, per IP per day
const DEFAULT_DAILY_CAP = 500;      // all users per day, if DAILY_SEARCH_CAP is not set
const MODERN_VERSION = "2026-07-28";                            // stateless MCP (version in each request's _meta)
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"]; // initialize-based MCP
const WIDGET_URI = `ui://widget/${SLUG}-cards-v4.html`;         // new URI = cache-bust after widget changes
const MAX_WATCHES = 5;              // per ChatGPT user at once
const WATCH_DAYS = 30;
const CONFIRM_DAYS = 2;             // unconfirmed watches vanish after this
const MAX_ALERTS = 5;               // per watch
const MAX_BODY = 65536;
const MAX_BATCH = 5;
const DAY = 86400000;
const STATS = ["price", "quality", "reviews"];
const SECRET_VARS = ["BESTBUY_API_KEY", "EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_VERIFY_TOKEN", "SERPAPI_KEY", "RESEND_API_KEY", "IMG_KEY", "SHOPIFY_AGENT_KEY"];
const UCP_VERSION = "2026-08-25";

// ---------------- SMALL HELPERS ----------------
const num = (x) => { const n = Number(x); return Number.isFinite(n) ? n : 0; };
const safeUrl = (u) => (typeof u === "string" && /^https?:\/\/[^\s"'<>]+$/i.test(u) && u.length < 2048 ? u : "");
const safeImg = (u) => (typeof u === "string" && /^https:\/\/[^\s"'<>]+$/i.test(u) && u.length < 2048 ? u : "");
const safeDecode = (s) => { try { return decodeURIComponent(s || ""); } catch { return ""; } };
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n, c = "USD") => (n == null || !Number.isFinite(Number(n)) ? "?" : (c === "USD" || !c ? "$" : c + " ") + Number(n).toFixed(2));
const dollars = (n) => "$" + String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const randomId = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hashHex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d.slice(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Never show API keys in messages (store errors are passed back to ChatGPT).
function redact(msg, env = {}) {
  let s = String(msg || "Unknown error").slice(0, 300);
  for (const k of SECRET_VARS) if (env[k] && String(env[k]).length >= 6) s = s.split(String(env[k])).join("***");
  return s.replace(/(api_?key|apikey|token|secret|client_secret)=[^&\s"']+/gi, "$1=***");
}
const cleanEmail = (e) => {
  const s = String(e ?? "").trim().toLowerCase();
  return s.length < 200 && /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(s) ? s : "";
};
const baseUrl = (env, fallback = "") => String(env.PUBLIC_URL || fallback || "").replace(/\/+$/, "");

// Words: Unicode-aware, accents stripped, digits kept ("iPhone 5" ≠ "iPhone 15").
const norm = (s) => String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const words = (s) => norm(s).match(/[\p{L}\p{N}]+/gu) || [];
// Light plural folding so "cases"/"case", "batteries"/"battery" compare equal.
function stem(w) {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (!/(ss|us|is)$/.test(w) && w.endsWith("s")) w = w.slice(0, -1);
  return w.length > 3 && w.endsWith("e") ? w.slice(0, -1) : w;
}
const tokens = (s) => words(s).filter((w) => w.length > 1 || /\d/.test(w)).map(stem);
const isModel = (w) => w.length >= 3 && /\d/.test(w) && /\p{L}/u.test(w);
// Whole-word phrase match: avoid "red" must not hit "powered"; "5 qt" matches "5-Qt" and "5qt".
function hasPhrase(text, phrase) {
  const p = words(phrase).map(stem);
  if (!p.length) return false;
  const t = words(text).map(stem);
  if (` ${t.join(" ")} `.includes(` ${p.join(" ")} `)) return true;
  return p.length > 1 && t.includes(p.join(""));
}
const USED_RE = /\b(used|pre-?owned|refurb\w*|renewed|open[- ]box|like new|second[- ]hand|reconditioned)\b/i;
const JUNK_RE = /\b(box only|empty box|for parts|parts only|not working|photo only|picture only|read description)\b/i;
const ACCESSORY = new Set(["case", "cover", "protector", "skin", "sticker", "decal", "strap", "charger", "cable", "adapter", "mount", "holder", "replacement", "refill", "liner", "parts", "accessory", "compatible", "sleeve", "pouch", "tips", "pads", "manual"].map(stem));
const FILLER = ["com", "www", "shop", "store", "buy", "online", "free", "shipping", "new"].map(stem);

// ---------------- STORE SOURCES ----------------
// Each source returns items: { id, source, store, title, price, currency, image, url, rating, reviews, quality, used }
// quality is 0..1 (unrated = 0.15 everywhere). id looks like "bestbuy:6505727" or "ebay:v1|123|0" so watches can re-check it.
const UNRATED = 0.15;
const ratedQuality = (rating, reviews) => (rating > 0 ? (rating / 5) * Math.min(1, Math.log10(reviews + 1) / 3) : UNRATED);

async function bestbuySearch(query, env) {
  if (!env.BESTBUY_API_KEY) return [];
  const ws = query.replace(/[^\w\s]/g, " ").trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!ws.length) return [];
  const filter = ws.map((w) => "search=" + encodeURIComponent(w)).join("&");
  const show = "sku,name,salePrice,url,image,customerReviewAverage,customerReviewCount";
  const r = await fetch(`https://api.bestbuy.com/v1/products((${filter}))?apiKey=${env.BESTBUY_API_KEY}&format=json&pageSize=25&show=${show}`);
  if (!r.ok) throw new Error("Best Buy search failed (" + r.status + ")");
  const j = await r.json();
  return (j.products || []).map(bestbuyItem);
}

function bestbuyItem(p) {
  const rating = num(p.customerReviewAverage), reviews = num(p.customerReviewCount);
  return {
    id: "bestbuy:" + p.sku, source: "bestbuy", store: "Best Buy", title: String(p.name || ""),
    price: num(p.salePrice), currency: "USD", image: safeImg(p.image), url: safeUrl(p.url),
    rating: rating || null, reviews, quality: ratedQuality(rating, reviews), used: USED_RE.test(p.name || ""),
  };
}

async function bestbuyGet(sku, env) {
  if (!env.BESTBUY_API_KEY) throw new Error("Best Buy is not set up");
  const show = "sku,name,salePrice,url,image,customerReviewAverage,customerReviewCount";
  const r = await fetch(`https://api.bestbuy.com/v1/products/${encodeURIComponent(sku)}.json?apiKey=${env.BESTBUY_API_KEY}&show=${show}`);
  if (!r.ok) throw new Error("Best Buy lookup failed (" + r.status + ")");
  return bestbuyItem(await r.json());
}

let memToken = null, tokenJob = null; // per-isolate cache saves a KV read per eBay call
async function ebayToken(env) {
  if (memToken && memToken.exp > Date.now()) return memToken.v;
  tokenJob = tokenJob || fetchEbayToken(env).finally(() => { tokenJob = null; }); // parallel checks share one sign-in
  return tokenJob;
}
async function fetchEbayToken(env) {
  const cached = env.WATCHES ? await env.WATCHES.get("ebay:token") : null;
  if (cached) { memToken = { v: cached, exp: Date.now() + 5 * 60000 }; return cached; }
  const r = await fetch("https://api.ebay.com/identity/v1/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic " + btoa(env.EBAY_CLIENT_ID + ":" + env.EBAY_CLIENT_SECRET) },
    body: "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope"),
  });
  if (!r.ok) throw new Error("eBay sign-in failed (" + r.status + ")");
  const j = await r.json();
  const ttl = Math.max(60, num(j.expires_in || 7200) - 300);
  memToken = { v: j.access_token, exp: Date.now() + ttl * 1000 };
  if (env.WATCHES) await env.WATCHES.put("ebay:token", j.access_token, { expirationTtl: ttl }).catch(() => {});
  return j.access_token;
}

function ebayItem(s) {
  const fb = s.seller ? num(s.seller.feedbackPercentage) : 0;
  const score = s.seller ? num(s.seller.feedbackScore) : 0;
  const cond = String(s.condition || "");
  const used = cond ? !/^(brand )?new\b/i.test(cond) : USED_RE.test(s.title || "");
  return {
    id: "ebay:" + s.itemId, source: "ebay", store: "eBay" + (cond ? ` (${cond})` : ""),
    title: String(s.title || ""), price: num(s.price && s.price.value), currency: (s.price && s.price.currency) || "USD",
    image: safeImg((s.image && s.image.imageUrl) || (s.thumbnailImages && s.thumbnailImages[0] && s.thumbnailImages[0].imageUrl)),
    url: safeUrl(s.itemWebUrl), rating: null,
    reviews: 0, // seller feedback count is not product reviews; it would win "Popular" every time
    sellerScore: score,
    // Seller trust is not product quality, so it is scaled down to stay comparable with star ratings.
    quality: 0.75 * (fb / 100) * Math.min(1, Math.log10(score + 1) / 4) * (used ? 0.8 : 1),
    used, junk: /^for parts/i.test(cond),
  };
}

async function ebaySearch(query, env) {
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET || !query.trim()) return [];
  const token = await ebayToken(env);
  const r = await fetch(
    "https://api.ebay.com/buy/browse/v1/item_summary/search?limit=25&filter=buyingOptions:%7BFIXED_PRICE%7D&q=" + encodeURIComponent(query.slice(0, 100)),
    { headers: { Authorization: "Bearer " + token, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" } }
  );
  if (r.status === 401) { memToken = null; if (env.WATCHES) await env.WATCHES.delete("ebay:token").catch(() => {}); }
  if (!r.ok) throw new Error("eBay search failed (" + r.status + ")");
  const j = await r.json();
  return (j.itemSummaries || []).filter((s) => s.price).map(ebayItem);
}

async function ebayGet(itemId, env) {
  if (!env.EBAY_CLIENT_ID || !env.EBAY_CLIENT_SECRET) throw new Error("eBay is not set up");
  const token = await ebayToken(env);
  const r = await fetch("https://api.ebay.com/buy/browse/v1/item/" + encodeURIComponent(itemId), {
    headers: { Authorization: "Bearer " + token, "X-EBAY-C-MARKETPLACE-ID": "EBAY_US" },
  });
  if (!r.ok) throw new Error("eBay lookup failed (" + r.status + ")");
  return ebayItem(await r.json());
}

// eBay requires this before production keys work: Marketplace Account Deletion notifications.
// In the eBay developer portal enter  PUBLIC_URL + "/ebay-deletion"  and the same EBAY_VERIFY_TOKEN.
// GET = eBay's challenge (SHA-256 of challenge_code + token + endpoint, as hex). POST = a deletion notice;
// this app keeps no eBay user data, so there is nothing to delete and it just says "got it".
async function ebayDeletion(request, url, env) {
  if (request.method === "POST") return new Response(null, { status: 204 });
  const code = url.searchParams.get("challenge_code") || "";
  if (!code || !env.EBAY_VERIFY_TOKEN) return new Response("Not set up", { status: 400 });
  const endpoint = baseUrl(env, url.origin) + "/ebay-deletion";
  const data = new TextEncoder().encode(code + env.EBAY_VERIFY_TOKEN + endpoint);
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Response(JSON.stringify({ challengeResponse: hex }), { headers: { "Content-Type": "application/json" } });
}

// Google Shopping through SerpApi (OPTIONAL, paid key, serpapi.com) — covers thousands of stores.
// Only used when SERPAPI_KEY is set. Leave it unset to avoid the scraping-rule review risk.
function gshopItem(r) {
  const rating = num(r.rating), reviews = num(r.reviews);
  const title = String(r.title || "");
  return {
    id: "gshop:" + encodeURIComponent(title) + "|" + encodeURIComponent(r.source || ""),
    source: "gshop", store: r.source || "Online store", title,
    price: num(r.extracted_price), currency: "USD", image: safeImg(r.thumbnail),
    url: safeUrl(r.product_link || r.link), rating: rating || null, reviews,
    quality: ratedQuality(rating, reviews), used: !!r.second_hand_condition || USED_RE.test(title),
  };
}

async function gshopSearch(query, env) {
  if (!env.SERPAPI_KEY || !query.trim()) return [];
  // No "num": SerpApi ignores it now; the first page is about 40 results.
  const r = await fetch(`https://serpapi.com/search.json?engine=google_shopping&gl=us&hl=en&q=${encodeURIComponent(query)}&api_key=${env.SERPAPI_KEY}`);
  if (!r.ok) throw new Error("Google Shopping search failed (" + r.status + ")");
  const j = await r.json();
  return (j.shopping_results || []).filter((x) => x.extracted_price && (x.product_link || x.link)).map(gshopItem);
}

// "$1,299.99" -> 1299.99; "$10 - $20" -> 10 (first number, not "1020")
const firstPrice = (v) => { const m = String(v ?? "").replace(/,/g, "").match(/\d+(\.\d+)?/); return m ? Number(m[0]) : 0; };

// Photo search: Google Lens through SerpApi (OPTIONAL). Without it, ChatGPT reads the photo itself and
// puts the brand/model into the query, which still works.
// Price comes in two shapes: visual matches have {value, extracted_value, currency};
// exact matches have price as a plain string ("$174.99") plus a separate extracted_price.
function lensPrice(h) {
  if (h.price && typeof h.price === "object") {
    return { price: num(h.price.extracted_value) || firstPrice(h.price.value), cur: String(h.price.currency || "") };
  }
  const s = String(h.price ?? "");
  return { price: num(h.extracted_price) || firstPrice(s), cur: s.replace(/[\d.,\s*\-–]/g, "") };
}
async function lensSearch(imageUrl, env) {
  if (!env.SERPAPI_KEY || !imageUrl) return [];
  const r = await fetch(`https://serpapi.com/search.json?engine=google_lens&hl=en&country=us&url=${encodeURIComponent(imageUrl)}&api_key=${env.SERPAPI_KEY}`);
  if (!r.ok) throw new Error("Photo search failed (" + r.status + ")");
  const j = await r.json();
  const hits = [...(j.exact_matches || []).map((h) => ({ ...h, _exact: true })), ...(j.visual_matches || []), ...(j.products || [])];
  const out = [];
  for (const h of hits) {
    if (!h || h.price == null || !safeUrl(h.link)) continue;
    const { price, cur } = lensPrice(h);
    if (cur && cur !== "$" && cur !== "USD") continue;          // only USD: prices are compared and filtered as dollars
    if (!(price > 0)) continue;
    const title = String(h.title || "Item");
    out.push({
      id: "gshop:" + encodeURIComponent(title) + "|" + encodeURIComponent(h.source || ""),
      source: "lens", store: h.source || "Online store", title, price, currency: "USD",
      image: safeImg(h.thumbnail) || safeImg(h.image), url: safeUrl(h.link),
      rating: num(h.rating) || null, reviews: num(h.reviews), quality: ratedQuality(num(h.rating), num(h.reviews)),
      used: USED_RE.test(title), exact: !!(h._exact || h.exact_match),
    });
    if (out.length >= 30) break;
  }
  // Google lists the closest look-alikes first: keep that order as a score (1 → 0.4).
  out.forEach((it, i) => { it.vis = it.exact ? 1 : 1 - (0.6 * i) / Math.max(1, out.length); });
  return out;
}

// Similar-title score (0..1), with store names and filler ignored; different model numbers = 0.
function titleSim(a, b, storeName = "") {
  const skip = new Set([...tokens(storeName), ...FILLER]);
  const A = new Set(tokens(a).filter((w) => !skip.has(w))), B = new Set(tokens(b).filter((w) => !skip.has(w)));
  if (!A.size || !B.size) return 0;
  const ma = [...A].filter(isModel), mb = [...B].filter(isModel);
  if (ma.length && mb.length && !ma.some((m) => B.has(m))) return 0;
  if ([...B].some((w) => ACCESSORY.has(w) && !A.has(w))) return 0;
  const inter = [...A].filter((w) => B.has(w)).length;
  return (2 * inter) / (A.size + B.size);
}

// Re-find a Google Shopping / Lens item by its title at the same store. Picks the closest title in the
// same condition (not simply the cheapest, which could be a refurbished copy or a different size).
async function gshopGet(key, env, hint = {}) {
  const [t, s] = key.split("|").map(safeDecode);
  if (!t.trim()) throw new Error("Item not found");
  const used = USED_RE.test(t);
  const sameStore = (x) => norm(x).trim() === norm(s).trim();
  let best = null, bestScore = 0;
  for (const i of await gshopSearch(t.slice(0, 150), env)) {
    if (!sameStore(i.store) || i.used !== used) continue;
    const sc = hint.url && i.url === hint.url ? 2 : titleSim(t, i.title, s);
    if (sc > bestScore || (sc === bestScore && best && i.price < best.price)) { best = i; bestScore = sc; }
  }
  if (!best || bestScore < 0.65) throw new Error("Item not found at that store right now");
  return best;
}

// ---- Shopify Global Catalog (free; official agent API; covers Shopify stores) ----
// Docs: shopify.dev/docs/agents/catalog/global-catalog (checked Dec 2026). MCP JSON-RPC over HTTP POST to
// https://catalog.shopify.com/api/ucp/mcp, tools search_catalog / lookup_catalog, arguments under "catalog",
// plus meta["ucp-agent"].profile = a URL of our agent profile (served by this Worker at /ucp/agent-profile.json).
// Prices are in minor units (cents). Rules: use product/checkout URLs exactly as returned (attribution params),
// cache prices at most 10 minutes (we don't cache them) and images at most 24 hours (our /img proxy: 1 day).
// UNCONFIRMED: the exact agent-profile format and whether an "Agent key" header is needed in production.
// If Shopify rejects the call, the error is shown as a store problem and the other sources still work.
// Turn it off with SHOPIFY_CATALOG = "off".
const SHOPIFY_MCP = "https://catalog.shopify.com/api/ucp/mcp";
const shopifyProfile = (env, base) => env.SHOPIFY_AGENT_PROFILE || (base ? base + "/ucp/agent-profile.json" : "");
const shopifyOn = (env, base) => env.SHOPIFY_CATALOG !== "off" && !!shopifyProfile(env, base);

function ucpProfile() {
  const v = UCP_VERSION;
  return {
    ucp: {
      version: v,
      services: { "dev.ucp.shopping": [{ version: v, transport: "mcp" }] },
      capabilities: {
        "dev.ucp.shopping.catalog.search": [{ version: v }],
        "dev.ucp.shopping.catalog.lookup": [{ version: v }],
        "dev.shopify.catalog.global": [{ version: v, extends: ["dev.ucp.shopping.catalog.search", "dev.ucp.shopping.catalog.lookup"] }],
      },
      payment_handlers: {},
    },
  };
}

async function shopifyCall(env, base, tool, catalog) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (env.SHOPIFY_AGENT_KEY) headers.Authorization = "Bearer " + env.SHOPIFY_AGENT_KEY; // UNCONFIRMED header format
  const r = await fetch(SHOPIFY_MCP, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { meta: { "ucp-agent": { profile: shopifyProfile(env, base) } }, catalog } } }),
  });
  if (!r.ok) throw new Error("Shopify catalog failed (" + r.status + ")");
  let text = await r.text();
  if (/^\s*(event:|data:)/m.test(text) && !/^\s*\{/.test(text)) {   // streamed reply: take the last JSON "data:" line
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
    text = lines.reverse().find((l) => l.startsWith("{")) || "{}";
  }
  const j = parse(text) || {};
  if (j.error) throw new Error("Shopify catalog error: " + String(j.error.message || j.error.code).slice(0, 120));
  const res = j.result || {};
  if (res.isError) throw new Error("Shopify catalog error: " + String((res.content && res.content[0] && res.content[0].text) || "").slice(0, 120));
  let sc = res.structuredContent;
  if (!sc && res.content && res.content[0] && typeof res.content[0].text === "string") sc = parse(res.content[0].text);
  return sc || {};
}

const minor = (p) => (p && Number.isFinite(Number(p.amount)) ? Number(p.amount) / 100 : 0);
const available = (v) => v && v.eligible !== false && !(v.availability && (v.availability.available === false || /out|unavailable|sold/i.test(String(v.availability.status || v.availability))));
function optionColors(opts) {
  const out = [];
  for (const o of Array.isArray(opts) ? opts : []) {
    if (!/colou?r/i.test(String(o && o.name))) continue;
    if (o.label || o.value) out.push(String(o.label || o.value));
    for (const v of Array.isArray(o.values) ? o.values : []) out.push(String((v && (v.label || v.value)) || v));
  }
  return out.filter(Boolean).slice(0, 20);
}
function shopifyItem(p, wantId) {
  if (!p || typeof p !== "object") return null;
  const vs = Array.isArray(p.variants) ? p.variants : [];
  let v = wantId ? vs.find((x) => x && x.id === wantId) : null;
  if (!v) {
    const ok = vs.filter((x) => available(x) && minor(x.price) > 0);
    v = (ok.length ? ok : vs).filter((x) => x && minor(x.price) > 0).sort((a, b) => minor(a.price) - minor(b.price))[0];
  }
  const price = v ? minor(v.price) : minor(p.price_range && p.price_range.min);
  const currency = (v && v.price && v.price.currency) || (p.price_range && p.price_range.min && p.price_range.min.currency) || "USD";
  const media = (Array.isArray(p.media) ? p.media : []).find((m) => m && (!m.type || /image/i.test(m.type)) && m.url);
  const rt = (v && v.rating && v.rating.value != null ? v.rating : null) || p.rating || {};
  const scale = num(rt.scale_max) || 5;
  const rating = num(rt.value) > 0 ? Math.round(((num(rt.value) / scale) * 5) * 10) / 10 : 0;
  const reviews = num(rt.count);
  const title = String((p.title || "") + (v && v.title && !/default/i.test(v.title) && vs.length > 1 ? " - " + v.title : ""));
  const seller = (v && v.seller) || p.seller || {};
  const cond = String((v && v.condition) || "");
  return {
    id: "shopify:" + String((v && v.id) || p.id || ""), source: "shopify", store: String(seller.name || seller.domain || "Shopify store").slice(0, 60),
    title, price, currency, image: safeImg(media && media.url), url: safeUrl((v && v.url) || p.url),
    rating: rating || null, reviews, quality: ratedQuality(rating, reviews),
    used: /second|used|refurb|pre-?owned/i.test(cond) || USED_RE.test(title),
    colors: [...optionColors(v && v.options), ...optionColors(p.options)],
    trust: 0.7, // real merchants with real checkout, but unknown shops: between a big store and an unknown site
  };
}

async function shopifySearch(query, env, opts = {}) {
  if (!shopifyOn(env, opts.base) || !query.trim()) return [];
  const filters = { available: true, ships_to: { country: "US" } };
  if (opts.min_price || opts.max_price) {
    filters.price = {};
    if (opts.min_price) filters.price.min = Math.round(opts.min_price * 100);
    if (opts.max_price) filters.price.max = Math.round(opts.max_price * 100);
  }
  if (opts.condition === "new") filters.condition = ["new"];
  if (opts.condition === "used") filters.condition = ["secondhand"];
  const sc = await shopifyCall(env, opts.base, "search_catalog", {
    query: query.slice(0, 150), filters, context: { address_country: "US", currency: "USD", language: "en" }, pagination: { limit: 25 }, view: "compact",
  });
  return (Array.isArray(sc.products) ? sc.products : []).flatMap(shopifyItems).filter(Boolean);
}
// A product sold in several colors becomes one item per color (cheapest available variant of each, max 4),
// so "black or pink" can show the best of each color.
function shopifyItems(p) {
  const base = shopifyItem(p);
  if (!base) return [];
  const byColor = new Map();
  for (const v of Array.isArray(p.variants) ? p.variants : []) {
    const c = optionColors(v && v.options)[0];
    if (!c || !available(v) || !(minor(v.price) > 0)) continue;
    const k = norm(c);
    if (!byColor.has(k) || minor(v.price) < minor(byColor.get(k).price)) byColor.set(k, v);
  }
  if (byColor.size < 2) return [base];
  return [...byColor.values()].slice(0, 4).map((v) => shopifyItem(p, v.id));
}

async function shopifyGet(gid, env, base) {
  if (!shopifyOn(env, base)) throw new Error("Shopify catalog is not set up");
  const sc = await shopifyCall(env, base, "lookup_catalog", { ids: [gid], context: { address_country: "US", currency: "USD" } });
  const p = (Array.isArray(sc.products) ? sc.products : [])[0] || sc.product;
  const it = shopifyItem(p, gid);
  if (!it) throw new Error("Item not found on Shopify right now");
  return it;
}

// Sample products so the plugin can be tested before store keys exist. Clearly labeled. Never in production.
function demoSearch(query) {
  const base = query.trim().slice(0, 80) || "item";
  const rows = [
    [base, 129.99, 4.6, 2100], [base + " Pro", 199.99, 4.8, 950], [base + " Lite", 79.99, 4.1, 300],
    [base + " (refurbished)", 64.5, 3.9, 120], [base + " Plus", 149.0, 4.7, 5200], ["Budget " + base, 39.99, 3.5, 60],
  ];
  return rows.map(([t, price, rating, reviews], i) => ({
    id: "demo:" + i + ":" + encodeURIComponent(base), source: "demo", store: "SAMPLE STORE", title: "[SAMPLE] " + t,
    price, currency: "USD", image: "https://placehold.co/300x300?text=Sample", url: "https://example.com/sample/" + i,
    rating, reviews, quality: ratedQuality(rating, reviews), used: USED_RE.test(t),
  }));
}

async function searchAll(query, env, opts = {}) {
  const jobs = [bestbuySearch(query, env), ebaySearch(query, env), gshopSearch(query, env), shopifySearch(query, env, opts)];
  if (env.DEMO_MODE === "true") jobs.push(Promise.resolve(demoSearch(query)));
  const results = await Promise.allSettled(jobs);
  const items = [], problems = [];
  for (const r of results) r.status === "fulfilled" ? items.push(...r.value) : problems.push(redact(r.reason && r.reason.message, env));
  return { items: items.filter(validItem), problems };
}
const validItem = (i) => i && i.title && Number.isFinite(i.price) && i.price > 0 && i.url && (i.currency || "USD") === "USD";

// Item ids come from users, so only well-formed ids are accepted.
function checkId(id) {
  const s = String(id ?? "").trim();
  if (s.length > 700) return "";
  if (/^bestbuy:\d{1,12}$/.test(s) || /^ebay:v1\|\d{1,20}\|\d{1,20}$/.test(s) || /^gshop:[^|]{1,600}\|[^|]{0,120}$/.test(s) ||
      /^shopify:gid:\/\/shopify\/(ProductVariant|Product|p)\/[A-Za-z0-9_-]{1,64}$/.test(s) || /^demo:[0-5]:[^:]{0,300}$/.test(s)) return s;
  return "";
}

async function getItem(id, env, hint = {}) {
  const [src, ...rest] = id.split(":");
  const key = rest.join(":");
  let item;
  if (src === "bestbuy") item = await bestbuyGet(key, env);
  else if (src === "ebay") item = await ebayGet(key, env);
  else if (src === "gshop") item = await gshopGet(key, env, hint);
  else if (src === "shopify") item = await shopifyGet(key, env, hint.base);
  else if (src === "demo" && env.DEMO_MODE === "true") {   // never in production: titles come from the caller
    const [i, q] = key.split(":");
    const base = demoSearch(safeDecode(q))[Number(i)];
    if (!base) throw new Error("Sample item not found");
    const day = Math.floor(Date.now() / DAY);               // sample prices drift down so alerts can be tested
    item = { ...base, price: Math.round(base.price * (1 - (day % 10) * 0.03) * 100) / 100 };
  } else throw new Error("Unknown item id");
  if (!validItem(item)) throw new Error("No USD price for that item right now");
  return item;
}
// ---------------- CHOOSING WHAT TO SHOW ----------------
// The number of options depends on the want (see step 6). Labels say what each option wins at (step 7).
// How it works:
//  - Each listing is read for model numbers, sizes, condition, carrier lock, and accessory / junk / bundle signs.
//  - "Core" listings (full matches) give the typical price (for sanity bands) and the kind of product ("headphones").
//  - Listings of the same product are grouped, so the same product is never shown twice.
//  - Ratings belong to the product, not the store: they are pooled per group and Bayesian-averaged, so missing
//    ratings (eBay, some Google Shopping rows) neither win nor lose. eBay seller feedback is used only as store trust.
// Zero dependencies. Everything lives inside RANK, so no names clash with the rest of the file.
const RANK = (() => {
  const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
  const STOP = words(`a an the and or of in on to by at from for with w is it its this that these your you our as be are was
    new brand sealed free shipping ship ships shipped fast quick authentic genuine original official oem latest newest model
    models edition version gen generation item items product products sale deal deals hot best top good great nice cheap
    cheapest affordable quality premium high us usa sample buy online store shop com www inc llc only value pick unlocked
    factory fully works work working tested warranty plan required starting prepaid infinite mo month`);
  const COLORS = words(`black white silver gray blue red green pink purple yellow gold rose midnight starlight graphite
    titanium natural beige navy teal orange brown cream ivory charcoal platinum bronze copper lavender coral sand aqua
    matte gloss glossy stainless steel space jet`);
  const COND = words(`used preowned pre owned refurbished refurb renewed reconditioned remanufactured open box excellent fair
    mint like condition grade certified restored scratch scratches dent very lightly geek squad`);
  const CARRIER_W = words(`verizon att tmobile sprint cricket boost metro metropcs tracfone straight talk total visible
    xfinity spectrum locked`);
  const VARIANT = words("pro max plus mini ultra lite se xl xxl fe neo edge deluxe digitaled");
  // Accessory words count only as the head of the name ("iPhone 15 Case"), not as a modifier ("Dual Basket Air Fryer").
  const ACC = words(`case cover sleeve pouch holster skin decal sticker protector film charger cable cord adapter dongle
    mount stand holder grip strap band lanyard earpad pad cushion earcushion tip eartip remote controller joystick liner
    parchment paper rack basket tray divider filter brush cleaner kit mat bag backpack dock station faceplate plate shell
    housing refill accessory part keychain fan wallet ring battery powerbank temperedglass manual pot`);
  const STRONG = words("replacement protector refill accessory earpad eartip earcushion faceplate decal sticker temperedglass powerbank");
  const BIG = words(`best_buy bestbuy walmart target amazon costco sams_club apple apple_store sony sony_electronics samsung
    newegg bh bh_photo bh_photo_video adorama kohls macys home_depot the_home_depot lowes gamestop dell hp lenovo
    micro_center crutchfield staples office_depot verizon att tmobile bose ninja ninja_kitchen sharkninja cosori
    instant_brands qvc hsn williams_sonoma sur_la_table meijer bjs bjs_wholesale_club playstation_direct playstation
    nintendo microsoft google_store belk jcpenney dicks_sporting_goods rei wayfair kroger walgreens cvs ulta sephora
    nordstrom bloomingdales dyson logitech lg asus acer razer beats jbl abt`);
  const REFURB_ST = words("back_market backmarket gazelle decluttr reebelo swappa itsworthmore woot amazon_renewed");
  const USED_ST = words("poshmark mercari offerup facebook_marketplace craigslist letgo depop");
  const UNIT = {
    gb: "gb", gig: "gb", gigs: "gb", gigabyte: "gb", gigabytes: "gb", tb: "tb", terabyte: "tb", terabytes: "tb",
    qt: "qt", qts: "qt", quart: "qt", quarts: "qt", oz: "oz", ounce: "oz", ounces: "oz", lb: "lb", lbs: "lb",
    pound: "lb", pounds: "lb", in: "in", inch: "in", inches: "in", mm: "mm", cm: "cm", ft: "ft", feet: "ft",
    foot: "ft", w: "w", watt: "w", watts: "w", mah: "mah", hz: "hz", ghz: "ghz", l: "l", liter: "l", liters: "l",
    litre: "l", litres: "l", ml: "ml", cup: "cup", cups: "cup", k: "k", p: "p", mp: "mp", v: "v", volt: "v",
    volts: "v", hr: "hr", hrs: "hr", hour: "hr", hours: "hr", pack: "pack", packs: "pack", pk: "pack",
    pcs: "pack", pc: "pack", piece: "pack", pieces: "pack", count: "pack", ct: "pack", lot: "lot",
  };
  const UNIT_RE = new RegExp("(\\d+(?:\\.\\d+)?)\\s*-?\\s*(" + Object.keys(UNIT).sort((a, b) => b.length - a.length).join("|") + ")(?![a-z0-9])", "g");
  const SPEC_RE = /^(\d+(?:\.\d+)?)(gb|tb|qt|oz|lb|in|mm|cm|ft|w|mah|hz|ghz|l|ml|cup|k|p|mp|v|hr|pack|lot)$/;
  const CONFLICT_UNITS = ["gb", "qt", "oz", "lb", "in", "mm", "cm", "l", "ml", "cup", "ft", "mah"];
  const SIZE_UNITS = ["gb", "qt", "l", "oz", "ml", "cup", "in"];
  const RENEW_RE = /\b(refurb\w*|renewed|reconditioned|remanufactured|open box|restored)\b/;
  const USED_RE = /\b(used|preowned|pre owned|second hand|like new|very good|good condition|excellent condition|fair condition|grade [abc])\b/;
  const JUNK_RE = /\b(for parts|parts only|not working|non working|does not work|doesnt work|wont turn on|broken|cracked|damaged|as is|untested|read desc\w*|icloud lock\w*|activation lock\w*|blacklist\w*|bad esn|box only|empty box|no (console|phone|device|unit|headphones?)|(box|manual|case|stand) only|packaging only|photo only|picture only|image only|replica|clone|knock ?off|counterfeit|fake|dummy|toy|digital code|voucher|gift card)\b/;
  const LOT_RE = /\b\d+lot\b|\bwholesale\b|\bbulk\b/;
  const BUNDLE_RE = /\bbundle\b|\s\+\s*\w|\bw\/\s*\d|\bwith\s+(\d+|two|three|extra|bonus|additional)\s/i;
  const CARRIER_RE = /\b(verizon|att|tmobile|sprint|cricket|boost|metropcs|metro|tracfone|straight ?talk|total wireless|total by verizon|visible|xfinity|spectrum|us cellular|consumer cellular|mint mobile|google fi|simple mobile|net10|family mobile|locked)\b/;
  const PHONE_RE = /\b(iphone|galaxy|pixel|phone|smartphone|5g|lte|moto|motorola|oneplus|ipad|cellular)\b/;
  const CUT_RE = / (?:for|with|compatible|fits?|designed|made|works|includes?|including|featuring|that|which) /;
  const SEG_RE = / [-–—|:] |[,;()[\]{}|•]/;
  const SYN = { cancelling: "canceling", cancellation: "canceling", grey: "gray", colour: "color", earphone: "earbud" };
  const COND_Q = { new: 1, renewed: 0.95, used: 0.9 };
  const PRIOR_REVIEWS = 25; // Bayesian prior weight: a product needs ~25 reviews before its own average dominates

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length ? (s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0; };
  const prefer = (arr, fn) => { const k = arr.filter(fn); return k.length ? k : arr; };
  const commas = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ","); // no Intl: it costs ~10 ms on a cold start
  const fmt = (n) => "$" + commas(n);
  const condWord = (c) => (c === "used" ? "used" : c === "renewed" ? "refurbished" : "new");

  const NT = new Map(); // store names repeat a lot: remember their normalized form
  function normText(s) {
    s = String(s == null ? "" : s);
    const hit = s.length <= 60 && NT.get(s);
    if (hit) return hit;
    let t = " " + s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase() + " ";
    t = t.replace(/[®™©’'`]/g, (c) => (c === "’" || c === "'" || c === "`" ? "" : " "));
    if (t.includes("&")) t = t.replace(/\bat\s*&\s*t\b/g, "att").replace(/\bb\s*&\s*h\b/g, "bh").replace(/&/g, " and ");
    if (t.includes("t-mobile")) t = t.replace(/\bt-mobile\b/g, "tmobile");
    if (/["”″]|''/.test(t)) t = t.replace(/(\d)\s*(?:"|''|”|″)/g, "$1in ");
    if (t.includes("w/")) t = t.replace(/\bw\//g, " with ");
    if (/station|ps ?\d/.test(t)) t = t.replace(/\bplay\s?station\s?(\d)\b/g, "ps$1").replace(/\bps\s(\d)\b/g, "ps$1");
    if (t.includes(" of ")) t = t.replace(/\b(?:set|pack|box) of (\d+)\b/g, "$1 pack").replace(/\blot of (\d+)\b/g, "$1 lot");
    t = t.replace(/\b(?:ear\s(pad|cushion|tip|bud)|tempered glass|power bank|charging case|air\s?fryer|pre-?\s?owned|open-?\s?box|(aluminum|aluminium|steel|titanium|ceramic) case)/g,
      (m, ear, metal) => (ear ? "ear" + ear : metal ? metal + " body" : m.startsWith("tempered") ? "temperedglass" : m.startsWith("power") ? "powerbank"
        : m.startsWith("charging") ? "chargingcase" : m.startsWith("air") ? "air fryer" : m.startsWith("pre") ? "preowned" : "open box"));
    if (/\b(ps\d|xbox|console)\b/.test(t)) t = t.replace(/\bdigital(?: edition)?\b/g, "digitaled");
    t = t.replace(UNIT_RE, (m, n, u) => " " + n + UNIT[u] + " ");
    if (t.includes("-")) t = t.replace(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g, (m) => (/\d/.test(m) && /[a-z]/.test(m) ? m.replace(/-/g, "") : m.replace(/-/g, " ")));
    t = t.replace(/\b([a-z]{4,})(\d{1,3})\b/g, "$1 $2").replace(/\s+/g, " ");
    if (s.length <= 60) { if (NT.size > 500) NT.clear(); NT.set(s, t); }
    return t;
  }
  function stem(w) {
    if (w.length <= 3 || /\d/.test(w)) return w;
    if (w.endsWith("ies")) return w.slice(0, -3) + "y";
    if (/(ss|us|is)$/.test(w)) return w;
    if (/(ches|shes|xes|sses)$/.test(w)) return w.slice(0, -2);
    return w.endsWith("s") ? w.slice(0, -1) : w;
  }
  const TOK_RE = /[a-z0-9]+(?:\.\d+)?[a-z]*/g;
  function tokenize(t) {
    const out = [], m = t.match(TOK_RE) || [];
    for (const w of m) if (w.length > 1 || (w >= "0" && w <= "9")) { const s = stem(w); out.push(SYN[s] || s); }
    return out;
  }
  const TOKC = new Map(); // token -> {spec, model, sig}; tokens repeat across listings, so classify each once
  function cls(w) {
    let c = TOKC.get(w);
    if (c) return c;
    const m = SPEC_RE.exec(w);
    const spec = m ? (m[2] === "tb" ? { u: "gb", v: Number(m[1]) * 1000 } : { u: m[2], v: Number(m[1]) }) : null;
    const model = !spec && w.length >= 3 && /^[a-z]/.test(w) && /\d/.test(w) && !/^(mp3|mp4|h264|usb3|wifi6|ddr\d|gen\d+)$/.test(w);
    const sig = !spec && !model && !STOP.has(w) && !COLORS.has(w) && !COND.has(w) && !CARRIER_W.has(w) && !VARIANT.has(w) && !/^\d+(\.\d+)?$/.test(w);
    if (TOKC.size > 5000) TOKC.clear();
    TOKC.set(w, (c = { spec, model, sig }));
    return c;
  }
  const specOf = (w) => cls(w).spec;
  const isModel = (w) => cls(w).model;
  const isSig = (w) => cls(w).sig;
  const keyOf = (s) => normText(s).replace(/\b(com|net|www|inc|llc|co|store|official|online|shop)\b/g, " ").replace(/[^a-z0-9 ]/g, " ").trim().replace(/\s+/g, "_");
  const near = (u, a, b) => (u === "gb" ? Math.abs(a - b) < 0.5 : Math.abs(a - b) <= 0.12 * Math.max(a, b));
  function family(a, b) {
    if (a === b) return false;
    const la = a.match(/^[a-z]+/)[0], lb = b.match(/^[a-z]+/)[0];
    if (la !== lb) return false;
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return i / Math.max(a.length, b.length) >= 0.5;
  }

  // The name's head: the first real segment before "for / with / compatible ..." ("Silicone Case" in
  // "Silicone Case with MagSafe for iPhone 15"; "iPhone 15 128GB" in "Apple - iPhone 15 128GB - Black").
  function headOf(t) {
    let m = CUT_RE.exec(t);
    if (m && !tokenize(t.slice(0, m.index + 1)).some((w) => !STOP.has(w))) { t = t.slice(m.index + m[0].length - 1); m = CUT_RE.exec(t); } // "For iPhone 15 Case ..."
    const pre = m ? t.slice(0, m.index + 1) : t;
    const segs = pre.split(SEG_RE).map((s) => tokenize(s).filter((w) => !STOP.has(w)));
    const head = segs.find((s) => s.length >= 2) || segs.find((s) => s.length) || (m ? [] : tokenize(t).filter((w) => !STOP.has(w)).slice(0, 6));
    return { head, cut: m ? m[0].trim() : "", rest: m ? tokenize(t.slice(m.index + m[0].length - 1)) : [] };
  }

  function feats(title, store) {
    const t = normText(title);
    const toks = tokenize(t);
    let sq = "";
    const starts = new Set();
    for (const w of toks) { starts.add(sq.length); sq += w; }
    const specs = {};
    for (const w of toks) { const s = specOf(w); if (s) (specs[s.u] = specs[s.u] || []).push(s.v); }
    const { head, cut, rest } = headOf(t);
    const headSigArr = head.filter(isSig);
    const sig = toks.filter(isSig);
    const full = t + " | " + normText(store);
    const unlocked = /\bunlocked\b/.test(t);
    const cm = PHONE_RE.test(t) && !unlocked ? CARRIER_RE.exec(t) : null;
    const withAt = toks.findIndex((w) => w === "with" || w === "include" || w === "including");
    return {
      t, toks, set: new Set(toks), sq, starts, specs,
      models: [...new Set(toks.filter(isModel))],
      nums: head.filter((w) => /^\d{1,3}$/.test(w)),
      head, headSet: new Set(head), headSig: new Set(headSigArr), headSigArr, headLast: headSigArr[headSigArr.length - 1] || "",
      cut, rest, sigSet: new Set(sig),
      vars: new Set(head.filter((w) => VARIANT.has(w))),
      cond: RENEW_RE.test(full) ? "renewed" : USED_RE.test(full) ? "used" : "new",
      lockKey: cm ? cm[1].replace(/\s+/g, "") : "",
      pack: specs.pack ? Math.max(...specs.pack) : 1,
      lot: LOT_RE.test(t),
      bundle: BUNDLE_RE.test(String(title).toLowerCase()),
      junk: JUNK_RE.test(full),
      preWith: withAt < 0 ? toks : toks.slice(0, withAt), // the name before any "with ..." extras
    };
  }

  function hasModel(f, m) {
    if (f.set.has(m)) return true;
    for (let i = f.sq.indexOf(m); i >= 0; i = f.sq.indexOf(m, i + 1)) {
      const nx = f.sq[i + m.length];
      if (f.starts.has(i) && !(/\d/.test(m[m.length - 1]) && nx && /\d/.test(nx))) return true; // "WH 1000XM5" = wh1000xm5
    }
    return false;
  }
  function matchTerm(term, f, fam) {
    switch (term.k) {
      case "model": return hasModel(f, term.v) ? 1 : fam && f.models.some((m) => family(m, term.v)) ? 0.5 : 0;
      case "num": {
        if (!term.prev) return f.set.has(term.v) ? 1 : 0;
        for (let i = 0; i < f.toks.length - 1; i++) if (f.toks[i] === term.prev && f.toks[i + 1] === term.v) return 1;
        return f.set.has(term.prev) && f.set.has(term.v) ? 1 : 0;
      }
      case "spec": return (f.specs[term.u] || []).some((v) => near(term.u, v, term.v)) ? 1 : 0;
      default: return f.set.has(term.v) ? 1 : 0;
    }
  }
  function cover(terms, f, fam) { return cover2(terms, f)[fam ? 1 : 0]; }
  function cover2(terms, f) { // [share matched, share matched with half credit for a sibling model like XM4 for XM5]
    let got = 0, gotF = 0, all = 0;
    for (const t of terms) {
      all += t.w;
      const m = matchTerm(t, f, false);
      got += t.w * m;
      gotF += t.w * (m || (t.k === "model" && f.models.some((x) => family(x, t.v)) ? 0.5 : 0));
    }
    return all ? [got / all, gotF / all] : [0, 0];
  }

  function termsOf(text) {
    const f = feats(text, "");
    const terms = [], seen = new Set();
    const add = (o) => { const k = o.k + ":" + o.v + ":" + (o.u || ""); if (!seen.has(k)) { seen.add(k); terms.push(o); } };
    f.toks.forEach((w, i) => {
      const s = specOf(w);
      if (isModel(w)) add({ k: "model", v: w, w: 3 });
      else if (s) { if (s.u !== "pack" && s.u !== "lot") add({ k: "spec", u: s.u, v: s.v, w: 2 }); }
      else if (/^\d{1,3}$/.test(w)) { const p = f.toks[i - 1] || ""; add({ k: "num", v: w, prev: /^[a-z]+$/.test(p) && !STOP.has(p) ? p : "", w: 2 }); }
      else if (VARIANT.has(w)) add({ k: "var", v: w, w: 2 });
      else if (COLORS.has(w)) add({ k: "color", v: w, w: 0.5 });
      else if (isSig(w)) add({ k: "word", v: w, w: 1 });
    });
    return { f, terms };
  }
  function parseQuery(query, must) {
    const { f, terms } = termsOf(query);
    const mustT = must.map((m) => termsOf(m).terms).filter((t) => t.length);
    const allText = normText(query + " " + must.join(" "));
    const allToks = new Set(tokenize(allText));
    const words = terms.filter((t) => t.k === "word").map((t) => t.v);
    const models = terms.filter((t) => t.k === "model").map((t) => t.v);
    const cm = CARRIER_RE.exec(allText);
    return {
      terms, must: mustT, models, words,
      nums: terms.filter((t) => t.k === "num"),
      vars: terms.filter((t) => t.k === "var").map((t) => t.v),
      varSet: new Set([...allToks].filter((w) => VARIANT.has(w))),
      hardSpecs: [...terms, ...mustT.flat()].filter((t) => t.k === "spec"),
      anchors: new Set([...models, ...words, ...terms.filter((t) => t.k === "num" || t.k === "var").map((t) => t.v)]),
      brandish: new Set(f.toks.filter((w, i) => isModel(f.toks[i + 1] || "") && !isModel(w))), // "Sony" in "Sony WH-1000XM5"
      accOK: new Set([...allToks].filter((w) => ACC.has(w) || STRONG.has(w))),
      junkOK: JUNK_RE.test(allText), wantsLot: LOT_RE.test(allText), wantsBundle: /\bbundle\b/.test(allText),
      wantsPack: [...allToks].some((w) => { const s = specOf(w); return s && s.u === "pack" && s.v > 1; }),
      lockKey: cm && !/\bunlocked\b/.test(allText) ? cm[1].replace(/\s+/g, "") : "",
      cond: RENEW_RE.test(allText) ? "renewed" : USED_RE.test(allText) ? "used" : null,
    };
  }

  // Accessory / add-on listings. "soft" = only the head-noun rule fired (undone if it would remove every real match).
  function accessory(f, q, noun) {
    if (f.preWith.some((w) => STRONG.has(w) && !q.accOK.has(w))) return "hard";
    const strong = q.models.length || q.nums.length;
    const idIn = (toks) => (strong
      ? q.models.some((m) => toks.includes(m) || toks.join("").includes(m)) || q.nums.some((n) => toks.includes(n.v))
      : toks.some((w) => q.anchors.has(w)));
    // "X for <the product>": the name before "for / compatible / fits" lacks the product but the rest has it
    if (f.cut && /^(for|compatible|fits?|designed|made|works)$/.test(f.cut) && !(noun && f.headLast === noun) && !idIn(f.head) && idIn(f.rest)) return "hard";
    // the name is something else and only mentions the product later ("Marvel's Spider-Man 2 - PlayStation 5")
    if (noun && strong && !f.headSet.has(noun) && !idIn(f.head) && idIn(f.toks)) return "hard";
    let last = -1;
    f.head.forEach((w, i) => { if (q.anchors.has(w) || w === noun) last = i; });
    if (f.head.some((w, i) => i > last && ACC.has(w) && !q.accOK.has(w))) return "soft";
    return "";
  }

  // Words found in many listings of this search ("apple", "sony", "wireless"): safe to ignore when comparing names.
  let COMMON = new Set();
  // Two word lists name the same thing if they share most words and every extra word that comes before the last
  // shared word is a common one. "Budget Air Fryer" ≠ "Air Fryer"; "Apple iPhone 15" = "iPhone 15";
  // trailing extras are just description ("Air Fryer Oven Combo").
  function textSame(Xa, Ya, X, Y) {
    let shared = 0;
    for (const w of X) if (Y.has(w)) shared++;
    if (!shared || shared < 0.6 * Math.min(X.size, Y.size)) return false;
    const ok = (arr, other) => { let last = -1; arr.forEach((w, i) => { if (other.has(w)) last = i; }); return arr.slice(0, last).every((w) => other.has(w) || COMMON.has(w)); };
    return ok(Xa, Y) && ok(Ya, X);
  }
  // Same product? Size, Pro/Plus-type variant and line number ("15") must agree, then a shared model number
  // decides, else the names must agree. Grouping also needs the same condition, pack, bundle and carrier lock;
  // loose = "same model" (a used or bundled copy of the same thing still counts as the same model).
  function sameP(a, b, loose) {
    if (!loose && (a.cond !== b.cond || a.pack !== b.pack || a.bundle !== b.bundle || a.lockKey !== b.lockKey)) return false;
    for (const u of CONFLICT_UNITS) if (a.specs[u] && b.specs[u] && !a.specs[u].some((v) => b.specs[u].some((w) => near(u, v, w)))) return false;
    if (a.vars.size !== b.vars.size || [...a.vars].some((v) => !b.vars.has(v))) return false;
    if (a.nums.length && b.nums.length && !a.nums.some((n) => b.nums.includes(n))) return false;
    if (a.models.some((m) => b.models.includes(m))) return true;
    if (a.models.some((m) => b.models.some((k) => family(m, k)))) return false; // WH-1000XM4 vs XM5, AF101 vs AF161
    // Sibling model names (Q60C vs Q80C, X100 vs X200: same first letter, about the same length) are different products.
    if (a.models.length && b.models.length && a.models.some((m) => b.models.some((k) => m[0] === k[0] && Math.abs(m.length - k.length) <= 1 && m !== k))) return false;
    if (a.models.length && b.models.length) { // unrelated codes (part numbers): only if the names match closely
      let i = 0;
      for (const w of a.headSig) if (b.headSig.has(w)) i++;
      return i / (a.headSig.size + b.headSig.size - i || 1) >= 0.8;
    }
    if (Math.min(a.headSig.size, b.headSig.size) >= 2) return textSame(a.headSigArr, b.headSigArr, a.headSig, b.headSig);
    return textSame([...a.sigSet], [...b.sigSet], a.sigSet, b.sigSet);
  }

  function trustOf(it, sk, seller) {
    if (Number.isFinite(it.trust)) return it.trust;
    if (it.source === "bestbuy") return 1;
    if (it.source === "demo") return 0.8;
    if (it.source === "ebay") { // seller feedback % is folded into item.quality by ebayItem(); undo that formula
      const score = Number(it.sellerScore != null ? it.sellerScore : it.reviews) || 0;
      const scale = Math.min(1, Math.log10(score + 1) / 4);
      const condTxt = (String(it.store || "").match(/\((.*)\)\s*$/) || [])[1] || "";
      const usedF = it.used !== undefined ? (it.used ? 0.8 : 1) : /new/i.test(condTxt) ? 1 : 0.8;
      const fb = scale > 0 ? Math.min(1, (Number(it.quality) || 0) / ((it.sellerScore != null ? 0.75 : 1) * scale * usedF)) : 0;
      return score >= 1000 && fb >= 0.979 ? 0.9 : score >= 100 && fb >= 0.969 ? 0.75 : score >= 20 && fb >= 0.949 ? 0.55 : 0.25;
    }
    if (BIG.has(sk)) return seller ? 0.65 : 1;   // "Walmart - SomeSeller" = marketplace seller
    if (REFURB_ST.has(sk)) return 0.8;
    if (/^ebay(_|$)/.test(sk)) return 0.5;
    return 0.45;
  }

  function prep(items) {
    const cur = {};
    for (const it of items || []) if (it && Number(it.price) > 0) cur[it.currency || "USD"] = (cur[it.currency || "USD"] || 0) + 1;
    const main = Object.keys(cur).sort((a, b) => cur[b] - cur[a])[0];
    const list = [], seen = new Map();
    let nv = 0;
    for (const it of items || []) {
      if (!it || !it.title || !it.url) continue;
      const price = Number(it.price);
      if (!Number.isFinite(price) || price <= 0 || (it.currency || "USD") !== main) continue;
      const visual = !!(it.visual || typeof it.vis === "number" || it.exact);
      const rank = visual ? nv++ : -1;
      const id = String(it.id || it.url);
      const old = seen.get(id);
      if (old) { // the same listing from Lens and Google Shopping: keep the photo signal and any rating
        if (visual && old.rank < 0) { old.rank = rank; old.visIn = it.vis; old.exactIn = it.exact; }
        if (!(old.r > 0) && Number(it.rating) > 0 && Number(it.rating) <= 5) { old.r = Number(it.rating); old.n = Number(it.reviews) || 3; }
        continue;
      }
      const store = String(it.store || "");
      const parts = store.split(/\s+-\s+/);
      const sk = keyOf(parts[0]), seller = parts.length > 1;
      const f = feats(it.title, store);
      if (f.cond === "new" && REFURB_ST.has(sk)) f.cond = "renewed";
      if (f.cond === "new" && (it.used === true || USED_ST.has(sk))) f.cond = "used";
      let r = it.source === "ebay" ? 0 : Number(it.rating) || 0;
      let n = it.source === "ebay" ? 0 : Number(it.reviews) || 0; // eBay "reviews" = seller feedback, not product reviews
      if (!(r > 0 && r <= 5)) { r = 0; n = 0; } else if (!(n > 0)) n = 3;
      const x = { it, f, price, r, n, rank, visIn: it.vis, exactIn: it.exact, sk: sk + (seller ? "-" + keyOf(parts[1]) : ""), trust: trustOf(it, sk, seller) };
      seen.set(id, x);
      list.push(x);
    }
    for (const x of list) { // photo matches: Lens lists the closest first (1 -> 0.4)
      x.vis = typeof x.visIn === "number" ? x.visIn : x.exactIn ? 1 : x.rank >= 0 ? 1 - (0.6 * x.rank) / Math.max(1, nv) : 0;
      x.exactVis = x.exactIn === true || (x.rank === 0 && x.exactIn === undefined && typeof x.visIn !== "number");
    }
    return list;
  }

  function nounOf(core, q) {
    if (!core.length) return "";
    const share = (w) => core.filter((x) => x.f.headSig.has(w)).length / core.length;
    const qw = q.words.filter((w) => !q.brandish.has(w) && share(w) >= 0.5); // "PS5 console" -> console
    if (qw.length) return qw[qw.length - 1];
    const pos = new Map(); // else the shared head word that comes last ("... Noise Canceling Headphones")
    for (const x of core) x.f.headSigArr.forEach((w, i, a) => { const p = pos.get(w) || [0, 0]; p[0]++; p[1] += a.length > 1 ? i / (a.length - 1) : 1; pos.set(w, p); });
    let best = "", bs = -1;
    for (const [w, [c, s]] of pos) if (c / core.length >= 0.5 && !q.brandish.has(w) && s / c > bs) { bs = s / c; best = w; }
    return best;
  }

  function pickProducts(query, items, opts) {
    opts = opts || {};
    const maxPrice = Number(opts.max_price) > 0 ? Number(opts.max_price) : 0;
    const must = (Array.isArray(opts.must_have) ? opts.must_have : []).map(String).filter((s) => s.trim());
    const q = parseQuery(String(query || ""), must);
    const avoid = (Array.isArray(opts.avoid) ? opts.avoid : []).map((a) => tokenize(normText(a)).join(" ")).filter(Boolean);
    const cond = opts.condition === "new" || opts.condition === "used" ? opts.condition : "any";
    const L = prep(items);
    if (!L.length) return [];
    // Photo search: the item in the photo leads, even when its title shares no words with the text query.
    const photoMode = L.some((x) => x.vis >= 0.6);

    // 1. Read every listing against the request.
    for (const x of L) {
      const f = x.f;
      [x.cov, x.covK] = cover2(q.terms, f);
      const hits = q.must.map((t) => cover(t, f, false) > 0.99);
      x.mustAll = hits.every(Boolean);
      x.mustCov = hits.length ? hits.filter(Boolean).length / hits.length : 1;
      x.modelAll = q.models.every((m) => hasModel(f, m));
      x.numsAll = q.nums.every((t) => matchTerm(t, f) > 0);
      x.specsAll = q.hardSpecs.every((t) => matchTerm(t, f) > 0);
      x.varReq = q.vars.every((v) => f.set.has(v));
      x.varExtra = [...f.vars].some((v) => !q.varSet.has(v));
      x.locked = !!f.lockKey && f.lockKey !== q.lockKey;
      x.multi = f.pack > 1 && !q.wantsPack;
      x.bundle = f.bundle && !q.wantsBundle;
      x.junk = (f.junk && !q.junkOK) || x.it.junk === true;
      x.lot = f.lot && !q.wantsLot;
      x.accKind = accessory(f, q, "");
      const txt = avoid.length ? ` ${f.toks.join(" ")} ${tokenize(normText(x.it.store)).join(" ")} ` : "";
      x.userOK = !(maxPrice > 0 && x.price > maxPrice) &&
        !avoid.some((a) => txt.includes(` ${a} `) || (/\b(refurb\w*|renewed|reconditioned|open box)\b/.test(a) && f.cond === "renewed") ||
          (/\b(used|preowned|second hand)\b/.test(a) && f.cond === "used")) &&
        (cond === "any" || (cond === "new" ? f.cond === "new" : f.cond !== "new"));
    }
    const gate = (x) => (x.modelAll || x.exactVis) && x.numsAll && x.specsAll;
    const settleAcc = () => { // undo head-noun-only flags if they would remove every real match (e.g. "Watch ... Case")
      for (const x of L) x.acc = !!x.accKind;
      if (!L.some((x) => !x.acc && !x.junk && gate(x)) && L.some((x) => x.accKind === "soft" && !x.junk && gate(x)))
        for (const x of L) if (x.accKind === "soft") x.acc = false;
    };
    const coreOf = () => {
      const base = L.filter((x) => !x.acc && !x.junk && !x.lot);
      if (photoMode) { const v = base.filter((x) => x.vis >= 0.6); if (v.length) return v; }
      const c = base.filter((x) => gate(x) && x.varReq && !x.varExtra && !x.bundle && !x.multi);
      if (c.length) { const top = Math.max(...c.map((x) => x.cov)); return c.filter((x) => x.cov >= top - 0.12); } // all words, color may differ
      const mx = Math.max(0, ...base.map((x) => x.cov));
      return mx > 0 ? base.filter((x) => x.cov >= mx * 0.8) : base;
    };
    settleAcc();
    let core = coreOf();
    const noun = nounOf(core, q);
    let changed = false; // second pass now that the kind of product is known
    for (const x of L) { const k = accessory(x.f, q, noun); if (k !== x.accKind) { x.accKind = k; changed = true; } }
    if (changed) { settleAcc(); core = coreOf(); }
    if (!core.length) return [];
    const base = L.filter((x) => !x.acc && !x.junk && !x.lot);
    if (base.filter((x) => x.f.pack > 1).length >= base.length / 2) for (const x of L) x.multi = false; // packs are the norm here

    // 2. Kind of product, closeness tiers: 1 = same model line, 2 = close, 3 = same kind, 9 = not this kind.
    const df = new Map();
    for (const x of core) for (const w of x.f.sigSet) df.set(w, (df.get(w) || 0) + 1);
    const byDf = [...df].map(([w, c]) => [w, c / core.length]).sort((a, b) => b[1] - a[1]);
    let prof = byDf.filter(([, d]) => d >= 0.5).slice(0, 8);
    if (!prof.length) prof = byDf.slice(0, 4);
    const profW = prof.reduce((s, [, d]) => s + d, 0) || 1;
    for (const x of L) {
      x.prof = prof.reduce((s, [w, d]) => s + (x.f.sigSet.has(w) ? d : 0), 0) / profW;
      const hasNoun = !noun || x.f.set.has(noun);
      x.kind = (0.5 * x.prof + 0.5 * x.covK) * (hasNoun ? 1 : 0.45);
      x.tier = !hasNoun ? 9 : gate(x) && x.kind >= 0.45 ? 1 : x.kind >= 0.6 ? 2 : x.kind >= 0.45 || x.prof >= 0.6 ? 3 : 9;
      if (x.vis >= 0.6) x.tier = Math.min(x.tier, 2);
    }

    // 3. Price sanity from the typical (median) price of full matches, new ones if there are enough.
    const newP = core.filter((x) => x.f.cond === "new").map((x) => x.price);
    const ref = median(newP.length >= 2 ? newP : core.map((x) => x.price));
    const specific = (q.models.length > 0 || q.nums.length > 0) && !q.accOK.size; // accessories vary a lot in price
    const lowHard = ref * (specific ? 0.3 : 0.15), lowSoft = ref * (specific ? 0.5 : 0.3);
    // Broad asks span a wide price range (a $30 and a $380 pair of headphones are both fine), so the upper
    // bound only applies to specific asks, where a far higher price usually means a bundle or another product.
    const high = specific ? ref * 3 : ref * 25, band = ref * (specific ? 2 : 6);
    // Far below typical: only believable from a big store (new) or a well-rated seller (used / refurbished).
    // A specific model sold "new" by an unknown store at under 65% of typical is almost always bait.
    for (const x of L) {
      const isNew = x.f.cond === "new";
      x.sane = x.price >= lowHard && x.price <= high && (x.price >= lowSoft || x.trust >= (isNew ? 1 : 0.75)) &&
        !(specific && isNew && x.trust < 0.6 && x.price < 0.65 * ref);
    }
    const rated = base.filter((x) => x.r > 0);
    const C = rated.length ? rated.reduce((s, x) => s + x.r, 0) / rated.length : 4.3;
    const qFloor = Math.min(C - 0.05, Math.max(3.8, C - 0.4));
    const wantCond = q.cond || (cond === "used" ? null : "new");
    for (const x of L) {
      x.F = 4 * x.cov + 2 * x.mustCov + (q.models.length ? 3 * (x.modelAll || x.exactVis) : 0) + (q.nums.length ? 1.5 * x.numsAll : 0) +
        (q.hardSpecs.length ? 1.5 * x.specsAll : 0) - 2.5 * x.varExtra - 1.5 * !x.varReq - 1.5 * x.bundle - 2 * x.multi - x.locked +
        (x.f.cond === (wantCond || "new") ? 0.6 : x.f.cond === "renewed" ? 0.2 : 0) + (photoMode ? 6 : 2.5) * x.vis;
    }

    // 4. Group listings of the same product. Ratings are pooled per product (duplicate rows counted once).
    const maxCov = Math.max(...L.map((x) => x.cov));
    const cand = L.filter((x) => !x.acc && !x.junk && !x.lot && x.sane && (x.tier <= 3 || x.cov >= 0.5 * maxCov || x.vis >= 0.6)) // off-topic rows never get picked
      .sort((a, b) => b.F - a.F || a.price - b.price);
    if (!cand.length) return [];
    const dfc = new Map();
    for (const x of cand) for (const w of x.f.sigSet) dfc.set(w, (dfc.get(w) || 0) + 1);
    COMMON = new Set([...dfc].filter(([, c]) => c >= Math.max(2, 0.3 * cand.length)).map(([w]) => w));
    const groups = [];
    for (const x of cand) {
      let g = groups.find((g) => sameP(g.seed.f, x.f, false));
      if (!g) groups.push((g = { seed: x, items: [] }));
      g.items.push(x);
      x.g = g;
    }
    for (const g of groups) {
      const pairs = new Map();
      for (const x of g.items) if (x.r > 0) pairs.set(x.r + "|" + x.n, [x.r, x.n]);
      let rn = 0, n = 0;
      for (const [r, k] of pairs.values()) { rn += r * k; n += k; }
      g.n = n;
      g.avg = n ? rn / n : 0;
      g.stars = (rn + PRIOR_REVIEWS * C) / (n + PRIOR_REVIEWS);
      g.cond = g.seed.f.cond;
      g.q = g.stars * (COND_Q[g.cond] || 1);
      g.stores = new Set(g.items.map((x) => x.sk)).size;
    }

    // 5. Best match: strict filters, each dropped only if nothing would pass it. Then the cheapest trusted store.
    let M = cand.filter((x) => x.userOK);
    if (!M.length) return [];
    M = prefer(M, (x) => x.mustAll);
    M = prefer(M, (x) => x.modelAll || x.exactVis);
    M = prefer(M, (x) => x.numsAll || x.exactVis);
    M = prefer(M, (x) => x.specsAll);
    M = prefer(M, (x) => x.varReq);
    M = prefer(M, (x) => !x.varExtra);
    if (wantCond) M = prefer(M, (x) => x.f.cond === wantCond);
    M = prefer(M, (x) => !x.bundle && !x.multi);
    M = prefer(M, (x) => !x.locked);
    M = prefer(M, (x) => x.trust >= 0.6);   // the lead option comes from a trusted seller whenever one has it
    const gScore = new Map();
    for (const x of M) gScore.set(x.g, Math.max(gScore.get(x.g) ?? -Infinity, x.F));
    let mg = null, best = -Infinity;
    for (const [g, s0] of gScore) {
      const s = s0 + 0.15 * Math.log2(1 + g.stores) + 0.3 * clamp01((g.stars - 3.5) / 1.5);
      if (s > best) { best = s; mg = g; }
    }
    let offers = prefer(M.filter((x) => x.g === mg), (x) => x.trust >= 0.6);
    const topCov = Math.max(...offers.map((x) => x.cov));
    offers = prefer(offers, (x) => x.cov >= topCov - 0.1);
    const mx = offers.sort((a, b) => a.price - b.price || b.trust - a.trust)[0];
    const photo = mg.items.some((x) => x.vis >= 0.6);
    const fullHit = q.models.length ? mx.modelAll : mx.cov > 0.99 && mx.mustAll;
    const condTag = (x) => (x.f.cond === "used" ? " (used)" : x.f.cond === "renewed" ? " (refurb)" : "");
    const rateTxt = (g) => (g.n ? `${g.avg.toFixed(1)}★ from ${commas(g.n)} reviews` : "");
    const storesTxt = (g) => (g.stores > 1 ? `best price of ${g.stores} stores` : "");
    const reason = (...p) => p.filter(Boolean).join(", ");

    // 6. How many options? It depends on the want:
    //    - exact want (model number, a full specific match, clear photo match, "this exact one", or count 1)
    //      -> that one item at the best trusted store, plus the same item much cheaper elsewhere if there is one.
    //    - broad want -> only options that are each best at something the customer cares about: any option that
    //      is no better than another on every priority is dropped (non-dominated set). Usually 2-5, cap 5.
    //    - a count the customer asked for (1-10) is honored.
    const count = Number.isInteger(opts.count) && opts.count >= 1 ? Math.min(10, opts.count) : 0;
    const photoExact = photo && mg.items.some((x) => x.exactVis || x.vis >= 0.95);
    const specificAsk = (q.models.length > 0 || (q.nums.length > 0 && q.hardSpecs.length > 0)) && fullHit;
    const exactWant = count === 1 || (!count && (opts.exact === true || photoExact || specificAsk));
    const askedExact = specificAsk || opts.exact === true;
    const exactLabel = photo ? "Same as photo" : askedExact ? "Exact match" : fullHit ? "Best match" : "Closest match";
    const out = [];
    const push = (x, g, label, why) => out.push({ ...x.it, label, why });

    if (exactWant) {
      push(mx, mg, exactLabel + condTag(mx), reason(photo ? "Same item as your photo" : askedExact ? "The exact item you asked for" : fullHit ? "Best fit for what you asked for" : "Closest to what you asked for (exact item not found)", storesTxt(mg), rateTxt(mg)));
      if (count === 1) return out;
      // Same item much cheaper elsewhere (another trusted-enough store, or the same model used / refurbished).
      let alt = null;
      for (const x of cand) {
        if (!x.userOK || x.g === mg || x.trust < 0.5 || x.multi || x.bundle || x.price > mx.price * 0.85) continue;
        if (!sameP(mg.seed.f, x.f, true)) continue;
        if (!alt || x.price < alt.price || (x.price === alt.price && x.trust > alt.trust)) alt = x;
      }
      if (!alt) for (const x of mg.items) if (x !== mx && x.userOK && x.trust >= 0.5 && x.price <= mx.price * 0.85 && (!alt || x.price < alt.price)) alt = x;
      if (alt) {
        const save = fmt(mx.price - alt.price);
        const lab = alt.f.cond === "used" ? `Used, ${save} less` : alt.f.cond === "renewed" ? `Refurb, ${save} less` : `${save} less`;
        push(alt, alt.g, lab, reason(`Same item for ${save} less`, alt.f.cond !== "new" ? condWord(alt.f.cond) : "smaller store, check the seller"));
      }
      return out;
    }

    // Priorities -> dimensions. Fit (how well it matches the ask) is always one. Defaults: price + rating.
    const anyReviews = groups.some((g) => g.n > 0);
    const revVal = (g) => (anyReviews ? g.n : g.stores);
    const rel = (a, b, frac, abs) => Math.max(abs, frac * Math.max(Math.abs(a), Math.abs(b)));
    const DIMS = {
      fit: { label: photo ? "Same as photo" : askedExact ? "Exact match" : "Best match", why: photo ? "Same item as your photo" : askedExact ? "The exact item you asked for" : "Closest to what you asked for", cmp: (a, b) => { const d = a.x.F - b.x.F; return Math.abs(d) <= 0.75 ? 0 : Math.sign(d); }, val: (e) => e.x.F },
      price: { label: "Cheapest", why: "Lowest price for a good option", cmp: (a, b) => { const d = b.x.price - a.x.price; return Math.abs(d) <= rel(a.x.price, b.x.price, 0.02, 0.5) ? 0 : Math.sign(d); }, val: (e) => -e.x.price },
      quality: { label: "Top rated", why: "Highest rating", cmp: (a, b) => { const d = a.g.q - b.g.q; return Math.abs(d) <= 0.05 ? 0 : Math.sign(d); }, val: (e) => e.g.q },
      reviews: { label: anyReviews ? "Most reviewed" : "Most stores", why: anyReviews ? "Most reviews" : "Sold by the most stores", cmp: (a, b) => { const d = revVal(a.g) - revVal(b.g); return Math.abs(d) <= rel(revVal(a.g), revVal(b.g), 0.1, anyReviews ? 5 : 0) ? 0 : Math.sign(d); }, val: (e) => revVal(e.g) },
    };
    const PRI_WORDS = { price: "price", cheap: "price", cheapest: "price", budget: "price", cost: "price", value: "price", affordable: "price",
      rating: "quality", rated: "quality", quality: "quality", best: "quality", "top rated": "quality", stars: "quality", reliable: "quality",
      reviews: "reviews", reviewed: "reviews", popular: "reviews", popularity: "reviews", "most reviewed": "reviews", "best seller": "reviews", bestseller: "reviews" };
    const featLabel = (s) => s.split(/\s+/).slice(0, 3).join(" ").replace(/^./, (c) => c.toUpperCase());
    const feats2 = [], keys = ["fit"];
    const addFeat = (phrase, why) => {
      const p = String(phrase || "").replace(/^(brand|color|colour|made by|by)\s+/i, "").trim().slice(0, 40);
      const t = tokenize(normText(p));
      if (!t.length || feats2.some((f) => f.t.join(" ") === t.join(" "))) return;
      const has = (x) => { const s = ` ${x.f.toks.join(" ")} `; return s.includes(` ${t.join(" ")} `) || (Array.isArray(x.it.colors) && x.it.colors.some((c) => ` ${tokenize(normText(c)).join(" ")} `.includes(` ${t.join(" ")} `))); };
      const k = "feat:" + t.join(" ");
      feats2.push({ t });
      DIMS[k] = { label: featLabel(p), why: why || `Has "${p}"`, cmp: (a, b) => (has(a.x) === has(b.x) ? 0 : has(a.x) ? 1 : -1), val: (e) => (has(e.x) ? 1 : 0), feature: true };
      keys.push(k);
    };
    const pri = (Array.isArray(opts.priorities) ? opts.priorities : []).map((s) => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 8);
    for (const p of pri) {
      const d = PRI_WORDS[p] || PRI_WORDS[p.replace(/^(lowest|best|highest|most|good|great|low)\s+/, "")];
      if (d) { if (!keys.includes(d)) keys.push(d); } else addFeat(p);
    }
    if (!pri.some((p) => PRI_WORDS[p] || PRI_WORDS[p.replace(/^(lowest|best|highest|most|good|great|low)\s+/, "")])) for (const d of ["price", "quality"]) if (!keys.includes(d)) keys.push(d);
    const colors = (Array.isArray(opts.colors) ? opts.colors : []).filter(Boolean);
    function colorHas(x, c) {
      const t = tokenize(normText(c)).join(" ");
      if (!t) return false;
      if (` ${x.f.toks.join(" ")} `.includes(` ${t} `)) return true;
      return Array.isArray(x.it.colors) && x.it.colors.some((y) => ` ${tokenize(normText(y)).join(" ")} `.includes(` ${t} `));
    }
    if (colors.length > 1) for (const c of colors) addFeat(c, `In ${c}`);   // "black or pink": keep the best of each color

    // One entry per product group: its cheapest trusted offer that fits the user's filters.
    const entries = [];
    for (const g of groups) {
      if (g !== mg && g.stars < qFloor) continue;
      let offs = g.items.filter((x) => x.userOK && x.trust >= 0.5 && (x.tier <= 3 || g === mg) && !x.multi);
      if (!offs.length) continue;
      offs = prefer(offs, (x) => x.trust >= 0.6);
      const x = g === mg ? mx : offs.sort((a, b) => a.price - b.price)[0];
      if (x.price > band && g !== mg && !keys.includes("quality")) continue;   // far pricier than typical, and quality isn't asked for
      entries.push({ x, g });
      // "black or pink": also offer this product's cheapest listing in each other asked-for color
      if (colors.length > 1) for (const c of colors) {
        if (colorHas(x, c)) continue;
        const cx = offs.filter((o) => colorHas(o, c)).sort((a, b) => a.price - b.price)[0];
        if (cx) entries.push({ x: cx, g, color: c });
      }
    }
    const dominates = (a, b) => { let better = false; for (const k of keys) { const c = DIMS[k].cmp(a, b); if (c < 0) return false; if (c > 0) better = true; } return better; };
    // The best match always stays (it is what was asked for); every other option must not be dominated.
    const nd = entries.filter((e) => e.g === mg || !entries.some((o) => o !== e && dominates(o, e)));
    const sameModel = (a, b) => {
      const ca = a.color || "", cb = b.color || "";
      if (a.g === b.g) return ca === cb && a.x === b.x || ca === cb;
      if (colors.length > 1 && a.x !== b.x && colors.some((c) => colorHas(a.x, c) !== colorHas(b.x, c))) return false;
      return a.g.cond === b.g.cond && (sameP(a.g.seed.f, b.g.seed.f, true) || sameP(a.x.f, b.x.f, true));
    };
    const target = count || Math.min(5, Math.max(1, nd.length));
    const chosen = [];
    const canAdd = (e) => chosen.length < target && !chosen.includes(e) && !chosen.some((c) => sameModel(c, e));
    // Balance score: average normalized rank across the chosen priorities (for filling and tie-breaks).
    const norm01 = new Map();
    for (const k of keys) {
      const vals = entries.map((e) => DIMS[k].val(e)), lo = Math.min(...vals), hi = Math.max(...vals);
      for (const e of entries) norm01.set(e, (norm01.get(e) || 0) + (hi > lo ? (DIMS[k].val(e) - lo) / (hi - lo) : 1));
    }
    const balance = (e) => norm01.get(e) / keys.length;
    // a) winners first: the best option on each priority (fit first, then in the order the customer gave them)
    for (const k of keys) {
      const pool = nd.filter(canAdd);
      if (!pool.length) continue;
      const w = pool.reduce((a, b) => { const c = DIMS[k].cmp(a, b); return c > 0 || (c === 0 && balance(a) >= balance(b)) ? a : b; });
      if (k !== "fit" && DIMS[k].feature && !DIMS[k].val(w)) continue;
      chosen.push(w);
    }
    // b) then the other non-dominated options, c) then (only if a count was asked for) the next best overall
    for (const e of [...nd].sort((a, b) => balance(b) - balance(a))) if (canAdd(e)) chosen.push(e);
    if (count) for (const e of [...entries].sort((a, b) => balance(b) - balance(a))) if (canAdd(e)) chosen.push(e);
    if (!chosen.length) chosen.push(entries.find((e) => e.g === mg) || entries[0]);

    // 7. Labels: what each option wins at among the ones shown (1-3 words). The best match always comes first.
    chosen.sort((a, b) => (a.g === mg ? -1 : b.g === mg ? 1 : 0));
    const usedLabels = new Set();
    for (const e of chosen) {
      if (!e) continue;
      let lab = "", why = "";
      for (const k of keys) {
        const top = chosen.every((o) => o === e || DIMS[k].cmp(e, o) >= 0) && chosen.some((o) => o !== e && DIMS[k].cmp(e, o) > 0);
        const solo = chosen.length === 1 && k === "fit";
        if ((top || solo) && !usedLabels.has(DIMS[k].label) && (!DIMS[k].feature || DIMS[k].val(e))) { lab = DIMS[k].label; why = DIMS[k].why; break; }
      }
      if (!lab && e.g === mg) { lab = photo ? "Same as photo" : askedExact ? "Exact match" : DIMS.fit.label; why = DIMS.fit.why; }
      if (!lab) {   // a trade-off option: name the thing it is strongest at among the ones shown
        const SOFT = { price: ["Low price", "Lower price than most options shown"], quality: ["Highly rated", "Rated higher than most options shown"], reviews: [anyReviews ? "Popular" : "Widely sold", anyReviews ? "More reviews than most options shown" : "Sold by many stores"] };
        let bestK = "", bestF = 0;
        for (const k of keys) {
          if (k === "fit") continue;
          const others = chosen.filter((o) => o && o !== e);
          const f = others.length ? others.filter((o) => DIMS[k].cmp(e, o) > 0).length / others.length : 0;
          if (f > bestF) { bestF = f; bestK = k; }
        }
        if (bestK && SOFT[bestK]) [lab, why] = SOFT[bestK];
        else if (bestK) { lab = DIMS[bestK].label; why = DIMS[bestK].why; }
        else { lab = "Good balance"; why = "Good mix of price and rating"; }
      }
      usedLabels.add(lab);
      const extra = DIMS.price.label === lab ? (e.x.price < mx.price ? `${fmt(mx.price - e.x.price)} less than the best match` : "") : "";
      push(e.x, e.g, lab + condTag(e.x), reason(why, extra, rateTxt(e.g), storesTxt(e.g)));
    }
    return out;
  }

  // Share (0..1) of the request found in a title. Also used to re-find a Google Shopping listing.
  const relevance = (query, title) => cover(termsOf(String(query || "")).terms, feats(String(title || ""), ""), false);
  // Warm up once when the Worker loads (compiles the code paths and patterns), so the first real search is faster.
  try {
    const w = (title, price, store, source, rating, reviews) => ({ id: source + ":" + title, source, store, title, price, currency: "USD", url: "https://example.com/" + price, rating, reviews, quality: 0.5 });
    pickProducts("Acme widget", [w("Acme X100 Widget, 2 Qt - Black", 50, "Walmart", "gshop", 4.5, 100), w("Acme X100 Widget Used", 30, "eBay (Used)", "ebay", null, 500),
      w("Case for Acme X100", 9, "Amazon.com", "gshop", 4.6, 50), w("Acme X200 Widget Pro 2qt", 70, "Best Buy", "bestbuy", 4.7, 300)], { priorities: ["price", "rating"] });
  } catch { /* never block loading */ }
  return { pickProducts, relevance };
})();
function pickProducts(query, items, opts) { return RANK.pickProducts(query, items, opts); }

// ---------------- REFINEMENT: colors, price floor ----------------
const COLOR_SYN = { grey: "gray", gray: "grey" };
function hasColor(item, c) {
  const alts = [c, COLOR_SYN[norm(c)] || ""].filter(Boolean);
  return alts.some((x) => hasPhrase(item.title, x) || (Array.isArray(item.colors) && item.colors.some((y) => hasPhrase(y, x))));
}

// ---------------- NARROW DOWN: the 2-3 questions that split this market most ----------------
// Built-in table for common categories (choices are matched against real listing titles, whole words).
// Anything not in the table gets questions found in the listings themselves (frequent words, brands).
// Price ranges always come from the real prices.
const CATEGORIES = [
  { names: ["headphones", "headphone", "headset"], qs: [
    { id: "connection", q: "Wireless or wired?", c: [["Wireless", "wireless", "bluetooth"], ["Wired", "wired", "3.5mm", "aux"]] },
    { id: "fit", q: "Over-ear or on-ear?", c: [["Over-ear", "over ear", "around ear"], ["On-ear", "on ear"]] },
    { id: "anc", q: "Noise cancelling?", c: [["Noise cancelling", "noise cancelling", "noise canceling", "anc"], ["Not needed", "!noise"]] } ] },
  { names: ["earbuds", "earbud", "earphones", "in ear"], qs: [
    { id: "anc", q: "Noise cancelling?", c: [["Noise cancelling", "noise cancelling", "noise canceling", "anc"], ["Not needed", "!noise"]] },
    { id: "use", q: "Mostly for?", c: [["Workouts", "sport", "sports", "workout", "running", "sweatproof", "ear hook"], ["Everyday", "!sport"]] },
    { id: "eco", q: "Works best with?", c: [["iPhone", "airpods", "apple", "iphone"], ["Android", "galaxy", "pixel", "android"]] } ] },
  { names: ["laptop", "notebook", "macbook", "chromebook"], qs: [
    { id: "os", q: "Which kind?", c: [["Mac", "macbook", "apple"], ["Windows", "windows"], ["Chromebook", "chromebook"]] },
    { id: "use", q: "Mostly for?", c: [["Gaming", "gaming", "rtx", "geforce"], ["School / work", "!gaming"]] },
    { id: "size", q: "Screen size?", c: [["13-14 inch", "13", "13.3", "13.6", "14", "14 inch"], ["15-16 inch", "15", "15.6", "16", "16 inch"], ["17 inch +", "17", "17.3", "18"]] } ] },
  { names: ["phone", "smartphone", "cell phone", "iphone", "android phone"], qs: [
    { id: "os", q: "iPhone or Android?", c: [["iPhone", "iphone"], ["Android", "galaxy", "pixel", "motorola", "oneplus", "android"]] },
    { id: "cond", q: "New or used is fine?", c: [["New", "!used"], ["Used / renewed OK", "used", "renewed", "refurbished", "pre owned"]] },
    { id: "lock", q: "Unlocked?", c: [["Unlocked", "unlocked"], ["Carrier is fine", "!unlocked"]] } ] },
  { names: ["tv", "television", "smart tv"], qs: [
    { id: "size", q: "What size?", c: [["Up to 43\"", "32", "40", "43"], ["50-55\"", "50", "55"], ["65\"+", "65", "70", "75", "77", "85"]] },
    { id: "panel", q: "Picture type?", c: [["OLED", "oled"], ["QLED / LED", "qled", "led", "mini led"]] } ] },
  { names: ["monitor", "display"], qs: [
    { id: "use", q: "Mostly for?", c: [["Gaming", "gaming", "144hz", "165hz", "240hz"], ["Work", "!gaming"]] },
    { id: "size", q: "Size?", c: [["24\" or less", "22", "24"], ["27\"", "27"], ["32\"+", "32", "34", "49"]] },
    { id: "res", q: "Resolution?", c: [["4K", "4k", "uhd"], ["1440p", "1440p", "qhd", "2k"], ["1080p", "1080p", "fhd"]] } ] },
  { names: ["vacuum", "vacuum cleaner"], qs: [
    { id: "type", q: "Which kind?", c: [["Robot", "robot"], ["Cordless stick", "cordless", "stick"], ["Upright / corded", "upright", "corded"]] },
    { id: "pets", q: "Pets at home?", c: [["Yes, pet hair", "pet"], ["No", "!pet"]] } ] },
  { names: ["air fryer", "airfryer"], qs: [
    { id: "size", q: "How many people?", c: [["1-2 (up to 4 qt)", "2 qt", "3 qt", "4 qt", "mini"], ["3-4 (5-6 qt)", "5 qt", "5.5 qt", "5.8 qt", "6 qt"], ["Family (7 qt +)", "7 qt", "8 qt", "9 qt", "10 qt"]] },
    { id: "basket", q: "One basket or two?", c: [["One basket", "!dual"], ["Two baskets", "dual", "2 basket", "two basket"]] } ] },
  { names: ["coffee maker", "coffee machine", "espresso machine", "coffee"], qs: [
    { id: "type", q: "Which kind?", c: [["Drip", "drip", "cup"], ["Espresso", "espresso"], ["Single-serve pods", "k cup", "keurig", "pod", "nespresso"]] },
    { id: "grind", q: "Built-in grinder?", c: [["Yes", "grinder", "grind"], ["No", "!grinder"]] } ] },
  { names: ["mattress"], qs: [
    { id: "size", q: "What size?", c: [["Twin", "twin"], ["Full / Queen", "full", "queen"], ["King", "king"]] },
    { id: "type", q: "Feel?", c: [["Memory foam", "memory foam", "foam"], ["Hybrid / springs", "hybrid", "spring", "innerspring"]] } ] },
  { names: ["shoes", "sneakers", "running shoes", "boots", "sandals"], qs: [
    { id: "who", q: "For?", c: [["Men", "men", "mens"], ["Women", "women", "womens"], ["Kids", "kids", "boys", "girls", "youth"]] },
    { id: "use", q: "Mostly for?", c: [["Running", "running", "run"], ["Walking / everyday", "walking", "casual", "lifestyle"], ["Training", "training", "gym", "cross"]] } ] },
  { names: ["backpack", "bookbag"], qs: [
    { id: "use", q: "Mostly for?", c: [["School / laptop", "laptop", "school"], ["Travel", "travel", "carry on"], ["Hiking", "hiking", "outdoor", "trail"]] },
    { id: "water", q: "Waterproof?", c: [["Yes", "waterproof", "water resistant"], ["Not needed", "!waterproof"]] } ] },
  { names: ["office chair", "gaming chair", "desk chair", "chair"], qs: [
    { id: "type", q: "Which style?", c: [["Ergonomic office", "ergonomic", "office", "mesh"], ["Gaming", "gaming", "racing"]] },
    { id: "lumbar", q: "Lumbar support?", c: [["Yes", "lumbar"], ["Not needed", "!lumbar"]] } ] },
  { names: ["desk", "standing desk", "computer desk"], qs: [
    { id: "type", q: "Standing or regular?", c: [["Standing / adjustable", "standing", "adjustable", "electric", "sit stand"], ["Regular", "!standing"]] },
    { id: "shape", q: "Shape?", c: [["Straight", "!l shaped"], ["L-shaped", "l shaped", "corner"]] } ] },
  { names: ["camera", "digital camera", "mirrorless camera", "dslr"], qs: [
    { id: "type", q: "Which kind?", c: [["Mirrorless", "mirrorless"], ["DSLR", "dslr"], ["Point & shoot", "point and shoot", "compact"], ["Action cam", "action", "gopro"]] },
    { id: "use", q: "Mostly for?", c: [["Photos", "!vlog"], ["Video / vlogging", "vlog", "vlogging", "4k video"]] } ] },
  { names: ["speaker", "bluetooth speaker", "soundbar", "smart speaker"], qs: [
    { id: "type", q: "Which kind?", c: [["Portable", "portable", "bluetooth"], ["Soundbar / home", "soundbar", "home theater"], ["Smart speaker", "alexa", "echo", "google", "smart"]] },
    { id: "water", q: "Waterproof?", c: [["Yes", "waterproof", "ip67", "ipx7"], ["Not needed", "!waterproof"]] } ] },
  { names: ["smartwatch", "smart watch", "watch", "fitness tracker"], qs: [
    { id: "type", q: "Which kind?", c: [["Smartwatch", "smartwatch", "smart watch"], ["Fitness tracker", "fitness", "tracker", "band"], ["Classic watch", "quartz", "automatic", "analog"]] },
    { id: "eco", q: "Works with?", c: [["iPhone", "apple watch", "iphone"], ["Android", "galaxy", "android", "pixel"]] } ] },
  { names: ["tablet", "ipad"], qs: [
    { id: "os", q: "Which kind?", c: [["iPad", "ipad"], ["Android", "galaxy tab", "android"], ["Fire / kids", "fire", "kids"]] },
    { id: "size", q: "Screen size?", c: [["Small (8-9\")", "8", "8.3", "8.7"], ["Standard (10-11\")", "10", "10.2", "10.9", "11"], ["Large (12\"+)", "12", "12.4", "12.9", "13"]] } ] },
  { names: ["keyboard"], qs: [
    { id: "type", q: "Which kind?", c: [["Mechanical", "mechanical"], ["Regular / quiet", "membrane", "quiet", "slim"]] },
    { id: "connection", q: "Wireless or wired?", c: [["Wireless", "wireless", "bluetooth"], ["Wired", "wired", "usb"]] },
    { id: "size", q: "Size?", c: [["Full size", "full size"], ["Compact", "tkl", "60%", "65%", "75%", "compact", "mini"]] } ] },
  { names: ["mouse", "mice"], qs: [
    { id: "use", q: "Mostly for?", c: [["Gaming", "gaming"], ["Work", "!gaming"]] },
    { id: "connection", q: "Wireless or wired?", c: [["Wireless", "wireless", "bluetooth"], ["Wired", "wired", "usb"]] } ] },
  { names: ["stroller", "pram"], qs: [
    { id: "type", q: "Which kind?", c: [["Full-size", "full size", "travel system"], ["Lightweight / travel", "lightweight", "compact", "travel"], ["Jogging", "jogging", "jogger"], ["Double", "double", "twin"]] } ] },
  { names: ["car seat", "booster seat"], qs: [
    { id: "type", q: "For what age?", c: [["Infant", "infant"], ["Convertible", "convertible", "all in one", "3 in 1", "4 in 1"], ["Booster", "booster"]] } ] },
  { names: ["blender"], qs: [
    { id: "type", q: "Which kind?", c: [["Full-size", "full size", "countertop", "professional"], ["Personal / single-serve", "personal", "portable", "single serve"]] } ] },
  { names: ["bike", "bicycle", "ebike", "e-bike"], qs: [
    { id: "power", q: "Electric?", c: [["Electric", "electric", "ebike", "e bike"], ["Regular", "!electric"]] },
    { id: "type", q: "Riding where?", c: [["Road / city", "road", "city", "commuter", "hybrid"], ["Mountain / trail", "mountain", "mtb", "trail"]] } ] },
  { names: ["printer"], qs: [
    { id: "type", q: "Ink or laser?", c: [["Ink", "inkjet", "ink"], ["Laser", "laser"]] },
    { id: "all", q: "Need scan/copy too?", c: [["Yes, all-in-one", "all in one", "scanner", "copier"], ["Print only", "!scanner"]] } ] },
];

// A choice matches a title if any of its words appear (whole words). "!word" means "does NOT have word".
function choiceHit(title, words) {
  const pos = words.filter((w) => !w.startsWith("!")), neg = words.filter((w) => w.startsWith("!")).map((w) => w.slice(1));
  if (neg.length && neg.some((w) => hasPhrase(title, w))) return false;
  if (pos.length) return pos.some((w) => hasPhrase(title, w));
  return neg.length > 0;
}
function choiceApply(words) {
  const pos = words.filter((w) => !w.startsWith("!")), neg = words.filter((w) => w.startsWith("!")).map((w) => w.slice(1));
  if (pos.length) return { any_of: pos.slice(0, 8) };   // find_products keeps listings that have any of these words
  return neg.length ? { avoid: neg } : {};
}
function niceRound(x) {
  const step = x < 20 ? 5 : x < 100 ? 10 : x < 500 ? 25 : x < 2000 ? 50 : x < 10000 ? 250 : 1000;
  return Math.max(step, Math.round(x / step) * step);
}
function findCategory(query) {
  let best = null, len = 0;
  for (const c of CATEGORIES) for (const n of c.names) if (hasPhrase(query, n) && n.length > len) { best = c; len = n.length; }
  return best;
}
const STOPWORDS = new Set(["the", "and", "for", "with", "new", "pack", "set", "inch", "black", "white", "gray", "grey", "blue", "red", "pink", "silver", "gold", "green", "of", "in", "to", "by", "on", "a", "an", "2024", "2025", "2026", "edition", "version", "model", "size"].map(stem));

function narrowDown(query, items, maxPrice) {
  const qTok = new Set(tokens(query).filter((w) => !FILLER.includes(w)));
  const pool = items.filter((i) => {
    if (!validItem(i) || i.junk || JUNK_RE.test(i.title)) return false;
    if (maxPrice && i.price > maxPrice) return false;
    const t = tokens(i.title);
    if (t.some((w) => ACCESSORY.has(w) && !qTok.has(w))) return false;
    return !qTok.size || t.some((w) => qTok.has(w));
  });
  const n = pool.length;
  const cat = findCategory(query);
  const scored = [];
  const scoreQ = (id, question, choices) => {   // choices: [{label, hit(title), apply}]
    const counts = choices.map((c) => pool.filter((i) => c.hit(i.title)).length);
    const live = choices.map((c, k) => ({ ...c, count: counts[k] })).filter((c) => !n || c.count > 0);
    if (n && live.filter((c) => c.count >= Math.max(1, 0.08 * n)).length < 2) return;
    const total = live.reduce((s, c) => s + c.count, 0);
    let ent = 0;
    for (const c of live) if (c.count) { const p = c.count / total; ent -= p * Math.log(p); }
    const balance = live.length > 1 ? ent / Math.log(live.length) : 0;
    const coverage = n ? Math.min(1, total / n) : 0.5;
    scored.push({ id, question, choices: live.slice(0, 4).map(({ label, count, apply }) => ({ label, count: n ? count : null, apply })), score: n ? balance * coverage : 1 - scored.length * 0.01 });
  };
  if (cat) for (const qd of cat.qs) scoreQ(qd.id, qd.q, qd.c.map(([label, ...ws]) => ({ label, hit: (t) => choiceHit(t, ws), apply: choiceApply(ws) })));

  // Not in the table (or the table didn't split these listings): words that split the real listings.
  if (scored.length < 2 && n >= 6) {
    const df = new Map(), shown = new Map();
    for (const i of pool) {
      for (const w of new Set(tokens(i.title))) df.set(w, (df.get(w) || 0) + 1);
      for (const raw of words(i.title)) { const k = stem(raw); const m = shown.get(k) || new Map(); m.set(raw, (m.get(raw) || 0) + 1); shown.set(k, m); }
    }
    const display = (k) => { const m = shown.get(k); return m ? [...m].sort((a, b) => b[1] - a[1])[0][0] : k; };
    const cands = [...df].filter(([w, c]) => c / n >= 0.12 && c / n <= 0.6 && w.length >= 3 && !/^\d+$/.test(w) && !qTok.has(w) && !STOPWORDS.has(w) && !FILLER.includes(w) && !isModel(w))
      .sort((a, b) => b[1] - a[1]);
    const picked = [];
    for (const [w] of cands) {
      const has = new Set(pool.filter((i) => tokens(i.title).includes(w)));
      if (picked.some((p) => { let o = 0; for (const x of has) if (p.has.has(x)) o++; return o > 0.5 * Math.min(has.size, p.has.size); })) continue;
      picked.push({ w, has });
      if (picked.length === 3) break;
    }
    if (picked.length >= 2) scoreQ("kind", "Which kind?", picked.map((p) => { const d = display(p.w); return { label: d.replace(/^./, (c) => c.toUpperCase()), hit: (t) => tokens(t).includes(p.w), apply: { any_of: [d] } }; }));
    // Brands: the first word of the title, when a few brands make up a good share.
    const bc = new Map();
    for (const i of pool) { const b = (String(i.title).match(/^[A-Za-z][A-Za-z0-9&'-]{1,20}/) || [""])[0]; const k = stem(norm(b)); if (b && !STOPWORDS.has(k) && !FILLER.includes(k) && !qTok.has(k)) bc.set(b, (bc.get(b) || 0) + 1); }
    const brands = [...bc].filter(([, c]) => c / n >= 0.1).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (brands.length >= 2) scoreQ("brand", "Any brand you like?", brands.map(([b]) => ({ label: b, hit: (t) => hasPhrase(t, b), apply: { any_of: [b] } })));
  }
  scored.sort((a, b) => b.score - a.score);

  // Price ranges from the real prices (thirds of the listings).
  let priceQ = null;
  const prices = pool.map((i) => i.price).sort((a, b) => a - b);
  if (!maxPrice && prices.length >= 5 && prices[prices.length - 1] / prices[0] >= 1.8) {
    const A = niceRound(prices[Math.floor(prices.length / 3)]), B = niceRound(prices[Math.floor((2 * prices.length) / 3)]);
    const bands = A < B
      ? [[`Under ${dollars(A)}`, (p) => p < A, { max_price: A }], [`${dollars(A)}-${dollars(B)}`, (p) => p >= A && p <= B, { min_price: A, max_price: B }], [`Over ${dollars(B)}`, (p) => p > B, { min_price: B }]]
      : [[`Under ${dollars(A)}`, (p) => p < A, { max_price: A }], [`${dollars(A)}+`, (p) => p >= A, { min_price: A }]];
    priceQ = { id: "budget", question: "Budget?", choices: bands.map(([label, f, apply]) => ({ label, count: prices.filter(f).length, apply })).filter((c) => c.count > 0) };
    if (priceQ.choices.length < 2) priceQ = null;
  }
  const qs = scored.slice(0, priceQ ? 2 : 3).map(({ score, ...q }) => q);
  if (priceQ) qs.push(priceQ);
  return {
    query, category: cat ? cat.names[0] : null, listings: n,
    price: prices.length ? { low: prices[0], typical: prices[Math.floor(prices.length / 2)], high: prices[prices.length - 1] } : null,
    questions: qs.slice(0, 3),
  };
}

// ---------------- LIMITS / COUNTERS ----------------
// D1 (if bound as DB) gives exact, race-free counters with 100k free writes/day.
// Without it, KV is used best-effort: KV allows 1 write/sec per key and 1,000 writes/day on the free plan,
// so a failed counter write must never break a search.
let d1Ready = null;
async function bump(env, key, max) {
  if (env.DB) {
    try {
      d1Ready = d1Ready || env.DB.prepare("CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)").run();
      await d1Ready;
      const row = await env.DB.prepare("INSERT INTO counters (k, n, exp) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = n + 1 RETURNING n")
        .bind(key, Math.floor(Date.now() / 1000) + 172800).first();
      return num(row && row.n) <= max;
    } catch { d1Ready = null; /* fall through to KV */ }
  }
  if (!env.WATCHES) return true;
  const n = num(await env.WATCHES.get(key));
  if (n >= max) return false;
  try { await env.WATCHES.put(key, String(n + 1), { expirationTtl: 172800 }); }
  catch (e) {
    // 1-write/sec 429s are ignored, but if the daily KV write quota is used up the counters can't count:
    // stop searches for the day instead of allowing unlimited paid API calls.
    if (/limit exceeded/i.test(String(e && e.message))) return false;
  }
  return true;
}

// Per ChatGPT user per day (anonymous id from _meta), per IP for callers without one, plus a daily cap for everyone.
async function useSearch(env, ctx = {}) {
  if (!env.WATCHES && !env.DB) return;
  const day = new Date().toISOString().slice(0, 10);
  const who = ctx.subject ? "u:" + (await hashHex("sub:" + ctx.subject)) : "ip:" + (ctx.ip || "unknown");
  const limit = ctx.subject ? SEARCHES_PER_DAY : num(env.ANON_DAILY_PER_IP) || ANON_PER_IP;
  if (!(await bump(env, `count:${day}:${who}`, limit))) throw new Error(`Daily search limit reached (${limit}). It resets at midnight UTC.`);
  const cap = num(env.DAILY_SEARCH_CAP) || DEFAULT_DAILY_CAP;
  if (!(await bump(env, `count:${day}:all`, cap))) throw new Error("Busy today. Try again tomorrow.");
}

// ---------------- WATCHES (KV) ----------------
// A watch belongs to the anonymous ChatGPT user id (_meta["openai/subject"]), never to a typed email, so nobody
// can list or stop someone else's watches by guessing an email.
//   watch:<owner hash>:<id>     the watch (KV metadata lets the cron pick due watches from one list call)
//   cf:<email hash>             confirm token (2 days)          ok:<email hash>   address confirmed
//   pend:<email hash>:<owner hash>:<id>   watches waiting for that address to be confirmed (2 days)
const watchKey = (w) => `watch:${w.oh}:${w.id}`;
async function ownerHash(ctx) {
  if (!ctx || !ctx.subject) throw new Error("Price watches need ChatGPT's anonymous user id, and this chat didn't send one.");
  return hashHex("sub:" + ctx.subject);
}
async function putWatch(env, w) {
  const exp = Math.max(Math.floor(Date.now() / 1000) + 120, Math.floor(w.expiresAt / 1000) + 3600);
  await env.WATCHES.put(watchKey(w), JSON.stringify(w), {
    expiration: exp, metadata: { e: w.expiresAt, lc: w.lastChecked || 0, s: w.itemId.split(":")[0], c: w.confirmed ? 1 : 0 },
  });
}
async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const p = await env.WATCHES.list({ prefix, cursor });
    out.push(...p.keys);
    cursor = p.list_complete ? null : p.cursor;
  } while (cursor);
  return out;
}
async function listWatches(env, oh) {
  const out = [];
  for (const k of await listAll(env, `watch:${oh}:`)) {
    const w = parse(await env.WATCHES.get(k.name));
    if (w && Date.now() <= w.expiresAt) out.push(w);
  }
  return out;
}

// Email shell: one quiet column, the product on a light stage, one button.
const mail = (inner) => `<div style="background:#ffffff;padding:24px 12px"><div style="max-width:480px;margin:0 auto;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#16181c">${inner}</div></div>`;
const mailBtn = (href, label) => `<a href="${esc(href)}" style="display:inline-block;background:#16181c;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:13px 24px;border-radius:999px">${esc(label)}</a>`;

async function sendEmail(env, to, subject, html, unsubUrl) {
  if (!env.RESEND_API_KEY || !env.ALERT_FROM) throw new Error("Email is not set up yet (RESEND_API_KEY / ALERT_FROM)");
  const body = { from: env.ALERT_FROM, to: [to], subject: String(subject).replace(/[\r\n]+/g, " ").slice(0, 150), html };
  if (unsubUrl) body.headers = { "List-Unsubscribe": `<${unsubUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    // Resend blocks requests with no User-Agent (403, error 1010); Workers send none by default.
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json", "User-Agent": `${SLUG}-worker/4.0` },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("Email failed (" + r.status + ")");
}

// One confirm email per address per 2 days at most. Once confirmed, later watches start right away.
async function sendConfirm(env, email, eh, base) {
  if (await env.WATCHES.get("cf:" + eh)) return "We already sent a confirm link to that email. Tap it to start the watch.";
  const t = randomId();
  await env.WATCHES.put("cf:" + eh, t, { expirationTtl: CONFIRM_DAYS * 86400 });
  const link = `${base}/confirm?e=${eh}&t=${t}`;
  await sendEmail(env, email, `Confirm your ${APP_NAME} price alert`,
    mail(`<p style="font-size:30px;line-height:1.1;font-weight:700;letter-spacing:-.6px;margin:0 0 12px">Confirm your price alert</p>
     <p style="font-size:16px;line-height:1.5;color:#3d424a;margin:0 0 24px">Someone, hopefully you, asked ${esc(APP_NAME)} in ChatGPT to email price alerts to this address.</p>
     ${mailBtn(link, "Confirm alert")}
     <p style="font-size:12px;color:#8a9099;margin:32px 0 0">Not you? Ignore this email and nothing will be sent.</p>`));
  return "Check your email and tap the confirm link to start the watch.";
}

// Alert once when the price reaches the target; again only for a clearly lower price, or after it went back up.
function shouldAlert(w, price) {
  if (price > w.target || (w.alerts || 0) >= MAX_ALERTS) return false;
  return w.alertedPrice == null || price <= w.alertedPrice - Math.max(0.5, w.alertedPrice * 0.02);
}

async function checkOne(env, name, now, stats) {
  const w = parse(await env.WATCHES.get(name));
  if (!w || !w.confirmed) return;
  if (now > w.expiresAt) { await env.WATCHES.delete(name).catch(() => {}); return; }
  try {
    const item = await getItem(w.itemId, env, { url: w.url, base: baseUrl(env, w.base) });
    stats.checked++;
    w.lastPrice = item.price; w.currency = item.currency; w.lastError = null;
    w.lowest = Math.min(num(w.lowest) || item.price, item.price);
    if (item.price > w.target) w.alertedPrice = null;           // went back up: the next drop alerts again
    else if (shouldAlert(w, item.price)) {
      const stop = `${baseUrl(env, w.base)}/stop?k=${w.oh}:${w.id}&t=${w.token}`;
      await sendEmail(env, w.email, `Price drop: ${item.title.slice(0, 60)} is ${money(item.price, item.currency)}`,
        mail(`${item.image ? `<div style="background:#E9ECEF;border-radius:28px;padding:32px;text-align:center;margin:0 0 24px"><img src="${esc(item.image)}" width="240" alt="" style="max-width:100%;height:auto;mix-blend-mode:multiply"></div>` : ""}
         <p style="font-size:14px;color:#6b717a;margin:0 0 2px">Price drop at ${esc(item.store)}</p>
         <p style="font-size:44px;line-height:1.05;font-weight:700;letter-spacing:-1.5px;margin:0 0 8px">${esc(money(item.price, item.currency))}</p>
         <p style="font-size:16px;line-height:1.45;color:#3d424a;margin:0 0 24px">${esc(item.title)}. Your target was ${esc(money(w.target))}.</p>
         ${mailBtn(item.url, "View at " + item.store)}
         <p style="font-size:12px;color:#8a9099;margin:32px 0 0">You asked ${esc(APP_NAME)} to watch this item. <a href="${esc(stop)}" style="color:#8a9099">Stop this alert</a></p>`), stop);
      w.alerts = (w.alerts || 0) + 1; w.alertedAt = now; w.alertedPrice = item.price; stats.alerted++;
    }
  } catch (e) {
    w.lastError = redact(e.message, env); stats.failed++;
  }
  w.lastChecked = now;
  await putWatch(env, w).catch(() => {});
}

// Free plan: 50 outside fetches per run, so each run checks at most MAX_CHECKS_PER_RUN due watches
// (each check = 1 store fetch + maybe 1 email), oldest first. Google Shopping watches cost a SerpApi credit per
// check, so they are checked less often (GSHOP_CHECK_HOURS).
async function checkWatches(env, now = Date.now()) {
  const stats = { watches: 0, due: 0, checked: 0, alerted: 0, failed: 0 };
  if (!env.WATCHES) return stats;
  const maxChecks = num(env.MAX_CHECKS_PER_RUN) || 20;
  const every = { gshop: (num(env.GSHOP_CHECK_HOURS) || 24) * 3600000, other: (num(env.CHECK_HOURS) || 6) * 3600000 };
  const due = [];
  for (const k of await listAll(env, "watch:")) {
    stats.watches++;
    const m = k.metadata || {};
    if (m.c === 0 || (m.e && now > m.e)) continue;              // unconfirmed or expired (KV deletes it soon)
    const gap = (m.s === "gshop" ? every.gshop : every.other) - 10 * 60000; // 10 min slack for cron timing
    if (!m.lc || now - m.lc >= gap) due.push({ name: k.name, lc: m.lc || 0 });
  }
  stats.due = due.length;
  due.sort((a, b) => a.lc - b.lc);
  const batch = due.slice(0, maxChecks);
  for (let i = 0; i < batch.length; i += 4) {                  // max 6 open connections per run
    await Promise.all(batch.slice(i, i + 4).map((d) => checkOne(env, d.name, now, stats).catch(() => { stats.failed++; })));
  }
  if (env.DB) await env.DB.prepare("DELETE FROM counters WHERE exp < ?1").bind(Math.floor(now / 1000)).run().catch(() => {});
  return stats;
}

// ---------------- PHOTO PROXY ----------------
// Product photos come from any store's CDN. The widget may only load images from our own origin (narrow CSP),
// so photos are served through /img?u=...&s=... (HMAC-signed, so it is not an open proxy).
// Key: IMG_KEY, or (if unset) derived from your other secrets. With no secrets at all, raw image links are used.
const imgKeyOf = (env) => env.IMG_KEY || SECRET_VARS.filter((k) => k !== "IMG_KEY").map((k) => env[k] || "").join("|").replace(/^\|+$/, "");
async function sign(env, s) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(imgKeyOf(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(s)));
  return [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function imgUrl(env, u, base) {
  const src = safeImg(u) || safeUrl(u);
  if (!src) return "";
  if (!base || !imgKeyOf(env)) return safeImg(u);
  return `${base}/img?u=${encodeURIComponent(src)}&s=${await sign(env, src)}`;
}
async function imgProxy(url, env) {
  const u = url.searchParams.get("u") || "";
  if (!imgKeyOf(env) || !safeUrl(u) || url.searchParams.get("s") !== (await sign(env, u))) return new Response("Bad link", { status: 403 });
  const host = (() => { try { return new URL(u).hostname; } catch { return ""; } })();
  if (!host || /^(localhost|127\.|10\.|192\.168\.|169\.254\.|\[|0\.)/i.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return new Response("Bad link", { status: 403 });
  let r;
  try { r = await fetch(u, { headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/*" }, cf: { cacheEverything: true, cacheTtl: 86400 } }); }
  catch { return new Response("No image", { status: 502 }); }
  const type = (r.headers.get("content-type") || "").toLowerCase();
  if (!r.ok || !type.startsWith("image/") || type.includes("svg") || num(r.headers.get("content-length")) > 5e6) return new Response("No image", { status: 404 });
  return new Response(r.body, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "cross-origin" } });
}

// ---------------- INPUT CHECKS ----------------
const str = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "");
const strList = (v, n = 10) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).map((x) => str(x, 60)).filter(Boolean).slice(0, n);
const splitColors = (v) => strList(v).flatMap((c) => c.split(/\s*(?:,|\/|\bor\b|\band\b)\s*/i)).map((c) => c.trim()).filter(Boolean).slice(0, 6);
function cleanFindArgs(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("Bad arguments");
  const photoUrl = a.photo && typeof a.photo === "object" ? str(a.photo.download_url, 4096) : "";
  const cnt = Math.round(num(a.count));
  const out = {
    query: str(a.query, 200), must_have: strList(a.must_have), avoid: strList(a.avoid), any_of: strList(a.any_of), use_case: str(a.use_case, 120),
    colors: splitColors(a.color), priorities: strList(a.priorities, 8),
    condition: ["new", "used"].includes(a.condition) ? a.condition : "any",
    min_price: num(a.min_price) > 0 ? num(a.min_price) : 0, max_price: num(a.max_price) > 0 ? num(a.max_price) : 0,
    count: cnt >= 1 && cnt <= 10 ? cnt : 0, exact: a.exact === true,
    // Only real https URLs go to Google Lens (each lookup costs a SerpApi credit).
    photoUrl: /^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d+)?\//i.test(photoUrl) && !/^https:\/\/(localhost|[\d.]+|\[)/i.test(photoUrl) ? photoUrl : "",
  };
  if (!out.query && !out.photoUrl) throw new Error("Say what to look for, or send a photo");
  if (out.min_price && out.max_price && out.min_price > out.max_price) [out.min_price, out.max_price] = [out.max_price, out.min_price];
  return out;
}

// ---------------- TOOLS ----------------
const PICK_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" }, label: { type: "string" }, why: { type: "string" }, title: { type: "string" }, price: { type: "number" },
    currency: { type: "string" }, store: { type: "string" }, url: { type: "string" }, image: { type: "string" },
  },
  required: ["id", "label", "title", "price", "store", "url"],
};
const FIND_OUTPUT_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" }, searched: { type: "number" }, note: { type: "string" }, picks: { type: "array", items: PICK_SCHEMA } },
  required: ["picks"],
};
const NARROW_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string" }, category: { type: ["string", "null"] }, listings: { type: "number" },
    questions: { type: "array", items: { type: "object", properties: { id: { type: "string" }, question: { type: "string" }, choices: { type: "array", items: { type: "object", properties: { label: { type: "string" }, count: { type: ["number", "null"] }, apply: { type: "object" } }, required: ["label"] } } }, required: ["id", "question", "choices"] } },
  },
  required: ["questions"],
};
const OPENAI_FILE = {
  type: "object",
  properties: { download_url: { type: "string" }, file_id: { type: "string" }, mime_type: { type: "string" }, file_name: { type: "string" } },
  required: ["download_url", "file_id"],
  additionalProperties: false,
};

const TOOLS = [
  {
    name: "find_products",
    title: "Find products",
    description:
      "Use this when someone wants a physical product to buy, compare or price-check, or sends a photo and asks what it is or where to get it — however they say it, typed, spoken or slangy ('need a thing to cook fries without oil', 'cheap good headphones fr', 'a dupe for the Dyson Airwrap', a photo with 'where can I get this'). " +
      "Turn what they mean into a clean query plus filters. The number of results depends on the want: an exact item (a model number, a clear photo match, 'this exact one') returns that one item at the best trustworthy store; a broad want returns only options that are each best at something the user cares about (usually 2-5). " +
      "Each card shows photo, price and store link with a 1-3 word label saying why it is there. Set count only if the user asks for a number. Do not use for services, travel, food delivery, digital goods, or trading.",
    fileParams: ["photo"],
    inputSchema: {
      type: "object",
      $defs: { OpenAIFile: OPENAI_FILE },
      properties: {
        photo: { $ref: "#/$defs/OpenAIFile", description: "The user's photo of the item, if they sent one" },
        query: { type: "string", maxLength: 200, description: "Clean product search worked out from what the user meant or from their photo (brand, model, any text on the label), e.g. 'Ninja AF101 air fryer'" },
        priorities: { type: "array", maxItems: 8, items: { type: "string", maxLength: 60 }, description: "What matters to the user, most important first, e.g. ['price','rating'], ['noise cancelling','brand sony']. Use 'price', 'rating' or 'reviews' for those; anything else is a feature to look for." },
        count: { type: "integer", minimum: 1, maximum: 10, description: "Only if the user asked for a specific number of options" },
        exact: { type: "boolean", description: "True when the user wants one exact item ('this exact one', a specific model)" },
        color: { type: "array", maxItems: 6, items: { type: "string", maxLength: 30 }, description: "Colors the user wants; several means any of them (e.g. ['black','pink'])" },
        must_have: { type: "array", maxItems: 10, items: { type: "string", maxLength: 60 }, description: "Words the item must have (e.g. 'wireless', '5 qt')" },
        any_of: { type: "array", maxItems: 10, items: { type: "string", maxLength: 60 }, description: "Keep items that have at least one of these words (from narrow_down answers)" },
        avoid: { type: "array", maxItems: 10, items: { type: "string", maxLength: 60 }, description: "Words to exclude (e.g. 'case', 'refurbished', a brand they dislike)" },
        use_case: { type: "string", maxLength: 120, description: "What it's for, in a few words" },
        condition: { type: "string", enum: ["any", "new", "used"], description: "Default any" },
        min_price: { type: "number", description: "Lowest price in USD, if they gave a range" },
        max_price: { type: "number", description: "Budget in USD" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: FIND_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    ui: true, invoking: "Looking at what's for sale…", invoked: "Here's what fits",
    async run(raw, env, ctx) {
      const a = cleanFindArgs(raw);
      await useSearch(env, ctx);
      const extra = [...a.must_have, ...(a.any_of.length && /^[\p{L} ]+$/u.test(a.any_of[0]) ? [a.any_of[0]] : []), ...(a.colors.length === 1 ? a.colors : [])];
      const search = [a.query, ...extra].join(" ").slice(0, 120);
      const sopts = { base: ctx.base, min_price: a.min_price, max_price: a.max_price, condition: a.condition };
      const [found, lens] = await Promise.all([
        search ? searchAll(search, env, sopts) : { items: [], problems: [] },
        lensSearch(a.photoUrl, env).catch((e) => ({ error: redact(e.message, env) })),
      ]);
      let { items, problems } = found;
      if (items.length < 3 && a.query && search !== a.query) ({ items, problems } = await searchAll(a.query, env, sopts));
      if (Array.isArray(lens)) items = [...lens, ...items]; else problems.push(lens.error);
      const notes = [];
      if (a.min_price) items = items.filter((i) => i.price >= a.min_price);
      if (a.any_of.length) {
        const kept = items.filter((i) => a.any_of.some((w) => hasPhrase(i.title + " " + (i.colors || []).join(" "), w)));
        if (kept.length) items = kept; else notes.push(`Nothing listed with ${a.any_of.join(" / ")}; showing the closest.`);
      }
      if (a.colors.length) {
        const kept = items.filter((i) => a.colors.some((c) => hasColor(i, c)));
        if (kept.length) items = kept; else notes.push(`Nothing listed in ${a.colors.join(" or ")}; showing other colors.`);
      }
      const picks = pickProducts(a.query, items, {
        must_have: a.must_have, avoid: a.avoid, condition: a.condition, max_price: a.max_price,
        priorities: a.priorities, count: a.count, exact: a.exact, colors: a.colors,
      });
      if (!picks.length) throw new Error("Nothing matched." + (problems.length ? " (" + problems.join("; ") + ")" : ""));
      const lines = picks.map((p) => `${p.label}: ${money(p.price, p.currency)} · ${p.title} · ${p.store} · ${p.url} · id ${p.id}`);
      const note = notes.join(" ");
      return {
        text: (note ? note + "\n" : "") + lines.join("\n"),
        data: {
          query: a.query, searched: items.length, ...(note ? { note } : {}),
          picks: await Promise.all(picks.map(async (p) => ({
            id: p.id, label: p.label, why: p.why || "", title: p.title, price: p.price, currency: p.currency || "USD",
            store: p.store, url: p.url, image: await imgUrl(env, p.image, ctx.base),
          }))),
        },
      };
    },
  },
  {
    name: "narrow_down",
    title: "Narrow down a broad request",
    description:
      "Use this when someone wants to buy something but hasn't said enough to choose well — usually just a category, like 'I want headphones', 'need a laptop' or 'looking for a stroller'. " +
      "It looks at what is for sale right now and returns the 2-3 questions that split those options the most (for example wireless or wired, and price ranges taken from real prices), each with a few short answers the user can tap. " +
      "Ask those questions, then call find_products with the answers (each answer's 'apply' says which filters to use). Skip it when the request is already specific or comes with a photo.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 120, description: "The kind of product, in plain words (e.g. 'headphones')" },
        max_price: { type: "number", description: "Budget in USD, if already known (then no budget question is asked)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: NARROW_OUTPUT_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    ui: true, invoking: "Checking what's out there…", invoked: "A few quick questions",
    async run(raw, env, ctx) {
      const query = str(raw && raw.query, 120);
      if (!query) throw new Error("Say what kind of product to look at");
      const maxPrice = num(raw.max_price) > 0 ? num(raw.max_price) : 0;
      await useSearch(env, ctx);
      const { items, problems } = await searchAll(query, env, { base: ctx.base, max_price: maxPrice });
      const out = narrowDown(query, items, maxPrice);
      if (!out.questions.length) {
        return { text: `No clear way to split "${query}" from current listings${problems.length ? " (" + problems.join("; ") + ")" : ""}. Ask the user what matters most, or call find_products.`, data: out };
      }
      const qs = out.questions.map((q, i) => `${i + 1}) ${q.question} ${q.choices.map((c) => c.label + (c.count != null ? ` (${c.count})` : "")).join(" · ")}`);
      return { text: `Ask (the user can also tap): ${qs.join("  ")}  Then call find_products with the answers.`, data: out };
    },
  },
  {
    name: "watch_price",
    title: "Watch a price",
    description:
      "Use this when the user asks to be emailed when an item drops to a target price (for example 'tell me when it's under $80'). Needs the item id from find_products, a target price, and an email address the user typed in this chat; never guess or reuse an email. " +
      "Side effects: saves the email, item and target price for up to 30 days. The first time an address is used it gets one confirmation email, and alerts start only after Confirm is clicked.",
    inputSchema: {
      type: "object",
      properties: {
        item_id: { type: "string", maxLength: 700, description: "id from find_products" },
        target_price: { type: "number", description: "Alert when price is at or below this, USD" },
        email: { type: "string", maxLength: 200, description: "Email address the user gave for this alert" },
      },
      required: ["item_id", "target_price", "email"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async run(a, env, ctx) {
      if (!env.WATCHES) throw new Error("Watch storage is not set up yet");
      const oh = await ownerHash(ctx);
      const email = cleanEmail(a.email);
      if (!email) throw new Error("That email doesn't look right");
      const target = num(a.target_price);
      if (!(target > 0 && target < 1e6)) throw new Error("Target price must be more than 0");
      const itemId = checkId(a.item_id);
      if (!itemId) throw new Error("That item id doesn't look right. Use an id from find_products.");
      await useSearch(env, ctx);                                // watch checks cost store calls too
      const existing = await listWatches(env, oh);
      if (existing.length >= MAX_WATCHES) throw new Error(`You already have ${existing.length} watches (the most at once). Stop one first.`);
      const eh = await hashHex(email);
      const confirmed = env.REQUIRE_CONFIRM === "false" || !!(await env.WATCHES.get("ok:" + eh));
      if (!confirmed && (!env.RESEND_API_KEY || !env.ALERT_FROM)) throw new Error("Email is not set up yet (RESEND_API_KEY / ALERT_FROM)");
      const item = await getItem(itemId, env, { base: ctx.base });
      const now = Date.now();
      const w = {
        id: randomId(), token: randomId(), oh, eh, email, itemId, title: item.title.slice(0, 200), url: item.url,
        target, startPrice: item.price, lowest: item.price, lastPrice: item.price, currency: item.currency,
        createdAt: now, expiresAt: now + (confirmed ? WATCH_DAYS : CONFIRM_DAYS) * DAY, confirmed, base: ctx.base || "",
      };
      await putWatch(env, w);
      let note = "";
      if (!confirmed) {
        const pend = `pend:${eh}:${oh}:${w.id}`;
        await env.WATCHES.put(pend, "1", { expirationTtl: CONFIRM_DAYS * 86400 });
        try { note = " " + (await sendConfirm(env, email, eh, baseUrl(env, ctx.base))); }
        catch (e) {
          await env.WATCHES.delete(watchKey(w)).catch(() => {}); await env.WATCHES.delete(pend).catch(() => {}); await env.WATCHES.delete("cf:" + eh).catch(() => {});
          throw new Error("Couldn't send the confirm email: " + redact(e.message, env));
        }
      }
      const at = item.price <= w.target ? " It's already at or below the target right now." : "";
      return {
        text: `Watching "${w.title}" (now ${money(item.price, item.currency)}). Email to ${email} when it hits ${money(w.target)}. Ends in ${WATCH_DAYS} days. Watch id: ${w.id}.${at}${note}`,
        data: { watch_id: w.id, title: w.title, current_price: item.price, target: w.target, confirmed, expires: new Date(now + WATCH_DAYS * DAY).toISOString().slice(0, 10) },
      };
    },
  },
  {
    name: "list_watches",
    title: "List my price watches",
    description: "Use this when the user asks which items they are watching or how their price watches are doing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async run(a, env, ctx) {
      if (!env.WATCHES) return { text: "No active watches.", data: { watches: [] } };
      const ws = await listWatches(env, await ownerHash(ctx));
      if (!ws.length) return { text: "No active watches.", data: { watches: [] } };
      return {
        text: ws.map((w) => `• ${w.title}: now ${money(w.lastPrice, w.currency)}, target ${money(w.target)}, lowest seen ${money(w.lowest, w.currency)} (id ${w.id})${w.confirmed ? "" : " — waiting for email confirm"}`).join("\n"),
        data: { watches: ws.map(({ id, title, url, target, lastPrice, lowest, expiresAt, confirmed }) => ({ id, title, url, target, lastPrice, lowest, confirmed: !!confirmed, expires: new Date(expiresAt).toISOString().slice(0, 10) })) },
      };
    },
  },
  {
    name: "stop_watch",
    title: "Stop a price watch",
    description: "Use this when the user wants to stop or cancel one of their price watches. Needs the watch id from list_watches or watch_price. Deletes the watch and its saved email.",
    inputSchema: { type: "object", properties: { watch_id: { type: "string", maxLength: 40, description: "Watch id" } }, required: ["watch_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async run(a, env, ctx) {
      const oh = await ownerHash(ctx);
      const id = String(a.watch_id ?? "").trim();
      if (!env.WATCHES || !/^[a-f0-9]{24}$/.test(id)) throw new Error("No watch with that id");
      const key = `watch:${oh}:${id}`;
      const w = parse(await env.WATCHES.get(key));
      if (!w) throw new Error("No watch with that id");
      await env.WATCHES.delete(key);
      return { text: `Stopped watching "${w.title}".`, data: { stopped: w.id } };
    },
  },
];

// ---------------- WIDGET (shown inside ChatGPT) ----------------
// Product cards (any number; one result = one larger card) and, for narrow_down, tappable answer chips.
// MCP Apps bridge (ui/initialize -> ui/notifications/initialized -> ui/notifications/tool-result), with window.openai
// as a fallback. Built with DOM APIs (no innerHTML). Links and follow-up messages go through the host.
const WIDGET_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{color-scheme:light dark;--mute:color-mix(in srgb,CanvasText 56%,transparent);--hair:color-mix(in srgb,CanvasText 20%,transparent);--lit:#FBFBFC;--base:#E4E7EB;--ease:cubic-bezier(.2,.7,.2,1)}
@media (prefers-color-scheme:dark){:root{--lit:#F3F4F6;--base:#C3C8CF}}
:root[data-theme=light]{--lit:#FBFBFC;--base:#E4E7EB}
:root[data-theme=dark]{--lit:#F3F4F6;--base:#C3C8CF}
body{margin:0;font:14px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:transparent;color:CanvasText;-webkit-font-smoothing:antialiased}
.row{display:flex;gap:16px;overflow-x:auto;padding:4px 2px 10px;scroll-snap-type:x mandatory;scrollbar-width:none}
.row::-webkit-scrollbar{display:none}
.card{position:relative;flex:0 0 164px;scroll-snap-align:start;display:flex;flex-direction:column;gap:3px;transition:transform .18s var(--ease)}
.card:active{transform:scale(.97)}
.stage{position:relative;aspect-ratio:1/1;border-radius:24px;margin-bottom:9px;overflow:hidden;display:grid;place-items:center;background:radial-gradient(130% 95% at 50% 12%,var(--lit) 0%,var(--base) 82%)}
.stage::after{content:"";position:absolute;left:20%;right:20%;bottom:8%;height:8%;border-radius:50%;background:radial-gradient(closest-side,rgba(20,24,30,.22),transparent)}
.ph{position:relative;z-index:1;width:76%;height:76%;object-fit:contain;mix-blend-mode:multiply;opacity:0;transform:translateY(6px) scale(.98);transition:opacity .4s var(--ease),transform .4s var(--ease)}
.ph.in{opacity:1;transform:none}
.tag{font-size:12px;color:var(--mute);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.p{font-size:26px;font-weight:650;letter-spacing:-.03em;line-height:1.02;font-variant-numeric:lining-nums tabular-nums}
.p sup{font-size:.48em;font-weight:600;letter-spacing:0;vertical-align:.78em;margin-left:1px}
.go{font-size:13px;color:var(--mute);text-decoration:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.go::after{content:"";position:absolute;inset:0;border-radius:24px}
.card:hover .go{color:CanvasText}
.go:focus-visible{outline:none}.go:focus-visible::after{outline:2px solid CanvasText;outline-offset:4px}
.one .card{flex:1 1 auto;max-width:380px}
.one .stage{aspect-ratio:5/4;border-radius:30px}
.one .p{font-size:44px;letter-spacing:-.04em}
.one .go{font-size:14px}.one .go::after{border-radius:30px}
.qs{display:flex;flex-direction:column;gap:18px;padding:2px}
.ql{font-size:15px;font-weight:600;letter-spacing:-.01em;margin-bottom:9px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
.chip{font:inherit;min-height:38px;padding:0 15px;border:1px solid var(--hair);border-radius:999px;background:transparent;color:inherit;cursor:pointer;transition:background .15s,color .15s,border-color .15s}
.chip:hover{border-color:CanvasText}
.chip.on{background:CanvasText;color:Canvas;border-color:CanvasText}
.show{font:inherit;font-weight:600;align-self:flex-start;min-height:42px;padding:0 20px;border:0;border-radius:999px;background:CanvasText;color:Canvas;cursor:pointer}
.chip:focus-visible,.show:focus-visible{outline:2px solid CanvasText;outline-offset:3px}
.show[disabled],.chip[disabled]{opacity:.45;cursor:default}
@media (prefers-reduced-motion:reduce){.card,.ph,.chip{transition:none}.ph{opacity:1;transform:none}.card:active{transform:none}}
</style></head><body><div id="r"></div><script>
(function(){
var root=document.getElementById("r"),last="",ready=false,seq=0,wait={};
function send(m){try{window.parent.postMessage(m,"*")}catch(e){}}
function rpc(method,params){var id="w-"+(++seq);send({jsonrpc:"2.0",id:id,method:method,params:params});
return new Promise(function(res,rej){wait[id]={res:res,rej:rej};setTimeout(function(){if(wait[id]){delete wait[id];rej(new Error("timeout"))}},8000)})}
function money(n,c){try{return new Intl.NumberFormat(undefined,{style:"currency",currency:c||"USD"}).format(n)}catch(e){return "$"+Number(n).toFixed(2)}}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=String(x);return e}
function safe(u){try{var x=new URL(u);return(x.protocol==="https:"||x.protocol==="http:")?x.href:""}catch(e){return ""}}
function theme(t){if(t==="light"||t==="dark"){var d=document.documentElement;d.style.colorScheme=t;d.setAttribute("data-theme",t)}}
function size(){if(!ready)return;var d=document.documentElement;send({jsonrpc:"2.0",method:"ui/notifications/size-changed",params:{width:d.scrollWidth,height:d.scrollHeight}})}
function openLink(u){var o=window.openai;
if(o&&typeof o.openExternal==="function"){try{o.openExternal({href:u,redirectUrl:false});return}catch(e){}}
rpc("ui/open-link",{url:u}).then(function(r){if(r&&r.isError)throw 0}).catch(function(){window.open(u,"_blank","noopener,noreferrer")})}
function say(text){var o=window.openai;
if(o&&typeof o.sendFollowUpMessage==="function"){try{o.sendFollowUpMessage({prompt:text});return}catch(e){}}
rpc("ui/message",{role:"user",content:[{type:"text",text:text}]}).catch(function(){})}
function priceEl(n,c){var d=el("div","p");d.setAttribute("aria-label",money(n,c));
try{var main="",frac="";new Intl.NumberFormat(undefined,{style:"currency",currency:c||"USD"}).formatToParts(n).forEach(function(x){if(x.type==="fraction")frac=x.value;else if(x.type!=="decimal")main+=x.value});
d.appendChild(document.createTextNode(main));if(frac&&!/^0+$/.test(frac))d.appendChild(el("sup",null,frac))}catch(e){d.textContent=money(n,c)}return d}
function cards(d){
var row=el("div","row"+(d.picks.length===1?" one":""));
d.picks.forEach(function(p){var c=el("div","card");
var src=safe(p.image);if(src){var st=el("div","stage"),i=el("img","ph");i.alt=p.title||"Product photo";i.decoding="async";i.referrerPolicy="no-referrer";
i.onload=function(){i.className="ph in"};i.onerror=function(){i.style.visibility="hidden"};i.src=src;if(i.complete&&i.naturalWidth)i.className="ph in";st.appendChild(i);c.appendChild(st)}
c.appendChild(el("div","tag",p.label||""));
if(p.price!=null)c.appendChild(priceEl(p.price,p.currency));
var u=safe(p.url);if(u){var a=el("a","go",p.store||"View");a.href=u;a.target="_blank";a.rel="noopener noreferrer";
a.title=p.title||"";a.setAttribute("aria-label",(p.title||"Item")+", "+(p.store||"store"));a.addEventListener("click",function(e){e.preventDefault();openLink(u)});c.appendChild(a)}
row.appendChild(c)});root.appendChild(row)}
function questions(d){
var box=el("div","qs"),sel={},btns=[];
function go(){var picked=d.questions.map(function(q){return sel[q.id]}).filter(Boolean);if(!picked.length)return;
btns.forEach(function(b){b.disabled=true});say("Show me "+(d.query||"options")+": "+picked.join(", "))}
d.questions.forEach(function(q){var row=el("div","q");row.appendChild(el("div","ql",q.question||""));var ch=el("div","chips");
(q.choices||[]).forEach(function(c){var b=el("button","chip",c.label||"");b.type="button";btns.push(b);
b.addEventListener("click",function(){sel[q.id]=c.label;Array.prototype.forEach.call(ch.children,function(x){x.className="chip"+(x===b?" on":"")});
if(d.questions.every(function(qq){return sel[qq.id]}))go()});ch.appendChild(b)});
row.appendChild(ch);box.appendChild(row)});
var s=el("button","show","Show options");s.type="button";s.addEventListener("click",go);btns.push(s);box.appendChild(s);root.appendChild(box)}
function render(d){if(!d||typeof d!=="object")return;var k=JSON.stringify(d);if(k===last)return;
if(Array.isArray(d.picks)){last=k;root.textContent="";cards(d)}
else if(Array.isArray(d.questions)&&d.questions.length){last=k;root.textContent="";questions(d)}
size()}
window.addEventListener("message",function(e){if(e.source!==window.parent)return;var m=e.data;if(!m||m.jsonrpc!=="2.0")return;
if(m.id!=null&&!m.method&&wait[m.id]){var w=wait[m.id];delete wait[m.id];m.error?w.rej(m.error):w.res(m.result);return}
if(m.method==="ui/notifications/tool-result"&&m.params)render(m.params.structuredContent);
else if(m.method==="ui/notifications/host-context-changed"&&m.params)theme(m.params.theme)});
window.addEventListener("openai:set_globals",function(e){var g=(e.detail&&e.detail.globals)||{};if(g.theme)theme(g.theme);if(g.toolOutput)render(g.toolOutput)});
if(window.openai){theme(window.openai.theme);if(window.openai.toolOutput)render(window.openai.toolOutput)}
rpc("ui/initialize",{appInfo:{name:"${SLUG}-cards",version:"4.0.0"},appCapabilities:{availableDisplayModes:["inline"]},protocolVersion:"2026-01-26"})
.then(function(r){ready=true;send({jsonrpc:"2.0",method:"ui/notifications/initialized",params:{}});if(r&&r.hostContext)theme(r.hostContext.theme);size()})
.catch(function(){});
if(window.ResizeObserver)new ResizeObserver(size).observe(document.documentElement);
})();
</script></body></html>`;

const widgetMeta = (env, origin) => {
  const o = baseUrl(env, origin);
  const domains = o ? [o] : [];
  return {
    ui: { csp: { resourceDomains: domains, connectDomains: [] }, ...(o ? { domain: o } : {}), prefersBorder: false },
    "openai/widgetCSP": { resource_domains: domains, connect_domains: [] },
    ...(o ? { "openai/widgetDomain": o } : {}),
    "openai/widgetDescription": "Shows product cards (photo, price, store link, short label) or quick tappable questions. The user can already see them.",
  };
};

// ---------------- MCP PLUMBING ----------------
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, accept, authorization, mcp-protocol-version, mcp-session-id, mcp-method, mcp-name",
};
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json", ...CORS } });
const ok = (id, result) => ({ jsonrpc: "2.0", id, result: { resultType: "complete", ...result } });
const fail = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
const CAPABILITIES = { tools: { listChanged: false }, resources: { listChanged: false } };
const toolMeta = (t) => ({
  ...(t.ui ? { ui: { resourceUri: WIDGET_URI }, "openai/outputTemplate": WIDGET_URI, "openai/toolInvocation/invoking": t.invoking, "openai/toolInvocation/invoked": t.invoked } : {}),
  ...(t.fileParams ? { "openai/fileParams": t.fileParams } : {}),
});
const describeTool = (t) => {
  const m = toolMeta(t);
  return { name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}), annotations: t.annotations, ...(Object.keys(m).length ? { _meta: m } : {}) };
};
// Mcp-Name may be sent as =?base64?...?=
const hdrValue = (s) => { const m = /^=\?base64\?(.*)\?=$/.exec(s || ""); if (!m) return s; try { return new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))); } catch { return s; } };
const getHeader = (h, k) => (h && typeof h.get === "function" ? h.get(k) : null);

// Returns [httpStatus, body|null]. Serves legacy (initialize-based) and modern (2026-07-28, stateless) clients.
async function handleMessage(msg, env, ctx = {}) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return [400, fail(msg && msg.id, -32600, "Invalid request")];
  if (msg.id === undefined || msg.id === null) return [202, null]; // notification
  const { id, method } = msg;
  const params = msg.params && typeof msg.params === "object" ? msg.params : {};
  const pm = params._meta && typeof params._meta === "object" ? params._meta : {};
  const modern = pm["io.modelcontextprotocol/protocolVersion"] !== undefined;
  if (modern) {
    const v = pm["io.modelcontextprotocol/protocolVersion"];
    if (v !== MODERN_VERSION) return [400, fail(id, -32022, "Unsupported protocol version", { supported: [MODERN_VERSION, ...LEGACY_VERSIONS], requested: v })];
    const needsName = method === "tools/call" || method === "resources/read";
    if (getHeader(ctx.headers, "mcp-protocol-version") !== v || getHeader(ctx.headers, "mcp-method") !== method ||
        (needsName && hdrValue(getHeader(ctx.headers, "mcp-name")) !== String(params.name ?? params.uri))) {
      return [400, fail(id, -32020, "Header mismatch: MCP-Protocol-Version / Mcp-Method / Mcp-Name must match the body")];
    }
  }
  try {
    switch (method) {
      case "server/discover":
        return [200, ok(id, { supportedVersions: [MODERN_VERSION, ...LEGACY_VERSIONS], capabilities: CAPABILITIES, instructions: INSTRUCTIONS, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } })];
      case "initialize": {
        const v = LEGACY_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : LEGACY_VERSIONS[0];
        return [200, ok(id, { protocolVersion: v, capabilities: CAPABILITIES, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS })];
      }
      case "ping": return [200, ok(id, {})];
      case "tools/list": return [200, ok(id, { tools: TOOLS.map(describeTool) })];
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return [200, fail(id, -32602, "Unknown tool: " + String(params.name).slice(0, 60))];
        const subject = typeof pm["openai/subject"] === "string" ? pm["openai/subject"].slice(0, 200) : null;
        const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
        try {
          const out = await tool.run(args, env, { ...ctx, meta: pm, subject, base: baseUrl(env, ctx.origin) });
          return [200, ok(id, { content: [{ type: "text", text: out.text }], structuredContent: out.data || {}, isError: false })];
        } catch (e) {
          return [200, ok(id, { content: [{ type: "text", text: "Error: " + redact(e && e.message, env) }], isError: true })];
        }
      }
      case "resources/list":
        return [200, ok(id, { resources: [{ uri: WIDGET_URI, name: `${SLUG}-cards`, title: `${APP_NAME} cards`, mimeType: "text/html;profile=mcp-app", _meta: widgetMeta(env, ctx.origin) }] })];
      case "resources/templates/list": return [200, ok(id, { resourceTemplates: [] })];
      case "resources/read":
        if (params.uri !== WIDGET_URI) return [200, fail(id, -32602, "Unknown resource")];
        return [200, ok(id, { contents: [{ uri: WIDGET_URI, mimeType: "text/html;profile=mcp-app", text: WIDGET_HTML, _meta: widgetMeta(env, ctx.origin) }] })];
      case "prompts/list": return [200, ok(id, { prompts: [] })];
      default: return [modern ? 404 : 200, fail(id, -32601, "Method not found: " + method.slice(0, 60))];
    }
  } catch (e) {
    return [200, fail(id, -32603, "Internal error: " + redact(e && e.message, env))];
  }
}

// ---------------- PAGES (privacy, terms, support — required to publish) ----------------
const UPDATED = "December 20, 2026";
const contact = (env) => esc(env.SUPPORT_EMAIL || "the support email (not set yet)");
const mailto = (env) => (env.SUPPORT_EMAIL ? `<a href="mailto:${esc(env.SUPPORT_EMAIL)}">${esc(env.SUPPORT_EMAIL)}</a>` : contact(env));
const owner = (env) => esc(env.OWNER_NAME || `the ${APP_NAME} team`);
const page = (title, body, status = 200) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
:root{color-scheme:light dark;--mute:color-mix(in srgb,CanvasText 58%,Canvas);--line:color-mix(in srgb,CanvasText 12%,Canvas)}
body{margin:0;background:Canvas;color:CanvasText;font:17px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:640px;margin:0 auto;padding:24px 22px 96px}
nav{display:flex;align-items:baseline;gap:20px;font-size:14px;margin-bottom:64px}
nav a{color:var(--mute);text-decoration:none}nav a:hover{color:CanvasText}
nav .mark{margin-right:auto;color:CanvasText;font-size:19px;font-weight:750;letter-spacing:-.04em}
h1{font-size:clamp(44px,10vw,84px);line-height:.94;letter-spacing:-.05em;font-weight:760;margin:0 0 24px}
h2{font-size:20px;line-height:1.3;letter-spacing:-.015em;margin:44px 0 8px}
p,li{max-width:62ch}.lede{font-size:20px;line-height:1.5;color:var(--mute);margin:0 0 48px}
.muted{color:var(--mute);font-size:15px}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:3px}
table{border-collapse:collapse;width:100%;font-size:15px}td,th{border-bottom:1px solid var(--line);padding:10px 8px 10px 0;vertical-align:top;text-align:left}th{font-weight:600}
code{background:var(--line);padding:2px 6px;border-radius:6px;font-size:.88em}
button{font:inherit;font-weight:600;min-height:46px;padding:0 24px;border:0;border-radius:999px;background:CanvasText;color:Canvas;cursor:pointer}
a:focus-visible,button:focus-visible{outline:2px solid CanvasText;outline-offset:3px}
.ask{list-style:none;margin:0 0 40px;padding:0;display:flex;flex-direction:column;gap:10px}
.ask li{align-self:flex-end;max-width:78%;padding:11px 17px;border-radius:22px 22px 6px 22px;background:var(--line)}
.ask li.r{align-self:flex-start;background:transparent;border:1px solid var(--line);border-radius:22px 22px 22px 6px;color:var(--mute)}
.pic{display:inline-block;width:22px;height:22px;margin:-4px 9px -4px -5px;border-radius:7px;vertical-align:middle;background:radial-gradient(120% 90% at 50% 10%,#FFFFFF,#9AA1AB);box-shadow:inset 0 0 0 1px rgba(0,0,0,.12)}
</style>
</head><body><div class="wrap"><nav><a class="mark" href="/">${esc(APP_NAME)}</a><a href="/support">Support</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a></nav>${body}</div></body></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
const sourcesList = (env) => {
  const s = [];
  if (env.SHOPIFY_CATALOG !== "off") s.push("Shopify (its product catalog of Shopify stores)");
  if (env.BESTBUY_API_KEY) s.push("Best Buy");
  if (env.EBAY_CLIENT_ID) s.push("eBay");
  if (env.SERPAPI_KEY) s.push("SerpApi, and Google through SerpApi (Google Shopping, and Google Lens for photos)");
  return s.length ? s : ["the stores and search services this app is set up to use"];
};

const privacyPage = (env) => page(`${APP_NAME} Privacy Policy`, `<h1>${APP_NAME} Privacy Policy</h1><p class="muted">Last updated: ${UPDATED}</p>
<p>${APP_NAME} is a plugin for ChatGPT. It finds products, shows the options that fit what you want (each with a photo, price and store link), and can email you when a price drops. It is run by ${owner(env)}. Questions: ${mailto(env)}.</p>
<h2>The short version</h2><ul><li>We only use what we need to search for products and to send the price alerts you ask for.</li><li>We don't sell your data and don't use it for ads.</li><li>Searching needs no email. An email is only needed for price alerts.</li></ul>
<h2>What we get and why</h2><table><tr><th>What</th><th>Why</th><th>How long we keep it</th></tr>
<tr><td><b>What you search for</b>: the product words and filters ChatGPT sends us.</td><td>To search stores for matching items.</td><td>Not saved. Passed to the services listed below.</td></tr>
<tr><td><b>Your photo</b>, if you send one: ChatGPT gives us a temporary link to it.</td><td>${env.SERPAPI_KEY ? "We pass that link to SerpApi, which sends the image to Google Lens to find matching products." : "Photo matching by image is turned off; ChatGPT describes the photo in words instead."}</td><td>We don't download or save the photo or the link.</td></tr>
<tr><td><b>An anonymous ChatGPT user ID</b>: a random code ChatGPT sends. It does not show your name or email.</td><td>To count today's searches (daily limit) and to know which price watches are yours.</td><td>Search counts: about 2 days. With your watches: as long as the watch.</td></tr>
<tr><td><b>Price watch details</b>, only if you ask for an alert: your email address, the item (name, link, store item number), your target price and the prices we see.</td><td>To check the price (about every 6 hours; once a day for some stores) and email you when it reaches your target.</td><td>Until you stop the watch, or 30 days after it started. If the email address is never confirmed, it is deleted after 2 days.</td></tr>
<tr><td><b>Connection data</b>, like your IP address.</td><td>Cloudflare, which runs our server, uses it to deliver and protect the service. We use it only to limit very heavy use by callers without a ChatGPT user ID.</td><td>Not saved by us (only a daily counter for about 2 days).</td></tr></table>
<p>We do <b>not</b> collect your name, home address, phone number, payment details or passwords, and we don't see your ChatGPT chats — only what ChatGPT sends to ${APP_NAME} when it uses it.</p>
<h2>Who we share it with</h2><ul><li><b>OpenAI (ChatGPT)</b>: where you use ${APP_NAME}.</li>${sourcesList(env).map((x) => `<li><b>${esc(x)}</b>: gets your search words, and item numbers when we re-check a price.</li>`).join("")}
<li><b>Resend</b>: gets your email address and the message, to send confirm and alert emails.</li><li><b>Cloudflare</b>: runs our server and stores price watch details.</li></ul>
<p>Each company handles data under its own privacy policy. When you open a store link you leave ${APP_NAME} and that store's policy applies. Store links are used exactly as the store or catalog gives them and may include their own tracking codes. ${APP_NAME} does not earn money from store links.</p>
<h2>Email confirmation</h2><p>The first time an email address is used for alerts, we send one confirmation email. No alerts are sent to that address unless someone clicks Confirm in it. Every alert has a stop link.</p>
<h2>Your choices</h2><ul><li><b>See your watches:</b> ask ChatGPT "What price watches do I have?"</li><li><b>Stop a watch:</b> click "Stop this alert" in any email, or ask ChatGPT to stop it. This deletes it.</li><li><b>Delete your data:</b> email ${mailto(env)} from the address you used. We delete it within 30 days, usually much sooner.</li></ul>
<h2>Children</h2><p>${APP_NAME} is not for children under 13, and we don't knowingly collect their information.</p>
<h2>Security</h2><p>Data travels over HTTPS and is stored with Cloudflare. We keep as little as we can.</p>
<h2>Changes</h2><p>If we change this policy, we update this page and the date at the top.</p>`);

const termsPage = (env) => page(`${APP_NAME} Terms of Use`, `<h1>${APP_NAME} Terms of Use</h1><p class="muted">Last updated: ${UPDATED}</p>
<p>${APP_NAME} is a plugin for ChatGPT that finds products and can email you when a price drops. It is run by ${owner(env)}. By using it you agree to these terms.</p>
<h2>1. Who can use it</h2><p>You must be at least 13 and allowed to use ChatGPT. ${APP_NAME} shows U.S. stores and U.S. dollar prices.</p>
<h2>2. Prices and product info can be wrong</h2><p>Names, photos, prices and stock come from stores and catalogs and can be wrong or change at any time. Always check the store's own page before you buy. Labels like "Exact match", "Cheapest" or "Top rated" are picked automatically from store data; they are not advice or endorsements.</p>
<h2>3. We don't sell anything</h2><p>${APP_NAME} only links to stores. Anything you buy is between you and that store, including shipping, returns and warranties.</p>
<h2>4. Price alerts</h2><p>Watched prices are checked about every 6 hours (some stores once a day). Checks can be late or missed, prices can change again before you see the email, and emails can land in spam. A watch ends after 30 days or when you stop it. An alert is not a promise that you can buy at that price.</p>
<h2>5. Limits</h2><p>There is a daily search limit and a limit on how many price watches you can have at once. We may change them.</p>
<h2>6. Fair use</h2><p>Please don't sign up someone else's email for alerts, flood ${APP_NAME} with automated requests, try to get around its limits, or use it to look for illegal items. We may block use that breaks these rules.</p>
<h2>7. Other companies</h2><p>${APP_NAME} uses data and services from other companies (OpenAI, ${sourcesList(env).map(esc).join(", ")}, Resend, Cloudflare). It is not made, sponsored or endorsed by any of them.</p>
<h2>8. No guarantees</h2><p>${APP_NAME} is provided "as is". We don't promise it will always work or always find the lowest price.</p>
<h2>9. Limit of responsibility</h2><p>As far as the law allows, we are not responsible for losses from using ${APP_NAME}, including wrong prices, missed alerts or purchases from stores. If we are ever found responsible, the most we owe you is $50.</p>
<h2>10. Changes</h2><p>We may change or stop ${APP_NAME}, or update these terms (with a new date at the top). Using it after a change means you accept the new terms.</p>
<h2>11. Law</h2><p>These terms are governed by the laws of the State of Georgia, USA.</p>
<h2>12. Contact</h2><p>${mailto(env)}</p>`);

const supportPage = (env) => page(`${APP_NAME} Support`, `<h1>${APP_NAME} Support</h1>
<p><b>Need help?</b> Email ${mailto(env)}. Include what you asked ChatGPT and what happened (for price alerts, the email address you used). Never send passwords or payment details.</p>
<h2>How to use it</h2><p>In ChatGPT, describe what you want in your own words, or send a photo. For a broad ask ("I want headphones") you get a few quick questions you can tap. Then you get cards with a photo, price and store link. How many cards depends on your ask: one exact item, or a few options that are each best at something you care about. Each card has a short label saying why it's there.</p>
<p>Examples: <code>where can I get this?</code> with a photo · <code>need a thing to cook fries without oil, under $100</code> · <code>wireless earbuds in black or pink</code> · <code>show me 5 standing desks</code></p>
<h2>Price alerts</h2><ul><li><b>Start:</b> <code>watch this and email me at you@example.com when it's under $50</code>. The first time, confirm from the email we send.</li><li><b>Check:</b> <code>what price watches do I have?</code></li><li><b>Stop:</b> "Stop this alert" in the email, or ask ChatGPT.</li></ul>
<p>Prices are checked about every 6 hours (some stores once a day). A watch lasts 30 days. After the first alert, you get another only if the price drops clearly lower, or goes back up and then drops again (5 alerts at most).</p>
<h2>Limits</h2><ul><li>${SEARCHES_PER_DAY} searches per day per ChatGPT account (resets at midnight UTC).</li><li>Up to ${MAX_WATCHES} price watches at once.</li><li>U.S. stores and dollar prices only.</li></ul>
<h2>Common problems</h2><p><b>"Nothing matched":</b> try simpler words (brand and type), a higher budget, or a clearer photo. <b>Different price on the store page:</b> the store page is the real price. <b>No alert email:</b> check spam, and make sure you clicked Confirm. <b>Alert you didn't ask for:</b> click "Stop this alert", or email us.</p>
<h2>Your data</h2><p>See the <a href="/privacy">Privacy Policy</a>. To delete your data, email ${mailto(env)}.</p>`);

const homePage = () => page(APP_NAME, `<h1>Say what you want.</h1>
<p class="lede">${esc(APP_NAME)} finds exactly that across the stores it can see, then gets out of the way. Use it in ChatGPT with words, your voice or a photo.</p>
<ul class="ask" aria-label="Example conversation">
<li>I want headphones</li>
<li class="r">Wireless or wired? Earbuds or over-ear?</li>
<li>Wireless, over-ear, black or pink</li>
<li class="r">Two options: the cheapest, and the top rated.</li>
<li><span class="pic" aria-hidden="true"></span>Where can I get this?</li>
<li class="r">Exact match, best price.</li>
</ul>
<p class="muted">Free. No account. It links to stores and never sells you anything.</p>`);

// Email links: GET only shows a button (mail scanners open links on their own); POST does the action.
// POST /stop also serves one-click unsubscribe (List-Unsubscribe-Post) from Gmail / Yahoo.
const button = (label) => `<form method="post"><button>${label}</button></form>`;
async function handleLink(request, url, env) {
  const stop = url.pathname === "/stop";
  if (request.method === "GET") return page(APP_NAME, stop ? `<h2>Stop this price alert?</h2>${button("Stop alert")}` : `<h2>Start your ${APP_NAME} price alert?</h2>${button("Confirm alert")}`);
  if (request.method !== "POST") return page(APP_NAME, "<h2>Not allowed.</h2>", 405);
  if (!env.WATCHES) return page(APP_NAME, "<h2>Not set up yet.</h2>");
  const t = url.searchParams.get("t") || "";
  if (stop) {
    const k = url.searchParams.get("k") || "";
    const w = /^[a-f0-9]{20}:[a-f0-9]{24}$/.test(k) ? parse(await env.WATCHES.get("watch:" + k)) : null;
    if (!w || !t || w.token !== t) return page(APP_NAME, "<h2>That alert is already stopped.</h2>");
    await env.WATCHES.delete("watch:" + k);
    return page(APP_NAME, `<h2>Stopped.</h2><p>You won't get more alerts for ${esc(w.title)}.</p>`);
  }
  const eh = url.searchParams.get("e") || "";
  const saved = /^[a-f0-9]{20}$/.test(eh) ? await env.WATCHES.get("cf:" + eh) : null;
  if (!saved || !t || saved !== t) return page(APP_NAME, "<h2>That link has expired.</h2><p>Ask ChatGPT to watch the item again.</p>");
  await env.WATCHES.put("ok:" + eh, "1");
  await env.WATCHES.delete("cf:" + eh).catch(() => {});
  for (const k of await listAll(env, `pend:${eh}:`)) {
    const [, , oh, id] = k.name.split(":");
    const w = parse(await env.WATCHES.get(`watch:${oh}:${id}`));
    if (w && !w.confirmed && w.eh === eh) { w.confirmed = true; w.expiresAt = Date.now() + WATCH_DAYS * DAY; await putWatch(env, w); }
    await env.WATCHES.delete(k.name).catch(() => {});
  }
  return page(APP_NAME, "<h2>Confirmed.</h2><p>Your price watch is on. We'll email you when the price drops to your target.</p>");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/.well-known/openai-apps-challenge") return new Response(env.OPENAI_CHALLENGE || "", { headers: { "Content-Type": "text/plain" } });
    if (url.pathname === "/img") return imgProxy(url, env);
    if (url.pathname === "/ebay-deletion") return ebayDeletion(request, url, env);
    if (url.pathname === "/ucp/agent-profile.json") return new Response(JSON.stringify(ucpProfile()), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } });
    if (url.pathname === "/stop" || url.pathname === "/confirm") return handleLink(request, url, env);
    if (url.pathname === "/privacy") return privacyPage(env);
    if (url.pathname === "/terms") return termsPage(env);
    if (url.pathname === "/support") return supportPage(env);
    if (url.pathname === "/" && request.method === "GET") return homePage();

    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404, headers: CORS });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST", ...CORS } });
    if (num(request.headers.get("content-length")) > MAX_BODY) return json(fail(null, -32600, "Request too large"), 413);

    let body;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY) return json(fail(null, -32600, "Request too large"), 413);
      body = JSON.parse(text);
    } catch { return json(fail(null, -32700, "Parse error"), 400); }
    const ctx = { ip: request.headers.get("CF-Connecting-IP") || "", origin: url.origin, headers: request.headers };
    if (Array.isArray(body)) {   // old clients only (2025-03-26); answered one at a time so limits can't race
      if (!body.length || body.length > MAX_BATCH) return json(fail(null, -32600, "Batch must have 1-" + MAX_BATCH + " messages"), 400);
      const replies = [];
      for (const m of body) { const [, r] = await handleMessage(m, env, ctx); if (r) replies.push(r); }
      return replies.length ? json(replies) : new Response(null, { status: 202, headers: CORS });
    }
    const [status, reply] = await handleMessage(body, env, ctx);
    return reply ? json(reply, status) : new Response(null, { status: 202, headers: CORS });
  },

  // Runs on the schedule in wrangler.toml (hourly; only due watches are checked).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkWatches(env, event && event.scheduledTime ? Number(event.scheduledTime) : Date.now())
      .then((s) => console.log("price watches", JSON.stringify(s)))
      .catch((e) => console.error("price watches failed", redact(e && e.message, env))));
  },
};
