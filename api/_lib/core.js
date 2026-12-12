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

// Restaurant search on OpenStreetMap data (Photon by Komoot, no key). Returns places in the app's field names.
const FOOD = new Set(["restaurant", "cafe", "bar", "pub", "fast_food", "ice_cream", "food_court", "biergarten", "bakery", "pastry", "confectionery", "deli", "coffee", "tea", "chocolate", "wine", "beverages"]);
const OSM_CAT = { cafe: "Coffee and bakery", bakery: "Coffee and bakery", pastry: "Desserts", confectionery: "Desserts", ice_cream: "Desserts", chocolate: "Desserts", coffee: "Coffee and bakery", tea: "Coffee and bakery", bar: "Bars and drinks", pub: "Bars and drinks", biergarten: "Bars and drinks", wine: "Bars and drinks" };
export function photonToPlace(f) {
  const p = (f && f.properties) || {}, c = (f && f.geometry && f.geometry.coordinates) || [];
  if (!p.name || !FOOD.has(p.osm_value) || typeof c[0] !== "number") return null;
  const cc = String(p.countrycode || "").toUpperCase();
  const region = [p.county, p.state].join(" ");
  let city = p.city || p.locality || p.county || "", area = p.district || p.locality || "";
  if (cc === "PE" && /lima|callao/i.test(region + " " + city)) { if (city && !/^lima$/i.test(city)) area = area || city; city = "Lima"; }
  if (cc === "GB" && /london/i.test(region + " " + city)) { if (city && !/^london$/i.test(city)) area = area || city; city = "London"; }
  const street = [p.street, p.housenumber].filter(Boolean).join(" ");
  return {
    name: String(p.name).slice(0, 200), city, area: area === city ? "" : area,
    country: cc === "PE" ? "Peru" : cc === "GB" ? "United Kingdom" : "",
    address: [street, area || "", city].filter(Boolean).join(", "),
    lat: +c[1].toFixed(6), lng: +c[0].toFixed(6), cat: OSM_CAT[p.osm_value] || "",
    kind: p.osm_value, osm: p.osm_type && p.osm_id ? p.osm_type + p.osm_id : ""
  };
}
export async function searchOsm(text, near) {
  const u = new URL(process.env.PHOTON_URL || "https://photon.komoot.io/api/");
  u.searchParams.set("q", text);
  u.searchParams.set("limit", "15");
  u.searchParams.append("osm_tag", "amenity");
  u.searchParams.append("osm_tag", "shop");
  if (near) { u.searchParams.set("lat", String(near[0])); u.searchParams.set("lon", String(near[1])); }
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(u, { signal: ctl.signal, headers: { "User-Agent": "por-comer/1.0 (restaurant list app)" } });
    if (!r.ok) return [];
    const j = await r.json();
    const out = [], seen = new Set();
    for (const f of j.features || []) {
      const p = photonToPlace(f);
      if (!p) continue;
      const k = p.osm || p.name + p.lat + p.lng;
      if (seen.has(k)) continue;
      seen.add(k); out.push(p);
    }
    return out.slice(0, 8);
  } catch (e) {
    return [];
  } finally { clearTimeout(t); }
}
