/* Beheerportaal Inderson Insurance Brokers N.V. */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LABELS = { nieuw: 'Nieuw', in_behandeling: 'In behandeling', wacht_op_klant: 'Wacht op klant', doorgestuurd: 'Doorgestuurd', afgerond: 'Afgerond', afgewezen: 'Afgewezen' };
const when = d => new Date(d).toLocaleString('nl-NL', { dateStyle: 'medium', timeStyle: 'short' });
const size = n => n > 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
let loginEmail = '', timer, userRole = '', inactivityTimer;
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
  userRole = me.rol || '';
  $('#tabManagement').hidden = userRole !== 'administrator';
  $('#export').hidden = userRole !== 'administrator';
  $('#trashOps').hidden = userRole !== 'administrator';
  $('#tabAudit').hidden = userRole === 'medewerker';
  $('#tabSor').hidden = !me.sor;
  $('#sorTestNotice').hidden = !(me.sor && me.proef);
  resetInactivity();
  const notes = [];
  if (me.sor && me.proef) notes.push('Testomgeving in proefmodus: er worden geen echte e-mails verzonden.');
  else if (!me.mail) notes.push('E-mail is nog niet ingesteld: aanvragen worden opgeslagen, maar kantoor en klant krijgen nog geen e-mail. Vul RESEND_API_KEY in op Render.');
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
    msg.textContent = j.kanaal === 'proef' ? 'Testomgeving: er wordt geen e-mail verzonden. Als dit adres geregistreerd is, staat de code in de Render-logs van de stagingdienst ([BEHEER PROEFCODE]). De code is 10 minuten geldig.' : 'Als dit adres geregistreerd is, is de code per e-mail verzonden. De code is 10 minuten geldig.';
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
let trashMode=false, selected=new Set(), listRows=[], trashBusy=false, loadSequence=0, loadingList=false;
const trashOps=document.createElement('div');
trashOps.id='trashOps'; trashOps.hidden=true;
trashOps.innerHTML='<div class="trash-toolbar"><button type="button" id="trashAction" disabled>Wissen (0)</button><button type="button" id="trashToggle">Prullenbak</button><span id="trashFeedback" role="status"></span></div>';
$('#list').before(trashOps);
const trashStyle=document.createElement('style');
trashStyle.textContent='#trashOps[hidden]{display:none!important}.trash-toolbar{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin:12px 0}.trash-toolbar #trashAction{background:#992b34;color:white}.trash-toolbar #trashAction:disabled{opacity:.45;cursor:not-allowed}.trash-toolbar #trashToggle{background:#fff;color:#12334e;border:1px solid #12334e}.trash-row{display:flex;gap:10px;align-items:center;margin-bottom:8px}.trash-row input{width:20px;height:20px;flex:0 0 20px}.trash-row .row{flex:1;min-width:0;margin:0}';
document.head.appendChild(trashStyle);
function refreshTrashButtons(){
  $('#trashAction').disabled=trashBusy||loadingList||selected.size===0;
  $('#trashAction').textContent=(trashMode?'Herstellen':'Wissen')+' ('+selected.size+')';
  $('#trashToggle').textContent=trashMode?'Terug naar aanvragen':'Prullenbak';
  $('#trashToggle').disabled=trashBusy;
  for(const c of $('#list').querySelectorAll('[data-select-id]'))c.disabled=trashBusy||loadingList;
  $('#export').hidden=userRole!=='administrator'||trashMode;
  $('#counts').hidden=trashMode;
}
$('#trashToggle').onclick=()=>{
  if(userRole!=='administrator'||trashBusy)return;
  trashMode=!trashMode; $('#trashFeedback').textContent=''; load();
};
$('#trashAction').onclick=async()=>{
  if(userRole!=='administrator'||trashBusy||loadingList||!selected.size)return;
  const ids=[...selected], refs=listRows.filter(x=>selected.has(x.id)).map(x=>x.reference);
  if(ids.length>100){$('#trashFeedback').textContent='Selecteer maximaal 100 dossiers.';return;}
  const action=trashMode?'restore':'trash';
  const detail=refs.slice(0,10).join(', ')+(refs.length>10?' …':'');
  if(!window.confirm((trashMode?'Herstel':'Wis')+' '+ids.length+' geselecteerde dossier(s)?\n\n'+detail+'\n\n'+(trashMode?'De dossiers keren terug naar het overzicht.':'De dossiers gaan naar de prullenbak. Dit kan worden hersteld.')))return;
  trashBusy=true;refreshTrashButtons();
  try{
    const r=await api('trash',{method:'POST',body:JSON.stringify({ids,action,confirm:true})});
    $('#trashFeedback').textContent=r.count+' dossier(s) '+(trashMode?'hersteld.':'gewist.');
    await load();
  }catch(e){$('#trashFeedback').textContent=e.message;}
  finally{trashBusy=false;refreshTrashButtons();}
};
$('#list').onchange=e=>{
  const c=e.target.closest('[data-select-id]');
  if(!c||userRole!=='administrator'||trashBusy||loadingList)return;
  if(c.checked)selected.add(c.dataset.selectId);else selected.delete(c.dataset.selectId);
  refreshTrashButtons();
};
async function load() {
  const seq=++loadSequence; loadingList=true; selected.clear(); listRows=[]; refreshTrashButtons(); $('#list').innerHTML='<div class="card">Overzicht wordt geladen…</div>';
  const p = new URLSearchParams({ q: $('#search').value.trim(), status: $('#filter').value });
  $('#export').href = '/api/admin/export.csv?' + p;
  try {
    const { items, counts } = await api((trashMode&&userRole==='administrator'?'trash?':'applications?')+p);
    if(seq!==loadSequence)return;listRows=items;
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    $('#counts').innerHTML = [['', 'Alle aanvragen', total], ...Object.entries(LABELS).map(([k, l]) => [k, l, counts[k] || 0])]
      .map(([k, l, n]) => `<button class="count${$('#filter').value === k ? ' on' : ''}" data-status="${k}"><b>${n}</b>${esc(l)}</button>`).join('');
    $('#list').innerHTML = items.length ? items.map(x => `
      ${userRole==='administrator'?'<div class="trash-row"><input type="checkbox" data-select-id="'+esc(x.id)+'" aria-label="Selecteer '+esc(x.reference)+'">':''}
      <button class="row" data-id="${esc(x.id)}" ${trashMode?'disabled':''}>
        <span><span class="ref">${esc(x.reference)}</span><br><span class="muted">${when(x.created_at)}</span></span>
        <span><b>${esc(x.applicant_name || 'Naam niet herkend')}</b><br><span class="muted">${esc(x.product)}${x.attachment_count ? ` · ${x.attachment_count} bijlage(n)` : ''}</span></span>
        <span>${esc(x.applicant_email || '—')}<br><span class="muted">${esc(x.applicant_phone ? '+' + x.applicant_phone : '')}</span></span>
        <span class="badge ${esc(x.status)}">${esc(LABELS[x.status] || x.status)}</span>
      </button>${userRole==='administrator'?'</div>':''}`).join('') : '<div class="card">'+(trashMode?'De prullenbak is leeg of bevat geen passende dossiers.':'Geen aanvragen gevonden.')+'</div>';
  } catch (x) { if(seq===loadSequence)$('#list').innerHTML = `<div class="card msg">${esc(x.message)}</div>`; } finally { if(seq===loadSequence){loadingList=false;refreshTrashButtons();} }
}
$('#list').onclick = e => { const r = e.target.closest('.row'); if (r&&!trashMode) openDetail(r.dataset.id); };
$('#counts').onclick = e => { const c = e.target.closest('.count'); if (c) { $('#filter').value = c.dataset.status; load(); } };
$('#filter').onchange = load;
$('#search').oninput = () => { loadingList=true; selected.clear(); for(const c of $('#list').querySelectorAll('[data-select-id]')){c.checked=false;c.disabled=true;}refreshTrashButtons();clearTimeout(timer);timer=setTimeout(load,300); };

/* ---------- dossier ---------- */
async function openDetail(id) {
  let item;
  try { ({ item } = await api('applications/' + id)); } catch (x) { alertInline(x.message); return; }
  const fields = Array.isArray(item.fields) ? item.fields : [];
  $('#detailBody').onclick = null;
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
/* ---------- managementdashboard ---------- */
const managementTab = document.createElement('button');
managementTab.id = 'tabManagement'; managementTab.setAttribute('role','tab');
managementTab.setAttribute('aria-selected','false'); managementTab.textContent = 'Management'; managementTab.hidden = true;
$('#tabAudit').after(managementTab);
const managementView = document.createElement('section');
managementView.id = 'managementView'; managementView.hidden = true;
managementView.innerHTML = `<div class="mg-head"><div><h1>Managementdashboard</h1><p>Instroom, afhandeling en communicatie</p></div><div class="mg-controls"><label>Ontvangstperiode <select id="mgPeriod"><option value="30">Laatste 30 dagen</option><option value="90">Laatste 90 dagen</option><option value="365">Laatste 365 dagen</option><option value="all">Alle periodes</option></select></label><label><input type="checkbox" id="mgTests"> Testdossiers tonen</label><button id="mgRefresh" type="button">Vernieuwen</button></div></div><p class="mg-caption" id="mgMeta" role="status">Rapport wordt geladen...</p><div id="mgBody" aria-live="polite"></div>`;
$('#auditView').after(managementView);
const managementStyle = document.createElement('style');
managementStyle.textContent = `
#managementView{color:#12334e;padding:12px 0 32px}#managementView[hidden],#tabManagement[hidden]{display:none!important}
.mg-head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin:10px 0 14px}.mg-head h1{margin:0;font-size:24px}.mg-head p,.mg-caption{margin:6px 0;color:#536777;font-size:13px}.mg-controls{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.mg-controls label{font-size:13px;display:flex;gap:6px;align-items:center}.mg-controls select{max-width:180px}.mg-controls button{min-height:36px}
.mg-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:12px;margin:16px 0}.mg-kpi,.mg-panel{background:#fff;border:1px solid #d7e3ec;border-radius:12px;padding:16px;box-shadow:0 2px 8px rgba(12,42,68,.04)}.mg-kpi small{display:block;color:#536777;font-size:12px;line-height:1.4}.mg-kpi strong{font-size:32px;line-height:1.5;display:block;font-variant-numeric:tabular-nums}.mg-kpi.warn strong{color:#a75b16}.mg-kpi.done strong{color:#15704c}.mg-panels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.mg-panel h2{font-size:16px;margin:0 0 14px}.mg-panel p{font-size:13px;color:#536777}.mg-row{display:grid;grid-template-columns:minmax(100px,1.3fr) 1fr 36px;gap:8px;align-items:center;margin:10px 0;font-size:13px}.mg-row span{overflow-wrap:anywhere}.mg-track{height:9px;border-radius:999px;background:#e7edf3;overflow:hidden}.mg-bar{display:block;height:100%;background:#397ba7;border-radius:999px}.mg-row strong{text-align:right;font-variant-numeric:tabular-nums}.mg-foot{font-size:12px;color:#536777;margin-top:12px}.mg-panel table{width:100%;font-size:13px;border-collapse:collapse}.mg-panel th,.mg-panel td{padding:8px 4px;text-align:left;border-bottom:1px solid #e7edf3}.mg-panel td:last-child,.mg-panel th:last-child{text-align:right}
@media(max-width:700px){.mg-panels{grid-template-columns:1fr}.mg-head h1{font-size:20px}}
`;
document.head.appendChild(managementStyle);
const mgNumber = n => Number(n || 0).toLocaleString('nl-NL');
function metricBars(items) {
  if (!items.length) return '<p>Geen gegevens in deze periode.</p>';
  const max = Math.max(1,...items.map(x => Number(x[1]) || 0));
  return items.map(([label,n]) => `<div class="mg-row"><span>${esc(label)}</span><span class="mg-track" aria-hidden="true"><span class="mg-bar" style="width:${Math.min(100,Math.max(0,Number(n)/max*100))}%"></span></span><strong>${mgNumber(n)}</strong></div>`).join('');
}
let mgRequest=0;
async function loadManagement() {
  if (userRole !== 'administrator') return;
  const request=++mgRequest;
  $('#mgMeta').textContent='Rapport wordt geladen…';
  $('#mgBody').innerHTML='';
  try {
    const period=$('#mgPeriod').value, tests=$('#mgTests').checked;
    const r=await api('management?'+new URLSearchParams({period,tests:tests?'1':'0'}));
    if (request!==mgRequest) return;
    const s=r.summary, a=r.age;
    const cards=[['Ontvangen',s.received,''],['Openstaand',s.open,'warn'],['Afgerond',s.completed,'done'],['Afgewezen',s.rejected,''],['Open > 7 dagen',Number(a.within30)+Number(a.over30),'warn'],['Bijlagen',s.documents,'']];
    const monthly=r.trend.map(x=>[x.month,x.n]);
    const states=Object.entries(LABELS).map(([k,v])=>[v,r.statuses.find(x=>x.status===k)?.n||0]);
    const products=r.products.map(x=>[x.product,x.n]);
    const aging=[['0–7 dagen',a.within7],['8–30 dagen',a.within30],['Meer dan 30 dagen',a.over30]];
    const communication=r.messages.length?`<table><thead><tr><th>Kanaal</th><th>Verzendresultaat</th><th>Aantal</th></tr></thead><tbody>${r.messages.map(x=>`<tr><td>${esc(x.channel)}</td><td>${esc(x.status)}</td><td>${mgNumber(x.n)}</td></tr>`).join('')}</tbody></table>`:'<p>Geen berichten geregistreerd.</p>';
    $('#mgMeta').textContent=`Peildatum: ${when(r.generatedAt)} · ${mgNumber(r.tests)} herkenbare testdossiers ${tests?'inbegrepen':'uitgesloten'}. Status op peildatum, geselecteerd op ontvangstdatum.`;
    $('#mgBody').innerHTML=`<div class="mg-kpis">${cards.map(([label,n,c])=>`<div class="mg-kpi ${c}"><small>${esc(label)}</small><strong>${mgNumber(n)}</strong></div>`).join('')}</div><div class="mg-panels"><section class="mg-panel"><h2>Statusverdeling</h2>${metricBars(states)}</section><section class="mg-panel"><h2>Aanvragen per product</h2>${metricBars(products)}</section><section class="mg-panel"><h2>Instroom per maand</h2>${metricBars(monthly)}<p>Maximaal de laatste twaalf kalendermaanden binnen de selectie.</p></section><section class="mg-panel"><h2>Ouderdom open dossiers</h2>${metricBars(aging)}<p>Leeftijd sinds ontvangst, niet sinds de laatste statuswijziging.</p></section><section class="mg-panel"><h2>Automatische berichten</h2>${communication}<p>Verzonden betekent geaccepteerd door de provider; aflevering wordt hier niet apart gemeten.</p></section></div><p class="mg-foot">Testfilter gebruikt expliciete proefmarkeringen in naam of formulier. Niet-gemarkeerde proefaanvragen kunnen nog meetellen. Er worden geen persoonlijke klantgegevens in dit overzicht getoond.</p>`;
  } catch(x) { if(request===mgRequest) $('#mgBody').innerHTML=`<div class="card msg">${esc(x.message)}</div>`; }
}
$('#mgRefresh').onclick=loadManagement;
$('#mgPeriod').onchange=loadManagement;
$('#mgTests').onchange=loadManagement;
function tab(name) {
  if(name==='management' && userRole!=='administrator') return;
  for(const [n,id,view] of [['apps','tabApps','appsView'],['sor','tabSor','sorView'],['audit','tabAudit','auditView'],['management','tabManagement','managementView']]){
    $('#'+id).setAttribute('aria-selected',String(n===name)); $('#'+view).hidden=n!==name;
  }
  if(name==='audit')loadAudit(); else if(name==='management')loadManagement(); else if(name==='sor')sorSwitch(sorMode); else load();
}
$('#tabApps').onclick=()=>tab('apps');
$('#tabAudit').onclick=()=>tab('audit');
$('#tabSor').onclick=()=>tab('sor');
$('#tabManagement').onclick=()=>tab('management');

boot();
