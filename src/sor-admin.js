/* SOR stap 6 — beheerportaal: polisactivering, gevarenklassen en de mutatieworkflow.
 * Uitsluitend actief op de geïsoleerde testomgeving (zelfde voorwaarden als src/sor.js).
 * Lezen: administrator, medewerker en auditor. Verwerken: administrator en medewerker. Deactiveren: administrator.
 */
import express from 'express';
import crypto from 'node:crypto';
import { sorEnabled, initSor } from './sor.js';
import { klassen, klasse, voorstel } from './sor-klassen.js';

const STAGING_HOST = 'iib-staging-20261226.onrender.com';
export const MUTATION_STATUS = { nieuw: 'Nieuw', in_behandeling: 'In behandeling', deels_verwerkt: 'Deels verwerkt', afgehandeld: 'Afgehandeld' };
const KINDS = [['roy', 'royementen', 'Royement'], ['wij', 'wijzigingen', 'Functie- of loonwijziging'], ['aan', 'aanmeldingen', 'Aanmelding']];
const WRITE = ['administrator', 'medewerker'];
const uuid = x => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const text = (x, n = 500) => typeof x === 'string' ? x.replace(/\r/g, '').trim().slice(0, n) : '';
const error = (status, message) => Object.assign(new Error(message), { status });
const like = q => '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
const naam = d => [d?.naam, d?.voornaam].filter(Boolean).join(', ') || 'werknemer';

async function tx(pool, fn) {
  const c = await pool.connect();
  try { await c.query('begin'); const v = await fn(c); await c.query('commit'); return v; }
  catch (e) { await c.query('rollback').catch(() => {}); throw e; }
  finally { c.release(); }
}

function items(m) {
  const out = [];
  for (const [type, prop, soort] of KINDS) (m.payload?.[prop] || []).forEach((data, i) => {
    const key = type + ':' + i, functie = type === 'aan' ? data.functie : type === 'wij' ? data.functie : '';
    out.push({ key, type, soort, data, klasseNodig: Boolean(functie), voorstel: functie ? voorstel(functie) : null, besluit: m.decisions?.[key] || null });
  });
  return out;
}
const gkFields = k => ({ gk: k.klasse, gk_omschrijving: k.omschrijving, gk_bron: 'medewerker' });

export function createSorAdminRouter({ pool, isReady, guard, sendMail, from, audit = async () => {}, logMessage = async () => {}, enabled = sorEnabled, host = STAGING_HOST, init = initSor }) {
  const router = express.Router();
  const fail = (res, status, msg) => res.status(status).json({ ok: false, error: msg });
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
    if (!enabled || (host && req.hostname !== host)) return fail(res, 404, 'Niet beschikbaar.');
    if (req.method === 'POST' && ((host && req.get('origin') !== 'https://' + host) || !req.is('application/json'))) return fail(res, 403, 'Ongeldig verzoek.');
    if (!isReady()) return fail(res, 503, 'Het testregister is tijdelijk niet bereikbaar.');
    Promise.resolve(init(pool)).then(() => next(), next);
  });
  router.use(express.json({ limit: '256kb' }));
  const sorAudit = (c, policyId, action, actor, mutationId = null, detail = null) =>
    c.query('insert into sor_audit(policy_id,action,actor,mutation_id,detail) values($1,$2,$3,$4,$5)', [policyId, action, actor, mutationId, detail ? String(detail).slice(0, 500) : null]);

  router.get('/klassen', guard(async (req, res) => res.json({ ok: true, klassen, statussen: MUTATION_STATUS })));

  /* ---------- centraal overzicht van polissen en werkgevers ---------- */
  router.get('/policies', guard(async (req, res) => {
    const values = [], where = ['a.deleted_at is null'];
    const q = text(String(req.query.q || ''), 100), state = String(req.query.status || '');
    if (state === 'actief' || state === 'wacht') where.push(state === 'actief' ? 'p.active' : 'not p.active');
    if (q) { values.push(like(q)); where.push('(p.company ilike $1 or p.email ilike $1 or p.policy_number ilike $1 or a.reference ilike $1)'); }
    const { rows } = await pool.query(`
      select p.id,p.company,p.email,p.policy_number,p.active,p.updated_at,p.activated_at,a.reference,a.created_at,
        (select count(*)::int from sor_workers w where w.policy_id=p.id and w.active) as workers,
        (select count(*)::int from sor_workers w where w.policy_id=p.id and w.active and coalesce(w.data->>'gk','')='') as unclassified,
        (select count(*)::int from sor_mutations m where m.policy_id=p.id and m.status<>'afgehandeld') as open_mutations
      from sor_policies p join applications a on a.id=p.application_id
      where ${where.join(' and ')} order by p.active, a.created_at desc limit 500`, values);
    const counts = (await pool.query(`select count(*) filter (where p.active)::int as actief, count(*) filter (where not p.active)::int as wacht
      from sor_policies p join applications a on a.id=p.application_id where a.deleted_at is null`)).rows[0];
    res.json({ ok: true, items: rows, counts });
  }));

  async function policyDetail(db, id) {
    if (!uuid(id)) throw error(404, 'Dossier niet gevonden.');
    const p = (await db.query(`select p.id,p.application_id,p.company,p.email,p.policy_number,p.active,p.updated_at,p.activated_at,p.activated_by,a.reference,a.created_at
      from sor_policies p join applications a on a.id=p.application_id where p.id=$1 and a.deleted_at is null`, [id])).rows[0];
    if (!p) throw error(404, 'Dossier niet gevonden.');
    return p;
  }
  router.get('/policies/:id', guard(async (req, res) => {
    const p = await policyDetail(pool, req.params.id);
    const [w, m, h] = await Promise.all([
      pool.query("select id,data,active,pending from sor_workers where policy_id=$1 order by active desc, data->>'naam', data->>'voornaam'", [p.id]),
      pool.query('select id,reference,status,submitted_by,submitted_at,updated_at,handled_by from sor_mutations where policy_id=$1 order by submitted_at desc', [p.id]),
      pool.query('select h.action,h.actor,h.detail,h.created_at,m.reference from sor_audit h left join sor_mutations m on m.id=h.mutation_id where h.policy_id=$1 order by h.created_at desc, h.id desc limit 300', [p.id]),
    ]);
    await audit(req.adminEmail, 'SOR-dossier bekeken', { applicationId: p.application_id, detail: p.policy_number || p.company, ip: req.ip });
    res.json({ ok: true, policy: p, workers: w.rows.map(x => ({ ...x, voorstel: voorstel(x.data?.functie) })), mutations: m.rows, history: h.rows });
  }));

  /* ---------- controle en correctie van gevarenklassen ---------- */
  router.post('/workers/:id/class', guard(async (req, res) => {
    if (!uuid(req.params.id)) throw error(404, 'Werknemer niet gevonden.');
    const k = req.body?.klasse === null ? null : klasse(req.body?.klasse);
    if (req.body?.klasse !== null && !k) throw error(400, 'Kies een gevarenklasse uit de wettelijke indeling.');
    const out = await tx(pool, async c => {
      const w = (await c.query('select w.id,w.data,w.policy_id,p.application_id from sor_workers w join sor_policies p on p.id=w.policy_id where w.id=$1 for update of w', [req.params.id])).rows[0];
      if (!w) throw error(404, 'Werknemer niet gevonden.');
      const data = { ...w.data, ...(k ? gkFields(k) : { gk: '', gk_omschrijving: '', gk_bron: 'beoordelen' }) };
      await c.query('update sor_workers set data=$2::jsonb where id=$1', [w.id, JSON.stringify(data)]);
      await sorAudit(c, w.policy_id, k ? 'gevarenklasse_vastgesteld' : 'gevarenklasse_leeggemaakt', req.adminEmail, null, naam(w.data) + (k ? ' — klasse ' + k.klasse : ''));
      return { applicationId: w.application_id, detail: naam(w.data) + (k ? ' — klasse ' + k.klasse : ' — leeggemaakt') };
    });
    await audit(req.adminEmail, 'SOR-gevarenklasse gewijzigd', { ...out, ip: req.ip });
    res.json({ ok: true });
  }, WRITE));

  /* ---------- activeren van gecontroleerde polisdossiers ---------- */
  router.post('/policies/:id/activate', guard(async (req, res) => {
    const number = text(req.body?.policyNumber, 40).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9 ./-]{2,39}$/.test(number)) throw error(400, 'Vul een geldig polisnummer in (3 tot 40 tekens).');
    if (req.body?.confirm !== true) throw error(400, 'Bevestig dat het dossier is gecontroleerd.');
    const p = await tx(pool, async c => {
      const p = (await c.query('select p.id,p.application_id,p.active,p.company from sor_policies p join applications a on a.id=p.application_id where p.id=$1 and a.deleted_at is null for update of p', [uuid(req.params.id) ? req.params.id : null])).rows[0];
      if (!p) throw error(404, 'Dossier niet gevonden.');
      if (p.active) throw error(409, 'Deze polis is al geactiveerd.');
      const w = (await c.query("select count(*)::int as n, count(*) filter (where coalesce(data->>'gk','')='')::int as open from sor_workers where policy_id=$1 and active", [p.id])).rows[0];
      if (!w.n) throw error(409, 'Het dossier bevat geen werknemers.');
      if (w.open) throw error(409, `Stel eerst de gevarenklasse vast voor ${w.open} werknemer(s).`);
      if ((await c.query('select 1 from sor_policies where policy_number=$1 and id<>$2', [number, p.id])).rowCount) throw error(409, 'Dit polisnummer is al in gebruik.');
      await c.query('update sor_policies set active=true,policy_number=$2,activated_at=now(),activated_by=$3,updated_at=now() where id=$1', [p.id, number, req.adminEmail]);
      await sorAudit(c, p.id, 'polis_geactiveerd', req.adminEmail, null, number);
      return p;
    });
    await audit(req.adminEmail, 'SOR-polis geactiveerd', { applicationId: p.application_id, detail: number + ' — ' + p.company, ip: req.ip });
    res.json({ ok: true });
  }, WRITE));
  router.post('/policies/:id/deactivate', guard(async (req, res) => {
    const note = text(req.body?.toelichting);
    if (req.body?.confirm !== true || !note) throw error(400, 'Geef een toelichting en bevestig het deactiveren.');
    const p = await tx(pool, async c => {
      const p = (await c.query('select id,application_id,active,policy_number,email from sor_policies where id=$1 for update', [uuid(req.params.id) ? req.params.id : null])).rows[0];
      if (!p) throw error(404, 'Dossier niet gevonden.');
      if (!p.active) throw error(409, 'Deze polis is niet actief.');
      await c.query('update sor_policies set active=false,updated_at=now() where id=$1', [p.id]);
      /* De klanttoegang vervalt direct: het dossier is niet langer selecteerbaar. */
      await sorAudit(c, p.id, 'polis_gedeactiveerd', req.adminEmail, null, note);
      return p;
    });
    await audit(req.adminEmail, 'SOR-polis gedeactiveerd', { applicationId: p.application_id, detail: (p.policy_number || '') + ' — ' + note, ip: req.ip });
    res.json({ ok: true });
  }, ['administrator']));

  /* ---------- mutaties inzien, beoordelen en verwerken ---------- */
  router.get('/mutations', guard(async (req, res) => {
    const values = [], where = ['a.deleted_at is null'];
    const q = text(String(req.query.q || ''), 100), status = String(req.query.status || '');
    if (MUTATION_STATUS[status]) { values.push(status); where.push(`m.status=$${values.length}`); }
    if (q) { values.push(like(q)); const n = `$${values.length}`; where.push(`(m.reference ilike ${n} or p.company ilike ${n} or p.policy_number ilike ${n} or m.submitted_by ilike ${n})`); }
    const { rows } = await pool.query(`
      select m.id,m.reference,m.status,m.submitted_by,m.submitted_at,m.updated_at,m.handled_by,p.company,p.policy_number,
        coalesce(jsonb_array_length(m.payload->'royementen'),0) as royementen,
        coalesce(jsonb_array_length(m.payload->'wijzigingen'),0) as wijzigingen,
        coalesce(jsonb_array_length(m.payload->'aanmeldingen'),0) as aanmeldingen
      from sor_mutations m join sor_policies p on p.id=m.policy_id join applications a on a.id=p.application_id
      where ${where.join(' and ')} order by (m.status='afgehandeld'), m.submitted_at desc limit 500`, values);
    const counts = Object.fromEntries((await pool.query(`select m.status,count(*)::int as n from sor_mutations m join sor_policies p on p.id=m.policy_id
      join applications a on a.id=p.application_id where a.deleted_at is null group by m.status`)).rows.map(r => [r.status, r.n]));
    res.json({ ok: true, items: rows, counts });
  }));

  const loadMutation = async (db, id, lock = false) => {
    if (!uuid(id)) throw error(404, 'Mutatie niet gevonden.');
    const m = (await db.query('select * from sor_mutations where id=$1' + (lock ? ' for update' : ''), [id])).rows[0];
    if (!m) throw error(404, 'Mutatie niet gevonden.');
    return m;
  };
  router.get('/mutations/:id', guard(async (req, res) => {
    const m = await loadMutation(pool, req.params.id), p = await policyDetail(pool, m.policy_id);
    const h = await pool.query('select action,actor,detail,created_at from sor_audit where mutation_id=$1 order by created_at desc, id desc', [m.id]);
    await audit(req.adminEmail, 'SOR-mutatie bekeken', { applicationId: p.application_id, detail: m.reference, ip: req.ip });
    res.json({ ok: true, policy: p, history: h.rows, mutation: {
      id: m.id, reference: m.reference, status: m.status, submitted_by: m.submitted_by, submitted_at: m.submitted_at, updated_at: m.updated_at,
      handled_by: m.handled_by, ondertekenaar: m.payload?.ondertekenaar || null, items: items(m),
    } });
  }));
  router.post('/mutations/:id/start', guard(async (req, res) => {
    const out = await tx(pool, async c => {
      const m = await loadMutation(c, req.params.id, true);
      if (m.status !== 'nieuw') throw error(409, 'Deze mutatie is al in behandeling genomen.');
      await c.query("update sor_mutations set status='in_behandeling',updated_at=now(),handled_by=$2 where id=$1", [m.id, req.adminEmail]);
      await sorAudit(c, m.policy_id, 'mutatie_in_behandeling', req.adminEmail, m.id);
      return m;
    });
    await audit(req.adminEmail, 'SOR-mutatie in behandeling', { detail: out.reference, ip: req.ip });
    res.json({ ok: true });
  }, WRITE));

  /* Besluit per mutatieregel. Pas na goedkeuring wordt de werknemerslijst definitief bijgewerkt;
     alle regels van één verzoek worden in één transactie verwerkt. */
  router.post('/mutations/:id/decisions', guard(async (req, res) => {
    const input = req.body?.besluiten;
    if (!Array.isArray(input) || !input.length || input.length > 500) throw error(400, 'Geen besluiten ontvangen.');
    const wanted = new Map();
    for (const d of input) {
      const key = text(d?.key, 12), besluit = d?.besluit, toelichting = text(d?.toelichting);
      if (!/^(roy|wij|aan):\d{1,3}$/.test(key) || wanted.has(key)) throw error(400, 'Ongeldige mutatieregel.');
      if (!['goedgekeurd', 'afgewezen'].includes(besluit)) throw error(400, 'Kies goedkeuren of afwijzen.');
      if (besluit === 'afgewezen' && !toelichting) throw error(400, 'Geef bij een afwijzing een toelichting.');
      wanted.set(key, { besluit, toelichting, klasse: d?.klasse });
    }
    const out = await tx(pool, async c => {
      const m = await loadMutation(c, req.params.id, true);
      const p = (await c.query('select id,application_id,company,policy_number from sor_policies where id=$1 for update', [m.policy_id])).rows[0];
      if (m.status === 'afgehandeld') throw error(409, 'Deze mutatie is al afgehandeld.');
      const all = items(m), byKey = new Map(all.map(x => [x.key, x])), decisions = { ...(m.decisions || {}) }, at = new Date().toISOString();
      let approved = 0;
      for (const [key, d] of wanted) {
        const it = byKey.get(key);
        if (!it) throw error(400, 'Mutatieregel niet gevonden.');
        if (decisions[key]) throw error(409, 'Deze mutatieregel is al beoordeeld. Vernieuw het scherm.');
        const ok = d.besluit === 'goedgekeurd';
        const k = ok && it.klasseNodig ? klasse(d.klasse) : null;
        if (ok && it.klasseNodig && !k) throw error(400, `Stel de gevarenklasse vast voor ${naam(it.type === 'aan' ? it.data : it.data.vorige)}.`);
        let who = it.data;
        if (it.type !== 'aan') {
          const w = (await c.query('select id,data,active from sor_workers where id=$1 and policy_id=$2 for update', [it.data.w, p.id])).rows[0];
          if (!w || !w.active) throw error(409, 'De werknemer staat niet meer op de actuele lijst.');
          who = w.data;
          if (!ok) await c.query('update sor_workers set pending=false where id=$1', [w.id]);
          else if (it.type === 'roy') await c.query('update sor_workers set active=false,pending=false,data=$2::jsonb where id=$1', [w.id, JSON.stringify({ ...w.data, uitdienst: it.data.datum, reden_uitdienst: it.data.reden })]);
          else await c.query('update sor_workers set pending=false,data=$2::jsonb where id=$1', [w.id, JSON.stringify({ ...w.data, ...(it.data.functie ? { functie: it.data.functie, ...gkFields(k) } : {}), ...(it.data.loon ? { loon: it.data.loon } : {}), gewijzigd_per: it.data.datum })]);
        } else if (ok) {
          await c.query('insert into sor_workers(id,policy_id,data) values($1,$2,$3::jsonb)', [crypto.randomUUID(), p.id, JSON.stringify({ ...it.data, ...gkFields(k) })]);
        }
        if (ok) approved++;
        decisions[key] = { besluit: d.besluit, toelichting: d.toelichting, door: req.adminEmail, op: at, ...(k ? { klasse: k.klasse, klasse_omschrijving: k.omschrijving } : {}) };
        await sorAudit(c, p.id, ok ? 'mutatieregel_goedgekeurd' : 'mutatieregel_afgewezen', req.adminEmail, m.id, `${it.soort}: ${naam(who)}${d.toelichting ? ' — ' + d.toelichting : ''}`);
      }
      const done = all.every(x => decisions[x.key]), status = done ? 'afgehandeld' : 'deels_verwerkt';
      await c.query('update sor_mutations set decisions=$2::jsonb,status=$3,updated_at=now(),handled_by=$4 where id=$1', [m.id, JSON.stringify(decisions), status, req.adminEmail]);
      if (approved) await c.query('update sor_policies set updated_at=now() where id=$1', [p.id]);
      if (done) await sorAudit(c, p.id, 'mutatie_afgehandeld', req.adminEmail, m.id);
      const n = Object.values(decisions);
      return { m, p, status, done, goedgekeurd: n.filter(x => x.besluit === 'goedgekeurd').length, afgewezen: n.filter(x => x.besluit === 'afgewezen').length };
    });
    await audit(req.adminEmail, 'SOR-mutatie beoordeeld', { applicationId: out.p.application_id, detail: `${out.m.reference}: ${wanted.size} regel(s) → ${MUTATION_STATUS[out.status]}`, ip: req.ip });

    /* E-mailbevestiging pas na volledige afhandeling. Het bericht bevat geen persoonsgegevens van werknemers. */
    let mail = 'niet van toepassing';
    if (out.done) {
      const to = out.m.submitted_by, lines = [`Uw SOR-mutatie ${out.m.reference} is afgehandeld.`, `Polis: ${out.p.policy_number || '—'}`, `Goedgekeurd en verwerkt: ${out.goedgekeurd}`, `Niet verwerkt: ${out.afgewezen}`, 'Log in op het digitale mutatieformulier om de bijgewerkte arbeiderslijst te bekijken. Bij vragen kunt u contact opnemen met Inderson Insurance Brokers N.V.'];
      /* In proefmodus verlaat het bericht de server alleen voor goedgekeurde testadressen (src/mail-policy.js). */
      try {
        const r = await sendMail({ from, to: [to], subject: `SOR-mutatie ${out.m.reference} afgehandeld – Inderson Insurance Brokers N.V.`, text: lines.join('\n'), html: lines.map(l => '<p>' + l.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch])) + '</p>').join('') });
        mail = r?.id === 'proef' ? 'proef' : 'verzonden';
        await logMessage({ applicationId: out.p.application_id, channel: 'email', recipient: to, template: 'SOR-mutatiebevestiging', providerId: r?.id, status: mail });
      } catch (e) {
        mail = 'mislukt';
        await logMessage({ applicationId: out.p.application_id, channel: 'email', recipient: to, template: 'SOR-mutatiebevestiging', status: 'mislukt', error: e.message });
      }
    }
    res.json({ ok: true, status: out.status, goedgekeurd: out.goedgekeurd, afgewezen: out.afgewezen, mail });
  }, WRITE));

  router.use((e, req, res, next) => {
    if (res.headersSent) return next(e);
    if (e.status && e.status < 500) return fail(res, e.status, e.message);
    if (e.type === 'entity.parse.failed') return fail(res, 400, 'Het verzoek is onleesbaar.');
    console.error('SOR beheer:', e.message);
    return fail(res, 500, 'Het SOR-testregister kon het verzoek niet verwerken.');
  });
  return router;
}
