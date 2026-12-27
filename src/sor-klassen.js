/* Wettelijke gevarenklassen voor het SOR-beheerportaal.
   De lijst en de functiematrix worden eenmalig gelezen uit formulieren/sor.html, zodat het aanvraagformulier en het
   beheerportaal altijd dezelfde indeling gebruiken. Het automatische resultaat is uitsluitend een voorstel;
   een medewerker van IIB stelt de klasse vast. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FORM = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'formulieren', 'sor.html');
function read(name, html) {
  const m = new RegExp('^var ' + name + ' = (\\[.*\\]);\\s*$', 'm').exec(html);
  if (!m) throw new Error('SOR-gevarenklassen: ' + name + ' niet gevonden in formulieren/sor.html');
  return JSON.parse(m[1]);
}
const html = fs.readFileSync(FORM, 'utf8');
const WET = read('WETTELIJKE_KLASSEN', html);
const MATRIX = read('FUNCTIEMATRIX', html);

const norm = v => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const index = MATRIX.flatMap(r => r.t.map(w => ({ w: norm(w), r: r.w }))).filter(x => x.w && WET[x.r]).sort((a, b) => b.w.length - a.w.length);

/* Alle klassen, voor de keuzelijst in het portaal: i = positie in de wettelijke lijst. */
export const klassen = WET.map((w, i) => ({ i, klasse: w.k, omschrijving: w.o, kort: w.s }));
export const klasse = i => (Number.isInteger(i) && WET[i]) ? { i, klasse: WET[i].k, omschrijving: WET[i].o, kort: WET[i].s } : null;

/* Voorstel op basis van de functie; null als er geen eenduidige treffer is. */
export function voorstel(functie) {
  const f = norm(functie);
  if (!f) return null;
  const padded = ' ' + f + ' ';
  const hits = index.filter(x => padded.includes(' ' + x.w + ' ') || (x.w.length >= 5 && f.includes(x.w)));
  if (!hits.length) return null;
  const rules = [...new Set(hits.filter(h => h.w.length === hits[0].w.length).map(h => h.r))];
  if (new Set(rules.map(r => WET[r].k)).size > 1) return null;
  return klasse(rules[0]);
}
