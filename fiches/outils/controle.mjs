// Le contrôle croisé d'une tranche : les fiches refaites à l'aveugle
// (`controle/tranche-NN-fiches.json`) comparées aux premières.
//
//   node outils/controle.mjs 01
//   node outils/controle.mjs s01   (séries : jamais comparées aux films)
import {readFileSync, readdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const n = process.argv[2];
const second = JSON.parse(readFileSync(join(root, 'controle', `tranche-${n}-fiches.json`), 'utf8'));
const titles = new Map(JSON.parse(readFileSync(join(root, 'controle', `tranche-${n}-lot.json`), 'utf8')).map((f) => [f.id, f.titre]));
const first = new Map();
for (const file of readdirSync(join(root, 'fiches')).filter((f) =>
  (/^s\d/.test(n) ? /^serie-\d{4}\.json$/ : /^(lot|plat|opus)-\d{4}\.json$/).test(f))) {
  for (const f of JSON.parse(readFileSync(join(root, 'fiches', file), 'utf8'))) first.set(f.id, f);
}
const TYPES = ['situation', 'personnages', 'lieu', 'epoque', 'ambiance', 'forme', 'theme'];
let m = 0; let m0 = 0; let m1 = 0; let fin = 0; let films = 0;
const shared = Object.fromEntries(TYPES.map((t) => [t, 0])); const both = Object.fromEntries(TYPES.map((t) => [t, 0]));
let inter = 0; let union = 0; const worst = [];
for (const b of second) {
  const a = first.get(b.id);
  if (!a || !a.mesures || !b.mesures) continue;
  films++;
  let far = 0;
  for (const k of Object.keys(a.mesures)) { const d = Math.abs(a.mesures[k] - b.mesures[k]); m++; if (d === 0) m0++; if (d <= 1) m1++; else far++; }
  if (a.fin === b.fin) fin++;
  const la = new Set(a.facettes.map((x) => `${x.type}|${x.etiquette}`)); const lb = new Set(b.facettes.map((x) => `${x.type}|${x.etiquette}`));
  const common = [...la].filter((x) => lb.has(x)).length;
  inter += common; union += new Set([...la, ...lb]).size;
  for (const t of TYPES) {
    const ta = [...la].filter((x) => x.startsWith(t + '|')); const tb = [...lb].filter((x) => x.startsWith(t + '|'));
    if (ta.length && tb.length) { both[t]++; if (ta.some((x) => tb.includes(x))) shared[t]++; }
  }
  worst.push({titre: titles.get(b.id), commun: common, total: new Set([...la, ...lb]).size, far});
}
const pct = (a, b) => `${b ? Math.round(100 * a / b) : 0} %`;
console.log(`${films} films refichés à l'aveugle`);
console.log(`mesures identiques ${pct(m0, m)}, à un point près ${pct(m1, m)} ; fin identique ${fin}/${films}`);
console.log(`étiquettes communes : ${pct(inter, union)} de toutes celles données par l'une ou l'autre fiche`);
console.log('au moins une étiquette commune, par type : ' + TYPES.map((t) => `${t} ${shared[t]}/${both[t]}`).join(' · '));
worst.sort((a, b) => a.commun / a.total - b.commun / b.total);
console.log('les moins concordants : ' + worst.slice(0, 4).map((w) => `${w.titre} (${w.commun}/${w.total})`).join(' ; '));
