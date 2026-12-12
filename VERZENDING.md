# Aanvragen, database en beheerportaal

Alle formulieren (ziektekosten, SOR, reis, brand, WAM, CAR en het contactformulier voor goederentransport, geldtransport en bestuurdersaansprakelijkheid) gaan via de eigen server in `server.js`.

Wat er met een aanvraag gebeurt:

1. De server deelt een uniek referentienummer uit (bijv. `IIB-20261211-BRA003`): een doorlopende dagtelling per formulier, voor alle klanten samen, volgens de tijd in Suriname.
2. De aanvraag wordt opgeslagen in PostgreSQL. Bijlagen (de PDF van het ziektekostenformulier, de foto's bij WAM) komen op de versleutelde schijf van Render en zijn alleen na aanmelding in het beheerportaal te downloaden.
3. Pas daarna ziet de klant de bevestiging. Een aanvraag die niet kon worden opgeslagen, wordt nooit als "verzonden" getoond.
4. Op de achtergrond gaan de berichten uit: een e-mail naar het kantoor (`MAIL_TO`, kopie `MAIL_CC`), een kopie naar de klant, en een WhatsApp-bevestiging als de klant daarvoor het vakje heeft aangevinkt. Lukt een bericht niet, dan blijft de aanvraag gewoon bewaard; het resultaat staat per dossier in het beheerportaal onder "Verzonden berichten".

## Twee branches

| Branch | Wat draait ervan | Formulieren |
|---|---|---|
| `main` | de bestaande statische site (het huidige domein) | FormSubmit, zoals voorheen |
| `backend` | de webservice `inderson-insurance-brokers-web` | eigen server + database |

De Blueprint (`render.yaml`) wordt gelezen vanaf `main`. Wijzigingen aan de website die ook in de nieuwe omgeving moeten komen, horen op `backend`. Bij de overstap van het domein wordt `backend` samengevoegd met `main` (zie "Live gaan").

## Beheerportaal

Adres: `https://inderson-insurance-brokers-web.onrender.com/beheer/` (na de overstap: `https://<domein>/beheer/`).

- **Aanmelden**: vul het beheerdersadres in en daarna de eenmalige code van zes cijfers (10 minuten geldig). De sessie duurt 12 uur.
  Zolang `RESEND_API_KEY` nog niet is ingevuld, kan de code niet worden gemaild. Hij staat dan in het logboek van de webservice: Render-dashboard → `inderson-insurance-brokers-web` → **Logs** → regel `[beheer] Inlogcode voor …`. Zodra e-mail werkt, verschijnt de code niet meer in het logboek.
- **Aanvragen**: tellers per status, zoeken op naam, referentie, e-mail, telefoon of product, en filteren op status.
- **Dossier**: alle ingediende gegevens, bijlagen, status wijzigen, notitie toevoegen, en optioneel de klant informeren (e-mail, en WhatsApp als de klant toestemming gaf). De klant krijgt alleen het referentienummer, de status en de toelichting.
- **Exporteren naar Excel**: de lijst zoals gefilterd, als CSV-bestand dat Excel direct opent.
- **Logboek**: wie wanneer heeft aangemeld, welk dossier heeft bekeken, welke bijlage heeft gedownload, welke status heeft gewijzigd of een export heeft gemaakt.

Statussen: Nieuw, In behandeling, Wacht op klant, Doorgestuurd (naar verzekeraar), Afgerond, Afgewezen.

**Beheerders toevoegen of verwijderen**: Render-dashboard → webservice → **Environment** → `ADMIN_EMAILS`, adressen gescheiden door komma's (bijv. `info@indersoninsurancebrokers.com,naam@indersoninsurancebrokers.com`). Alle beheerders hebben volledige rechten. Pas daarna ook de regel `ADMIN_EMAILS` in `render.yaml` aan, anders zet de Blueprint de oude waarde terug.

## Nog in te stellen

### 1. Resend (e-mail)

1. Maak een account aan op <https://resend.com>.
2. **Domains → Add Domain** → `indersoninsurancebrokers.com`.
3. Resend toont enkele DNS-records (een `MX`- en `TXT`-record voor `send`, een `TXT`-record voor `resend._domainkey`). Laat de domeinbeheerder die precies zo toevoegen. Bestaande records, zoals de MX van de gewone e-mail, blijven staan.
4. Klik in Resend op **Verify** (enkele minuten tot een paar uur).
5. **API Keys → Create API Key** met "Sending access". De sleutel begint met `re_` en is maar één keer zichtbaar.
6. Render-dashboard → webservice → **Environment** → `RESEND_API_KEY` → plak de sleutel → **Save, rebuild and deploy**.
7. Controle: `https://inderson-insurance-brokers-web.onrender.com/api/status` toont `"mail":"resend"`.

Gratis: 3.000 e-mails per maand, maximaal 100 per dag. Elke aanvraag kost 2 e-mails (kantoor + klant).

### 2. WhatsApp (Meta WhatsApp Cloud API)

1. Maak op <https://business.facebook.com> een Meta Business-account en daarin een WhatsApp Business-account; koppel het zakelijke nummer. Een nummer dat al in de gewone WhatsApp- of WhatsApp Business-app wordt gebruikt, moet daar eerst worden losgekoppeld.
2. Maak in WhatsApp Manager twee berichtsjablonen, categorie **Utility**, taal **Nederlands (nl)**:
   - `aanvraag_ontvangen` — tekst met drie variabelen, bijvoorbeeld:
     `Beste {{1}}, wij hebben uw aanvraag {{3}} ontvangen onder nummer {{2}}. Wij nemen spoedig contact met u op. Inderson Insurance Brokers N.V.`
   - `aanvraag_status` — tekst met twee variabelen, bijvoorbeeld:
     `De status van uw aanvraag {{1}} is gewijzigd naar: {{2}}. Heeft u vragen, neem dan contact met ons op. Inderson Insurance Brokers N.V.`
3. Maak een permanente toegangssleutel (System User token met het recht `whatsapp_business_messaging`) en noteer het **Phone number ID**.
4. Render → **Environment** → vul `WHATSAPP_TOKEN` en `WHATSAPP_PHONE_NUMBER_ID` in en deploy opnieuw.
5. Controle: `/api/status` toont `"whatsapp":"aan"`.

Berichten gaan alleen naar klanten die in het formulier het vakje voor WhatsApp-updates hebben aangevinkt. Er staat nooit medische of andere gevoelige informatie in.

### 3. Live gaan (domein overzetten)

1. Test alle formulieren op `https://inderson-insurance-brokers-web.onrender.com`.
2. Voeg `backend` samen met `main` en haal in `render.yaml` de regel `branch: backend` weg.
3. Render → webservice → **Settings → Custom Domains** → voeg het domein toe; verwijder het daarna bij de oude statische site.
4. Laat de domeinbeheerder het DNS-record van de website aanpassen naar het adres dat Render toont. **Alleen het record voor de website wijzigen**; de MX-records van de e-mail moeten blijven staan.
5. Verwijder ten slotte de oude statische site `inderson-insurance-brokers`.

## Instellingen (omgevingsvariabelen)

| Variabele | Betekenis | Standaard |
|---|---|---|
| `DATABASE_URL` | PostgreSQL-verbinding; Render vult deze vanuit `inderson-database` | – |
| `DB_HOST_SUFFIX` | achtervoegsel voor het externe databaseadres als webservice en database in verschillende regio's staan | leeg |
| `DATA_DIR` | map voor bijlagen (de persistente schijf) | `./data` |
| `ADMIN_EMAILS` | beheerders, komma-gescheiden | `info@indersoninsurancebrokers.com` |
| `APP_SECRET` | geheime waarde voor sessies en inlogcodes; Render genereert deze | – |
| `RESEND_API_KEY` | sleutel van Resend | leeg (geen e-mail) |
| `MAIL_FROM` | afzender; moet op het geverifieerde domein staan | `Inderson Insurance Brokers N.V. <aanvragen@indersoninsurancebrokers.com>` |
| `MAIL_TO` / `MAIL_CC` | ontvangers op kantoor | `info@indersoninsurancebrokers.com` / `info@inderson.sr` |
| `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` | gegevens van de Meta WhatsApp Cloud API | leeg (WhatsApp uit) |
| `WHATSAPP_TEMPLATE_RECEIVED`, `WHATSAPP_TEMPLATE_STATUS`, `WHATSAPP_LANGUAGE` | namen en taal van de sjablonen | `aanvraag_ontvangen`, `aanvraag_status`, `nl` |
| `MAIL_DRY_RUN` | `1` = geen echte e-mail; mails komen in `DATA_DIR/outbox` (lokaal testen) | `0` |

## Database

Webservice (Virginia) en database (Oregon) staan in verschillende Render-regio's. Het interne databaseadres werkt alleen binnen één regio; daarom gebruikt de server via `DB_HOST_SUFFIX` het externe, versleutelde adres. Dat werkt goed, maar iedere databasevraag legt een langere weg af. Wie dat wil verbeteren, maakt een nieuwe database in Virginia aan en verwijdert de oude; doe dat vóór er echte aanvragen in staan of zet de gegevens eerst over.

Tabellen: `applications` (aanvragen), `application_files` (bijlagen), `status_history` (statussen en notities), `message_log` (e-mail en WhatsApp), `audit_log` (handelingen van beheerders), `admin_sessions`, `login_codes`, `reference_counters`. De server maakt ze bij het opstarten zelf aan. De betaalde Render-database heeft herstelpunten (point-in-time recovery); zie het tabblad Recovery van de database in het Render-dashboard.

## Lokaal draaien

```bash
npm install
# met een lokale PostgreSQL-database:
DATABASE_URL=postgresql://gebruiker:wachtwoord@localhost:5432/inderson MAIL_DRY_RUN=1 COOKIE_INSECURE=1 npm start
```

De site draait dan op <http://localhost:3000>. E-mails (ook de inlogcode) worden niet verstuurd maar als bestand bewaard in `data/outbox/`.

## Beveiliging

- Alleen `index.html`, `bedankt.html`, `assets/`, `formulieren/` en het aanmeldscherm van `/beheer/` zijn openbaar. Serverbestanden, instellingen en bijlagen niet.
- Aanvragen en bijlagen zijn alleen na aanmelding op te vragen; iedere inzage wordt vastgelegd in het logboek.
- De ontvangers op kantoor staan vast op de server; een bezoeker kan die niet wijzigen.
- Per bezoeker maximaal 12 aanvragen per 10 minuten, een kopie aan maximaal 6 adressen, alleen foto's of PDF's tot samen 10 MB, en maximaal 6 inlogpogingen per 10 minuten.
- Het SOR-formulier bevat een medewerkersomgeving waarvan de toegangscontrole in de browser plaatsvindt. Die omgeving geeft geen toegang tot de database of het beheerportaal, maar de controle zelf is geen echte beveiliging.
