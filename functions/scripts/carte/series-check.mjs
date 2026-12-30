// Ce que les fiches des séries changent à CinéMatch, côté séries.
//
// Il rejoue le choix des candidats et le classement du serveur
// (`buildSeriesPickPool`, `rankPickPool`) sur le catalogue gardé sur le poste,
// sans puis avec les fiches :
//
//  1. une série de départ : combien des séries attendues (listes écrites
//     d'avance, `series-lists.json`) parmi les cinq, pour le questionnaire et
//     pour « Une série comme… » ;
//  2. sans série de départ : combien de coups de cœur cachés reviennent. Les
//     fiches n'y entrent pas : parties des coups de cœur, elles n'en
//     retrouvaient pas un de plus.
//
// Il compare des réglages ; il ne donne pas un taux de réussite.
//
// Depuis `functions/`, après `npm run build` et `series-cache.mjs` :
//   node scripts/carte/series-check.mjs --question    la question de « Une
//     série comme… » : combien des cinq portent la réponse, selon son poids
//   node scripts/carte/series-check.mjs [--show "Dark,Friends"] [--share 0.5]

import {createRequire} from 'node:module';
import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const F = require('../../lib/cinematch/fiche.js');
const Q = require('../../lib/cinematch/facettes.js');
const V = require('../../lib/series.js');
const here = dirname(fileURLToPath(import.meta.url));
const arg = (name) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : null; };
const shown = new Set((arg('--show') ?? '').split(',').filter(Boolean));
// Les réglages du serveur (`src/index.ts`).
const FLOOR = 100; const MAX = Number(arg('--max') ?? 50); const PLACES = Number(arg('--places') ?? 30); const SEEDS = 8; const MIN_RECEPTION = 5.8;
const SHARE = Number(arg('--share') ?? 0.5);
const QUOTAS = {anchor: 20, second: 12, crew: 12, keywords: 12, genre: 14, style: 8, taste: 24, watchlist: 8, catalogue: 10};
const WEIGHTS = {anchor: 3, keywords: 2, genre: 2, taste: 1, catalogue: 0};

const dir = join(homedir(), '.cache', 'cinechill-carte', 'tv');
const series = new Map();
for (const file of readdirSync(dir)) {
  const d = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const genres = V.normalizeTvGenres(d.genres);
  series.set(d.id, {id: d.id, title: d.name, original: d.original_name, votes: d.vote_count, note: d.vote_average,
    popularity: d.popularity, air: d.first_air_date ?? '', genres, sheet: F.ficheFromTvDetail(d, genres),
    france: d['watch/providers']?.results?.FR,
    keywords: new Set((d.keywords?.results ?? []).map((k) => k.id)),
    near: [...(d.recommendations?.results ?? []), ...(d.similar?.results ?? [])].map((s) => s.id)});
}
const proposable = [...series.values()].filter((s) => s.votes >= FLOOR);

const fichesDir = join(here, '..', '..', '..', 'fiches', 'fiches');
const pack = new Map();
// Les fiches assemblées (`fiches/outils/bilan.mjs --assembler`), relecture
// comprise.
for (const line of readFileSync(join(fichesDir, 'series.jsonl'), 'utf8').split('\n').filter(Boolean)) {
  const fiche = Q.filmFicheOf(JSON.parse(line));
  if (fiche) pack.set(fiche.id, fiche);
}
const index = new Q.FacetIndex([...pack.values()]);
console.log(`${series.size} séries, ${proposable.length} proposables, ${pack.size} fichées`);

const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const lots = join(here, '..', '..', '..', 'fiches', 'lots');
const french = new Map(JSON.parse(readFileSync(join(lots, 'series.json'), 'utf8')).lots
    .flatMap((l) => JSON.parse(readFileSync(join(lots, `${l.lot}.json`), 'utf8'))).map((s) => [s.id, s.titre]));
const byTitle = new Map();
for (const s of [...series.values()].sort((a, b) => b.votes - a.votes)) {
  for (const t of new Set([s.title, s.original, french.get(s.id)].map(normalize))) if (t && !byTitle.has(t)) byTitle.set(t, s);
}
const resolve = (t) => byTitle.get(normalize(t)) ?? null;
const anchors = JSON.parse(readFileSync(join(here, 'series-lists.json'), 'utf8')).anchors
    .map((a) => ({...a, serie: resolve(a.title), goodIds: new Set(a.good.map(resolve).filter(Boolean).map((s) => s.id))}));
console.log(`attendues retrouvées : ${anchors.reduce((n, a) => n + a.goodIds.size, 0)} sur ${anchors.reduce((n, a) => n + a.good.length, 0)}` +
  ` ; départs absents : ${anchors.filter((a) => !a.serie).map((a) => a.title).join(', ') || 'aucun'}`);

/** La série se voit en France, comme `providerIds` côté serveur. */
const offered = (s) => s?.france?.flatrate?.length > 0;
const top = (list, value, n) => [...list].sort((a, b) => value(b) - value(a)).slice(0, n);
const today = new Date().toISOString().slice(0, 10);
const catalogue = [...top(proposable, (s) => s.popularity, 40), ...top(proposable.filter((s) => s.votes >= 500), (s) => s.note, 20),
  ...top(proposable.filter((s) => s.air && s.air <= today), (s) => Date.parse(s.air), 20), ...top(proposable, (s) => s.votes, 40),
  ...top(proposable.filter((s) => s.votes <= 1500), (s) => s.note, 20)];

const likenessTo = (id) => {
  const fiche = pack.get(id);
  if (!fiche) return null;
  const portrait = Q.portraitOf([{fiche, weight: 1}]);
  return (other) => Q.ficheLikeness(portrait, pack.get(other) ?? null, index);
};
const nearestTo = (likeness) => top([...pack.keys()].map((id) => ({id, v: likeness(id)})), (x) => x.v, 80).map((x) => x.id);

/** Une soirée : les séries servies et les candidates. */
function evening({anchor, loved, seen, pool, score, like, facets = [], weight = 0}) {
  const sources = new Map();
  const take = (s, source) => {
    if (!s || s.votes < FLOOR || seen.has(s.id) || s.id === anchor?.id) return;
    const known = sources.get(s.id);
    if (known === undefined || WEIGHTS[source] > WEIGHTS[known]) sources.set(s.id, source);
  };
  catalogue.forEach((s) => take(s, 'catalogue'));
  if (anchor) {
    anchor.near.forEach((id) => take(series.get(id), 'anchor'));
    const keywords = F.anchorKeywords(anchor.sheet, null);
    top(proposable.filter((s) => keywords.some((k) => s.keywords.has(k))), (s) => s.votes, 20).forEach((s) => take(s, 'keywords'));
    const genres = anchor.genres.slice(0, 2);
    top(proposable.filter((s) => genres.every((g) => s.genres.includes(g))), (s) => s.votes, 20).forEach((s) => take(s, 'genre'));
  } else loved.slice(0, SEEDS).forEach((l) => l.near.slice(0, 20).forEach((id) => take(series.get(id), 'taste')));

  const alike = anchor ? likenessTo(anchor.id) : null;
  // Une réponse à la question compte dans la ressemblance, donc aussi dans le
  // choix des candidates.
  const likeness = alike && facets.length > 0 ? (id) => alike(id) +
    weight * Math.sqrt(facets.length) * Q.wantedShare(pack.get(id) ?? null, facets) : alike;
  const told = [];
  if (pool) {
    const order = likeness ? nearestTo(likeness) : [];
    for (const id of order) if (told.length < PLACES && id !== anchor?.id && !seen.has(id)) told.push(id);
  }
  const rows = [...sources.keys()].filter((id) => !told.includes(id)).map((id) => series.get(id));
  const votes = rows.map((s) => s.votes).sort((a, b) => a - b);
  const overlap = (a, b) => { const both = a.filter((g) => b.includes(g)).length; return both / (new Set([...a, ...b]).size || 1); };
  const ranked = top(rows.map((s) => ({id: s.id, v: (anchor ? 2 * overlap(s.genres, anchor.genres) : 0) +
    0.5 * votes.findIndex((v) => v >= s.votes) / (votes.length - 1) + (pool && likeness ? likeness(s.id) : 0)})), (x) => x.v, 999);
  const short = []; const used = {};
  for (const {id} of ranked) {
    const source = sources.get(id);
    if (short.length < MAX - told.length && (used[source] ?? 0) < QUOTAS[source]) { used[source] = (used[source] ?? 0) + 1; short.push(id); }
  }
  for (const {id} of ranked) if (short.length < MAX - told.length && !short.includes(id)) short.push(id);
  const ids = [...told.filter((id) => offered(series.get(id))), ...short].filter((id) => series.get(id)?.votes >= FLOOR);

  const candidates = ids.map((id) => ({fiche: series.get(id).sheet, listed: false,
    shift: score && likeness ? (like ? 1 : SHARE) * likeness(id) : 0}));
  const received = candidates.filter((c) => F.receptionOf(c.fiche) >= MIN_RECEPTION);
  const comparer = new F.FicheComparer(F.buildRarity([...loved.map((l) => l.sheet), ...catalogue.map((s) => s.sheet)]));
  const order = F.rankPicks(received.length >= 10 ? received : candidates, anchor?.sheet ?? null,
      loved.map((l) => l.sheet), comparer, {second: null, tweak: null, like});
  return {served: F.composePicks(order, comparer, 5, !anchor).map((p) => p.fiche.id), ids};
}

const PROFILES = [
  ['Breaking Bad', 'Narcos', 'Mindhunter', 'Peaky Blinders', 'True Detective', 'Fargo', 'The Wire', 'Ozark', 'Gomorra - La serie', 'Sherlock', 'Dexter', 'Line of Duty'],
  ['Friends', 'The Office', 'Modern Family', 'Brooklyn Nine-Nine', 'Fleabag', 'Parks and Recreation', 'How I Met Your Mother', 'Scrubs', 'Ted Lasso', 'Derry Girls', 'Community', 'New Girl'],
  ['Game of Thrones', 'Stranger Things', 'Dark', 'The Mandalorian', 'Westworld', 'Battlestar Galactica', 'The Expanse', 'Lost', 'Arcane', 'The Witcher', 'Black Mirror', 'Severance'],
  ['Death Note', 'Fullmetal Alchemist: Brotherhood', 'Attack on Titan', 'One Piece', 'Naruto', 'Jujutsu Kaisen', 'Cowboy Bebop', 'Hunter x Hunter', 'Vinland Saga', 'Demon Slayer: Kimetsu no Yaiba', 'Steins;Gate', 'Monster'],
  ['Downton Abbey', 'The Crown', 'Bridgerton', 'Outlander', 'Anne with an E', 'Call the Midwife', 'Poldark', 'Gilmore Girls', 'This Is Us', "Grey's Anatomy", 'Virgin River', 'Heartstopper'],
].map((l) => l.map(resolve).filter(Boolean));
const mean = (xs) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
const name = (id) => french.get(id) ?? series.get(id).title;
const usable = anchors.filter((a) => a.serie);
if (process.argv.includes('--question')) {
  const ask = (a) => pack.has(a.serie.id) ? Q.facetOptions(pack.get(a.serie.id), index, 'fr', {...Q.DEFAULT_FACET_PARAMS, options: 6}) : [];
  const holds = (id, keys) => keys.map((k) => Q.wantedShare(pack.get(id) ?? null, [k]) === 1);
  for (const weight of (arg('--weights') ?? '0,0.25,0.5,1,1.5,2').split(',').map(Number)) {
    const one = []; const any = []; const both = []; const hits = []; const notes = [];
    for (const a of usable) {
      const options = ask(a); const seen = new Set();
      const run = (facets) => evening({anchor: a.serie, loved: [], seen, like: true, pool: true, score: true, facets, weight}).served;
      for (const o of options) {
        const served = run([o.key]);
        one.push(mean(served.map((id) => Number(holds(id, [o.key])[0]))));
        hits.push(served.filter((id) => a.goodIds.has(id)).length);
        notes.push(mean(served.map((id) => series.get(id).note)));
        if (weight > 0 && shown.has(a.title)) console.log(`   ${a.title}, ${weight}, ${o.label} : ${served.map(name).join(' · ')}`);
      }
      for (let i = 0; i + 1 < options.length; i++) {
        const keys = [options[i].key, options[i + 1].key]; const served = run(keys);
        any.push(mean(served.map((id) => Number(holds(id, keys).some(Boolean)))));
        both.push(mean(served.map((id) => Number(holds(id, keys).every(Boolean)))));
      }
    }
    const pc = (xs) => `${(100 * mean(xs)).toFixed(0)} %`;
    console.log(`poids ${weight} : une réponse ${pc(one)} ; deux réponses, au moins une ${pc(any)}, les deux ${pc(both)} ; ${mean(hits).toFixed(2)} attendue(s), note ${mean(notes).toFixed(2)}`);
  }
  process.exit(0);
}
for (const [label, like] of [['questionnaire', false], ['« Une série comme… »', true]]) {
  for (const [setting, opts] of [['sans fiches', {}], ['candidats seulement', {pool: true}],
    ['classement seulement', {score: true}], ['avec fiches', {pool: true, score: true}]]) {
    const hits = []; const inside = []; const notes = [];
    for (const a of usable) {
      for (const loved of PROFILES.slice(0, like ? 1 : PROFILES.length)) {
        const seen = new Set(loved.map((l) => l.id).filter((id) => !a.goodIds.has(id)));
        const {served, ids} = evening({anchor: a.serie, loved: loved.filter((l) => l.id !== a.serie.id && !a.goodIds.has(l.id)), seen, like, ...opts});
        hits.push(served.filter((id) => a.goodIds.has(id)).length);
        inside.push(ids.filter((id) => a.goodIds.has(id)).length);
        notes.push(mean(served.map((id) => series.get(id).note)));
        if (loved === PROFILES[0] && shown.has(a.title) && (!opts.pool === !opts.score)) console.log(`   ${a.title}, ${setting} : ${served.map((id) => (a.goodIds.has(id) ? '*' : '') + name(id)).join(' · ')}`);
      }
    }
    console.log(`${label}, ${setting} : ${mean(hits).toFixed(2)} attendue(s) sur 5, ${mean(inside).toFixed(1)} parmi les candidates, note ${mean(notes).toFixed(2)}`);
  }
}
{
  let found = 0; let candidate = 0; let n = 0;
  for (const loved of PROFILES) {
    for (const hidden of loved) {
      const rest = loved.filter((l) => l !== hidden);
      const {served, ids} = evening({anchor: null, loved: rest, seen: new Set(rest.map((l) => l.id)), like: false});
      n++; found += served.includes(hidden.id); candidate += ids.includes(hidden.id);
    }
  }
  console.log(`sans départ : coup de cœur caché servi ${found} fois sur ${n}, candidat ${candidate} fois`);
}
