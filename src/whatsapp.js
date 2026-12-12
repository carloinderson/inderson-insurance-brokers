/* WhatsApp-berichten via de officiële Meta WhatsApp Cloud API.
   Staat uit zolang WHATSAPP_TOKEN en WHATSAPP_PHONE_NUMBER_ID leeg zijn. Er worden uitsluitend vooraf door Meta
   goedgekeurde sjablonen verstuurd, met alleen naam, referentienummer, product en een neutrale status. */
import { logMessage } from './db.js';

const token = () => String(process.env.WHATSAPP_TOKEN || '').trim();
const phoneId = () => String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
const apiBase = () => String(process.env.WHATSAPP_API_URL || 'https://graph.facebook.com/v22.0').replace(/\/+$/, '');
export const configured = () => Boolean(token() && phoneId());

/* Surinaamse nummers (7 cijfers) krijgen landcode 597; internationale nummers blijven zoals ingevuld. */
export function normalizePhone(value) {
  let d = String(value || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 7) return `597${d}`;
  if (d.length < 8 || d.length > 15) return '';
  return d;
}

export async function sendTemplate({ applicationId, to, template, parameters = [] }) {
  to = normalizePhone(to);
  if (!configured() || !to) return { skipped: true };
  try {
    const r = await fetch(`${apiBase()}/${phoneId()}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp', to, type: 'template',
        template: {
          name: template, language: { code: process.env.WHATSAPP_LANGUAGE || 'nl' },
          components: [{ type: 'body', parameters: parameters.map(text => ({ type: 'text', text: String(text).replace(/\s+/g, ' ').slice(0, 200) })) }],
        },
      }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error?.message || `WhatsApp ${r.status}`);
    const id = j.messages?.[0]?.id || null;
    await logMessage({ applicationId, channel: 'whatsapp', recipient: to, template, providerId: id, status: 'verzonden' });
    return { id };
  } catch (e) {
    await logMessage({ applicationId, channel: 'whatsapp', recipient: to, template, status: 'mislukt', error: e.message });
    throw e;
  }
}
