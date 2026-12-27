/* Stap 8 — het SOR-register in productiemodus.
   Controleert dat productie uitsluitend met uitdrukkelijke instellingen aangaat, geen testgegevens bevat,
   echte adressen accepteert, codes nooit logt en alleen op het eigen webadres bereikbaar is.
   Draait lokaal op een tijdelijke PGlite-database; er wordt niets verzonden. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'inderson.digital';
const PROD = { SOR_ENABLED: '1', SOR_ORIGIN: 'https://' + HOST, RESEND_API_KEY: 're_test_niet_echt', APP_SECRET: 'p'.repeat(40),
  DATABASE_URL: 'postgresql://app:geheim@db.example.test/inderson', MAIL_DRY_RUN: '', SOR_STAGING_ENABLED: '', MAIL_TEST_RECIPIENTS: '' };
Object.assign(process.env, PROD);
const { createSorRouter, initSor, registerPending, validateSorApplication, sorMode, sorHost } = await import('../src/sor.js');
const { createSorAdminRouter } = await import('../src/sor-admin.js');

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
function call(port, method, p, { body, cookie, host = HOST, origin = 'https://' + HOST, role } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ port, method, path: p, headers: { host, origin, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...(cookie ? { cookie } : {}), ...(role ? { 'x-test-role': role } : {}) } }, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => { let json = {}; try { json = JSON.parse(text); } catch { /* geen JSON */ }
        resolve({ status: res.statusCode, json, cookie: (res.headers['set-cookie'] || [])[0]?.split(';')[0] }); });
    });
    req.on('error', reject); if (data) req.write(data); req.end();
  });
}

test('Productiemodus gaat alleen aan met volledige, uitdrukkelijke instellingen', () => {
  const mode = extra => {
    const r = spawnSync(process.execPath, ['-e', "import('./src/sor.js').then(m=>process.stdout.write('['+m.sorMode+']'))"], { cwd: ROOT, env: { ...process.env, ...PROD, ...extra }, encoding: 'utf8' });
    return /\[(.*)\]/.exec(r.stdout)?.[1];
  };
  assert.equal(mode({}), 'productie');
  assert.equal(mode({ SOR_ENABLED: '' }), '', 'niet ingeschakeld');
  assert.equal(mode({ MAIL_DRY_RUN: '1' }), '', 'proefmodus e-mail');
  assert.equal(mode({ RESEND_API_KEY: '' }), '', 'geen e-mailkoppeling');
  assert.equal(mode({ DATABASE_URL: '' }), '', 'geen database');
  assert.equal(mode({ APP_SECRET: 'kort' }), '', 'te korte sleutel');
  assert.equal(mode({ SOR_ORIGIN: '' }), '', 'geen webadres');
  assert.equal(mode({ SOR_ORIGIN: 'http://inderson.digital' }), '', 'geen https');
  assert.equal(mode({ SOR_ORIGIN: 'https://iib-staging-20261226.onrender.com' }), '', 'testadres is geen productie');
  assert.equal(mode({ SOR_STAGING_ENABLED: '1' }), '', 'testschakelaar en productie gaan niet samen');
});

test('SOR in productie: geen testgegevens, echte adressen, geen codes in de logs', async () => {
  assert.equal(sorMode, 'productie'); assert.equal(sorHost, HOST);
  const db = new PGlite(); await db.exec(BASE);
  const pool = adapter(db), mails = [], logs = [];
  const original = { info: console.info, log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(original)) console[k] = (...a) => logs.push(a.join(' '));
  const sendMail = async m => { mails.push(m); return { id: 'resend-' + mails.length }; };
  const guard = (handler, roles = ['administrator', 'medewerker', 'auditor']) => async (req, res, next) => {
    try { const role = req.get('x-test-role'); if (!role) return res.status(401).json({ ok: false }); if (!roles.includes(role)) return res.status(403).json({ ok: false });
      req.adminEmail = 'beheer@example.org'; req.adminRole = role; await handler(req, res, next); } catch (e) { next(e); }
  };
  const app = express(); app.set('trust proxy', 1);
  app.use('/api/sor', createSorRouter({ pool, isReady: () => true, sendMail, from: 'IIB <aanvragen@inderson.digital>' }));
  app.use('/api/admin/sor', createSorAdminRouter({ pool, isReady: () => true, guard, sendMail, from: 'IIB <aanvragen@inderson.digital>' }));
  const server = app.listen(0), port = server.address().port;
  try {
    /* alleen op het eigen webadres */
    const status = await call(port, 'GET', '/api/sor/status');
    assert.deepEqual(status.json, { ok: true, register: 'gereed', omgeving: 'productie' });
    assert.equal((await call(port, 'GET', '/api/sor/status', { host: 'iib-staging-20261226.onrender.com' })).status, 404);
    assert.equal((await call(port, 'POST', '/api/sor/login/start', { body: { email: 'a@b.sr' }, origin: 'https://iib-staging-20261226.onrender.com' })).status, 403);
    assert.equal((await call(port, 'GET', '/api/admin/sor/policies', { host: 'elders.example', role: 'administrator' })).status, 404);

    /* geen fictieve testpolissen in productie */
    await initSor(pool);
    assert.equal((await db.query('select count(*)::int as n from sor_policies')).rows[0].n, 0);
    assert.equal((await db.query('select count(*)::int as n from applications')).rows[0].n, 0);
    await call(port, 'POST', '/api/sor/login/start', { body: { email: 'test@example.invalid' } });
    assert.equal(mails.length, 0, 'testadres heeft in productie geen dossier');

    /* een echte werkgever: aanvraag → controle → activering → inloggen per e-mail */
    const email = 'administratie@voorbeeldbedrijf.sr', appId = crypto.randomUUID(), sign = { naam: 'D. Directeur', functie: 'Directeur', akkoord: true };
    await db.query("insert into applications(id,reference,code,product,applicant_name,applicant_email,fields) values($1,'SOR-261227-090000','SOR','SOR-arbeiderslijst','Voorbeeldbedrijf N.V.',$2,'[]'::jsonb)", [appId, email]);
    await registerPending(pool, appId, validateSorApplication({ bedrijf: { naam: 'Voorbeeldbedrijf N.V.', email }, ondertekenaar: sign,
      werknemers: [{ naam: 'Een', voornaam: 'Eva', geb: '03-04-1991', g: 'V', functie: 'Boekhouder' }] }, email));
    await call(port, 'POST', '/api/sor/login/start', { body: { email } });
    assert.equal(mails.length, 0, 'vóór activering door IIB geen toegang');
    const admin = (method, p, body, role = 'medewerker') => call(port, method, '/api/admin/sor' + p, { body, role });
    const policy = (await admin('GET', '/policies')).json.items[0];
    const worker = (await admin('GET', '/policies/' + policy.id)).json.workers[0];
    assert.equal((await admin('POST', `/workers/${worker.id}/class`, { klasse: worker.voorstel.i })).status, 200);
    assert.equal((await admin('POST', `/policies/${policy.id}/activate`, { policyNumber: 'SOR-2027-0001', confirm: true })).status, 200);

    await call(port, 'POST', '/api/sor/login/start', { body: { email } });
    assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, [email]);
    assert.match(mails[0].subject, /inlogcode/i); assert.doesNotMatch(mails[0].subject + mails[0].text, /test/i);
    const code = /\b\d{6}\b/.exec(mails[0].text)[0];
    assert.equal(logs.some(l => l.includes(code)), false, 'de inlogcode staat niet in de logs');
    const login = await call(port, 'POST', '/api/sor/login/verify', { body: { email, code } });
    assert.equal(login.status, 200);

    /* mutatie indienen en afhandelen; de werkgever krijgt een echte bevestiging */
    const list = (await call(port, 'GET', `/api/sor/policies/${policy.id}/workers`, { cookie: login.cookie })).json.data.werknemers;
    const sent = await call(port, 'POST', `/api/sor/policies/${policy.id}/mutations`, { cookie: login.cookie, body: { idempotencyKey: crypto.randomUUID(), ondertekenaar: sign,
      royementen: [], wijzigingen: [{ w: list[0].w, datum: '01-12-2026', loon: '12000' }], aanmeldingen: [] } });
    assert.equal(sent.status, 200);
    const mid = (await admin('GET', '/mutations')).json.items[0].id;
    const done = await admin('POST', `/mutations/${mid}/decisions`, { besluiten: [{ key: 'wij:0', besluit: 'goedgekeurd' }] });
    assert.equal(done.json.status, 'afgehandeld'); assert.equal(done.json.mail, 'verzonden');
    assert.deepEqual(mails.at(-1).to, [email]);
    assert.equal(logs.some(l => /\b\d{6}\b/.test(l) && /code/i.test(l)), false);
  } finally { Object.assign(console, original); server.close(); await db.close(); }
});
