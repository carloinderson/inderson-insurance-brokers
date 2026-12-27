/* Stap 7 — integrale acceptatie- en beveiligingstests.
   1. Klantzijde SOR: dossierafscherming, eenmalige codes, pogingenlimieten, dubbele indiening, herkomstcontrole.
   2. Webserver: beveiligingsheaders, afgeschermde serverbestanden en beheer-API zonder sessie.
   Draait volledig lokaal met fictieve gegevens (tijdelijke PGlite-database; server zonder database). */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';

const HOST = 'iib-staging-20261226.onrender.com';
process.env.SOR_STAGING_ENABLED = '1';
process.env.MAIL_DRY_RUN = '1';
process.env.APP_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'postgresql://test:test@dpg-dco4fhcs728c73fvnnk0-a/iib_sor_staging_db_20261226';
process.env.MAIL_TEST_RECIPIENTS = 'Testpostbus <testpostbus@example.org>';
const { createSorRouter, initSor, registerPending, validateSorApplication } = await import('../src/sor.js');
const { realDelivery } = await import('../src/mail-policy.js');

const BASE = `
  create table applications (id uuid primary key, reference varchar(64) not null unique, code varchar(8) not null, product text not null,
    applicant_name text, applicant_email text, applicant_phone text, status varchar(32) not null default 'nieuw', fields jsonb not null,
    attachment_count integer not null default 0, whatsapp_opt_in boolean not null default false,
    created_at timestamptz not null default now(), updated_at timestamptz not null default now(), deleted_at timestamptz, deleted_by text);
  create table status_history (id bigserial primary key, application_id uuid not null references applications(id), old_status varchar(32),
    new_status varchar(32) not null, note text, changed_by text not null, created_at timestamptz not null default now());`;
function adapter(db) {
  const query = async (sql, params) => {
    if (!params?.length && sql.includes(';')) { const r = await db.exec(sql); const last = r.at(-1) || { rows: [] }; return { rows: last.rows || [], rowCount: (last.rows || []).length }; }
    const r = await db.query(sql, params);
    return { rows: r.rows, rowCount: r.rows.length || r.affectedRows || 0 };
  };
  return { query, connect: async () => ({ query, release() {} }) };
}
function call(port, method, path, { body, cookie, host = HOST, origin = 'https://' + HOST, type = 'application/json', raw } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw ?? (body === undefined ? null : JSON.stringify(body));
    const req = http.request({ port, method, path, headers: { host, ...(origin ? { origin } : {}), ...(data ? { 'content-type': type, 'content-length': Buffer.byteLength(data) } : {}), ...(cookie ? { cookie } : {}) } }, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => { let json = {}; try { json = JSON.parse(text); } catch { /* geen JSON */ }
        resolve({ status: res.statusCode, json, headers: res.headers, cookie: (res.headers['set-cookie'] || [])[0]?.split(';')[0] }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('SOR klantzijde: afscherming, eenmalige codes en limieten', async () => {
  const db = new PGlite(); await db.exec(BASE);
  const pool = adapter(db), mails = [];
  await initSor(pool);
  const app = express(); app.set('trust proxy', 1);
  app.use('/api/sor', createSorRouter({ pool, isReady: () => true, sendMail: async m => { mails.push(m); return { id: 'proef' }; }, from: 'test' }));
  const server = app.listen(0), port = server.address().port;
  const api = (method, p, opt) => call(port, method, '/api/sor' + p, opt);
  const codeFor = async email => { const n = mails.length; await api('POST', '/login/start', { body: { email } }); return mails.length > n ? /\d{6}/.exec(mails.at(-1).text)[0] : null; };
  /* De wachttijd van 60 seconden tussen twee codes wordt in de test overgeslagen door het uitgiftetijdstip terug te zetten. */
  const cooldown = email => db.query("update sor_codes set issued_at=now()-interval '2 minutes' where email=$1", [email]);
  try {
    /* --- herkomst- en hostcontrole --- */
    assert.equal((await api('GET', '/status', { host: 'inderson.digital' })).status, 404, 'buiten de testhost bestaat het register niet');
    assert.equal((await api('POST', '/login/start', { body: { email: 'test@example.invalid' }, origin: 'https://kwaadaardig.example' })).status, 403);
    assert.equal((await api('POST', '/login/start', { raw: '{"email":"test@example.invalid"}', type: 'text/plain' })).status, 403);
    assert.equal(mails.length, 0);

    /* --- geen informatie over welke adressen bestaan; alleen fictieve adressen krijgen een code --- */
    const known = await api('POST', '/login/start', { body: { email: 'test@example.invalid' } });
    const unknown = await api('POST', '/login/start', { body: { email: 'onbekend@example.invalid' } });
    const real = await api('POST', '/login/start', { body: { email: 'iemand@example.com' } });
    assert.deepEqual(known.json, unknown.json); assert.deepEqual(known.json, real.json);
    assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, ['test@example.invalid']);
    const code = /\d{6}/.exec(mails[0].text)[0];
    /* binnen 60 seconden komt er geen tweede code */
    assert.equal(await codeFor('test@example.invalid'), null);

    /* --- foute code geweigerd, juiste code eenmalig bruikbaar --- */
    const wrong = code === '000000' ? '000001' : '000000';
    assert.equal((await api('POST', '/login/verify', { body: { email: 'test@example.invalid', code: wrong } })).status, 401);
    assert.equal((await api('POST', '/login/verify', { body: { email: 'other@example.invalid', code } })).status, 401, 'code is aan het adres gebonden');
    const login = await api('POST', '/login/verify', { body: { email: 'test@example.invalid', code } });
    assert.equal(login.status, 200);
    assert.match(login.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Strict/);
    assert.equal((await api('POST', '/login/verify', { body: { email: 'test@example.invalid', code } })).status, 401, 'code kan niet opnieuw worden gebruikt');
    const cookie = login.cookie;

    /* --- dossierafscherming per werkgever --- */
    assert.equal((await api('GET', '/policies')).status, 401);
    assert.equal((await api('GET', '/policies', { cookie: 'iib_sor=' + 'A'.repeat(43) })).status, 401, 'verzonnen sessie');
    const mine = (await api('GET', '/policies', { cookie })).json.policies;
    assert.deepEqual(mine.map(p => p.policy_number), ['SOR-TEST-001', 'SOR-TEST-002']);
    const foreign = (await db.query("select id from sor_policies where policy_number='SOR-TEST-003'")).rows[0].id;
    const foreignWorker = (await db.query('select id from sor_workers where policy_id=$1', [foreign])).rows[0].id;
    assert.equal((await api('GET', `/policies/${foreign}/workers`, { cookie })).status, 404, 'dossier van een andere werkgever');
    const sign = { naam: 'P. Proef', functie: 'HR', akkoord: true };
    const steal = { idempotencyKey: crypto.randomUUID(), ondertekenaar: sign, royementen: [{ w: foreignWorker, datum: '20-12-2026', reden: 'Ontslag' }], wijzigingen: [], aanmeldingen: [] };
    assert.equal((await api('POST', `/policies/${foreign}/mutations`, { cookie, body: steal })).status, 404);
    assert.equal((await api('POST', `/policies/${mine[0].id}/mutations`, { cookie, body: steal })).status, 404, 'werknemer van een andere polis');
    assert.equal((await db.query('select count(*)::int as n from sor_mutations')).rows[0].n, 0);

    /* een aanvraag die nog niet door IIB is geactiveerd, geeft geen toegang */
    const appId = crypto.randomUUID();
    await db.query("insert into applications(id,reference,code,product,applicant_name,applicant_email,fields) values($1,'IIB-20261226-SOR050','SOR','SOR-arbeiderslijst','Wachtend Bedrijf N.V.','test@example.invalid','[]'::jsonb)", [appId]);
    await registerPending(pool, appId, validateSorApplication({ bedrijf: { naam: 'Wachtend Bedrijf N.V.', email: 'test@example.invalid' }, ondertekenaar: sign,
      werknemers: [{ naam: 'Wacht', voornaam: 'Willem', geb: '01-01-1991', g: 'M', functie: 'Chauffeur' }] }, 'test@example.invalid'));
    assert.equal((await api('GET', '/policies', { cookie })).json.policies.length, 2);
    /* een gewist aanvraagdossier beëindigt de toegang tot de polis */
    await db.query("update applications set deleted_at=now() where reference='IIB-20261226-SOR901'");
    assert.deepEqual((await api('GET', '/policies', { cookie })).json.policies.map(p => p.policy_number), ['SOR-TEST-001']);

    /* --- invoercontrole en dubbele indiening --- */
    const workers = (await api('GET', `/policies/${mine[0].id}/workers`, { cookie })).json.data.werknemers;
    const submit = body => api('POST', `/policies/${mine[0].id}/mutations`, { cookie, body });
    const valid = { idempotencyKey: crypto.randomUUID(), ondertekenaar: sign, royementen: [{ w: workers[0].w, datum: '20-12-2026', reden: 'Ontslag' }], wijzigingen: [], aanmeldingen: [] };
    assert.equal((await submit({ ...valid, ondertekenaar: { ...sign, akkoord: false } })).status, 400, 'zonder digitale bevestiging');
    assert.equal((await submit({ ...valid, royementen: [] })).status, 400, 'lege mutatie');
    assert.equal((await submit({ ...valid, royementen: [{ ...valid.royementen[0], datum: '31-02-2026' }] })).status, 400, 'ongeldige datum');
    assert.equal((await submit({ ...valid, royementen: [{ ...valid.royementen[0], reden: '<script>alert(1)</script>' }] })).status, 400, 'onbekende reden');
    assert.equal((await submit({ ...valid, royementen: [], aanmeldingen: [{ naam: 'X', voornaam: 'Y', geb: '01-01-1990', g: 'M', functie: 'Chauffeur', loon: '-5', indienst: '01-12-2026' }] })).status, 400, 'negatief loon');
    const first = await submit(valid);
    assert.equal(first.status, 200); assert.equal(first.json.duplicate, false);
    const repeat = await submit(valid);
    assert.equal(repeat.json.reference, first.json.reference); assert.equal(repeat.json.duplicate, true);
    assert.equal((await submit({ ...valid, ondertekenaar: { ...sign, naam: 'Ander' } })).status, 409, 'zelfde sleutel, andere inhoud');
    assert.equal((await submit({ ...valid, idempotencyKey: crypto.randomUUID() })).status, 409, 'werknemer heeft al een mutatie in behandeling');
    assert.equal((await db.query('select count(*)::int as n from sor_mutations')).rows[0].n, 1);

    /* --- uitloggen beëindigt de sessie; een verlopen sessie wordt geweigerd --- */
    assert.equal((await api('POST', '/logout', { cookie, body: {} })).status, 200);
    assert.equal((await api('GET', '/policies', { cookie })).status, 401);
    await cooldown('test@example.invalid');
    const second = await api('POST', '/login/verify', { body: { email: 'test@example.invalid', code: await codeFor('test@example.invalid') } });
    assert.equal((await api('GET', '/policies', { cookie: second.cookie })).status, 200);
    await db.query("update sor_sessions set expires_at=now()-interval '1 minute'");
    assert.equal((await api('GET', '/policies', { cookie: second.cookie })).status, 401, 'sessie verlopen na inactiviteit');

    /* --- maximaal vijf foute pogingen per code: daarna werkt ook de juiste code niet meer --- */
    const good = await codeFor('other@example.invalid');
    const bad = good === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i++) assert.equal((await api('POST', '/login/verify', { body: { email: 'other@example.invalid', code: bad } })).status, 401);
    assert.equal((await api('POST', '/login/verify', { body: { email: 'other@example.invalid', code: good } })).status, 401, 'code geblokkeerd na vijf foute pogingen');

    /* --- goedgekeurd testadres: mag als werkgeversadres worden gebruikt; de code gaat via de mailfunctie en niet naar de logs --- */
    assert.throws(() => validateSorApplication({ bedrijf: { naam: 'Echt N.V.', email: 'iemand@example.com' }, ondertekenaar: sign, werknemers: [{ naam: 'A', voornaam: 'B', geb: '01-01-1990', g: 'M', functie: 'Chauffeur' }] }, 'iemand@example.com'), /fictieve adressen/);
    const realApp = crypto.randomUUID(), box = 'testpostbus@example.org';
    await db.query("insert into applications(id,reference,code,product,applicant_name,applicant_email,fields) values($1,'IIB-20261226-SOR060','SOR','SOR-arbeiderslijst','Postbus Testbedrijf N.V.',$2,'[]'::jsonb)", [realApp, box]);
    await registerPending(pool, realApp, validateSorApplication({ bedrijf: { naam: 'Postbus Testbedrijf N.V.', email: box }, ondertekenaar: sign, werknemers: [{ naam: 'Post', voornaam: 'Bus', geb: '01-01-1990', g: 'M', functie: 'Chauffeur' }] }, box));
    assert.equal(await codeFor(box), null, 'nog niet geactiveerd: geen code');
    await db.query("update sor_policies set active=true,policy_number='SOR-TEST-060' where application_id=$1", [realApp]);
    const boxCode = await codeFor(box);
    assert.match(boxCode, /^\d{6}$/); assert.deepEqual(mails.at(-1).to, [box]);
    assert.equal((await api('POST', '/login/verify', { body: { email: box, code: boxCode } })).status, 200);

    /* --- limiet op het aantal codeaanvragen per adres (4 per kwartier) --- */
    const sent = mails.length;
    for (let i = 0; i < 6; i++) { await cooldown('other@example.invalid'); assert.equal((await api('POST', '/login/start', { body: { email: 'other@example.invalid' } })).status, 200); }
    assert.equal(mails.length - sent, 3, 'na vier aanvragen per kwartier worden geen codes meer verstuurd');
  } finally { server.close(); await db.close(); }
});

test('Webserver: beveiligingsheaders en afgeschermde bestanden', async () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iib-accept-'));
  const port = 20000 + crypto.randomInt(20000);
  /* Zonder DATABASE_URL: de server start, maar slaat niets op en verstuurt niets. */
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, MAIL_DRY_RUN: '1', APP_SECRET: 'y'.repeat(40), DATABASE_URL: '', SOR_STAGING_ENABLED: '' };
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: 'ignore' });
  const get = (p, headers = {}) => call(port, 'GET', p, { host: 'localhost', origin: null, ...headers });
  try {
    for (let i = 0; ; i++) { try { await get('/api/status'); break; } catch (e) { if (i > 80) throw e; await new Promise(r => setTimeout(r, 100)); } }
    const home = await get('/'), beheer = await get('/beheer/'), status = await get('/api/status');
    assert.equal(home.status, 200); assert.equal(beheer.status, 200);
    for (const r of [home, beheer, status]) {
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['x-powered-by'], undefined);
      assert.match(r.headers['permissions-policy'], /camera=\(\)/);
      assert.ok(r.headers['content-security-policy']);
    }
    assert.match(beheer.headers['content-security-policy'], /script-src 'self'/); assert.match(beheer.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(beheer.headers['x-frame-options'], 'DENY'); assert.equal(beheer.headers['cache-control'], 'no-store');
    assert.match(beheer.headers['x-robots-tag'], /noindex/); assert.equal(home.headers['x-frame-options'], 'SAMEORIGIN');
    assert.equal(home.headers['strict-transport-security'], undefined, 'HSTS alleen via https');
    assert.match((await get('/', { host: 'localhost', origin: null })).headers['content-security-policy'], /object-src 'none'/);
    /* achter de https-proxy van de hostingpartij wordt HSTS meegegeven */
    const secure = await new Promise((resolve, reject) => http.get({ port, path: '/', headers: { host: 'localhost', 'x-forwarded-proto': 'https' } }, res => { res.resume(); resolve(res.headers); }).on('error', reject));
    assert.match(secure['strict-transport-security'], /max-age=31536000/);
    /* het beheerportaal bevat geen inline scripts (vereist voor de strikte Content-Security-Policy) */
    const html = fs.readFileSync(path.join(root, 'beheer', 'index.html'), 'utf8');
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>|\son[a-z]+\s*=/i);
    /* serverbestanden, instellingen en gegevens zijn niet opvraagbaar */
    for (const p of ['/server.js', '/src/db.js', '/src/sor-admin.js', '/package.json', '/.env', '/.env.example', '/.git/config', '/render.yaml', '/test/sor-acceptatie.test.js', '/data/teller.json', '/node_modules/express/package.json', '/beheer/..%2fserver.js'])
      assert.ok([400, 404].includes((await get(p)).status), p);
    /* beheer-API zonder sessie of database: nooit gegevens */
    for (const p of ['/api/admin/me', '/api/admin/applications', '/api/admin/export.csv', '/api/admin/audit', '/api/admin/sor/policies', '/api/admin/sor/mutations'])
      assert.ok([401, 404, 503].includes((await get(p)).status), p);
    assert.equal((await get('/api/sor/status')).status, 404, 'SOR-register bestaat alleen op de testomgeving');
    assert.equal((await get('/api/bestaat-niet')).status, 404);
  } finally { child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); }
});

test('E-mailbeleid: in proefmodus alleen echte verzending naar goedgekeurde testadressen', () => {
  const allowed = new Set(['testpostbus@example.org']), proef = { dryRun: true, key: 're_test', allowed };
  assert.equal(realDelivery(proef, { to: ['testpostbus@example.org'] }), true);
  assert.equal(realDelivery(proef, { to: ['Test <TestPostbus@Example.org>'] }), true);
  assert.equal(realDelivery(proef, { to: ['klant@example.com'] }), false);
  assert.equal(realDelivery(proef, { to: ['testpostbus@example.org'], cc: ['klant@example.com'] }), false, 'één niet-goedgekeurde ontvanger houdt het hele bericht tegen');
  assert.equal(realDelivery(proef, { to: ['testpostbus@example.org'], bcc: ['klant@example.com'] }), false);
  assert.equal(realDelivery(proef, { to: [] }), false);
  assert.equal(realDelivery({ ...proef, key: '' }, { to: ['testpostbus@example.org'] }), false, 'zonder sleutel wordt niets verzonden');
  assert.equal(realDelivery({ dryRun: true, key: 're_test', allowed: new Set() }, { to: ['testpostbus@example.org'] }), false);
  assert.equal(realDelivery({ dryRun: false, key: 're_test', allowed: new Set() }, { to: ['klant@example.com'] }), true, 'buiten proefmodus (productie) gewoon verzenden');
});
