// Écrit ce que `recordRuntime` pose à l'ajout sur les titres rangés avant lui :
// la durée, et pour un film son réalisateur et sa saga.
// À lancer une fois, après son déploiement.
//
// Depuis `functions/`, avec des identifiants par défaut de l'application
// (`gcloud auth application-default login`) et la clé TMDB dans TMDB_API_KEY
// ou ~/.cinechill_tmdb_key :
//   npm run build
//   node scripts/runtime-backfill.mjs           simulation, rien n'est écrit
//   node scripts/runtime-backfill.mjs --write   écrit pour de bon
//
// Un titre présent dans cent galeries n'est demandé à TMDB qu'une fois.
// Rejouable sans risque : seules les entrées incomplètes sont traitées.

import {existsSync, readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {initializeApp, applicationDefault} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';

const require = createRequire(import.meta.url);
const W = require('../lib/watch-time.js');

const WRITE = process.argv.includes('--write');
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'cinechill-a762b';
const PARALLEL = 10;
const BATCH_SIZE = 400;

const keyFile = join(homedir(), '.cinechill_tmdb_key');
const apiKey = process.env.TMDB_API_KEY ??
    (existsSync(keyFile) ? readFileSync(keyFile, 'utf8').trim() : '');
if (!apiKey) {
  console.error('Clé TMDB introuvable (TMDB_API_KEY ou ~/.cinechill_tmdb_key).');
  process.exit(2);
}

/** Une lecture TMDB, avec deux nouveaux essais quand il demande d'attendre. */
async function read(path, query = {}, attempt = 0) {
  const params = new URLSearchParams(
      {language: 'fr-FR', ...query, api_key: apiKey});
  const response = await fetch(
      `https://api.themoviedb.org/3${path}?${params}`,
      {signal: AbortSignal.timeout(10000)});
  if (response.status === 404) return null;
  if (response.status === 429 && attempt < 2) {
    await new Promise((done) => setTimeout(done, 2000));
    return read(path, query, attempt + 1);
  }
  if (!response.ok) throw new Error(`TMDB ${response.status} sur ${path}`);
  return response.json();
}

initializeApp(process.env.FIRESTORE_EMULATOR_HOST ?
    {projectId: PROJECT_ID} :
    {projectId: PROJECT_ID, credential: applicationDefault()});
const db = getFirestore();

const users = await db.collection('users').listDocuments();
const waiting = [];
for (const user of users) {
  const snap = await user.collection('gallery').get();
  for (const doc of snap.docs) {
    const entry = doc.data();
    if (W.needsFacts(entry)) waiting.push({ref: doc.ref, entry});
  }
}
const titles = new Map(waiting.map(({entry}) => [W.runtimeKey(entry), entry]));
titles.delete(null);
console.log(`${users.length} comptes, ${waiting.length} entrées incomplètes, ` +
    `${titles.size} titres distincts.`);

if (!WRITE) {
  console.log('Simulation : rien n\'est écrit. Relancer avec --write.');
  process.exit(0);
}

// Une entrée sans identifiant lisible : on ne la redemandera pas.
const UNKNOWN = {runtime: 0, filmFacts: W.FILM_FACTS};
const today = new Date().toISOString().slice(0, 10);
const known = new Map();
let failed = 0;
const list = [...titles];
for (let at = 0; at < list.length; at += PARALLEL) {
  await Promise.all(list.slice(at, at + PARALLEL).map(async ([key, entry]) => {
    const shared = db.collection(W.RUNTIMES).doc(key);
    try {
      let fields = (await shared.get()).data();
      if (!fields || W.needsFacts({mediaType: entry.mediaType, ...fields})) {
        const resolved = await W.resolveRuntime(entry, read, today);
        fields = resolved.fields;
        if (resolved.shared) await shared.set(fields);
      }
      known.set(key, fields);
    } catch (error) {
      failed++;
      console.warn(`${key} : ${error.message}`);
    }
  }));
  process.stdout.write(`\r${Math.min(at + PARALLEL, list.length)} / ${list.length} titres`);
}
process.stdout.write('\n');

// Le nombre d'opus de chaque saga, pour le badge « L'Intégrale ». Il n'entre
// pas dans la table commune : il grandit avec les suites.
const sagas = [...new Set([...known.values()].map((f) => f.collectionId))]
    .filter((id) => typeof id === 'number');
const totals = new Map();
for (let at = 0; at < sagas.length; at += PARALLEL) {
  await Promise.all(sagas.slice(at, at + PARALLEL).map(async (id) => {
    try {
      const saga = await read(`/collection/${id}`);
      if (Array.isArray(saga?.parts)) totals.set(id, saga.parts.length);
    } catch (error) {
      failed++;
      console.warn(`saga ${id} : ${error.message}`);
    }
  }));
}
for (const [key, fields] of known) {
  const total = totals.get(fields.collectionId);
  if (total) known.set(key, {...fields, collectionTotal: total});
}
console.log(`${totals.size} sagas.`);

const writes = waiting.flatMap(({ref, entry}) => {
  const key = W.runtimeKey(entry);
  const fields = key === null ? UNKNOWN : known.get(key);
  return fields ? [{ref, fields}] : [];
});
// Par paquets : la galerie d'un compte change d'un coup, pas film par film.
let written = 0;
for (let at = 0; at < writes.length; at += BATCH_SIZE) {
  const slice = writes.slice(at, at + BATCH_SIZE);
  const batch = db.batch();
  for (const {ref, fields} of slice) batch.update(ref, fields);
  try {
    await batch.commit();
    written += slice.length;
  } catch {
    // Une entrée retirée entretemps fait échouer tout le paquet.
    for (const {ref, fields} of slice) {
      await ref.update(fields).then(() => written++, () => {});
    }
  }
}
console.log(`${written} entrées écrites, ${failed} titres en échec` +
    (failed > 0 ? ' (relancer le script).' : '.'));
