/**
 * Les recommandations restées sans réponse quand le film est rangé ailleurs.
 *
 * On reçoit une recommandation, on ouvre la fiche, on touche « À voir » : le
 * film entrait dans la watchlist, mais la recommandation attendait toujours
 * une réponse et l'ami n'en savait rien. Ranger le film y répond.
 *
 * Chaque chemin qui range un titre cherche ici ce qui l'attendait, reprend
 * les noms dans `recommendedBy`, puis efface les recommandations dans la même
 * écriture.
 */
import {
  DocumentReference, Timestamp, Transaction, WriteBatch,
} from 'firebase-admin/firestore';
import * as ledger from './recommendation-ledger';

/** La limite d'un `in` de Firestore. */
const IN_LIMIT = 30;

/** Une recommandation en attente, et l'ami qui l'a envoyée. */
export interface Pending {
  ref: DocumentReference;
  itemId: string;
  title: string;
  fromUid: string;
  /** L'entrée à ajouter à `recommendedBy`. */
  recommender: Record<string, unknown>;
}

/**
 * Les recommandations en attente pour ces titres.
 * @param {DocumentReference} userRef Le compte qui les a reçues.
 * @param {string[]} itemIds Les titres qu'il range.
 * @return {Promise<Pending[]>} Une par ami et par titre.
 */
export async function find(
    userRef: DocumentReference, itemIds: string[],
): Promise<Pending[]> {
  const ids = [...new Set(itemIds)];
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += IN_LIMIT) {
    chunks.push(ids.slice(i, i + IN_LIMIT));
  }
  const pages = await Promise.all(chunks.map((chunk) =>
    userRef.collection('suggestions').where('item.id', 'in', chunk).get()));
  const at = Timestamp.now();
  return pages.flatMap((page) => page.docs).flatMap((doc) => {
    const fromUid = doc.get('fromUid');
    const title = doc.get('item.title');
    if (typeof fromUid !== 'string' || typeof title !== 'string') return [];
    return [{
      ref: doc.ref, itemId: doc.get('item.id') as string, title, fromUid,
      recommender: {
        uid: fromUid,
        displayName: doc.get('fromDisplayName') ?? null,
        avatarURL: doc.get('fromAvatarURL') ?? null,
        at,
      },
    }];
  });
}

/**
 * Répond aux recommandations, dans l'écriture qui range le titre.
 * @param {WriteBatch | Transaction} writer L'écriture en cours.
 * @param {DocumentReference} userRef Le compte qui les a reçues.
 * @param {Pending[]} pending Celles que le geste vient de régler.
 */
export function settle(
    writer: WriteBatch | Transaction, userRef: DocumentReference,
    pending: Pending[],
): void {
  const batch = writer as WriteBatch;
  for (const {ref, itemId, fromUid} of pending) {
    batch.delete(ref);
    const line = ledger.line(userRef.firestore, fromUid, userRef.id, itemId);
    batch.set(line.ref, line.data);
  }
}
