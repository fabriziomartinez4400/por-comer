// The app's own API. Same contract as the old n8n webhook (12_Por_Comer_API):
// POST form field payload = JSON { k, action: "list" | "update" | "create", id?, fields? }.
// k is the access link token; it decides the list, the role (edit/view), a city filter and the language.
// Also: "list" returns `shared` (the featured lists everyone can see), "copy" saves an item of a shared
// list into the caller's list, and "search" finds restaurants by name (shared lists + OpenStreetMap).
// Several lists: with a personal link, `list` picks which of the person's lists a call works on; menu,
// profile and sharing actions live in _lib/lists.js. "invite_info" and "join" work without a link.
import { MIGRATIONS } from "./_lib/schema.js";
import { q, resolveLink, splitFields, toRow, ROW_SELECT, insertPlace, insertItem, findPlace, featuredLists, IN_LIST, searchPlaces, googlePhotoThumb } from "./_lib/core.js";
import { scope, listAction, myLists, profile, inviteInfo, join, memberListIds, editableListIds } from "./_lib/lists.js";

const UUID = /^[0-9a-f-]{36}$/i;
// Rows of a shared list as other people see them: no private notes, plus whether the caller already has the place.
const SHARED_SELECT = ROW_SELECT.replace(" FROM list_items", `, ${IN_LIST("$2", "p")} AS saved FROM list_items`);
const sharedRow = r => ({ ...toRow(r), notes: "", prio: "", saved: !!r.saved });

// Columns added after launch, applied once per cold start (idempotent, cheap).
let migrated = null;
const migrate = () => (migrated ||= (async () => { for (const m of MIGRATIONS) await q(m); })().catch(e => { migrated = null; throw e; }));

async function sharedLists(link) {
  const out = [], mine = new Set(await memberListIds(link));
  for (const l of await featuredLists()) {
    if (l.id === link.list_id || mine.has(l.id)) continue;
    const rows = await q(`${SHARED_SELECT} WHERE i.list_id = $1 AND i.status <> 'Not interested' ORDER BY i.created_at DESC`, [l.id, link.list_id]);
    out.push({ id: l.id, owner: l.owner, name: l.name, rows: rows.map(sharedRow) });
  }
  return out;
}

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
    await migrate();
    if (b.action === "invite_info") {
      const inv = await inviteInfo(b.invite);
      return res.status(200).json(inv ? { ok: true, name: inv.name, by: inv.by, n: inv.n, role: inv.role === "viewer" ? "view" : "edit" } : { ok: false, error: "invite" });
    }
    const base = await resolveLink(b.k);
    if (b.action === "join") return join(base, b, res);
    if (!base) return denied(res);
    if (await listAction(base, b, res)) return;
    const link = await scope(base, b.list);
    if (!link) return res.status(200).json({ ok: false, error: "no_list" });

    if (b.action === "list") {
      const rows = link.city
        ? await q(`${ROW_SELECT} WHERE i.list_id = $1 AND p.city = $2 ORDER BY i.created_at DESC`, [link.list_id, link.city])
        : await q(`${ROW_SELECT} WHERE i.list_id = $1 ORDER BY i.created_at DESC`, [link.list_id]);
      const shared = await sharedLists(link).catch(e => { console.error("shared", e && e.message); return []; });
      const [lists, me] = link.multi ? await Promise.all([myLists(base), profile(base)]) : [null, null];
      return res.status(200).json({ ok: true, role: link.role, lang: link.lang, list: link.list_id, rows: rows.map(toRow), shared,
        ...(lists ? { lists, profile: me } : {}) });
    }

    if (b.action === "search") {
      const text = String(b.q || "").replace(/\s+/g, " ").trim().slice(0, 80);
      if (text.length < 2) return res.status(200).json({ ok: true, shared: [], osm: [] });
      const lat = Number(b.lat), lng = Number(b.lng);
      const near = isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (b.lat !== "" && b.lat != null) ? [lat, lng] : null;
      const ids = (await featuredLists()).map(l => l.id).filter(id => id !== link.list_id);
      const like = "%" + text.toLowerCase().replace(/[%_\\]/g, m => "\\" + m) + "%";
      const [shared, osm, mine] = await Promise.all([
        ids.length ? q(`${SHARED_SELECT} WHERE i.list_id = ANY($1::uuid[]) AND i.status <> 'Not interested'
          AND lower(p.name) LIKE $3 ORDER BY i.created_at DESC LIMIT 8`, [ids, link.list_id, like]) : [],
        searchPlaces(text, near),
        q(`SELECT lower(p.name) AS n, p.city FROM list_items i JOIN places p ON p.id = i.place_id WHERE i.list_id = $1`, [link.list_id])
      ]);
      const have = new Set(mine.map(m => m.n + "|" + m.city));
      return res.status(200).json({
        ok: true, shared: shared.map(sharedRow),
        osm: osm.map(p => ({ ...p, saved: have.has(p.name.toLowerCase() + "|" + p.city) }))
      });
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

    if (b.action === "copy") {
      const from = String(b.from || "");
      if (!UUID.test(from)) return denied(res);
      // From a featured list or any list the person belongs to, into the open list or `to` (one they can edit).
      const to = b.to && b.to !== link.list_id ? String(b.to) : link.list_id;
      if (to !== link.list_id && !(await editableListIds(base)).includes(to)) return denied(res);
      const ids = [...(await featuredLists()).map(l => l.id), ...(await memberListIds(base))].filter(id => id !== to);
      const src = await q(`SELECT i.*, ${IN_LIST("$3", "p")} AS saved FROM list_items i JOIN places p ON p.id = i.place_id
        WHERE i.id = $1 AND i.list_id = ANY($2::uuid[])`, [from, ids, to]);
      if (!src.length) return denied(res);
      const s = src[0];
      if (s.saved) return res.status(200).json({ ok: true, already: true });
      const id = await insertItem({
        list_id: to, place_id: s.place_id, must_order: s.must_order, offer: s.offer, offer_until: s.offer_until,
        recommended_by: s.recommended_by, recommender_url: s.recommender_url, source_video: s.source_video,
        thumbnail_url: s.thumbnail_url, added_via: "Shared list"
      });
      const row = await q(`${ROW_SELECT} WHERE i.id = $1`, [id]);
      return res.status(200).json({ ok: true, id, row: toRow(row[0]) });
    }

    if (b.action === "create") {
      if (!place.name) return denied(res);
      const placeId = (await findPlace(place)) || (await insertPlace(place));
      const dup = await q(`SELECT id FROM list_items WHERE list_id = $1 AND place_id = $2`, [link.list_id, placeId]);
      if (dup.length) return res.status(200).json({ ok: true, id: dup[0].id, url: "", already: true });
      // A place picked from search brings its photo: reuse a thumbnail another list already has for
      // this place, otherwise fetch the Google photo once and keep it in Blob.
      let thumb = "";
      if (b.photo) {
        const had = await q(`SELECT thumbnail_url FROM list_items WHERE place_id = $1 AND thumbnail_url <> '' LIMIT 1`, [placeId]);
        thumb = had.length ? had[0].thumbnail_url : await googlePhotoThumb(String(b.photo), place.name);
      }
      const id = await insertItem({ ...item, list_id: link.list_id, place_id: placeId, added_via: b.photo || b.ref ? "Search" : "Map app", thumbnail_url: thumb });
      const row = await q(`${ROW_SELECT} WHERE i.id = $1`, [id]);
      return res.status(200).json({ ok: true, id, url: "", row: row.length ? toRow(row[0]) : null });
    }

    return denied(res);
  } catch (e) {
    console.error("data", e && e.message);
    return res.status(500).json({ ok: false, error: "server" });
  }
}
