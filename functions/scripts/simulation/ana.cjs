'use strict';
const {LIB} = require('./paths.cjs');
const fs = require('fs');
const W = require('./world.cjs');
const {Q, F} = W;
const {facetText} = require(LIB + '/cinematch/facet-labels.js');
const mean = (x) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : NaN);
const q = (x, p) => {
  x = [...x].sort((a, b) => a - b);
  return x[Math.floor(p * (x.length - 1))];
};
const pc = (x) => (100 * mean(x.map(Number))).toFixed(1) + ' %';
const rows = function* (c) {
  for (const f of fs
    .readdirSync('out')
    .filter((f) => f.startsWith(c + '-') && f.endsWith('.jsonl')))
    for (const l of fs.readFileSync('out/' + f, 'utf8').split('\n')) if (l) yield JSON.parse(l);
};
const P = (f) => (f === 'film' ? W.pack : W.seriesPack);
const idx = {
  film: new Q.FacetIndex([...W.pack.values()]),
  series: new Q.FacetIndex([...W.seriesPack.values()]),
};
const info = {
  film: (id) => {
    const m = W.movies.get(id);
    return (
      m && {
        t: m.title,
        g: m.g,
        rt: m.rt,
        vc: m.vc,
        va: m.va,
        y: +(m.rd ?? '').slice(0, 4) || null,
        lang: m.lang,
        prov: W.incl(m.fr),
        rent: (m.fr?.rent ?? []).length > 0,
        col: m.col,
        cert: cert(m.rel),
      }
    );
  },
  series: (id) => {
    const t = W.tv.get(id);
    if (!t) return;
    const d = t.d;
    return {
      t: t.name,
      g: W.V.normalizeTvGenres(d.genres),
      rt: d.episode_run_time?.[0] ?? d.last_episode_to_air?.runtime ?? null,
      vc: d.vote_count,
      va: d.vote_average,
      y: +(d.first_air_date ?? '').slice(0, 4) || null,
      lang: d.original_language,
      prov: W.incl(t.fr),
      col: null,
      st: d.status,
      ns: d.number_of_seasons,
      ne: d.number_of_episodes,
      cert: t.cr?.results?.find((x) => x.iso_3166_1 === 'FR')?.rating ?? null,
    };
  },
};
function cert(rel) {
  for (const c of ['FR', 'US']) {
    const e = rel?.results?.find((r) => r.iso_3166_1 === c);
    for (const x of e?.release_dates ?? [])
      if ((x.certification ?? '').trim()) return x.certification.trim();
  }
  return null;
}
const memo = {film: new Map(), series: new Map()};
const I = (f, id) => {
  if (!memo[f].has(id)) memo[f].set(id, info[f](id));
  return memo[f].get(id);
};
const dark = (f) => (f ? f.mesures.noirceur + f.mesures.tension + f.mesures.violence : null);
const gap = (a, b) =>
  a && b ? Q.MEASURES.reduce((s, k) => s + Math.abs(a.mesures[k] - b.mesures[k]), 0) / 10 : null;
module.exports = {W, Q, F, mean, q, pc, rows, P, I, dark, gap, facetText, idx, fs};
