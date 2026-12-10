// The app's own API. Same contract as the old n8n webhook (12_Por_Comer_API):
// POST form field payload = JSON { k, action: "list" | "update" | "create", id?, fields? }.
// k is the access link token; it decides the list, the role (edit/view), a city filter and the language.
import { q, resolveLink, splitFields, toRow, ROW_SELECT, insertPlace, insertItem } from "./_lib/core.js";

function parse(req) {
  let b = req.body || {};
  if (typeof b === "string") { try { b = Object.fromEntries(new URLSearchParams(b)); } catch (e) { b = {}; } }
  if (typeof b.payload === "string") { try { return JSON.parse(b.payload); } catch (e) { return {}; } }
  return b && typeof b === "object" ? b : {};
}

const denied = res => res.status(401).json({ ok: false, error: "denied" });

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method" });
  const b = parse(req);
  try {
    const link = await resolveLink(b.k);
    if (!link) return denied(res);

    if (b.action === "list") {
      const rows = link.city
        ? await q(`${ROW_SELECT} WHERE i.list_id = $1 AND p.city = $2 ORDER BY i.created_at DESC`, [link.list_id, link.city])
        : await q(`${ROW_SELECT} WHERE i.list_id = $1 ORDER BY i.created_at DESC`, [link.list_id]);
      return res.status(200).json({ ok: true, role: link.role, lang: link.lang, rows: rows.map(toRow) });
    }

    if (link.role !== "edit") return denied(res);
    const { place, item } = splitFields(b.fields);

    if (b.action === "update") {
      const id = String(b.id || "");
      if (!/^[0-9a-f-]{36}$/i.test(id) || (!Object.keys(place).length && !Object.keys(item).length)) return denied(res);
      const cur = await q(`SELECT id, place_id FROM list_items WHERE id = $1 AND list_id = $2`, [id, link.list_id]);
      if (!cur.length) return denied(res);
      let placeId = cur[0].place_id;
      if (Object.keys(place).length) {
        // Copy on write: if another list also points at this place, give this item its own copy first.
        const shared = await q(`SELECT count(*)::int AS n FROM list_items WHERE place_id = $1`, [placeId]);
        if (shared[0].n > 1) {
          const c = await q(`INSERT INTO places (name,address,area,city,country,lat,lng,gmaps_url,category,cuisine,price)
            SELECT name,address,area,city,country,lat,lng,gmaps_url,category,cuisine,price FROM places WHERE id = $1 RETURNING id`, [placeId]);
          placeId = c[0].id;
          await q(`UPDATE list_items SET place_id = $1 WHERE id = $2`, [placeId, id]);
        }
        const cols = Object.keys(place);
        await q(`UPDATE places SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1`, [placeId, ...cols.map(c => place[c])]);
      }
      const icols = Object.keys(item);
      await q(`UPDATE list_items SET ${icols.map((c, i) => `${c} = $${i + 2}, `).join("")}updated_at = now() WHERE id = $1`,
        [id, ...icols.map(c => item[c])]);
      return res.status(200).json({ ok: true, id, url: "" });
    }

    if (b.action === "create") {
      if (!place.name) return denied(res);
      const placeId = await insertPlace(place);
      const id = await insertItem({ ...item, list_id: link.list_id, place_id: placeId, added_via: "Map app" });
      return res.status(200).json({ ok: true, id, url: "" });
    }

    return denied(res);
  } catch (e) {
    console.error("data", e && e.message);
    return res.status(500).json({ ok: false, error: "server" });
  }
}
