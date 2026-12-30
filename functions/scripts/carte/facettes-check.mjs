// Ce que la question des facettes change aux cinq films proposés.
//
// Banc du 15 novembre 2026. Sur la carte locale, avec le moteur du soir et les
// fiches validées (`fiches/fiches/toutes.jsonl`), cinq galeries simulées :
// pour chaque film de départ d'un écran, les facettes proposées, et pour
// chacune combien des cinq films changent et combien la portent.
// Il mesure si la question départage ; il ne dit rien de la satisfaction.
//
// Depuis `functions/`, après `npm run build`, `build-local.mjs` et, depuis
// `fiches/`, `node outils/bilan.mjs --assembler` :
//   node scripts/carte/facettes-check.mjs carte.json [poids]
import {createRequire} from 'node:module';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const E = require('../../lib/carte/evening.js');
const F = require('../../lib/cinematch/fiche.js');
const Q = require('../../lib/cinematch/facettes.js');
const L = require('../../lib/carte/linalg.js');

if (!process.argv[2]) {
  console.error('Usage : node scripts/carte/facettes-check.mjs <carte.json> [poids]');
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const QP = {...Q.DEFAULT_FACET_PARAMS};
if (process.argv[3]) QP.weight = Number(process.argv[3]);
// La part de la facette dans le moteur fiche, dont la note a une autre échelle.
const FICHE_SCALE = process.argv[4] ? Number(process.argv[4]) : 0.25;

const ficheOf = new Map();
for (const line of readFileSync(join(here, '..', '..', '..', 'fiches', 'fiches', 'toutes.jsonl'), 'utf8').split('\n')) {
  if (!line) continue;
  const f = Q.filmFicheOf(JSON.parse(line));
  if (f) ficheOf.set(f.id, f);
}

const cacheDir = join(homedir(), '.cache', 'cinechill-carte');
const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const titleOf = new Map();
const byTitle = new Map();
for (const film of carte.films) {
  const file = join(cacheDir, 'movie', `${film.id}.json`);
  if (!existsSync(file)) continue;
  const d = JSON.parse(readFileSync(file, 'utf8'));
  titleOf.set(film.id, d.title);
  const key = normalize(d.title);
  if (!byTitle.has(key) || byTitle.get(key).voteCount < film.voteCount) byTitle.set(key, film);
}
const find = (t) => byTitle.get(normalize(t)) ?? null;
const idOf = (r) => carte.films[r].id;
const T = (rows) => rows.map((r) => titleOf.get(idOf(r)) ?? idOf(r)).join(' · ');

const params = {...E.DEFAULT_EVENING_PARAMS};
const fiches = carte.films.map(C.ficheOfCarteFilm);
const comparer = new F.FicheComparer(F.buildRarity(fiches));
const reception = Float64Array.from(fiches, (s) => F.receptionOf(s));
const vecFor = (id) => {
  const r = carte.index.get(id);
  return r === undefined ? null : E.vectorOf(carte, r);
};
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
const lost = (a, b) => a.filter((r) => !b.includes(r)).length;

function blendNeighbors(row, count) {
  const sims = carte.films.map((f, i) => i === row ? -Infinity :
    M.proximity(carte, row, i) + comparer.similarity(fiches[row], fiches[i]));
  return sims.map((s, i) => ({i, s})).sort((a, b) => b.s - a.s).slice(0, count).map((x) => x.i);
}
const PROFILES = {
  polar: ['Heat', 'Se7en', 'Zodiac', 'The Departed', 'No Country for Old Men', 'Prisoners',
    'Collateral', 'Drive', 'Gone Girl', 'Sicario', 'Memories of Murder', 'L.A. Confidential'],
  sf: ['Interstellar', 'Arrival', 'Blade Runner 2049', 'The Matrix', 'Inception', 'Alien',
    'Ex Machina', 'Dune', 'Her', 'Gravity', 'Children of Men', 'District 9'],
  comedie: ["What's in a Name?", 'The Intouchables', 'The Dinner Game', 'OSS 117: Cairo, Nest of Spies',
    'Welcome to the Sticks', 'Serial (Bad) Weddings', 'The Hangover', 'Superbad', 'Groundhog Day',
    'The Grand Budapest Hotel', 'Little Miss Sunshine', 'The Big Lebowski'],
  animation: ['Spirited Away', 'Toy Story', 'Up', 'Coco', 'Ratatouille', 'My Neighbor Totoro',
    'Inside Out', 'WALL·E', 'Princess Mononoke', 'How to Train Your Dragon', 'Zootopia', 'Your Name.'],
  mixte: ['Interstellar', 'Arrival', 'La La Land', 'Before Sunrise', 'Pride & Prejudice', 'The Martian',
    'Heat', 'Parasite', 'Whiplash', 'The Intouchables', 'Spirited Away', 'Amélie'],
};
function galleryOf(seeds) {
  const rows = seeds.map(find).filter(Boolean).map((f) => carte.index.get(f.id));
  const marks = new Map();
  for (const row of rows) marks.set(row, {id: idOf(row), loved: true, disliked: false});
  for (const row of rows) for (const n of blendNeighbors(row, 8)) if (!marks.has(n)) marks.set(n, {id: idOf(n), loved: false, disliked: false});
  return {rows: [...marks.keys()], marks: [...marks.values()]};
}

// Deux films pris au hasard : à quel point leurs soirées se ressemblent.
{
  const all = [...ficheOf.values()]; const rnd = L.rng(5); const xs = [];
  for (let i = 0; i < 20000; i++) xs.push(Q.eveningCloseness(all[Math.floor(rnd() * all.length)], all[Math.floor(rnd() * all.length)]));
  xs.sort((a, b) => a - b);
  console.log(`soirées de deux films au hasard : proximité moyenne ${mean(xs).toFixed(2)}, médiane ${xs[xs.length >> 1].toFixed(2)}, 9e décile ${xs[Math.floor(xs.length * 0.9)].toFixed(2)}`);
}

const agg = {asked: [], options: [], changed: [], carry: [], carryBefore: [], evening: [], between: [], fiched: [],
  fChanged: [], fCarry: [], fCarryBefore: []};
// Le moteur fiche sur le même vivier (approximation : en production son
// vivier vient des listes TMDB autour du film choisi).
function ficheFive(base, a, shiftOf) {
  const rows = base.filter((r) => r !== a);
  const ranked = F.rankPicks(rows.map((r) => ({fiche: fiches[r], listed: false, shift: shiftOf ? shiftOf(r) : 0})),
      fiches[a], [], comparer, {});
  return F.composePicks(ranked, comparer, 5, false).map((p) => carte.index.get(p.fiche.id));
}
const shown = new Set(['Heat', 'Interstellar', 'The Intouchables', 'Spirited Away', 'La La Land']);
for (const [name, seeds] of Object.entries(PROFILES)) {
  const g = galleryOf(seeds);
  const seen = new Set(g.rows);
  const base = carte.films.map((f, i) => i).filter((i) => !seen.has(i) &&
    carte.films[i].providers.length > 0 && reception[i] >= 5.8);
  const index = new Q.FacetIndex(base.map((r) => ficheOf.get(idOf(r))).filter(Boolean));
  agg.fiched.push(index.total / base.length);
  const prior = E.eveningPrior(carte, g.marks, params);
  const screen = E.drawScreen(carte, g.rows, prior, 6, params, L.rng(11));
  const anchors = [...new Set([...screen, ...seeds.map(find).filter(Boolean).map((f) => carte.index.get(f.id))])];
  for (const a of anchors) {
    const anchor = ficheOf.get(idOf(a));
    const tA = [{kind: 'anchor', shown: [idOf(a)], chosen: idOf(a)}];
    const pA = E.eveningFromTouches(carte, prior, tA, vecFor, params);
    const sim = (row) => comparer.similarity(fiches[a], fiches[row]);
    const five = (bonus) => E.expectedSlate(carte,
        E.prepareCandidates(carte, base, (r) => reception[r], sim, bonus, params), pA, 5, params);
    const before = five(null);
    const options = anchor ? Q.facetOptions(anchor, index, 'fr', QP) : [];
    agg.asked.push(options.length > 0 ? 1 : 0);
    if (options.length === 0) continue;
    agg.options.push(options.length);
    const show = shown.has(titleOf.get(idOf(a))) && name !== 'mixte';
    if (show) console.log(`\n${titleOf.get(idOf(a))} (${name})\n  sans question : ${T(before)}`);
    const fives = [];
    const fBefore = ficheFive(base, a, null);
    for (const option of options) {
      const fAfter = ficheFive(base, a, (r) => FICHE_SCALE * Q.facetBonus(ficheOf.get(idOf(r)) ?? null, anchor, [option.key], index, QP));
      const carriesF = (rows) => rows.filter((r) => ficheOf.get(idOf(r))?.facettes.some((f) => Q.facetKey(f) === option.key)).length;
      agg.fChanged.push(lost(fAfter, fBefore));
      agg.fCarry.push(carriesF(fAfter));
      agg.fCarryBefore.push(carriesF(fBefore));
      const after = five((r) => Q.facetBonus(ficheOf.get(idOf(r)) ?? null, anchor, [option.key], index, QP));
      fives.push(after);
      const carries = (rows) => rows.filter((r) => ficheOf.get(idOf(r))?.facettes.some((f) => Q.facetKey(f) === option.key)).length;
      agg.changed.push(lost(after, before));
      agg.carry.push(carries(after));
      agg.carryBefore.push(carries(before));
      agg.evening.push(mean(after.map((r) => ficheOf.get(idOf(r))).filter(Boolean).map((f) => Q.eveningCloseness(f, anchor))));
      if (show) console.log(`  « ${option.label} » [${option.etiquette}, ${option.carriers} films] : ${T(after)}`);
    }
    for (let i = 0; i < fives.length; i++) for (let j = i + 1; j < fives.length; j++) agg.between.push(lost(fives[i], fives[j]));
  }
}
console.log(`\npoids d'une facette : ${QP.weight}`);
console.log(`candidats qui ont une fiche : ${(mean(agg.fiched) * 100).toFixed(0)} %`);
console.log(`films de départ qui reçoivent la question : ${(mean(agg.asked) * 100).toFixed(0)} % (${agg.asked.length} films), ${mean(agg.options).toFixed(1)} facettes en moyenne`);
console.log(`films changés sur 5 par une réponse : ${mean(agg.changed).toFixed(1)}`);
console.log(`films différents sur 5 entre deux réponses : ${mean(agg.between).toFixed(1)}`);
console.log(`films des cinq qui portent la facette retenue : ${mean(agg.carry).toFixed(1)} (avant la question : ${mean(agg.carryBefore).toFixed(1)})`);
console.log(`moteur fiche (part ${FICHE_SCALE}) : films changés ${mean(agg.fChanged).toFixed(1)}, portent la facette ${mean(agg.fCarry).toFixed(1)} (avant ${mean(agg.fCarryBefore).toFixed(1)})`);
console.log(`proximité de soirée des cinq avec le film de départ : ${mean(agg.evening).toFixed(2)}`);
