// Découpe en lots de 50 les films à ficher qui sont sur une plateforme de
// l'app : la série « plat », décidée par Pierre le 15 novembre 2026 après le
// lot 0100 (on ne fiche plus tout le catalogue, seulement ce qui peut être
// proposé).
//
//   node outils/preparer-plateformes.mjs <ids.json>
//
// `ids.json` : un tableau d'identifiants TMDB, ceux de `filmFichesQueue/current`
// ou d'un recomptage des offres film par film. Les films sont repris des lots
// figés du catalogue (titre, titre original, année) et gardent leur ordre :
// du plus voté au moins voté. À ne lancer qu'une fois par série : les lots
// sont ensuite figés, comme ceux du catalogue.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!process.argv[2]) {
  console.error('Usage : node outils/preparer-plateformes.mjs <ids.json>');
  process.exit(2);
}
if (existsSync(join(root, 'lots', 'plateformes.json'))) {
  console.error('La série « plat » existe déjà : elle est figée.');
  process.exit(2);
}
const wanted = new Set(JSON.parse(readFileSync(process.argv[2], 'utf8')).map(Number));
const index = JSON.parse(readFileSync(join(root, 'lots', 'index.json'), 'utf8'));
const films = [];
for (const l of index.lots) {
  for (const f of JSON.parse(readFileSync(join(root, 'lots', `${l.lot}.json`), 'utf8'))) {
    if (wanted.has(f.id)) films.push({...f, depuis: l.lot});
  }
}
const missing = wanted.size - films.length;
const lots = [];
for (let n = 0; n * 50 < films.length; n++) {
  const name = `plat-${String(n + 1).padStart(4, '0')}`;
  const chunk = films.slice(n * 50, n * 50 + 50);
  writeFileSync(join(root, 'lots', `${name}.json`),
      JSON.stringify(chunk.map(({depuis, ...f}) => f)));
  lots.push({lot: name, films: chunk.length, depuis: [...new Set(chunk.map((f) => f.depuis))]});
}
writeFileSync(join(root, 'lots', 'plateformes.json'), JSON.stringify({
  date: new Date().toISOString().slice(0, 10),
  films: films.length,
  source: 'films inclus sur une plateforme de l\'app, sans fiche, offres relues film par film',
  lots,
}, null, 1));
console.log(`${lots.length} lots, ${films.length} films${missing ? `, ${missing} introuvables dans les lots du catalogue` : ''}`);
