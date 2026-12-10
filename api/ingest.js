// Server-to-server endpoint for n8n: adds places extracted from a reel to a list.
// Auth: Authorization: Bearer <INGEST_SECRET>. Body JSON:
// { list_id, added_via?, places: [{ name, city, country, area, address, lat, lng, gmaps, cat, cuisine, price,
//   rec, recUrl, video, offer, until, must, notes, source_key, thumb }] }
// thumb may be a data:image/...;base64 URI or an https image URL. Re-sending the same source_key is a no-op.
import { q, bearer, secretOk, splitFields, findPlace, insertPlace, insertItem, storeThumb } from "./_lib/core.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method" });
  if (!secretOk(bearer(req), process.env.INGEST_SECRET)) return res.status(401).json({ ok: false, error: "denied" });
  const b = typeof req.body === "object" && req.body ? req.body : {};
  const listId = String(b.list_id || "");
  const places = Array.isArray(b.places) ? b.places.slice(0, 30) : [];
  if (!/^[0-9a-f-]{36}$/i.test(listId) || !places.length) return res.status(400).json({ ok: false, error: "bad request" });
  try {
    const l = await q(`SELECT id FROM lists WHERE id = $1`, [listId]);
    if (!l.length) return res.status(404).json({ ok: false, error: "no list" });
    const addedVia = String(b.added_via || "Reel").slice(0, 60);
    const added = [], skipped = [];
    const thumbCache = new Map(); // all places from one reel share one thumbnail
    for (const raw of places) {
      const { place, item } = splitFields(raw);
      if (!place.name) { skipped.push({ name: "", reason: "no name" }); continue; }
      const key = raw.source_key ? String(raw.source_key).slice(0, 300) : null;
      if (key) {
        const dup = await q(`SELECT id FROM list_items WHERE list_id = $1 AND source_key = $2`, [listId, key]);
        if (dup.length) { skipped.push({ name: place.name, reason: "already in list" }); continue; }
      }
      const placeId = (await findPlace(place)) || (await insertPlace(place));
      const inList = await q(`SELECT id FROM list_items WHERE list_id = $1 AND place_id = $2`, [listId, placeId]);
      if (inList.length) { skipped.push({ name: place.name, reason: "already in list" }); continue; }
      let thumb = "";
      if (raw.thumb) {
        if (!thumbCache.has(raw.thumb)) thumbCache.set(raw.thumb, await storeThumb(raw.thumb, placeId));
        thumb = thumbCache.get(raw.thumb);
      }
      const id = await insertItem({ ...item, list_id: listId, place_id: placeId, source_key: key, thumbnail_url: thumb, added_via: addedVia });
      added.push({ id, name: place.name });
    }
    return res.status(200).json({ ok: true, added, skipped });
  } catch (e) {
    console.error("ingest", e && e.message);
    return res.status(500).json({ ok: false, error: "server" });
  }
}
