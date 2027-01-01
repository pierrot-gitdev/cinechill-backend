// Prépare le jugement à l'aveugle de plusieurs listes servies par serve.cjs.
//   SIM_DISTANT=1 ne garde que les demandes dont la première liste est annoncée loin du départ.
//   node compare.cjs <tag> <demandes> <nom> <nom>…   puis judge-run.mjs et compare-read.py
'use strict';
require('./paths.cjs');
const {W, I, facetText, mean, fs} = require('./ana.cjs');
const {rng, shuffle, pick} = require('./personas.cjs');

const FORMAT = process.env.SIM_FORMAT === 'series' ? 'series' : 'film';
const KIND = FORMAT === 'film' ? 'film' : 'série';
const [, , tag, count, ...names] = process.argv;
const random = rng(777);
const lists = names.map(
  (name) =>
    new Map(JSON.parse(fs.readFileSync(`out/served-${name}.json`, 'utf8')).map((e) => [e.p, e])),
);
const title = (id) => {
  const original = FORMAT === 'film' ? W.movies.get(id).oo : W.tv.get(id).on;
  const film = I(FORMAT, id);
  return `${film.t}${original && original !== film.t ? ` [${original}]` : ''} (${film.y})`;
};
const TWEAKS = {
  lighter: 'un titre plus léger que celui de départ',
  darker: 'un titre plus sombre que celui de départ',
  recent: 'un titre plus récent que celui de départ',
  lesser: 'un titre moins connu que celui de départ',
};
const all = FORMAT === 'film' ? W.carte.films.map((film) => film.id) : [...W.tv.keys()];
const popular = all
  .sort((a, b) => I(FORMAT, b).vc - I(FORMAT, a).vc)
  .slice(0, FORMAT === 'film' ? 4000 : 1500);

// Une demande n'est comparable que si toutes les versions ont reçu la même.
const same = [...lists[0].values()].filter(
  (e) =>
    (!process.env.SIM_DISTANT || e.distant) &&
    lists.every((list) => {
      const other = list.get(e.p);
      return (
        other &&
        other.anchorId === e.anchorId &&
        !other.widened &&
        other.ids.length === 5 &&
        String(other.facets) === String(e.facets) &&
        other.tweak === e.tweak
      );
    }),
);
const events = shuffle(random, same)
  .slice(0, Number(count))
  .map((e) => {
    const servedBy = lists.map((list) => list.get(e.p).ids);
    // Un film au hasard du même genre, ou de n'importe quel genre quand aucun
    // film connu n'a celui du départ.
    const others = popular.filter((id) => id !== e.anchorId && !servedBy.flat().includes(id));
    const alike = others.filter((id) => I(FORMAT, id).g[0] === I(FORMAT, e.anchorId).g[0]);
    const stray = pick(random, alike.length > 0 ? alike : others);
    const ids = [...new Set([...servedBy.flat(), stray])];
    return {
      ...e,
      items: shuffle(
        random,
        ids.map((id) => ({
          id,
          src: [
            ...names.filter((_, i) => servedBy[i].includes(id)),
            ...(id === stray ? ['hasard'] : []),
          ],
        })),
      ),
    };
  });
const BATCH = 10;
for (let i = 0; i < events.length; i += BATCH) {
  const part = events.slice(i, i + BATCH);
  const txt = part
    .map((e, j) =>
      [
        `### ${j + 1}. ${KIND.toUpperCase()} de départ : ${title(e.anchorId)}`,
        ...(e.loved
          ? [
              `Ses autres coups de cœur : ${shuffle(rng(e.p), e.loved).slice(0, 8).map(title).join(' ; ')}`,
              'Note la parenté avec le titre de départ. Envie : un titre qui va aussi bien avec ses autres coups de cœur',
            ]
          : e.facets.length === 0 && !e.tweak
            ? []
            : [
                `Ce que la personne veut retrouver : ${[...e.facets.map((f) => facetText(f)?.fr), ...(e.tweak ? [TWEAKS[e.tweak]] : [])].join(' ; ')}`,
              ]),
        ...e.items.map((item, k) => `${String.fromCharCode(97 + k)}) ${title(item.id)}`),
      ].join('\n'),
    )
    .join('\n\n');
  fs.writeFileSync(
    `judge/${tag}-${String(i / BATCH).padStart(2, '0')}.json`,
    JSON.stringify({names, part, txt}),
  );
}
console.log(
  `${events.length} demandes sur ${same.length} comparables,`,
  `${Math.max(...events.map((e) => e.items.length))} titres au plus,`,
  `communs avec ${names[0]} :`,
  names
    .slice(1)
    .map(
      (name) =>
        `${name} ${mean(
          events.map(
            (e) => e.items.filter((i) => i.src.includes(names[0]) && i.src.includes(name)).length,
          ),
        ).toFixed(1)}`,
    )
    .join(', '),
);
process.exit(0);
