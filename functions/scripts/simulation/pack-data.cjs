// Réunit cache et complément en un seul fichier compact.
'use strict';
require('./paths.cjs');
const {readFileSync, readdirSync, existsSync, writeFileSync} = require('fs');
const c = require('os').homedir() + '/.cache/cinechill-carte/';
const js = (f) => JSON.parse(readFileSync(f, 'utf8'));
const {carte} = require('./carte.cjs').loadCarte();
const movies = [],
  tvs = [];
let miss = 0;
for (const f of readdirSync(c + 'movie')) {
  const d = js(c + 'movie/' + f);
  if (d.gone) continue;
  const e = existsSync('extra/movie/' + f) ? js('extra/movie/' + f) : (miss++, {});
  const row = carte.index.get(d.id);
  const k = row !== undefined ? carte.films[row] : null;
  movies.push({
    id: d.id,
    title: e.title ?? d.title,
    ot: d.title,
    oo: d.original_title,
    overview: e.overview ?? '',
    poster: e.poster_path ?? (e.title ? null : '/x.jpg'),
    pop: e.popularity ?? 0,
    lang: e.original_language ?? k?.language ?? null,
    rd: d.release_date,
    rt: d.runtime,
    g: d.genres.map((g) => g.id),
    col: d.belongs_to_collection?.id ?? null,
    va: k?.voteAverage ?? d.vote_average,
    vc: k?.voteCount ?? d.vote_count,
    kw: (d.keywords?.keywords ?? []).map((x) => x.id),
    cr: d.credits,
    rec: (d.recommendations?.results ?? []).map((x) => x.id),
    sim: e.similar ?? [],
    rel: e.release_dates ?? {results: []},
    fr: e.offers ?? null,
  });
}
for (const f of readdirSync(c + 'tv')) {
  const d = js(c + 'tv/' + f);
  const e = existsSync('extra/tv/' + f) ? js('extra/tv/' + f) : {};
  const fr = d['watch/providers']?.results?.FR ?? null;
  const kw = (d.keywords?.results ?? []).map((x) => x.id);
  const rec = (d.recommendations?.results ?? []).map((x) => x.id),
    sim = (d.similar?.results ?? []).map((x) => x.id);
  for (const k of [
    'keywords',
    'recommendations',
    'similar',
    'watch/providers',
    'production_companies',
    'networks',
    'spoken_languages',
  ])
    delete d[k];
  d.aggregate_credits = {
    cast: d.aggregate_credits.cast.slice(0, 12),
    crew: d.aggregate_credits.crew
      .filter((x) => /Writ|Direct|Creat/.test(x.department + x.job))
      .slice(0, 20),
  };
  if (e.overview) d.overview = e.overview;
  d.kw = kw;
  tvs.push({
    id: d.id,
    name: e.title ?? d.name,
    en: d.name,
    on: d.original_name,
    d,
    fr,
    rec,
    sim,
    cr: e.content_ratings ?? {results: []},
  });
}
writeFileSync('data.json', JSON.stringify({movies, tv: tvs}));
console.log(movies.length, tvs.length, 'sans complément', miss);
