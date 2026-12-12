/* Aanmelding voor het beheerportaal: eenmalige zescijferige code per e-mail, daarna een sessiecookie van 12 uur. */
import crypto from 'node:crypto';
import { pool, isReady } from './db.js';

const admins = new Set((process.env.ADMIN_EMAILS || 'info@indersoninsurancebrokers.com').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
const secret = process.env.APP_SECRET || 'development-only-change-me';
const hash = value => crypto.createHmac('sha256', secret).update(value).digest('hex');
const SECURE = process.env.COOKIE_INSECURE === '1' ? '' : ' Secure;'; /* alleen voor lokaal testen zonder https */

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ongeldige cookie negeren */ }
  }
  return out;
}

export const adminList = () => [...admins];
export function isAdminEmail(email) { return admins.has(String(email || '').trim().toLowerCase()); }

/* Maakt een code aan en laat `send` die afleveren. Geeft false als het adres geen beheerder is. */
export async function issueCode(email, send) {
  email = String(email || '').trim().toLowerCase();
  if (!isReady() || !isAdminEmail(email)) return false;
  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query(
    `insert into login_codes(email,code_hash,expires_at,attempts) values($1,$2,now()+interval '10 minutes',0)
     on conflict(email) do update set code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0`, [email, hash(email + ':' + code)]);
  await send(email, code);
  return true;
}

export async function verifyCode(email, code) {
  email = String(email || '').trim().toLowerCase();
  code = String(code || '').replace(/\D/g, '');
  if (!isReady() || !isAdminEmail(email) || code.length !== 6) return null;
  const { rows } = await pool.query(`update login_codes set attempts=attempts+1 where email=$1 returning *`, [email]);
  const r = rows[0];
  if (!r || r.attempts > 6 || new Date(r.expires_at) < new Date()) return null;
  const given = Buffer.from(hash(email + ':' + code)), stored = Buffer.from(r.code_hash);
  if (given.length !== stored.length || !crypto.timingSafeEqual(given, stored)) return null;
  await pool.query('delete from login_codes where email=$1', [email]);
  const token = crypto.randomBytes(32).toString('base64url');
  await pool.query(`insert into admin_sessions(token_hash,email,expires_at) values($1,$2,now()+interval '12 hours')`, [hash(token), email]);
  return token;
}

export async function session(req) {
  const token = cookies(req).iib_admin;
  if (!token || !isReady()) return null;
  const { rows } = await pool.query(`select email from admin_sessions where token_hash=$1 and expires_at>now()`, [hash(token)]);
  const email = rows[0]?.email || null;
  return email && isAdminEmail(email) ? email : null; /* een verwijderde beheerder verliest direct de toegang */
}

export function setSession(res, token) {
  res.setHeader('Set-Cookie', `iib_admin=${encodeURIComponent(token)}; Path=/; HttpOnly;${SECURE} SameSite=Strict; Max-Age=43200`);
}

export async function logout(req, res) {
  const token = cookies(req).iib_admin;
  if (token && isReady()) await pool.query('delete from admin_sessions where token_hash=$1', [hash(token)]);
  res.setHeader('Set-Cookie', `iib_admin=; Path=/; HttpOnly;${SECURE} SameSite=Strict; Max-Age=0`);
}

export function requireAdmin(handler) {
  return async (req, res, next) => {
    try {
      const email = await session(req);
      if (!email) return res.status(401).json({ ok: false, error: 'Niet aangemeld' });
      req.adminEmail = email;
      return await handler(req, res, next);
    } catch (e) { next(e); }
  };
}
