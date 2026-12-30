// La relecture des étiquettes : toutes les fiches de films, par lots de 50.
//
//   node outils/preparer-relecture.mjs --contexte   les résumés TMDB manquants
//   node outils/preparer-relecture.mjs              les lots à relire, en texte
//   node outils/preparer-relecture.mjs --series     les mêmes, pour les séries
//
// Les fiches d'origine ne bougent pas. La méthode est dans `consigne-relecture.md`,
// l'application des corrections dans `outils/relecture.mjs`.
import {existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (...path) => JSON.parse(readFileSync(join(root, ...path), 'utf8'));
const PER_LOT = 50;

const series = process.argv.includes('--series');
const films = readFileSync(join(root, 'fiches', series ? 'series.jsonl' : 'toutes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const contexts = new Map();
for (const file of readdirSync(join(root, 'contexte'))) {
  // Les identifiants des séries recoupent ceux des films.
  if (!(series ? /^serie-.*\.json$/ : /^(res|opus|rel)-.*\.json$/).test(file)) continue;
  for (const c of readJson('contexte', file)) if (!c.introuvable) contexts.set(c.id, c);
}

if (process.argv.includes('--contexte')) {
  const key = (process.env.TMDB_API_KEY || readFileSync(join(homedir(), '.cinechill_tmdb_key'), 'utf8')).trim();
  const v3 = key.length <= 40;
  const tmdb = async (path, query) => {
    const params = new URLSearchParams({...query, ...(v3 ? {api_key: key} : {})});
    for (let attempt = 0; attempt < 5; attempt++) {
      const r = await fetch(`https://api.themoviedb.org/3${path}?${params}`,
          {headers: v3 ? {} : {Authorization: `Bearer ${key}`}}).catch(() => null);
      if (r?.status === 404) return null;
      if (r?.ok) return r.json();
      await new Promise((s) => setTimeout(s, 1000 * (attempt + 1)));
    }
    throw new Error(`TMDB ${path}`);
  };
  const missing = films.map((f) => f.id).filter((id) => !contexts.has(id));
  const one = async (id) => {
    const d = await tmdb(`/movie/${id}`, {language: 'fr-FR', append_to_response: 'keywords,credits'});
    if (!d) return {id, introuvable: true};
    const resume = d.overview || (await tmdb(`/movie/${id}`, {language: 'en-US'}))?.overview || '';
    return {
      id, titre: d.title, titre_original: d.original_title, resume, slogan: d.tagline || null,
      genres: (d.genres ?? []).map((g) => g.name),
      mots_cles: (d.keywords?.keywords ?? []).map((k) => k.name).slice(0, 20),
      realisation: (d.credits?.crew ?? []).filter((c) => c.job === 'Director').map((c) => c.name),
      acteurs: (d.credits?.cast ?? []).slice(0, 5).map((c) => c.name),
      pays: (d.production_countries ?? []).map((c) => c.iso_3166_1),
      duree: d.runtime || null, sortie: d.release_date || null,
    };
  };
  for (let i = 0; i < missing.length; i += 500) {
    const chunk = missing.slice(i, i + 500); const out = [];
    for (let j = 0; j < chunk.length; j += 12) out.push(...await Promise.all(chunk.slice(j, j + 12).map(one)));
    writeFileSync(join(root, 'contexte', `rel-${Date.now()}.json`), JSON.stringify(out));
    console.log(`${i + chunk.length} / ${missing.length}`);
  }
} else {
  const lotsFile = join(root, 'lots', series ? 'relecture-series.json' : 'relecture.json');
  if (existsSync(lotsFile)) {
    console.error('Les lots de relecture existent déjà : ils sont figés.');
    process.exit(2);
  }
  // Ce que les relecteurs ont lu, gardé tel quel : l'assemblage réécrit
  // le fichier assemblé avec leurs corrections.
  writeFileSync(join(root, 'contexte', series ? 'relecture-series-origine.jsonl' : 'relecture-origine.jsonl'), films.map((f) => JSON.stringify(f)).join('\n') + '\n');
  mkdirSync(join(root, 'relecture', 'etiquettes'), {recursive: true});
  mkdirSync(join(root, 'relecture', 'arbitrages'), {recursive: true});
  mkdirSync(join(root, 'contexte'), {recursive: true});
  const lots = [];
  const usable = films.filter((f) => f.connu > 0);
  for (let n = 0; n * PER_LOT < usable.length; n++) {
    const name = `${series ? 'ser' : 'rel'}-${String(n + 1).padStart(4, '0')}`;
    const part = usable.slice(n * PER_LOT, (n + 1) * PER_LOT);
    writeFileSync(join(root, 'contexte', `${name}.txt`), part.map((f) => {
      const c = contexts.get(f.id);
      const cut = (text, max) => (text ?? '').replace(/\s+/g, ' ').slice(0, max);
      const other = c?.titre_original && c.titre_original !== c.titre ? ` [${c.titre_original}]` : '';
      const lines = [c ? `#${f.id} ${c.titre}${other} (${(c.sortie ?? '').slice(0, 4)}${c.fin ? ` à ${c.fin.slice(0, 4)}` : ''}) ${c.realisation.slice(0, 2).join(', ')} ; ` +
        `${c.acteurs.slice(0, 3).join(', ')} ; ${c.pays.slice(0, 2).join(' ')} ; ${c.genres.join(', ')}${c.saisons ? ` ; ${c.saisons} saison(s), ${c.episodes} épisodes` : ''}` : `#${f.id} (absent de TMDB)`];
      if (c?.mots_cles.length) lines.push(`mots-clés : ${c.mots_cles.slice(0, 15).join(', ')}`);
      lines.push(cut(c?.resume, 600) || '(sans résumé)');
      if (c?.resume_anglais) lines.push(`EN : ${cut(c.resume_anglais, 500)}`);
      return lines.join('\n');
    }).join('\n\n') + '\n');
    lots.push({lot: name, films: part.map((f) => f.id)});
  }
  writeFileSync(lotsFile, JSON.stringify({date: new Date().toISOString().slice(0, 10), films: usable.length, lots,
    ...(series ? {episodes: Object.fromEntries(usable.map((f) => [f.id, contexts.get(f.id)?.episodes ?? null]))} : {})}));
  console.log(`${lots.length} lots, ${usable.length} ${series ? 'séries' : 'films'}, ${usable.filter((f) => !contexts.has(f.id)).length} sans contexte`);
}
