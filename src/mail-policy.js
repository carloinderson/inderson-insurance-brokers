/* Bepaalt of een e-mail werkelijk wordt verzonden.
   - Normaal (MAIL_DRY_RUN is niet 1): altijd verzenden.
   - Proefmodus: uitsluitend verzenden als er een Resend-sleutel is én álle ontvangers op de lijst met goedgekeurde
     testadressen staan (MAIL_TEST_RECIPIENTS). Alle andere berichten blijven proefberichten en verlaten de server niet. */
const address = x => String(x ?? '').replace(/^.*<([^>]+)>\s*$/, '$1').trim().toLowerCase();
export const testRecipients = new Set((process.env.MAIL_TEST_RECIPIENTS || '').split(',').map(address).filter(Boolean));
export const isTestRecipient = email => testRecipients.has(address(email));
export function realDelivery({ dryRun, key, allowed = testRecipients }, msg) {
  if (!key) return false;
  if (!dryRun) return true;
  const all = [msg?.to, msg?.cc, msg?.bcc].flat().filter(Boolean).map(address);
  return allowed.size > 0 && all.length > 0 && all.every(a => allowed.has(a));
}
