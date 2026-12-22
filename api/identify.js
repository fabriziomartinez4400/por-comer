// Server-to-server endpoint for the Por comer intake workflow (n8n), phase 2 (closed beta).
// Finds the person behind a WhatsApp number or Instagram id, or creates them with their own list.
// Auth: Authorization: Bearer <INGEST_SECRET>. Body JSON:
// { channel: "whatsapp" | "instagram", external_id, display_name?, new_link?: true, invite?: true }
// Returns { ok, user_id, list_id, is_new, link? }. "link" (the personal edit link) is returned only when the
// person is new or new_link is true; asking for a new link revokes the old ones, so a lost link can be replaced.
// BETA_ALLOWLIST (comma-separated external ids) limits who can create a list; empty means nobody new.
// invite: true skips that list: it is how n8n's 16_Por_Comer_Invitar adds a friend when Fabrizio asks. Once the
// account exists, WhatsApp messages and sign-in work without the env var. The intake must never send invite.
// { list_numbers: true } returns { ok, numbers }: every WhatsApp number with an account or in BETA_ALLOWLIST.
import { q, bearer, secretOk, hashToken, newToken } from "./_lib/core.js";

const SITE = process.env.SITE_URL || "https://por-comer.vercel.app";

const allowlist = () => String(process.env.BETA_ALLOWLIST || "").split(",").map(s => s.trim()).filter(Boolean);
const phone = s => "+" + String(s).replace(/\D/g, "");

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method" });
  if (!secretOk(bearer(req), process.env.INGEST_SECRET)) return res.status(401).json({ ok: false, error: "denied" });
  const b = typeof req.body === "object" && req.body ? req.body : {};
  if (b.list_numbers === true) {
    try {
      const r = await q(`SELECT external_id FROM identities WHERE channel = 'whatsapp'`);
      const all = [...allowlist().filter(s => /^\+?[\d\s-]+$/.test(s)), ...r.map(x => x.external_id)].map(phone);
      return res.status(200).json({ ok: true, numbers: [...new Set(all)] });
    } catch (e) {
      console.error("identify numbers", e && e.message);
      return res.status(500).json({ ok: false, error: "server" });
    }
  }
  const channel = String(b.channel || "");
  let ext = String(b.external_id || "").trim();
  if (channel === "whatsapp") ext = phone(ext);
  if (!["whatsapp", "instagram"].includes(channel) || ext.length < 4 || ext.length > 64) return res.status(400).json({ ok: false, error: "bad request" });
  const name = String(b.display_name || "").trim().slice(0, 80);
  try {
    let isNew = false, wantLink = b.new_link === true;
    let row = await q(`SELECT i.user_id, l.id AS list_id FROM identities i
      JOIN lists l ON l.owner_id = i.user_id WHERE i.channel = $1 AND i.external_id = $2
      ORDER BY l.created_at LIMIT 1`, [channel, ext]);
    if (!row.length) {
      const norm = s => (channel === "whatsapp" ? phone(s) : s);
      if (b.invite !== true && !allowlist().map(norm).includes(ext)) return res.status(200).json({ ok: false, error: "not_in_beta" });
      const u = await q(`INSERT INTO users (display_name) VALUES ($1) RETURNING id`, [name || null]);
      await q(`INSERT INTO identities (user_id, channel, external_id, verified_at) VALUES ($1, $2, $3, now())`, [u[0].id, channel, ext]);
      const l = await q(`INSERT INTO lists (owner_id, name) VALUES ($1, 'Por comer') RETURNING id`, [u[0].id]);
      await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')`, [l[0].id, u[0].id]);
      row = [{ user_id: u[0].id, list_id: l[0].id }];
      isNew = true; wantLink = true;
    }
    const { user_id } = row[0];
    // Reels land in the list the person chose in the app (profile > main list), if they can still add to it.
    const home = isNew ? [] : await q(`SELECT u.home_list_id AS id FROM users u JOIN list_members m ON m.list_id = u.home_list_id
      AND m.user_id = u.id AND m.role <> 'viewer' WHERE u.id = $1`, [user_id]).catch(() => []); // column comes with the first app call after deploy
    const list_id = home.length ? home[0].id : row[0].list_id;
    let link;
    if (wantLink) {
      await q(`UPDATE access_links SET revoked_at = now() WHERE list_id = $1 AND user_id = $2 AND role = 'edit' AND label <> 'Session' AND revoked_at IS NULL`, [row[0].list_id, user_id]);
      const t = newToken();
      await q(`INSERT INTO access_links (token_hash, list_id, user_id, role, label) VALUES ($1, $2, $3, 'edit', 'Personal link')`, [hashToken(t), row[0].list_id, user_id]);
      link = SITE + "/?k=" + t;
    }
    return res.status(200).json({ ok: true, user_id, list_id, is_new: isNew, ...(link ? { link } : {}) });
  } catch (e) {
    console.error("identify", e && e.message);
    return res.status(500).json({ ok: false, error: "server" });
  }
}
