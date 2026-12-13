// Pose les fiches de films validées dans Firestore : la collection
// `filmFiches`, un document par film (identifiant TMDB), et le paquet des
// moteurs `filmFichesPack/current` (étiquettes et mesures de tous les films,
// en un document ; voir `src/cinematch/facettes.ts`).
//
// Le dépôt reste la source : ce script ne lit que `fiches/fiches/toutes.jsonl`,
// écrit par `node outils/bilan.mjs --assembler` depuis `fiches/`, et la
// collection se reconstruit entièrement depuis lui.
//
// Depuis `functions/`, avec des identifiants par défaut de l'application
// (`gcloud auth application-default login`) :
//   node scripts/fiches-import.mjs           simulation, rien n'est écrit
//   node scripts/fiches-import.mjs --write   écrit pour de bon
//   … --series                               les séries : `series.jsonl` vers
//                                            `seriesFiches` et son paquet
//
// Rejouable sans risque : chaque document porte l'empreinte de sa fiche, et
// une fiche dont l'empreinte n'a pas changé n'est pas réécrite. Un film que le
// modèle ne connaît pas (`connu: 0`) n'a pas de document : il garde ses labels
// TMDB. Le script ne supprime rien. Hors de `src`, il n'est ni compilé ni
// déployé.

import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {initializeApp, applicationDefault} from 'firebase-admin/app';
import {FieldValue, getFirestore} from 'firebase-admin/firestore';

// Le paquet est encodé par le code du serveur (`npm run build` avant).
const require = createRequire(import.meta.url);
const Q = require('../lib/cinematch/facettes.js');
// Les films et les séries ne se mélangent jamais : leurs identifiants TMDB se
// recoupent.
const SERIES = process.argv.includes('--series');
const PACK = SERIES ? 'seriesFichesPack/current' : 'filmFichesPack/current';
// Un document Firestore tient au plus 1 Mio.
const PACK_MAX_BYTES = 900 * 1024;

const WRITE = process.argv.includes('--write');
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'cinechill-a762b';
const COLLECTION = SERIES ? 'seriesFiches' : 'filmFiches';
const WHAT = SERIES ? 'séries' : 'films';
const BATCH_SIZE = 400;
const READ_CHUNK = 300;

const source = join(dirname(fileURLToPath(import.meta.url)),
    '..', '..', 'fiches', 'fiches', SERIES ? 'series.jsonl' : 'toutes.jsonl');
if (!existsSync(source)) {
  console.error(`Introuvable : ${source}\nLancer d'abord, depuis fiches/ : node outils/bilan.mjs --assembler`);
  process.exit(2);
}

/**
 * Le document d'une fiche. Le champ `manque` (étiquettes réclamées par le
 * modèle) reste dans le dépôt : il sert au chantier, pas au moteur.
 * @param {object} fiche Une ligne de `toutes.jsonl`.
 * @return {object} Le document, empreinte comprise.
 */
function documentOf(fiche) {
  const body = {
    id: fiche.id,
    connu: fiche.connu,
    mesures: fiche.mesures,
    fin: fiche.fin,
    facettes: fiche.facettes.map((f) => ({type: f.type, etiquette: f.etiquette, formule: f.formule})),
    // Les étiquettes à plat, « type|étiquette », pour interroger par étiquette.
    etiquettes: fiche.facettes.map((f) => `${f.type}|${f.etiquette}`),
    source: fiche.source ?? 'memoire',
    modele: fiche._.modele,
    vocabulaire: fiche._.vocabulaire,
    consigne: fiche._.consigne,
    lot: fiche._.lot,
    date: fiche._.date,
  };
  const empreinte = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
  return {...body, empreinte};
}

const lines = readFileSync(source, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const documents = lines.filter((f) => f.connu > 0).map(documentOf);
const unknown = lines.length - documents.length;
const seen = new Set();
for (const d of documents) {
  if (seen.has(d.id)) {
    console.error(`Identifiant en double : ${d.id}`);
    process.exit(2);
  }
  seen.add(d.id);
}

const pack = Q.encodePack(documents);
const packBytes = Buffer.byteLength(JSON.stringify(pack));
if (packBytes > PACK_MAX_BYTES) {
  console.error(`Paquet trop lourd pour un document : ${packBytes} octets`);
  process.exit(2);
}
if (Q.decodePack(pack).size !== documents.length) {
  console.error('Le paquet relu ne rend pas toutes les fiches');
  process.exit(2);
}

initializeApp({credential: applicationDefault(), projectId: PROJECT_ID});
const db = getFirestore();
const collection = db.collection(COLLECTION);

// Les empreintes déjà en base, lues par paquets.
const existing = new Map();
for (let i = 0; i < documents.length; i += READ_CHUNK) {
  const refs = documents.slice(i, i + READ_CHUNK).map((d) => collection.doc(String(d.id)));
  const snaps = await db.getAll(...refs, {fieldMask: ['empreinte']});
  for (const s of snaps) if (s.exists) existing.set(s.id, s.get('empreinte'));
}

const created = documents.filter((d) => !existing.has(String(d.id)));
const changed = documents.filter((d) => existing.has(String(d.id)) &&
  existing.get(String(d.id)) !== d.empreinte);
const same = documents.length - created.length - changed.length;

console.log(`${lines.length} fiches lues, ${unknown} sans document (inconnu du modèle)`);
console.log(`à créer ${created.length}, à remplacer ${changed.length}, inchangées ${same}`);
console.log(`paquet des moteurs : ${documents.length} ${WHAT}, ${pack.labels.length} étiquettes, ${packBytes} octets`);

if (!WRITE) {
  console.log('Simulation : rien n\'a été écrit. Relancer avec --write pour écrire.');
  process.exit(0);
}

const todo = [...created, ...changed];
for (let i = 0; i < todo.length; i += BATCH_SIZE) {
  const batch = db.batch();
  for (const d of todo.slice(i, i + BATCH_SIZE)) batch.set(collection.doc(String(d.id)), d);
  await batch.commit();
  console.log(`écrit ${Math.min(i + BATCH_SIZE, todo.length)} / ${todo.length}`);
}
console.log(`${COLLECTION} : ${todo.length} documents écrits dans ${PROJECT_ID}`);
// Le paquet en dernier : un moteur ne voit une fiche qu'une fois son document
// écrit, pour que le film de départ ait toujours ses formules.
await db.doc(PACK).set({...pack, count: documents.length, builtAt: FieldValue.serverTimestamp()});
console.log(`${PACK} écrit`);
