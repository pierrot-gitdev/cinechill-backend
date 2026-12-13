// Les fiches TMDB des séries du catalogue, gardées sur le poste pour le banc
// `series-check.mjs` : `~/.cache/cinechill-carte/tv/{id}.json`. Une fiche de
// plus de six mois se relit (conditions de TMDB).
//
//   node scripts/carte/series-cache.mjs
import {existsSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const key = (process.env.TMDB_API_KEY ||
  readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
const v3 = key.length <= 40;
const lotsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'fiches', 'lots');
const dir = join(homedir(), '.cache', 'cinechill-carte', 'tv');
mkdirSync(dir, {recursive: true});
const ids = JSON.parse(readFileSync(join(lotsDir, 'series.json'), 'utf8')).lots
    .flatMap((l) => JSON.parse(readFileSync(join(lotsDir, `${l.lot}.json`), 'utf8')).map((s) => s.id));
const todo = ids.filter((id) => {
  const file = join(dir, `${id}.json`);
  return !existsSync(file) || Date.now() - statSync(file).mtimeMs > 180 * 86400e3;
});
let failed = 0;
async function one(id) {
  // Les mêmes compléments que le serveur (TV_META_APPEND), et ce que TMDB
  // rapproche de la série, pour rejouer le choix des candidats.
  const params = new URLSearchParams({...(v3 ? {api_key: key} : {}), language: 'en-US',
    append_to_response: 'keywords,aggregate_credits,recommendations,similar,watch/providers'});
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`https://api.themoviedb.org/3/tv/${id}?${params}`,
        {headers: v3 ? {} : {Authorization: `Bearer ${key}`}}).catch(() => null);
    if (r?.ok) { writeFileSync(join(dir, `${id}.json`), await r.text()); return; }
    if (r?.status === 404) break;
    await new Promise((s) => setTimeout(s, 1000 * (attempt + 1)));
  }
  failed++;
}
for (let i = 0; i < todo.length; i += 15) await Promise.all(todo.slice(i, i + 15).map(one));
console.log(`${ids.length} séries, ${todo.length} lues chez TMDB, ${failed} en échec`);
