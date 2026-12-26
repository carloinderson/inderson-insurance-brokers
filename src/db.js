import { createStatusStore } from './whatsapp-status-store.js';
/* Databaselaag (PostgreSQL) voor aanvragen, bijlagen, statushistorie, beheerdersessies en logboeken. */
import pg from 'pg';
import tls from 'node:tls';
import crypto from 'node:crypto';

const { Pool } = pg;

/* Render levert via de Blueprint het interne databaseadres (alleen de korte hostnaam, bv. "dpg-xxxx-a").
   Dat adres werkt alleen als webservice en database in dezelfde regio staan. Staan ze in verschillende
   regio's, dan maakt DB_HOST_SUFFIX (bv. ".oregon-postgres.render.com") er het externe, versleutelde adres van.
   Het wachtwoord blijft daarbij uitsluitend in Render staan. */
function resolveUrl() {
  const raw = (process.env.DATABASE_URL || '').trim();
  if (!raw) return { url: '', local: false };
  try {
    const u = new URL(raw);
    const suffix = (process.env.DB_HOST_SUFFIX || '').trim();
    if (suffix && !u.hostname.includes('.') && u.hostname !== 'localhost') u.hostname += suffix.startsWith('.') ? suffix : '.' + suffix;
    const stagingPrivate = process.env.SOR_STAGING_ENABLED === '1' && process.env.MAIL_DRY_RUN === '1' && u.hostname === 'dpg-dco4fhcs728c73fvnnk0-a' && u.pathname === '/iib_sor_staging_db_20261226';
    const local = stagingPrivate || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
    if (stagingPrivate) for (const k of ['sslmode','sslcert','sslkey','sslrootcert','ssl']) u.searchParams.delete(k);
    // Laat de expliciete TLS-configuratie niet door URL-opties overschrijven.
    if (!local) for (const k of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl']) u.searchParams.delete(k);
    return { url: u.toString(), local };
  } catch {
    return { url: raw, local: /localhost|127\.0\.0\.1/.test(raw) };
  }
}

const { url, local } = resolveUrl();
export const enabled = Boolean(url);
let ready = false;
export const isReady = () => ready;
let whatsappStatusStore = null;
export const getWhatsAppStatusStore = () => whatsappStatusStore;
/* DB_TLS_SERVERNAME: versleutelde verbinding met certificaatcontrole, ook via het private Render-netwerk. Het interne
   adres (bv. "dpg-xxxx-a") staat niet in het certificaat; daarom wordt het certificaat gecontroleerd tegen de hier
   opgegeven officiële Render-naam van dezelfde database. Zonder geldig certificaat komt er géén verbinding tot stand. */
const tlsName = (process.env.DB_TLS_SERVERNAME || '').trim().toLowerCase();
if (tlsName && !/^dpg-[a-z0-9]+-a\.[a-z]+-postgres\.render\.com$/.test(tlsName)) throw new Error('DB_TLS_SERVERNAME is ongeldig');
const ssl = tlsName ? { rejectUnauthorized: true, checkServerIdentity: (_host, cert) => tls.checkServerIdentity(tlsName, cert) }
  : local ? false : { rejectUnauthorized: true };
export const pool = enabled
  ? new Pool({ connectionString: url, ssl, max: 8, idleTimeoutMillis: 60000, connectionTimeoutMillis: 15000 })
  : null;
let tlsSeen = '';
export const tlsVersion = () => tlsSeen;
if (pool) pool.on('error', e => console.error('database (verbinding verbroken):', e.message));

const SCHEMA = `
  create table if not exists reference_counters (
    day date not null, code varchar(8) not null, value integer not null default 0,
    primary key(day, code)
  );
  create table if not exists applications (
    id uuid primary key, reference varchar(64) not null unique, code varchar(8) not null,
    product text not null, applicant_name text, applicant_email text, applicant_phone text,
    status varchar(32) not null default 'nieuw', fields jsonb not null, attachment_count integer not null default 0,
    whatsapp_opt_in boolean not null default false,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now()
  );
  create index if not exists applications_created_idx on applications(created_at desc);
  create index if not exists applications_status_idx on applications(status);
  alter table applications add column if not exists whatsapp_opt_in boolean not null default false;
  alter table applications add column if not exists deleted_at timestamptz;
  alter table applications add column if not exists deleted_by text;
  create table if not exists application_files (
    id uuid primary key, application_id uuid not null references applications(id) on delete cascade,
    filename text not null, mime_type text not null, byte_size integer not null, storage_path text not null,
    created_at timestamptz not null default now()
  );
  create index if not exists application_files_app_idx on application_files(application_id);
  create table if not exists status_history (
    id bigserial primary key, application_id uuid not null references applications(id) on delete cascade,
    old_status varchar(32), new_status varchar(32) not null, note text, changed_by text not null,
    created_at timestamptz not null default now()
  );
  create index if not exists status_history_app_idx on status_history(application_id);
  create table if not exists login_codes (
    email text primary key, code_hash text not null, expires_at timestamptz not null, attempts integer not null default 0
  );
  create table if not exists admin_sessions (
    token_hash text primary key, email text not null, expires_at timestamptz not null, created_at timestamptz not null default now()
  );
  create table if not exists message_log (
    id bigserial primary key, application_id uuid references applications(id) on delete set null,
    channel varchar(16) not null, recipient text not null, template text, provider_id text,
    status varchar(32) not null, error text, created_at timestamptz not null default now()
  );
  create index if not exists message_log_app_idx on message_log(application_id);
  create table if not exists audit_log (
    id bigserial primary key, admin_email text not null, action varchar(40) not null,
    application_id uuid references applications(id) on delete set null, detail text, ip text,
    created_at timestamptz not null default now()
  );
  create index if not exists audit_log_created_idx on audit_log(created_at desc);
`;

export async function migrate() {
  if (!enabled) return;
  await pool.query(SCHEMA);
  await pool.query(`delete from admin_sessions where expires_at < now(); delete from login_codes where expires_at < now() - interval '1 day'`);
  try { tlsSeen = (await pool.query('select version from pg_stat_ssl where pid=pg_backend_pid() and ssl')).rows[0]?.version || ''; } catch { tlsSeen = ''; }
  ready = true;

    try {
        whatsappStatusStore = await createStatusStore(pool);
        console.info('IIB WhatsApp status schema ready');
    } catch {
        whatsappStatusStore = null;
        console.warn('IIB WhatsApp status schema unavailable');
    }
}

/* Probeert bij het opstarten (en daarna op de achtergrond) te verbinden, zodat de website zelf bereikbaar blijft
   als de database even niet reageert. */
export async function start({ attempts = 5, delayMs = 3000 } = {}) {
  if (!enabled) return false;
  for (let i = 1; i <= attempts; i++) {
    try { await migrate(); return true; }
    catch (e) {
      console.error(`database: verbinden mislukt (poging ${i}/${attempts}): ${e.message}`);
      if (i < attempts) await new Promise(r => setTimeout(r, delayMs));
    }
  }
  const timer = setInterval(async () => {
    try { await migrate(); clearInterval(timer); console.log('database: verbinding hersteld'); }
    catch (e) { console.error('database: nog geen verbinding:', e.message); }
  }, 30000);
  timer.unref();
  return false;
}

export async function nextReference(code, timeZone = 'America/Paramaribo') {
  if (!enabled) throw new Error('DATABASE_URL ontbreekt');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const { rows } = await pool.query(
    `insert into reference_counters(day,code,value) values($1,$2,1)
     on conflict(day,code) do update set value=reference_counters.value+1 returning value`, [day, code]);
  return `IIB-${parts.year}${parts.month}${parts.day}-${code}${String(rows[0].value).padStart(3, '0')}`;
}

export async function findByReference(reference) {
  const { rows } = await pool.query(`select id from applications where reference=$1`, [reference]);
  return rows[0]?.id || null;
}

/* Slaat aanvraag, eerste statusregel en bijlagen in één transactie op.
   Geeft { id, duplicate, same }: duplicate=true als dit referentienummer al was opgeslagen; same=true als ook de
   inhoud gelijk is (dubbele klik of herhaalde verzending van dezelfde aanvraag). */
export async function createApplication(data, files = []) {
  const id = data.id || crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('begin');
    const ins = await client.query(
      `insert into applications(id,reference,code,product,applicant_name,applicant_email,applicant_phone,status,fields,attachment_count,whatsapp_opt_in)
       values($1,$2,$3,$4,$5,$6,$7,'nieuw',$8::jsonb,$9,$10) on conflict(reference) do nothing`,
      [id, data.reference, data.code, data.product, data.name || null, data.email || null, data.phone || null, JSON.stringify(data.fields), files.length, Boolean(data.whatsappOptIn)]);
    if (!ins.rowCount) {
      await client.query('rollback');
      const prev = await pool.query(`select id, fields from applications where reference=$1`, [data.reference]);
      const same = JSON.stringify(prev.rows[0]?.fields) === JSON.stringify(data.fields);
      return { id: prev.rows[0]?.id || null, duplicate: true, same };
    }
    await client.query(`insert into status_history(application_id,new_status,note,changed_by) values($1,'nieuw','Aanvraag ontvangen via de website','systeem')`, [id]);
    for (const f of files) {
      await client.query(`insert into application_files(id,application_id,filename,mime_type,byte_size,storage_path) values($1,$2,$3,$4,$5,$6)`,
        [crypto.randomUUID(), id, f.filename, f.type, f.bytes, f.path]);
    }
    if (typeof data.afterCreate === 'function') await data.afterCreate(client,id);
    await client.query('commit');
    return { id, duplicate: false };
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally { client.release(); }
}

export async function deleteApplication(id) { await pool.query(`delete from applications where id=$1`, [id]); }

function filter({ status = '', q = '', trash = false } = {}) {
  const values = [], where = [trash ? 'deleted_at is not null' : 'deleted_at is null'];
  if (status) { values.push(String(status)); where.push(`status=$${values.length}`); }
  if (q) {
    values.push(`%${String(q).replace(/[\\%_]/g, '\\$&')}%`);
    const p = `$${values.length}`;
    where.push(`(reference ilike ${p} or applicant_name ilike ${p} or applicant_email ilike ${p} or applicant_phone ilike ${p} or product ilike ${p})`);
  }
  return { values, sql: where.length ? 'where ' + where.join(' and ') : '' };
}

export async function listApplications({ status = '', q = '', limit = 100, trash = false } = {}) {
  const f = filter({ status, q, trash });
  f.values.push(Math.min(Math.max(+limit || 100, 1), 5000));
  const { rows } = await pool.query(
    `select id,reference,code,product,applicant_name,applicant_email,applicant_phone,status,attachment_count,whatsapp_opt_in,created_at,updated_at,deleted_at
     from applications ${f.sql} order by created_at desc limit $${f.values.length}`, f.values);
  return rows;
}

export async function statusCounts() {
  const { rows } = await pool.query(`select status, count(*)::int as n from applications where deleted_at is null group by status`);
  return Object.fromEntries(rows.map(r => [r.status, r.n]));
}

export async function getApplication(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  const a = await pool.query(`select * from applications where id=$1 and deleted_at is null`, [id]);
  if (!a.rows[0]) return null;
  const [h, f, m] = await Promise.all([
    pool.query(`select old_status,new_status,note,changed_by,created_at from status_history where application_id=$1 order by created_at desc, id desc`, [id]),
    pool.query(`select id,filename,mime_type,byte_size,created_at from application_files where application_id=$1 order by created_at, filename`, [id]),
    pool.query(`select channel,recipient,template,status,error,created_at from message_log where application_id=$1 order by created_at desc, id desc`, [id]),
  ]);
  return { ...a.rows[0], history: h.rows, files: f.rows, messages: m.rows };
}

export async function updateStatus(id, status, note, email) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const cur = await client.query('select status from applications where id=$1 and deleted_at is null for update', [id]);
    if (!cur.rows[0]) { await client.query('rollback'); return null; }
    await client.query(`update applications set status=$2,updated_at=now() where id=$1`, [id, status]);
    await client.query(`insert into status_history(application_id,old_status,new_status,note,changed_by) values($1,$2,$3,$4,$5)`, [id, cur.rows[0].status, status, note || null, email]);
    await client.query('commit');
    return cur.rows[0].status;
  } catch (e) { await client.query('rollback').catch(() => {}); throw e; } finally { client.release(); }
}

export async function getFile(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  const { rows } = await pool.query(`select f.*,a.reference from application_files f join applications a on a.id=f.application_id where f.id=$1 and a.deleted_at is null`, [id]);
  return rows[0] || null;
}

/* Logboeken mogen een aanvraag nooit laten mislukken: fouten worden alleen gemeld in het serverlog. */
export async function logMessage(x) {
  if (!ready) return;
  try {
    await pool.query(`insert into message_log(application_id,channel,recipient,template,provider_id,status,error) values($1,$2,$3,$4,$5,$6,$7)`,
      [x.applicationId || null, x.channel, x.recipient, x.template || null, x.providerId || null, x.status, x.error ? String(x.error).slice(0, 500) : null]);
  } catch (e) { console.error('message_log:', e.message); }
}

export async function audit(email, action, { applicationId = null, detail = null, ip = null } = {}) {
  if (!ready) return;
  try {
    await pool.query(`insert into audit_log(admin_email,action,application_id,detail,ip) values($1,$2,$3,$4,$5)`,
      [email, action, applicationId, detail ? String(detail).slice(0, 500) : null, ip]);
  } catch (e) { console.error('audit_log:', e.message); }
}

export async function listAudit(limit = 200) {
  const { rows } = await pool.query(
    `select l.admin_email,l.action,l.detail,l.created_at,a.reference from audit_log l left join applications a on a.id=l.application_id
     order by l.created_at desc, l.id desc limit $1`, [Math.min(Math.max(+limit || 200, 1), 1000)]);
  return rows;
}

/* Verplaats of herstel geselecteerde dossiers atomair, inclusief auditregistratie. */
export async function setApplicationTrash(ids, email, ip, restore = false) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const update = restore ? 'deleted_at=null,deleted_by=null' : 'deleted_at=now(),deleted_by=$2';
    const current = restore ? 'is not null' : 'is null';
    const {rows} = await client.query(`update applications set ${update} where id=any($1::uuid[]) and deleted_at ${current} returning id,reference`, restore ? [ids] : [ids,email]);
    if (rows.length !== ids.length) { await client.query('rollback'); return null; }
    for (const row of rows) await client.query('insert into audit_log(admin_email,action,application_id,detail,ip) values($1,$2,$3,$4,$5)', [email,restore?'dossier hersteld':'dossier gewist',row.id,row.reference,ip]);
    await client.query('commit');
    return rows;
  } catch(e) { await client.query('rollback').catch(()=>{}); throw e; } finally { client.release(); }
}
