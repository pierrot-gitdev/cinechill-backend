import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const require = createRequire(import.meta.url);
const {LIB} = require('./paths.cjs');
const P = require(LIB + '/carte/pipeline.js'),
  M = require(LIB + '/carte/model.js');
const c = join(homedir(), '.cache/cinechill-carte');
const rd = (f) => JSON.parse(readFileSync(f, 'utf8'));
const key = readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8').trim();
let miss = {list: 0, movie: 0, offers: 0};
const source = {
  async discover(q) {
    const f = join(c, 'list', createHash('sha1').update(JSON.stringify(q)).digest('hex') + '.json');
    if (existsSync(f)) return rd(f);
    miss.list++;
    const r = await fetch(
      'https://api.themoviedb.org/3/discover/movie?' +
        new URLSearchParams({language: 'en-US', ...q, api_key: key}),
    );
    return r.json();
  },
  async providers() {
    const r = await fetch(
      `https://api.themoviedb.org/3/watch/providers/movie?watch_region=FR&api_key=${key}`,
    );
    const j = await r.json();
    writeFileSync('providers.json', JSON.stringify(j.results));
    return j.results;
  },
  async movie(id) {
    const f = join(c, 'movie', id + '.json');
    if (!existsSync(f)) {
      miss.movie++;
      return null;
    }
    const j = rd(f);
    return j.gone ? null : j;
  },
  async watchProviders(id) {
    const f = join(c, 'offers', id + '.json');
    if (!existsSync(f)) {
      miss.offers++;
      throw new Error('x');
    }
    return rd(f);
  },
};
const t = Date.now();
const {films, report} = await P.gatherFilms(source, {
  today: Math.floor(Date.now() / 864e5),
  lastYear: new Date().getFullYear(),
  previous: null,
  budgetMs: 3600e3,
  concurrency: 8,
});
console.log(films.length, JSON.stringify(report), miss, (Date.now() - t) / 1e3);
const carte = M.buildCarte(films, [], M.DEFAULT_CARTE_PARAMS, null);
const e = M.encodeCarte(carte);
writeFileSync(
  'order.json',
  JSON.stringify(
    [...films]
      .sort(
        (a, b) => (b.providers.length > 0) - (a.providers.length > 0) || b.voteCount - a.voteCount,
      )
      .map((x) => x.id),
  ),
);
writeFileSync(
  'carte.json',
  JSON.stringify({manifest: e.manifest, chunks: e.chunks.map((x) => x.toString('base64'))}),
);
console.log('carte', (Date.now() - t) / 1e3);
