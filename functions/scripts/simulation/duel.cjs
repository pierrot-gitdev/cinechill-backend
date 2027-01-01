// duel.cjs <film|series> <tag> : même demande, servie par les deux fonctions, jugée ensemble à l'aveugle.
'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, I, P, rows} = A;
const Pz = require('./personas.cjs');
const {rng, shuffle, pick} = Pz;
const fs = require('fs');
const r = rng(4242);
const [, , f, tag] = process.argv;
const name = (id) => {
  const i = I(f, id);
  const m = f === 'film' ? W.movies.get(id).oo : W.tv.get(id).on;
  return i.t + (m && m !== i.t ? ` [${m}]` : '') + ` (${i.y})`;
};
const TW = {
  recent: 'en plus récent',
  lesser: 'en moins connu',
  lighter: 'en plus léger',
  darker: 'en plus sombre',
};
const pop =
  f === 'film'
    ? [...W.carte.films]
        .sort((a, b) => b.voteCount - a.voteCount)
        .slice(0, 4000)
        .map((x) => x.id)
    : [...W.tv.values()]
        .sort((a, b) => b.d.vote_count - a.d.vote_count)
        .slice(0, 1200)
        .map((x) => x.id);
(async () => {
  const out = [];
  const used = new Set();
  const plan =
    f === 'series'
      ? [
          ['nu', 70],
          ['second', 50],
          ['retouche', 30],
        ]
      : [
          ['reponse', 90],
          ['nu', 50],
          ['retouche', 40],
        ];
  for (const [strate, want] of plan) {
    let n = 0;
    for (let p = 0; n < want && p < 4000; p++) {
      const pe = Pz.build(W, p * 7 + 3);
      const lv = f === 'film' ? pe.loved : pe.lovedSeries;
      const mine = (lv ?? []).filter((id) => P(f).has(id) && !used.has(id));
      if (mine.length < 2) continue;
      const a = pick(r, mine.slice(0, 40));
      const s = {
        company: 'alone',
        duration: 'any',
        platformIds: (pe.platforms.length ? pe.platforms : [8, 119]).map(String),
        watchRegion: 'FR',
      };
      const b = {format: f, anchorId: a, situation: s, eveningId: 'd' + p};
      const u = 'd' + p;
      W.user(u, pe);
      const near = await W.starters(u, {format: f, nearId: a, eveningId: 'd' + p});
      let second = null,
        tw = null,
        fa = null;
      if (strate === 'reponse') {
        const k = (near.body.facets ?? []).map((x) => x.key);
        if (!k.length) continue;
        fa = pick(r, k);
      }
      if (strate === 'second') {
        const c = (near.body.films ?? []).map((x) => x.id).filter((x) => x !== a);
        if (!c.length) continue;
        second = c[0];
      }
      if (strate === 'retouche') {
        const t = near.body.tweaks ?? [];
        if (!t.length) continue;
        tw = pick(r, t);
      }
      const body = {
        ...b,
        ...(fa ? {facets: [fa]} : {}),
        ...(second ? {secondId: second} : {}),
        ...(tw ? {tweak: tw} : {}),
      };
      const serve = async (engines, extra = {}) => {
        const v = u + engines + (extra.mode ?? '');
        W.user(v, pe);
        W.put('config/cinematch', {engines});
        W.advance(11 * 60e3);
        const q = await W.picks(v, {...body, ...extra});
        return q.body.widened ? [] : (q.body.films ?? []).map((x) => x.id);
      };
      const B4 = await serve('interleaved'),
        Q = await serve('carte'),
        L = await serve('carte', {mode: 'like'});
      if (B4.length < 5 || Q.length < 5 || L.length < 5) continue;
      const seen = new Set([...(f === 'film' ? pe.seen : pe.series), a, second]);
      const pl = new Set(s.platformIds.map(Number));
      const ok = (id) => {
        const i = I(f, id);
        return i && !seen.has(id) && i.prov.some((x) => pl.has(x));
      };
      const rec = (f === 'film' ? W.movies : W.tv).get(a).rec.filter(ok).slice(0, 2);
      let h,
        t = 0;
      do h = pick(r, pop);
      while (t++ < 5000 && !(ok(h) && I(f, h).g[0] === I(f, a).g[0]));
      const all = [...new Set([...B4, ...Q, ...L, ...rec, h])];
      used.add(a);
      n++;
      out.push({
        f,
        fa,
        k: strate,
        a,
        second,
        tw,
        loved: lv.slice(0, 6),
        items: shuffle(
          r,
          all.map((id) => ({
            id,
            src: [
              B4.includes(id) && 'avant',
              Q.includes(id) && 'apres',
              L.includes(id) && 'like',
              rec.includes(id) && 'tmdb',
              h === id && 'hasard',
            ].filter(Boolean),
          })),
        ),
      });
    }
  }
  const sh = shuffle(r, out);
  const B = 12;
  for (let i = 0; i < sh.length; i += B) {
    const part = sh.slice(i, i + B);
    const txt = part
      .map(
        (e, j) =>
          `### ${j + 1}. ${f === 'film' ? 'FILM' : 'SÉRIE'} de départ : ${name(e.a)}${e.fa ? `\nCe que la personne veut retrouver : ${A.facetText(e.fa)?.fr}` : ''}${e.second ? `\nElle a aussi choisi, pour préciser : ${name(e.second)}` : ''}${e.tw ? `\nElle veut la même chose ${TW[e.tw]}` : ''}\n${e.items.map((x, k) => `${String.fromCharCode(97 + k)}) ${name(x.id)}`).join('\n')}`,
      )
      .join('\n\n');
    fs.writeFileSync(
      `judge/${tag}-${String(i / B).padStart(2, '0')}.json`,
      JSON.stringify({part, txt}),
    );
  }
  const sm = out.map(
    (e) => e.items.filter((i) => i.src.includes('avant') && i.src.includes('apres')).length,
  );
  console.log(
    out.length,
    'duels ; titres communs avant et après en moyenne',
    A.mean(sm).toFixed(2),
    'sur 5',
  );
  process.exit(0);
})();
