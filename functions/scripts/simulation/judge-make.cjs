// Échantillon à juger à l'aveugle : les cinq servis, deux titres au hasard du même genre, deux conseils de TMDB, mélangés.
'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, I, P, facetText, rows} = A;
const {rng, shuffle, pick} = require('./personas.cjs');
const fs = require('fs');
const r = rng(2027);
// Parts de départs très connus, connus, peu connus.
const SHARES = (process.argv[4] ?? '.5,.33,.17').split(',').map(Number);
const plan = [
  ['likeFilm', 'film', 'like', 0, 110],
  ['likeFilm', 'film', 'like', 1, 80],
  ['likeFilm', 'film', 'like', 2, 60],
  ['likeSerie', 'series', 'like', 0, 80],
  ['likeSerie', 'series', 'like', 1, 60],
  ['likeSerie', 'series', 'like', 2, 40],
  ['questFilm', 'film', 'quest', 0, 20],
  ['questFilm', 'film', 'quest', 1, 80],
  ['questFilm', 'film', 'quest', 2, 40],
  ['questSerie', 'series', 'quest', 0, 110],
];
const rk = {
  film: new Map(
    [...W.carte.films].sort((a, b) => b.voteCount - a.voteCount).map((f, i) => [f.id, i]),
  ),
  series: new Map(
    [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count).map((t, i) => [t.id, i]),
  ),
};
const lists = {
  film: [...rk.film.keys()].slice(0, 5000),
  series: [...rk.series.keys()].slice(0, 1500),
};
const only = process.argv[2].split(',');
const out = [];
for (const [c, f, k, na, want] of plan) {
  if (!only.includes(c)) continue;
  const seen = new Set();
  const buckets = [[], [], []];
  for (const o of rows(c)) {
    if (!o.a || o.f.length !== na || o.s.length < 5 || o.w || o.c === 'family') continue;
    if (r() > 0.35) continue;
    const x = rk[f].get(o.a);
    const b = f === 'film' ? (x < 600 ? 0 : x < 3000 ? 1 : 2) : x < 200 ? 0 : x < 800 ? 1 : 2;
    if (buckets[b].length < 4000) buckets[b].push(o);
  }
  SHARES.forEach((sh, b) => {
    let n = 0;
    for (const o of shuffle(r, buckets[b])) {
      if (n >= Math.round(want * sh)) break;
      if (seen.has(o.a)) continue;
      const ai = I(f, o.a);
      const pl = new Set(o.pl.map(Number));
      const ok = (id) => {
        const i = I(f, id);
        return (
          i && id !== o.a && !o.s.includes(id) && (pl.size === 0 || i.prov.some((p) => pl.has(p)))
        );
      };
      const hz = [];
      let t = 0;
      while (hz.length < 2 && t++ < 4000) {
        const id = pick(r, lists[f]);
        const i = I(f, id);
        if (ok(id) && !hz.includes(id) && i.g[0] === ai.g[0]) hz.push(id);
      }
      const rec = (f === 'film' ? W.movies : W.tv)
        .get(o.a)
        .rec.filter((id) => ok(id) && rk[f].has(id) && !hz.includes(id))
        .slice(0, 2);
      if (hz.length < 2) continue;
      seen.add(o.a);
      n++;
      const items = shuffle(r, [
        ...o.s.map((id, i) => ({id, src: 'servi', rang: i + 1})),
        ...hz.map((id) => ({id, src: 'hasard'})),
        ...rec.map((id) => ({id, src: 'tmdb'})),
      ]);
      out.push({
        c,
        f,
        k,
        na,
        b,
        a: o.a,
        pl: o.pl,
        fk: o.f,
        rep: o.f.map((x) => facetText(x)?.fr),
        items,
      });
    }
  });
}
const name = (f, id) => {
  const i = I(f, id);
  const m = f === 'film' ? W.movies.get(id).oo : W.tv.get(id).on;
  return i.t + (m && m !== i.t ? ` [${m}]` : '') + ` (${i.y})`;
};
const sh = shuffle(r, out);
const tag = process.argv[3];
const B = 16;
for (let i = 0; i < sh.length; i += B) {
  const part = sh.slice(i, i + B);
  const txt = part
    .map(
      (e, j) =>
        `### ${j + 1}. ${e.f === 'film' ? 'FILM' : 'SÉRIE'} de départ : ${name(e.f, e.a)}${e.rep.length ? `\nCe que la personne veut retrouver : ${e.rep.join(' ; ')}` : ''}\n${e.items.map((x, k) => `${String.fromCharCode(97 + k)}) ${name(e.f, x.id)}`).join('\n')}`,
    )
    .join('\n\n');
  fs.writeFileSync(
    `judge/${tag}-${String(i / B).padStart(2, '0')}.json`,
    JSON.stringify({part, txt}),
  );
}
console.log(sh.length, 'soirées', Math.ceil(sh.length / B), 'lots');
process.exit(0);
