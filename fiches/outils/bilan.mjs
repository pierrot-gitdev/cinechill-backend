// Le bilan du chantier : où on en est, ce que le modèle connaît, quelles
// étiquettes servent, lesquelles manquent. À lire à chaque point d'étape.
//
//   node outils/bilan.mjs [--assembler]
//
// `--assembler` écrit `fiches/toutes.jsonl` : une fiche par ligne, lots
// validés seulement, chaque fiche estampillée (modèle, versions, date).
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const index = JSON.parse(readFileSync(join(root, 'lots', 'index.json'), 'utf8'));
// La série des plateformes (`preparer-plateformes.mjs`) s'ajoute au catalogue.
const platFile = join(root, 'lots', 'plateformes.json');
const plat = existsSync(platFile) ? JSON.parse(readFileSync(platFile, 'utf8')) : null;
const allLots = [...index.lots, ...(plat?.lots ?? [])];
const state = existsSync(join(root, 'etat.json')) ? JSON.parse(readFileSync(join(root, 'etat.json'), 'utf8')) : {lots: {}};
const vocab = JSON.parse(readFileSync(join(root, 'vocabulaire.json'), 'utf8'));
const done = allLots.filter((l) => state.lots[l.lot]?.valide);
const failed = allLots.filter((l) => state.lots[l.lot] && !state.lots[l.lot].valide).map((l) => l.lot);
const next = index.lots.find((l) => !state.lots[l.lot]?.valide);
const nextPlat = plat?.lots.find((l) => !state.lots[l.lot]?.valide);
const connus = {2: 0, 1: 0, 0: 0};
const use = {}; const manque = new Map(); const lines = [];
for (const l of done) {
  const meta = state.lots[l.lot];
  for (const f of JSON.parse(readFileSync(join(root, 'fiches', `${l.lot}.json`), 'utf8'))) {
    connus[f.connu]++;
    for (const x of f.facettes ?? []) use[`${x.type}|${x.etiquette}`] = (use[`${x.type}|${x.etiquette}`] ?? 0) + 1;
    for (const m of f.manque ?? []) manque.set(`${m.type}|${String(m.proposition).toLowerCase()}`, (manque.get(`${m.type}|${String(m.proposition).toLowerCase()}`) ?? 0) + 1);
    lines.push(JSON.stringify({...f, _: {lot: l.lot, modele: meta.modele, vocabulaire: meta.vocabulaire, consigne: meta.consigne, date: meta.date}}));
  }
}
const films = done.reduce((s, l) => s + l.films, 0);
console.log(`${done.length} lots validés sur ${allLots.length} · ${films} films`);
if (plat) {
  const platDone = plat.lots.filter((l) => state.lots[l.lot]?.valide);
  console.log(`série des plateformes : ${platDone.length} lots sur ${plat.lots.length}` +
    (nextPlat ? ` · prochain : ${nextPlat.lot}` : ' · terminée'));
}
if (failed.length) console.log(`lots à corriger : ${failed.join(', ')}`);
if (next && !plat) console.log(`prochain lot : ${next.lot} (de ${next.votes_max} à ${next.votes_min} votes)`);
console.log(`bien connus ${connus[2]}, vaguement ${connus[1]}, inconnus ${connus[0]}`);
for (const [t, list] of Object.entries(vocab.types)) {
  const unused = list.filter((e) => !use[`${t}|${e.nom}`]).length;
  const top = list.map((e) => [e.nom, use[`${t}|${e.nom}`] ?? 0]).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([n, c]) => `${n} (${c})`).join(', ');
  console.log(`[${t}] ${list.length} étiquettes, ${unused} jamais servies · ${top}`);
}
const wanted = [...manque].sort((a, b) => b[1] - a[1]).slice(0, 30);
if (wanted.length) console.log('étiquettes proposées par le modèle : ' + wanted.map(([k, c]) => `${k.replace('|', ' : ')} (${c})`).join(' ; '));
if (process.argv.includes('--assembler')) {
  writeFileSync(join(root, 'fiches', 'toutes.jsonl'), lines.join('\n') + '\n');
  console.log(`fiches/toutes.jsonl : ${lines.length} fiches`);
}
