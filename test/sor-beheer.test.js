/* Stap 6 — SOR-beheerportaal: polisactivering, gevarenklassen, mutatieworkflow en autorisaties.
   Draait volledig lokaal op een tijdelijke PGlite-database met fictieve gegevens. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';

const HOST = 'iib-staging-20261226.onrender.com';
process.env.SOR_STAGING_ENABLED = '1';
process.env.MAIL_DRY_RUN = '1';
process.env.APP_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'postgresql://test:test@dpg-dco4fhcs728c73fvnnk0-a/iib_sor_staging_db_20261226';
const { createSorRouter, initSor, registerPending, validateSorApplication, sorEnabled } = await import('../src/sor.js');
const { createSorAdminRouter } = await import('../src/sor-admin.js');
const { klassen } = await import('../src/sor-klassen.js');

const BASE = `
  create table applications (id uuid primary key, reference varchar(64) not null unique, code varchar(8) not null, product text not null,
    applicant_name text, applicant_email text, applicant_phone text, status varchar(32) not null default 'nieuw', fields jsonb not null,
    attachment_count integer not null default 0, whatsapp_opt_in boolean not null default false,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz, deleted_by text);
  create table status_history (id bigserial primary key, application_id uuid not null references applications(id), old_status varchar(32),
    new_status varchar(32) not null, note text, changed_by text not null, created_at timestamptz not null default now());`;

/* Minimale pg-adapter rond PGlite (één verbinding; transacties lopen na elkaar). */
function adapter(db) {
  const query = async (sql, params) => {
    if (!params?.length && sql.includes(';')) { const r = await db.exec(sql); const last = r.at(-1) || { rows: [] }; return { rows: last.rows || [], rowCount: (last.rows || []).length }; }
    const r = await db.query(sql, params);
    return { rows: r.rows, rowCount: r.rows.length || r.affectedRows || 0 };
  };
  return { query, connect: async () => ({ query, release() {} }) };
}
function call(port, method, path, { body, cookie, role, email = 'beheer@example.invalid' } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ port, method, path, headers: { host: HOST, origin: 'https://' + HOST, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...(cookie ? { cookie } : {}), ...(role ? { 'x-test-role': role, 'x-test-email': email } : {}) } }, res => {
      let raw = ''; res.on('data', c => raw += c); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw || '{}'), cookie: (res.headers['set-cookie'] || [])[0]?.split(';')[0] }));
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('SOR-beheerportaal: activering, gevarenklassen en mutatieworkflow', async () => {
  assert.equal(sorEnabled, true);
  const db = new PGlite(); await db.exec(BASE);
  const pool = adapter(db), mails = [], logged = [], audits = [];
  await initSor(pool);
  const sendMail = async m => { mails.push(m); return { id: 'proef' }; };
  /* Testautorisatie: de rol komt uit een header; de echte sessiecontrole (src/auth.js) blijft ongemoeid. */
  const guard = (handler, roles = ['administrator', 'medewerker', 'auditor']) => async (req, res, next) => {
    try {
      const role = req.get('x-test-role');
      if (!role) return res.status(401).json({ ok: false, error: 'Niet aangemeld' });
      if (!roles.includes(role)) return res.status(403).json({ ok: false, error: 'Onvoldoende rechten' });
      req.adminEmail = req.get('x-test-email'); req.adminRole = role; await handler(req, res, next);
    } catch (e) { next(e); }
  };
  const app = express(); app.set('trust proxy', 1);
  app.use('/api/sor', createSorRouter({ pool, isReady: () => true, sendMail, from: 'test' }));
  app.use('/api/admin/sor', createSorAdminRouter({ pool, isReady: () => true, guard, sendMail, from: 'test', audit: async (...a) => audits.push(a), logMessage: async x => logged.push(x) }));
  const server = app.listen(0); const port = server.address().port;
  const admin = (method, path, body, role = 'medewerker') => call(port, method, '/api/admin/sor' + path, { body, role });
  try {
    /* --- autorisaties --- */
    assert.equal((await call(port, 'GET', '/api/admin/sor/policies')).status, 401);
    assert.equal((await admin('GET', '/policies', undefined, 'auditor')).status, 200);

    /* --- nieuwe aanvraag wacht op activering --- */
    const appId = crypto.randomUUID(), email = 'werkgever@example.invalid';
    await db.query("insert into applications(id,reference,code,product,applicant_name,applicant_email,fields) values($1,'IIB-20261226-SOR001','SOR','SOR-arbeiderslijst','Nieuw Testbedrijf N.V.',$2,'[]'::jsonb)", [appId, email]);
    const sor = validateSorApplication({ bedrijf: { naam: 'Nieuw Testbedrijf N.V.', email }, ondertekenaar: { naam: 'T. Tester', functie: 'Directeur', akkoord: true },
      werknemers: [{ naam: 'Alfa', voornaam: 'Anna', geb: '02-03-1990', g: 'V', functie: 'Boekhouder' }, { naam: 'Beta', voornaam: 'Ben', geb: '04-05-1985', g: 'M', functie: 'Onbekende functie xyz' }] }, email);
    await registerPending(pool, appId, sor);
    let list = (await admin('GET', '/policies?status=wacht')).json;
    assert.equal(list.items.length, 1); assert.deepEqual(list.counts, { actief: 3, wacht: 1 });
    const policy = list.items[0]; assert.equal(policy.unclassified, 2);
    let detail = (await admin('GET', '/policies/' + policy.id)).json;
    assert.equal(detail.workers[0].voorstel.klasse, '5'); assert.equal(detail.workers[1].voorstel, null);

    /* activeren kan pas na controle van alle gevarenklassen */
    const activate = { policyNumber: 'sor-test-100', confirm: true };
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, activate)).status, 409);
    assert.equal((await admin('POST', `/workers/${detail.workers[0].id}/class`, { klasse: detail.workers[0].voorstel.i }, 'auditor')).status, 403);
    for (const w of detail.workers) assert.equal((await admin('POST', `/workers/${w.id}/class`, { klasse: w.voorstel?.i ?? 0 })).status, 200);
    assert.equal((await admin('POST', `/workers/${detail.workers[0].id}/class`, { klasse: 9999 })).status, 400);
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, { ...activate, confirm: false })).status, 400);
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, { policyNumber: 'SOR-TEST-001', confirm: true })).status, 409, 'bestaand polisnummer');
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, activate)).status, 200);
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, activate)).status, 409);

    /* --- klant logt in en dient een mutatie in --- */
    await call(port, 'POST', '/api/sor/login/start', { body: { email } });
    const code = /\d{6}/.exec(mails.at(-1).text)[0];
    const cookie = (await call(port, 'POST', '/api/sor/login/verify', { body: { email, code } })).cookie;
    const customer = (method, path, body) => call(port, method, '/api/sor' + path, { body, cookie });
    assert.equal((await customer('GET', '/policies')).json.policies[0].policy_number, 'SOR-TEST-100');
    const before = (await customer('GET', `/policies/${policy.id}/workers`)).json.data.werknemers;
    const [anna, ben] = before;
    const mutation = { idempotencyKey: crypto.randomUUID(), ondertekenaar: { naam: 'T. Tester', functie: 'Directeur', akkoord: true },
      royementen: [{ w: ben.w, datum: '20-12-2026', reden: 'Eigen vertrek' }],
      wijzigingen: [{ w: anna.w, datum: '01-12-2026', functie: 'Chauffeur', loon: '9500' }],
      aanmeldingen: [{ naam: 'Gamma', voornaam: 'Gina', geb: '06-07-1995', g: 'V', functie: 'Receptioniste', loon: '7000', indienst: '15-12-2026' },
        { naam: 'Delta', voornaam: 'Dirk', geb: '08-09-1992', g: 'M', functie: 'Magazijnmedewerker', loon: '7500', indienst: '15-12-2026' }] };
    const submitted = await customer('POST', `/policies/${policy.id}/mutations`, mutation);
    assert.equal(submitted.status, 200);

    /* --- beoordeling in het portaal --- */
    const mlist = (await admin('GET', '/mutations?status=nieuw')).json;
    assert.equal(mlist.items.length, 1); assert.equal(mlist.items[0].aanmeldingen, 2);
    const mid = mlist.items[0].id;
    let m = (await admin('GET', '/mutations/' + mid)).json.mutation;
    assert.equal(m.items.length, 4); assert.equal(m.items.find(x => x.key === 'wij:0').klasseNodig, true);
    assert.equal((await admin('POST', `/mutations/${mid}/start`, {}, 'auditor')).status, 403);
    assert.equal((await admin('POST', `/mutations/${mid}/start`, {})).status, 200);
    assert.equal((await admin('POST', `/mutations/${mid}/start`, {})).status, 409);
    const decide = besluiten => admin('POST', `/mutations/${mid}/decisions`, { besluiten });
    assert.equal((await decide([{ key: 'aan:1', besluit: 'afgewezen' }])).status, 400, 'afwijzing vereist toelichting');
    assert.equal((await decide([{ key: 'wij:0', besluit: 'goedgekeurd' }])).status, 400, 'functiewijziging vereist gevarenklasse');
    assert.equal((await decide([{ key: 'aan:9', besluit: 'goedgekeurd', klasse: 0 }])).status, 400);

    /* zolang niets is goedgekeurd, blijft de lijst van de klant ongewijzigd */
    let now = (await customer('GET', `/policies/${policy.id}/workers`)).json.data.werknemers;
    assert.equal(now.length, 2); assert.equal(now.find(x => x.w === anna.w).f, 'Boekhouder');

    const chauffeur = m.items.find(x => x.key === 'wij:0').voorstel.i;
    let r = await decide([{ key: 'wij:0', besluit: 'goedgekeurd', klasse: chauffeur }, { key: 'aan:1', besluit: 'afgewezen', toelichting: 'Kopie ID-bewijs ontbreekt' }]);
    assert.equal(r.status, 200); assert.equal(r.json.status, 'deels_verwerkt'); assert.equal(mails.length, 1, 'nog geen bevestiging');
    assert.equal((await decide([{ key: 'wij:0', besluit: 'afgewezen', toelichting: 'dubbel' }])).status, 409, 'regel is al beoordeeld');
    /* een afgewezen aanmelding mag opnieuw worden ingediend terwijl de rest nog loopt */
    const again = await customer('POST', `/policies/${policy.id}/mutations`, { ...mutation, idempotencyKey: crypto.randomUUID(), royementen: [], wijzigingen: [], aanmeldingen: [mutation.aanmeldingen[1]] });
    assert.equal(again.status, 200);
    r = await decide([{ key: 'roy:0', besluit: 'goedgekeurd' }, { key: 'aan:0', besluit: 'goedgekeurd', klasse: 5 }]);
    assert.equal(r.json.status, 'afgehandeld'); assert.equal(r.json.goedgekeurd, 3); assert.equal(r.json.afgewezen, 1); assert.equal(r.json.mail, 'proef');
    assert.equal((await decide([{ key: 'roy:0', besluit: 'goedgekeurd' }])).status, 409, 'afgehandeld is definitief');

    /* --- e-mailbevestiging zonder persoonsgegevens, logboek en historie --- */
    const mail = mails.at(-1);
    assert.deepEqual(mail.to, [email]); assert.match(mail.subject, /afgehandeld/); assert.doesNotMatch(mail.text, /Gamma|Alfa|Beta|Delta/);
    assert.equal(logged.at(-1).template, 'SOR-mutatiebevestiging');
    m = (await admin('GET', '/mutations/' + mid)).json;
    assert.equal(m.mutation.status, 'afgehandeld'); assert.equal(m.mutation.items.every(x => x.besluit), true);
    assert.ok(m.history.some(h => h.action === 'mutatie_afgehandeld')); assert.ok(m.history.some(h => h.action === 'mutatieregel_afgewezen' && /ID-bewijs/.test(h.detail)));
    assert.ok(audits.some(a => a[1] === 'SOR-mutatie beoordeeld'));

    /* --- de werknemerslijst is definitief bijgewerkt --- */
    now = (await customer('GET', `/policies/${policy.id}/workers`)).json.data.werknemers;
    assert.deepEqual(now.map(x => x.n).sort(), ['Alfa', 'Gamma']);
    assert.equal(now.find(x => x.w === anna.w).f, 'Chauffeur'); assert.equal(now.every(x => x.p === false), true);
    detail = (await admin('GET', '/policies/' + policy.id)).json;
    const stored = Object.fromEntries(detail.workers.map(w => [w.data.naam, w]));
    assert.equal(stored.Beta.active, false); assert.equal(stored.Beta.data.uitdienst, '20-12-2026');
    assert.equal(stored.Alfa.data.loon, '9500'); assert.equal(stored.Alfa.data.gk, klassen[chauffeur].klasse);
    assert.equal(stored.Gamma.data.gk, klassen[5].klasse); assert.equal(stored.Gamma.data.gk_bron, 'medewerker');
    assert.equal(detail.mutations.length, 2);

    /* --- deactiveren: alleen de administrator; de klanttoegang vervalt direct --- */
    const off = { confirm: true, toelichting: 'Polis beëindigd (test)' };
    assert.equal((await admin('POST', `/policies/${policy.id}/deactivate`, off)).status, 403);
    assert.equal((await admin('POST', `/policies/${policy.id}/deactivate`, off, 'administrator')).status, 200);
    assert.equal((await customer('GET', `/policies/${policy.id}/workers`)).status, 404);

    /* --- afscherming: buiten de testhost bestaat het portaal niet --- */
    const other = await new Promise(resolve => http.get({ port, path: '/api/admin/sor/policies', headers: { host: 'inderson.digital', 'x-test-role': 'administrator' } }, res => { res.resume(); resolve(res.statusCode); }));
    assert.equal(other, 404);
  } finally { server.close(); await db.close(); }
});
