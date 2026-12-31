// Recompte ce que chaque profil a vu : un par film, un par série. Le nombre ne
// comptait que les films, et restait à zéro pour un pseudo pris après avoir
// rangé ses films. À lancer une fois, après le déploiement.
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
    .select('galleryCount').get();
let fixed = 0;
for (const profile of profiles.docs) {
  const gallery = db.collection('users').doc(profile.id).collection('gallery');
  const [films, seasons] = await Promise.all([
    gallery.where('mediaType', '==', 'movie').count().get(),
    gallery.where('mediaType', '==', 'tv').select('tmdbId').get(),
  ]);
  const galleryCount = films.data().count +
    new Set(seasons.docs.map((doc) => doc.get('tmdbId'))).size;
  if (profile.get('galleryCount') === galleryCount) continue;
  fixed++;
  if (WRITE) await profile.ref.update({galleryCount});
}

console.log(`${profiles.size} profils, ${fixed} à corriger` +
  (WRITE ? ' : écrit.' : '. Relancer avec --write pour écrire.'));
