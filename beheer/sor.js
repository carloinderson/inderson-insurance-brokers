/* Beheerportaal – SOR (stap 6): polissen en werkgevers, gevarenklassen en de mutatieworkflow.
   Gebruikt $, esc, api, when en userRole uit app.js. Alleen zichtbaar als de server het SOR-register aanbiedt. */
const SOR_STATUS = { nieuw: 'Nieuw', in_behandeling: 'In behandeling', deels_verwerkt: 'Deels verwerkt', afgehandeld: 'Afgehandeld' };
const SOR_ACTIONS = {
  aanvraag_wacht_op_activering: 'Aanvraag ontvangen, wacht op activering', testpolis_geactiveerd: 'Testpolis geactiveerd', polis_geactiveerd: 'Polis geactiveerd',
  polis_gedeactiveerd: 'Polis gedeactiveerd', gevarenklasse_vastgesteld: 'Gevarenklasse vastgesteld', gevarenklasse_leeggemaakt: 'Gevarenklasse leeggemaakt',
  mutatie_ingediend: 'Mutatie ingediend', mutatie_in_behandeling: 'Mutatie in behandeling genomen', mutatieregel_goedgekeurd: 'Mutatieregel goedgekeurd',
  mutatieregel_afgewezen: 'Mutatieregel afgewezen', mutatie_afgehandeld: 'Mutatie afgehandeld',
};
let sorMode = 'mutaties', sorKlassen = null, sorTimer, sorSeq = 0;
const sorCanWrite = () => userRole === 'administrator' || userRole === 'medewerker';
const sorPost = (path, body) => api('sor/' + path, { method: 'POST', body: JSON.stringify(body || {}) });
const sorName = d => esc([d?.naam, d?.voornaam].filter(Boolean).join(', ') || '—');
async function sorClasses() { if (!sorKlassen) sorKlassen = (await api('sor/klassen')).klassen; return sorKlassen; }
function classSelect(attr, current, suggestion) {
  const chosen = current ?? suggestion?.i ?? '';
  return `<select ${attr} aria-label="Gevarenklasse"><option value="">Kies uit de wettelijke indeling…</option>${sorKlassen.map(k =>
    `<option value="${k.i}" ${k.i === chosen ? 'selected' : ''}>${esc(k.klasse)} — ${esc(k.kort)}${suggestion?.i === k.i ? ' (voorstel)' : ''}</option>`).join('')}</select>`;
}
const classIndex = data => { const k = sorKlassen.find(x => x.klasse === data?.gk && x.omschrijving === data?.gk_omschrijving); return k ? k.i : null; };
const historyList = rows => rows.length ? `<ul class="history">${rows.map(h => `<li><b>${esc(SOR_ACTIONS[h.action] || h.action)}</b> · ${when(h.created_at)} · ${esc(h.actor)}${h.reference ? ` · ${esc(h.reference)}` : ''}${h.detail ? `<br>${esc(h.detail)}` : ''}</li>`).join('')}</ul>` : '<p>Nog geen handelingen vastgelegd.</p>';

/* ---------- overzichten ---------- */
async function loadSor() {
  const seq = ++sorSeq, q = $('#sorSearch').value.trim(), status = $('#sorFilter').value;
  $('#sorList').innerHTML = '<div class="card">Overzicht wordt geladen…</div>';
  for (const b of document.querySelectorAll('[data-sor-mode]')) b.setAttribute('aria-pressed', String(b.dataset.sorMode === sorMode));
  try {
    const { items, counts } = await api(`sor/${sorMode === 'mutaties' ? 'mutations' : 'policies'}?` + new URLSearchParams({ q, status }));
    if (seq !== sorSeq) return;
    if (sorMode === 'mutaties') {
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      $('#sorCounts').innerHTML = [['', 'Alle mutaties', total], ...Object.entries(SOR_STATUS).map(([k, l]) => [k, l, counts[k] || 0])]
        .map(([k, l, n]) => `<button class="count${status === k ? ' on' : ''}" data-status="${k}"><b>${n}</b>${esc(l)}</button>`).join('');
      $('#sorList').innerHTML = items.length ? items.map(x => `<button class="row" data-mutation="${esc(x.id)}">
        <span><span class="ref">${esc(x.reference)}</span><br><span class="muted">${when(x.submitted_at)}</span></span>
        <span><b>${esc(x.company)}</b><br><span class="muted">Polis ${esc(x.policy_number || '—')}</span></span>
        <span>${x.aanmeldingen} aanmelding(en) · ${x.royementen} royement(en) · ${x.wijzigingen} wijziging(en)<br><span class="muted">${esc(x.submitted_by)}</span></span>
        <span class="badge ${esc(x.status)}">${esc(SOR_STATUS[x.status] || x.status)}</span></button>`).join('') : '<div class="card">Geen mutaties gevonden.</div>';
    } else {
      $('#sorCounts').innerHTML = [['', 'Alle polisdossiers', counts.actief + counts.wacht], ['wacht', 'Wacht op activering', counts.wacht], ['actief', 'Actief', counts.actief]]
        .map(([k, l, n]) => `<button class="count${status === k ? ' on' : ''}" data-status="${k}"><b>${n}</b>${esc(l)}</button>`).join('');
      $('#sorList').innerHTML = items.length ? items.map(x => `<button class="row" data-policy="${esc(x.id)}">
        <span><span class="ref">${esc(x.policy_number || 'Nog geen polisnummer')}</span><br><span class="muted">${esc(x.reference)}</span></span>
        <span><b>${esc(x.company)}</b><br><span class="muted">${esc(x.email)}</span></span>
        <span>${x.workers} werknemer(s)${x.unclassified ? ` · <b>${x.unclassified} zonder gevarenklasse</b>` : ''}<br><span class="muted">${x.open_mutations} openstaande mutatie(s)</span></span>
        <span class="badge ${x.active ? 'afgerond' : 'nieuw'}">${x.active ? 'Actief' : 'Wacht op activering'}</span></button>`).join('') : '<div class="card">Geen polisdossiers gevonden.</div>';
    }
  } catch (x) { if (seq === sorSeq) $('#sorList').innerHTML = `<div class="card msg">${esc(x.message)}</div>`; }
}
function sorSwitch(mode) {
  sorMode = mode; $('#sorSearch').value = '';
  $('#sorFilter').innerHTML = '<option value="">Alle statussen</option>' + (mode === 'mutaties' ? Object.entries(SOR_STATUS) : [['wacht', 'Wacht op activering'], ['actief', 'Actief']]).map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
  $('#sorSearch').placeholder = mode === 'mutaties' ? 'Zoek op mutatienummer, werkgever, polisnummer of indiener' : 'Zoek op werkgever, e-mailadres, polisnummer of referentie';
  loadSor();
}
$('#sorModes').onclick = e => { const b = e.target.closest('[data-sor-mode]'); if (b) sorSwitch(b.dataset.sorMode); };
$('#sorCounts').onclick = e => { const c = e.target.closest('.count'); if (c) { $('#sorFilter').value = c.dataset.status; loadSor(); } };
$('#sorFilter').onchange = loadSor;
$('#sorSearch').oninput = () => { clearTimeout(sorTimer); sorTimer = setTimeout(loadSor, 300); };
$('#sorList').onclick = e => {
  const r = e.target.closest('.row'); if (!r) return;
  if (r.dataset.mutation) openMutation(r.dataset.mutation); else openPolicy(r.dataset.policy);
};
function sorDetailError(x) { $('#detailBody').innerHTML = `<div class="detail"><p class="msg">${esc(x.message)}</p></div>`; if (!$('#detail').open) $('#detail').showModal(); }

/* ---------- polisdossier: controle, gevarenklassen en activering ---------- */
async function openPolicy(id, message = '') {
  let d;
  try { await sorClasses(); d = await api('sor/policies/' + id); } catch (x) { return sorDetailError(x); }
  const p = d.policy, write = sorCanWrite(), active = d.workers.filter(w => w.active), former = d.workers.filter(w => !w.active);
  const open = active.filter(w => !w.data.gk).length, proposals = active.filter(w => !w.data.gk && w.voorstel).length;
  $('#detailBody').innerHTML = `<div class="detail">
    <h1>${esc(p.company)}</h1>
    <p>SOR-polisdossier · aanvraag ${esc(p.reference)} · ontvangen ${when(p.created_at)}</p>
    <div class="meta">
      <div><b>Status</b><br><span class="badge ${p.active ? 'afgerond' : 'nieuw'}">${p.active ? 'Actief' : 'Wacht op activering'}</span></div>
      <div><b>Polisnummer</b><br>${esc(p.policy_number || '—')}${p.activated_at ? `<br><span class="muted">Geactiveerd ${when(p.activated_at)} door ${esc(p.activated_by || '')}</span>` : ''}</div>
      <div><b>E-mailadres werkgever</b><br>${esc(p.email)}<br><span class="muted">Lijst bijgewerkt ${when(p.updated_at)}</span></div>
    </div>
    <p class="msg ok" id="sorMsg" role="status">${esc(message)}</p>
    ${!p.active && write ? `<form class="statusbox" id="activateForm">
      <b>Polisdossier activeren</b>
      <span class="muted">Na activering kan de werkgever met dit e-mailadres inloggen op het digitale mutatieformulier. ${open ? `Stel eerst de gevarenklasse vast voor ${open} werknemer(s).` : 'Alle gevarenklassen zijn vastgesteld.'}</span>
      <div class="line"><input id="policyNumber" maxlength="40" placeholder="Polisnummer" required aria-label="Polisnummer"><label><input type="checkbox" id="policyChecked" required> Ik heb de gegevens en de arbeiderslijst gecontroleerd</label><button ${open ? 'disabled' : ''}>Activeren</button></div>
    </form>` : ''}
    <h2>Arbeiderslijst (${active.length})</h2>
    ${write && proposals ? `<p><button type="button" class="btn ghost" id="acceptProposals">Alle ${proposals} eenduidige voorstellen vaststellen</button></p>` : ''}
    <div class="scroll"><table class="log"><tr><th>Naam</th><th>Geboren</th><th>Functie</th><th>In dienst</th><th>Gevarenklasse</th></tr>
    ${active.map(w => `<tr><td>${sorName(w.data)}${w.pending ? '<br><span class="badge in_behandeling">Mutatie in behandeling</span>' : ''}</td><td>${esc(w.data.geb || '')}</td><td>${esc(w.data.functie || '')}</td><td>${esc(w.data.indienst || '')}</td>
      <td>${write ? `<span class="klasse">${classSelect(`data-worker="${esc(w.id)}"`, classIndex(w.data), w.data.gk ? null : w.voorstel)}<button type="button" data-save="${esc(w.id)}">${w.data.gk ? 'Wijzigen' : 'Vaststellen'}</button></span>` : ''}
      <span class="muted">${w.data.gk ? `Vastgesteld: klasse ${esc(w.data.gk)} — ${esc(w.data.gk_omschrijving || '')}` : (w.voorstel ? `Voorstel: klasse ${esc(w.voorstel.klasse)} — nog niet vastgesteld` : 'Geen eenduidig voorstel — beoordelen')}</span></td></tr>`).join('') || '<tr><td colspan="5">Geen werknemers.</td></tr>'}</table></div>
    ${former.length ? `<h2>Geroyeerde werknemers (${former.length})</h2><div class="scroll"><table class="log"><tr><th>Naam</th><th>Functie</th><th>Uit dienst</th><th>Reden</th></tr>${former.map(w => `<tr><td>${sorName(w.data)}</td><td>${esc(w.data.functie || '')}</td><td>${esc(w.data.uitdienst || '')}</td><td>${esc(w.data.reden_uitdienst || '')}</td></tr>`).join('')}</table></div>` : ''}
    <h2>Mutaties</h2>
    ${d.mutations.length ? `<div class="list">${d.mutations.map(m => `<button class="row compact" data-open-mutation="${esc(m.id)}"><span class="ref">${esc(m.reference)}</span><span class="muted">${when(m.submitted_at)}</span><span class="badge ${esc(m.status)}">${esc(SOR_STATUS[m.status] || m.status)}</span></button>`).join('')}</div>` : '<p>Nog geen mutaties ingediend.</p>'}
    ${p.active && userRole === 'administrator' ? `<h2>Polis deactiveren</h2><form class="statusbox" id="deactivateForm"><span class="muted">De werkgever verliest direct de toegang tot dit dossier. De gegevens blijven bewaard.</span><div class="line"><input id="deactivateNote" maxlength="500" placeholder="Toelichting (verplicht)" required aria-label="Toelichting"><button class="danger">Deactiveren</button></div></form>` : ''}
    <h2>Historie</h2>${historyList(d.history)}
  </div>`;
  const body = $('#detailBody'), msg = (t, ok = false) => { $('#sorMsg').className = ok ? 'msg ok' : 'msg'; $('#sorMsg').textContent = t; };
  body.onclick = async e => {
    const save = e.target.closest('[data-save]'), link = e.target.closest('[data-open-mutation]');
    if (link) return openMutation(link.dataset.openMutation);
    if (save) {
      const v = body.querySelector(`select[data-worker="${save.dataset.save}"]`).value;
      if (v === '') return msg('Kies eerst een gevarenklasse uit de wettelijke indeling.');
      save.disabled = true;
      try { await sorPost(`workers/${save.dataset.save}/class`, { klasse: +v }); await openPolicy(id, 'Gevarenklasse vastgesteld.'); loadSor(); }
      catch (x) { msg(x.message); save.disabled = false; }
    }
    if (e.target.id === 'acceptProposals') {
      e.target.disabled = true;
      try { for (const w of active.filter(w => !w.data.gk && w.voorstel)) await sorPost(`workers/${w.id}/class`, { klasse: w.voorstel.i }); await openPolicy(id, 'De eenduidige voorstellen zijn vastgesteld.'); loadSor(); }
      catch (x) { await openPolicy(id); msg(x.message); }
    }
  };
  if ($('#activateForm')) $('#activateForm').onsubmit = async e => {
    e.preventDefault();
    try { await sorPost(`policies/${id}/activate`, { policyNumber: $('#policyNumber').value, confirm: $('#policyChecked').checked }); await openPolicy(id, 'De polis is geactiveerd. De werkgever kan nu inloggen op het mutatieformulier.'); loadSor(); }
    catch (x) { msg(x.message); }
  };
  if ($('#deactivateForm')) $('#deactivateForm').onsubmit = async e => {
    e.preventDefault();
    if (!window.confirm('Deze polis deactiveren? De werkgever verliest direct de toegang.')) return;
    try { await sorPost(`policies/${id}/deactivate`, { toelichting: $('#deactivateNote').value, confirm: true }); await openPolicy(id, 'De polis is gedeactiveerd.'); loadSor(); }
    catch (x) { msg(x.message); }
  };
  if (!$('#detail').open) $('#detail').showModal();
}

/* ---------- mutatie: beoordelen, goedkeuren of afwijzen per regel ---------- */
function mutationLine(it) {
  const d = it.data, v = d.vorige || {};
  if (it.type === 'roy') return [sorName(v), `Uit dienst per ${esc(d.datum)} · ${esc(d.reden)}${d.toel ? ` — ${esc(d.toel)}` : ''}<br><span class="muted">${esc(v.functie || '')}</span>`];
  if (it.type === 'wij') return [sorName(v), `Per ${esc(d.datum)}${d.functie ? `<br>Functie: ${esc(v.functie || '—')} → <b>${esc(d.functie)}</b>` : ''}${d.loon ? `<br>Bruto maandloon: ${esc(v.loon || '—')} → <b>${esc(d.loon)}</b>` : ''}`];
  return [sorName(d), `Geboren ${esc(d.geb)} · ${esc(d.g)}${d.id ? ` · ID ${esc(d.id)}` : ''}<br>Functie: <b>${esc(d.functie)}</b> · in dienst ${esc(d.indienst || '')} · bruto maandloon ${esc(d.loon || '')}${d.adres ? `<br><span class="muted">${esc(d.adres)} ${esc(d.huisnr || '')}</span>` : ''}`];
}
async function openMutation(id, message = '') {
  let d;
  try { await sorClasses(); d = await api('sor/mutations/' + id); } catch (x) { return sorDetailError(x); }
  const m = d.mutation, p = d.policy, write = sorCanWrite() && m.status !== 'afgehandeld', todo = m.items.filter(x => !x.besluit).length;
  $('#detailBody').innerHTML = `<div class="detail">
    <h1>${esc(m.reference)}</h1>
    <p>SOR-mutatie · ingediend ${when(m.submitted_at)} door ${esc(m.submitted_by)}</p>
    <div class="meta">
      <div><b>Status</b><br><span class="badge ${esc(m.status)}">${esc(SOR_STATUS[m.status] || m.status)}</span>${m.handled_by ? `<br><span class="muted">Laatst behandeld door ${esc(m.handled_by)}</span>` : ''}</div>
      <div><b>Werkgever</b><br><button type="button" class="link" data-open-policy="${esc(p.id)}">${esc(p.company)}</button><br><span class="muted">Polis ${esc(p.policy_number || '—')}</span></div>
      <div><b>Digitaal ondertekend door</b><br>${esc(m.ondertekenaar?.naam || '—')}<br><span class="muted">${esc(m.ondertekenaar?.functie || '')}</span></div>
    </div>
    <p class="msg ok" id="sorMsg" role="status">${esc(message)}</p>
    ${write && m.status === 'nieuw' ? '<p><button type="button" id="startMutation">In behandeling nemen</button></p>' : ''}
    <h2>Mutatieregels (${m.items.length - todo} van ${m.items.length} beoordeeld)</h2>
    <p class="muted">De arbeiderslijst wordt pas definitief bijgewerkt nadat een regel is goedgekeurd. Zodra alle regels zijn beoordeeld, is de mutatie afgehandeld en ontvangt de werkgever een bevestiging per e-mail.</p>
    ${m.items.map(it => { const [who, what] = mutationLine(it), b = it.besluit; return `<div class="mutation ${b ? esc(b.besluit) : ''}" data-key="${esc(it.key)}">
      <div><span class="badge">${esc(it.soort)}</span> <b>${who}</b><br>${what}</div>
      ${b ? `<div><span class="badge ${b.besluit === 'goedgekeurd' ? 'afgerond' : 'afgewezen'}">${b.besluit === 'goedgekeurd' ? 'Goedgekeurd en verwerkt' : 'Afgewezen'}</span><br><span class="muted">${esc(b.door)} · ${when(b.op)}${b.klasse ? `<br>Gevarenklasse ${esc(b.klasse)} — ${esc(b.klasse_omschrijving || '')}` : ''}${b.toelichting ? `<br>${esc(b.toelichting)}` : ''}</span></div>`
        : write ? `<div class="decide">${it.klasseNodig ? classSelect('data-klasse', null, it.voorstel) : ''}<input data-note maxlength="500" placeholder="Toelichting (verplicht bij afwijzen)" aria-label="Toelichting"><span class="line"><button type="button" data-decide="goedgekeurd">Goedkeuren</button><button type="button" class="danger" data-decide="afgewezen">Afwijzen</button></span></div>`
        : '<div><span class="badge nieuw">Nog te beoordelen</span></div>'}
    </div>`; }).join('')}
    ${write && todo > 1 ? '<p><button type="button" class="btn ghost" id="approveAll">Alle openstaande regels goedkeuren</button></p>' : ''}
    <h2>Mutatiehistorie</h2>${historyList(d.history)}
  </div>`;
  const body = $('#detailBody'), msg = t => { $('#sorMsg').className = 'msg'; $('#sorMsg').textContent = t; };
  const decision = (box, besluit) => {
    const sel = box.querySelector('[data-klasse]'), out = { key: box.dataset.key, besluit, toelichting: box.querySelector('[data-note]').value };
    if (sel && besluit === 'goedgekeurd') { if (sel.value === '') throw new Error('Kies eerst de gevarenklasse voor deze regel.'); out.klasse = +sel.value; }
    return out;
  };
  const send = async besluiten => {
    const r = await sorPost(`mutations/${id}/decisions`, { besluiten });
    await openMutation(id, r.status === 'afgehandeld' ? `De mutatie is afgehandeld. E-mailbevestiging aan de werkgever: ${r.mail}.` : 'Het besluit is vastgelegd.'); loadSor();
  };
  body.onclick = async e => {
    const policy = e.target.closest('[data-open-policy]'), btn = e.target.closest('[data-decide]');
    if (policy) return openPolicy(policy.dataset.openPolicy);
    try {
      if (e.target.id === 'startMutation') { e.target.disabled = true; await sorPost(`mutations/${id}/start`); await openMutation(id, 'De mutatie is in behandeling genomen.'); loadSor(); }
      else if (btn) { const d1 = decision(btn.closest('.mutation'), btn.dataset.decide); btn.disabled = true; await send([d1]); }
      else if (e.target.id === 'approveAll') {
        const all = [...body.querySelectorAll('.mutation .decide')].map(x => decision(x.closest('.mutation'), 'goedgekeurd'));
        if (window.confirm(`${all.length} openstaande regel(s) goedkeuren en de arbeiderslijst definitief bijwerken?`)) await send(all);
      }
    } catch (x) { for (const b of body.querySelectorAll('button:disabled')) b.disabled = false; msg(x.message); }
  };
  if (!$('#detail').open) $('#detail').showModal();
}
