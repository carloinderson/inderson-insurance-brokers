import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDispatcher } from '../src/whatsapp-test-dispatcher.js';
const base = { applicationId: 'test-1', to: '+597 8184241' };
const data = { reference: 'IIB-20261223-CON002', applicant_name: 'Technische test - GEEN ECHTE AANVRAAG', applicant_phone: '8184241', whatsapp_opt_in: true };
function harness({ env = {}, item = data, failure = false, missingId = false } = {}) {
  const calls = [], logs = [];
  const d = createTestDispatcher({
    env: { WHATSAPP_MODE: 'test', WHATSAPP_PHONE_NUMBER_ID: '1526288553901872', WHATSAPP_TOKEN: 'fake-unit-test-only', ...env },
    getApplication: async () => item,
    logMessage: async x => logs.push(x),
    fetchImpl: async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return { ok: !failure, status: failure ? 401 : 200, json: async () => failure ? { error: { code: 190 } } : missingId ? {} : { messages: [{ id: 'wamid.fake' }] } };
    }
  });
  return { ...d, calls, logs };
}
test('NL ontvangst: exacte test-ID, ontvanger, taal en twee parameters', async () => {
  const h = harness();
  await h.sendTemplate({ ...base, template: 'aanvraag_ontvangen', parameters: ['persoonlijke naam','ander dossier','privaat product'] });
  assert.equal(h.calls.length, 1);
  const {url,body}=h.calls[0];
  assert.equal(url, 'https://graph.facebook.com/v22.0/1526288553901872/messages');
  assert.equal(body.to,'5978184241');
  assert.equal(body.template.name,'iib_aanvraag_ontvangen');
  assert.equal(body.template.language.code,'nl');
  assert.deepEqual(body.template.components[0].parameters.map(p=>p.text),['IIB Praktijktest',data.reference]);
  assert.equal(h.logs[0].status,'verzonden');
});
test('NL status: drie parameters, statuslabel en log', async () => {
  const h = harness();
  await h.sendTemplate({ ...base, template:'aanvraag_status', parameters:[data.reference,'In behandeling'] });
  assert.equal(h.calls[0].body.template.name,'iib_aanvraag_status');
  assert.deepEqual(h.calls[0].body.template.components[0].parameters.map(p=>p.text),['IIB Praktijktest',data.reference,'In behandeling']);
  assert.equal(h.logs[0].providerId,'wamid.fake');
});
for (const [label, overrides, input] of [
  ['productiemodus geweigerd',{env:{WHATSAPP_MODE:'production'}},{}],
  ['productienummer-ID geweigerd',{env:{WHATSAPP_PHONE_NUMBER_ID:'508042882387846'}},{}],
  ['ontbrekend token geweigerd',{env:{WHATSAPP_TOKEN:''}},{}],
  ['ander ontvangernummer geweigerd',{}, {to:'5978944422'}],
  ['geen toestemming geweigerd',{item:{...data,whatsapp_opt_in:false}},{}],
  ['echt dossier geweigerd',{item:{...data,applicant_name:'Klant'}},{}],
  ['afwijkend dossiernummer geweigerd',{item:{...data,reference:'PRIVATE'}},{}],
  ['onjuiste dossierontvanger geweigerd',{item:{...data,applicant_phone:'8944422'}},{}],
  ['niet-toegestaan sjabloon geweigerd',{}, {template:'hello_world'}],
  ['ongeldig statuslabel geweigerd',{}, {template:'aanvraag_status',parameters:[data.reference,'gevoelige data']}]
]) test(label, async () => {
  const h = harness(overrides);
  assert.deepEqual(await h.sendTemplate({...base,template:'aanvraag_ontvangen',...input}),{skipped:true});
  assert.equal(h.calls.length,0);
});
test('API-fout wordt gelogd, geen succesmelding', async () => {
  const h = harness({failure:true});
  await assert.rejects(h.sendTemplate({...base,template:'aanvraag_ontvangen'}), /HTTP 401; code 190/);
  assert.equal(h.logs[0].status,'mislukt');
});
test('Ontbrekende bericht-ID wordt niet als verzonden gelogd', async () => {
  const h=harness({missingId:true});
  await assert.rejects(h.sendTemplate({...base,template:'aanvraag_ontvangen'}));
  assert.equal(h.logs[0].status,'mislukt');
});
