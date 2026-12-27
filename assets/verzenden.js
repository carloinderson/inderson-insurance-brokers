/* Verzending van alle formulieren via de eigen server (server.js).
   IIB.ref(code)            -> uniek referentienummer, bv. IIB-20261207-BRA003
   IIB.send(code, D, files) -> slaat de aanvraag op in de database en mailt haar. D is een object met de velden in volgorde;
                               sleutels die met _ beginnen zijn instellingen:
                               _subject (onderwerp), _replyto (e-mail aanvrager), _cc (kopie-adressen, komma-gescheiden), _honey (spamval).
   Beide gooien een Error met een leesbare melding als het misgaat. */
(function () {
  'use strict';
  var API = new URL('/api/', location.href).href;

  function post(path, body) {
    return fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok || !j.ok) throw new Error(j.error || 'De server gaf geen bevestiging (' + r.status + ').');
        return j;
      });
    }, function () {
      throw new Error('Geen verbinding met de server. Controleer uw internetverbinding.');
    });
  }

  function toBase64(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1] || ''); };
      fr.onerror = function () { rej(new Error('Een bijlage kon niet worden gelezen.')); };
      fr.readAsDataURL(blob);
    });
  }

  window.IIB = {
    ref: function (code) {
      return post('referentie', { code: code }).then(function (j) { return j.ref; });
    },
    send: function (code, D, files) {
      var fields = [];
      Object.keys(D).forEach(function (k) {
        if (k.charAt(0) !== '_') fields.push([k, D[k] == null ? '' : String(D[k])]);
      });
      var copyTo = String(D._cc || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
      return Promise.all((files || []).map(function (f) {
        return toBase64(f).then(function (c) { return { filename: f.name, type: f.type || 'application/octet-stream', content: c }; });
      })).then(function (attachments) {
        return post('aanvraag', {
          code: code,
          ref: String(D.Referentienummer || D.Referentie || ''),
          subject: D._subject || '',
          replyTo: D._replyto || '',
          copyTo: copyTo,
          honey: D._honey || '',
          whatsappOptIn: waConsent(),
          fields: fields,
          sor: code === 'SOR' && D._sor ? D._sor : undefined,
          attachments: attachments
        });
      });
    }
  };

  /* Expliciete toestemming voor neutrale WhatsApp-bevestigingen en statusupdates.
     Het vakje komt vóór de verzendknop van ieder formulier met een telefoonveld, of op de plek van een
     element met het attribuut data-iib-wa-consent (meerstapsformulieren). */
  // Release 1.0: automatic WhatsApp is intentionally deferred.
  var AUTOMATIC_WHATSAPP = false;
  var CONSENT = '<input class="iib-wa-opt" type="checkbox" style="width:18px;height:18px;min-width:18px;margin:2px 0 0;padding:0;flex:none;appearance:auto;-webkit-appearance:checkbox"><span>Ik wil via WhatsApp een ontvangstbevestiging en statusupdates over deze aanvraag ontvangen. Er worden geen medische of andere gevoelige gegevens in het bericht vermeld.</span>';
  function consentLabel() {
    if (!AUTOMATIC_WHATSAPP) {
      var info = document.createElement('p');
      info.className = 'iib-wa-consent';
      info.style.cssText = 'margin:16px 0;font-size:14px;line-height:1.4;font-weight:400;text-align:left';
      info.textContent = 'Uw telefoon- of WhatsApp-nummer wordt alleen geregistreerd voor eventueel persoonlijk contact. U ontvangt de ontvangstbevestiging en statusupdates per e-mail.';
      return info;
    }
    var label = document.createElement('label');
    label.className = 'iib-wa-consent';
    label.style.cssText = 'display:flex;gap:10px;align-items:flex-start;margin:16px 0;font-size:14px;line-height:1.4;font-weight:400;cursor:pointer;text-align:left';
    label.innerHTML = CONSENT;
    return label;
  }
  function addWhatsAppConsent() {
    document.querySelectorAll('[data-iib-wa-consent]').forEach(function (slot) {
      if (!slot.querySelector('.iib-wa-consent')) slot.appendChild(consentLabel());
    });
    document.querySelectorAll('form').forEach(function (form) {
      if (form.querySelector('.iib-wa-consent') || !form.querySelector('input[type="tel"]')) return;
      var submit = form.querySelector('button[type="submit"],input[type="submit"]');
      if (submit) submit.parentNode.insertBefore(consentLabel(), submit);
    });
  }
  /* Alleen het vakje van het formulier dat nu in beeld is telt mee (de startpagina heeft er meerdere). */
  function waConsent() {
    if (!AUTOMATIC_WHATSAPP) return false;
    return Array.prototype.some.call(document.querySelectorAll('.iib-wa-opt'), function (c) { return c.checked && c.getClientRects().length > 0; });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addWhatsAppConsent);
  else addWhatsAppConsent();
})();
