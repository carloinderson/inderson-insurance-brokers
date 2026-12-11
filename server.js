/* Inderson Insurance Brokers N.V. – website en verzendserver
   - serveert de website (index.html, assets/, formulieren/)
   - POST /api/referentie  geeft een uniek referentienummer (doorlopende dagtelling per formulier)
   - POST /api/aanvraag    mailt een aanvraag (met bijlagen) naar het kantoor en een kopie naar de klant
   E-mail gaat via Resend (https://resend.com). Instellingen: zie .env.example en VERZENDING.md. */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './src/db.js';
import { issueCode, verifyCode, setSession, logout, requireAdmin } from './src/auth.js';
import { configured as whatsappConfigured, sendTemplate, normalizePhone } from './src/whatsapp.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const env = (k, d = '') => (process.env[k] ?? d).trim();
const list = s => s.split(',').map(x => x.trim()).filter(Boolean);

const CFG = {
  port: +env('PORT', '3000'),
  resendKey: env('RESEND_API_KEY'),
  resendUrl: env('RESEND_API_URL', 'https://api.resend.com/emails'),
  from: env('MAIL_FROM', 'Inderson Insurance Brokers N.V. <aanvragen@indersoninsurancebrokers.com>'),
  to: list(env('MAIL_TO', 'info@indersoninsurancebrokers.com')),
  cc: list(env('MAIL_CC', 'info@inderson.sr')),
  dryRun: env('MAIL_DRY_RUN') === '1',
  dataDir: path.resolve(ROOT, env('DATA_DIR', 'data')),
  timeZone: env('TZ_KANTOOR', 'America/Paramaribo'),
  /* 'teller' = doorlopend per dag (vraagt een vaste schijf); 'tijd' = op tijdstip (voor het gratis abonnement zonder schijf) */
  refMode: env('REF_MODE', 'teller') === 'tijd' ? 'tijd' : 'teller',
};

const FORMS = {
  ZKV: 'Ziektekostenverzekering', RV: 'Reisverzekering', BRA: 'Brandverzekering', CAR: 'Construction All Risk',
  WAM: 'WAM-verzekering', SOR: 'SOR-arbeiderslijst', CON: 'Contactverzoek',
};
const OFFICE = new Set([...CFG.to, ...CFG.cc].map(a => a.toLowerCase()));
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;
const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const ATTACH_TYPES = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif|gif))$/;

fs.mkdirSync(CFG.dataDir, { recursive: true });
if (!CFG.resendKey && !CFG.dryRun) console.warn('LET OP: RESEND_API_KEY ontbreekt; aanvragen kunnen niet worden gemaild.');

/* ---------- referentienummers ---------- */
const COUNTER_FILE = path.join(CFG.dataDir, 'teller.json');
let counter = {};
try { counter = JSON.parse(fs.readFileSync(COUNTER_FILE, 'utf8')); } catch { counter = {}; }
function nowParts() {
  return Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: CFG.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
}
function today() { const p = nowParts(); return `${p.year}${p.month}${p.day}`; }
const recentRefs = new Map(); /* tijd-modus: voorkomt twee gelijke nummers in dezelfde seconde */
async function nextRef(code) {
  if (db.enabled) return db.nextReference(code, CFG.timeZone);
  if (CFG.refMode === 'tijd') {
    const p = nowParts();
    const base = `IIB-${p.year}${p.month}${p.day}-${code}-${p.hour}${p.minute}${p.second}`;
    const k = (recentRefs.get(base) || 0) + 1;
    recentRefs.set(base, k);
    if (recentRefs.size > 500) recentRefs.delete(recentRefs.keys().next().value);
    return k === 1 ? base : `${base}-${k}`;
  }
  const d = today();
  if (counter.d !== d) counter = { d, n: {} };
  const n = (counter.n[code] || 0) + 1;
  counter.n[code] = n;
  const tmp = COUNTER_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(counter));
  fs.renameSync(tmp, COUNTER_FILE);
  return `IIB-${d}-${code}${String(n).padStart(2, '0')}`;
}

/* ---------- eenvoudige bescherming tegen misbruik ---------- */
const hits = new Map();
function limited(ip, key, max, windowMs) {
  const k = key + '|' + ip, now = Date.now();
  const arr = (hits.get(k) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(k, arr);
  return arr.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some(t => now - t < 3600e3)) hits.delete(k); }, 600e3).unref();

/* ---------- e-mail ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const oneLine = (s, max) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);

function renderMail({ title, intro, fields, attachments }) {
  const rows = fields.map(([k, v]) => `<tr><th style="text-align:left;vertical-align:top;padding:6px 10px;border-bottom:1px solid #d6e0ea;background:#f5f8fb;width:38%;font-weight:600">${esc(k)}</th><td style="padding:6px 10px;border-bottom:1px solid #d6e0ea;white-space:pre-wrap">${esc(v)}</td></tr>`).join('');
  const att = attachments.length ? `<p style="margin:16px 0 0"><b>Bijlagen:</b> ${attachments.map(a => esc(a.filename)).join(', ')}</p>` : '';
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#EEF3F8;font:15px/1.5 Arial,sans-serif;color:#0d1b2a">
<div style="max-width:760px;margin:0 auto;background:#fff;border:1px solid #d6e0ea;border-radius:12px;padding:24px">
<h1 style="margin:0 0 8px;font-size:20px;color:#012A4F">${esc(title)}</h1>
${intro ? `<p style="margin:0 0 16px">${esc(intro)}</p>` : ''}
<table style="border-collapse:collapse;width:100%;font-size:14px">${rows}</table>${att}
<p style="margin:20px 0 0;font-size:12px;color:#4a5a6b">Inderson Insurance Brokers N.V. · Bindastraat no. 68, Paramaribo · WhatsApp (+597) 89 444 22 · info@indersoninsurancebrokers.com</p>
</div></body></html>`;
  const text = [title, intro, '', ...fields.map(([k, v]) => `${k}: ${v}`), attachments.length ? `\nBijlagen: ${attachments.map(a => a.filename).join(', ')}` : ''].filter(x => x !== undefined).join('\n');
  return { html, text };
}

async function sendMail(msg) {
  if (CFG.dryRun) {
    const dir = path.join(CFG.dataDir, 'outbox'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);
    fs.writeFileSync(f, JSON.stringify({ ...msg, attachments: (msg.attachments || []).map(a => ({ filename: a.filename, bytes: Buffer.from(a.content, 'base64').length })) }, null, 1));
    fs.writeFileSync(f.replace(/\.json$/, '.html'), msg.html);
    console.log('[proef] e-mail opgeslagen:', path.basename(f), '→', msg.to.join(', '));
    return { id: 'proef' };
  }
  if (!CFG.resendKey) throw new Error('RESEND_API_KEY ontbreekt');
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(CFG.resendUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${CFG.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(msg),
      signal: AbortSignal.timeout(30000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) return j;
    if (attempt < 3 && (r.status === 429 || r.status >= 500)) { await new Promise(s => setTimeout(s, 800 * attempt)); continue; }
    throw new Error(`Resend ${r.status}: ${j.message || j.name || 'onbekende fout'}`);
  }
}

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  next();
});

app.get('/api/status', (req, res) => res.json({ ok: true, mail: CFG.dryRun ? 'proef' : (CFG.resendKey ? 'resend' : 'niet ingesteld') }));

app.post('/api/referentie', express.json({ limit: '2kb' }), async (req, res) => {
  if (limited(req.ip, 'ref', 40, 600e3)) return res.status(429).json({ ok: false, error: 'Te veel verzoeken. Probeer het over enkele minuten opnieuw.' });
  const code = String(req.body?.code || '');
  if (!FORMS[code]) return res.status(400).json({ ok: false, error: 'Onbekend formulier.' });
  try { res.json({ ok: true, ref: await nextRef(code) }); }
  catch (e) { console.error('referentie', e); res.status(500).json({ ok: false, error: 'Referentienummer kon niet worden gemaakt.' }); }
});

app.post('/api/aanvraag', express.json({ limit: '16mb' }), async (req, res) => {
  const fail = (status, error) => res.status(status).json({ ok: false, error });
  if (limited(req.ip, 'send', 12, 600e3)) return fail(429, 'Te veel aanvragen achter elkaar. Probeer het over enkele minuten opnieuw.');
  const b = req.body || {};
  const code = String(b.code || '');
  if (!FORMS[code]) return fail(400, 'Onbekend formulier.');
  if (b.honey) return res.json({ ok: true, ref: '' }); /* spam-robot: stil negeren */

  let ref = oneLine(b.ref, 40);
  if (ref && !/^(IIB-\d{8}-[A-Z]{2,4}(\d{2,4}|-\d{6}(-\d{1,2})?)|SOR-\d{6}-\d{6})$/.test(ref)) return fail(400, 'Ongeldig referentienummer.');

  if (!Array.isArray(b.fields) || !b.fields.length || b.fields.length > 800) return fail(400, 'De aanvraag bevat geen gegevens.');
  const fields = b.fields.map(f => [oneLine(Array.isArray(f) ? f[0] : '', 200), String(Array.isArray(f) ? f[1] ?? '' : '').slice(0, 8000)]).filter(f => f[0]);

  const attachments = [];
  let total = 0;
  for (const a of (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 8)) {
    const type = String(a?.type || '').toLowerCase();
    if (!ATTACH_TYPES.test(type)) return fail(400, 'Bijlagen moeten een foto of PDF zijn.');
    const content = String(a?.content || '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return fail(400, 'Een bijlage is beschadigd.');
    total += Math.floor(content.length * 3 / 4);
    const filename = oneLine(a.filename, 120).replace(/[\\/:*?"<>|]/g, '_') || 'bijlage';
    attachments.push({ filename, content, type });
  }
  if (total > MAX_ATTACH_BYTES) return fail(413, 'De bijlagen zijn samen groter dan 10 MB. Kies kleinere bestanden.');

  if (!ref) ref = await nextRef(code); /* pas na alle controles, zodat afgewezen verzoeken geen nummer verbruiken */
  const replyTo = EMAIL_RE.test(String(b.replyTo || '').trim()) ? String(b.replyTo).trim() : '';
  const copyTo = [...new Set((Array.isArray(b.copyTo) ? b.copyTo : []).map(x => String(x).trim()).filter(x => EMAIL_RE.test(x) && !OFFICE.has(x.toLowerCase())))].slice(0, 6);
  const subject = oneLine(b.subject, 200) || `${FORMS[code]} ${ref}`;
  const fieldValue = re => fields.find(([k]) => re.test(k))?.[1] || '';
  const applicant = {
    name: fieldValue(/^(naam|naam en voornamen|naam aanvrager|verzekeringnemer)/i),
    email: replyTo || fieldValue(/e-?mail/i),
    phone: normalizePhone(fieldValue(/(whatsapp|telefoon|mobiel)/i)),
  };
  let applicationId = null;
  if (db.enabled) {
    try {
      applicationId = await db.createApplication({ reference:ref, code, product:FORMS[code], ...applicant, fields, attachmentCount:attachments.length, whatsappOptIn:b.whatsappOptIn===true });
      const uploadDir = path.join(CFG.dataDir, 'uploads', applicationId); fs.mkdirSync(uploadDir, { recursive:true });
      for (const [i,a] of attachments.entries()) {
        const storageName = `${String(i+1).padStart(2,'0')}-${a.filename}`;
        const storagePath = path.join(uploadDir, storageName); const bytes = Buffer.from(a.content,'base64');
        fs.writeFileSync(storagePath, bytes, { mode:0o600 });
        await db.addFile(applicationId,{filename:a.filename,type:a.contentType||a.type||'application/octet-stream',bytes:bytes.length,path:storagePath});
      }
    } catch(e) { console.error('database',e); return fail(503,'De aanvraag kon niet veilig worden opgeslagen. Probeer het opnieuw.'); }
  }

  const office = renderMail({ title: subject, intro: `Nieuwe ${code === 'CON' ? 'contactaanvraag' : 'aanvraag'} via de website (${FORMS[code]}).`, fields, attachments });
  try {
    await sendMail({ from: CFG.from, to: CFG.to, cc: CFG.cc.length ? CFG.cc : undefined, reply_to: replyTo || undefined, subject, html: office.html, text: office.text, attachments:attachments.map(({filename,content})=>({filename,content})) });
  } catch (e) {
    console.error(`verzenden ${ref} mislukt:`, e.message);
    return fail(502, 'De aanvraag kon niet worden verzonden. Probeer het opnieuw.');
  }
  console.log(`aanvraag ${ref} (${code}) verzonden, ${attachments.length} bijlage(n), kopie aan ${copyTo.length} adres(sen)`);

  if (copyTo.length) {
    const copy = renderMail({
      title: `Kopie van uw aanvraag ${ref}`,
      intro: 'Hartelijk dank. Wij hebben uw aanvraag in goede orde ontvangen en nemen spoedig contact met u op. Hieronder vindt u een kopie van de gegevens die u heeft ingediend.',
      fields, attachments,
    });
    sendMail({ from: CFG.from, to: copyTo, reply_to: CFG.to[0], subject: `Kopie van uw aanvraag ${ref} – Inderson Insurance Brokers N.V.`, html: copy.html, text: copy.text, attachments:attachments.map(({filename,content})=>({filename,content})) })
      .catch(e => console.error(`kopie ${ref} mislukt:`, e.message));
  }
  if (applicationId && b.whatsappOptIn === true && applicant.phone) {
    sendTemplate({applicationId,to:applicant.phone,template:env('WHATSAPP_TEMPLATE_RECEIVED','aanvraag_ontvangen'),parameters:[applicant.name||'klant',ref,FORMS[code]]})
      .catch(e=>console.error(`WhatsApp ${ref} mislukt:`,e.message));
  }
  res.json({ ok: true, ref });
});

/* ---------- afgeschermd beheerportaal ---------- */
app.post('/api/admin/login/start', express.json({limit:'2kb'}), async(req,res,next)=>{try{
  const email=String(req.body?.email||'').trim().toLowerCase();
  await issueCode(email,async(to,code)=>{const m=renderMail({title:'Uw beveiligingscode',intro:`Uw code is ${code}. De code is 10 minuten geldig.`,fields:[['Code',code],['Aanmelding','Inderson beheerportaal']],attachments:[]});await sendMail({from:CFG.from,to:[to],subject:'Beveiligingscode Inderson beheerportaal',html:m.html,text:m.text})});
  res.json({ok:true});
}catch(e){next(e)}});
app.post('/api/admin/login/verify', express.json({limit:'2kb'}), async(req,res,next)=>{try{const token=await verifyCode(req.body?.email,req.body?.code);if(!token)return res.status(401).json({ok:false,error:'Code is ongeldig of verlopen.'});setSession(res,token);res.json({ok:true})}catch(e){next(e)}});
app.post('/api/admin/logout', requireAdmin(async(req,res)=>{await logout(req,res);res.json({ok:true})}));
app.get('/api/admin/me', requireAdmin(async(req,res)=>res.json({ok:true,email:req.adminEmail,whatsapp:whatsappConfigured()})));
app.get('/api/admin/applications', requireAdmin(async(req,res)=>res.json({ok:true,items:await db.listApplications({status:req.query.status,q:req.query.q,limit:req.query.limit})})));
app.get('/api/admin/applications/:id', requireAdmin(async(req,res)=>{const item=await db.getApplication(req.params.id);if(!item)return res.status(404).json({ok:false,error:'Dossier niet gevonden'});res.json({ok:true,item})}));
app.post('/api/admin/applications/:id/status', express.json({limit:'8kb'}), requireAdmin(async(req,res)=>{
  const allowed=new Set(['nieuw','in_behandeling','wacht_op_klant','doorgestuurd','afgerond','afgewezen']);const status=String(req.body?.status||'');if(!allowed.has(status))return res.status(400).json({ok:false,error:'Ongeldige status'});
  const item=await db.getApplication(req.params.id);if(!item)return res.status(404).json({ok:false,error:'Dossier niet gevonden'});
  await db.updateStatus(item.id,status,oneLine(req.body?.note,2000),req.adminEmail);
  const labels={nieuw:'Nieuw',in_behandeling:'In behandeling',wacht_op_klant:'Aanvullende informatie nodig',doorgestuurd:'Doorgestuurd naar verzekeraar',afgerond:'Afgerond',afgewezen:'Afgewezen'};
  if(req.body?.notify===true){
    if(item.applicant_email){const m=renderMail({title:`Statusupdate ${item.reference}`,intro:`De status van uw aanvraag is gewijzigd naar: ${labels[status]}.`,fields:[['Referentienummer',item.reference],['Status',labels[status]],['Toelichting',oneLine(req.body?.note,2000)||'—']],attachments:[]});sendMail({from:CFG.from,to:[item.applicant_email],reply_to:CFG.to[0],subject:`Statusupdate ${item.reference}`,html:m.html,text:m.text}).catch(e=>console.error(e))}
    if(item.whatsapp_opt_in&&item.applicant_phone)sendTemplate({applicationId:item.id,to:item.applicant_phone,template:env('WHATSAPP_TEMPLATE_STATUS','aanvraag_status'),parameters:[item.reference,labels[status]]}).catch(e=>console.error(e));
  }
  res.json({ok:true});
}));
app.get('/api/admin/files/:id', requireAdmin(async(req,res)=>{const file=await db.getFile(req.params.id);if(!file||!fs.existsSync(file.storage_path))return res.status(404).type('text').send('Bestand niet gevonden');res.type(file.mime_type);res.setHeader('Content-Disposition',`attachment; filename="${file.filename.replace(/["\r\n]/g,'_')}"`);res.sendFile(file.storage_path)}));
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Niet gevonden.' }));

/* alleen de website zelf is openbaar; serverbestanden en data niet */
const stat = dir => express.static(path.join(ROOT, dir), { extensions: ['html'], maxAge: '1h' });
app.use('/assets', stat('assets'));
app.use('/formulieren', stat('formulieren'));
app.use('/beheer', express.static(path.join(ROOT,'beheer'),{extensions:['html'],maxAge:'5m'}));
app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/bedankt.html', (req, res) => res.sendFile(path.join(ROOT, 'bedankt.html')));
app.use((req, res) => res.status(404).type('text').send('Niet gevonden'));
app.use((err,req,res,next)=>{console.error('serverfout',err);if(res.headersSent)return next(err);if(req.path.startsWith('/api/'))return res.status(500).json({ok:false,error:'Er is een serverfout opgetreden.'});res.status(500).type('text').send('Er is een serverfout opgetreden.')});

await db.migrate();
app.listen(CFG.port, () => console.log(`Inderson-website draait op poort ${CFG.port} (database: ${db.enabled?'PostgreSQL':'uit'}, e-mail: ${CFG.dryRun ? 'proefmodus' : CFG.resendKey ? 'Resend' : 'NIET INGESTELD'}, WhatsApp: ${whatsappConfigured()?'aan':'uit'})`));
