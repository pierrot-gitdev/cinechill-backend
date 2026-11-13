// Découpe le catalogue en lots de 50 films, du plus voté au moins voté.
// À ne lancer qu'une fois : les lots sont ensuite figés dans `lots/`.
//
//   node outils/preparer-lots.mjs <carte.json> [cache TMDB]
//
// `carte.json` vient de `functions/scripts/carte/build-local.mjs`.
import {createRequire} from 'node:module';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(join(here, '../../functions/lib/x.js'));
const M = require('./carte/model.js');
const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const carte = M.decodeCarte({manifest: raw.manifest, chunks: raw.chunks.map((c) => Buffer.from(c, 'base64'))});
const cache = process.argv[3] ?? join(homedir(), '.cache', 'cinechill-carte', 'movie');
if (existsSync(join(here, '../lots/lot-0001.json'))) {
  console.error('Les lots existent déjà : ils sont figés. Supprime `lots/` à la main pour les refaire.');
  process.exit(2);
}
const films = carte.films.map((f) => {
  const file = join(cache, `${f.id}.json`);
  const d = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return {id: f.id, titre: d.title ?? null, titre_original: d.original_title ?? null,
    annee: (f.releaseDate ?? d.release_date ?? '').slice(0, 4) || (f.year ? String(f.year) : null), votes: f.voteCount};
}).filter((f) => f.titre).sort((a, b) => b.votes - a.votes || a.id - b.id);
const index = [];
for (let n = 0; n * 50 < films.length; n++) {
  const part = films.slice(n * 50, n * 50 + 50);
  const name = `lot-${String(n + 1).padStart(4, '0')}`;
  writeFileSync(join(here, `../lots/${name}.json`), JSON.stringify(part.map(({votes, ...f}) => f), null, 0));
  index.push({lot: name, films: part.length, votes_max: part[0].votes, votes_min: part[part.length - 1].votes});
}
writeFileSync(join(here, '../lots/index.json'), JSON.stringify({date: new Date().toISOString().slice(0, 10), films: films.length, lots: index}, null, 1));
console.log(`${films.length} films, ${index.length} lots`);
