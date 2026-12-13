// La série « opus » : tous les films du catalogue restés sans fiche, décidée
// par Pierre le 13 décembre 2026. « Un film comme… » part de n'importe quel
// film, alors que seuls les plus votés et ceux des plateformes étaient fichés
// (« Novembre » ne l'était pas). Écrite par Claude Opus 5.5, avec le contexte
// TMDB et la consigne de la seconde passe (`consigne-resume.md`).
//
//   node outils/preparer-restants.mjs              découpe les lots, une fois
//   node outils/preparer-restants.mjs --contexte 1 16
//                                                  contexte des lots 1 à 16
//
// Écrit :
//  - `lots/opus-0001.json`… : les films en langue française d'abord, puis les
//    autres, chaque groupe du plus voté au moins voté ; figés ;
//  - `lots/restants.json` : l'index de la série ;
//  - `contexte/opus-0001.json`… : ce que TMDB dit de chaque film. Ce dossier
//    n'est pas versionné (TMDB n'en permet la conservation que six mois).
//
// La clé TMDB est lue dans TMDB_API_KEY ou ~/.cinechill_tmdb_key.
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const key = (process.env.TMDB_API_KEY ||
  readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
const v3 = key.length <= 40;
const readJson = (...path) => JSON.parse(readFileSync(join(root, ...path), 'utf8'));
const indexFile = join(root, 'lots', 'restants.json');

async function tmdb(path, query) {
  const params = new URLSearchParams({...query, ...(v3 ? {api_key: key} : {})});
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`https://api.themoviedb.org/3${path}?${params}`,
        {headers: v3 ? {} : {Authorization: `Bearer ${key}`}});
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 1000 * (attempt + 1)));
  }
  throw new Error(`TMDB ${path}`);
}

async function cut() {
  if (existsSync(indexFile)) {
    console.error('La série « opus » existe déjà : elle est figée. `--contexte 1 16` pour le contexte.');
    process.exit(2);
  }
  const filed = new Set();
  for (const file of readdirSync(join(root, 'fiches')).filter((f) => /^(lot|plat|res)-\d{4}\.json$/.test(f))) {
    for (const f of readJson('fiches', file)) filed.add(f.id);
  }
  const french = new Set();
  for (let page = 1, pages = 1; page <= pages; page++) {
    const r = await tmdb('/discover/movie', {with_original_language: 'fr',
      'vote_count.gte': 80, sort_by: 'vote_count.desc', page});
    pages = Math.min(500, r.total_pages);
    for (const m of r.results) french.add(m.id);
  }
  // Les lots figés du catalogue donnent l'ordre des votes.
  const left = readJson('lots', 'index.json').lots
      .flatMap((l) => readJson('lots', `${l.lot}.json`)).filter((f) => !filed.has(f.id));
  const groups = [['fr', left.filter((f) => french.has(f.id))], ['reste', left.filter((f) => !french.has(f.id))]];
  const lots = [];
  for (const [groupe, films] of groups) {
    for (let n = 0; n < films.length; n += 50) {
      const part = films.slice(n, n + 50);
      const lot = `opus-${String(lots.length + 1).padStart(4, '0')}`;
      writeFileSync(join(root, 'lots', `${lot}.json`), JSON.stringify(part));
      lots.push({lot, films: part.length, groupe});
    }
  }
  writeFileSync(indexFile, JSON.stringify({date: new Date().toISOString().slice(0, 10), films: left.length,
    source: 'films du catalogue sans fiche, en langue française puis les autres', lots}, null, 1));
  for (const [groupe, films] of groups) console.log(`${groupe} : ${films.length} films, ${lots.filter((l) => l.groupe === groupe).length} lots`);
}

/** Ce que TMDB dit d'un film, comme dans `preparer-resumes.mjs`. */
async function contextOf(film) {
  const d = await tmdb(`/movie/${film.id}`, {language: 'fr-FR', append_to_response: 'keywords,credits'});
  if (!d) return {id: film.id, introuvable: true};
  // Un résumé français d'une ligne ne dit rien de l'histoire : l'anglais, plus
  // long d'ordinaire, s'y ajoute.
  const fr = d.overview || '';
  const en = fr.length < 250 ? (await tmdb(`/movie/${film.id}`, {language: 'en-US'}))?.overview || '' : '';
  return {
    id: film.id, titre: d.title, titre_original: d.original_title, resume: fr || en,
    ...(fr && en ? {resume_anglais: en} : {}), slogan: d.tagline || null,
    genres: (d.genres ?? []).map((g) => g.name),
    mots_cles: (d.keywords?.keywords ?? []).map((k) => k.name).slice(0, 20),
    realisation: (d.credits?.crew ?? []).filter((c) => c.job === 'Director').map((c) => c.name),
    acteurs: (d.credits?.cast ?? []).slice(0, 5).map((c) => c.name),
    pays: (d.production_countries ?? []).map((c) => c.iso_3166_1),
    duree: d.runtime || null, sortie: d.release_date || null,
  };
}

async function context(names) {
  mkdirSync(join(root, 'contexte'), {recursive: true});
  let films = 0; let missing = 0; let empty = 0;
  for (const name of names) {
    const lot = readJson('lots', `${name}.json`);
    const out = [];
    for (let i = 0; i < lot.length; i += 10) out.push(...await Promise.all(lot.slice(i, i + 10).map(contextOf)));
    writeFileSync(join(root, 'contexte', `${name}.json`), JSON.stringify(out, null, 1));
    films += out.length;
    missing += out.filter((c) => c.introuvable).length;
    empty += out.filter((c) => !c.introuvable && !c.resume).length;
  }
  console.log(`${names.length} lots, ${films} films, ${missing} introuvables chez TMDB, ${empty} sans résumé`);
}

const at = process.argv.indexOf('--contexte');
if (at < 0) await cut();
else {
  const [from, to] = [Number(process.argv[at + 1]), Number(process.argv[at + 2])];
  if (!(from >= 1 && to >= from)) { console.error('Usage : --contexte <premier> <dernier>'); process.exit(2); }
  await context(readJson('lots', 'restants.json').lots.slice(from - 1, to).map((l) => l.lot));
}
