// Universal product reader. Given a product URL, returns its variants and
// per-variant availability — auto-detecting the storefront platform.
//
// It tries a chain of adapters, most reliable first, and returns the first that
// yields per-size variants. Every adapter is isolated: a miss returns null and
// falls through, so one platform's quirk never breaks another. If nothing reads,
// it returns { ok:false, error } with a plain-language reason.
//
// Reliability tiers (see also PLATFORMS.md):
//   Solid (clean per-size data):  Shopify, VTEX, WooCommerce, Squarespace, JSON-LD
//   Partial (format-dependent):   Tiendanube, Magento, generic headless state blob
//   Usually not readable:         SCAYLE (new levi.com), Salesforce Commerce Cloud
//                                 — stock loads in-browser via a private API and
//                                   is often bot-protected; we detect these and
//                                   say so instead of failing silently.

import { fetchWithTimeout } from "./util.mjs";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const HJSON = { "User-Agent": UA, Accept: "application/json,text/plain,*/*" };
const HHTML = { "User-Agent": UA, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en;q=0.9" };

/* ----------------------------- small helpers ----------------------------- */

function jparse(s) { try { return JSON.parse(s); } catch (e) { return null; } }

function decodeEntities(s) {
  return String(s)
    .replace(/&quot;/g, '"').replace(/&#0?34;/g, '"')
    .replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function metaTitle(html) {
  let m = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if (m) return decodeEntities(m[1]).trim();
  m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).trim() : "";
}
function ogImage(html) {
  const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  return m ? m[1] : null;
}
function findKey(obj, key, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 8) return null;
  if (Object.prototype.hasOwnProperty.call(obj, key)) return obj[key];
  for (const k of Object.keys(obj)) { const r = findKey(obj[k], key, depth + 1); if (r) return r; }
  return null;
}

/* ------------------------------- Shopify --------------------------------- */
// Dedicated JSON endpoint: /products/<handle>.json

async function tryShopify(url) {
  const m = url.match(/^(https?:\/\/[^/]+)(?:\/[a-z-]{2,5})?.*\/products\/([^/?#]+)/i);
  if (!m) return null;
  let r;
  try { r = await fetchWithTimeout(m[1] + "/products/" + m[2] + ".json", { headers: HJSON }); }
  catch (e) { return null; }
  if (!r.ok) return null;
  const j = await r.json().catch(() => null);
  const p = j && j.product;
  if (!p || !Array.isArray(p.variants)) return null;
  const image = (p.image && p.image.src) || (p.images && p.images[0] && p.images[0].src) || null;
  const variants = p.variants.map((v) => ({ name: (v.title || v.option1 || "").trim(), available: !!v.available }));
  return { ok: true, platform: "shopify", title: p.title || "", image, variants };
}

/* -------------------------------- VTEX ----------------------------------- */
// Public catalog API. Product URLs look like /<linktext>/p

function parseVtex(arr) {
  if (!Array.isArray(arr) || !arr[0] || !Array.isArray(arr[0].items)) return null;
  const p = arr[0];
  const variants = p.items.map((it) => {
    const offer = it.sellers && it.sellers[0] && it.sellers[0].commertialOffer;
    const available = offer ? (Number(offer.AvailableQuantity) > 0 || offer.IsAvailable === true) : false;
    return { name: (it.name || it.nameComplete || "").trim(), available: !!available };
  }).filter((v) => v.name);
  if (!variants.length) return null;
  const image = (p.items[0].images && p.items[0].images[0] && p.items[0].images[0].imageUrl) || null;
  return { ok: true, platform: "vtex", title: p.productName || "", image, variants };
}
async function tryVtex(origin, pathname) {
  const m = pathname.match(/\/([^/]+)\/p(?:[/?#]|$)/i);
  if (!m) return null;
  let r;
  try { r = await fetchWithTimeout(origin + "/api/catalog_system/pub/products/search/" + m[1] + "/p", { headers: HJSON }); }
  catch (e) { return null; }
  if (!r.ok) return null;
  return parseVtex(await r.json().catch(() => null));
}

/* ----------------------------- Squarespace ------------------------------- */
// Any page returns structured JSON at ?format=json

function parseSquarespace(j) {
  const item = j && (j.item || (Array.isArray(j.items) && j.items[0]));
  if (!item || !Array.isArray(item.variants)) return null;
  const variants = item.variants.map((v) => ({
    name: (Object.values(v.attributes || {}).join(" / ") || v.sku || "").trim(),
    available: v.unlimited === true || (typeof v.qtyInStock === "number" ? v.qtyInStock > 0 : true),
  })).filter((v) => v.name);
  if (!variants.length) return null;
  const image = (item.items && item.items[0] && item.items[0].assetUrl) || item.assetUrl || null;
  return { ok: true, platform: "squarespace", title: item.title || "", image, variants };
}
async function trySquarespace(url) {
  const u = new URL(url); u.search = "format=json";
  let r;
  try { r = await fetchWithTimeout(u.toString(), { headers: HJSON }); }
  catch (e) { return null; }
  if (!r.ok) return null;
  return parseSquarespace(await r.json().catch(() => null));
}

/* ----------------------------- WooCommerce ------------------------------- */
// Variable products embed their variations as a JSON attribute in the HTML.

function tryWoo(html) {
  const m = html.match(/data-product_variations\s*=\s*(['"])([\s\S]*?)\1/i);
  if (!m) return null;
  const raw = m[2].trim();
  if (!raw || raw === "false") return null;         // Woo sets false when there are too many variations
  const arr = jparse(decodeEntities(raw));
  if (!Array.isArray(arr)) return null;
  const variants = arr.map((v) => ({
    name: Object.values(v.attributes || {}).filter(Boolean).join(" / ").trim(),
    available: v.is_in_stock !== false,
  })).filter((v) => v.name);
  if (!variants.length) return null;
  return { ok: true, platform: "woocommerce", title: metaTitle(html), image: ogImage(html), variants };
}

/* ----------------------------- Tiendanube -------------------------------- */
// Variants embedded as a JSON attribute; stock: null/undefined = unlimited.

function tryTiendanube(html) {
  let arr = null;
  const m = html.match(/data-variants\s*=\s*(['"])([\s\S]*?)\1/i);
  if (m) arr = jparse(decodeEntities(m[2]));
  if (!Array.isArray(arr)) {
    const m2 = html.match(/"variants"\s*:\s*(\[[\s\S]*?\])\s*[,}]/);
    if (m2) arr = jparse(m2[1]);
  }
  if (!Array.isArray(arr) || !arr.length) return null;
  const variants = arr.map((v) => {
    const name = Array.isArray(v.values)
      ? v.values.map((x) => (x && (x.name || x)) || "").filter(Boolean).join(" / ")
      : (v.name || "");
    const stock = v.stock;
    const available = (stock === null || stock === undefined) ? true : Number(stock) > 0;
    return { name: String(name).trim(), available };
  }).filter((v) => v.name);
  if (!variants.length) return null;
  return { ok: true, platform: "tiendanube", title: metaTitle(html), image: ogImage(html), variants };
}

/* ------------------------------- Magento --------------------------------- */
// Swatch/config JSON embedded in a text/x-magento-init script. Per-option
// availability is approximate for multi-attribute products but accurate when
// size is the only attribute.

function tryMagento(html) {
  for (const m of html.matchAll(/<script[^>]*type=["']text\/x-magento-init["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const j = jparse(m[1]); if (!j) continue;
    const cfg = findKey(j, "jsonConfig");
    if (!cfg || !cfg.attributes) continue;
    const salable = cfg.salable || null;   // { attrId: { optionId: [productIds] } }
    const out = [];
    for (const attrId of Object.keys(cfg.attributes)) {
      for (const opt of (cfg.attributes[attrId].options || [])) {
        let available;
        if (salable && salable[attrId] && salable[attrId][opt.id]) available = salable[attrId][opt.id].length > 0;
        else available = Array.isArray(opt.products) && opt.products.length > 0;
        out.push({ name: String(opt.label || "").trim(), available: !!available });
      }
    }
    const variants = out.filter((v) => v.name);
    if (variants.length) return { ok: true, platform: "magento", title: metaTitle(html), image: ogImage(html), variants };
  }
  return null;
}

/* -------------------------------- JSON-LD -------------------------------- */
// schema.org Product with offers (covers Centra/Nudie, BigCommerce, many SFCC).

function tryJsonLd(html) {
  let prod = null;
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const j = jparse(m[1]); if (!j) continue;
    const cand = j["@type"] === "Product" ? j : ((j["@graph"] || []).find((g) => g && g["@type"] === "Product"));
    if (cand && cand.offers) { prod = cand; break; }
  }
  if (!prod) return null;
  const offers = Array.isArray(prod.offers) ? prod.offers : [prod.offers];
  const image = Array.isArray(prod.image) ? prod.image[0] : prod.image;
  const variants = offers.map((o) => ({
    name: (o.name || o.sku || prod.name || "").trim(),
    available: /InStock|LimitedAvailability|PreOrder/i.test(o.availability || ""),
  })).filter((v) => v.name);
  if (!variants.length) return null;
  return { ok: true, platform: "jsonld", title: prod.name || "", image: image || null, variants };
}

/* ------------------- generic headless state blob (best effort) ----------- */
// Next.js embeds clean JSON in <script id="__NEXT_DATA__">. Search it for an
// array of variant-like objects (a size-ish field + an availability-ish field).
// Heuristic — can catch some custom/headless storefronts; last resort.

function findVariantsDeep(root) {
  const sizeKey = /^(size|talle|talla|tamanho|tamano|option1|variant|sku|name|label|title)$/i;
  const availKey = /(^available$|instock|in_stock|issellable|sellable|^stock$|quantity|^qty$|isavailable|availablequantity)/i;
  let best = null, seen = 0;
  function visit(node, depth) {
    if (!node || typeof node !== "object" || depth > 8 || seen > 20000) return;
    seen++;
    if (Array.isArray(node)) {
      if (node.length >= 1 && node.length <= 300 && node.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
        const mapped = [];
        for (const o of node) {
          const keys = Object.keys(o);
          const sk = keys.find((k) => sizeKey.test(k));
          const ak = keys.find((k) => availKey.test(k));
          if (sk && ak) {
            const name = String(o[sk] == null ? "" : o[sk]).trim();
            const raw = o[ak];
            const available = typeof raw === "boolean" ? raw
              : typeof raw === "number" ? raw > 0
              : /^(true|in.?stock|available|yes)$/i.test(String(raw));
            if (name) mapped.push({ name, available });
          }
        }
        if (mapped.length && (!best || mapped.length > best.length)) best = mapped;
      }
      for (const x of node) visit(x, depth + 1);
    } else {
      for (const k of Object.keys(node)) visit(node[k], depth + 1);
    }
  }
  visit(root, 0);
  return best;
}
function tryStateBlob(html) {
  const m = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  const j = jparse(m[1]); if (!j) return null;
  const variants = findVariantsDeep(j);
  if (!variants || !variants.length) return null;
  return { ok: true, platform: "headless", title: metaTitle(html), image: ogImage(html), variants };
}

/* ---------------- honest messages for the hard platforms ----------------- */

function detectHard(html) {
  if (/scayle|aboutyou/i.test(html))
    return "This looks like a SCAYLE store (the platform behind the new levi.com). Its per-size stock loads in the browser from a private API, so it can't be read from a link.";
  if (/demandware|dwcont|on\/demandware\.store|Sites-[\w-]+-Site/i.test(html))
    return "This looks like a Salesforce Commerce Cloud store. Per-size stock loads after the page opens and is usually bot-protected, so it can't be read from a link.";
  if (/access denied|px-captcha|cf-chl|_Incapsula_|distil_|just a moment\.\.\./i.test(html))
    return "The store blocked the request (bot protection), so its stock couldn't be read.";
  return null;
}

/* ------------------------------- dispatcher ------------------------------ */

export async function fetchProduct(url) {
  try {
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;

    // 1. Shopify — dedicated endpoint, gated by /products/ in the URL
    const shop = await tryShopify(url).catch(() => null);
    if (shop && shop.variants.length) return shop;

    // 2. Fetch the page once, for fingerprinting + HTML-based adapters
    const u = new URL(url);
    let html = "";
    try { const r = await fetchWithTimeout(url, { headers: HHTML }); if (r.ok) html = await r.text(); }
    catch (e) { /* leave html empty; adapters below will no-op */ }

    // 3. VTEX — catalog API (fingerprint, or a /…/p product path)
    if (/vtex|vtexassets\.com|__RUNTIME__/i.test(html) || /\/p(?:[/?#]|$)/.test(u.pathname)) {
      const v = await tryVtex(u.origin, u.pathname).catch(() => null);
      if (v && v.variants.length) return v;
    }
    // 4. WooCommerce — embedded variations JSON
    if (/woocommerce|wp-content|data-product_variations/i.test(html)) {
      const w = tryWoo(html); if (w && w.variants.length) return w;
    }
    // 5. Squarespace — ?format=json
    if (/squarespace|Static\.SQUARESPACE_CONTEXT/i.test(html)) {
      const s = await trySquarespace(url).catch(() => null);
      if (s && s.variants.length) return s;
    }
    // 6. Tiendanube — embedded variants
    if (/tiendanube|nuvemshop|mitiendanube|data-variants/i.test(html)) {
      const t = tryTiendanube(html); if (t && t.variants.length) return t;
    }
    // 7. Magento — swatch config
    if (/magento|x-magento-init|static\/version\d/i.test(html)) {
      const mg = tryMagento(html); if (mg && mg.variants.length) return mg;
    }

    // 8. JSON-LD. Multiple offers = per-size (use it). A single product-level
    //    offer is held as a fallback so a headless scan can try for sizes first.
    let fallback = null;
    const ld = tryJsonLd(html);
    if (ld && ld.variants.length >= 2) return ld;
    if (ld && ld.variants.length === 1) fallback = ld;

    // 9. Generic headless state blob (best effort)
    const sb = tryStateBlob(html);
    if (sb && sb.variants.length) return sb;

    if (fallback) return fallback;

    // 10. Nothing read — explain why as helpfully as we can
    const hard = detectHard(html);
    return { ok: false, error: hard || "Could not read stock from this link. The store's format isn't one this tracker can read, or its stock is loaded in the browser after the page opens." };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/* =========================== colorway detection =========================== */
// Given one product URL, find its sibling colorways (same product, other colors)
// so the user can track several at once. Returns { ok, base, colorways:[{name,url,image}] }
// with 2+ entries, or { ok:false } when it can't group them (then it's just one item).

function titleCfg(title) {
  // Split "Base | Colour" / "Base - Colour" into base + colour (last segment).
  const parts = String(title).split(/\s+[|\-–—]\s+/);
  if (parts.length < 2) return { base: String(title).trim(), color: "" };
  return { base: parts.slice(0, -1).join(" | ").trim(), color: parts[parts.length - 1].trim() };
}

async function shopifyColorways(origin, handle) {
  let products = [];
  for (let page = 1; page <= 2; page++) {
    let r;
    try { r = await fetchWithTimeout(origin + "/products.json?limit=250&page=" + page, { headers: HJSON }); }
    catch (e) { break; }
    if (!r.ok) break;
    const j = await r.json().catch(() => null);
    const batch = (j && Array.isArray(j.products)) ? j.products : [];
    products = products.concat(batch);
    if (batch.length < 250) break;
  }
  const me = products.find((p) => p.handle === handle);
  if (!me) return null;
  const mine = titleCfg(me.title);
  if (!mine.base) return null;
  const key = mine.base.toLowerCase();
  const group = products.filter((p) => titleCfg(p.title).base.toLowerCase() === key);
  if (group.length < 2) return null;
  const colorways = group.map((p) => ({
    name: titleCfg(p.title).color || p.title,
    url: origin + "/products/" + p.handle,
    image: (p.images && p.images[0] && p.images[0].src) || (p.image && p.image.src) || null,
  }));
  return { ok: true, base: mine.base, colorways };
}

function titleCase(s) { return String(s).replace(/\b\w/g, (c) => c.toUpperCase()); }

function genericColorways(u, html) {
  const hm = u.pathname.match(/\/products?\/([^/?#]+)/i);
  if (!hm) return null;
  const handle = hm[1].toLowerCase();
  const htok = handle.split("-");
  if (htok.length < 2) return null;

  const links = new Map();   // handle -> absolute url
  const re = /href=["']([^"']*\/products?\/([^"'?#]+))["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const h = m[2].toLowerCase();
    if (h === handle || !/^[a-z0-9-]+$/.test(h)) continue;
    let href; try { href = new URL(m[1], u.origin).toString(); } catch (e) { continue; }
    if (!links.has(h)) links.set(h, href);
  }
  const sibs = [];
  for (const [h, href] of links) {
    const tok = h.split("-");
    let c = 0;
    while (c < htok.length && c < tok.length && htok[c] === tok[c]) c++;
    if (c >= 2) sibs.push({ href, tok, common: c });
  }
  if (!sibs.length) return null;
  const familyLen = Math.min(htok.length - 1, ...sibs.map((s) => s.common));
  if (familyLen < 2) return null;

  const colorways = [{ name: titleCase(htok.slice(familyLen).join(" ")) || handle, url: u.toString(), image: null }];
  const seen = new Set([u.toString()]);
  for (const s of sibs) {
    if (seen.has(s.href)) continue;
    seen.add(s.href);
    colorways.push({ name: titleCase(s.tok.slice(familyLen).join(" ")) || s.href, url: s.href, image: null });
  }
  if (colorways.length < 2) return null;
  return { ok: true, base: titleCase(htok.slice(0, familyLen).join(" ")), colorways };
}

export async function fetchColorways(url) {
  try {
    if (!/^https?:\/\//i.test(url)) url = "https://" + url;
    const u = new URL(url);

    // Tier 1 — Shopify: group the whole catalog by shared base title (reliable).
    const sm = url.match(/^(https?:\/\/[^/]+)(?:\/[a-z-]{2,5})?.*\/products\/([^/?#]+)/i);
    if (sm) {
      const cw = await shopifyColorways(sm[1], sm[2]).catch(() => null);
      if (cw && cw.colorways.length >= 2) return cw;
    }
    // Tier 2 — generic: sibling product links on the page sharing a handle prefix (best effort).
    let html = "";
    try { const r = await fetchWithTimeout(url, { headers: HHTML }); if (r.ok) html = await r.text(); } catch (e) {}
    if (html) {
      const cw = genericColorways(u, html);
      if (cw && cw.colorways.length >= 2) return cw;
    }
    return { ok: false };
  } catch (e) {
    return { ok: false };
  }
}