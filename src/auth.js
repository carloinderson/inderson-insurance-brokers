import crypto from 'node:crypto';
import { pool, enabled } from './db.js';

const admins = new Set((process.env.ADMIN_EMAILS || 'info@indersoninsurancebrokers.com').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean));
const secret = process.env.APP_SECRET || 'development-only-change-me';
const hash = value => crypto.createHmac('sha256',secret).update(value).digest('hex');
const cookies = req => Object.fromEntries(String(req.headers.cookie||'').split(';').map(x=>x.trim().split('=').map(decodeURIComponent)).filter(x=>x.length===2));

export function isAdminEmail(email){return admins.has(String(email||'').trim().toLowerCase())}
export async function issueCode(email,send){
  email=String(email||'').trim().toLowerCase();if(!enabled||!isAdminEmail(email))return false;
  const code=String(crypto.randomInt(100000,1000000));
  await pool.query(`insert into login_codes(email,code_hash,expires_at,attempts) values($1,$2,now()+interval '10 minutes',0)
    on conflict(email) do update set code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0`,[email,hash(email+':'+code)]);
  await send(email,code);return true;
}
export async function verifyCode(email,code){
  email=String(email||'').trim().toLowerCase();
  const {rows}=await pool.query(`update login_codes set attempts=attempts+1 where email=$1 returning *`,[email]);const r=rows[0];
  if(!r||r.attempts>6||new Date(r.expires_at)<new Date()||!crypto.timingSafeEqual(Buffer.from(r.code_hash),Buffer.from(hash(email+':'+String(code||'')))))return null;
  await pool.query('delete from login_codes where email=$1',[email]);
  const token=crypto.randomBytes(32).toString('base64url');await pool.query(`insert into admin_sessions(token_hash,email,expires_at) values($1,$2,now()+interval '12 hours')`,[hash(token),email]);return token;
}
export async function session(req){const token=cookies(req).iib_admin;if(!token||!enabled)return null;const {rows}=await pool.query(`select email from admin_sessions where token_hash=$1 and expires_at>now()`,[hash(token)]);return rows[0]?.email||null}
export function setSession(res,token){res.setHeader('Set-Cookie',`iib_admin=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`)}
export async function logout(req,res){const token=cookies(req).iib_admin;if(token&&enabled)await pool.query('delete from admin_sessions where token_hash=$1',[hash(token)]);res.setHeader('Set-Cookie','iib_admin=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0')}
export function requireAdmin(handler){return async(req,res,next)=>{try{const email=await session(req);if(!email)return res.status(401).json({ok:false,error:'Niet aangemeld'});req.adminEmail=email;return handler(req,res,next)}catch(e){next(e)}}}
