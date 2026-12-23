// Combien de dimensions pour la carte, et quel signal ajouter au goût ?
//
// Pour chaque compte qui a au moins cinq coups de cœur sur la carte, on en
// cache un cinquième, on reconstruit la carte sans eux, puis on regarde où
// chaque méthode les classe parmi tous les films non vus. Même principe que
// `measure.mjs`, avec deux différences : la dimension varie, et le rang
// médian s'ajoute au rappel (un rappel à 50 sur quelques centaines de cœurs
// varie d'un tirage à l'autre).
//
// Depuis `functions/`, après `npm run build` :
//   node scripts/carte/dimensions.mjs --export export.json --carte carte.json
//     --pack pack.json --k 32 [--seeds 3]
// `pack.json` : les fiches écrites, `[[id, fiche], …]`.

import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const F = require('../../lib/cinematch/fiche.js');
const L = require('../../lib/carte/linalg.js');
const E = require('../../lib/carte/evening.js');
const X = require('../../lib/cinematch/facettes.js');

function arg(name, fallback = null) {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
}
const K = Number(arg('k', 32));
const SEEDS = Number(arg('seeds', 3));
const raw = JSON.parse(readFileSync(arg('carte'), 'utf8'));
const base = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const films = base.films;
const n = films.length;
const pack = new Map(JSON.parse(readFileSync(arg('pack'), 'utf8')));
const index = new X.FacetIndex([...pack.values()]);
const sheets = films.map((film) => pack.get(film.id) ?? null);
const reception = Float64Array.from(films, (film) =>
  F.receptionOf(C.ficheOfCarteFilm(film)));
const galleries = JSON.parse(readFileSync(arg('export'), 'utf8')).users
    .map((u) => u.gallery.filter((m) => m.type === 'movie' && base.index.has(m.id)))
    .filter((g) => g.length > 0);
const hearts = (g) => g.filter((m) => m.loved && !m.disliked);
const eligible = galleries.map((g, u) => u).filter((u) => hearts(galleries[u]).length >= 5);

const z = (values, at) => {
  let sum = 0;
  let squares = 0;
  for (const i of at) {
    sum += values[i];
    squares += values[i] * values[i];
  }
  const mean = sum / at.length;
  const sd = Math.sqrt(Math.max(1e-12, squares / at.length - mean * mean));
  return (i) => (values[i] - mean) / sd;
};
const ranks = new Map();
const slates = new Map();
for (let seed = 0; seed < SEEDS; seed++) {
  const random = L.rng(1000 + seed);
  const hiddenOf = new Map();
  const train = galleries.map((g, u) => {
    if (!eligible.includes(u)) return g;
    const own = hearts(g).map((m) => ({m, r: random()})).sort((a, b) => a.r - b.r);
    const hide = new Set(own.slice(0, Math.max(1, Math.round(0.2 * own.length))).map((x) => x.m.id));
    hiddenOf.set(u, [...hide].map((id) => base.index.get(id)));
    return g.filter((m) => !hide.has(m.id));
  });
  const start = Date.now();
  const carte = M.buildCarte(films, train, {...M.DEFAULT_CARTE_PARAMS, k: K}, null);
  console.error(`k=${K} tirage ${seed} : carte en ${Math.round((Date.now() - start) / 1000)} s`);
  const norms = Float64Array.from(films, (_, i) => M.norm(carte, i) || 1);
  for (const u of eligible) {
    const gallery = train[u];
    const seen = new Set(gallery.map((m) => base.index.get(m.id)));
    const at = films.map((_, i) => i).filter((i) => !seen.has(i));
    const prior = E.eveningPrior(carte, gallery, E.DEFAULT_EVENING_PARAMS);
    const point = new Float64Array(n);
    for (const i of at) point[i] = L.dot(carte.vectors, prior.mean, K, i * K, 0) / norms[i];
    const loved = hearts(gallery).map((m) => base.index.get(m.id));
    // Le voisinage des coups de cœur : la moyenne des trois plus proches.
    const near = new Float64Array(n);
    for (const i of at) {
      const best = [0, 0, 0];
      for (const j of loved) {
        const c = L.dot(carte.vectors, carte.vectors, K, i * K, j * K) / (norms[i] * norms[j]);
        if (c > best[2]) {
          best[2] = c;
          best.sort((a, b) => b - a);
        }
      }
      near[i] = (best[0] + best[1] + best[2]) / 3;
    }
    // L'histoire : la fiche écrite, face au portrait des coups de cœur, puis
    // face aux trois coups de cœur les plus proches.
    const portraits = loved.filter((j) => sheets[j])
        .map((j) => X.portraitOf([{fiche: sheets[j], weight: 1}])).filter(Boolean);
    const all = X.portraitOf(loved.filter((j) => sheets[j]).map((j) => ({fiche: sheets[j], weight: 1})));
    const story = new Float64Array(n);
    const storyNear = new Float64Array(n);
    for (const i of at) {
      story[i] = all ? X.ficheLikeness(all, sheets[i], index) : 0;
      const s = portraits.map((p) => X.ficheLikeness(p, sheets[i], index)).sort((a, b) => b - a).slice(0, 3);
      storyNear[i] = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
    }
    const [zp, zn, zs, zt, zr] = [point, near, story, storyNear, reception].map((v) => z(v, at));
    const known = Float64Array.from(films, (f) => Math.log10(Math.max(1, f.voteCount)));
    const methods = {
      'popularité': (i) => known[i],
      'point': zp,
      'voisins': zn,
      'portrait': zs,
      'histoires': zt,
      'point + réception (servi)': (i) => zp(i) + 0.5 * Math.max(-2, Math.min(2, zr(i))),
      '… + voisins': (i) => zp(i) + 0.5 * Math.max(-2, Math.min(2, zr(i))) + zn(i),
      '… + histoires ×0,5': (i) => zp(i) + 0.5 * Math.max(-2, Math.min(2, zr(i))) + 0.5 * zt(i),
      '… + voisins + histoires ×0,5': (i) => zp(i) + 0.5 * Math.max(-2, Math.min(2, zr(i))) + zn(i) + 0.5 * zt(i),
      '… + voisins + portrait ×0,5': (i) => zp(i) + 0.5 * Math.max(-2, Math.min(2, zr(i))) + zn(i) + 0.5 * zs(i),
    };
    for (const [name, scoreOf] of Object.entries(methods)) {
      const scores = new Float64Array(n).fill(-Infinity);
      for (const i of at) scores[i] = scoreOf(i);
      if (!ranks.has(name)) {
        ranks.set(name, []);
        slates.set(name, []);
      }
      for (const h of hiddenOf.get(u)) {
        let better = 0;
        for (const i of at) if (scores[i] > scores[h]) better++;
        ranks.get(name).push({u, rank: better + 1});
      }
      slates.get(name).push([...E.largest(scores, 20)]);
    }
  }
}
const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
console.log(`\nk = ${K} ; ${eligible.length} comptes, ${ranks.get('point').length} cœurs cachés sur ${SEEDS} tirages`);
console.log('méthode'.padEnd(32) + 'rappel@50  rappel@200  rang médian  films distincts dans les 20 premiers');
for (const [name, rows] of ranks) {
  const r = rows.map((x) => x.rank);
  const lists = slates.get(name);
  const distinct = new Set(lists.flat()).size / (lists.length * 20);
  const at = (t) => `${(100 * r.filter((x) => x <= t).length / r.length).toFixed(1)} %`;
  console.log(name.padEnd(32) + at(50).padStart(9) + at(200).padStart(12) +
    String(median(r)).padStart(13) + `${(100 * distinct).toFixed(0)} %`.padStart(12));
}
