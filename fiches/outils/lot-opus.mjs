// La forme courte des lots « opus ». Un agent enchaîne plusieurs lots : lui
// donner à lire et à écrire du JSON coûtait le double pour le même contenu.
//
//   node outils/lot-opus.mjs vocabulaire       le vocabulaire en texte
//   node outils/lot-opus.mjs vocabulaire serie le même, étiquettes des séries en plus
//   node outils/lot-opus.mjs lire opus-0001    le contexte du lot en texte
//   node outils/lot-opus.mjs mesures opus-0001 `brut/opus-0001.mes` (id|mesures)
//                                              remplace les seules mesures
//   node outils/lot-opus.mjs retirer opus-0001 `brut/opus-0001.ret` (id|S étiquette|T …)
//                                              retire les étiquettes faibles
//   node outils/lot-opus.mjs ranger opus-0001  `brut/opus-0001.txt` → fiches,
//                                              puis le contrôle habituel
//
// Une ligne par film dans `brut/` (non versionné), champs séparés par « | » :
//   id|connu|te4 no3 hu0 em2 ex3 ry2 sp3 vi3 et0 re3|fin|S étiquette=formule|P …
// Les mesures portent leur nom : dix chiffres collés se lisaient mal et
// s'écartaient davantage des fiches de Fable.
// S situation, P personnages, L lieu, E epoque, A ambiance, F forme, T theme ;
// « M type=proposition » pour une étiquette qui manque.
import {readFileSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [, , command, name] = process.argv;
const readJson = (...path) => JSON.parse(readFileSync(join(root, ...path), 'utf8'));
const LETTERS = {S: 'situation', P: 'personnages', L: 'lieu', E: 'epoque', A: 'ambiance', F: 'forme', T: 'theme'};
const MESURES = ['tension', 'noirceur', 'humour', 'emotion', 'exigence', 'rythme', 'spectacle', 'violence', 'etrangete', 'reflexion'];


/** « te4 no3 … » en dix mesures, ou null si l'une manque. */
function measuresOf(text) {
  const parts = (text ?? '').trim().split(/\s+/);
  const out = Object.fromEntries(MESURES.map((m, i) =>
    [m, parts.length === 10 && parts[i].slice(0, 2) === m.slice(0, 2) && /^[0-4]$/.test(parts[i].slice(2)) ?
      Number(parts[i].slice(2)) : null]));
  return Object.values(out).includes(null) ? null : out;
}

/** Le contrôle habituel ; les étiquettes réclamées se lisent au bilan. */
function check() {
  const r = spawnSync('node', [join(root, 'outils', 'valider.mjs'), name], {encoding: 'utf8'});
  process.stdout.write(r.stdout.split('\n').filter((l) => !l.startsWith('  manque')).join('\n') + r.stderr);
  process.exit(r.status ?? 1);
}

if (command === 'vocabulaire') {
  const {types} = readJson('vocabulaire.json');
  if (name === 'serie') {
    for (const [type, list] of Object.entries(readJson('vocabulaire-series.json').types)) types[type].push(...list);
  }
  for (const [letter, type] of Object.entries(LETTERS)) {
    console.log(`\n## ${letter} (${type})`);
    for (const e of types[type]) console.log(`${e.nom} : ${e.definition}`);
  }
} else if (!/^(opus|serie)-\d{4}$/.test(name ?? '')) {
  console.error('Usage : node outils/lot-opus.mjs vocabulaire | lire opus-0001 | ranger opus-0001 (ou serie-0001)');
  process.exit(2);
} else if (command === 'lire') {
  for (const c of readJson('contexte', `${name}.json`)) {
    if (c.introuvable) { console.log(`\n#${c.id} introuvable chez TMDB`); continue; }
    const other = c.titre_original && c.titre_original !== c.titre ? ` [${c.titre_original}]` : '';
    console.log(`\n#${c.id} ${c.titre}${other} (${(c.sortie ?? '').slice(0, 4)}${c.fin ? ` à ${c.fin.slice(0, 4)}` : ''}) ${c.realisation.slice(0, 2).join(', ')}` +
      ` ; ${c.acteurs.slice(0, 4).join(', ')} ; ${c.pays.slice(0, 3).join(' ')} ; ${c.duree ?? '?'} min ; ${c.genres.join(', ')}` +
      (c.saisons ? ` ; ${c.saisons} saison(s), ${c.episodes} épisodes, ${c.statut}` : ''));
    if (c.mots_cles.length) console.log(`mots-clés : ${c.mots_cles.join(', ')}`);
    if (c.slogan) console.log(`slogan : ${c.slogan}`);
    console.log(c.resume.replace(/\s+/g, ' ').slice(0, 900) || '(sans résumé)');
    if (c.resume_anglais) console.log(`EN : ${c.resume_anglais.replace(/\s+/g, ' ').slice(0, 700)}`);
  }
} else if (command === 'ranger') {
  const lines = readFileSync(join(root, 'brut', `${name}.txt`), 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  const bad = [];
  const fiches = lines.map((line) => {
    const [id, connu, text, fin, ...rest] = line.split('|').map((p) => p.trim());
    if (connu === '0') return {id: Number(id), connu: 0, mesures: null, fin: null, facettes: [], source: 'tmdb'};
    const mesures = measuresOf(text);
    if (!mesures) bad.push(`${id} : mesures illisibles « ${text} »`);
    const facettes = []; const manque = [];
    for (const part of rest.filter(Boolean)) {
      const eq = part.indexOf('=');
      const letter = part[0]; const left = part.slice(1, eq).trim(); const right = part.slice(eq + 1).trim();
      if (eq > 0 && part[1] === ' ' && letter === 'M') manque.push({type: left, proposition: right});
      else if (eq > 0 && part[1] === ' ' && LETTERS[letter]) facettes.push({type: LETTERS[letter], etiquette: left, formule: right});
      else bad.push(`${id} : champ illisible « ${part} »`);
    }
    return {id: Number(id), connu: Number(connu),
      mesures, fin, facettes,
      source: 'tmdb', ...(manque.length ? {manque} : {})};
  });
  if (bad.length) { console.log(bad.join('\n')); process.exit(1); }
  writeFileSync(join(root, 'fiches', `${name}.json`), JSON.stringify(fiches, null, 1));
  check();
} else if (command === 'retirer') {
  // Les fiches de contrôle (o01, o02) se trient comme les autres, pour mesurer
  // ce que le tri change.
  const fiches = readJson('fiches', `${name}.json`);
  const byId = new Map(fiches.map((f) => [f.id, f]));
  const bad = []; let out = 0;
  for (const line of readFileSync(join(root, 'brut', `${name}.ret`), 'utf8').split('\n').filter((l) => l.trim())) {
    const [id, ...labels] = line.split('|').map((p) => p.trim());
    const fiche = byId.get(Number(id));
    if (!fiche) { bad.push(`${id} : film absent du lot`); continue; }
    for (const label of labels.filter(Boolean)) {
      const type = LETTERS[label[0]]; const nom = label.slice(2).trim();
      const at = fiche.facettes.findIndex((x) => x.type === type && x.etiquette === nom);
      if (at < 0) bad.push(`${id} : « ${label} » n'est pas dans la fiche`);
      else { fiche.facettes.splice(at, 1); out++; }
    }
  }
  if (bad.length) { console.log(`rien n'est écrit\n${bad.join('\n')}`); process.exit(1); }
  writeFileSync(join(root, 'fiches', `${name}.json`), JSON.stringify(fiches, null, 1));
  console.log(`${out} étiquettes retirées, ${(fiches.reduce((n, f) => n + f.facettes.length, 0) / fiches.length).toFixed(1)} par film`);
  check();
} else if (command === 'mesures') {
  const fiches = readJson('fiches', `${name}.json`);
  const byId = new Map(readFileSync(join(root, 'brut', `${name}.mes`), 'utf8').split('\n')
      .filter((l) => l.trim()).map((l) => [Number(l.split('|')[0]), measuresOf(l.split('|')[1])]));
  const bad = fiches.filter((f) => f.connu > 0 && !byId.get(f.id)).map((f) => f.id);
  if (bad.length) { console.log(`mesures absentes ou illisibles : ${bad.join(', ')}`); process.exit(1); }
  for (const f of fiches) if (f.connu > 0) f.mesures = byId.get(f.id);
  writeFileSync(join(root, 'fiches', `${name}.json`), JSON.stringify(fiches, null, 1));
  check();
}
