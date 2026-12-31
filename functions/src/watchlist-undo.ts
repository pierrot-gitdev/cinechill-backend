/**
 * Annuler une sortie de la watchlist.
 *
 * Retirer un titre, ou le dire vu par erreur, effaçait son entrée : l'ami
 * qui le recommandait, la vidéo d'origine, la date et l'épisode en cours ne
 * revenaient pas en le remettant. L'entrée est donc gardée un jour dans
 * `users/{uid}/removedWatchlist/{id}`, le temps qu'on change d'avis, puis
 * Firestore l'efface (règle `ttl` de `firestore.indexes.json`).
 */
import {
  DocumentReference, DocumentSnapshot, FieldValue, Timestamp,
} from 'firebase-admin/firestore';

/** Au-delà, l'entrée n'est plus rendue, même si le document est encore là. */
const UNDO_WINDOW_MS = 24 * 3600 * 1000;

export const REMOVED_COLLECTION = 'removedWatchlist';

/**
 * L'écriture qui garde une entrée au moment où elle sort de la watchlist.
 * @param {DocumentReference} userRef Le compte.
 * @param {DocumentSnapshot} queued L'entrée, qui doit exister.
 * @param {string} by Le geste qui la sort : `seen` ou `none`.
 * @param {?DocumentSnapshot} gallery L'entrée de galerie d'avant le geste.
 * @param {Timestamp} now L'instant du geste.
 * @return {Object} Où écrire, et quoi.
 */
export function keep(
    userRef: DocumentReference, queued: DocumentSnapshot,
    by: 'seen' | 'none', gallery: DocumentSnapshot | null, now: Timestamp,
) {
  return {
    ref: userRef.collection(REMOVED_COLLECTION).doc(queued.id),
    data: {
      entry: queued.data() ?? {},
      by,
      wasInGallery: gallery?.exists === true,
      viewCount: gallery?.get('viewCount') ?? null,
      lastSeenAt: gallery?.get('lastSeenAt') ?? null,
      expireAt: Timestamp.fromMillis(now.toMillis() + UNDO_WINDOW_MS),
    },
  };
}

/**
 * Remet une entrée telle qu'elle était, et défait ce que le geste avait
 * écrit : le film ajouté à la galerie, la vue de plus d'un film à revoir, la
 * série notée comme abandonnée.
 * @param {DocumentReference} userRef Le compte.
 * @param {string} entryId L'entrée.
 * @return {Promise<boolean>} Faux s'il n'y a rien à rendre : l'appelant
 *   suit alors le chemin ordinaire.
 */
export async function restore(
    userRef: DocumentReference, entryId: string,
): Promise<boolean> {
  const keptRef = userRef.collection(REMOVED_COLLECTION).doc(entryId);
  const watchlistRef = userRef.collection('watchlist').doc(entryId);
  const galleryRef = userRef.collection('gallery').doc(entryId);
  return userRef.firestore.runTransaction(async (tx) => {
    const [kept, queued, gallery] = await tx.getAll(
        keptRef, watchlistRef, galleryRef);
    // Une seconde demande, après une réponse perdue : c'est déjà fait.
    if (queued.exists) return true;
    const until = kept.get('expireAt');
    const entry = kept.get('entry');
    if (!(until instanceof Timestamp) || !entry ||
      until.toMillis() < Date.now()) return false;

    const wasInGallery = kept.get('wasInGallery') === true;
    if (kept.get('by') === 'seen') {
      if (!wasInGallery) {
        tx.delete(galleryRef);
      } else if (gallery.exists) {
        tx.update(galleryRef, {
          viewCount: kept.get('viewCount') ?? FieldValue.delete(),
          lastSeenAt: kept.get('lastSeenAt') ?? FieldValue.delete(),
        });
      }
    } else if (gallery.exists && !wasInGallery) {
      // Vu depuis, sur un autre appareil : le remettre à voir l'ôterait de
      // la galerie avec son avis.
      return true;
    }
    tx.set(watchlistRef, entry);
    tx.delete(keptRef);
    if (entry.mediaType === 'tv') {
      tx.set(userRef.collection('taste').doc('seriesAbandons'), {
        [String(entry.tmdbId)]: FieldValue.delete(),
      }, {merge: true});
    }
    return true;
  });
}
