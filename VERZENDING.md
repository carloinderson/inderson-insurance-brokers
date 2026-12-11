# Verzending van de aanvraagformulieren

Alle formulieren (ziektekosten, SOR, reis, brand, WAM, CAR en het contactformulier voor goederentransport, geldtransport en bestuurdersaansprakelijkheid) gaan via de eigen server in `server.js`. Iedere aanvraag wordt eerst in PostgreSQL opgeslagen en verschijnt in het afgeschermde beheerportaal op `/beheer/`. Daarna mailt de server de aanvraag:

- **naar het kantoor**: aan `MAIL_TO` (info@indersoninsurancebrokers.com), in kopie `MAIL_CC` (info@inderson.sr). Met "Beantwoorden" schrijft u direct de klant terug.
- **naar de klant**: een aparte bevestiging met een kopie van de ingevulde gegevens.

Bijlagen gaan mee: de PDF van het ziektekostenformulier (met handtekeningen en foto's) en de foto's bij WAM. Daarnaast worden ze op de versleutelde persistente Render-schijf opgeslagen en zijn ze uitsluitend na beheerdersaanmelding te downloaden.

Referentienummers (bijv. `IIB-20261207-BRA03`) worden door de server uitgedeeld: een doorlopende dagtelling per formulier, voor alle klanten samen, volgens de tijd in Suriname.

Het beheerportaal gebruikt een eenmalige zescijferige code per e-mail. Voor de eerste versie is `info@indersoninsurancebrokers.com` de enige beheerder. WhatsApp-berichten lopen via de officiële Meta Cloud API en worden alleen verzonden wanneer de klant daar in het formulier expliciet toestemming voor geeft.

## Eenmalig instellen

### 1. Resend (de e-maildienst)

1. Maak een account aan op <https://resend.com>.
2. Ga naar **Domains → Add Domain** en vul `indersoninsurancebrokers.com` in.
3. Resend toont een paar DNS-records (een `MX`- en `TXT`-record voor `send`, een `TXT`-record voor `resend._domainkey`). Voeg die precies zo toe bij de partij waar het domein beheerd wordt. Bestaande records (zoals de MX van uw gewone e-mail) blijven staan.
4. Klik in Resend op **Verify**. Dit kan van enkele minuten tot een paar uur duren.
5. Ga naar **API Keys → Create API Key**, met rechten "Sending access". Kopieer de sleutel (begint met `re_`). U ziet hem maar één keer.

Gratis: 3.000 e-mails per maand, maximaal 100 per dag. Elke aanvraag kost 2 e-mails (kantoor + klant).

### 2. Render (de server)

De huidige site op Render is een *Static Site*. Die kan geen server draaien, dus er komt een *Web Service* bij.

1. Render-dashboard → **New → Blueprint** → kies de repository `inderson-insurance-brokers`. Render leest `render.yaml` en maakt een gratis Web Service (plan *Free*).
   (Of handmatig: **New → Web Service**, Build `npm ci`, Start `npm start`, plan *Free*, en zet `REF_MODE` op `tijd`.)
2. Vul bij **Environment** de waarde van `RESEND_API_KEY` in.
3. Na het deployen: open `https://<uw-service>.onrender.com/api/status`. Daar moet `"mail":"resend"` staan.
4. Koppel het domein: **Settings → Custom Domains** → voeg `www.indersoninsurancebrokers.com` (en eventueel `indersoninsurancebrokers.com`) toe en zet het DNS-record dat Render toont bij de domeinbeheerder. Daarmee gaan ook de websitelinks op de site en in de formulieren werken; die wijzen nu nog naar een domein dat niet reageert.
   **Let op:** wijzig alleen het record voor de website. De MX-records (`mail.dstn.com`) moeten blijven staan, anders komt er geen e-mail meer binnen op info@indersoninsurancebrokers.com.
5. Verwijder daarna de oude Static Site.

Kosten: gratis. Nadeel van het gratis plan: na 15 minuten zonder bezoekers valt de server in slaap. De eerste bezoeker daarna wacht ongeveer een minuut tot de site er is. Aanvragen gaan niet verloren.
Het gratis plan heeft geen schijf. Daarom bevatten referentienummers de tijd (`IIB-20261207-BRA-143005`) in plaats van een doorlopende teller (`IIB-20261207-BRA001`).
Later overstappen naar *Starter* (ongeveer $7 per maand): zet in `render.yaml` `plan: starter`, voeg een schijf op `/var/data` toe, zet `DATA_DIR=/var/data` en haal `REF_MODE` weg.

### 3. Testen

Dien op de live site één aanvraag in met uw eigen e-mailadres, bijvoorbeeld via het contactformulier. Controleer dat de mail binnenkomt op info@indersoninsurancebrokers.com en dat de bevestiging naar de klant aankomt. Kijk ook in de spammap.

## Instellingen (omgevingsvariabelen)

| Variabele | Betekenis | Standaard |
|---|---|---|
| `RESEND_API_KEY` | sleutel van Resend (verplicht) | – |
| `MAIL_FROM` | afzender; moet op het geverifieerde domein staan | `Inderson Insurance Brokers N.V. <aanvragen@indersoninsurancebrokers.com>` |
| `MAIL_TO` | ontvanger(s) van aanvragen, komma-gescheiden | `info@indersoninsurancebrokers.com` |
| `MAIL_CC` | kopie-ontvanger(s) | `info@inderson.sr` |
| `REF_MODE` | `teller` = doorlopend nummer (heeft een schijf nodig), `tijd` = tijd in het nummer (gratis plan) | `teller` |
| `DATA_DIR` | map voor de teller van referentienummers | `./data` |
| `MAIL_DRY_RUN` | `1` = geen echte e-mail; mails komen in `DATA_DIR/outbox` | `0` |

## Lokaal draaien

```bash
npm install
npm run proef
```

De site draait dan op <http://localhost:3000>. Aanvragen worden niet gemaild maar als bestand bewaard in `data/outbox/`.

## Beveiliging

- Alleen `index.html`, `bedankt.html`, `assets/` en `formulieren/` zijn openbaar. Serverbestanden, `.env` en `data/` niet.
- De ontvangers op het kantoor staan vast op de server; een bezoeker kan die niet wijzigen.
- Per bezoeker maximaal 12 aanvragen per 10 minuten, een kopie aan maximaal 6 adressen, en alleen foto's of PDF's tot samen 10 MB.
- Aanvragen worden **niet** op de server bewaard; ze staan alleen in de e-mail.
