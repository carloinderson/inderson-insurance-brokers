/* WhatsApp Cloud API — uitsluitend geïsoleerde proefmodus.
   Productieverzending blijft geblokkeerd tot afzonderlijke vrijgave.
   Nederlandse utility-sjablonen (concept; nog niet door Meta goedgekeurd):
   aanvraag_ontvangen: Beste {{1}}, wij hebben uw aanvraag {{2}} ontvangen
   ({{3}}). Bewaar uw referentienummer. Inderson Insurance Brokers N.V.
   aanvraag_status: Uw aanvraag {{1}} heeft een nieuwe status: {{2}}.
   Inderson Insurance Brokers N.V.
   Proefmodus verstuurt uitsluitend het Meta-sjabloon hello_world,
   zonder naam, referentie, product, status of andere dossiergegevens. */
import { logMessage, getApplication } from './db.js';

const TEST_PHONE_ID = '1526288553901872';
const TEST_RECIPIENT = '5978184241';
const token = () => String(process.env.WHATSAPP_TOKEN || '').trim();
const phoneId = () => String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
export const configured = () => process.env.WHATSAPP_MODE === 'test' &&
  phoneId() === TEST_PHONE_ID && Boolean(token());

export function normalizePhone(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 7) return `597${d}`;
  if (d.length < 8 || d.length > 15) return '';
  return d;
}

export async function sendTemplate({ applicationId, to, template }) {
  to = normalizePhone(to);
  if (!configured() || to !== TEST_RECIPIENT || !applicationId) return { skipped: true };
  if (!['aanvraag_ontvangen', 'aanvraag_status'].includes(template)) return { skipped: true };
  const item = await getApplication(applicationId);
  if (!item || item.whatsapp_opt_in !== true ||
      normalizePhone(item.applicant_phone) !== TEST_RECIPIENT ||
      !/^technische test\b/i.test(String(item.applicant_name || ''))) return { skipped: true };
  const log = { applicationId, channel: 'whatsapp', recipient: to, template: `${template} (test: hello_world)` };
  let id;
  try {
    const r = await fetch(`https://graph.facebook.com/v22.0/${TEST_PHONE_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', to, type: 'template',
        template: { name: 'hello_world', language: { code: 'en_US' } },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`WhatsApp HTTP ${r.status}; code ${Number(j?.error?.code) || 0}`);
    id = j.messages?.[0]?.id;
    if (!id) throw new Error('WhatsApp: bericht-ID ontbreekt');
  } catch (e) {
    await logMessage({ ...log, status: 'mislukt', error: String(e.message).slice(0, 180) });
    throw e;
  }
  await logMessage({ ...log, providerId: id, status: 'verzonden' });
  return { id };
}
