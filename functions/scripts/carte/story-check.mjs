// Ce que la carte des histoires change à tout CinéMatch.
//
// Le banc du 13 décembre 2026, quand les étiquettes des fiches sont entrées
// dans la comparaison au film choisi et que les acteurs et les pays sont
// sortis de la carte. Il refait la carte avec les mêmes films et les réglages
// du code, puis joue les mêmes soirées qu'avec la carte donnée, sans
// étiquettes :
//
//  1. « Un film comme… » : combien des films attendus (listes écrites
//     d'avance, `like-lists.json` et `reference-lists.json`) parmi les cinq ;
//  2. le questionnaire, film de départ choisi : la même chose, pour la carte
//     seule, pour la fiche seule et pour les cinq films servis (les deux
//     moteurs entrelacés) ;
//  3. sans film de départ : le rang de coups de cœur cachés.
//
// Il compare des réglages ; il ne donne pas un taux de réussite.
//
// Depuis `functions/`, après `npm run build` et `build-local.mjs` :
//   node scripts/carte/story-check.mjs carte.json [--show "Prisoners,Heat"]

import {createRequire} from 'node:module';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const E = require('../../lib/carte/evening.js');
const S = require('../../lib/carte/session.js');
const K = require('../../lib/carte/like.js');
const L = require('../../lib/carte/linalg.js');
const F = require('../../lib/cinematch/fiche.js');
const Q = require('../../lib/cinematch/facettes.js');

if (!process.argv[2]) {
  console.error('Usage : node scripts/carte/story-check.mjs <carte.json> [--show titres]');
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const showAt = process.argv.indexOf('--show');
const shown = new Set(showAt > 0 ? process.argv[showAt + 1].split(',') : []);

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const before = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const {films} = before;

// Toutes les fiches validées, assemblées ou non.
const fichesDir = join(here, '..', '..', '..', 'fiches', 'fiches');
const pack = new Map();
for (const file of readdirSync(fichesDir).sort()) {
  // Les séries partagent des identifiants avec les films.
  if (file.startsWith('serie')) continue;
  const text = readFileSync(join(fichesDir, file), 'utf8');
  const list = file.endsWith('.jsonl') ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) :
    file.endsWith('.json') ? JSON.parse(text) : [];
  for (const entry of Array.isArray(list) ? list : []) {
    const fiche = Q.filmFicheOf(entry);
    if (fiche) pack.set(fiche.id, fiche);
  }
}
const index = new Q.FacetIndex([...pack.values()]);
console.log(`${films.length} films, ${films.filter((f) => pack.has(f.id)).length} fichés`);

const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const titleOf = new Map();
const byTitle = new Map();
for (const film of films) {
  const file = join(homedir(), '.cache', 'cinechill-carte', 'movie', `${film.id}.json`);
  if (!existsSync(file)) continue;
  const d = JSON.parse(readFileSync(file, 'utf8'));
  titleOf.set(film.id, d.title);
  for (const t of new Set([normalize(d.title), normalize(d.original_title)])) {
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(film);
  }
}
const resolve = ([title, year]) => (byTitle.get(normalize(title)) ?? [])
    .filter((f) => f.year !== null && Math.abs(f.year - year) <= 1)
    .sort((a, b) => Math.abs(a.year - year) - Math.abs(b.year - year) || b.voteCount - a.voteCount)[0] ?? null;

const sheets = films.map(C.ficheOfCarteFilm);
const stories = sheets.map(C.storyFiche);
const full = new F.FicheComparer(F.buildRarity(sheets));
const story = new F.FicheComparer(F.buildRarity(stories), F.STORY_WEIGHTS);
const keywords = new F.FicheComparer(F.buildRarity(stories), F.KEYWORD_WEIGHTS);
const reception = Float64Array.from(sheets, (s) => F.receptionOf(s));
const rowOf = (f) => before.index.get(f.id);
const T = (rows) => rows.map((r) => titleOf.get(films[r].id)).join(' · ');

// Les galeries : les mêmes pour tous les réglages, bâties sur la carte
// d'avant (ce qui l'avantage un peu).
const PROFILES = {
  polar: [['Se7en', 1995], ['Zodiac', 2007], ['The Departed', 2006], ['No Country for Old Men', 2007], ['Drive', 2011],
    ['Sicario', 2015], ['L.A. Confidential', 1997], ['The Dark Knight', 2008], ['Fight Club', 1999], ['GoodFellas', 1990],
    ['Oldboy', 2003], ['Reservoir Dogs', 1992]],
  comedie: [['The Dinner Game', 1998], ['OSS 117: Cairo, Nest of Spies', 2006], ['Welcome to the Sticks', 2008],
    ['The Hangover', 2009], ['Groundhog Day', 1993], ['Little Miss Sunshine', 2006], ['The Big Lebowski', 1998],
    ['Love Actually', 2003], ['Notting Hill', 1999], ['Bridesmaids', 2011], ['Mamma Mia!', 2008], ['Amélie', 2001]],
  animation: [['Toy Story', 1995], ['Up', 2009], ['Coco', 2017], ['Ratatouille', 2007], ['My Neighbor Totoro', 1988],
    ['Inside Out', 2015], ['WALL·E', 2008], ['Princess Mononoke', 1997], ['Zootopia', 2016], ['Your Name.', 2016],
    ['Shrek', 2001], ['The Lion King', 1994]],
};
function galleryOf(seeds) {
  const loved = seeds.map(resolve).filter(Boolean).map(rowOf);
  const marks = new Map(loved.map((row) => [row, {id: films[row].id, loved: true, disliked: false}]));
  for (const row of loved) {
    const near = films.map((_, i) => ({i, s: i === row ? -Infinity :
      M.proximity(before, row, i) + full.similarity(sheets[row], sheets[i])}))
        .sort((a, b) => b.s - a.s).slice(0, 9);
    for (const {i} of near) if (!marks.has(i)) marks.set(i, {id: films[i].id, loved: false, disliked: false});
  }
  return {loved, marks: [...marks.values()], rows: new Set(marks.keys())};
}
const galleries = Object.values(PROFILES).map(galleryOf);

// Pour le goût seul, quelques galeries de plus.
const tastes = [...galleries.map((g) => g.loved), ...[
  [['Interstellar', 2014], ['Arrival', 2016], ['Blade Runner 2049', 2017], ['The Matrix', 1999], ['Inception', 2010],
    ['Alien', 1979], ['Ex Machina', 2015], ['Dune', 2021], ['Her', 2013], ['Gravity', 2013], ['Children of Men', 2006],
    ['District 9', 2009]],
  [['Interstellar', 2014], ['La La Land', 2016], ['Before Sunrise', 1995], ['Pride & Prejudice', 2005],
    ['The Martian', 2015], ['Heat', 1995], ['Parasite', 2019], ['Whiplash', 2014], ['The Intouchables', 2011],
    ['Spirited Away', 2001], ['Amélie', 2001], ['Forrest Gump', 1994]],
  [['Hereditary', 2018], ['Get Out', 2017], ['The Conjuring', 2013], ['It Follows', 2015], ['The Shining', 1980],
    ['Midsommar', 2019], ['A Quiet Place', 2018], ['The Witch', 2016], ['Scream', 1996], ['Sinister', 2012],
    ['The Thing', 1982], ['Halloween', 1978]],
  [['Gladiator', 2000], ['Braveheart', 1995], ['Saving Private Ryan', 1998], ['1917', 2019], ['Dunkirk', 2017],
    ['Troy', 2004], ['The Last Samurai', 2003], ['Master and Commander: The Far Side of the World', 2003],
    ['The Patriot', 2000], ['Schindler\'s List', 1993], ['The Pianist', 2002], ['Hacksaw Ridge', 2016]],
].map((list) => list.map(resolve).filter(Boolean).map(rowOf))].map((loved) => ({loved}));

const read = (name) => JSON.parse(readFileSync(join(here, name), 'utf8')).anchors;
const own = read('like-lists.json').filter((a) => !a.absent);
const anchors = [...own, ...read('reference-lists.json').filter((a) => !own.some((b) => b.title === a.title))]
    .map((a) => ({...a, film: resolve([a.title, a.year])})).filter((a) => a.film);

const mean = (xs) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
const lost = (a, b) => a.filter((r) => !b.includes(r)).length;

/**
 * Joue toutes les soirées d'un réglage.
 * @param {string} name Son nom.
 * @param {Object} carte La carte.
 * @param {function(number, number): number} alike Ressemblance de deux rangs
 *   pour le moteur du soir (le terme η).
 * @param {?function(number, number): number} boost Ce que les étiquettes
 *   ajoutent à la note du moteur fiche, ou null.
 */
function play(name, carte, alike, boost = null, P = E.DEFAULT_EVENING_PARAMS) {
  const t = {like: [], carte: [], ten: [], fiche: [], served: [], shift: [], actors: [], note: [], votes: []};
  for (const anchor of anchors) {
    const a = rowOf(anchor.film);
    const good = new Set(anchor.good.map(resolve).filter((f) => f && f !== anchor.film &&
      (anchor.film.collection === null || f.collection !== anchor.film.collection)).map(rowOf));
    const hits = (rows) => rows.filter((r) => good.has(r)).length;
    const cast = new Set(anchor.film.cast.slice(0, 5));
    const fives = [];
    const makers = new Set(anchor.film.makers);
    galleries.forEach((g, gi) => {
      const rows = [...films.keys()].filter((r) => r !== a && !g.rows.has(r) && reception[r] >= 5.8);
      const like = K.likeSlate({carte,
        rows: rows.filter((r) => !F.isRemakeOfSeen(sheets[r], makers)), anchorRow: a, vector: E.vectorOf(carte, a),
        similarityTo: (r) => story.similarity(stories[a], stories[r]),
        keywordsTo: (r) => keywords.similarity(stories[a], stories[r]), year: carte.films[a].year, fiche: pack.get(anchor.film.id) ?? null,
        pack, index, receptionOf: (r) => reception[r], bonusOf: null, count: 5});
      t.like.push(hits(like.rows));
      const prior = E.eveningPrior(carte, g.marks, P);
      const point = E.eveningFromTouches(carte, prior,
          [{kind: 'anchor', shown: [anchor.film.id], chosen: anchor.film.id}], () => E.vectorOf(carte, a), P);
      const c = E.prepareCandidates(carte, rows, (r) => reception[r], (r) => alike(a, r), null, P);
      const ranked = E.expectedSlate(carte, c, point, 10, P);
      const five = ranked.slice(0, 5);
      const byFiche = F.rankPicks(rows.map((r) => ({fiche: sheets[r], listed: false,
        shift: boost ? boost(a, r) : 0})),
          sheets[a], g.loved.filter((r) => r !== a).map((r) => sheets[r]), full);
      const ficheRows = [...new Set([...F.composePicks(byFiche, full, 5), ...byFiche.slice(0, 50)]
          .map((p) => before.index.get(p.fiche.id)))];
      const served = S.teamDraft(ficheRows, ranked, ['fiche', 'carte'], 5, L.rng(7 + gi), (r) => films[r].collection)
          .map((d) => d.id);
      fives.push(five);
      t.carte.push(hits(five));
      t.ten.push(hits(ranked));
      t.fiche.push(hits(ficheRows.slice(0, 5)));
      t.served.push(hits(served));
      t.actors.push(five.filter((r) => films[r].cast.slice(0, 5).some((x) => cast.has(x))).length);
      t.note.push(mean(five.map((r) => films[r].voteAverage)));
      t.votes.push(mean(five.map((r) => Math.log10(films[r].voteCount))));
      if (gi === 0 && shown.has(anchor.title)) {
        console.log(`  ${anchor.title}\n    comme     : ${T(like.rows)}\n    question. : ${T(five)}`);
      }
    });
    t.shift.push(mean([lost(fives[0], fives[1]), lost(fives[0], fives[2]), lost(fives[1], fives[2])]));
  }
  // Sans film de départ : deux coups de cœur cachés sur douze, retrouvés
  // depuis les dix autres.
  const ranks = [];
  for (const g of tastes) {
    for (let h = 0; h < g.loved.length; h += 2) {
      const hidden = g.loved.slice(h, h + 2);
      const kept = g.loved.filter((r) => !hidden.includes(r));
      const prior = E.eveningPrior(carte, kept.map((r) => ({id: films[r].id, loved: true, disliked: false})), P);
      const note = films.map((_, r) => kept.includes(r) ? -Infinity :
        L.dot(carte.vectors, prior.mean, carte.k, r * carte.k, 0) / (M.norm(carte, r) || 1));
      for (const r of hidden) ranks.push(1 + note.filter((v) => v > note[r]).length);
    }
  }
  ranks.sort((x, y) => x - y);
  const cells = [mean(t.like), mean(t.carte), mean(t.ten), mean(t.fiche), mean(t.served), mean(t.shift),
    mean(t.actors), mean(t.note)].map((x) => x.toFixed(2).padStart(9));
  console.log(`${name.padEnd(30)}${cells.join('')}${String(ranks[Math.floor(ranks.length / 2)]).padStart(9)}` +
    `${`${Math.round(100 * ranks.filter((r) => r <= 200).length / ranks.length)} %`.padStart(9)}`);
}

const header = ['comme', 'carte 5', 'carte 10', 'fiche 5', 'servis 5', 'écart g.', 'acteurs', 'note']
    .map((x) => x.padStart(9)).join('');
console.log(`${'films attendus'.padEnd(30)}${header}  rang méd.  < 200`);
const portraits = new Map();
const portrait = (a) => {
  const f = pack.get(films[a].id);
  if (!portraits.has(a)) portraits.set(a, f ? Q.portraitOf([{fiche: f, weight: 1}]) : null);
  return portraits.get(a);
};
const ficheLike = (a, r) => Q.ficheLikeness(portrait(a), pack.get(films[r].id) ?? null, index);
const byFull = (a, r) => full.similarity(sheets[a], sheets[r]);
// Les règles de production : `storyCloseness` et `ficheLikenessTo`.
const closeness = (a, r) => portrait(a) ?
  story.similarity(stories[a], stories[r]) + ficheLike(a, r) / 4 : byFull(a, r);
const likeness = (a, r) => portrait(a) ? 0.5 * ficheLike(a, r) : 0;
play('carte donnée, sans étiquettes', before, byFull, null, {...E.DEFAULT_EVENING_PARAMS, eta: 1});
play('carte et réglages du code', M.buildCarte(films, []), closeness, likeness);
