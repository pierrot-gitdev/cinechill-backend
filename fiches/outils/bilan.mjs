// Le bilan du chantier : où on en est, ce que le modèle connaît, quelles
// étiquettes servent, lesquelles manquent. À lire à chaque point d'étape.
//
//   node outils/bilan.mjs [--assembler]
//
// `--assembler` écrit `fiches/toutes.jsonl` : une fiche par ligne, lots
// validés seulement, chaque fiche estampillée (modèle, versions, date). Les
// séries vont à part, dans `fiches/series.jsonl` : leurs identifiants
// recoupent ceux des films.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyReviews} from './relecture.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const index = JSON.parse(readFileSync(join(root, 'lots', 'index.json'), 'utf8'));
// La série des plateformes (`preparer-plateformes.mjs`) s'ajoute au catalogue.
const platFile = join(root, 'lots', 'plateformes.json');
const plat = existsSync(platFile) ? JSON.parse(readFileSync(platFile, 'utf8')) : null;
// La seconde passe (`preparer-resumes.mjs`) refait des films déjà fichés : sa
// fiche remplace l'ancienne à l'assemblage.
const resFile = join(root, 'lots', 'resumes.json');
const res = existsSync(resFile) ? JSON.parse(readFileSync(resFile, 'utf8')) : null;
// Les films restants (`preparer-restants.mjs`), écrits par Opus 5.5.
const opusFile = join(root, 'lots', 'restants.json');
const opus = existsSync(opusFile) ? JSON.parse(readFileSync(opusFile, 'utf8')) : null;
const allLots = [...index.lots, ...(plat?.lots ?? []), ...(res?.lots ?? []), ...(opus?.lots ?? [])];
const state = existsSync(join(root, 'etat.json')) ? JSON.parse(readFileSync(join(root, 'etat.json'), 'utf8')) : {lots: {}};
const vocab = JSON.parse(readFileSync(join(root, 'vocabulaire.json'), 'utf8'));
const done = allLots.filter((l) => state.lots[l.lot]?.valide);
const failed = allLots.filter((l) => state.lots[l.lot] && !state.lots[l.lot].valide).map((l) => l.lot);
const next = index.lots.find((l) => !state.lots[l.lot]?.valide);
const nextPlat = plat?.lots.find((l) => !state.lots[l.lot]?.valide);
const connus = {2: 0, 1: 0, 0: 0};
const use = {}; const manque = new Map();
// Une fiche par film : celle du dernier lot validé qui le contient (la
// seconde passe vient après le catalogue et les plateformes).
const latest = new Map();
for (const l of done) {
  const meta = state.lots[l.lot];
  for (const f of JSON.parse(readFileSync(join(root, 'fiches', `${l.lot}.json`), 'utf8'))) {
    latest.set(f.id, {...f, _: {lot: l.lot, modele: meta.modele, vocabulaire: meta.vocabulaire,
      consigne: /^(res|opus)-/.test(l.lot) ? `${meta.consigne}+resume-1` : meta.consigne, date: meta.date}});
  }
}
// La relecture des étiquettes passe par-dessus toutes les séries.
const reviews = applyReviews(latest);
const lines = [];
for (const f of latest.values()) {
  connus[f.connu]++;
  for (const x of f.facettes ?? []) use[`${x.type}|${x.etiquette}`] = (use[`${x.type}|${x.etiquette}`] ?? 0) + 1;
  for (const m of f.manque ?? []) manque.set(`${m.type}|${String(m.proposition).toLowerCase()}`, (manque.get(`${m.type}|${String(m.proposition).toLowerCase()}`) ?? 0) + 1);
  lines.push(JSON.stringify(f));
}
const films = latest.size;
console.log(`${done.length} lots validés sur ${allLots.length} · ${films} films`);
if (plat) {
  const platDone = plat.lots.filter((l) => state.lots[l.lot]?.valide);
  console.log(`série des plateformes : ${platDone.length} lots sur ${plat.lots.length}` +
    (nextPlat ? ` · prochain : ${nextPlat.lot}` : ' · terminée'));
}
if (res) {
  const resDone = res.lots.filter((l) => state.lots[l.lot]?.valide);
  const nextRes = res.lots.find((l) => !state.lots[l.lot]?.valide);
  console.log(`seconde passe (résumé TMDB) : ${resDone.length} lots sur ${res.lots.length}` +
    (nextRes ? ` · prochain : ${nextRes.lot}` : ' · terminée'));
}
if (opus) {
  const opusDone = opus.lots.filter((l) => state.lots[l.lot]?.valide);
  const nextOpus = opus.lots.find((l) => !state.lots[l.lot]?.valide);
  console.log(`films restants (Opus) : ${opusDone.length} lots sur ${opus.lots.length}` +
    (nextOpus ? ` · prochain : ${nextOpus.lot}` : ' · terminée'));
}
if (reviews.reviewed) console.log(`relecture : ${reviews.reviewed} films relus, ${reviews.changed} corrigés`);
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

// Les séries (`preparer-series.mjs`), comptées et rangées à part.
const seriesFile = join(root, 'lots', 'series.json');
if (existsSync(seriesFile)) {
  const {lots} = JSON.parse(readFileSync(seriesFile, 'utf8'));
  const ready = lots.filter((l) => state.lots[l.lot]?.valide);
  const nextSeries = lots.find((l) => !state.lots[l.lot]?.valide);
  const byId = new Map(); const known = {2: 0, 1: 0, 0: 0}; const carried = {}; const missing = new Map(); let labels = 0;
  for (const l of ready) {
    const meta = state.lots[l.lot];
    for (const f of JSON.parse(readFileSync(join(root, 'fiches', `${l.lot}.json`), 'utf8'))) {
      known[f.connu]++;
      labels += f.facettes.length;
      for (const x of f.facettes) carried[`${x.type}|${x.etiquette}`] = (carried[`${x.type}|${x.etiquette}`] ?? 0) + 1;
      for (const m of f.manque ?? []) {
        const k = `${m.type} : ${String(m.proposition).toLowerCase()}`;
        missing.set(k, (missing.get(k) ?? 0) + 1);
      }
      byId.set(f.id, {...f, _: {lot: l.lot, modele: meta.modele, vocabulaire: meta.vocabulaire,
        consigne: `${meta.consigne}+resume-1+serie-1`, date: meta.date}});
    }
  }
  const reviewed = applyReviews(byId, 'series');
  const out = [...byId.values()].map((f) => JSON.stringify(f));
  console.log(`\nséries : ${ready.length} lots sur ${lots.length} · ${out.length} séries` +
    (nextSeries ? ` · prochain : ${nextSeries.lot}` : ' · terminée'));
  if (reviewed.reviewed) console.log(`relecture : ${reviewed.reviewed} séries relues, ${reviewed.changed} corrigées`);
  console.log(`bien connues ${known[2]}, vaguement ${known[1]}, inconnues ${known[0]} · ${(labels / (out.length || 1)).toFixed(1)} étiquettes par série`);
  const top = Object.entries(carried).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${k.split('|')[1]} (${n})`);
  console.log(`les plus portées : ${top.join(', ')}`);
  const asked = [...missing].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${k} (${n})`);
  if (asked.length) console.log(`étiquettes proposées : ${asked.join(' ; ')}`);
  if (process.argv.includes('--assembler')) {
    writeFileSync(join(root, 'fiches', 'series.jsonl'), out.join('\n') + '\n');
    console.log(`fiches/series.jsonl : ${out.length} fiches`);
  }
}
