// Écrit le nombre de films vus des profils restés à zéro : un pseudo pris
// après avoir rangé ses films partait de 0, et les listes disaient « Aucun
// film vu ». À lancer une fois, après le déploiement.
//
// Depuis `functions/`, avec des identifiants par défaut de l'application
// (`gcloud auth application-default login`) :
//   node scripts/gallery-count-backfill.mjs           simulation
//   node scripts/gallery-count-backfill.mjs --write   écrit pour de bon
//
// Rejouable sans risque. N'affiche que des comptes, jamais un nom.

import {initializeApp, applicationDefault} from 'firebase-admin/app';
import {getFirestore} from 'firebase-admin/firestore';

const WRITE = process.argv.includes('--write');
const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'cinechill-a762b';

initializeApp(process.env.FIRESTORE_EMULATOR_HOST ?
    {projectId: PROJECT_ID} :
    {projectId: PROJECT_ID, credential: applicationDefault()});
const db = getFirestore();

const profiles = await db.collection('publicProfiles')
    .where('galleryCount', '==', 0).get();
let fixed = 0;
for (const profile of profiles.docs) {
  const films = await db.collection('users').doc(profile.id)
      .collection('gallery').where('mediaType', '==', 'movie').count().get();
  const galleryCount = films.data().count;
  if (galleryCount === 0) continue;
  fixed++;
  if (WRITE) await profile.ref.update({galleryCount});
}

console.log(`${profiles.size} profils à zéro, ${fixed} à corriger` +
  (WRITE ? ' : écrit.' : '. Relancer avec --write pour écrire.'));
