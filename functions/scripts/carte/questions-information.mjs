// Combien d'information portent les questions de CinéMatch ?
//
// Banc du 13 novembre 2026. Une envie cachée (un film jamais vu, tiré selon
// le goût durable), une personne simulée qui touche le film de sa galerie le
// plus proche de cette envie, et la même mise à jour bayésienne pour toutes
// les façons de questionner : le parcours (style, film, direction) et des
// écrans choisis pour couper les films possibles en parts égales.
// Résultat : rang médian du film cherché 110 (parcours), 92 (écrans calculés,
// mêmes trois réponses), 30 (cinq réponses). Une simulation compare des
// façons de questionner ; elle ne dit rien de la satisfaction réelle.
//
// Depuis `functions/`, après `npm run build` et `build-local.mjs` :
//   node scripts/carte/questions-information.mjs carte.json /dev/null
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

import {writeFileSync} from 'node:fs';
const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const cacheDir = join(homedir(), '.cache', 'cinechill-carte');
const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const titleOf = new Map();
const detail = new Map();
const byTitle = new Map();
for (const film of carte.films) {
  const file = join(cacheDir, 'movie', `${film.id}.json`);
  if (!existsSync(file)) continue;
  const d = JSON.parse(readFileSync(file, 'utf8'));
  detail.set(film.id, d);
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

const P = {...PARAMS0, targetWeight: 0.45};
const STYLE_BONUS = 0.5;
const lost = (a, b) => a.filter((r) => !b.includes(r)).length;
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN;

// ---- La galerie de démonstration : quatorze coups de cœur, et autour de
// chacun des films connus (au moins 4 000 votes) qu'on a « vus ».
const SEEDS = ['Interstellar', 'Arrival', 'The Martian', 'La La Land', 'Before Sunrise', 'Amélie', 'Heat',
  'Parasite', 'Whiplash', 'The Intouchables', 'Spirited Away', 'Gone Girl', 'The Grand Budapest Hotel', 'Drive'];
const known = carte.films.map((f, i) => i).filter((i) => carte.films[i].voteCount >= 4000);
function knownNeighbors(row, count) {
  return known.filter((i) => i !== row)
      .map((i) => ({i, s: M.proximity(carte, row, i) + comparer.similarity(fiches[row], fiches[i])}))
      .sort((a, b) => b.s - a.s).slice(0, count).map((x) => x.i);
}
const loved = SEEDS.map(find).filter(Boolean).map((f) => carte.index.get(f.id));
const marksByRow = new Map();
for (const r of loved) marksByRow.set(r, {id: idOf(r), loved: true, disliked: false});
const sagas = new Set(loved.map((r) => carte.films[r].collection).filter((c) => c !== null));
for (const r of loved) {
  let n = 0;
  for (const x of knownNeighbors(r, 30)) {
    if (n >= 8) break;
    if (marksByRow.has(x)) continue;
    marksByRow.set(x, {id: idOf(x), loved: false, disliked: false});
    n++;
  }
}
const G = {loved, rows: [...marksByRow.keys()], marks: [...marksByRow.values()]};
const seen = new Set(G.rows);
const base = carte.films.map((f, i) => i).filter((i) => !seen.has(i) &&
  carte.films[i].providers.length > 0 && reception[i] >= 5.8 && (carte.films[i].runtime ?? 0) >= 70 &&
  !carte.films[i].keywords.includes(9716) /* stand-up comedy */);
const prior = E.eveningPrior(carte, G.marks, P);
const sim = (chosen) => chosen.length === 0 ? null : (row) =>
  chosen.reduce((s, a) => s + comparer.similarity(fiches[a], fiches[row]), 0) / chosen.length;
const cand = (chosen, rows, style) => E.prepareCandidates(carte, rows, (r) => reception[r], sim(chosen),
    style ? (r) => F.inStyle(carte.films[r].genres, style) ? STYLE_BONUS : 0 : null, P);
const tweakRows = (a, tweak) => {
  if (!tweak) return base;
  const kept = base.filter((r) => F.keepsTweak(fiches[r], fiches[a], tweak));
  return kept.length >= 8 ? kept : base;
};


// ---------------------------------------------------------------------
// Combien d'information porte chaque façon de poser les questions ?
// Une envie cachée (un film jamais vu, tiré selon le goût durable), une
// personne qui répond en touchant le film de sa galerie le plus proche de
// cette envie (avec du bruit), et la même mise à jour bayésienne pour tous.
// Seul change ce qu'on lui montre.
// ---------------------------------------------------------------------
const KD = carte.k;
const unit = (r) => { const v = E.vectorOf(carte, r); const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const CD = base; const NC = CD.length;
const UC = CD.map(unit); const UG = new Map(G.rows.map((r) => [r, unit(r)]));
const cosG = new Map(G.rows.map((r) => [r, Float64Array.from(UC, (u) => L.dot(UG.get(r), u, KD))]));
const pm = (() => { const n = Math.hypot(...prior.mean) || 1; return Array.from(prior.mean, (x) => x / n); })();
const aff = UC.map((u) => L.dot(u, pm, KD));
const am = mean(aff); const asd = Math.sqrt(mean(aff.map((x) => (x - am) ** 2)));
const prior0 = Float64Array.from(aff, (x) => Math.exp((x - am) / asd));
const norm = (w) => { let s = 0; for (const x of w) s += x; return w.map((x) => x / s); };
const sample = (w, rnd) => { let t = rnd(); for (let i = 0; i < w.length; i++) { t -= w[i]; if (t <= 0) return i; } return w.length - 1; };
const styleOf = (row) => F.STYLES.find((s) => s.genres.includes(carte.films[row].genres[0]))?.key ?? null;

function answer(options, t, kappa, rnd) {
  const u = options.map((g) => Math.exp(kappa * cosG.get(g)[t]));
  return options[sample(norm(u), rnd)];
}
function update(w, options, chosen, kappa) {
  const out = new Float64Array(NC);
  for (let c = 0; c < NC; c++) {
    let z = 0; for (const g of options) z += Math.exp(kappa * cosG.get(g)[c]);
    out[c] = w[c] * Math.exp(kappa * cosG.get(chosen)[c]) / z;
  }
  return norm(out);
}
// L'écran qui coupe le mieux : chaque film ajouté rend les parts les plus égales possible.
function splitScreen(w, pool, size) {
  const chosen = [];
  const best = new Float64Array(NC).fill(-2); const owner = new Int32Array(NC).fill(-1);
  while (chosen.length < size) {
    let pick = null; let pickH = -1;
    for (const g of pool) {
      if (chosen.includes(g)) continue;
      const cg = cosG.get(g); const mass = new Float64Array(chosen.length + 1);
      for (let c = 0; c < NC; c++) mass[cg[c] > best[c] ? chosen.length : owner[c] < 0 ? chosen.length : owner[c]] += w[c];
      let h = 0; for (const m of mass) if (m > 0) h -= m * Math.log(m);
      if (chosen.length === 0) { h = 0; for (let c = 0; c < NC; c++) h += w[c] * cg[c]; }
      if (h > pickH) { pickH = h; pick = g; }
    }
    const cg = cosG.get(pick);
    for (let c = 0; c < NC; c++) if (cg[c] > best[c]) { best[c] = cg[c]; owner[c] = chosen.length; }
    chosen.push(pick);
  }
  return chosen;
}
const styleRows = new Map(F.STYLES.map((s) => [s.key, G.rows.filter((r) => F.inStyle(carte.films[r].genres, s.key))]));
const startersOf = (rows) => [...rows.filter((r) => G.loved.includes(r)), ...rows.filter((r) => !G.loved.includes(r)).sort((a, b) => carte.films[b].voteCount - carte.films[a].voteCount)].slice(0, 6);

function evening(strategy, t, kappa, rnd) {
  let w = norm(Float64Array.from(prior0)); const hist = [];
  const tRow = CD[t];
  const score = () => { const order = Array.from(w.keys()).sort((a, b) => w[b] - w[a]); const rank = order.indexOf(t) + 1;
    return {rank, sim: mean(order.slice(0, 5).map((c) => L.dot(UC[c], UC[t], KD)))}; };
  // 1. L'envie : le style du film cherché, s'il a six films en galerie ; il compte double.
  let style = styleOf(tRow);
  if (!style || (styleRows.get(style)?.length ?? 0) < 6) style = [...styleRows].sort((a, b) => b[1].length - a[1].length)[0][0];
  w = norm(w.map((x, c) => x * (F.inStyle(carte.films[CD[c]].genres, style) ? 2 : 1)));
  hist.push(score());
  const pool = styleRows.get(style);
  if (strategy === 'parcours') {
    const s1 = startersOf(pool); const a = answer(s1, t, kappa, rnd); w = update(w, s1, a, kappa); hist.push(score());
    const near = G.rows.filter((r) => r !== a).map((r) => ({r, s: L.dot(UG.get(r), UG.get(a), KD)})).sort((x, y) => y.s - x.s).slice(0, 6).map((x) => x.r);
    const s2 = [...near, a]; const b = answer(s2, t, kappa, rnd); w = update(w, s2, b, kappa); hist.push(score());
  } else {
    const steps = strategy === 'coupe5' ? 4 : 2;
    for (let q = 0; q < steps; q++) {
      const from = q === 0 ? pool : G.rows;
      const s = splitScreen(w, from, strategy === 'paires' ? 2 : 6);
      const a = answer(s, t, kappa, rnd); w = update(w, s, a, kappa); hist.push(score());
    }
  }
  return hist;
}
for (const kappa of [16, 8]) {
  // Justesse des réponses : la personne touche-t-elle vraiment le plus proche ?
  const rnd0 = L.rng(3); let right = 0; const NT = 300;
  for (let i = 0; i < NT; i++) { const t = sample(norm(Float64Array.from(prior0)), rnd0); const s = startersOf(G.rows.slice(i % 60, i % 60 + 30)); const a = answer(s, t, kappa, rnd0);
    if (a === [...s].sort((x, y) => cosG.get(y)[t] - cosG.get(x)[t])[0]) right++; }
  console.log(`\n=== réponses justes ${(100 * right / NT).toFixed(0)} % du temps (κ = ${kappa}), ${NC} films candidats, 400 soirées`);
  console.log('                                      étape   rang médian du film cherché   dans les 5   dans les 20   proximité des 5 au film cherché');
  for (const [name, label] of [['parcours', 'parcours validé (style, film, direction)'], ['coupe3', 'écrans qui coupent (style + 2 écrans)'], ['coupe5', 'écrans qui coupent (style + 4 écrans)']]) {
    const rnd = L.rng(11); const runs = [];
    for (let i = 0; i < 400; i++) runs.push(evening(name, sample(norm(Float64Array.from(prior0)), rnd), kappa, rnd));
    const steps = runs[0].length;
    for (let q = 0; q < steps; q++) {
      const ranks = runs.map((r) => r[q].rank).sort((a, b) => a - b);
      console.log(`${(q === 0 ? label : '').padEnd(42)} ${q + 1}  ${String(ranks[200]).padStart(18)} ${(100 * ranks.filter((x) => x <= 5).length / 400).toFixed(0).padStart(18)} % ${(100 * ranks.filter((x) => x <= 20).length / 400).toFixed(0).padStart(10)} % ${mean(runs.map((r) => r[q].sim)).toFixed(3).padStart(18)}`);
    }
  }
}
