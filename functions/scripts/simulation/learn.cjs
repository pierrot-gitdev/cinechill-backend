// Apprend la ressemblance de `src/carte/likeness.ts` (films) ou de
// `src/cinematch/series-table.ts` (SIM_FORMAT=series) sur les verdicts de judge-run.mjs.
//   node learn.cjs cn dn cr dr …   (les étiquettes de compare.cjs à lire)
// Écrit les films de départ appris dans out/learned-anchors.json : les écarter
// ensuite avec SIM_SKIP, pour mesurer la formule sur des départs neufs.
'use strict';
const {LIB} = require('./paths.cjs');
const {W, Q, F, P, idx, mean, fs} = require('./ana.cjs');

const tags = process.argv.slice(2);
const {carte} = W;
const isFilm = process.env.SIM_FORMAT !== 'series';
const pack = P(isFilm ? 'film' : 'series');
const stories = carte.films.map((film) =>
  W.C.storyFiche({
    ...film,
    decade: film.year ? Math.floor(film.year / 10) * 10 : null,
  }),
);
const rarity = F.buildRarity(stories);
const story = new F.FicheComparer(rarity, F.STORY_WEIGHTS);
const keywords = new F.FicheComparer(rarity, F.KEYWORD_WEIGHTS);
const norm = (row) => Math.hypot(...carte.vectors.slice(row * carte.k, (row + 1) * carte.k)) || 1;
const cosine = (a, b) => {
  let sum = 0;
  for (let i = 0; i < carte.k; i++)
    sum += carte.vectors[a * carte.k + i] * carte.vectors[b * carte.k + i];
  return sum / norm(a) / norm(b);
};

const T = require(`${LIB}/cinematch/series-table.js`);
const NAMES = isFilm
  ? ['labels', 'gap', 'carte', 'story', 'keywords', 'years', 'votes', 'rating']
  : T.SIGNALS;
const table = new T.SeriesTable(T.decodeSeriesRows(W.read('seriesTable/current').data));
const seriesFrom = new Map();
function seriesSignals(from, to) {
  if (!seriesFrom.has(from)) seriesFrom.set(from, table.signalsTo(from, pack));
  const found = seriesFrom.get(from)?.(to);
  return found ? NAMES.map((name) => found[name]) : null;
}
function filmSignals(from, to) {
  const [a, b] = [from, to].map((id) => carte.index.get(id));
  const [x, y] = [from, to].map((id) => pack.get(id));
  if (a === undefined || b === undefined || !x || !y) return null;
  const portrait = Q.portraitOf([{fiche: x, weight: 1}]);
  const [fa, fb] = [carte.films[a], carte.films[b]];
  return [
    Q.labelLikeness(portrait, y, idx.film),
    -Q.measureGap(portrait, y),
    cosine(a, b),
    story.similarity(stories[a], stories[b]),
    keywords.similarity(stories[a], stories[b]),
    -Math.min(40, Math.abs((fa.year ?? 2000) - (fb.year ?? 2000))) / 10,
    Math.log10(Math.max(10, Math.min(20000, fb.voteCount))),
    fb.voteAverage,
  ];
}

// Une ligne par paire, la note moyenne du juge. Les demandes sans réponse ni
// retouche passent d'abord : ailleurs, la note dépend aussi de l'envie.
const pairs = new Map();
for (const file of fs.readdirSync('judge')) {
  const answers = `judge/${file.replace('.json', '.txt')}`;
  if (!file.endsWith('.json') || !tags.includes(file.split('-')[0])) continue;
  if (!fs.existsSync(answers)) continue;
  const {part} = JSON.parse(fs.readFileSync(`judge/${file}`, 'utf8'));
  for (const line of fs.readFileSync(answers, 'utf8').split('\n')) {
    const [number, letter, note] = line.split('|');
    const event = part[number - 1];
    const item = event?.items[letter.charCodeAt(0) - 97];
    if (!item || note.trim() === '?') continue;
    const key = `${event.anchorId}|${item.id}`;
    const pair = pairs.get(key) ?? {a: event.anchorId, b: item.id, plain: [], other: []};
    (event.facets?.length || event.tweak ? pair.other : pair.plain).push(Number(note.trim()[0]));
    pair.stray ||= item.src.includes('hasard');
    pairs.set(key, pair);
  }
}
const rows = [...pairs.values()]
  .map((p) => ({
    ...p,
    x: (isFilm ? filmSignals : seriesSignals)(p.a, p.b),
    y: mean(p.plain.length ? p.plain : p.other),
  }))
  .filter((row) => row.x);

/** Régression logistique sur signaux centrés réduits : bon conseil ou non. */
function fit(train) {
  const mu = NAMES.map((_, i) => mean(train.map((r) => r.x[i])));
  const sd = NAMES.map((_, i) => Math.sqrt(mean(train.map((r) => (r.x[i] - mu[i]) ** 2))) || 1);
  const x = train.map((r) => r.x.map((v, i) => (v - mu[i]) / sd[i]));
  const y = train.map((r) => (r.y >= 2 ? 1 : r.y > 1 ? 0.5 : 0));
  const w = NAMES.map(() => 0);
  const speed = NAMES.map(() => 0);
  let bias = 0;
  for (let epoch = 0; epoch < 250; epoch++) {
    const slope = NAMES.map(() => 0);
    let drift = 0;
    x.forEach((row, n) => {
      const miss = 1 / (1 + Math.exp(-row.reduce((s, v, i) => s + w[i] * v, bias))) - y[n];
      row.forEach((v, i) => (slope[i] += miss * v));
      drift += miss;
    });
    w.forEach((_, i) => {
      speed[i] = 0.9 * speed[i] - 0.5 * (slope[i] / x.length + 3e-3 * w[i]);
      w[i] += speed[i];
    });
    bias -= (0.5 * drift) / x.length;
  }
  return {w, sd, score: (v) => v.reduce((s, value, i) => s + (w[i] * value) / sd[i], 0)};
}

/** Parmi les films jugés d'un même départ, la part de bons dans les cinq premiers. */
function firstFive(scores) {
  const groups = new Map();
  rows.forEach((row, i) => {
    if (row.stray) return;
    if (!groups.has(row.a)) groups.set(row.a, []);
    groups.get(row.a).push({y: row.y, score: scores[i]});
  });
  return mean(
    [...groups.values()]
      .filter((group) => group.length >= (isFilm ? 9 : 8))
      .map((group) =>
        mean(
          group
            .sort((a, b) => b.score - a.score)
            .slice(0, 5)
            .map((r) => +(r.y >= 1.5)),
        ),
      ),
  );
}

const anchors = [...new Set(rows.map((row) => row.a))].sort((a, b) => a - b);
const fold = new Map(anchors.map((id, i) => [id, (i * 7919) % 5]));
const held = [];
for (let k = 0; k < 5; k++) {
  const model = fit(rows.filter((row) => fold.get(row.a) !== k));
  rows.forEach((row, i) => {
    if (fold.get(row.a) === k) held[i] = model.score(row.x);
  });
}
const at = (name) => NAMES.indexOf(name);
const before = rows.map(({x}) => x[at('story')] + x[at('labels')] + 0.1 * x[at('gap')]);
const percent = (share) => `${(100 * share).toFixed(1)} %`;
console.log(`${rows.length} paires, ${anchors.length} départs`);
console.log(`cinq premiers, ancienne somme : ${percent(firstFive(before))}`);
console.log(`cinq premiers, formule apprise, départs cachés : ${percent(firstFive(held))}`);
const model = fit(rows);
NAMES.forEach((name, i) =>
  console.log(name.padEnd(9), (model.w[i] / model.sd[i]).toFixed(3), `(${model.w[i].toFixed(2)})`),
);
fs.writeFileSync('out/learned-anchors.json', JSON.stringify(anchors));
process.exit(0);
