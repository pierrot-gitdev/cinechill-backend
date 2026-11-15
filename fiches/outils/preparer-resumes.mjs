// La seconde passe : les films que Fable ne connaît pas assez de mémoire
// (`connu` 0 ou 1), refichés avec ce que TMDB sait d'eux. Décidée par Pierre
// le 13 novembre 2026, lancée le 16.
//
//   node outils/preparer-resumes.mjs
//
// Écrit :
//  - `lots/res-0001.json`… : les films, comme les autres lots (id, titre,
//    titre original, année), du plus voté au moins voté ; figés ;
//  - `lots/resumes.json` : l'index de la série ;
//  - `contexte/res-0001.json`… : pour chaque film, ce que TMDB en dit en
//    français (résumé, genres, mots-clés, réalisation, acteurs, pays, durée).
//    Ce dossier n'est pas versionné : TMDB n'en permet la conservation que six
//    mois. Il se régénère par ce script (`--contexte`), les lots restant figés.
//
// La clé TMDB est lue dans TMDB_API_KEY ou ~/.cinechill_tmdb_key.
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const onlyContext = process.argv.includes('--contexte');
const key = (process.env.TMDB_API_KEY ||
  readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
const v3 = key.length <= 40;

async function tmdb(path, query) {
  const params = new URLSearchParams({...query, ...(v3 ? {api_key: key} : {})});
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(`https://api.themoviedb.org/3${path}?${params}`,
        {headers: v3 ? {} : {Authorization: `Bearer ${key}`}});
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 1000 * (attempt + 1)));
  }
  throw new Error(`TMDB ${path}`);
}

// Les films à refaire, et leur rang dans l'ordre des votes.
let lots;
if (onlyContext) {
  lots = JSON.parse(readFileSync(join(root, 'lots', 'resumes.json'), 'utf8')).lots
      .map((l) => ({name: l.lot, films: JSON.parse(readFileSync(join(root, 'lots', `${l.lot}.json`), 'utf8'))}));
} else {
  if (existsSync(join(root, 'lots', 'resumes.json'))) {
    console.error('La série « res » existe déjà : elle est figée. `--contexte` pour régénérer le contexte.');
    process.exit(2);
  }
  const order = [];
  const series = [
    ...JSON.parse(readFileSync(join(root, 'lots', 'index.json'), 'utf8')).lots.map((l) => l.lot),
    ...JSON.parse(readFileSync(join(root, 'lots', 'plateformes.json'), 'utf8')).lots.map((l) => l.lot),
  ];
  const seen = new Set();
  for (const name of series) {
    const file = join(root, 'fiches', `${name}.json`);
    if (!existsSync(file)) continue;
    const fiches = new Map(JSON.parse(readFileSync(file, 'utf8')).map((f) => [f.id, f]));
    for (const film of JSON.parse(readFileSync(join(root, 'lots', `${name}.json`), 'utf8'))) {
      const f = fiches.get(film.id);
      if (f && f.connu < 2 && !seen.has(film.id)) {
        seen.add(film.id);
        order.push({...film, depuis: name});
      }
    }
  }
  // Les plateformes viennent après le catalogue mais ont moins de votes :
  // l'ordre des deux séries mises bout à bout est déjà décroissant.
  lots = [];
  for (let n = 0; n * 50 < order.length; n++) {
    const name = `res-${String(n + 1).padStart(4, '0')}`;
    const chunk = order.slice(n * 50, n * 50 + 50);
    writeFileSync(join(root, 'lots', `${name}.json`),
        JSON.stringify(chunk.map(({depuis, ...f}) => f)));
    lots.push({name, films: chunk.map(({depuis, ...f}) => f), depuis: [...new Set(chunk.map((f) => f.depuis))]});
  }
  writeFileSync(join(root, 'lots', 'resumes.json'), JSON.stringify({
    date: new Date().toISOString().slice(0, 10),
    films: order.length,
    source: 'films à connu 0 ou 1 des séries lot et plat, refichés avec le résumé TMDB',
    lots: lots.map((l) => ({lot: l.name, films: l.films.length, depuis: l.depuis})),
  }, null, 1));
}

mkdirSync(join(root, 'contexte'), {recursive: true});
let missing = 0;
for (const lot of lots) {
  const context = [];
  for (let i = 0; i < lot.films.length; i += 10) {
    const part = await Promise.all(lot.films.slice(i, i + 10).map(async (film) => {
      const d = await tmdb(`/movie/${film.id}`, {language: 'fr-FR', append_to_response: 'keywords,credits'});
      if (!d) {
        missing++;
        return {id: film.id, introuvable: true};
      }
      let resume = d.overview || '';
      if (!resume) {
        const en = await tmdb(`/movie/${film.id}`, {language: 'en-US'});
        resume = en?.overview || '';
      }
      return {
        id: film.id,
        titre: d.title,
        resume,
        slogan: d.tagline || null,
        genres: (d.genres ?? []).map((g) => g.name),
        mots_cles: (d.keywords?.keywords ?? []).map((k) => k.name).slice(0, 20),
        realisation: (d.credits?.crew ?? []).filter((c) => c.job === 'Director').map((c) => c.name),
        acteurs: (d.credits?.cast ?? []).slice(0, 5).map((c) => c.name),
        pays: (d.production_countries ?? []).map((c) => c.iso_3166_1),
        duree: d.runtime || null,
        sortie: d.release_date || null,
      };
    }));
    context.push(...part);
  }
  writeFileSync(join(root, 'contexte', `${lot.name}.json`), JSON.stringify(context, null, 1));
}
const empty = lots.flatMap((l) => JSON.parse(readFileSync(join(root, 'contexte', `${l.name}.json`), 'utf8')))
    .filter((c) => !c.introuvable && !c.resume).length;
console.log(`${lots.length} lots, ${lots.reduce((s, l) => s + l.films.length, 0)} films` +
  `, ${missing} introuvables chez TMDB, ${empty} sans résumé`);
