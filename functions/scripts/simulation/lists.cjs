// Titres attendus (listes écrites avant tout calcul) retrouvés par le vrai serveur, pour les deux fonctions.
'use strict';
require('./paths.cjs');
const W = require('./world.cjs');
const fs = require('fs');
const P = require('./personas.cjs');
const d = __dirname + '/../carte/';
const J = (f) => JSON.parse(fs.readFileSync(d + f, 'utf8')).anchors;
const nz = (t) =>
  String(t ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const by = new Map();
for (const m of W.movies.values())
  if (W.carte.index.has(m.id))
    for (const t of new Set([m.ot, m.oo, m.title].map(nz))) {
      if (!by.has(t)) by.set(t, []);
      by.get(t).push(m);
    }
const rf = ([t, y]) =>
  (by.get(nz(t)) ?? [])
    .filter((m) => Math.abs(+(m.rd ?? '').slice(0, 4) - y) <= 1)
    .sort((a, b) => b.vc - a.vc)[0]?.id;
const bt = new Map();
for (const t of [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count))
  for (const x of new Set([t.en, t.on, t.name].map(nz))) if (!bt.has(x)) bt.set(x, t.id);
const rt = (t) => bt.get(nz(t));
const own = J('like-lists.json').filter((a) => !a.absent);
const film = [
  ...own,
  ...J('reference-lists.json').filter((a) => !own.some((b) => b.title === a.title)),
]
  .map((a) => ({
    t: a.title,
    id: rf([a.title, a.year]),
    good: new Set(a.good.map(rf).filter(Boolean)),
  }))
  .filter((a) => a.id);
const ser = J('series-lists.json')
  .map((a) => ({t: a.title, id: rt(a.title), good: new Set(a.good.map(rt).filter(Boolean))}))
  .filter((a) => a.id);
const mean = (x) => x.reduce((a, b) => a + b, 0) / x.length;
const s = (pl = []) => ({company: 'alone', duration: 'any', platformIds: pl, watchRegion: 'FR'});
(async () => {
  for (const [fmt, L] of [
    ['film', film],
    ['series', ser],
  ]) {
    const res = {};
    const add = (k, v) => (res[k] ??= []).push(v);
    const rows = [];
    for (const a of L) {
      W.user('v', {});
      const hit = (ids) => ids.filter((i) => a.good.has(i)).length;
      const go = async (u, b) => {
        const r = await W.picks(u, {format: fmt, anchorId: a.id, situation: s(), ...b});
        for (const k of [...W.docs.keys()]) if (/History\/|evenings/i.test(k)) W.del(k);
        return (r.body.films ?? []).map((x) => x.id);
      };
      const q = await W.starters('v', {format: fmt, nearId: a.id, mode: 'like', situation: s()});
      const k = (q.body.facets ?? []).map((x) => x.key);
      const l = await go('v', {mode: 'like'});
      add('comme, sans réponse', hit(l));
      rows.push([
        a.t,
        hit(l),
        a.good.size,
        l.map(
          (i) =>
            (a.good.has(i) ? '*' : '') +
            (W.movies.get(i) && fmt === 'film' ? W.movies.get(i).title : W.tv.get(i).name),
        ),
      ]);
      const one = [];
      for (const x of k) one.push(hit(await go('v', {mode: 'like', facets: [x]})));
      if (one.length) {
        add('comme, 1 réponse (moyenne)', mean(one));
        add('comme, 1 réponse (1re proposée)', one[0]);
        add('comme, 1 réponse (la meilleure)', Math.max(...one));
        add('comme, toutes les réponses', hit(await go('v', {mode: 'like', facets: k})));
        if (k.length > 1)
          add('comme, 2 premières', hit(await go('v', {mode: 'like', facets: k.slice(0, 2)})));
      }
      for (const n of [4, 5, 7, 10]) {
        const pe = P.build(W, n);
        pe.seen = pe.seen.filter((i) => !a.good.has(i));
        pe.loved = pe.loved.filter((i) => !a.good.has(i));
        pe.disliked = [];
        pe.series = pe.series.filter((i) => !a.good.has(i));
        pe.lovedSeries = pe.lovedSeries.filter((i) => !a.good.has(i));
        W.user('g' + n, pe);
        add('guidé, sans réponse', hit(await go('g' + n, {})));
        const nr = await W.starters('g' + n, {format: fmt, nearId: a.id, eveningId: 'z' + n});
        const o = (nr.body.facets ?? []).map((x) => x.key);
        if (o.length) add('guidé, 1re réponse', hit(await go('g' + n, {facets: [o[0]]})));
      }
      const pool =
        fmt === 'film'
          ? [...W.movies.values()]
              .filter((m) => m.g.some((g) => W.movies.get(a.id).g.includes(g)))
              .sort((x, y) => y.vc - x.vc)
              .slice(0, 1000)
              .map((m) => m.id)
          : [...W.tv.values()]
              .filter((t) =>
                t.d.genres.some((g) => W.tv.get(a.id).d.genres.some((h) => h.id === g.id)),
              )
              .sort((x, y) => y.d.vote_count - x.d.vote_count)
              .slice(0, 400)
              .map((t) => t.id);
      const r = P.rng(a.id);
      add(
        'hasard, même genre et connu',
        mean(Array.from({length: 200}, () => hit(Array.from({length: 5}, () => P.pick(r, pool))))),
      );
    }
    console.log(
      '\n' + fmt,
      L.length,
      'départs,',
      L.reduce((n, a) => n + a.good.size, 0),
      'attendus',
    );
    for (const k in res) console.log('  ' + k.padEnd(36), mean(res[k]).toFixed(2));
    rows.sort((a, b) => a[1] - b[1]);
    for (const x of rows) console.log('   ', x[0], x[1] + '/5', x[3].join(' · '));
  }
  process.exit(0);
})();
