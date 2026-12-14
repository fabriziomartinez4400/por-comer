// Sign in with a WhatsApp number. The app asks for a 6-digit code ("start"), Lola's WhatsApp line sends it
// (n8n webhook SEND_CODE_URL or the default below, Bearer INGEST_SECRET), and "verify" turns a right code into a session: an
// access link labelled 'Session' that the app keeps in localStorage, so the person stays signed in on that
// device until they sign out ("logout" revokes it). New numbers get an account only if they are in BETA_ALLOWLIST.
// POST JSON or form field payload = JSON:
//   { action: "start", phone, lang? }            -> { ok, known }            errors: phone, not_in_beta, wait, send
//   { action: "verify", phone, code, name?, lang? } -> { ok, k, is_new, lang }  errors: code, expired, name
//   { action: "logout", k }                       -> { ok }
import { randomInt } from "node:crypto";
import { MIGRATIONS } from "./_lib/schema.js";
import { q, hashToken, newToken, cleanKey } from "./_lib/core.js";

const CODE_MINUTES = 10, MAX_TRIES = 5, MAX_CODES_PER_HOUR = 5;

let migrated = null;
const migrate = () => (migrated ||= (async () => { for (const m of MIGRATIONS) await q(m); })().catch(e => { migrated = null; throw e; }));

function parse(req) {
  let b = req.body || {};
  if (typeof b === "string") { try { b = Object.fromEntries(new URLSearchParams(b)); } catch (e) { b = {}; } }
  if (typeof b.payload === "string") { try { return JSON.parse(b.payload); } catch (e) { return {}; } }
  return b && typeof b === "object" ? b : {};
}

// "+51 987 654 321" -> "+51987654321". Needs the country code; 8 to 15 digits as in E.164.
export function normPhone(v) {
  const d = String(v || "").replace(/[^\d+]/g, "");
  if (!d.startsWith("+")) return "";
  const n = d.slice(1).replace(/\D/g, "");
  return n.length >= 8 && n.length <= 15 ? "+" + n : "";
}
const codeHash = (phone, code) => hashToken(phone + ":" + code + ":" + (process.env.INGEST_SECRET || ""));
const allowed = phone => String(process.env.BETA_ALLOWLIST || "").split(",")
  .map(s => "+" + s.replace(/\D/g, "")).includes(phone);

// Fabrizio's own number signs in to the original list (made by /api/admin/setup), which has no WhatsApp identity yet.
const OWNER_PHONE = normPhone(process.env.OWNER_PHONE || "+51931097871");
async function linkOwner(phone) {
  if (phone !== OWNER_PHONE) return;
  await q(`INSERT INTO identities (user_id, channel, external_id, verified_at)
    SELECT l.owner_id, 'whatsapp', $1, now() FROM access_links a JOIN lists l ON l.id = a.list_id
    WHERE a.label = 'Legacy edit link' ORDER BY a.created_at LIMIT 1
    ON CONFLICT (channel, external_id) DO NOTHING`, [phone]);
}

async function findUser(phone) {
  if (phone === OWNER_PHONE) await linkOwner(phone);
  const r = await q(`SELECT i.user_id, u.display_name, l.id AS list_id FROM identities i JOIN users u ON u.id = i.user_id
    JOIN lists l ON l.owner_id = i.user_id WHERE i.channel = 'whatsapp' AND i.external_id = $1
    ORDER BY l.created_at LIMIT 1`, [phone]);
  return r[0] || null;
}

async function sendCode(phone, code, lang) {
  const url = process.env.SEND_CODE_URL || "https://n8n.flowtiva.co.uk/webhook/porcomer-codigo";
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + (process.env.INGEST_SECRET || "") },
    body: JSON.stringify({ number: phone.slice(1), code, lang }),
    signal: AbortSignal.timeout(15000)
  });
  if (!r.ok) throw new Error("send code " + r.status);
}

const ok = (res, x) => res.status(200).json({ ok: true, ...x });
const no = (res, error) => res.status(200).json({ ok: false, error });

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "method" });
  const b = parse(req);
  const lang = b.lang === "en" ? "en" : "es";
  try {
    await migrate();

    if (b.action === "logout") {
      const k = cleanKey(b.k);
      if (k.length >= 12) await q(`UPDATE access_links SET revoked_at = now() WHERE token_hash = $1 AND label = 'Session' AND revoked_at IS NULL`, [hashToken(k)]);
      return ok(res, {});
    }

    const phone = normPhone(b.phone);
    if (!phone) return no(res, "phone");

    if (b.action === "start") {
      const user = await findUser(phone);
      if (!user && !allowed(phone)) return no(res, "not_in_beta");
      const recent = await q(`SELECT count(*)::int AS n FROM login_codes WHERE phone = $1 AND created_at > now() - interval '1 hour'`, [phone]);
      if (recent[0].n >= MAX_CODES_PER_HOUR) return no(res, "wait");
      const code = String(randomInt(0, 1000000)).padStart(6, "0");
      await q(`UPDATE login_codes SET used_at = now() WHERE phone = $1 AND used_at IS NULL`, [phone]); // only the newest code works
      await q(`INSERT INTO login_codes (phone, code_hash, expires_at) VALUES ($1, $2, now() + interval '${CODE_MINUTES} minutes')`, [phone, codeHash(phone, code)]);
      try { await sendCode(phone, code, lang); } catch (e) { console.error("auth send", e && e.message); return no(res, "send"); }
      return ok(res, { known: !!user });
    }

    if (b.action === "verify") {
      const code = String(b.code || "").replace(/\D/g, "");
      const row = (await q(`SELECT id, code_hash, attempts, expires_at < now() AS expired FROM login_codes
        WHERE phone = $1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`, [phone]))[0];
      if (!row || row.expired || row.attempts >= MAX_TRIES) return no(res, "expired");
      if (code.length !== 6 || codeHash(phone, code) !== row.code_hash) {
        await q(`UPDATE login_codes SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
        return no(res, row.attempts + 1 >= MAX_TRIES ? "expired" : "code");
      }
      let user = await findUser(phone), isNew = false;
      if (!user) {
        if (!allowed(phone)) return no(res, "not_in_beta");
        const who = String(b.name || "").replace(/\s+/g, " ").trim().slice(0, 40);
        if (!who) return no(res, "name");
        const u = await q(`INSERT INTO users (display_name) VALUES ($1) RETURNING id`, [who]);
        await q(`INSERT INTO identities (user_id, channel, external_id, verified_at) VALUES ($1, 'whatsapp', $2, now())
          ON CONFLICT (channel, external_id) DO NOTHING`, [u[0].id, phone]);
        const l = await q(`INSERT INTO lists (owner_id, name) VALUES ($1, $2) RETURNING id`, [u[0].id, lang === "en" ? "My list" : "Por comer"]);
        await q(`INSERT INTO list_members (list_id, user_id, role) VALUES ($1, $2, 'owner')`, [l[0].id, u[0].id]);
        user = { user_id: u[0].id, list_id: l[0].id };
        isNew = true;
      }
      await q(`UPDATE login_codes SET used_at = now() WHERE id = $1`, [row.id]);
      await q(`UPDATE identities SET verified_at = now() WHERE channel = 'whatsapp' AND external_id = $1`, [phone]);
      const k = newToken();
      await q(`INSERT INTO access_links (token_hash, list_id, user_id, role, lang, label) VALUES ($1, $2, $3, 'edit', $4, 'Session')`,
        [hashToken(k), user.list_id, user.user_id, lang]);
      return ok(res, { k, is_new: isNew, lang });
    }

    return no(res, "action");
  } catch (e) {
    console.error("auth", e && e.message);
    return res.status(500).json({ ok: false, error: "server" });
  }
}
