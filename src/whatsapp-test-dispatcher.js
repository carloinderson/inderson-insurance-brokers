const TEST_PHONE_ID = '1526288553901872';
const TEST_RECIPIENT = '5978184241';
const TEST_NAME = 'IIB Praktijktest';
const STATUS_LABELS = ['Nieuw','In behandeling','Wacht op klant','Doorgestuurd','Afgerond','Afgewezen'];
export function normalizePhone(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 7) return '597' + d;
  if (d.length < 8 || d.length > 15) return '';
  return d;
}
export function createTestDispatcher({ getApplication, logMessage, env = process.env, fetchImpl = (...args) => fetch(...args) }) {
  const token = () => String(env.WHATSAPP_TOKEN || '').trim();
  const configured = () => env.WHATSAPP_MODE === 'test' &&
    String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim() === TEST_PHONE_ID && Boolean(token());
  async function sendTemplate({ applicationId, to, template, parameters = [] }) {
    to = normalizePhone(to);
    if (!configured() || to !== TEST_RECIPIENT || !applicationId) return { skipped: true };
    if (!['aanvraag_ontvangen','aanvraag_status'].includes(template)) return { skipped: true };
    const item = await getApplication(applicationId);
    if (!item || item.whatsapp_opt_in !== true ||
       normalizePhone(item.applicant_phone) !== TEST_RECIPIENT ||
       !/^technische test\b/i.test(String(item.applicant_name || ''))) return { skipped: true };
    const reference = String(item.reference || '');
    if (!/^IIB-\d{8}-[A-Z]+\d+$/.test(reference)) return { skipped: true };
    const name = 'iib_' + template;
    const values = [TEST_NAME, reference];
    if (template === 'aanvraag_status') {
      const label = STATUS_LABELS.find(s => s.toLowerCase() === String(parameters[1] || '').trim().toLowerCase());
      if (!label) return { skipped: true };
      values.push(label);
    }
    const log = { applicationId, channel: 'whatsapp', recipient: to, template: name + ' (test: nl)' };
    let id;
    try {
      const r = await fetchImpl('https://graph.facebook.com/v22.0/' + TEST_PHONE_ID + '/messages', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template',
          template: { name, language: { code: 'nl' }, components: [
            { type: 'body', parameters: values.map(text => ({ type: 'text', text })) }
          ] } }),
        signal: AbortSignal.timeout(20000)
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('WhatsApp HTTP ' + r.status + '; code ' + (Number(j?.error?.code) || 0));
      id = j.messages?.[0]?.id;
      if (!id) throw new Error('WhatsApp: bericht-ID ontbreekt');
    } catch (e) {
      // Never persist secrets or arbitrary provider response bodies.
      const safe = /^WhatsApp(?: HTTP \d+; code \d+|: bericht-ID ontbreekt)$/.test(String(e.message))
        ? String(e.message) : 'WhatsApp: verzending niet bevestigd';
      await logMessage({ ...log, status: 'mislukt', error: safe });
      throw new Error(safe);
    }
    await logMessage({ ...log, providerId: id, status: 'verzonden' });
    return { id };
  }
  return { configured, sendTemplate };
}
