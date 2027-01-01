// « Un film comme… » : la question, ses réponses, et les cinémas lointains.
//
// Banc du 30 décembre 2026. Sur la carte locale, pour des films très connus :
//
//  1. ce que la question propose, et combien des cinq tiennent la réponse ;
//  2. la part de films indiens et d'autres langues, avec et sans le recul
//     (`originPenalty`), sur une plateforme où ils sont nombreux ;
//  3. ce que ce recul coûte en films attendus (`like-lists.json`).
//
// Depuis `functions/`, après `npm run build`, `build-local.mjs` et, depuis
// `fiches/`, `node outils/bilan.mjs --assembler` (environ 40 s) :
//   node scripts/carte/like-questions-check.mjs carte.json [--platform 8]
//     [--wanted 8] [--origin 5]
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const require = createRequire(import.meta.url);
const M = require('../../lib/carte/model.js');
const C = require('../../lib/carte/catalog.js');
const E = require('../../lib/carte/evening.js');
const K = require('../../lib/carte/like.js');
const F = require('../../lib/cinematch/fiche.js');
const Q = require('../../lib/cinematch/facettes.js');

const arg = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? Number(process.argv[at + 1]) : fallback;
};
if (!process.argv[2] || process.argv[2].startsWith('--')) {
  console.error('Usage : node scripts/carte/like-questions-check.mjs <carte.json> [--platform 8] [--wanted 8] [--origin 5]');
  process.exit(2);
}
const platform = arg('platform', 8);
const wanted = arg('wanted', K.DEFAULT_LIKE_PARAMS.wanted);
const origin = arg('origin', K.DEFAULT_LIKE_PARAMS.origin);
const here = dirname(fileURLToPath(import.meta.url));

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest,
  chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const sheets = readFileSync(join(here, '..', '..', '..', 'fiches', 'fiches', 'toutes.jsonl'), 'utf8')
    .split('\n').filter(Boolean).map((line) => Q.filmFicheOf(JSON.parse(line))).filter(Boolean);
const pack = Q.decodePack(Q.encodePack(sheets));
const index = new Q.FacetIndex([...pack.values()]);
const fiches = carte.films.map(C.ficheOfCarteFilm);
const stories = fiches.map(C.storyFiche);
const comparer = new F.FicheComparer(F.buildRarity(stories), F.STORY_WEIGHTS);
const keywords = new F.FicheComparer(F.buildRarity(stories), F.KEYWORD_WEIGHTS);
const reception = Float64Array.from(fiches, (s) => F.receptionOf(s));
const INDIAN = new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu']);
const languageOf = (row) => INDIAN.has(carte.films[row].language) ? 'hi' : carte.films[row].language;
const sheetOf = (row) => pack.get(carte.films[row].id) ?? null;

const normalize = (t) => String(t ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
const titleOf = new Map();
const byTitle = new Map();
for (const [row, film] of carte.films.entries()) {
  let detail;
  try {
    detail = JSON.parse(readFileSync(join(homedir(), '.cache', 'cinechill-carte', 'movie', `${film.id}.json`), 'utf8'));
  } catch {
    continue;
  }
  titleOf.set(row, detail.title);
  for (const t of new Set([normalize(detail.title), normalize(detail.original_title)])) {
    if (!byTitle.has(t)) byTitle.set(t, []);
    byTitle.get(t).push(row);
  }
}
const resolve = ([title, year]) => (byTitle.get(normalize(title)) ?? [])
    .filter((row) => Math.abs((carte.films[row].year ?? 0) - year) <= 1)
    .sort((a, b) => carte.films[b].voteCount - carte.films[a].voteCount)[0];

const eligible = (anchor, on, seen = new Set()) => [...carte.films.keys()].filter((row) =>
  row !== anchor && !seen.has(row) && reception[row] >= 5.8 &&
  (on === null || carte.films[row].providers.includes(on)));
function five(anchor, rows, answers, penalty) {
  const close = new Set([languageOf(anchor)]);
  return K.likeSlate({carte, rows, anchorRow: anchor, vector: E.vectorOf(carte, anchor),
    similarityTo: (r) => comparer.similarity(stories[anchor], stories[r]),
    keywordsTo: (r) => keywords.similarity(stories[anchor], stories[r]), year: carte.films[anchor].year,
    fiche: sheetOf(anchor), pack, index, receptionOf: (r) => reception[r],
    bonusOf: (r) => wanted * Math.sqrt(answers.length) * Q.wantedShare(sheetOf(r), answers) -
      penalty * K.originPenalty({language: languageOf(r), voteCount: carte.films[r].voteCount}, close),
    count: 5}).rows;
}
const optionsOf = (anchor, rows) => sheetOf(anchor) ? Q.facetOptions(sheetOf(anchor),
    new Q.FacetIndex(rows.map(sheetOf).filter(Boolean)), 'fr', {...Q.DEFAULT_FACET_PARAMS, options: 6}) : [];
const pct = (n, total) => `${(100 * n / total).toFixed(1)} %`;

const popular = [...carte.films.keys()].filter((row) => languageOf(row) !== 'hi')
    .sort((a, b) => carte.films[b].voteCount - carte.films[a].voteCount);
const anchors = Array.from({length: 40}, (_, i) => popular[i * 25]);

console.log(`## La question, plateforme ${platform}\n`);
for (const title of [['Shrek', 2001], ['Heat', 1995], ['Interstellar', 2014], ['The Hangover', 2009], ['Prisoners', 2013]]) {
  const anchor = resolve(title);
  const rows = eligible(anchor, platform);
  console.log(`${title[0]} : ${optionsOf(anchor, rows).map((o) => o.label).join(' | ')}`);
}
for (const count of [1, 2]) {
  let shown = 0;
  let all = 0;
  let some = 0;
  let indian = 0;
  for (const anchor of anchors) {
    const rows = eligible(anchor, platform);
    const keys = optionsOf(anchor, rows).map((o) => o.key);
    for (let i = 0; i + count <= keys.length; i += 2) {
      const answers = keys.slice(i, i + count);
      for (const row of five(anchor, rows, answers, origin)) {
        const held = Q.wantedShare(sheetOf(row), answers) * count;
        shown++;
        if (held >= count) all++;
        if (held >= 1) some++;
        if (languageOf(row) === 'hi') indian++;
      }
    }
  }
  console.log(`${count} réponse(s) : ${pct(all, shown)} les tiennent toutes, ${pct(some, shown)} au moins une, ${pct(indian, shown)} de films indiens`);
}

console.log('\n## Les cinémas lointains, trois demandes de suite, sans réponse\n');
const lists = [...JSON.parse(readFileSync(join(here, 'like-lists.json'), 'utf8')).anchors,
  ...JSON.parse(readFileSync(join(here, 'reference-lists.json'), 'utf8')).anchors];
for (const penalty of [0, origin]) {
  let shown = 0;
  let indian = 0;
  let other = 0;
  for (const anchor of anchors) {
    const seen = new Set();
    for (let k = 0; k < 3; k++) {
      for (const row of five(anchor, eligible(anchor, platform, seen), [], penalty)) {
        seen.add(row);
        shown++;
        if (languageOf(row) === 'hi') indian++;
        if (!['en', 'fr', languageOf(anchor)].includes(languageOf(row))) other++;
      }
    }
  }
  let hits = 0;
  let asked = 0;
  for (const list of lists) {
    const anchor = resolve([list.title, list.year]);
    if (anchor === undefined) continue;
    const good = new Set(list.good.map(resolve));
    hits += five(anchor, eligible(anchor, null), [], penalty).filter((row) => good.has(row)).length;
    asked++;
  }
  console.log(`recul ${penalty} : ${pct(indian, shown)} de films indiens, ${pct(other, shown)} hors anglais et français ; ` +
    `${(hits / asked).toFixed(2)} film attendu sur cinq (${asked} listes, tout le catalogue)`);
}
