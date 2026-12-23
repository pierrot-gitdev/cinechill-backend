// Ce qu'apportent les coups de cœur les plus proches (`src/carte/loved.ts`).
//
// Banc du 23 décembre 2026, sur les vraies galeries (anonymes) :
//
//  1. le calcul rapide rend les mêmes valeurs que `ficheLikeness`, et ses
//     cas limites (trop peu de coups de cœur, film sans fiche) ;
//  2. sans film de départ : on cache un coup de cœur sur cinq, on refait la
//     carte sans lui, et on regarde à quel rang le moteur le place ; et
//     combien de films deux personnes ont en commun dans leurs vingt ;
//  3. avec un film de départ, le même pour tous : ce que les cinq gardent de
//     sa ressemblance, et combien deux personnes ont en commun.
//
// Depuis `functions/`, après `npm run build` :
//   node scripts/carte/loved-check.mjs --export export.json \
//     --carte carte.json --pack pack.json [--seed 1] [--out mesures.jsonl]

import {appendFileSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const E = require('../../lib/carte/evening.js');
const V = require('../../lib/carte/loved.js');
const F = require('../../lib/cinematch/fiche.js');
const Q = require('../../lib/cinematch/facettes.js');
const L = require('../../lib/carte/linalg.js');

function arg(name, fallback = null) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
}
const read = (name) => JSON.parse(readFileSync(arg(name), 'utf8'));
const raw = read('carte');
const base = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const films = base.films;
const pack = new Map(read('pack'));
const index = new Q.FacetIndex([...pack.values()]);
const users = read('export').users
    .map((u) => u.gallery.filter((m) => m.type === 'movie' && base.index.has(m.id)))
    .filter((g) => g.length);
const seed = Number(arg('seed', 1));
const P = E.DEFAULT_EVENING_PARAMS;
const VP = V.DEFAULT_LOVED_PARAMS;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? '  ok ' : 'ÉCHEC'} ${name}${detail ? ` : ${detail}` : ''}`);
};

const lovedOf = (g) => g.filter((m) => m.loved && !m.disliked).map((m) => base.index.get(m.id));
let t0 = performance.now();
const table = V.buildFicheTable(films.map((f) => f.id), pack, index);
const buildMs = performance.now() - t0;

// 1. Même valeur que la définition lente.
const most = users.map(lovedOf).sort((a, b) => b.length - a.length)[0];
t0 = performance.now();
const fast = V.lovedCloseness(table, most, VP);
console.log(`${films.length} films, ${most.length} coups de cœur : ` +
  `tableau ${buildMs.toFixed(0)} ms (une fois), ressemblance ${(performance.now() - t0).toFixed(0)} ms`);
const ports = most.filter((r) => pack.has(films[r].id))
    .map((r) => Q.portraitOf([{fiche: pack.get(films[r].id), weight: 1}]));
let worst = 0;
for (let row = 0; row < films.length; row += 97) {
  const sheet = pack.get(films[row].id);
  if (!sheet) continue;
  const slow = ports.map((p) => Q.ficheLikeness(p, sheet, index))
      .sort((a, b) => b - a).slice(0, VP.neighbors);
  worst = Math.max(worst, Math.abs(slow.reduce((a, b) => a + b, 0) / slow.length - fast[row]));
}
check('le calcul rapide rend la moyenne des huit meilleures ressemblances', worst < 1e-9, `écart ${worst.toExponential(1)}`);
check('trop peu de coups de cœur : rien', V.lovedCloseness(table, most.slice(0, VP.minLoved - 1), VP) === null);
check('aucun coup de cœur : rien', V.lovedCloseness(table, [], VP) === null);
check('un coup de cœur en double ne compte qu\'une fois',
    V.lovedCloseness(table, Array(VP.minLoved).fill(most[0]), VP) === null);
const holes = Float64Array.from([1, NaN, 3, 2]);
const bonus = V.lovedBonus(holes, [0, 1, 2, 3], 0.6, 3);
check('un film sans fiche ne reçoit rien', !bonus.has(1) && bonus.size === 3);
check('le plus proche gagne, la somme est nulle', bonus.get(2) > bonus.get(3) &&
  bonus.get(3) > bonus.get(0) && Math.abs([...bonus.values()].reduce((a, b) => a + b, 0)) < 1e-9);
check('tous pareils : rien', V.lovedBonus(Float64Array.from([2, 2]), [0, 1], 0.6, 3).size === 0);

// 2. Les coups de cœur cachés.
const rnd = L.rng(5000 + seed);
const hidden = new Map();
const train = users.map((g, u) => {
  const loved = g.filter((m) => m.loved && !m.disliked);
  if (loved.length < 5) return g;
  const order = loved.map((m) => ({m, r: rnd()})).sort((a, b) => a.r - b.r);
  const out = new Set(order.slice(0, Math.max(1, Math.round(0.2 * order.length))).map((x) => x.m.id));
  hidden.set(u, [...out].map((id) => base.index.get(id)));
  return g.filter((m) => !out.has(m.id));
});
const carte = M.buildCarte(films, train, M.DEFAULT_CARTE_PARAMS, null);
const sheets = films.map(C.ficheOfCarteFilm);
const reception = Float64Array.from(sheets, (s) => F.receptionOf(s));
const people = [...hidden.keys()].map((u) => {
  const seen = new Set(train[u].map((m) => base.index.get(m.id)));
  const loved = lovedOf(train[u]);
  return {u, loved, rows: films.map((_, i) => i).filter((i) => !seen.has(i)),
    prior: E.eveningPrior(carte, train[u], P), near: V.lovedCloseness(table, loved, VP)};
});
const scored = (person, rows, similarity, point, weight) => {
  const add = weight > 0 && person.near ? V.lovedBonus(person.near, rows, weight, VP.clamp) : null;
  const c = E.prepareCandidates(carte, rows, (r) => reception[r], similarity,
      add ? (r) => add.get(r) ?? 0 : null, P);
  return {c, notes: E.scoreCandidates(carte, c, point.mean, P)};
};
const overlap = (lists) => {
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < lists.length; i++) {
    const a = new Set(lists[i]);
    for (let j = 0; j < i; j++) {
      sum += lists[j].filter((r) => a.has(r)).length / lists[j].length;
      pairs++;
    }
  }
  return sum / pairs;
};
const out = {seed, free: {}, anchored: {}};
for (const weight of [0, 0.3, 0.6]) {
  const ranks = [];
  const tops = people.map((person) => {
    const {c, notes} = scored(person, person.rows, null, person.prior, weight);
    const at = new Map(person.rows.map((r, i) => [r, i]));
    for (const h of hidden.get(person.u)) {
      const s = notes[at.get(h)];
      let better = 0;
      for (const x of notes) if (x > s) better++;
      ranks.push({rank: s === -Infinity ? 9999 : better + 1, hearts: person.loved.length});
    }
    return E.compose(carte, c, notes, 20, P).map((i) => person.rows[i]);
  });
  out.free[weight] = {ranks, overlap: overlap(tops)};
}

// 3. Un film de départ, le même pour tous : les plus présents en galerie.
const stories = sheets.map(C.storyFiche);
const comparer = new F.FicheComparer(F.buildRarity(stories), F.STORY_WEIGHTS);
const anchors = films.map((_, i) => i).filter((i) => pack.has(films[i].id))
    .sort((a, b) => base.support[b] - base.support[a]).filter((_, i) => i % 5 === seed % 5).slice(0, 4);
const group = people.filter((_, i) => i % 3 === seed % 3);
for (const weight of [0, 0.15, 0.3, 0.6]) out.anchored[weight] = {story: [], label: [], own: [], overlap: []};
for (const anchor of anchors) {
  const portrait = Q.portraitOf([{fiche: pack.get(films[anchor].id), weight: 1}]);
  const label = (r) => Q.ficheLikeness(portrait, pack.get(films[r].id) ?? null, index);
  const story = Float64Array.from(films, (_, r) => comparer.similarity(stories[anchor], stories[r]) + label(r) / 4);
  const id = films[anchor].id;
  const vectorFor = (x) => E.vectorOf(carte, carte.index.get(x));
  for (const weight of Object.keys(out.anchored).map(Number)) {
    const cell = out.anchored[weight];
    const fives = group.map((person) => {
      const rows = person.rows.filter((r) => r !== anchor);
      const point = E.eveningFromTouches(carte, person.prior,
          [{kind: 'anchor', shown: [id], chosen: id}], vectorFor, P);
      const {c, notes} = scored(person, rows, (r) => story[r], point, weight);
      const five = E.compose(carte, c, notes, 5, P).map((i) => rows[i]);
      cell.story.push(five.reduce((s, r) => s + story[r], 0) / 5);
      if (person.near) cell.own.push(five.reduce((s, r) => s + (person.near[r] || 0), 0) / 5);
      return five;
    });
    cell.overlap.push(overlap(fives));
  }
}
const mean = (v) => v.reduce((a, b) => a + b, 0) / v.length;
for (const [w, {ranks, overlap: o}] of Object.entries(out.free)) {
  const hit = (t) => (100 * ranks.filter((x) => x.rank <= t).length / ranks.length).toFixed(1);
  console.log(`sans départ, poids ${w} : ${ranks.length} cachés, dans les 20 ${hit(20)} %, 50 ${hit(50)} %, 100 ${hit(100)} %, en commun ${(100 * o).toFixed(1)} %`);
}
for (const [w, c] of Object.entries(out.anchored)) {
  console.log(`film de départ, poids ${w} : ressemblance au film ${mean(c.story).toFixed(3)}, aux coups de cœur ${mean(c.own).toFixed(3)}, en commun ${(100 * mean(c.overlap)).toFixed(1)} %`);
}
if (arg('out')) appendFileSync(arg('out'), JSON.stringify(out) + '\n');
if (failed > 0) process.exit(1);
