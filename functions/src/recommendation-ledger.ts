/**
 * Où sont passées les recommandations acceptées.
 *
 * Accepter une recommandation copie le nom, la photo et l'identifiant de
 * l'ami dans la watchlist, puis dans la galerie. Rien ne permettait de les
 * retrouver quand cet ami supprimait son compte : son nom restait chez les
 * autres. Chaque acceptation laisse donc une ligne chez lui, dans
 * `users/{ami}/recommendedTo/{destinataire}_{titre}`.
 *
 * Les acceptations d'avant ce registre y entrent par
 * `scripts/recommenders-backfill.mjs`, à lancer une fois.
 */
import {
  DocumentReference, Firestore, Timestamp,
} from 'firebase-admin/firestore';

export const LEDGER_COLLECTION = 'recommendedTo';

/** Combien de listes on corrige à la fois. */
const DETACH_CONCURRENCY = 20;

/**
 * La ligne d'une recommandation acceptée.
 * @param {Firestore} db Firestore.
 * @param {string} fromUid Celui qui recommande.
 * @param {string} toUid Celui qui a accepté.
 * @param {string} itemId Le titre.
 * @return {Object} Où l'écrire, et quoi.
 */
export function line(
    db: Firestore, fromUid: string, toUid: string, itemId: string,
) {
  return {
    ref: db.collection('users').doc(fromUid).collection(LEDGER_COLLECTION)
        .doc(`${toUid}_${itemId}`),
    data: {uid: toUid, itemId, at: Timestamp.now()},
  };
}

/**
 * Les identifiants des amis nommés dans un `recommendedBy`.
 * @param {unknown} recommendedBy Le champ, tel que stocké.
 * @return {string[]} Leurs comptes, sans doublon.
 */
export function namedIn(recommendedBy: unknown): string[] {
  if (!Array.isArray(recommendedBy)) return [];
  return [...new Set(recommendedBy
      .map((row) => (row as {uid?: unknown} | null)?.uid)
      .filter((uid): uid is string => typeof uid === 'string' && !!uid))];
}

/**
 * Retire un compte des listes où il est nommé. Le film, lui, y reste.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte sur le point d'être supprimé.
 * @return {Promise<void>}
 */
export async function detach(db: Firestore, uid: string): Promise<void> {
  const lines = await db.collection('users').doc(uid)
      .collection(LEDGER_COLLECTION).get();
  const refs: DocumentReference[] = [];
  for (const doc of lines.docs) {
    const to = doc.get('uid');
    const itemId = doc.get('itemId');
    if (typeof to !== 'string' || typeof itemId !== 'string') continue;
    const userRef = db.collection('users').doc(to);
    for (const list of ['watchlist', 'gallery']) {
      refs.push(userRef.collection(list).doc(itemId));
    }
  }
  for (let i = 0; i < refs.length; i += DETACH_CONCURRENCY) {
    await Promise.all(refs.slice(i, i + DETACH_CONCURRENCY)
        .map((ref) => db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const rows = snap.get('recommendedBy');
          if (!Array.isArray(rows)) return;
          const others = rows.filter((row) => row?.uid !== uid);
          if (others.length === rows.length) return;
          tx.update(ref, {recommendedBy: others});
        })));
  }
}
