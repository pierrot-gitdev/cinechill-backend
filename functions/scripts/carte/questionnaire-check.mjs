// Ce que chaque écran de CinéMatch change aux cinq films proposés.
//
// Le banc de l'audit du 13 novembre 2026. Sur la vraie carte, avec le vrai
// moteur du soir, cinq galeries simulées d'environ cent films :
//
//  1. combien de films sur cinq changent le style, le film de départ, le
//     second film, la retouche, « Pas celui-là », et le hasard du tirage ;
//     et, à film de départ égal, combien diffèrent entre deux galeries ;
//  2. deux pistes : ne chercher que parmi les films prédits pour la personne
//     (écartée : résultats absurdes), et un écran du second film construit
//     pour départager ;
//  3. le compromis entre personnalisation et proximité au film choisi, selon
//     la part du film choisi (w) et le poids de sa fiche (η).
//
// La note de la fiche est calculée sur le même vivier que la carte : c'est
// une approximation, en production son vivier vient des listes TMDB.
//
// Depuis `functions/`, après `npm run build` et `build-local.mjs` :
//   node scripts/carte/questionnaire-check.mjs carte.json

import {createRequire} from 'node:module';
import {existsSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const E = require('../../lib/carte/evening.js');
const F = require('../../lib/cinematch/fiche.js');
const L = require('../../lib/carte/linalg.js');

if (!process.argv[2]) {
  console.error('Usage : node scripts/carte/questionnaire-check.mjs <carte.json>');
  process.exit(2);
}
const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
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
const T = (rows) => rows.map((r) => titleOf.get(carte.films[r].id) ?? carte.films[r].id).join(' · ');

const PARAMS0 = {...E.DEFAULT_EVENING_PARAMS}; const params = PARAMS0;
const fiches = carte.films.map(C.ficheOfCarteFilm);
const comparer = new F.FicheComparer(F.buildRarity(fiches));
const reception = Float64Array.from(fiches, (s) => F.receptionOf(s));
const idOf = (r) => carte.films[r].id;
const vecFor = (id) => {
  const r = carte.index.get(id);
  return r === undefined ? null : E.vectorOf(carte, r);
};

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

// Une galerie d'environ cent films : douze coups de cœur et leurs voisins vus.
function galleryOf(seeds) {
  const rows = seeds.map(find).filter(Boolean).map((f) => carte.index.get(f.id));
  const marks = new Map();
  for (const row of rows) marks.set(row, {id: idOf(row), loved: true, disliked: false});
  for (const row of rows) {
    for (const n of blendNeighbors(row, 9)) {
      if (!marks.has(n)) marks.set(n, {id: idOf(n), loved: false, disliked: false});
    }
  }
  return {loved: rows, marks: [...marks.values()], rows: [...marks.keys()]};
}

const lost = (a, b) => a.filter((r) => !b.includes(r)).length; // films de a absents de b
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;

function eveningTools(g, extraSeen = [], params = PARAMS0) {
  const seen = new Set([...g.rows, ...extraSeen]);
  const base = carte.films.map((f, i) => i).filter((i) => !seen.has(i) &&
    carte.films[i].providers.length > 0 && reception[i] >= 5.8);
  const prior = E.eveningPrior(carte, g.marks, params);
  const sim = (chosen) => chosen.length === 0 ? null : (row) =>
    chosen.reduce((s, a) => s + comparer.similarity(fiches[a], fiches[row]), 0) / chosen.length;
  const cand = (chosen, rows = base) => E.prepareCandidates(carte, rows, (r) => reception[r],
      sim(chosen), null, params);
  return {seen, base, prior, cand};
}

// La note de la fiche sur le même vivier (approximation : en production le
// vivier vient des listes TMDB autour du film choisi, pas de tout le catalogue).
function ficheFive(g, base, chosen, tweak = null) {
  const anchor = chosen.length > 0 ? fiches[chosen[0]] : null;
  const second = chosen.length > 1 ? fiches[chosen[1]] : null;
  let rows = base.filter((r) => !chosen.includes(r));
  if (anchor && tweak) {
    const kept = rows.filter((r) => F.keepsTweak(fiches[r], anchor, tweak));
    if (kept.length >= 8) rows = kept;
  }
  const loved = g.loved.filter((r) => !chosen.includes(r)).map((r) => fiches[r]);
  const ranked = F.rankPicks(rows.map((r) => ({fiche: fiches[r], listed: false, shift: 0})),
      anchor, loved, comparer, {second, tweak});
  return F.composePicks(ranked, comparer, 5, anchor === null).map((p) => carte.index.get(p.fiche.id));
}


{
const out = {};
const agg = {
  anchorVsTaste: [], anchorVsAnchor: [], second: [], secondWeighted: [], secondAsked: [],
  tweak: [], refusalReplacement: [], refusalOthers: [], noise: [],
  f_anchorVsTaste: [], f_anchorVsAnchor: [], f_second: [], f_tweak: [],
  styleVsStyle: [],
};

for (const [name, seeds] of Object.entries(PROFILES)) {
  const g = galleryOf(seeds);
  const {base, prior, cand} = eveningTools(g);
  const five0 = E.expectedSlate(carte, cand([]), prior, 5, params);
  const f0 = ficheFive(g, base, []);
  console.log(`\n=== ${name} : ${g.rows.length} films en galerie, ${g.loved.length} coups de cœur`);
  console.log(`  sans question (carte)  : ${T(five0)}`);
  console.log(`  sans question (fiche)  : ${T(f0)}`);

  // Les styles présents, du plus fourni au moins fourni.
  const styles = F.STYLES.map((s) => ({key: s.key,
    rows: g.rows.filter((r) => F.inStyle(carte.films[r].genres, s.key))}))
      .filter((s) => s.rows.length >= 6).sort((a, b) => b.rows.length - a.rows.length).slice(0, 3);
  const fivesByStyle = [];
  for (const style of styles) {
    const random = L.rng(11);
    const screen = E.drawScreen(carte, style.rows, prior, 6, params, random);
    const fives = [];
    const ffives = [];
    for (const a of screen) {
      const tA = [{kind: 'anchor', shown: screen.map(idOf), chosen: idOf(a)}];
      const pA = E.eveningFromTouches(carte, prior, tA, vecFor, params);
      const cA = cand([a]);
      const fiveA = E.expectedSlate(carte, cA, pA, 5, params);
      fives.push(fiveA);
      const fA = ficheFive(g, base, [a]);
      ffives.push(fA);
      agg.anchorVsTaste.push(lost(fiveA, five0));
      agg.f_anchorVsTaste.push(lost(fA, f0));

      // Le bruit : deux tirages au même point.
      const d1 = E.drawSlate(carte, cA, pA, 5, params, L.rng(1), 0).rows;
      const d2 = E.drawSlate(carte, cA, pA, 5, params, L.rng(2), 0).rows;
      agg.noise.push(lost(d1, d2));

      // « Plutôt du côté de… »
      const near = g.rows.filter((r) => r !== a)
          .map((r) => ({r, s: M.proximity(carte, a, r)})).sort((x, y) => y.s - x.s).slice(0, 40).map((x) => x.r);
      const nearScreen = E.drawScreen(carte, near, pA, 6, params, L.rng(3));
      const shown = [...nearScreen, a];
      const answers = shown.map((r) => {
        const t = r === a ? {kind: 'same', shown: shown.map(idOf), chosen: idOf(a)} :
          {kind: 'second', shown: shown.map(idOf), chosen: idOf(r)};
        const p = E.eveningFromTouches(carte, prior, [...tA, t], vecFor, params);
        return E.expectedSlate(carte, r === a ? cA : cand([a, r]), p, 5, params);
      });
      const probs = E.choiceProbabilities(pA, shown.map((r) => E.vectorOf(carte, r)), params).slice(0, -1);
      const weighted = E.expectedChange(fiveA, answers, probs);
      const perSecond = answers.slice(0, -1).map((s) => lost(s, fiveA));
      agg.second.push(...perSecond);
      agg.secondWeighted.push(weighted);
      agg.secondAsked.push(weighted >= 3 ? 1 : 0);
      for (const r of nearScreen) agg.f_second.push(lost(ficheFive(g, base, [a, r]), fA));

      // « Comme Heat, mais… »
      for (const tweak of F.availableTweaks(fiches[a], 2026)) {
        const kept = base.filter((r) => F.keepsTweak(fiches[r], fiches[a], tweak));
        if (kept.length >= 8) {
          agg.tweak.push(lost(E.expectedSlate(carte, cand([a], kept), pA, 5, params), fiveA));
        } else {
          agg.tweak.push(0);
        }
        agg.f_tweak.push(lost(ficheFive(g, base, [a], tweak), fA));
      }

      // « Pas celui-là » sur le premier des cinq.
      const refused = fiveA[0];
      const tR = [...tA, {kind: 'refused', shown: [idOf(refused)], chosen: null}];
      const pR = E.eveningFromTouches(carte, prior, tR, vecFor, params);
      const rest = base.filter((r) => !fiveA.includes(r));
      const withUpdate = E.expectedSlate(carte, cand([a], rest), pR, 1, params)[0];
      const without = E.expectedSlate(carte, cand([a], rest), pA, 1, params)[0];
      agg.refusalReplacement.push(withUpdate === without ? 0 : 1);
      const others = E.expectedSlate(carte, cand([a], base.filter((r) => r !== refused)), pR, 5, params);
      agg.refusalOthers.push(lost(fiveA.slice(1), others));
    }
    for (let i = 0; i < fives.length; i++) {
      for (let j = i + 1; j < fives.length; j++) {
        agg.anchorVsAnchor.push(lost(fives[i], fives[j]));
        agg.f_anchorVsAnchor.push(lost(ffives[i], ffives[j]));
      }
    }
    fivesByStyle.push(fives);
    console.log(`  style ${style.key} (${style.rows.length} films) → écran : ${T(screen)}`);
    console.log(`     ex. après « ${T([screen[0]])} » (carte) : ${T(fives[0])}`);
    console.log(`     ex. après « ${T([screen[0]])} » (fiche) : ${T(ffives[0])}`);
  }
  out[name] = {gallery: g.rows.length, styles: styles.map((s) => [s.key, s.rows.length])};
}

// La personnalisation : le même film de départ, cinq galeries différentes.
console.log('\n=== Même film de départ, galeries différentes');
const SHARED = ['Interstellar', 'Heat', 'Spirited Away', 'The Intouchables', 'La La Land', 'Parasite',
  'Gone Girl', 'Inception'];
const perso = {carte: [], fiche: []};
for (const title of SHARED) {
  const a = carte.index.get(find(title).id);
  const fives = [];
  const ffives = [];
  for (const seeds of Object.values(PROFILES)) {
    const g = galleryOf(seeds);
    const {base, prior, cand} = eveningTools(g, [a]);
    const pA = E.eveningFromTouches(carte, prior,
        [{kind: 'anchor', shown: [idOf(a)], chosen: idOf(a)}], vecFor, params);
    fives.push(E.expectedSlate(carte, cand([a]), pA, 5, params));
    ffives.push(ficheFive(g, base, [a]));
  }
  const pc = [];
  const pf = [];
  for (let i = 0; i < fives.length; i++) {
    for (let j = i + 1; j < fives.length; j++) {
      pc.push(lost(fives[i], fives[j]));
      pf.push(lost(ffives[i], ffives[j]));
    }
  }
  perso.carte.push(mean(pc));
  perso.fiche.push(mean(pf));
  console.log(`  ${title.padEnd(18)} films différents entre deux galeries : carte ${mean(pc).toFixed(1)} / 5, fiche ${mean(pf).toFixed(1)} / 5`);
  console.log(`     carte, profil polar : ${T(fives[0])}`);
  console.log(`     carte, profil anim. : ${T(fives[3])}`);
}

const dist = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return `moy. ${mean(xs).toFixed(2)}, médiane ${s[Math.floor(s.length / 2)]}, n = ${xs.length}`;
};
console.log('\n=== Films changés sur cinq, par écran');
console.log('CARTE');
console.log(`  film de départ, contre « sans question »      : ${dist(agg.anchorVsTaste)}`);
console.log(`  deux films de départ du même écran            : ${dist(agg.anchorVsAnchor)}`);
console.log(`  second film (chaque réponse possible)         : ${dist(agg.second)}`);
console.log(`  second film, pondéré par la réponse probable  : ${dist(agg.secondWeighted.map((x) => Math.round(x * 100) / 100))}`);
console.log(`  écran « Plutôt du côté de… » posé (≥ 3)       : ${(100 * mean(agg.secondAsked)).toFixed(0)} % des soirées`);
console.log(`  retouche                                      : ${dist(agg.tweak)}`);
console.log(`  bruit : deux tirages au même point            : ${dist(agg.noise)}`);
console.log(`  « Pas celui-là » : remplaçant différent du suivant au classement : ${(100 * mean(agg.refusalReplacement)).toFixed(0)} %`);
console.log(`  « Pas celui-là » : parmi les 4 autres, combien changeraient      : ${dist(agg.refusalOthers)}`);
console.log('FICHE (même vivier, approximation)');
console.log(`  film de départ, contre « sans question »      : ${dist(agg.f_anchorVsTaste)}`);
console.log(`  deux films de départ du même écran            : ${dist(agg.f_anchorVsAnchor)}`);
console.log(`  second film                                   : ${dist(agg.f_second)}`);
console.log(`  retouche                                      : ${dist(agg.f_tweak)}`);
console.log('PERSONNALISATION (même film de départ, deux galeries)');
console.log(`  carte ${mean(perso.carte).toFixed(2)} / 5 films différents ; fiche ${mean(perso.fiche).toFixed(2)} / 5`);
}

{
// ---------------------------------------------------------------------
// Essai 1 : un vivier personnel. Les cinq ne se cherchent plus dans tout le
// catalogue mais dans les films que le goût durable place le mieux, style
// par style (40 par style) et tous styles confondus (120).
// Essai 2 : l'écran du second film construit pour départager.
// ---------------------------------------------------------------------
function personalPool(g, base, prior) {
  const aff = new Map(base.map((r) => [r,
    L.dot(carte.vectors, prior.mean, carte.k, r * carte.k, 0) / (M.norm(carte, r) || 1)]));
  const by = (rows, n) => [...rows].sort((a, b) => aff.get(b) - aff.get(a)).slice(0, n);
  const pool = new Set(by(base, 120));
  for (const s of F.STYLES) {
    for (const r of by(base.filter((x) => F.inStyle(carte.films[x].genres, s.key)), 40)) pool.add(r);
  }
  return [...pool];
}
const simTo = (a, five) => mean(five.map((r) => comparer.similarity(fiches[a], fiches[r])));

const SHARED = ['Interstellar', 'Heat', 'Spirited Away', 'The Intouchables', 'La La Land', 'Parasite',
  'Gone Girl', 'Inception'];
const res = {all: {diff: [], sim: []}, pool: {diff: [], sim: []}};
for (const title of SHARED) {
  const a = carte.index.get(find(title).id);
  const fives = {all: [], pool: []};
  for (const seeds of Object.values(PROFILES)) {
    const g = galleryOf(seeds);
    const {base, prior, cand} = eveningTools(g, [a]);
    const pA = E.eveningFromTouches(carte, prior,
        [{kind: 'anchor', shown: [idOf(a)], chosen: idOf(a)}], vecFor, params);
    const f1 = E.expectedSlate(carte, cand([a]), pA, 5, params);
    const f2 = E.expectedSlate(carte, cand([a], personalPool(g, base, prior)), pA, 5, params);
    fives.all.push(f1); fives.pool.push(f2);
    res.all.sim.push(simTo(a, f1)); res.pool.sim.push(simTo(a, f2));
  }
  for (const k of ['all', 'pool']) {
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) res[k].diff.push(lost(fives[k][i], fives[k][j]));
  }
  console.log(`${title.padEnd(18)} vivier personnel, polar : ${T(fives.pool[0])}`);
  console.log(`${''.padEnd(18)} vivier personnel, anim. : ${T(fives.pool[3])}`);
}
console.log(`\nMême film de départ, deux galeries : films différents sur cinq`);
console.log(`  tout le catalogue : ${mean(res.all.diff).toFixed(2)}   ressemblance moyenne au film choisi ${mean(res.all.sim).toFixed(3)}`);
console.log(`  vivier personnel  : ${mean(res.pool.diff).toFixed(2)}   ressemblance moyenne au film choisi ${mean(res.pool.sim).toFixed(3)}`);

// Dans le vivier personnel, le film de départ départage-t-il toujours ?
const keep = {anchorVsAnchor: [], cur: [], curPair: [], des: [], desPair: []};
for (const [name, seeds] of Object.entries(PROFILES)) {
  const g = galleryOf(seeds);
  const {base, prior, cand} = eveningTools(g);
  const pool = personalPool(g, base, prior);
  const styles = F.STYLES.map((s) => ({key: s.key,
    rows: g.rows.filter((r) => F.inStyle(carte.films[r].genres, s.key))}))
      .filter((s) => s.rows.length >= 6).sort((a, b) => b.rows.length - a.rows.length).slice(0, 2);
  for (const style of styles) {
    const screen = E.drawScreen(carte, style.rows, prior, 6, params, L.rng(11));
    const fives = [];
    screen.forEach((a, n) => {
      const tA = [{kind: 'anchor', shown: screen.map(idOf), chosen: idOf(a)}];
      const pA = E.eveningFromTouches(carte, prior, tA, vecFor, params);
      const fiveA = E.expectedSlate(carte, cand([a], pool), pA, 5, params);
      fives.push(fiveA);
      if (n >= 3) return;
      // Essai 2, sur tout le catalogue comme aujourd'hui.
      const cA = cand([a]);
      const baseFive = E.expectedSlate(carte, cA, pA, 5, params);
      const near = g.rows.filter((r) => r !== a)
          .map((r) => ({r, s: M.proximity(carte, a, r)})).sort((x, y) => y.s - x.s).slice(0, 40).map((x) => x.r);
      const slateOf = new Map();
      for (const r of near) {
        const shown = [idOf(r), idOf(a)];
        const p = E.eveningFromTouches(carte, prior,
            [...tA, {kind: 'second', shown, chosen: idOf(r)}], vecFor, params);
        slateOf.set(r, E.expectedSlate(carte, cand([a, r]), p, 5, params));
      }
      const pairMean = (rows) => {
        const xs = [];
        for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) xs.push(lost(slateOf.get(rows[i]), slateOf.get(rows[j])));
        return mean(xs);
      };
      const current = E.drawScreen(carte, near, pA, 6, params, L.rng(3));
      // Construit pour départager : chaque film ajouté est celui dont les cinq
      // diffèrent le plus de ceux des films déjà retenus, parmi les 20 plus proches.
      const close = near.slice(0, 20);
      const designed = [close[0]];
      while (designed.length < 6) {
        let best = null; let bestV = -1;
        for (const r of close) {
          if (designed.includes(r)) continue;
          const v = Math.min(...designed.map((d) => lost(slateOf.get(r), slateOf.get(d)))) +
            0.2 * lost(slateOf.get(r), baseFive);
          if (v > bestV) { bestV = v; best = r; }
        }
        designed.push(best);
      }
      keep.cur.push(...current.map((r) => lost(slateOf.get(r), baseFive)));
      keep.des.push(...designed.map((r) => lost(slateOf.get(r), baseFive)));
      keep.curPair.push(pairMean(current)); keep.desPair.push(pairMean(designed));
    });
    for (let i = 0; i < fives.length; i++) for (let j = i + 1; j < fives.length; j++) keep.anchorVsAnchor.push(lost(fives[i], fives[j]));
  }
}
console.log(`\nVivier personnel : deux films de départ du même écran → ${mean(keep.anchorVsAnchor).toFixed(2)} films différents sur cinq`);
console.log(`\nÉcran du second film, films changés par réponse / films différents entre deux réponses`);
console.log(`  tiré comme aujourd'hui      : ${mean(keep.cur).toFixed(2)} / ${mean(keep.curPair).toFixed(2)}`);
console.log(`  construit pour départager   : ${mean(keep.des).toFixed(2)} / ${mean(keep.desPair).toFixed(2)}`);
}

{
// Le réglage goût / envie : la part du film choisi (w) et le poids de sa fiche (η).
const SHARED = ['Interstellar', 'Heat', 'Spirited Away', 'The Intouchables', 'La La Land', 'Parasite',
  'Gone Girl', 'Inception'];
const galleries = Object.values(PROFILES).map(galleryOf);
const simTo = (a, five) => mean(five.map((r) => comparer.similarity(fiches[a], fiches[r])));
console.log('   w     η   films différents entre deux galeries   ressemblance au film choisi   deux films de départ (mixte)');
for (const [w, eta] of [[0.6, 1], [0.45, 1], [0.6, 0.5], [0.45, 0.5], [0.3, 0.5], [0.3, 0.25]]) {
  const p = {...PARAMS0, targetWeight: w, eta};
  const diff = []; const sim = [];
  for (const title of SHARED) {
    const a = carte.index.get(find(title).id);
    const fives = galleries.map((g) => {
      const {prior, cand} = eveningTools(g, [a], p);
      const pA = E.eveningFromTouches(carte, prior,
          [{kind: 'anchor', shown: [idOf(a)], chosen: idOf(a)}], vecFor, p);
      const five = E.expectedSlate(carte, cand([a]), pA, 5, p);
      sim.push(simTo(a, five));
      return five;
    });
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) diff.push(lost(fives[i], fives[j]));
  }
  // Le film de départ départage-t-il encore ? Galerie mixte, six films de départ.
  const g = galleries[4];
  const {prior, cand} = eveningTools(g, [], p);
  const screen = E.drawScreen(carte, g.loved, prior, 6, p, L.rng(11));
  const fs = screen.map((a) => E.expectedSlate(carte, cand([a]),
      E.eveningFromTouches(carte, prior, [{kind: 'anchor', shown: screen.map(idOf), chosen: idOf(a)}], vecFor, p), 5, p));
  const aa = [];
  for (let i = 0; i < 6; i++) for (let j = i + 1; j < 6; j++) aa.push(lost(fs[i], fs[j]));
  console.log(`${w.toFixed(2).padStart(5)} ${eta.toFixed(2).padStart(5)} ${mean(diff).toFixed(2).padStart(22)} ${mean(sim).toFixed(3).padStart(34)} ${mean(aa).toFixed(2).padStart(26)}`);
}
}
