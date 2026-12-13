// Les séries : celles que CinéMatch peut proposer (fiction, 100 votes ou plus,
// comme `SERIES_CINEMATCH_VOTE_FLOOR`), et les séries françaises dès 20 votes,
// pour qu'on puisse partir de n'importe laquelle. Décidé par Pierre le
// 13 décembre 2026. Écrites par Claude Opus 5.5 avec le contexte TMDB.
//
//   node outils/preparer-series.mjs                  découpe les lots, une fois
//   node outils/preparer-series.mjs --contexte 1 90  contexte des lots 1 à 90
//
// Écrit `lots/serie-NNNN.json` (figés), `lots/series.json` (l'index) et
// `contexte/serie-NNNN.json` et `.txt`, non versionnés : TMDB n'en permet la
// conservation que six mois.
//
// Un identifiant de série et un identifiant de film peuvent être le même
// nombre : ces fiches ne se mélangent jamais à celles des films.
//
// La clé TMDB est lue dans TMDB_API_KEY ou ~/.cinechill_tmdb_key.
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const key = (process.env.TMDB_API_KEY ||
  readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
const v3 = key.length <= 40;
const readJson = (...path) => JSON.parse(readFileSync(join(root, ...path), 'utf8'));
const indexFile = join(root, 'lots', 'series.json');

async function tmdb(path, query) {
  const params = new URLSearchParams({...query, ...(v3 ? {api_key: key} : {})});
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`https://api.themoviedb.org/3${path}?${params}`,
        {headers: v3 ? {} : {Authorization: `Bearer ${key}`}}).catch(() => null);
    if (r?.status === 404) return null;
    if (r?.ok) return r.json();
    await new Promise((s) => setTimeout(s, 1000 * (attempt + 1)));
  }
  throw new Error(`TMDB ${path}`);
}

/** Les mêmes exclusions que le serveur : mini-séries et fiction, sans jeunesse ni plateau. */
async function discover(query) {
  const out = new Map();
  for (let page = 1, pages = 1; page <= pages; page++) {
    const r = await tmdb('/discover/tv', {'language': 'fr-FR', 'include_adult': 'false', 'with_type': '2|4',
      'without_genres': '10762|10763|10764|10767', 'sort_by': 'vote_count.desc', ...query, page});
    pages = Math.min(500, r.total_pages);
    for (const s of r.results) {
      out.set(s.id, {id: s.id, titre: s.name, titre_original: s.original_name,
        annee: Number((s.first_air_date ?? '').slice(0, 4)) || null, votes: s.vote_count});
    }
  }
  return [...out.values()];
}

async function cut() {
  if (existsSync(indexFile)) {
    console.error('La liste des séries existe déjà : elle est figée. `--contexte 1 90` pour le contexte.');
    process.exit(2);
  }
  const french = await discover({'with_original_language': 'fr', 'vote_count.gte': 20});
  const known = new Set(french.map((s) => s.id));
  const others = (await discover({'vote_count.gte': 100})).filter((s) => !known.has(s.id));
  // Les plus votées d'abord. Les françaises peu votées viennent en tête, avec
  // les autres françaises : un arrêt en route ne les laisse pas sans fiche.
  const lots = [];
  for (const [groupe, series] of [['fr', french], ['reste', others]]) {
    for (let n = 0; n < series.length; n += 50) {
      const part = series.slice(n, n + 50);
      const lot = `serie-${String(lots.length + 1).padStart(4, '0')}`;
      writeFileSync(join(root, 'lots', `${lot}.json`), JSON.stringify(part.map(({votes, ...s}) => s)));
      lots.push({lot, series: part.length, groupe, votes_max: part[0].votes, votes_min: part.at(-1).votes});
    }
    console.log(`${groupe} : ${series.length} séries`);
  }
  writeFileSync(indexFile, JSON.stringify({date: new Date().toISOString().slice(0, 10),
    series: french.length + others.length, lots}, null, 1));
  console.log(`${lots.length} lots`);
}

async function contextOf(serie) {
  const d = await tmdb(`/tv/${serie.id}`, {language: 'fr-FR', append_to_response: 'keywords,aggregate_credits'});
  if (!d) return {id: serie.id, introuvable: true};
  const fr = d.overview || '';
  const en = fr.length < 250 ? (await tmdb(`/tv/${serie.id}`, {language: 'en-US'}))?.overview || '' : '';
  const ended = d.status === 'Ended' || d.status === 'Canceled';
  return {
    id: serie.id, titre: d.name, titre_original: d.original_name, resume: fr || en,
    ...(fr && en ? {resume_anglais: en} : {}), slogan: d.tagline || null,
    genres: (d.genres ?? []).map((g) => g.name),
    mots_cles: (d.keywords?.results ?? []).map((k) => k.name).slice(0, 20),
    realisation: (d.created_by ?? []).map((c) => c.name),
    acteurs: (d.aggregate_credits?.cast ?? []).slice(0, 5).map((c) => c.name),
    pays: d.origin_country ?? [],
    duree: d.episode_run_time?.[0] ?? d.last_episode_to_air?.runtime ?? null,
    sortie: d.first_air_date || null, fin: ended ? d.last_air_date || null : null,
    saisons: d.number_of_seasons ?? null, episodes: d.number_of_episodes ?? null,
    statut: d.type === 'Miniseries' ? 'mini-série' :
      d.status === 'Ended' ? 'terminée' : d.status === 'Canceled' ? 'annulée' : 'en cours',
  };
}

async function context(names) {
  mkdirSync(join(root, 'contexte'), {recursive: true});
  let total = 0; let missing = 0; let empty = 0;
  for (const name of names) {
    const lot = readJson('lots', `${name}.json`);
    const out = [];
    for (let i = 0; i < lot.length; i += 10) out.push(...await Promise.all(lot.slice(i, i + 10).map(contextOf)));
    writeFileSync(join(root, 'contexte', `${name}.json`), JSON.stringify(out, null, 1));
    writeFileSync(join(root, 'contexte', `${name}.txt`),
        execFileSync('node', [join(root, 'outils', 'lot-opus.mjs'), 'lire', name], {encoding: 'utf8'}));
    total += out.length;
    missing += out.filter((c) => c.introuvable).length;
    empty += out.filter((c) => !c.introuvable && !c.resume).length;
  }
  console.log(`${names.length} lots, ${total} séries, ${missing} introuvables chez TMDB, ${empty} sans résumé`);
}

const at = process.argv.indexOf('--contexte');
if (at < 0) await cut();
else {
  const [from, to] = [Number(process.argv[at + 1]), Number(process.argv[at + 2])];
  if (!(from >= 1 && to >= from)) { console.error('Usage : --contexte <premier> <dernier>'); process.exit(2); }
  await context(readJson('lots', 'series.json').lots.slice(from - 1, to).map((l) => l.lot));
}
