// Complète le cache local : similaires et sorties (films), classifications (séries).
import {createRequire} from 'node:module';
import {readFileSync, readdirSync, existsSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const require = createRequire(import.meta.url);
require('./paths.cjs');
const key = readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8').trim();
const c = join(homedir(), '.cache/cinechill-carte');
const jobs = [];
for (const [d, ap] of [
  ['tv', 'content_ratings'],
  ['movie', 'release_dates,similar,watch/providers'],
])
  for (const f of readdirSync(join(c, d))) {
    const o = join('extra', d, f);
    if (!existsSync(o)) jobs.push([d, f.slice(0, -5), ap, o]);
  }
const ca = JSON.parse(readFileSync('order.json', 'utf8'));
const rk = new Map(ca.map((x, i) => [String(x), i]));
jobs.sort(
  (a, b) =>
    (a[0] === 'tv' ? -1 : (rk.get(a[1]) ?? 1e9)) - (b[0] === 'tv' ? -1 : (rk.get(b[1]) ?? 1e9)),
);
console.log(jobs.length);
let i = 0,
  fail = 0;
const t = Date.now();
async function w() {
  while (i < jobs.length) {
    const [d, id, ap, o] = jobs[i++];
    for (let a = 0; a < 5; a++) {
      const r = await fetch(
        `https://api.themoviedb.org/3/${d}/${id}?append_to_response=${ap}&language=fr-FR&api_key=${key}`,
        {signal: AbortSignal.timeout(15000)},
      ).catch(() => null);
      if (r?.ok) {
        const j = await r.json();
        writeFileSync(
          o,
          JSON.stringify(
            d === 'tv'
              ? {title: j.name, overview: j.overview, content_ratings: j.content_ratings}
              : {
                  title: j.title,
                  overview: j.overview,
                  poster_path: j.poster_path,
                  popularity: j.popularity,
                  original_language: j.original_language,
                  offers: j['watch/providers']?.results?.FR ?? null,
                  similar: (j.similar?.results ?? []).map((x) => x.id),
                  release_dates: {
                    results: (j.release_dates?.results ?? []).filter((x) =>
                      ['FR', 'US'].includes(x.iso_3166_1),
                    ),
                  },
                },
          ),
        );
        break;
      }
      if (r?.status === 404) {
        writeFileSync(o, '{}');
        break;
      }
      if (a === 4) fail++;
      await new Promise((s) => setTimeout(s, 1500 * (a + 1)));
    }
    if (i % 4000 === 0) console.log(i, ((Date.now() - t) / 1e3).toFixed(0) + 's', fail);
  }
}
await Promise.all(Array.from({length: 32}, w));
console.log('fini', jobs.length, 'échecs', fail, ((Date.now() - t) / 1e3).toFixed(0) + 's');
