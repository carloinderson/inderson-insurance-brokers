import pg from 'pg';
import crypto from 'node:crypto';

const { Pool } = pg;
const url = (process.env.DATABASE_URL || '').trim();
export const enabled = Boolean(url);
export const pool = enabled ? new Pool({ connectionString: url, ssl: url.includes('localhost') ? false : { rejectUnauthorized: false }, max: 10 }) : null;

export async function migrate() {
  if (!enabled) return;
  await pool.query(`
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
    create table if not exists application_files (
      id uuid primary key, application_id uuid not null references applications(id) on delete cascade,
      filename text not null, mime_type text not null, byte_size integer not null, storage_path text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists status_history (
      id bigserial primary key, application_id uuid not null references applications(id) on delete cascade,
      old_status varchar(32), new_status varchar(32) not null, note text, changed_by text not null,
      created_at timestamptz not null default now()
    );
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
  `);
}

export async function nextReference(code, timeZone = 'America/Paramaribo') {
  if (!enabled) throw new Error('DATABASE_URL ontbreekt');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  const compact = `${parts.year}${parts.month}${parts.day}`;
  const { rows } = await pool.query(`insert into reference_counters(day,code,value) values($1,$2,1)
    on conflict(day,code) do update set value=reference_counters.value+1 returning value`, [day, code]);
  return `IIB-${compact}-${code}${String(rows[0].value).padStart(3,'0')}`;
}

export async function createApplication(data) {
  const id = crypto.randomUUID();
  await pool.query(`insert into applications(id,reference,code,product,applicant_name,applicant_email,applicant_phone,status,fields,attachment_count,whatsapp_opt_in)
    values($1,$2,$3,$4,$5,$6,$7,'nieuw',$8::jsonb,$9,$10)`,
    [id,data.reference,data.code,data.product,data.name||null,data.email||null,data.phone||null,JSON.stringify(data.fields),data.attachmentCount||0,Boolean(data.whatsappOptIn)]);
  await pool.query(`insert into status_history(application_id,new_status,note,changed_by) values($1,'nieuw','Aanvraag ontvangen','systeem')`,[id]);
  return id;
}

export async function addFile(applicationId, file) {
  await pool.query(`insert into application_files(id,application_id,filename,mime_type,byte_size,storage_path) values($1,$2,$3,$4,$5,$6)`,
    [crypto.randomUUID(),applicationId,file.filename,file.type,file.bytes,file.path]);
}

export async function listApplications({ status='', q='', limit=100 }={}) {
  const values=[]; const where=[];
  if(status){values.push(status);where.push(`status=$${values.length}`)}
  if(q){values.push(`%${q}%`);where.push(`(reference ilike $${values.length} or applicant_name ilike $${values.length} or applicant_email ilike $${values.length} or applicant_phone ilike $${values.length} or product ilike $${values.length})`)}
  values.push(Math.min(Math.max(+limit||100,1),250));
  const {rows}=await pool.query(`select id,reference,code,product,applicant_name,applicant_email,applicant_phone,status,attachment_count,created_at,updated_at from applications ${where.length?'where '+where.join(' and '):''} order by created_at desc limit $${values.length}`,values);
  return rows;
}

export async function getApplication(id) {
  const a=await pool.query(`select * from applications where id=$1`,[id]);
  if(!a.rows[0]) return null;
  const h=await pool.query(`select old_status,new_status,note,changed_by,created_at from status_history where application_id=$1 order by created_at desc`,[id]);
  const f=await pool.query(`select id,filename,mime_type,byte_size,created_at from application_files where application_id=$1 order by created_at`,[id]);
  return {...a.rows[0],history:h.rows,files:f.rows};
}

export async function updateStatus(id,status,note,email){
  const client=await pool.connect();
  try{await client.query('begin');const cur=await client.query('select status from applications where id=$1 for update',[id]);if(!cur.rows[0])return null;
    await client.query(`update applications set status=$2,updated_at=now() where id=$1`,[id,status]);
    await client.query(`insert into status_history(application_id,old_status,new_status,note,changed_by) values($1,$2,$3,$4,$5)`,[id,cur.rows[0].status,status,note||null,email]);
    await client.query('commit');return cur.rows[0].status;
  }catch(e){await client.query('rollback');throw e}finally{client.release()}
}

export async function getFile(id){const {rows}=await pool.query(`select f.*,a.reference from application_files f join applications a on a.id=f.application_id where f.id=$1`,[id]);return rows[0]||null}
export async function logMessage(x){if(enabled)await pool.query(`insert into message_log(application_id,channel,recipient,template,provider_id,status,error) values($1,$2,$3,$4,$5,$6,$7)`,[x.applicationId||null,x.channel,x.recipient,x.template||null,x.providerId||null,x.status,x.error||null])}
