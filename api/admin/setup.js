// One-off (and safely repeatable) setup for phase 1:
// 1) creates the tables, 2) creates the owner's user and list, 3) registers the three existing
// link keys so every link already shared keeps working, 4) copies rows from the old n8n/Notion API
// into the list (rows already copied are skipped), uploading thumbnails to Vercel Blob.
// Auth: Authorization: Bearer <ADMIN_SECRET>, or open <site>/api/admin/setup?s=<ADMIN_SECRET> in a browser.
import { SCHEMA } from "../_lib/schema.js";
import { q, bearer, secretOk, hashToken, cleanKey, splitFields, insertPlace, insertItem, storeThumb } from "../_lib/core.js";

const LEGACY_API = process.env.LEGACY_API_URL || "https://n8n.flowtiva.co.uk/webhook/porcomer-api";

async function legacyRows(key) {
  const body = new URLSearchParams({ payload: JSON.stringify({ k: key, action: "list" }) });
  const r = await fetch(LEGACY_API, { method: "POST", body });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || !j.ok || !Array.isArray(j.rows)) throw new Error("legacy list failed (" + r.status + ")");
  return j.rows;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST" && req.method !== "GET") return res.status(405).json({ ok: false, error: "method" });
  // GET ?s=<ADMIN_SECRET> lets the owner run it from a browser that is signed in to Vercel
  // (preview deployments are behind Vercel's login, so curl from elsewhere cannot reach them).
  // ?diag=1 reports, for each expected variable, whether it is set, its length and the first
  // 8 hex chars of its SHA-256, so a mistyped value can be found without revealing it.
  if (req.query && req.query.diag === "1") {
    const names = ["ADMIN_SECRET", "INGEST_SECRET", "LEGACY_EDIT_KEY", "LEGACY_VIEW_KEY", "LEGACY_LONDON_KEY", "DATABASE_URL", "BLOB_STORE_ID", "GOOGLE_PLACES_KEY"];
    const out = {};
    for (const n of names) { const v = process.env[n]; out[n] = v ? { len: v.length, sha8: hashToken(v).slice(0, 8) } : null; }
    // One tiny Google Places call, so a key that is set but refused (API not enabled, billing,
    // restrictions) shows Google's reason. The key itself is never echoed.
    let google = "no key";
    if (process.env.GOOGLE_PLACES_KEY) {
      try {
        const r = await fetch("https://places.googleapis.com/v1/places:searchText", {
          method: "POST", body: JSON.stringify({ textQuery: "Isolina Barranco", pageSize: 1 }),
          headers: { "Content-Type": "application/json", "X-Goog-Api-Key": process.env.GOOGLE_PLACES_KEY, "X-Goog-FieldMask": "places.id" }
        });
        const j = await r.json().catch(() => ({}));
        google = r.ok ? `ok (${(j.places || []).length} result)` : `${r.status} ${String((j.error && (j.error.status + ": " + j.error.message)) || "").slice(0, 300)}`;
      } catch (e) { google = "fetch failed: " + (e && e.message); }
    }
    return res.status(200).json({ ok: true, env: out, google, vercel_env: process.env.VERCEL_ENV || "" });
  }
  const given = bearer(req) || String((req.query && req.query.s) || "");
  if (!secretOk(given, process.env.ADMIN_SECRET)) return res.status(401).json({ ok: false, error: "denied" });
  const editKey = cleanKey(process.env.LEGACY_EDIT_KEY);
  if (!editKey) return res.status(500).json({ ok: false, error: "LEGACY_EDIT_KEY is not set" });
  try {
    for (const stmt of SCHEMA) await q(stmt);

    const ownerName = process.env.OWNER_NAME || "Fabrizio";
    const listName = process.env.OWNER_LIST_NAME || "Por comer";
    let list = await q(`SELECT l.id, l.owner_id FROM lists l JOIN users u ON u.id = l.owner_id
      WHERE u.display_name = $1 AND l.name = $2 ORDER BY l.created_at LIMIT 1`, [ownerName, listName]);
    if (!list.length) {
      const u = await q(`INSERT INTO users (display_name) VALUES ($1) RETURNING id`, [ownerName]);
      const l = await q(`INSERT INTO lists (owner_id, name) VALUES ($1, $2) RETURNING id, owner_id`, [u[0].id, listName]);
      await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')`, [l[0].id, u[0].id]);
      list = l;
    }
    const listId = list[0].id;

    const links = [
      { key: editKey, role: "edit", city: null, lang: "es", label: "Legacy edit link" },
      { key: cleanKey(process.env.LEGACY_VIEW_KEY), role: "view", city: null, lang: "es", label: "Legacy view-only link" },
      { key: cleanKey(process.env.LEGACY_LONDON_KEY), role: "view", city: "London", lang: "en", label: "Legacy London link (English)" }
    ].filter(l => l.key);
    for (const l of links) {
      await q(`INSERT INTO access_links (token_hash, list_id, user_id, role, city_filter, lang, label)
        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (token_hash) DO NOTHING`,
        [hashToken(l.key), listId, list[0].owner_id, l.role, l.city, l.lang, l.label]);
    }

    const rows = await legacyRows(editKey);
    let imported = 0, skipped = 0, thumbs = 0;
    for (const r of rows.slice().reverse()) { // oldest first, so created_at keeps the same order
      const legacyId = String(r.id || "");
      if (!legacyId) continue;
      const seen = await q(`SELECT id FROM list_items WHERE legacy_notion_id = $1`, [legacyId]);
      if (seen.length) { skipped++; continue; }
      const { place, item } = splitFields(r);
      if (!place.name) { skipped++; continue; }
      const placeId = await insertPlace(place);
      const thumb = r.thumb ? await storeThumb(r.thumb, placeId) : "";
      if (thumb) thumbs++;
      await insertItem({
        ...item, list_id: listId, place_id: placeId, thumbnail_url: thumb, legacy_notion_id: legacyId,
        added_via: "Notion import", created_at: r.added || new Date().toISOString()
      });
      imported++;
    }
    return res.status(200).json({ ok: true, list_id: listId, links: links.length, legacy_rows: rows.length, imported, skipped, thumbs });
  } catch (e) {
    console.error("setup", e && e.message);
    return res.status(500).json({ ok: false, error: String(e && e.message || e).slice(0, 300) });
  }
}
