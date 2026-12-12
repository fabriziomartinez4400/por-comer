// Shared helpers for the Por comer API: database client, access links, field
// validation and the row shape the app expects (same shape the old n8n API returned).
import { neon } from "@neondatabase/serverless";
import { createHash, randomBytes } from "node:crypto";
import { put } from "@vercel/blob";

let client = null;
export function db() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  if (!client) client = neon(url);
  return client;
}
let override = null; // test hook: lets a local Postgres stand in for Neon
export const __setQuery = fn => { override = fn; };
export const q = (text, params = []) => (override ? override(text, params) : db().query(text, params));

export const hashToken = t => createHash("sha256").update(String(t)).digest("hex");
export const newToken = () => randomBytes(18).toString("base64url"); // 24 chars, 144 bits

export const cleanKey = k => String(k || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

// Resolves a ?k= value to { list_id, user_id, role, city, lang } or null.
export async function resolveLink(k) {
  const key = cleanKey(k);
  if (key.length < 12) return null;
  const r = await q(
    `SELECT list_id, user_id, role, city_filter, lang FROM access_links
      WHERE token_hash = $1 AND revoked_at IS NULL`, [hashToken(key)]);
  if (!r.length) return null;
  return { list_id: r[0].list_id, user_id: r[0].user_id || null, role: r[0].role, city: r[0].city_filter || "", lang: r[0].lang || "es" };
}

export const STATUS = ["Want to go", "Visited", "Not interested"];
export const PRIORITY = ["must", "maybe", "nope"]; // Sí o sí, Tal vez, No creo
export const CATS = ["Ceviche and seafood", "Peruvian creole", "Nikkei", "Chifa", "Grill and meats", "Pasta and Italian", "Pizza", "Burgers and sandwiches", "Street food", "Asian", "Brunch and breakfast", "Coffee and bakery", "Desserts", "Fine dining", "Bars and drinks", "Other"];
export const COUNTRIES = ["Peru", "United Kingdom"];

const s = (v, max = 2000) => (v == null ? "" : String(v)).trim().slice(0, max);
const num = v => { if (v === "" || v == null) return null; const n = Number(v); return isFinite(n) ? n : null; };
const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(s(v)) ? s(v) : null);
const https = v => (/^https:\/\//i.test(s(v)) ? s(v, 1000) : "");

// App field name -> [table, column, converter]. Mirrors the validation of the old n8n API.
const FIELDS = {
  name: ["place", "name", v => s(v, 200) || "Untitled"],
  city: ["place", "city", v => s(v, 100).replace(/,/g, " ")],
  country: ["place", "country", v => (COUNTRIES.includes(v) ? v : undefined)],
  area: ["place", "area", v => s(v, 300)],
  address: ["place", "address", v => s(v, 500)],
  lat: ["place", "lat", num],
  lng: ["place", "lng", num],
  gmaps: ["place", "gmaps_url", https],
  cat: ["place", "category", v => (CATS.includes(v) ? v : "")],
  price: ["place", "price", v => s(v, 20)],
  status: ["item", "status", v => (STATUS.includes(v) ? v : undefined)],
  prio: ["item", "priority", v => (PRIORITY.includes(v) ? v : v === "" || v == null ? null : undefined)],
  rating: ["item", "rating", v => { const n = num(v); return n == null ? null : Math.max(1, Math.min(5, Math.round(n))); }],
  visited: ["item", "visited_on", day],
  review: ["item", "review", v => s(v)],
  notes: ["item", "notes", v => s(v)],
  must: ["item", "must_order", v => s(v, 500)],
  offer: ["item", "offer", v => s(v, 500)],
  until: ["item", "offer_until", day],
  rec: ["item", "recommended_by", v => s(v, 200)],
  recUrl: ["item", "recommender_url", https],
  video: ["item", "source_video", https]
};

// Splits app fields into validated { place: {col: val}, item: {col: val} }.
export function splitFields(f) {
  const out = { place: {}, item: {} };
  if (!f || typeof f !== "object") return out;
  for (const [k, [table, col, conv]] of Object.entries(FIELDS)) {
    if (!(k in f)) continue;
    const v = conv(f[k]);
    if (v !== undefined) out[table][col] = v;
  }
  if (Array.isArray(f.cuisine)) out.place.cuisine = f.cuisine.map(x => s(x, 60)).filter(Boolean).slice(0, 10);
  return out;
}

// Row shape the app reads (see norm() in index.html).
export function toRow(r) {
  const d = v => (v ? new Date(v).toISOString().slice(0, 10) : "");
  return {
    id: r.id, url: "", name: r.name, status: r.status, country: r.country, city: r.city, area: r.area, address: r.address,
    lat: r.lat, lng: r.lng, gmaps: r.gmaps_url, cuisine: r.cuisine || [], price: r.price,
    rec: r.recommended_by, recUrl: r.recommender_url, video: r.source_video,
    offer: r.offer, until: d(r.offer_until), must: r.must_order, rating: r.rating, cat: r.category,
    thumb: r.thumbnail_url, visited: d(r.visited_on), review: r.review, notes: r.notes, prio: r.priority || "",
    added: r.created_at ? new Date(r.created_at).toISOString() : ""
  };
}

export const ROW_SELECT = `SELECT i.*, p.name, p.address, p.area, p.city, p.country, p.lat, p.lng, p.gmaps_url,
  p.category, p.cuisine, p.price FROM list_items i JOIN places p ON p.id = i.place_id`;

// Inserts a place and returns its id.
export async function insertPlace(p) {
  const cols = Object.keys(p);
  const r = await q(`INSERT INTO places (${cols.join(",")}) VALUES (${cols.map((_, i) => "$" + (i + 1)).join(",")}) RETURNING id`,
    cols.map(c => p[c]));
  return r[0].id;
}

// Inserts a list item and returns its id.
export async function insertItem(it) {
  const cols = Object.keys(it);
  const r = await q(`INSERT INTO list_items (${cols.join(",")}) VALUES (${cols.map((_, i) => "$" + (i + 1)).join(",")}) RETURNING id`,
    cols.map(c => it[c]));
  return r[0].id;
}

// Finds an existing place that is clearly the same restaurant (same city, same
// normalised name, within ~150 m), so lists share one catalogue row.
export async function findPlace(p) {
  if (!p.name || p.lat == null || p.lng == null) return null;
  const r = await q(
    `SELECT id FROM places WHERE lower(name) = lower($1) AND city = $2 AND lat IS NOT NULL
      AND abs(lat - $3) < 0.0015 AND abs(lng - $4) < 0.0015 LIMIT 1`, [p.name, p.city || "", p.lat, p.lng]);
  return r.length ? r[0].id : null;
}

// Stores a data: URI or remote image in Vercel Blob and returns its public URL.
// Returns "" when there is no usable image, so a missing thumbnail never blocks a save.
export async function storeThumb(src, name) {
  try {
    let buf, type = "image/jpeg";
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(src || "");
    if (m) { type = m[1]; buf = Buffer.from(m[2], "base64"); }
    else if (/^https:\/\//i.test(src || "")) {
      const r = await fetch(src);
      if (!r.ok) return "";
      type = (r.headers.get("content-type") || type).split(";")[0];
      if (!/^image\/(jpeg|png|webp)$/.test(type)) return "";
      buf = Buffer.from(await r.arrayBuffer());
    } else return "";
    if (!buf.length || buf.length > 2_000_000) return "";
    const ext = type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpg";
    const b = await put(`thumbs/${name}.${ext}`, buf, { access: "public", contentType: type, addRandomSuffix: true });
    return b.url;
  } catch (e) {
    return "";
  }
}

export function bearer(req) {
  const h = String(req.headers.authorization || "");
  return h.startsWith("Bearer ") ? h.slice(7) : "";
}

// Constant-time comparison of a shared secret.
export function secretOk(given, expected) {
  if (!expected || !given) return false;
  const a = hashToken(given), b = hashToken(expected);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Lists every user can see from the app's "shared" tab (the owner's list, so a new
// person's app is never empty). FEATURED_LIST_IDS (comma-separated uuids) overrides;
// by default it is the oldest list of the owner user (OWNER_NAME, as in /api/admin/setup).
export async function featuredLists() {
  const ids = String(process.env.FEATURED_LIST_IDS || "").split(",").map(s => s.trim()).filter(s => /^[0-9a-f-]{36}$/i.test(s));
  const sql = `SELECT l.id, l.name, coalesce(nullif(u.display_name, ''), 'Por comer') AS owner FROM lists l JOIN users u ON u.id = l.owner_id`;
  if (ids.length) return q(`${sql} WHERE l.id = ANY($1::uuid[])`, [ids]);
  // The list of the original edit link (made by /api/admin/setup) stays featured even if the owner renames their profile.
  return q(`${sql} WHERE l.id = coalesce((SELECT list_id FROM access_links WHERE label = 'Legacy edit link' ORDER BY created_at LIMIT 1),
    (SELECT l2.id FROM lists l2 JOIN users u2 ON u2.id = l2.owner_id WHERE u2.display_name = $1 ORDER BY l2.created_at LIMIT 1))`,
    [process.env.OWNER_NAME || "Fabrizio"]);
}

// Same restaurant already in list $1? Matches the same catalogue row, or the same name in the same city
// (an edited copy of a place gets its own row, see copy on write in data.js).
export const IN_LIST = (listParam, placeAlias) => `EXISTS (SELECT 1 FROM list_items m JOIN places mp ON mp.id = m.place_id
  WHERE m.list_id = ${listParam} AND (m.place_id = ${placeAlias}.id OR (lower(mp.name) = lower(${placeAlias}.name) AND mp.city = ${placeAlias}.city)))`;

// ---- Restaurant search by name ----------------------------------------------------------
// Two sources, merged: Google Places (Text Search, only when GOOGLE_PLACES_KEY is set; best
// coverage, gives a photo and the kind of restaurant) and OpenStreetMap through Photon (free,
// no key, thinner in Lima). Results come back in the app's field names, plus `ref` (where the
// result came from) and `photo` (a Google photo name the create action can turn into a thumbnail).

// Guesses the app category from a place's name and its source types (Google types or OSM tags).
const CAT_RULES = [
  ["Nikkei", /nikkei|nikei/i, []],
  ["Chifa", /\bchifa\b/i, ["chinese_restaurant", "dim_sum_restaurant"]],
  ["Ceviche and seafood", /cevich|marisc|mariscos|seafood|pescad|\bfish\b|oyster|cangrejo/i, ["seafood_restaurant", "fish_and_chips_restaurant"]],
  ["Pizza", /pizz/i, ["pizza_restaurant", "pizza_delivery"]],
  ["Pasta and Italian", /trattoria|osteria|pasta|italian|italiano|ristorante/i, ["italian_restaurant"]],
  ["Burgers and sandwiches", /burger|hamburgues|sandwich|s[aá]ngu?ch|sanguch|\bdeli\b/i, ["hamburger_restaurant", "sandwich_shop", "deli", "hot_dog_restaurant", "hot_dog_stand"]],
  ["Grill and meats", /parrill|grill|brasa|anticuch|steak|asador|churrasc|bbq|barbecue|smokehouse|carne/i, ["steak_house", "barbecue_restaurant", "brazilian_restaurant", "argentinian_restaurant"]],
  ["Brunch and breakfast", /brunch|breakfast|desayun/i, ["brunch_restaurant", "breakfast_restaurant", "diner"]],
  ["Desserts", /helad|gelat|postre|dessert|churro|donut|dona|pasteler|patisser|chocolat|crepe|waffle/i, ["dessert_shop", "dessert_restaurant", "ice_cream_shop", "confectionery", "chocolate_shop", "donut_shop", "candy_store", "pastry", "ice_cream"]],
  ["Coffee and bakery", /caf[eé](?![a-z])|coffee|cafeter|panader|bakery|boulanger|\btea\b/i, ["cafe", "coffee_shop", "bakery", "tea_house", "cat_cafe", "coffee", "tea"]],
  ["Bars and drinks", /\bbar\b|\bpub\b|cocktail|c[oó]ctel|cervec|brewery|taberna|tavern|wine|vino/i, ["bar", "pub", "wine_bar", "cocktail_bar", "bar_and_grill", "brewpub", "beer_garden", "biergarten", "night_club", "lounge_bar", "sports_bar"]],
  ["Asian", /sushi|ramen|izakaya|thai|wok|curry|dumpling|pho\b|korean|bao\b|japan|indian/i, ["japanese_restaurant", "sushi_restaurant", "ramen_restaurant", "thai_restaurant", "vietnamese_restaurant", "korean_restaurant", "asian_restaurant", "indian_restaurant", "indonesian_restaurant", "asian_fusion_restaurant", "japanese_izakaya_restaurant", "chinese_noodle_restaurant", "noodle_shop", "pakistani_restaurant"]],
  ["Peruvian creole", /crioll|picanter|pollo a la brasa|polleri|huarique|norteñ|arequip/i, ["peruvian_restaurant"]],
  ["Street food", /\bstreet\b|carretill|food ?truck|taco|empanad|kebab|shawarma|falafel/i, ["fast_food_restaurant", "food_court", "fast_food", "mexican_restaurant", "middle_eastern_restaurant", "kebab_shop", "food_stand"]],
  ["Fine dining", /tasting|degustaci/i, ["fine_dining_restaurant"]]
];
export function guessCategory(name, types = []) {
  const t = new Set(types);
  for (const [cat, re] of CAT_RULES) if (re.test(name || "")) return cat;
  for (const [cat, , ts] of CAT_RULES) if (ts.some(x => t.has(x))) return cat;
  return "";
}

// City and area the app uses (Lima and London are single cities with districts as areas).
function cityArea(cc, city, area, region) {
  cc = String(cc || "").toUpperCase(); city = city || ""; area = area || "";
  if (cc === "PE" && /lima|callao/i.test(region + " " + city)) { if (city && !/^lima$/i.test(city)) area = area || city; city = "Lima"; }
  if (cc === "GB" && /london/i.test(region + " " + city)) { if (city && !/^london$/i.test(city)) area = area || city; city = "London"; }
  return { city, area: area === city ? "" : area, country: cc === "PE" ? "Peru" : cc === "GB" ? "United Kingdom" : "" };
}

const FOOD = new Set(["restaurant", "cafe", "bar", "pub", "fast_food", "ice_cream", "food_court", "biergarten", "bakery", "pastry", "confectionery", "deli", "coffee", "tea", "chocolate", "wine", "beverages"]);
// Photon only returns these tags, so pharmacies and shops do not crowd out restaurants.
const PHOTON_TAGS = ["amenity:restaurant", "amenity:cafe", "amenity:bar", "amenity:pub", "amenity:fast_food", "amenity:ice_cream", "amenity:food_court", "amenity:biergarten", "shop:bakery", "shop:pastry", "shop:confectionery", "shop:deli", "shop:coffee", "shop:chocolate"];
export function photonToPlace(f) {
  const p = (f && f.properties) || {}, c = (f && f.geometry && f.geometry.coordinates) || [];
  if (!p.name || !FOOD.has(p.osm_value) || typeof c[0] !== "number") return null;
  const where = cityArea(p.countrycode, p.city || p.locality || p.county, p.district || p.locality, [p.county, p.state].join(" "));
  const street = [p.street, p.housenumber].filter(Boolean).join(" ");
  const cuisine = String((p.extra && p.extra.cuisine) || "").split(";").filter(Boolean);
  return {
    name: String(p.name).slice(0, 200), ...where,
    address: [street, where.area, where.city].filter(Boolean).join(", "),
    lat: +c[1].toFixed(6), lng: +c[0].toFixed(6), cat: guessCategory(p.name, [p.osm_value, ...cuisine]),
    kind: p.osm_value, ref: p.osm_type && p.osm_id ? "osm:" + p.osm_type + p.osm_id : ""
  };
}

const timed = async (url, opts = {}, ms = 6000) => {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } finally { clearTimeout(t); }
};

export async function searchOsm(text, near) {
  const u = new URL(process.env.PHOTON_URL || "https://photon.komoot.io/api/");
  u.searchParams.set("q", text);
  u.searchParams.set("limit", "20");
  for (const t of PHOTON_TAGS) u.searchParams.append("osm_tag", t);
  if (near) { u.searchParams.set("lat", String(near[0])); u.searchParams.set("lon", String(near[1])); u.searchParams.set("zoom", "12"); }
  try {
    const r = await timed(u, { headers: { "User-Agent": "por-comer/1.0 (restaurant list app)" } });
    if (!r.ok) return [];
    const j = await r.json();
    return (j.features || []).map(photonToPlace).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// Google Places Text Search (New). Only Pro fields are asked for (5,000 free calls a month);
// rating, price and opening hours would make each call an Enterprise one.
const G_FIELDS = ["places.id", "places.displayName", "places.formattedAddress", "places.location", "places.types",
  "places.primaryType", "places.googleMapsUri", "places.addressComponents", "places.photos", "places.businessStatus"].join(",");
const G_FOOD = /restaurant|cafe|coffee|bakery|bar|pub|food|meal_|dessert|ice_cream|confectionery|deli|sandwich|tea_house|brewery|winery|night_club|diner|bistro|steak|pizza|chocolate|donut|juice|snack|candy/;
export function googleToPlace(g) {
  const types = [g.primaryType, ...(g.types || [])].filter(Boolean);
  const name = g.displayName && g.displayName.text;
  if (!name || !g.location || !types.some(t => G_FOOD.test(t)) || g.businessStatus === "CLOSED_PERMANENTLY") return null;
  const comp = t => ((g.addressComponents || []).find(c => (c.types || []).includes(t)) || {});
  const cc = comp("country").shortText;
  const where = cityArea(cc, comp("locality").longText || comp("postal_town").longText || comp("administrative_area_level_2").longText,
    comp("sublocality_level_1").longText || comp("sublocality").longText || comp("neighborhood").longText,
    [comp("administrative_area_level_1").longText, comp("administrative_area_level_2").longText].join(" "));
  // In Lima, Google's locality is the district (Miraflores, Barranco...), which cityArea turns into the area.
  const photo = g.photos && g.photos[0] && g.photos[0].name;
  return {
    name: String(name).slice(0, 200), ...where,
    address: String(g.formattedAddress || "").slice(0, 500),
    lat: +g.location.latitude.toFixed(6), lng: +g.location.longitude.toFixed(6),
    cat: guessCategory(name, types), gmaps: /^https:\/\//.test(g.googleMapsUri || "") ? g.googleMapsUri : "",
    kind: g.primaryType || "", ref: "g:" + g.id, photo: /^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(photo || "") ? photo : ""
  };
}

const gCache = new Map(); // per instance, saves paid calls while someone is typing
export async function searchGoogle(text, near) {
  const key = process.env.GOOGLE_PLACES_KEY;
  if (!key || text.length < 3) return [];
  const ck = text.toLowerCase() + "|" + (near ? near.map(n => n.toFixed(2)).join(",") : "");
  if (gCache.has(ck)) return gCache.get(ck);
  const body = { textQuery: text, pageSize: 10, languageCode: "es" };
  if (near) body.locationBias = { circle: { center: { latitude: near[0], longitude: near[1] }, radius: 30000 } };
  try {
    const r = await timed("https://places.googleapis.com/v1/places:searchText", {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": G_FIELDS }
    });
    if (!r.ok) { console.error("google search", r.status); return []; }
    const out = ((await r.json()).places || []).map(googleToPlace).filter(Boolean);
    if (gCache.size > 500) gCache.clear();
    gCache.set(ck, out);
    return out;
  } catch (e) {
    return [];
  }
}

// Turns a Google photo name from a search result into a stored thumbnail URL ("" when it can't).
export async function googlePhotoThumb(photo, name) {
  const key = process.env.GOOGLE_PLACES_KEY;
  if (!key || !/^places\/[A-Za-z0-9_-]+\/photos\/[A-Za-z0-9_-]+$/.test(photo || "")) return "";
  try {
    const r = await timed(`https://places.googleapis.com/v1/${photo}/media?maxWidthPx=640&skipHttpRedirect=true&key=${encodeURIComponent(key)}`);
    if (!r.ok) return "";
    const uri = (await r.json()).photoUri;
    return uri ? await storeThumb(uri, slug(name)) : "";
  } catch (e) {
    return "";
  }
}
const slug = s => String(s || "place").normalize("NFD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 40) || "place";

const km = (a, b) => {
  const r = Math.PI / 180, dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
};
const norm = s => String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// Both sources, Google first, OSM duplicates (same name within ~200 m) dropped, then places near
// the map before far ones; within each group, names that start with the query first.
export async function searchPlaces(text, near) {
  const [g, o] = await Promise.all([searchGoogle(text, near), searchOsm(text, near)]);
  const out = [...g];
  for (const p of o) {
    if (out.some(x => (x.ref && x.ref === p.ref) || (norm(x.name) === norm(p.name) && km([x.lat, x.lng], [p.lat, p.lng]) < 0.2))) continue;
    out.push(p);
  }
  const qn = norm(text);
  const score = (p, i) => {
    const far = near && km(near, [p.lat, p.lng]) > 60 ? 1000 : 0;
    const n = norm(p.name), starts = n === qn ? 0 : n.startsWith(qn) || n.includes(" " + qn) ? 1 : 2;
    return far + starts * 100 + i;
  };
  return out.map((p, i) => [score(p, i), p]).sort((a, b) => a[0] - b[0]).map(x => x[1]).slice(0, 10);
}
