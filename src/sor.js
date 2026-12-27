/* SOR — klantauthenticatie, werknemersregister en mutaties.
 * Twee omgevingen, elk met harde voorwaarden; zonder die voorwaarden bestaat het register niet (404):
 *  - test:      de geïsoleerde stagingdatabase, e-mail in proefmodus, uitsluitend fictieve of goedgekeurde testadressen.
 *  - productie: SOR_ENABLED=1, SOR_ORIGIN (https-adres van de website), werkende e-mail (geen proefmodus) en een database.
 *               Geen testgegevens, geen codes in de logs.
 */
import express from 'express';
import crypto from 'node:crypto';
import { isTestRecipient } from './mail-policy.js';
const STAGING_ORIGIN = 'https://iib-staging-20261226.onrender.com';
const DATABASE = 'iib_sor_staging_db_20261226';
const HOST = 'dpg-dco4fhcs728c73fvnnk0-a';
const secret = process.env.APP_SECRET || '';
const envText = k => (process.env[k] || '').trim();
const stagingOk = (() => {
  try { const u = new URL(process.env.DATABASE_URL || '');
    return process.env.SOR_STAGING_ENABLED === '1' && process.env.MAIL_DRY_RUN === '1' && u.hostname === HOST && u.pathname === '/' + DATABASE && secret.length >= 32;
  } catch { return false; }
})();
const productionOrigin = (() => {
  try { const u = new URL(envText('SOR_ORIGIN')); return u.protocol === 'https:' && u.origin !== STAGING_ORIGIN && !u.hostname.endsWith('.onrender.com') ? u.origin : ''; } catch { return ''; }
})();
const productionOk = !stagingOk && envText('SOR_ENABLED') === '1' && process.env.SOR_STAGING_ENABLED !== '1' && process.env.MAIL_DRY_RUN !== '1'
  && Boolean(envText('RESEND_API_KEY')) && Boolean(envText('DATABASE_URL')) && secret.length >= 32 && Boolean(productionOrigin);
if (envText('SOR_ENABLED') === '1' && !stagingOk && !productionOk) console.warn('LET OP: SOR_ENABLED=1, maar niet aan alle voorwaarden is voldaan (SOR_ORIGIN, e-mail, database, APP_SECRET); het SOR-register blijft uit.');
export const sorMode = stagingOk ? 'test' : productionOk ? 'productie' : '';
export const sorEnabled = Boolean(sorMode);
export const sorOrigin = stagingOk ? STAGING_ORIGIN : productionOk ? productionOrigin : '';
export const sorHost = sorOrigin ? new URL(sorOrigin).hostname : '';
const TEST = sorMode === 'test';
/* Testomgeving: fictieve adressen (.invalid) of een uitdrukkelijk goedgekeurd testadres (MAIL_TEST_RECIPIENTS). Productie: elk geldig adres. */
const isAllowedEmail = e => emailOK(e) && (!TEST || e.endsWith('.invalid') || isTestRecipient(e));
const schema = `
create table if not exists sor_policies (
 id uuid primary key, application_id uuid not null unique references applications(id),
 company text not null, email text not null, policy_number text unique, active boolean not null default false,
 updated_at timestamptz not null default now()
);
create index if not exists sor_policy_email_idx on sor_policies(email) where active;
create table if not exists sor_workers (
 id uuid primary key, policy_id uuid not null references sor_policies(id),
 data jsonb not null, active boolean not null default true, pending boolean not null default false
);
create index if not exists sor_workers_policy_idx on sor_workers(policy_id);
create table if not exists sor_codes (
 email text primary key, code_hash text not null, expires_at timestamptz not null,
 attempts integer not null default 0, issued_at timestamptz not null default now()
);
create table if not exists sor_sessions (
 token_hash text primary key, email text not null, created_at timestamptz not null default now(),
 expires_at timestamptz not null
);
create table if not exists sor_limits (
 bucket text primary key, count integer not null, expires_at timestamptz not null
);
create table if not exists sor_mutations (
 id uuid primary key, policy_id uuid not null references sor_policies(id),
 reference text not null unique, idem uuid not null, payload_hash text not null,
 payload jsonb not null, status text not null default 'nieuw',
 submitted_by text not null, submitted_at timestamptz not null default now(),
 unique(policy_id,idem)
);
create table if not exists sor_audit (
 id bigserial primary key, policy_id uuid references sor_policies(id), action text not null,
 actor text not null, mutation_id uuid references sor_mutations(id), created_at timestamptz not null default now()
);
-- Stap 6: beheerportaal, polisactivering en mutatieworkflow.
alter table sor_policies add column if not exists activated_at timestamptz;
alter table sor_policies add column if not exists activated_by text;
alter table sor_mutations add column if not exists decisions jsonb not null default '{}'::jsonb;
alter table sor_mutations add column if not exists updated_at timestamptz;
alter table sor_mutations add column if not exists handled_by text;
alter table sor_audit add column if not exists detail text;
create index if not exists sor_mutations_status_idx on sor_mutations(status);
`;
const hmac = (kind,value) => crypto.createHmac('sha256',secret).update('iib-sor:'+kind+':'+value).digest('hex');
const digest = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const text = (x,n=160) => typeof x==='string'?x.trim().slice(0,n):'';
const email = x => text(x,254).toLowerCase();
const uuid = x => typeof x==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const emailOK = x => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x);
const codeHash = (e,c) => hmac('code',e+':'+c);
const equal = (a,b) => {const a1=Buffer.from(a||''),b1=Buffer.from(b||'');return a1.length===b1.length&&crypto.timingSafeEqual(a1,b1)};
const generic = 'Als uw e-mailadres gekoppeld is aan een geactiveerde SOR-polis, ontvangt u een code per e-mail.' + (TEST ? ' In de testomgeving krijgen alleen goedgekeurde testadressen een echte e-mail; andere proefcodes staan uitsluitend in de beheerlogs.' : ' De code is 10 minuten geldig.');
const error = (status,message) => Object.assign(new Error(message),{status});
const validDate = (v,label,kind='mut') => {
 const s=typeof v==='string'?v.trim():''; const m=/^(\d{2})-(\d{2})-(\d{4})$/.exec(s)||null;
 const iso = /^\d{4}-\d{2}-\d{2}$/.test(s)?s:m?m[3]+'-'+m[2]+'-'+m[1]:'';
 const d=new Date(iso+'T00:00:00Z');
 if(!iso||Number.isNaN(+d)||d.toISOString().slice(0,10)!==iso)throw error(400,label+' is ongeldig.');
 const now=Date.now(); if(kind==='birth'?(+d>now||+d<Date.UTC(1920,0,1)):(+d>now+31*86400e3))throw error(400,label+' is ongeldig.');
 return iso.slice(8,10)+'-'+iso.slice(5,7)+'-'+iso.slice(0,4);
};
const wage=x=>{const v=text(x,40);if(!v||!/^\d+(?:[.,]\d{1,2})?$/.test(v)||!(Number(v.replace(',','.'))>0))throw error(400,'Vul een geldig positief bruto maandloon in (zonder duizendtalscheiding).');return v};
const required=(x,label,n=160)=>{const v=text(x,n);if(!v)throw error(400,label+' ontbreekt.');return v};
function worker(r,{mutation=false}={}){
 const w={naam:required(r?.naam,'Naam'),voornaam:required(r?.voornaam,'Voornaam'),geb:validDate(r?.geb,'Geboortedatum','birth'),
  g:text(r?.g,1).toUpperCase(),id:text(r?.id,40),adres:text(r?.adres,200),huisnr:text(r?.huisnr,20),functie:required(r?.functie,'Functie'),
  // Client-side classifications are only advisory and never trusted as final.
  gk:'',gk_omschrijving:'',gk_bron:'beoordelen'};
 if(!['M','V'].includes(w.g))throw error(400,'Ongeldig geslacht.');
 if(mutation){w.loon=wage(r.loon);w.indienst=validDate(r.indienst,'Datum in dienst')}
 return w;
}
const workerKey=w=>[w.naam,w.voornaam,w.geb].map(x=>String(x||'').trim().toLowerCase()).join('|');
function uniqueWorkers(items,existing=[]){
 const names=new Set(existing.map(workerKey)),ids=new Set(existing.map(x=>text(x.id,40).replace(/\s/g,'').toUpperCase()).filter(Boolean));
 for(const x of items){const key=workerKey(x),id=text(x.id,40).replace(/\s/g,'').toUpperCase();if(names.has(key)||(id&&ids.has(id)))throw error(409,'Een werknemer komt al voor op de lijst of in een ingediende aanmelding.');names.add(key);if(id)ids.add(id)}
}
export function validateSorApplication(payload, applicantEmail){
 if(!sorEnabled)return null;
 if(!payload||!Array.isArray(payload.werknemers)||payload.werknemers.length<1||payload.werknemers.length>500)throw error(400,'SOR-werknemerslijst ontbreekt of is te groot.');
 const e=email(applicantEmail);if(!emailOK(e)||e!==email(payload.bedrijf?.email))throw error(400,'Het SOR-e-mailadres komt niet overeen.');
 if(!isAllowedEmail(e))throw error(400,'Gebruik in de testomgeving uitsluitend fictieve adressen eindigend op .invalid of een goedgekeurd testadres.');
 const signer=payload.ondertekenaar;if(signer?.akkoord!==true)throw error(400,'Digitale slotverklaring ontbreekt.');
 const workers=payload.werknemers.map(x=>worker(x));uniqueWorkers(workers);
 return {company:required(payload.bedrijf?.naam,'Verzekeringnemer'),email:e,workers,signer:{naam:required(signer.naam,'Naam ondertekenaar'),functie:required(signer.functie,'Functie ondertekenaar'),akkoord:true}};
}
export async function registerPending(client,applicationId,data){
 if(!sorEnabled||!data)return;
 const p=crypto.randomUUID();
 await client.query('insert into sor_policies(id,application_id,company,email) values($1,$2,$3,$4)',[p,applicationId,data.company,data.email]);
 for(const w of data.workers)await client.query('insert into sor_workers(id,policy_id,data) values($1,$2,$3::jsonb)',[crypto.randomUUID(),p,JSON.stringify(w)]);
 await client.query("insert into sor_audit(policy_id,action,actor) values($1,'aanvraag_wacht_op_activering',$2)",[p,data.email]);
}
async function tx(pool,fn){const c=await pool.connect();try{await c.query('begin');const v=await fn(c);await c.query('commit');return v}catch(e){await c.query('rollback').catch(()=>{});throw e}finally{c.release()}}
async function seed(pool){
 if(!TEST)return; // fictieve testpolissen bestaan uitsluitend in de testomgeving
 const fixtures=[
 ['IIB-20261226-SOR900','SOR-TEST-001','Voorbeeld Handelmaatschappij N.V.','test@example.invalid'],
 ['IIB-20261226-SOR901','SOR-TEST-002','Voorbeeld Transport N.V.','test@example.invalid'],
 ['IIB-20261226-SOR902','SOR-TEST-003','Afgescheiden Testbedrijf N.V.','other@example.invalid']
 ];
 await tx(pool,async c=>{
 for(const [ref,number,company,e] of fixtures){
  const result=await c.query("insert into applications(id,reference,code,product,applicant_name,applicant_email,fields,status) values($1,$2,'SOR','SOR-arbeiderslijst',$3,$4,$5::jsonb,'afgerond') on conflict(reference) do nothing returning id",[crypto.randomUUID(),ref,company,e,JSON.stringify([['Testdoel','Technische test SOR'],['Verzekeringnemer',company],['E-mailadres',e]])]);
  if(!result.rowCount)continue;
  const id=result.rows[0].id,p=crypto.randomUUID();await c.query("insert into status_history(application_id,new_status,note,changed_by) values($1,'afgerond','Fictieve geactiveerde testpolis','staging')",[id]);
  await c.query('insert into sor_policies(id,application_id,company,email,policy_number,active) values($1,$2,$3,$4,$5,true)',[p,id,company,e,number]);
  const rows=number==='SOR-TEST-001'?[['Voorbeeld','Anand','Magazijnmedewerker','M'],['Proefdag','Shanti','Administratief medewerker','V'],['Testman','Rudi','Chauffeur','M'],['Ontwerp','Naomi','Receptioniste','V']]:[['Fictief','Werknemer '+number,'Boekhouder','M']];
  for(const [naam,voornaam,functie,g] of rows)await c.query('insert into sor_workers(id,policy_id,data) values($1,$2,$3::jsonb)',[crypto.randomUUID(),p,JSON.stringify({naam,voornaam,functie,g,geb:'01-01-1990',indienst:'01-02-2024',loon:'8000',id:'',adres:'',huisnr:''})]);
  await c.query("insert into sor_audit(policy_id,action,actor) values($1,'testpolis_geactiveerd','staging')",[p]);
 }
 });
}
let init;
export function initSor(pool){
 if(!sorEnabled||!pool)return Promise.resolve(false);
 if(!init)init=(async()=>{await pool.query(schema);await seed(pool);await pool.query("delete from sor_codes where expires_at<now()-interval '1 day'; delete from sor_sessions where expires_at<now(); delete from sor_limits where expires_at<now()");console.info('SOR ('+sorMode+'): register en dossiers gereed');return true})().catch(e=>{init=null;throw e});
 return init;
}
const eligibleSQL="select p.id,p.company,p.policy_number,p.updated_at,a.reference from sor_policies p join applications a on a.id=p.application_id where p.active and a.deleted_at is null and a.code='SOR' and lower(a.applicant_email)=p.email and p.email=$1";
async function limit(pool,key,max,seconds){
 const r=await pool.query(`insert into sor_limits(bucket,count,expires_at) values($1,1,now()+$2*interval '1 second') on conflict(bucket) do update set count=case when sor_limits.expires_at<=now() then 1 else sor_limits.count+1 end,expires_at=case when sor_limits.expires_at<=now() then excluded.expires_at else sor_limits.expires_at end returning count`,[hmac('limit',key),seconds]);return r.rows[0].count>max;
}
const cookieToken=req=>String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('iib_sor='))?.slice(8)||'';
const cookie=(res,value,age)=>res.append('Set-Cookie','iib_sor='+value+'; Path=/api/sor; HttpOnly; Secure; SameSite=Strict; Max-Age='+age);
const fail=(res,status,msg)=>res.status(status).json({ok:false,error:msg});
export function createSorRouter({pool,isReady,sendMail,from}){
 const router=express.Router();
 router.use((req,res,next)=>{res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'});
  if(!sorEnabled||req.hostname!==sorHost)return fail(res,404,'Niet beschikbaar.');
  if(req.method==='POST'&&(req.get('origin')!==sorOrigin||!req.is('application/json')))return fail(res,403,'Ongeldig verzoek.');
  if(!isReady())return fail(res,503,'Het register is tijdelijk niet bereikbaar.');
  initSor(pool).then(()=>next(),next);
 });
 router.use(express.json({limit:'512kb'}));
 router.get('/status',(_q,res)=>res.json({ok:true,register:'gereed',omgeving:sorMode,...(TEST?{mail:'proef',data:'fictief'}:{})}));
 router.post('/login/start',async(req,res)=>{
  const e=email(req.body?.email); if(!emailOK(e))return fail(res,400,'Vul een geldig e-mailadres in.');
  if(await limit(pool,'start-ip:'+req.ip,20,900))return fail(res,429,'Te veel verzoeken. Probeer later.');
  const over=await limit(pool,'start-mail:'+e,4,900);
  if(!over&&isAllowedEmail(e)&&(await pool.query(eligibleSQL,[e])).rowCount){
   const code=String(crypto.randomInt(100000,1000000)), hash=codeHash(e,code);
   const ins=await pool.query(`insert into sor_codes(email,code_hash,expires_at,attempts,issued_at) values($1,$2,now()+interval '10 minutes',0,now()) on conflict(email) do update set code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,issued_at=now() where sor_codes.issued_at<now()-interval '60 seconds' returning email`,[e,hash]);
   if(ins.rowCount){
    try {const intro=TEST?'Uw testcode is ':'Uw eenmalige inlogcode voor het SOR-mutatieformulier van Inderson Insurance Brokers N.V. is ',outro='. De code is 10 minuten geldig.'+(TEST?'':' Heeft u deze code niet aangevraagd, dan kunt u dit bericht negeren.');
     const sent=await sendMail({from,to:[e],subject:TEST?'IIB SOR — eenmalige testcode':'Uw inlogcode – SOR-mutatieformulier Inderson Insurance Brokers N.V.',text:intro+code+outro,html:'<p>'+intro+'<b>'+code+'</b>'+outro+'</p>'});
     // Een echt gemailde code (goedgekeurd testadres) komt niet in de logs; proefcodes voor fictieve adressen wel.
     if(TEST&&sent?.id==='proef')console.info('[SOR PROEFMAIL] '+e+' code '+code+' (10 min; geen echte e-mail)');
    }catch(err){await pool.query('delete from sor_codes where email=$1 and code_hash=$2',[e,hash]);console.error('SOR-inlogcode verzenden mislukt');}
   }
  }
  res.json({ok:true,message:generic});
 });
 router.post('/login/verify',async(req,res)=>{
  const e=email(req.body?.email),code=(typeof req.body?.code==='string'?req.body.code.trim():'');
  if(!emailOK(e)||!/^\d{6}$/.test(code))return fail(res,400,'Ongeldige of verlopen code.');
  if(await limit(pool,'verify-ip:'+req.ip,40,900)||await limit(pool,'verify-mail:'+e,16,900))return fail(res,429,'Te veel pogingen.');
  const token=await tx(pool,async c=>{
   const r=(await c.query('select * from sor_codes where email=$1 for update',[e])).rows[0];
   if(!r||new Date(r.expires_at)<=new Date()||r.attempts>=5)return null;
   if(!equal(codeHash(e,code),r.code_hash)){await c.query('update sor_codes set attempts=attempts+1 where email=$1',[e]);return null}
   if(!(await c.query(eligibleSQL,[e])).rowCount){await c.query('delete from sor_codes where email=$1',[e]);return null}
   await c.query('delete from sor_codes where email=$1',[e]);
   const t=crypto.randomBytes(32).toString('base64url');const previous=cookieToken(req);
   if(previous)await c.query('delete from sor_sessions where token_hash=$1',[hmac('session',previous)]);
   await c.query("insert into sor_sessions(token_hash,email,expires_at) values($1,$2,now()+interval '15 minutes')",[hmac('session',t),e]);return t;
  });
  if(!token)return fail(res,401,'Ongeldige of verlopen code.');
  cookie(res,token,28800);res.json({ok:true});
 });
 async function auth(req,res,next){
  const t=cookieToken(req);if(!/^[A-Za-z0-9_-]{43}$/.test(t))return fail(res,401,'Log opnieuw in.');
  const r=await pool.query("update sor_sessions set expires_at=least(created_at+interval '8 hours',now()+interval '15 minutes') where token_hash=$1 and expires_at>now() and created_at+interval '8 hours'>now() returning email",[hmac('session',t)]);
  if(!r.rowCount)return fail(res,401,'Log opnieuw in.');req.sorEmail=r.rows[0].email;next();
 }
 router.post('/logout',async(req,res)=>{const t=cookieToken(req);if(t)await pool.query('delete from sor_sessions where token_hash=$1',[hmac('session',t)]);cookie(res,'',0);res.json({ok:true})});
 router.get('/policies',auth,async(req,res)=>{const {rows}=await pool.query(eligibleSQL+' order by p.policy_number',[req.sorEmail]);res.json({ok:true,policies:rows})});
 const owned=async(db,e,id,lock=false)=>{if(!uuid(id))throw error(404,'Dossier niet gevonden.');const p=(await db.query(eligibleSQL+' and p.id=$2'+(lock?' for update of p':''),[e,id])).rows[0];if(!p)throw error(404,'Dossier niet gevonden.');return p};
 router.get('/policies/:id/workers',auth,async(req,res)=>{
  const p=await owned(pool,req.sorEmail,req.params.id);
  const {rows}=await pool.query('select id,data,pending from sor_workers where policy_id=$1 and active order by data->>\'naam\',data->>\'voornaam\'',[p.id]);
  res.json({ok:true,data:{klant:{bedrijf:p.company,polis:p.policy_number,bijgewerkt:new Date(p.updated_at).toLocaleDateString('nl-NL',{timeZone:'America/Paramaribo'}),reference:p.reference},werknemers:rows.map(w=>({w:w.id,n:w.data.naam,v:w.data.voornaam,b:w.data.geb,g:w.data.g,f:w.data.functie,i:w.data.indienst||'',p:w.pending})),instellingen:{maxTerug:30,vragenWa:'+597 894 4422',vragenEmail:'info@indersoninsurancebrokers.com'}}});
 });
 router.post('/policies/:id/mutations',auth,async(req,res)=>{
  if(await limit(pool,'mut:'+req.sorEmail,30,900))return fail(res,429,'Te veel verzoeken.');
  const b=req.body||{},idem=b.idempotencyKey;
  if(!uuid(idem))return fail(res,400,'Ongeldige indieningssleutel.');
  const sig=b.ondertekenaar;if(sig?.akkoord!==true)return fail(res,400,'Bevestig de slotverklaring.');
  const signer={naam:required(sig.naam,'Naam ondertekenaar'),functie:required(sig.functie,'Functie ondertekenaar'),akkoord:true};
  for(const k of ['royementen','wijzigingen','aanmeldingen'])if(!Array.isArray(b[k])||b[k].length>500)return fail(res,400,'Ongeldige mutatielijst.');
  if(!b.royementen.length&&!b.wijzigingen.length&&!b.aanmeldingen.length)return fail(res,400,'Geen mutaties.');
  const fingerprint=digest({ondertekenaar:signer,royementen:b.royementen,wijzigingen:b.wijzigingen,aanmeldingen:b.aanmeldingen});
  const result=await tx(pool,async c=>{
   const p=await owned(c,req.sorEmail,req.params.id,true);
   const prev=(await c.query('select reference,payload_hash from sor_mutations where policy_id=$1 and idem=$2',[p.id,idem])).rows[0];
   if(prev){if(prev.payload_hash!==fingerprint)throw error(409,'Deze indieningssleutel is al in gebruik.');return {reference:prev.reference,duplicate:true}}
   const {rows}=await c.query('select id,data,pending from sor_workers where policy_id=$1 and active for update',[p.id]);const workers=new Map(rows.map(w=>[w.id,w])),used=new Set();
   function getWorker(i){if(!uuid(i)||!workers.has(i))throw error(404,'Werknemer niet gevonden in deze polis.');if(used.has(i)||workers.get(i).pending)throw error(409,'Werknemer heeft al een mutatie in behandeling.');used.add(i);return workers.get(i)}
   const royementen=b.royementen.map(r=>{const w=getWorker(r?.w),datum=validDate(r.datum,'Einddatum');const reden=required(r.reden,'Reden',40);if(!['Ontslag','Eigen vertrek','Einde contract','Pensioen','Overlijden','Overig'].includes(reden))throw error(400,'Ongeldige reden.');if(reden==='Overig'&&!text(r.toel))throw error(400,'Toelichting ontbreekt.');if(w.data.indienst&&datum.split('-').reverse().join('-')<w.data.indienst.split('-').reverse().join('-'))throw error(400,'Einddatum ligt voor indiensttreding.');return {w:w.id,datum,reden,toel:text(r.toel,500),vorige:w.data}});
   const wijzigingen=b.wijzigingen.map(r=>{const w=getWorker(r?.w),functie=text(r.functie),loon=r.loon?wage(r.loon):'';if(!functie&&!loon)throw error(400,'Functie of loon ontbreekt.');if(functie&&functie.toLowerCase()===String(w.data.functie).toLowerCase())throw error(400,'Functie is niet gewijzigd.');return {w:w.id,datum:validDate(r.datum,'Ingangsdatum'),functie,loon,gk_bron:'beoordelen',vorige:w.data}});
   const aanmeldingen=b.aanmeldingen.map(x=>worker(x,{mutation:true}));
   // Alleen nog niet beoordeelde aanmeldingen tellen mee; goedgekeurde staan al op de lijst, afgewezen mogen opnieuw.
   const pending=(await c.query("select payload,decisions from sor_mutations where policy_id=$1 and status in ('nieuw','in_behandeling','deels_verwerkt')",[p.id])).rows.flatMap(r=>(r.payload.aanmeldingen||[]).filter((_,i)=>!r.decisions?.['aan:'+i]));
   uniqueWorkers(aanmeldingen,[...rows.map(w=>w.data),...pending]);
   const id=crypto.randomUUID(),ref='SOR-MUT-'+new Date().toISOString().slice(0,10).replace(/-/g,'')+'-'+id.slice(0,8).toUpperCase();
   const payload={ondertekenaar:signer,royementen,wijzigingen,aanmeldingen,verklaring:'Ik heb de slotverklaring gelezen, verklaar alle gegevens naar waarheid te hebben ingevuld en ga akkoord. Deze digitale bevestiging geldt als mijn handtekening.'};
   await c.query("insert into sor_mutations(id,policy_id,reference,idem,payload_hash,payload,submitted_by) values($1,$2,$3,$4,$5,$6::jsonb,$7)",[id,p.id,ref,idem,fingerprint,JSON.stringify(payload),req.sorEmail]);
   for(const i of used)await c.query('update sor_workers set pending=true where id=$1 and policy_id=$2',[i,p.id]);
   await c.query("insert into sor_audit(policy_id,action,actor,mutation_id) values($1,'mutatie_ingediend',$2,$3)",[p.id,req.sorEmail,id]);return {reference:ref,duplicate:false};
  });
  res.json({ok:true,...result});
 });
 router.use((e,req,res,next)=>{if(res.headersSent)return next(e);if(e.status&&e.status<500)return fail(res,e.status,e.message);console.error('SOR backend:',e.message);return fail(res,500,'Het SOR-register kon het verzoek niet verwerken.')});
 return router;
}
