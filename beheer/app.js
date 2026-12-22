/* Beheerportaal Inderson Insurance Brokers N.V. */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LABELS = { nieuw: 'Nieuw', in_behandeling: 'In behandeling', wacht_op_klant: 'Wacht op klant', doorgestuurd: 'Doorgestuurd', afgerond: 'Afgerond', afgewezen: 'Afgewezen' };
const when = d => new Date(d).toLocaleString('nl-NL', { dateStyle: 'medium', timeStyle: 'short' });
const size = n => n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
let loginEmail = '', timer, userRole = 'administrator', inactivityTimer;
function resetInactivity() {
  clearTimeout(inactivityTimer);
  if (!$('#dashboard').hidden) inactivityTimer = setTimeout(() => { location.reload(); }, 15 * 60 * 1000);
}
for (const event of ['click', 'keydown']) document.addEventListener(event, resetInactivity);

async function api(path, opt = {}) {
  const r = await fetch('/api/admin/' + path, { ...opt, headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !path.startsWith('login') && path !== 'me') { location.reload(); throw new Error('Uw sessie is verlopen.'); }
  if (!r.ok) throw new Error(j.error || 'Verzoek mislukt');
  return j;
}

/* ---------- aanmelden ---------- */
async function boot() { try { showDash(await api('me')); } catch { /* niet aangemeld: het aanmeldscherm blijft staan */ } }
function showDash(me) {
  $('#login').hidden = true; $('#dashboard').hidden = false; $('#logout').hidden = false; $('#who').textContent = me.email;
  userRole = me.rol || 'administrator';
  $('#export').hidden = userRole !== 'administrator';
  $('#tabAudit').hidden = userRole === 'medewerker';
  resetInactivity();
  const notes = [];
  if (!me.mail) notes.push('E-mail is nog niet ingesteld: aanvragen worden opgeslagen, maar kantoor en klant krijgen nog geen e-mail. Vul RESEND_API_KEY in op Render.');
  if (!me.whatsapp) notes.push('WhatsApp is nog niet gekoppeld: klanten die toestemming geven krijgen nog geen WhatsApp-bericht.');
  $('#notices').innerHTML = notes.map(n => `<p class="notice">${esc(n)}</p>`).join('');
  load();
}
async function requestCode() {
  const msg = $('#loginMsg'); msg.className = 'msg'; msg.textContent = '';
  loginEmail = $('#email').value.trim();
  try {
    const j = await api('login/start', { method: 'POST', body: JSON.stringify({ email: loginEmail }) });
    $('#emailForm').hidden = true; $('#codeForm').hidden = false; $('#code').value = ''; $('#code').focus();
    msg.className = 'msg ok';
    msg.textContent = 'Als dit adres geregistreerd is, is de code per e-mail verzonden. De code is 10 minuten geldig.';
  } catch (x) { msg.textContent = x.message; }
}
$('#emailForm').onsubmit = e => { e.preventDefault(); requestCode(); };
$('#again').onclick = () => { $('#codeForm').hidden = true; $('#emailForm').hidden = false; $('#loginMsg').textContent = ''; };
$('#codeForm').onsubmit = async e => {
  e.preventDefault();
  try { await api('login/verify', { method: 'POST', body: JSON.stringify({ email: loginEmail, code: $('#code').value }) }); showDash(await api('me')); }
  catch (x) { $('#loginMsg').className = 'msg'; $('#loginMsg').textContent = x.message; }
};
$('#logout').onclick = async () => { await api('logout', { method: 'POST' }).catch(() => {}); location.reload(); };

/* ---------- overzicht ---------- */
async function load() {
  const p = new URLSearchParams({ q: $('#search').value.trim(), status: $('#filter').value });
  $('#export').href = '/api/admin/export.csv?' + p;
  try {
    const { items, counts } = await api('applications?' + p);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    $('#counts').innerHTML = [['', 'Alle aanvragen', total], ...Object.entries(LABELS).map(([k, l]) => [k, l, counts[k] || 0])]
      .map(([k, l, n]) => `<button class="count${$('#filter').value === k ? ' on' : ''}" data-status="${k}"><b>${n}</b>${esc(l)}</button>`).join('');
    $('#list').innerHTML = items.length ? items.map(x => `
      <button class="row" data-id="${x.id}">
        <span><span class="ref">${esc(x.reference)}</span><br><span class="muted">${when(x.created_at)}</span></span>
        <span><b>${esc(x.applicant_name || 'Naam niet herkend')}</b><br><span class="muted">${esc(x.product)}${x.attachment_count ? ` · ${x.attachment_count} bijlage(n)` : ''}</span></span>
        <span>${esc(x.applicant_email || '—')}<br><span class="muted">${esc(x.applicant_phone ? '+' + x.applicant_phone : '')}</span></span>
        <span class="badge ${esc(x.status)}">${esc(LABELS[x.status] || x.status)}</span>
      </button>`).join('') : '<div class="card">Geen aanvragen gevonden.</div>';
  } catch (x) { $('#list').innerHTML = `<div class="card msg">${esc(x.message)}</div>`; }
}
$('#list').onclick = e => { const r = e.target.closest('.row'); if (r) openDetail(r.dataset.id); };
$('#counts').onclick = e => { const c = e.target.closest('.count'); if (c) { $('#filter').value = c.dataset.status; load(); } };
$('#filter').onchange = load;
$('#search').oninput = () => { clearTimeout(timer); timer = setTimeout(load, 300); };

/* ---------- dossier ---------- */
async function openDetail(id) {
  let item;
  try { ({ item } = await api('applications/' + id)); } catch (x) { alertInline(x.message); return; }
  const fields = Array.isArray(item.fields) ? item.fields : [];
  $('#detailBody').innerHTML = `<div class="detail">
    <h1>${esc(item.reference)}</h1>
    <p>${esc(item.product)} · ontvangen ${when(item.created_at)}</p>
    <div class="meta">
      <div><b>Klant</b><br>${esc(item.applicant_name || '—')}</div>
      <div><b>E-mail</b><br>${item.applicant_email ? `<a href="mailto:${esc(item.applicant_email)}">${esc(item.applicant_email)}</a>` : '—'}</div>
      <div><b>Telefoon</b><br>${item.applicant_phone ? `<a href="https://wa.me/${esc(item.applicant_phone)}" target="_blank" rel="noopener">+${esc(item.applicant_phone)}</a>` : '—'}<br><span class="muted">WhatsApp-updates: ${item.whatsapp_opt_in ? 'toestemming gegeven' : 'geen toestemming'}</span></div>
    </div>
    <form class="statusbox" id="statusForm">
      <div class="line"><b>Status</b><select id="newStatus">${Object.entries(LABELS).map(([v, l]) => `<option value="${v}" ${v === item.status ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <textarea id="note" maxlength="2000" placeholder="Interne notitie (blijft uitsluitend bij het dossier)"></textarea>
      <div class="line"><label><input type="checkbox" id="notify"> Klant informeren per e-mail${item.whatsapp_opt_in ? ' en WhatsApp' : ''}</label><button>Opslaan</button><span class="msg" id="statusMsg" role="status"></span></div>
    </form>
    <h2>Bijlagen</h2>
    <div class="files">${item.files.length ? item.files.map(f => `<a href="/api/admin/files/${f.id}">${esc(f.filename)} <span class="muted">(${size(f.byte_size)})</span></a>`).join('') : '<p>Geen bijlagen.</p>'}</div>
    <h2>Ingediende gegevens</h2>
    <table class="fields">${fields.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</table>
    <h2>Historie en notities</h2>
    <ul class="history">${item.history.map(h => `<li><b>${esc(LABELS[h.new_status] || h.new_status)}</b> · ${when(h.created_at)} · ${esc(h.changed_by)}${h.note ? `<br>${esc(h.note)}` : ''}</li>`).join('')}</ul>
    <h2>Verzonden berichten</h2>
    ${item.messages.length ? `<table class="log"><tr><th>Wanneer</th><th>Kanaal</th><th>Aan</th><th>Soort</th><th>Resultaat</th></tr>${item.messages.map(m => `<tr><td>${when(m.created_at)}</td><td>${esc(m.channel)}</td><td>${esc(m.recipient)}</td><td>${esc(m.template || '')}</td><td>${esc(m.status)}${m.error ? `<br><span class="muted">${esc(m.error)}</span>` : ''}</td></tr>`).join('')}</table>` : '<p>Nog geen berichten.</p>'}
  </div>`;
  if (userRole === 'auditor') {
    $('#statusForm').hidden = true;
    for (const a of $('#detailBody').querySelectorAll('.files a')) a.removeAttribute('href');
  }
  $('#statusForm').onsubmit = async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button'); btn.disabled = true; $('#statusMsg').textContent = '';
    try {
      await api('applications/' + id + '/status', { method: 'POST', body: JSON.stringify({ status: $('#newStatus').value, note: $('#note').value, notify: $('#notify').checked }) });
      await openDetail(id); load();
    } catch (x) { $('#statusMsg').textContent = x.message; btn.disabled = false; }
  };
  if (!$('#detail').open) $('#detail').showModal();
}
function alertInline(text) { $('#list').insertAdjacentHTML('afterbegin', `<div class="card msg">${esc(text)}</div>`); }

/* ---------- logboek ---------- */
async function loadAudit() {
  try {
    const { items } = await api('audit?limit=300');
    $('#audit').innerHTML = items.length ? `<table class="log"><tr><th>Wanneer</th><th>Wie</th><th>Handeling</th><th>Dossier</th><th>Details</th></tr>${items.map(a => `<tr><td>${when(a.created_at)}</td><td>${esc(a.admin_email)}</td><td>${esc(a.action)}</td><td>${esc(a.reference || '')}</td><td>${esc(a.detail || '')}</td></tr>`).join('')}</table>` : '<p style="padding:20px">Nog geen handelingen vastgelegd.</p>';
  } catch (x) { $('#audit').innerHTML = `<p class="msg" style="padding:20px">${esc(x.message)}</p>`; }
}
function tab(audit) {
  $('#tabApps').setAttribute('aria-selected', String(!audit)); $('#tabAudit').setAttribute('aria-selected', String(audit));
  $('#appsView').hidden = audit; $('#auditView').hidden = !audit;
  if (audit) loadAudit(); else load();
}
$('#tabApps').onclick = () => tab(false);
$('#tabAudit').onclick = () => tab(true);

boot();
