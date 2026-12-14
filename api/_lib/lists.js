// Several lists per person, shared with friends (menu, profile, invites).
// A personal edit link (an access link with a user) can open any list the person belongs to:
// the app sends `list` with each call. View-only and city-filtered links stay on their own list.
import { q, hashToken, newToken, cleanKey, ROW_SELECT, toRow } from "./core.js";

export const UUID = /^[0-9a-f-]{36}$/i;
const SITE = process.env.SITE_URL || "https://por-comer.vercel.app";
const MAX_LISTS = 50;      // lists a person can own
const MAX_JOINS = 50;      // people who can join through one invite link
const name = (v, max = 60) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const roleOf = r => (r === "viewer" ? "view" : "edit");

// Can this link use more than one list?
export const multi = link => !!(link && link.user_id && link.role === "edit" && !link.city);

// The list a call works on. Returns the link narrowed to that list, or null if the person is not a member.
export async function scope(link, listParam) {
  const home = link.list_id;
  const base = { ...link, home, multi: multi(link) };
  const want = String(listParam || "");
  if (!want || want === home || !base.multi) return base;
  if (!UUID.test(want)) return null;
  const m = await q(`SELECT role FROM list_members WHERE list_id = $1 AND user_id = $2`, [want, link.user_id]);
  if (!m.length) return null;
  return { ...base, list_id: want, role: roleOf(m[0].role), member: m[0].role };
}

// Lists the person belongs to, for the menu. The list of their personal link comes first.
export async function myLists(link) {
  if (!multi(link)) return null;
  const rows = await q(`SELECT l.id, l.name, m.role, l.owner_id = $1 AS mine,
      coalesce(nullif(u.display_name, ''), 'Por comer') AS owner,
      (SELECT count(*)::int FROM list_items i WHERE i.list_id = l.id AND i.status <> 'Not interested') AS n,
      (SELECT count(*)::int FROM list_members x WHERE x.list_id = l.id) AS members
    FROM list_members m JOIN lists l ON l.id = m.list_id JOIN users u ON u.id = l.owner_id
    WHERE m.user_id = $1 ORDER BY (l.id = $2) DESC, l.created_at`, [link.user_id, link.list_id]);
  return rows.map(r => ({ id: r.id, name: r.name, role: r.role, mine: !!r.mine, owner: r.owner, n: r.n, members: r.members }));
}

export async function profile(link) {
  if (!multi(link)) return null;
  const u = await q(`SELECT u.display_name, u.home_list_id, u.created_at,
      (SELECT count(*)::int FROM list_items i JOIN list_members m ON m.list_id = i.list_id AND m.user_id = u.id WHERE i.status = 'Visited') AS visited,
      (SELECT count(DISTINCT i.place_id)::int FROM list_items i JOIN list_members m ON m.list_id = i.list_id AND m.user_id = u.id WHERE i.status = 'Want to go') AS want,
      (SELECT external_id FROM identities WHERE user_id = u.id AND channel = 'whatsapp' ORDER BY created_at LIMIT 1) AS phone
    FROM users u WHERE u.id = $1`, [link.user_id]);
  if (!u.length) return null;
  const home = u[0].home_list_id || link.list_id;
  return { name: u[0].display_name || "", home, visited: u[0].visited, want: u[0].want, since: u[0].created_at, phone: u[0].phone || "" };
}

const ok = (res, body) => res.status(200).json({ ok: true, ...body });
const no = (res, error) => res.status(200).json({ ok: false, error });

async function memberRole(listId, userId) {
  if (!UUID.test(String(listId || ""))) return null;
  const m = await q(`SELECT role FROM list_members WHERE list_id = $1 AND user_id = $2`, [listId, userId]);
  return m.length ? m[0].role : null;
}

// Public: what an invite link opens, so the join screen can say "Fabrizio invited you to Lima".
export async function inviteInfo(token) {
  const t = cleanKey(token);
  if (t.length < 12) return null;
  const r = await q(`SELECT v.id, v.list_id, v.role, v.uses, l.name, coalesce(nullif(u.display_name, ''), 'Alguien') AS by,
      (SELECT count(*)::int FROM list_items i WHERE i.list_id = l.id AND i.status <> 'Not interested') AS n
    FROM list_invites v JOIN lists l ON l.id = v.list_id JOIN users u ON u.id = v.created_by
    WHERE v.token_hash = $1 AND v.revoked_at IS NULL`, [hashToken(t)]);
  if (!r.length || r[0].uses >= MAX_JOINS) return null;
  return r[0];
}

// Joins a list through an invite. With a personal link the list is added to that person's menu.
// Without one (a friend who has never used Por comer), a new person is created with their own
// empty list and personal link, and the invited list is added to their menu.
export async function join(link, b, res) {
  const inv = await inviteInfo(b.invite);
  if (!inv) return no(res, "invite");
  let userId = multi(link) ? link.user_id : null, key = null;
  if (!userId) {
    const who = name(b.name, 40);
    if (!who) return no(res, "name");
    const lang = b.lang === "en" ? "en" : "es";
    const u = await q(`INSERT INTO users (display_name) VALUES ($1) RETURNING id`, [who]);
    userId = u[0].id;
    const l = await q(`INSERT INTO lists (owner_id, name) VALUES ($1, $2) RETURNING id`, [userId, lang === "en" ? "My list" : "Mi lista"]);
    await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')`, [l[0].id, userId]);
    key = newToken();
    await q(`INSERT INTO access_links (token_hash, list_id, user_id, role, lang, label) VALUES ($1, $2, $3, 'edit', $4, 'Joined by invite')`,
      [hashToken(key), l[0].id, userId, lang]);
  }
  const had = await memberRole(inv.list_id, userId);
  if (!had) await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, $3)`, [inv.list_id, userId, inv.role]);
  else if (had === "viewer" && inv.role === "editor") await q(`UPDATE list_members SET role = 'editor' WHERE list_id = $1 AND user_id = $2`, [inv.list_id, userId]);
  if (!had) await q(`UPDATE list_invites SET uses = uses + 1 WHERE id = $1`, [inv.id]);
  return ok(res, { list: inv.list_id, name: inv.name, ...(key ? { k: key } : {}) });
}

// Menu, profile and sharing actions. Returns true when it answered.
export async function listAction(link, b, res) {
  const a = b.action;
  if (!["me", "list_create", "list_rename", "list_delete", "list_leave", "list_home", "invite", "members", "member_remove", "profile", "move"].includes(a)) return false;
  if (!multi(link)) { res.status(401).json({ ok: false, error: "denied" }); return true; }
  const me = link.user_id;

  if (a === "me") { ok(res, { lists: await myLists(link), profile: await profile(link) }); return true; }

  if (a === "profile") {
    const who = name(b.name, 40);
    if (!who) { no(res, "name"); return true; }
    await q(`UPDATE users SET display_name = $1 WHERE id = $2`, [who, me]);
    ok(res, { profile: await profile(link) }); return true;
  }

  if (a === "list_create") {
    const n = name(b.name);
    if (!n) { no(res, "name"); return true; }
    const c = await q(`SELECT count(*)::int AS n FROM lists WHERE owner_id = $1`, [me]);
    if (c[0].n >= MAX_LISTS) { no(res, "too_many"); return true; }
    const l = await q(`INSERT INTO lists (owner_id, name) VALUES ($1, $2) RETURNING id`, [me, n]);
    await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')`, [l[0].id, me]);
    ok(res, { id: l[0].id, lists: await myLists(link) }); return true;
  }

  const listId = String(b.list || "");
  const role = await memberRole(listId, me);
  if (!role) { no(res, "no_list"); return true; }

  if (a === "list_rename") {
    const n = name(b.name);
    if (role !== "owner" || !n) { no(res, "denied"); return true; }
    await q(`UPDATE lists SET name = $1 WHERE id = $2`, [n, listId]);
    ok(res, { lists: await myLists(link) }); return true;
  }

  if (a === "list_delete") {
    // The list a personal link opens cannot be deleted (the link would stop working).
    if (role !== "owner") { no(res, "denied"); return true; }
    const used = await q(`SELECT 1 FROM access_links WHERE list_id = $1 AND revoked_at IS NULL LIMIT 1`, [listId]);
    if (used.length) { no(res, "main_list"); return true; }
    await q(`UPDATE users SET home_list_id = NULL WHERE home_list_id = $1`, [listId]);
    await q(`DELETE FROM lists WHERE id = $1`, [listId]);
    ok(res, { lists: await myLists(link) }); return true;
  }

  if (a === "list_leave") {
    if (role === "owner") { no(res, "denied"); return true; }
    await q(`DELETE FROM list_members WHERE list_id = $1 AND user_id = $2`, [listId, me]);
    await q(`UPDATE users SET home_list_id = NULL WHERE id = $1 AND home_list_id = $2`, [me, listId]);
    ok(res, { lists: await myLists(link) }); return true;
  }

  if (a === "list_home") {
    // Where reels sent on WhatsApp land.
    if (role === "viewer") { no(res, "denied"); return true; }
    await q(`UPDATE users SET home_list_id = $1 WHERE id = $2`, [listId, me]);
    ok(res, { profile: await profile(link) }); return true;
  }

  if (a === "invite") {
    // Owners invite editors or viewers; editors invite viewers.
    const want = b.role === "view" ? "viewer" : "editor";
    if (role === "viewer" || (want === "editor" && role !== "owner")) { no(res, "denied"); return true; }
    const t = newToken();
    await q(`INSERT INTO list_invites (token_hash, list_id, role, created_by) VALUES ($1, $2, $3, $4)`, [hashToken(t), listId, want, me]);
    ok(res, { url: SITE + "/?join=" + t, role: roleOf(want) }); return true;
  }

  if (a === "members") {
    const m = await q(`SELECT m.user_id, m.role, coalesce(nullif(u.display_name, ''), '?') AS name FROM list_members m
      JOIN users u ON u.id = m.user_id WHERE m.list_id = $1 ORDER BY (m.role = 'owner') DESC, u.display_name`, [listId]);
    ok(res, { members: m.map(x => ({ id: x.user_id, name: x.name, role: x.role, me: x.user_id === me })), role }); return true;
  }

  if (a === "member_remove") {
    const who = String(b.user || "");
    if (role !== "owner" || !UUID.test(who) || who === me) { no(res, "denied"); return true; }
    await q(`DELETE FROM list_members WHERE list_id = $1 AND user_id = $2 AND role <> 'owner'`, [listId, who]);
    await q(`UPDATE users SET home_list_id = NULL WHERE id = $1 AND home_list_id = $2`, [who, listId]);
    // Invite links made by that person stop working too.
    await q(`UPDATE list_invites SET revoked_at = now() WHERE list_id = $1 AND created_by = $2 AND revoked_at IS NULL`, [listId, who]);
    ok(res, {}); return true;
  }

  if (a === "move") {
    // Moves an item from `list` to `to`; both must be editable by the person.
    const to = String(b.to || ""), id = String(b.id || "");
    const toRole = await memberRole(to, me);
    if (role === "viewer" || !toRole || toRole === "viewer" || to === listId || !UUID.test(id)) { no(res, "denied"); return true; }
    const it = await q(`SELECT place_id FROM list_items WHERE id = $1 AND list_id = $2`, [id, listId]);
    if (!it.length) { no(res, "denied"); return true; }
    const dup = await q(`SELECT id FROM list_items WHERE list_id = $1 AND place_id = $2`, [to, it[0].place_id]);
    if (dup.length) { await q(`DELETE FROM list_items WHERE id = $1`, [id]); ok(res, { id: dup[0].id, already: true }); return true; }
    await q(`UPDATE list_items SET list_id = $1, updated_at = now() WHERE id = $2`, [to, id]);
    const row = await q(`${ROW_SELECT} WHERE i.id = $1`, [id]);
    ok(res, { id, row: toRow(row[0]) }); return true;
  }
  return false;
}

// Lists a person can read rows from besides the one open: every list they belong to.
export async function memberListIds(link) {
  if (!multi(link)) return [];
  const r = await q(`SELECT list_id FROM list_members WHERE user_id = $1`, [link.user_id]);
  return r.map(x => x.list_id);
}

// Lists a person can add places to.
export async function editableListIds(link) {
  if (!multi(link)) return [];
  const r = await q(`SELECT list_id FROM list_members WHERE user_id = $1 AND role <> 'viewer'`, [link.user_id]);
  return r.map(x => x.list_id);
}
