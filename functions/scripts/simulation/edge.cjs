'use strict';
require('./paths.cjs');
const W = require('./world.cjs');
const P = require('./personas.cjs');
const s = (x = {}) => ({
  company: 'alone',
  duration: 'any',
  platformIds: ['8'],
  watchRegion: 'FR',
  ...x,
});
const big = [...W.carte.films].sort((a, b) => b.voteCount - a.voteCount);
const tv = [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count);
const nofiche = big.filter((f) => !W.pack.has(f.id));
const off = [...W.movies.values()].filter((m) => !W.carte.index.has(m.id));
const tvno = tv.filter((t) => !W.seriesPack.has(t.id));
console.log(
  'films sans fiche',
  nofiche.length,
  '| hors carte en cache',
  off.length,
  '| séries sans fiche',
  tvno.length,
);
const base = {
  seen: big.slice(0, 80).map((f) => f.id),
  loved: big.slice(0, 10).map((f) => f.id),
  series: tv.slice(0, 15).map((t) => t.id),
  lovedSeries: tv.slice(0, 5).map((t) => t.id),
  platforms: [8],
};
const A = big[120].id,
  T = tv[40].id;
const res = [];
const T2 = (f, id) => (f === 'series' ? W.tv.get(id)?.name : W.movies.get(id)?.title);
const t = async (n, u, b, want) => {
  W.user('x', u);
  let r;
  try {
    r = await W.picks('x', b);
  } catch (e) {
    r = {status: 'EXC ' + e.message};
  }
  const f = r.body?.films ?? [];
  const ok = want ? want(r, f) : r.status === 200 && f.length === 5;
  console.log(
    ok ? 'ok ' : '!! ',
    n.padEnd(58),
    r.status,
    f.length,
    r.body?.error ?? '',
    r.body?.widened ? JSON.stringify(r.body.widened) : '',
    ok ? '' : f.map((x) => x.title).join(' · '),
  );
};
(async () => {
  for (const [f, a] of [
    ['film', A],
    ['series', T],
  ]) {
    const k = (b = {}, x = {}) => ({format: f, anchorId: a, situation: s(x), ...b});
    const L = {mode: 'like'};
    console.log('\n' + f, T2(f, a));
    await t('galerie vide, comme', {}, k(L));
    await t('galerie vide, guidé', {}, k());
    await t('galerie vide, style seul', {}, k({anchorId: null, style: 'comedy'}));
    await t('galerie vide, rien du tout', {}, k({anchorId: null}));
    await t('tout est un coup de cœur', {...base, loved: base.seen, lovedSeries: base.series}, k());
    await t('aucun coup de cœur', {...base, loved: [], lovedSeries: []}, k());
    await t('tout est « pas aimé »', {...base, loved: [], disliked: base.seen}, k());
    await t(
      'galerie énorme (3000 films, 1500 séries), comme',
      {seen: big.slice(0, 3000).map((x) => x.id), series: tv.slice(0, 1500).map((x) => x.id)},
      k(L),
    );
    await t(
      'galerie énorme, guidé',
      {
        seen: big.slice(0, 3000).map((x) => x.id),
        loved: big.slice(0, 300).map((x) => x.id),
        series: tv.slice(0, 1500).map((x) => x.id),
        lovedSeries: tv.slice(0, 100).map((x) => x.id),
      },
      k(),
    );
    await t('titre inconnu de TMDB, comme', base, k({...L, anchorId: 999999999}));
    await t('titre inconnu de TMDB, guidé', base, k({anchorId: 999999999}));
    const nf =
      f === 'film' ? nofiche.slice(0, 3).map((x) => x.id) : tvno.slice(0, 3).map((x) => x.id);
    for (const id of nf) {
      await t('sans étiquettes, comme : ' + T2(f, id), base, k({...L, anchorId: id}));
      await t('sans étiquettes, guidé : ' + T2(f, id), base, k({anchorId: id}));
    }
    if (f === 'film')
      for (const m of off.slice(0, 3)) {
        await t('hors carte, comme : ' + m.title, base, k({...L, anchorId: m.id}));
        await t('hors carte, guidé : ' + m.title, base, k({anchorId: m.id}));
      }
    for (const facets of [
      ['bidon'],
      ['situation|nexistepas'],
      [null, 3, {}],
      'situation|braquage',
      Array(50).fill('theme|amitié'),
      [
        'lieu|paris',
        'ambiance|noirceur',
        'ambiance|bonne humeur',
        'theme|amitié',
        'forme|huis clos',
        'situation|braquage',
        'epoque|futur proche',
      ],
    ])
      await t('réponses ' + JSON.stringify(facets).slice(0, 40), base, k({...L, facets}));
    await t('plateforme inexistante', base, k(L, {platformIds: ['99999']}));
    await t('plateforme retirée (Pathé Home)', base, k(L, {platformIds: ['2601']}));
    await t('Arte + court', base, k(L, {platformIds: ['234'], duration: 'short'}));
    await t(
      'Apple + court + famille',
      base,
      k(L, {platformIds: ['350'], duration: 'short', company: 'family'}),
    );
    await t(
      'Apple + court + famille, guidé',
      base,
      k({}, {platformIds: ['350'], duration: 'short', company: 'family'}),
    );
    await t('Molotov seul, guidé', base, k({}, {platformIds: ['1967']}));
    await t(
      'HBO + long + famille, guidé',
      base,
      k({}, {platformIds: ['1899'], duration: 'long', company: 'family'}),
    );
    await t('situation absente', base, {format: f, anchorId: a, mode: 'like'});
    await t('pays US, Netflix', base, k(L, {watchRegion: 'US'}), (r) => r.status < 500);
    await t('second titre = premier', base, k({secondId: a}));
    await t('retouche bidon', base, k({tweak: 'zzz'}));
    await t('anchorId négatif', base, k({anchorId: -5}));
    await t('format inconnu', base, {...k(L), format: 'zzz', anchorId: A});
    await t(
      'remplacer 5 refusés',
      base,
      k({
        ...L,
        replace: {
          keepIds: [],
          seenIds: [],
          refusedIds: (f === 'film' ? big : tv).slice(200, 205).map((x) => x.id),
        },
      }),
    );
    await t('location seule', base, k(L, {platformIds: [], includeRent: true}));
    await t('Netflix + location', base, k(L, {includeRent: true}));
    await t('Netflix + location, guidé', base, k({}, {includeRent: true}));
    for (const g of [99, 10770]) {
      const id =
        f === 'film'
          ? big.find((x) => x.genres.includes(g))?.id
          : tv.find((x) => x.d.genres.some((y) => y.id === g))?.id;
      if (id) await t('départ genre rare ' + g + ' : ' + T2(f, id), base, k({...L, anchorId: id}));
    }
  }
  console.log(W.logs);
  process.exit(0);
})();
