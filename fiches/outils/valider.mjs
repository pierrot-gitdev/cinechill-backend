// Contrôle un lot de fiches et tient l'état du chantier à jour.
//
//   node outils/valider.mjs lot-0001 [--modele claude-fable-5-2]
//   node outils/valider.mjs plat-0001     (série des plateformes)
//   node outils/valider.mjs opus-0001     (films restants, par Opus 5.5)
//   node outils/valider.mjs serie-0001    (séries, par Opus 5.5)
//
// Un lot n'est « validé » que sans aucune erreur. Les erreurs s'affichent
// film par film : on les rend à l'agent, qui corrige son fichier.
import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const name = process.argv[2];
const at = process.argv.indexOf('--modele');
// Les lots « opus » et « serie » sont écrits par Opus 5.5, les autres par
// Fable 5.2.
const modele = at > 0 ? process.argv[at + 1] :
  /^(opus|serie)-/.test(name ?? '') ? 'claude-opus-5-5' : 'claude-fable-5-2';
if (!/^(lot|plat|res|opus|serie)-\d{4}$/.test(name ?? '')) {
  console.error('Usage : node outils/valider.mjs lot-0001 (ou plat-0001, res-0001, opus-0001, serie-0001)');
  process.exit(2);
}
const vocab = JSON.parse(readFileSync(join(root, 'vocabulaire.json'), 'utf8'));
// Les séries ont quelques étiquettes de plus, qu'aucun film ne porte.
if (name.startsWith('serie-')) {
  const extra = JSON.parse(readFileSync(join(root, 'vocabulaire-series.json'), 'utf8'));
  for (const [type, list] of Object.entries(extra.types)) vocab.types[type].push(...list);
  vocab.version = extra.version;
}
const allowed = Object.fromEntries(Object.entries(vocab.types).map(([t, list]) => [t, new Set(list.map((e) => e.nom))]));
const COUNTS = {situation: [1, 2], personnages: [1, 2], lieu: [1, 2], epoque: [1, 1], ambiance: [1, 2], forme: [0, 2], theme: [1, 2]};
// Le format d'une série (sitcom, affaires bouclées) s'ajoute à sa manière.
if (name.startsWith('serie-')) COUNTS.forme = [0, 3];
const MESURES = ['tension', 'noirceur', 'humour', 'emotion', 'exigence', 'rythme', 'spectacle', 'violence', 'etrangete', 'reflexion'];
const FINS = ['heureuse', 'douce-amère', 'sombre', 'ouverte'];

const lot = JSON.parse(readFileSync(join(root, 'lots', `${name}.json`), 'utf8'));
const file = join(root, 'fiches', `${name}.json`);
const errors = [];
let fiches = null;
if (!existsSync(file)) errors.push('fichier de fiches absent');
else {
  try { fiches = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { errors.push(`JSON invalide : ${e.message}`); }
}
const connus = {2: 0, 1: 0, 0: 0};
const manques = [];
if (fiches) {
  if (!Array.isArray(fiches)) errors.push('le fichier n\'est pas un tableau');
  else {
    if (fiches.length !== lot.length) errors.push(`${fiches.length} fiches pour ${lot.length} films`);
    lot.forEach((film, n) => {
      const f = fiches[n];
      const err = (m) => errors.push(`${film.id} « ${film.titre} » : ${m}`);
      if (!f || typeof f !== 'object') return err('fiche absente');
      if (f.id !== film.id) return err(`identifiant ${f.id} à la place de ${film.id}`);
      if (![0, 1, 2].includes(f.connu)) return err('`connu` doit valoir 0, 1 ou 2');
      connus[f.connu]++;
      if (f.connu === 0) {
        if (f.mesures !== null || f.fin !== null || !Array.isArray(f.facettes) || f.facettes.length > 0) err('film inconnu : mesures et fin à null, facettes vides');
        return;
      }
      for (const k of MESURES) if (!Number.isInteger(f.mesures?.[k]) || f.mesures[k] < 0 || f.mesures[k] > 4) err(`mesure \`${k}\` absente ou hors de 0 à 4`);
      for (const k of Object.keys(f.mesures ?? {})) if (!MESURES.includes(k)) err(`mesure inconnue \`${k}\``);
      if (!FINS.includes(f.fin)) err(`fin « ${f.fin} » hors liste`);
      if (!Array.isArray(f.facettes)) return err('`facettes` doit être un tableau');
      const seen = new Set(); const per = {};
      for (const x of f.facettes) {
        if (!COUNTS[x?.type]) { err(`type de facette inconnu « ${x?.type} »`); continue; }
        per[x.type] = (per[x.type] ?? 0) + 1;
        if (!allowed[x.type].has(x.etiquette)) err(`étiquette « ${x.etiquette} » absente de la liste ${x.type}`);
        if (seen.has(`${x.type}|${x.etiquette}`)) err(`étiquette « ${x.etiquette} » en double`);
        seen.add(`${x.type}|${x.etiquette}`);
        const words = String(x.formule ?? '').trim().split(/\s+/).filter(Boolean).length;
        if (words < 2 || words > 8) err(`formule de ${words} mots pour « ${x.etiquette} »`);
        if (/[—–]/.test(x.formule ?? '')) err(`tiret long dans la formule de « ${x.etiquette} »`);
      }
      for (const [t, [min, max]] of Object.entries(COUNTS)) {
        const c = per[t] ?? 0;
        if (c < min || c > max) err(`${c} facette(s) \`${t}\`, attendu ${min === max ? min : `${min} à ${max}`}`);
      }
      if (/^(res|opus|serie)-/.test(name) && f.source !== 'tmdb') err('`source` doit valoir « tmdb »');
      if (f.manque !== undefined) {
        if (!Array.isArray(f.manque) || f.manque.length > 3) err('`manque` : un tableau de trois propositions au plus');
        else for (const m of f.manque) if (COUNTS[m?.type] && m.proposition) manques.push({type: m.type, proposition: m.proposition, film: film.titre});
      }
    });
  }
}
const statePath = join(root, 'etat.json');
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {vocabulaire: vocab.version, consigne: '3', lots: {}};
state.lots[name] = {valide: errors.length === 0, erreurs: errors.length, films: lot.length, connus,
  manques: manques.length, modele, vocabulaire: vocab.version, consigne: '3', date: new Date().toISOString().slice(0, 10)};
// Écrit à côté puis remplace d'un coup : deux contrôles lancés en même temps
// ne laissent plus un fichier à moitié écrit (15 novembre 2026). Ils peuvent
// encore perdre l'entrée de l'autre : on repasse le contrôle lot par lot en
// fin de vague.
const tmp = `${statePath}.${process.pid}.tmp`;
writeFileSync(tmp, JSON.stringify(state, null, 1));
renameSync(tmp, statePath);
if (errors.length > 0) {
  console.log(`${name} : ${errors.length} erreur(s)`);
  for (const e of errors.slice(0, 60)) console.log('  ' + e);
  process.exit(1);
}
console.log(`${name} validé : ${lot.length} ${name.startsWith('serie-') ? 'séries' : 'films'}, bien connus ${connus[2]}, vaguement ${connus[1]}, inconnus ${connus[0]}, ${manques.length} étiquette(s) proposée(s)`);
for (const m of manques) console.log(`  manque [${m.type}] ${m.proposition} (${m.film})`);
