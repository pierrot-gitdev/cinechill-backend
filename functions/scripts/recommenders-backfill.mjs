// Range dans le registre `recommendedTo` les recommandations acceptées avant
// lui, et retire des listes le nom des comptes déjà supprimés.
// À lancer une fois, après son déploiement.
//
// Depuis `functions/`, avec des identifiants par défaut de l'application
// (`gcloud auth application-default login`) :
//   npm run build
//   node scripts/recommenders-backfill.mjs           simulation
//   node scripts/recommenders-backfill.mjs --write   écrit pour de bon
//
// Rejouable sans risque. N'affiche que des comptes, jamais un nom.

import {createRequire} from 'node:module';
import {initializeApp, applicationDefault} from 'firebase-admin/app';
import {getAuth} from 'firebase-admin/auth';
import {getFirestore} from 'firebase-admin/firestore';

const require = createRequire(import.meta.url);
const L = require('../lib/recommendation-ledger.js');

const WRITE = process.argv.includes('--write');
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'cinechill-a762b';

initializeApp(process.env.FIRESTORE_EMULATOR_HOST ?
    {projectId: PROJECT_ID} :
    {projectId: PROJECT_ID, credential: applicationDefault()});
const db = getFirestore();

const found = [];
for (const user of await db.collection('users').listDocuments()) {
  for (const list of ['watchlist', 'gallery']) {
    const snap = await user.collection(list).select('recommendedBy').get();
    for (const doc of snap.docs) {
      const friends = L.namedIn(doc.get('recommendedBy'));
      if (friends.length > 0) found.push({ref: doc.ref, to: user.id, friends});
    }
  }
}

const named = [...new Set(found.flatMap((row) => row.friends))];
const alive = new Set();
for (let i = 0; i < named.length; i += 100) {
  const page = await getAuth().getUsers(
      named.slice(i, i + 100).map((uid) => ({uid})));
  for (const user of page.users) alive.add(user.uid);
}

let lines = 0;
let cleaned = 0;
for (const {ref, to, friends} of found) {
  const gone = friends.filter((uid) => !alive.has(uid));
  const kept = friends.filter((uid) => alive.has(uid));
  lines += kept.length;
  if (gone.length > 0) cleaned++;
  if (!WRITE) continue;
  for (const friend of kept) {
    const line = L.line(db, friend, to, ref.id);
    await line.ref.set(line.data);
  }
  if (gone.length === 0) continue;
  await db.runTransaction(async (tx) => {
    const rows = (await tx.get(ref)).get('recommendedBy');
    if (!Array.isArray(rows)) return;
    tx.update(ref, {
      recommendedBy: rows.filter((row) => !gone.includes(row?.uid)),
    });
  });
}
console.log(`${found.length} titres recommandés, ${lines} lignes au registre, ` +
    `${cleaned} titres à débarrasser d'un compte supprimé.`);
console.log(WRITE ? 'Écrit.' : 'Simulation : rien n\'est écrit.');
