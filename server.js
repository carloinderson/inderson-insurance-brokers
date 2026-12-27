/* Inderson Insurance Brokers N.V. – website, aanvraagdatabase en beheerportaal
   - serveert de website (index.html, assets/, formulieren/) en het beheerportaal (/beheer/)
   - POST /api/referentie  geeft een uniek referentienummer (doorlopende dagtelling per formulier)
   - POST /api/aanvraag    slaat een aanvraag (met bijlagen) op in PostgreSQL en mailt daarna kantoor en klant
   - /api/admin/...        afgeschermd beheer: aanvragen zoeken, bekijken, status wijzigen, exporteren
   E-mail gaat via Resend (https://resend.com), WhatsApp via de Meta Cloud API. Instellingen: zie .env.example en VERZENDING.md. */
import express from 'express';
import { createWhatsAppWebhookRouter } from './src/whatsapp-webhook.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as db from './src/db.js';
import { createSorRouter, initSor, registerPending, validateSorApplication, sorEnabled, sorMode, sorHost } from './src/sor.js';
import { createSorAdminRouter } from './src/sor-admin.js';
import { realDelivery, testRecipients } from './src/mail-policy.js';
import { issueCode, verifyCode, setSession, logout, requireAdmin, adminList, roleFor } from './src/auth.js';
import { configured as whatsappConfigured, sendTemplate, normalizePhone } from './src/whatsapp.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const env = (k, d = '') => (process.env[k] ?? d).trim();
const list = s => s.split(',').map(x => x.trim()).filter(Boolean);

const CFG = {
  port: +env('PORT', '3000'),
  resendKey: env('RESEND_API_KEY'),
  resendUrl: env('RESEND_API_URL', 'https://api.resend.com/emails'),
  from: env('MAIL_FROM', 'Inderson Insurance Brokers N.V. <aanvragen@inderson.digital>'),
  to: list(env('MAIL_TO', 'info@indersoninsurancebrokers.com')),
  cc: [], // Geen automatische kopie aan andere adressen.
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
const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/;
const MAX_ATTACH_BYTES = 10 * 1024 * 1024;
const ATTACH_TYPES = /^(application\/pdf|image\/(jpeg|png|webp|heic|heif|gif))$/;

fs.mkdirSync(CFG.dataDir, { recursive: true });
const mailConfigured = () => Boolean(CFG.resendKey) && !CFG.dryRun;
/* Proefmodus met goedgekeurde testadressen: alleen die adressen krijgen echte e-mail (zie src/mail-policy.js). */
const deliversFor = msg => realDelivery({ dryRun: CFG.dryRun, key: CFG.resendKey }, msg);
const testMail = () => CFG.dryRun && Boolean(CFG.resendKey) && testRecipients.size > 0;
if (!mailConfigured()) console.warn('LET OP: RESEND_API_KEY ontbreekt; aanvragen worden wel opgeslagen maar niet gemaild.');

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
  if (CFG.dryRun && !deliversFor(msg)) {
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

/* E-mail met logboek. Een mislukte e-mail laat een al opgeslagen aanvraag nooit mislukken;
   het resultaat is per dossier zichtbaar in het beheerportaal. */
async function mailLogged(applicationId, kind, msg) {
  const recipient = msg.to.join(', ');
  if (!mailConfigured() && !deliversFor(msg)) {
    await db.logMessage({ applicationId, channel: 'email', recipient, template: kind, status: CFG.dryRun ? 'proef (niet verzonden)' : 'niet ingesteld', error: CFG.dryRun ? null : 'RESEND_API_KEY ontbreekt' });
    return false;
  }
  try {
    const r = await sendMail(msg);
    await db.logMessage({ applicationId, channel: 'email', recipient, template: kind, providerId: r?.id, status: 'verzonden' });
    return true;
  } catch (e) {
    console.error(`e-mail (${kind}) mislukt:`, e.message);
    await db.logMessage({ applicationId, channel: 'email', recipient, template: kind, status: 'mislukt', error: e.message });
    return false;
  }
}

/* ---------- gegevens van de aanvrager herkennen (voor zoeken en klantberichten) ---------- */
function findApplicant(fields, subject, replyTo) {
  const filled = v => { const s = String(v ?? '').trim(); return s && s !== '—' && s !== '-'; };
  const get = (...patterns) => {
    for (const re of patterns) { const f = fields.find(([k, v]) => re.test(k) && filled(v)); if (f) return oneLine(f[1], 200); }
    return '';
  };
  /* Nummers van agent, huisarts, werkgever e.d. zijn niet van de aanvrager. */
  const OTHER = /agent|tussenpersoon|huisarts|arts|poli|werkgever|verzekeraar|nood|makelaar|bank/i;
  const phone = (...patterns) => {
    for (const re of patterns) for (const [k, v] of fields) { if (re.test(k) && !OTHER.test(k)) { const n = normalizePhone(v); if (n) return n; } }
    return '';
  };
  /* De formulieren zetten de naam achter een streepje in het onderwerp: "Aanvraag … IIB-… – Naam". */
  const fromSubject = subject.includes(' – ') ? oneLine(subject.split(' – ').pop(), 200) : '';
  const email = replyTo || get(/^e-?mail(adres)?$/i, /e-?mail/i);
  return {
    name: fromSubject || get(/^verzekeringnemer/i, /^naam aanvrager/i, /^naam( en voornamen?)?$/i, /^naam/i, /naam/i),
    email: EMAIL_RE.test(email) ? email : '',
    phone: phone(/whatsapp/i, /(verzekeringnemer|aanvrager).*(tel|mobiel)/i, /mobiel/i, /telefoon/i, /\btel/i),
  };
}

const EXT_TYPES = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', gif: 'image/gif' };
function validFileSignature(type, input) {
  const b = Buffer.from(input, 'base64');
  if (type === 'application/pdf') return b.subarray(0, 5).toString('ascii') === '%PDF-';
  if (type === 'image/jpeg') return b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255;
  if (type === 'image/png') return b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  if (type === 'image/gif') return ['GIF87a','GIF89a'].includes(b.subarray(0,6).toString('ascii'));
  if (type === 'image/webp') return b.subarray(0,4).toString('ascii') === 'RIFF' && b.subarray(8,12).toString('ascii') === 'WEBP';
  if (type === 'image/heic' || type === 'image/heif') {
    return b.length >= 16 && b.subarray(4,8).toString('ascii') === 'ftyp' &&
      /^(heic|heix|hevc|hevx|mif1|msf1|heim|heis|hevm|hevs)$/.test(b.subarray(8,12).toString('ascii'));
  }
  return false;
}
const safeName = s => (oneLine(s, 120).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '') || 'bijlage');

/* ---------- app ---------- */
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  const admin = req.path.startsWith('/beheer'), api = req.path.startsWith('/api/');
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': admin || api ? 'DENY' : 'SAMEORIGIN',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    /* Beheerportaal en API: uitsluitend eigen bestanden, geen insluiting op andere sites. De openbare pagina's gebruiken
       inline scripts en externe lettertypen; daar worden alleen insluiting, <base> en plug-ins beperkt. */
    'Content-Security-Policy': api ? "default-src 'none'; frame-ancestors 'none'"
      : admin ? "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
      : "object-src 'none'; base-uri 'self'; frame-ancestors 'self'" });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/api/') || req.path.startsWith('/beheer') || (sorEnabled && (/^\/formulieren\/sor(?:-mutatie)?(?:\.html)?$/.test(req.path) || req.path === '/assets/verzenden.js'))) res.set('Cache-Control', 'no-store');
  if (req.path.startsWith('/beheer') || req.path.startsWith('/api/')) res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

app.get('/api/status', (req, res) => res.json({
  ok: true,
  database: !db.enabled ? 'uit' : db.isReady() ? 'ok' : 'geen verbinding',
  databaseTls: db.tlsVersion() || 'uit',
  mail: CFG.dryRun ? (testMail() ? 'proef + testadressen' : 'proef') : (CFG.resendKey ? 'resend' : 'niet ingesteld'),
  whatsapp: whatsappConfigured() ? 'aan' : 'uit',
}));

app.use('/api/sor',createSorRouter({pool:db.pool,isReady:db.isReady,sendMail,from:CFG.from}));
app.post('/api/referentie', express.json({ limit: '2kb' }), async (req, res) => {
  if (limited(req.ip, 'ref', 40, 600e3)) return res.status(429).json({ ok: false, error: 'Te veel verzoeken. Probeer het over enkele minuten opnieuw.' });
  const code = String(req.body?.code || '');
  if (!FORMS[code]) return res.status(400).json({ ok: false, error: 'Onbekend formulier.' });
  if (db.enabled && !db.isReady()) return res.status(503).json({ ok: false, error: 'Het systeem is tijdelijk niet bereikbaar. Probeer het over enkele minuten opnieuw.' });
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
  if (!fields.length) return fail(400, 'De aanvraag bevat geen gegevens.');

  const attachments = [];
  let total = 0;
  for (const a of (Array.isArray(b.attachments) ? b.attachments : []).slice(0, 8)) {
    const filename = safeName(a?.filename);
    let type = String(a?.type || '').toLowerCase();
    if (!ATTACH_TYPES.test(type)) type = EXT_TYPES[(filename.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase()] || type; /* telefoons sturen soms geen bestandstype mee */
    if (!ATTACH_TYPES.test(type)) return fail(400, 'Bijlagen moeten een foto of PDF zijn.');
    const content = String(a?.content || '');
    if (!content || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return fail(400, 'Een bijlage is beschadigd.');
    if (!validFileSignature(type, content)) return fail(400, 'Het bestandstype van een bijlage is ongeldig.');
    total += Math.floor(content.length * 3 / 4);
    attachments.push({ filename, content, type });
  }
  if (total > MAX_ATTACH_BYTES) return fail(413, 'De bijlagen zijn samen groter dan 10 MB. Kies kleinere bestanden.');
  if (!db.enabled || !db.isReady()) return fail(503, 'Het systeem is tijdelijk niet bereikbaar. Probeer het over enkele minuten opnieuw of neem contact met ons op.');

  try { if (!ref) ref = await nextRef(code); } /* pas na alle controles, zodat afgewezen verzoeken geen nummer verbruiken */
  catch (e) { console.error('referentie', e); return fail(503, 'Het referentienummer kon niet worden gemaakt. Probeer het opnieuw.'); }
  const replyTo = EMAIL_RE.test(String(b.replyTo || '').trim()) ? String(b.replyTo).trim() : '';
  const subject = oneLine(b.subject, 200) || `${FORMS[code]} ${ref}`;
  const applicant = findApplicant(fields, subject, replyTo);
  let sorData=null;
  /* Productie: een aanvraag vanaf een nog niet ververste (oude) formulierpagina bevat geen gestructureerde lijst.
     Die aanvraag wordt gewoon aangenomen en door kantoor verwerkt; alleen de registerkoppeling ontbreekt dan. */
  if(code==='SOR'&&sorEnabled&&!(sorMode==='productie'&&b.sor===undefined)){
    try { sorData=validateSorApplication(b.sor,applicant.email); if(!db.isReady()) throw Error('database'); await initSor(db.pool); }
    catch(e){return fail(e.status||503,e.status?e.message:'Het SOR-register is tijdelijk niet bereikbaar.');}
  }
  const whatsappOptIn = whatsappConfigured() && b.whatsappOptIn === true && Boolean(applicant.phone);

  /* 1. Opslaan. Pas als de aanvraag veilig in de database staat, krijgt de klant een bevestiging. */
  let applicationId = null;
  if (db.enabled) {
    const id = crypto.randomUUID();
    const uploadDir = path.join(CFG.dataDir, 'uploads', id);
    try {
      const files = [];
      if (attachments.length) fs.mkdirSync(uploadDir, { recursive: true, mode: 0o700 });
      for (const [i, a] of attachments.entries()) {
        const storagePath = path.join(uploadDir, `${String(i + 1).padStart(2, '0')}-${a.filename}`);
        const bytes = Buffer.from(a.content, 'base64');
        fs.writeFileSync(storagePath, bytes, { mode: 0o600 });
        files.push({ filename: a.filename, type: a.type, bytes: bytes.length, path: storagePath });
      }
      const saved = await db.createApplication({ id, reference: ref, code, product: FORMS[code], ...applicant, fields, whatsappOptIn, afterCreate: sorData ? (client,applicationId) => registerPending(client,applicationId,sorData) : undefined }, files);
      if (saved.duplicate) { /* dezelfde aanvraag kwam al binnen (dubbele klik of herhaalde verzending) */
        fs.rmSync(uploadDir, { recursive: true, force: true });
        if (saved.same) return res.json({ ok: true, ref });
        return fail(409, 'Dit referentienummer is al in gebruik. Dien de aanvraag opnieuw in.');
      }
      applicationId = saved.id;
    } catch (e) {
      console.error('database', e);
      fs.rmSync(uploadDir, { recursive: true, force: true });
      return fail(503, 'De aanvraag kon niet veilig worden opgeslagen. Probeer het opnieuw.');
    }
  }

  /* 2. Uitsluitend minimale meldingen. Dossiergegevens en bijlagen blijven in het portaal. */
  const office = renderMail({
    title: `Nieuwe aanvraag ${ref}`,
    intro: 'Er is een nieuwe aanvraag ontvangen. Open het beveiligde beheerportaal om deze te behandelen.',
    fields: [['Referentienummer', ref], ['Type', FORMS[code]], ['Status', 'Nieuw'], ['Beheerportaal', 'https://inderson.digital/beheer/']],
    attachments: [],
  });
  const officeMsg = { from: CFG.from, to: CFG.to, subject: `Nieuwe aanvraag ${ref}`, html: office.html, text: office.text };
  const notify = async () => {
    await mailLogged(applicationId, 'kantoor', officeMsg);
    if (applicant.email) {
      const confirmation = renderMail({
        title: `Ontvangstbevestiging ${ref}`,
        intro: 'Hartelijk dank. Wij hebben uw aanvraag ontvangen en nemen spoedig contact met u op. Bewaar uw referentienummer.',
        fields: [['Referentienummer', ref]], attachments: [],
      });
      await mailLogged(applicationId, 'ontvangstbevestiging klant', {
        from: CFG.from, to: [applicant.email], reply_to: CFG.to[0],
        subject: `Ontvangstbevestiging ${ref} – Inderson Insurance Brokers N.V.`,
        html: confirmation.html, text: confirmation.text,
      });
    }
    if (applicationId && whatsappOptIn) {
      await sendTemplate({ applicationId, to: applicant.phone, template: env('WHATSAPP_TEMPLATE_RECEIVED', 'aanvraag_ontvangen'), parameters: [applicant.name || 'klant', ref, FORMS[code]] })
        .catch(e => console.error('WhatsApp-verzending mislukt'));
    }
  };
  if (!applicationId) return fail(503, 'De aanvraag kon niet veilig worden opgeslagen.');
  console.log(`aanvraag ${ref} opgeslagen`);
  notify().catch(() => console.error('Aanvraagmelding mislukt'));
  return res.json({ ok: true, ref });
});

/* ---------- afgeschermd beheerportaal ---------- */
const STATUS = { nieuw: 'Nieuw', in_behandeling: 'In behandeling', wacht_op_klant: 'Aanvullende informatie nodig', doorgestuurd: 'Doorgestuurd naar verzekeraar', afgerond: 'Afgerond', afgewezen: 'Afgewezen' };
const needDb = (req, res, next) => db.isReady() ? next() : res.status(503).json({ ok: false, error: 'De database is niet bereikbaar. Probeer het over enkele minuten opnieuw.' });
app.use('/api/admin', needDb);

app.post('/api/admin/login/start', express.json({ limit: '2kb' }), async (req, res, next) => {
  try {
    if (limited(req.ip, 'login', 6, 600e3)) return res.status(429).json({ ok: false, error: 'Te veel pogingen. Probeer het over tien minuten opnieuw.' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    /* Uitsluitend op de geïsoleerde testomgeving (fictieve gegevens, proefmodus): de code wordt niet gemaild maar
       staat in de Render-logs van de stagingdienst. In productie blijft een werkende e-mailkoppeling verplicht. */
    const stagingLogin = sorMode === 'test' && CFG.dryRun && req.hostname === sorHost;
    if (!mailConfigured() && !stagingLogin) return res.status(503).json({ ok: false, error: 'Inloggen is tijdelijk niet beschikbaar. Neem contact op met de beheerder.' });
    let realCode = false;
    if (limited(email, 'login-account', 3, 600e3)) return res.status(429).json({ ok: false, error: 'Te veel pogingen. Probeer het over tien minuten opnieuw.' });
    try {
      await issueCode(email, async (to, code) => {
        const m = renderMail({ title: 'Uw beveiligingscode', intro: `Uw code is ${code}. De code is 10 minuten geldig. Heeft u deze code niet aangevraagd, dan kunt u dit bericht negeren.`, fields: [['Code', code], ['Aanmelding', 'Inderson beheerportaal']], attachments: [] });
        const sent = await sendMail({ from: CFG.from, to: [to], subject: 'Beveiligingscode Inderson beheerportaal', html: m.html, text: m.text });
        if (sent?.id !== 'proef') realCode = true; /* echt gemaild: de code komt dan niet in de logs */
        else if (stagingLogin) console.info('[BEHEER PROEFCODE] ' + to + ' code ' + code + ' (10 min; geen echte e-mail)');
      });
    } catch (e) {
      console.error('Inlogcode verzenden mislukt');
      return res.status(502).json({ ok: false, error: 'De code kon niet worden gemaild. Probeer het later opnieuw.' });
    }
    /* Het antwoord is voor ieder adres gelijk, zodat niet te achterhalen is welke adressen beheerder zijn. */
    res.json({ ok: true, kanaal: stagingLogin && !realCode ? 'proef' : 'email' });
  } catch (e) { next(e); }
});
app.post('/api/admin/login/verify', express.json({ limit: '2kb' }), async (req, res, next) => {
  try {
    if (limited(req.ip, 'verify', 12, 600e3)) return res.status(429).json({ ok: false, error: 'Te veel pogingen. Probeer het over tien minuten opnieuw.' });
    const token = await verifyCode(req.body?.email, req.body?.code);
    if (!token) {
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (roleFor(email)) await db.audit(email, 'aanmelding mislukt', { ip: req.ip });
      return res.status(401).json({ ok: false, error: 'Code is ongeldig of verlopen.' });
    }
    setSession(res, token);
    await db.audit(String(req.body.email).trim().toLowerCase(), 'aangemeld', { ip: req.ip });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/api/admin/logout', requireAdmin(async (req, res) => { await logout(req, res); await db.audit(req.adminEmail, 'afgemeld', { ip: req.ip }); res.json({ ok: true }); }));
app.get('/api/admin/me', requireAdmin(async (req, res) => res.json({
  ok: true, email: req.adminEmail, rol: req.adminRole, beheerders: adminList().length,
  mail: mailConfigured(), whatsapp: whatsappConfigured(), sor: sorEnabled && req.hostname === sorHost, proef: CFG.dryRun,
})));
app.get('/api/admin/applications', requireAdmin(async (req, res) => res.json({
  ok: true,
  items: await db.listApplications({ status: req.query.status, q: req.query.q, limit: req.query.limit }),
  counts: await db.statusCounts(),
})));
app.get('/api/admin/trash', requireAdmin(async (req,res) => res.json({
  ok:true, items:await db.listApplications({ status:req.query.status, q:req.query.q, limit:500, trash:true }), counts:await db.statusCounts()
}), ['administrator']));
app.post('/api/admin/trash', express.json({limit:'8kb'}), requireAdmin(async (req,res) => {
  const { ids, action, confirm } = req.body || {};
  if(!Array.isArray(ids) || !ids.length || ids.length>100 || ids.some(id=>typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) || new Set(ids).size!==ids.length || !['trash','restore'].includes(action) || confirm!==true)
    return res.status(400).json({error:'Ongeldige selectie of ontbrekende bevestiging.'});
  const rows=await db.setApplicationTrash(ids,req.adminEmail,req.ip,action==='restore');
  if(!rows) return res.status(409).json({error:'De selectie is gewijzigd. Vernieuw het overzicht.'});
  res.json({ok:true,count:rows.length});
}, ['administrator']));
app.get('/api/admin/applications/:id', requireAdmin(async (req, res) => {
  const item = await db.getApplication(req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'Dossier niet gevonden' });
  await db.audit(req.adminEmail, 'dossier bekeken', { applicationId: item.id, ip: req.ip });
  res.json({ ok: true, item });
}));
app.post('/api/admin/applications/:id/status', express.json({ limit: '8kb' }), requireAdmin(async (req, res) => {
  const status = String(req.body?.status || '');
  if (!STATUS[status]) return res.status(400).json({ ok: false, error: 'Ongeldige status' });
  const item = await db.getApplication(req.params.id);
  if (!item) return res.status(404).json({ ok: false, error: 'Dossier niet gevonden' });
  const note = String(req.body?.note ?? '').replace(/\r/g, '').trim().slice(0, 2000);
  if (status === item.status && !note) return res.status(400).json({ ok: false, error: 'Kies een andere status of voeg een notitie toe.' });
  if (await db.updateStatus(item.id, status, note, req.adminEmail) === null) return res.status(404).json({error:'Dossier niet gevonden.'});
  const notify = req.body?.notify === true;
  await db.audit(req.adminEmail, status === item.status ? 'notitie toegevoegd' : 'status gewijzigd', { applicationId: item.id, detail: `${STATUS[item.status]} → ${STATUS[status]}${notify ? ' (klant geïnformeerd)' : ''}`, ip: req.ip });
  if (notify) {
    /* Interne notities worden nooit per e-mail verstuurd. */
    if (item.applicant_email) {
      const m = renderMail({ title: `Statusupdate ${item.reference}`, intro: `De status van uw aanvraag is gewijzigd naar: ${STATUS[status]}.`, fields: [['Referentienummer', item.reference], ['Status', STATUS[status]]], attachments: [] });
      mailLogged(item.id, 'statusupdate', { from: CFG.from, to: [item.applicant_email], reply_to: CFG.to[0], subject: `Statusupdate ${item.reference} – Inderson Insurance Brokers N.V.`, html: m.html, text: m.text }).catch(e => console.error(e));
    }
    if (item.whatsapp_opt_in && item.applicant_phone) {
      sendTemplate({ applicationId: item.id, to: item.applicant_phone, template: env('WHATSAPP_TEMPLATE_STATUS', 'aanvraag_status'), parameters: [item.reference, STATUS[status]] }).catch(e => console.error('WhatsApp status:', e.message));
    }
  }
  res.json({ ok: true });
}, ['administrator', 'medewerker']));
app.get('/api/admin/files/:id', requireAdmin(async (req, res) => {
  const file = await db.getFile(req.params.id);
  const base = path.join(CFG.dataDir, 'uploads') + path.sep;
  if (!file || !path.resolve(file.storage_path).startsWith(base) || !fs.existsSync(file.storage_path)) return res.status(404).type('text').send('Bestand niet gevonden');
  await db.audit(req.adminEmail, 'bijlage gedownload', { applicationId: file.application_id, detail: file.filename, ip: req.ip });
  res.type(file.mime_type);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
  fs.createReadStream(file.storage_path).on('error', () => res.destroy()).pipe(res);
}, ['administrator', 'medewerker']));
app.get('/api/admin/export.csv', requireAdmin(async (req, res) => {
  const items = await db.listApplications({ status: req.query.status, q: req.query.q, limit: 5000 });
  const when = d => new Intl.DateTimeFormat('nl-NL', { timeZone: CFG.timeZone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(d));
  /* Puntkomma's en een BOM zodat Excel het bestand direct goed opent; formules in klantinvoer worden onschadelijk gemaakt. */
  const cell = v => { let s = String(v ?? ''); if (/^[=+\-@\t]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
  const lines = [['Referentie', 'Ontvangen', 'Product', 'Naam', 'E-mail', 'Telefoon', 'Status', 'Bijlagen', 'WhatsApp-toestemming', 'Laatst gewijzigd'].map(cell).join(';')];
  for (const x of items) lines.push([x.reference, when(x.created_at), x.product, x.applicant_name, x.applicant_email, x.applicant_phone, STATUS[x.status] || x.status, x.attachment_count, x.whatsapp_opt_in ? 'ja' : 'nee', when(x.updated_at)].map(cell).join(';'));
  await db.audit(req.adminEmail, 'export gedownload', { detail: `${items.length} aanvragen`, ip: req.ip });
  res.type('text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="aanvragen-${today()}.csv"`);
  res.send('\ufeff' + lines.join('\r\n') + '\r\n');
}, ['administrator']));
/* Managementrapportage: uitsluitend geaggregeerde informatie voor de administrator. */
app.get('/api/admin/management', requireAdmin(async (req, res) => {
  const period = String(req.query.period || '30');
  const options = { '30': 30, '90': 90, '365': 365, all: null };
  const days = Object.hasOwn(options, period) ? options[period] : undefined;
  if (days === undefined) return res.status(400).json({ ok: false, error: 'Ongeldige periode' });
  const includeTests = req.query.tests === '1';
  const { rows } = await db.pool.query(`
    with marked as (
      select a.id, a.product, a.status, a.created_at, a.attachment_count,
        (coalesce(a.applicant_name,'') ~* '^(technische test|proefaanvraag|geen echte aanvraag)'
        or exists (
          select 1 from jsonb_array_elements(case when jsonb_typeof(a.fields)='array' then a.fields else '[]'::jsonb end) f
          where coalesce(f->>0,'') ~* '^(naam|testdoel|bericht)'
          and coalesce(f->>1,'') ~* '^(technische test|proefaanvraag|geautoriseerde integrale systeemtest)'
        )) as is_test
      from applications a
      where a.deleted_at is null and ($1::int is null or a.created_at >= now() - $1::int * interval '1 day')
    ), cohort as (
      select * from marked where $2::boolean or not is_test
    ), backlog as (
      select * from cohort where status not in ('afgerond','afgewezen')
    ), msg as (
      select m.channel,m.status,count(*)::int as n
      from message_log m join cohort c on c.id=m.application_id
      group by m.channel,m.status
    )
    select jsonb_build_object(
      'summary', (select jsonb_build_object(
        'received',count(*)::int,
        'open',count(*) filter (where status not in ('afgerond','afgewezen')),
        'completed',count(*) filter (where status='afgerond'),
        'rejected',count(*) filter (where status='afgewezen'),
        'documents',coalesce(sum(attachment_count),0)
      ) from cohort),
      'tests', (select count(*)::int from marked where is_test),
      'statuses', coalesce((select jsonb_agg(t order by t.status) from
        (select status,count(*)::int as n from cohort group by status) t),'[]'::jsonb),
      'products', coalesce((select jsonb_agg(t order by t.n desc,t.product) from
        (select product,count(*)::int as n from cohort group by product) t),'[]'::jsonb),
      'age', (select jsonb_build_object(
        'within7',count(*) filter(where created_at >= now()-interval '7 days'),
        'within30',count(*) filter(where created_at < now()-interval '7 days' and created_at >= now()-interval '30 days'),
        'over30',count(*) filter(where created_at < now()-interval '30 days')
      ) from backlog),
      'trend', coalesce((select jsonb_agg(t order by t.month) from
        (select to_char(created_at at time zone 'America/Paramaribo','YYYY-MM') as month,count(*)::int as n
         from cohort where created_at >= (date_trunc('month',now() at time zone 'America/Paramaribo') - interval '11 months') at time zone 'America/Paramaribo'
         group by 1) t),'[]'::jsonb),
      'messages', coalesce((select jsonb_agg(msg order by msg.channel,msg.status) from msg),'[]'::jsonb)
    ) as metrics
  `, [days, includeTests]);
  res.json({ ok: true, period: String(req.query.period || '30'), includeTests, generatedAt: new Date().toISOString(), ...rows[0].metrics });
}, ['administrator']));
/* SOR-beheerportaal: actief in de testomgeving en in productie zodra SOR daar uitdrukkelijk is ingeschakeld (zie src/sor.js). */
app.use('/api/admin/sor', createSorAdminRouter({ pool: db.pool, isReady: db.isReady, guard: requireAdmin, sendMail, from: CFG.from, audit: db.audit, logMessage: db.logMessage }));
app.get('/api/admin/audit', requireAdmin(async (req, res) => res.json({ ok: true, items: await db.listAudit(req.query.limit) }), ['administrator', 'auditor']));
app.use('/api/webhooks/whatsapp',
    createWhatsAppWebhookRouter({
        mode: process.env.NODE_ENV === 'production'
            ? 'disabled'
            : process.env.WHATSAPP_WEBHOOK_MODE,
        verifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN,
        appSecret: process.env.WHATSAPP_WEBHOOK_APP_SECRET,
        statusStore: {
            async record(statuses) {
                const store = db.getWhatsAppStatusStore();

                if (!store)
                    throw new Error('Statusdatabase niet beschikbaar');

                return store.record(statuses);
            }
        }
    })
);
app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Niet gevonden.' }));

/* alleen de website zelf is openbaar; serverbestanden en data niet */
const stat = dir => express.static(path.join(ROOT, dir), { extensions: ['html'], maxAge: '1h' });
app.use('/assets', stat('assets'));
app.use('/formulieren', stat('formulieren'));
app.use('/beheer', express.static(path.join(ROOT, 'beheer'), { extensions: ['html'], maxAge: 0 }));
app.get(['/', '/index.html'], (req, res) => res.sendFile(path.join(ROOT, 'index.html')));
app.get('/bedankt.html', (req, res) => res.sendFile(path.join(ROOT, 'bedankt.html')));
app.use((req, res) => res.status(404).type('text').send('Niet gevonden'));
app.use((err, req, res, next) => {
  if (err?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'De aanvraag is te groot. Kies kleinere bijlagen.' });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'De aanvraag is onleesbaar.' });
  console.error('serverfout', err);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/')) return res.status(500).json({ ok: false, error: 'Er is een serverfout opgetreden.' });
  res.status(500).type('text').send('Er is een serverfout opgetreden.');
});

/* De website start direct; de database verbindt op de achtergrond (met herhaalpogingen), zodat de site ook
   bereikbaar blijft als de database even niet reageert. Aanvragen worden in die tussentijd netjes geweigerd. */
const server = app.listen(CFG.port, () => console.log(`Inderson-website draait op poort ${CFG.port} (e-mail: ${CFG.dryRun ? 'proefmodus' : CFG.resendKey ? 'Resend' : 'NIET INGESTELD'}, WhatsApp: ${whatsappConfigured() ? 'aan' : 'uit'})`));
if (db.enabled) db.start().then(ok => console.log(ok ? 'database: PostgreSQL verbonden en tabellen gecontroleerd' : 'database: GEEN VERBINDING; nieuwe pogingen volgen elke 30 seconden'));
else console.warn('LET OP: DATABASE_URL ontbreekt; aanvragen worden geweigerd.');
process.on('SIGTERM', () => { server.close(() => { db.pool?.end().finally(() => process.exit(0)); }); setTimeout(() => process.exit(0), 8000).unref(); });
