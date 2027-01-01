// « Un film comme Prisoners » : les cinq d'aujourd'hui et ceux du mode `like`.
//
// Le banc du 13 décembre 2026. Pour chaque film de `like-lists.json` (listes
// de voisins écrites avant tout calcul), trois galeries simulées très
// différentes, et pour chacune les cinq du questionnaire actuel et les cinq
// du mode `like` :
//
//  (« actuel » est le questionnaire sans les étiquettes ; pour celui de
//  production, voir `story-check.mjs`.)
//
//  1. combien de films attendus parmi les cinq (et, pour `like`, parmi les
//     dix premiers du classement) ;
//  2. combien de films changent quand la galerie change : en `like`, peu ;
//  3. combien des cinq ont une ligne de raison.
//
// Les listes sont courtes : un film hors liste n'est pas une erreur. Elles
// comparent deux réglages, elles ne donnent pas un taux de réussite. Les
// poids ont été choisis sur les séries « reglage » et « controle » ; la série
// « validation » (avec les listes du 18 octobre, `reference-lists.json`) n'a
// été jugée qu'une fois, à la fin : c'est elle qui dit s'ils valent ailleurs.
//
// Le moteur de la fiche se classe ici sur toute la carte : une approximation,
// en production son vivier vient des listes TMDB. Les films absents de la
// carte sont lus chez TMDB, avec la clé de `~/.cinechill_tmdb_key`, jamais
// affichée.
//
// Depuis `functions/`, après `npm run build`, `build-local.mjs` et, depuis
// `fiches/`, `node outils/bilan.mjs --assembler` :
//   node scripts/carte/like-check.mjs carte.json [--set reglage|controle|validation|histoire]
//     [--platforms 8,119] [--params '{"reception":0.5}'] [--quiet]

import {createRequire} from 'node:module';
import {existsSync, readFileSync} from 'node:fs';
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

function arg(name, fallback = null) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
}
if (!process.argv[2] || process.argv[2].startsWith('--')) {
  console.error('Usage : node scripts/carte/like-check.mjs <carte.json> ' +
    '[--set reglage|controle|validation|histoire] [--platforms 8,119] [--params json] [--quiet]');
  process.exit(2);
}
const here = dirname(fileURLToPath(import.meta.url));
const quiet = process.argv.includes('--quiet');
const platforms = new Set((arg('platforms') ?? '').split(',').filter(Boolean).map(Number));
const params = {...K.DEFAULT_LIKE_PARAMS, ...JSON.parse(arg('params', '{}'))};

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const ficheOf = new Map();
for (const line of readFileSync(join(here, '..', '..', '..', 'fiches', 'fiches', 'toutes.jsonl'), 'utf8').split('\n')) {
  const f = line ? Q.filmFicheOf(JSON.parse(line)) : null;
  if (f) ficheOf.set(f.id, f);
}
const pack = Q.decodePack(Q.encodePack([...ficheOf.values()]));
const index = new Q.FacetIndex([...pack.values()]);

const cacheDir = join(homedir(), '.cache', 'cinechill-carte');
const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const titleOf = new Map();
const byTitle = new Map();
for (const film of carte.films) {
  const file = join(cacheDir, 'movie', `${film.id}.json`);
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

const fiches = carte.films.map(C.ficheOfCarteFilm);
const comparer = new F.FicheComparer(F.buildRarity(fiches));
const stories = fiches.map(C.storyFiche);
const storyComparer = new F.FicheComparer(F.buildRarity(stories), F.STORY_WEIGHTS);
const keywordComparer = new F.FicheComparer(F.buildRarity(stories), F.KEYWORD_WEIGHTS);
const reception = Float64Array.from(fiches, (s) => F.receptionOf(s));
const idOf = (row) => carte.films[row].id;
const P = E.DEFAULT_EVENING_PARAMS;

// Trois galeries sans rapport entre elles : douze coups de cœur, et leurs
// neuf plus proches voisins, vus.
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
  const loved = seeds.map(resolve).filter(Boolean).map((f) => carte.index.get(f.id));
  const marks = new Map(loved.map((row) => [row, {id: idOf(row), loved: true, disliked: false}]));
  for (const row of loved) {
    const near = carte.films.map((_, i) => ({i, s: i === row ? -Infinity :
      M.proximity(carte, row, i) + comparer.similarity(fiches[row], fiches[i])}))
        .sort((a, b) => b.s - a.s).slice(0, 9);
    for (const {i} of near) if (!marks.has(i)) marks.set(i, {id: idOf(i), loved: false, disliked: false});
  }
  return {loved, marks: [...marks.values()], rows: new Set(marks.keys())};
}
const galleries = Object.entries(PROFILES).map(([name, seeds]) => ({name, ...galleryOf(seeds)}));

/** La fiche TMDB d'un film absent de la carte. */
async function absentSheet(id) {
  const key = (process.env.TMDB_API_KEY || readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
  const response = await fetch(`https://api.themoviedb.org/3/movie/${id}` +
    `?api_key=${key}&language=en-US&append_to_response=keywords,credits`);
  if (!response.ok) throw new Error(`TMDB ${response.status} pour ${id}`);
  const detail = await response.json();
  titleOf.set(id, detail.title);
  return F.ficheFromMovieDetail(detail);
}

function eligible(gallery, anchorId) {
  // Les filtres de production (`carteCandidateRows`), ramenés à ce que le
  // banc fait varier : vus, film choisi, plateformes, réception, remakes.
  const makers = new Set([...gallery.rows].flatMap((row) => fiches[row].makers));
  return [...carte.films.keys()].filter((row) => !gallery.rows.has(row) &&
    idOf(row) !== anchorId && reception[row] >= 5.8 &&
    !F.isRemakeOfSeen(fiches[row], makers) &&
    (platforms.size === 0 || carte.films[row].providers.some((p) => platforms.has(p))));
}

function currentFive(anchor, gallery, rows, seed) {
  const prior = E.eveningPrior(carte, gallery.marks, P);
  const point = E.eveningFromTouches(carte, prior,
      [{kind: 'anchor', shown: [anchor.id], chosen: anchor.id}],
      () => anchor.vector, P);
  const candidates = E.prepareCandidates(carte, rows, (r) => reception[r],
      (r) => comparer.similarity(anchor.sheet, fiches[r]), null, P);
  const random = L.rng(seed);
  const slate = E.drawSlate(carte, candidates, point, 5, P, random, 0);
  const fromCarte = [...slate.rows, ...slate.ranked.filter((r) => !slate.rows.includes(r))];
  const ranked = F.rankPicks(rows.map((r) => ({fiche: fiches[r], listed: false, shift: 0})),
      anchor.sheet, gallery.loved.map((r) => fiches[r]), comparer);
  const fromFiche = [...new Set([...F.composePicks(ranked, comparer, 5), ...ranked.slice(0, 50)]
      .map((p) => carte.index.get(p.fiche.id)))];
  return S.teamDraft(fromFiche, fromCarte.slice(0, 50), ['fiche', 'carte'], 5, random,
      (r) => carte.films[r].collection).map((d) => d.id);
}

function likeFive(anchor, rows) {
  return K.likeSlate({carte, rows, anchorRow: carte.index.get(anchor.id) ?? null,
    vector: anchor.vector,
    similarityTo: (r) => storyComparer.similarity(C.storyFiche(anchor.sheet), stories[r]),
    keywordsTo: (r) => keywordComparer.similarity(C.storyFiche(anchor.sheet), stories[r]),
    year: carte.films[carte.index.get(anchor.id)]?.year ?? anchor.sheet.decade,
    fiche: pack.get(anchor.id) ?? null, pack, index,
    receptionOf: (r) => reception[r],
    bonusOf: null, count: 5}, params);
}

/** La part des cinq qui ont une raison, avec les règles de production. */
function reasonsOf(anchor, gallery, rows, like) {
  return Q.reasonsFor(rows.map((r) => ficheOf.get(idOf(r)) ?? null), {
    anchor: pack.get(anchor.id) ?? null, facets: [],
    loved: gallery.loved.map((r) => ({id: idOf(r), title: String(titleOf.get(idOf(r))),
      fiche: pack.get(idOf(r))})).filter((x) => x.fiche),
    index, language: 'fr', ...(like ? {like: true} : {})});
}

const own = JSON.parse(readFileSync(join(here, 'like-lists.json'), 'utf8')).anchors;
const older = JSON.parse(readFileSync(join(here, 'reference-lists.json'), 'utf8')).anchors
    .filter((a) => !own.some((b) => b.title === a.title))
    .map((a) => ({...a, set: 'validation'}));
const lists = [...own, ...older]
    .filter((a) => !arg('set') || a.set === arg('set'));
const lost = (a, b) => a.filter((r) => !b.includes(r)).length;
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;
const totals = {};
let time = 0;
let slates = 0;

for (const entry of lists) {
  const film = entry.absent ? null : resolve([entry.title, entry.year]);
  const id = entry.id ?? film?.id;
  if (!id) {
    console.log(`${entry.title} : introuvable`);
    continue;
  }
  const row = carte.index.get(id) ?? null;
  const sheet = row !== null ? fiches[row] : await absentSheet(id);
  const vector = row !== null ? E.vectorOf(carte, row) :
    E.foldIn(carte, (r) => comparer.similarity(sheet, fiches[r]));
  const anchor = {id, sheet, vector};
  const good = new Set(entry.good.map(resolve)
      .filter((f) => f && f.id !== id && (sheet.collection === null || f.collection !== sheet.collection))
      .map((f) => carte.index.get(f.id)));
  const note = `${row === null ? 'hors carte' : pack.has(id) ? '' : 'sans fiche'}`;
  if (!quiet) console.log(`\n=== ${titleOf.get(id)} (${entry.year}) ${note} [${entry.set}]`);
  const fives = {now: [], like: []};
  galleries.forEach((gallery, g) => {
    const rows = eligible(gallery, id);
    const left = [...good].filter((r) => rows.includes(r)).length;
    const now = currentFive(anchor, gallery, rows, 7 + g);
    const started = performance.now();
    const like = likeFive(anchor, rows);
    time += performance.now() - started;
    slates++;
    fives.now.push(now);
    fives.like.push(like.rows);
    const t = totals[entry.set] ??= {now: [], like: [], top10: [], shiftNow: [], shiftLike: [],
      whyNow: [], whyLike: [], left: []};
    const hits = (xs) => xs.filter((r) => good.has(r)).length;
    const why = {now: reasonsOf(anchor, gallery, now, false), like: reasonsOf(anchor, gallery, like.rows, true)};
    t.now.push(hits(now));
    t.like.push(hits(like.rows));
    t.top10.push(hits(like.ranked.slice(0, 10)));
    t.left.push(left);
    t.whyNow.push(why.now.filter(Boolean).length);
    t.whyLike.push(why.like.filter(Boolean).length);
    if (quiet) return;
    const show = (xs) => xs.map((r) => (good.has(r) ? '*' : '') + titleOf.get(idOf(r))).join(' · ');
    console.log(`  ${gallery.name.padEnd(10)} actuel : ${show(now)}`);
    console.log(`  ${''.padEnd(10)} like   : ${show(like.rows)}`);
    if (g === 0) console.log(`  ${''.padEnd(10)} raisons : ${why.like.map((w) => w ? w.formule ?? `(${w.title})` : '-').join(' · ')}`);
  });
  const t = totals[entry.set];
  for (let i = 0; i < galleries.length; i++) {
    for (let j = i + 1; j < galleries.length; j++) {
      t.shiftNow.push(lost(fives.now[i], fives.now[j]));
      t.shiftLike.push(lost(fives.like[i], fives.like[j]));
    }
  }
}

console.log('\nPar soirée, sur cinq films'.padEnd(46) + 'actuel    like');
for (const [set, t] of Object.entries(totals)) {
  const line = (label, a, b) => console.log(`  ${`${set} : ${label}`.padEnd(43)}${mean(a).toFixed(2).padStart(6)}  ${mean(b).toFixed(2).padStart(6)}`);
  line('films attendus', t.now, t.like);
  line('films changés d\'une galerie à l\'autre', t.shiftNow, t.shiftLike);
  line('films avec une raison', t.whyNow, t.whyLike);
  console.log(`  ${`${set} : attendus dans les 10 premiers`.padEnd(43)}        ${mean(t.top10).toFixed(2).padStart(6)}`);
}
console.log(`\nUn classement \`like\` : ${(time / slates).toFixed(0)} ms en moyenne.`);
