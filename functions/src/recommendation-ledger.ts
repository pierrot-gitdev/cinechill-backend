/**
 * Où sont passées les recommandations qui ont eu une réponse.
 *
 * Accepter une recommandation copie le nom, la photo et l'identifiant de
 * l'ami dans la watchlist, puis dans la galerie. Rien ne permettait de les
 * retrouver quand cet ami supprimait son compte : son nom restait chez les
 * autres. Chaque réponse laisse donc une ligne chez lui, dans
 * `users/{ami}/recommendedTo/{destinataire}_{titre}`.
 *
 * Un refus y laisse la même ligne : la suggestion, elle, est effacée, et
 * l'ami pouvait renvoyer le film aussitôt, avec une notification à chaque
 * fois. Voir `isRecent`.
 *
 * Les acceptations d'avant ce registre y entrent par
 * `scripts/recommenders-backfill.mjs`, à lancer une fois.
 */
import {
  DocumentReference, Firestore, Timestamp,
} from 'firebase-admin/firestore';

export const LEDGER_COLLECTION = 'recommendedTo';

/** Combien de listes on corrige à la fois. */
const REWRITE_CONCURRENCY = 20;

/** Un même film ne se recommande pas deux fois au même ami avant ce délai. */
const AGAIN_AFTER_MS = 90 * 24 * 3600 * 1000;

/**
 * Dit si une réponse est trop récente pour renvoyer le même film.
 * @param {unknown} at La date de la ligne, telle que stockée.
 * @return {boolean} Vrai pendant 90 jours.
 */
export function isRecent(at: unknown): boolean {
  return at instanceof Timestamp &&
    Date.now() - at.toMillis() < AGAIN_AFTER_MS;
}

/**
 * La ligne d'une recommandation qui a eu une réponse.
 * @param {Firestore} db Firestore.
 * @param {string} fromUid Celui qui recommande.
 * @param {string} toUid Celui qui a répondu.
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

/** Une entrée de `recommendedBy`. */
type Row = Record<string, unknown>;

/**
 * Récrit les entrées d'un compte dans les listes où il est nommé.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte nommé.
 * @param {function(Row): ?Row} change L'entrée à écrire, ou null pour la
 *   retirer.
 * @param {string} onlyFor Se limiter aux listes de ce compte.
 * @return {Promise<void>}
 */
async function rewrite(
    db: Firestore, uid: string, change: (row: Row) => Row | null,
    onlyFor?: string,
): Promise<void> {
  const all = db.collection('users').doc(uid).collection(LEDGER_COLLECTION);
  const lines = await (onlyFor ? all.where('uid', '==', onlyFor) : all).get();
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
  for (let i = 0; i < refs.length; i += REWRITE_CONCURRENCY) {
    await Promise.all(refs.slice(i, i + REWRITE_CONCURRENCY)
        .map((ref) => db.runTransaction(async (tx) => {
          const rows = (await tx.get(ref)).get('recommendedBy');
          if (!Array.isArray(rows) || !rows.some((row) => row?.uid === uid)) {
            return;
          }
          tx.update(ref, {
            recommendedBy: rows
                .map((row) => row?.uid === uid ? change(row) : row)
                .filter((row) => row !== null),
          });
        })));
  }
}

/**
 * Retire un compte des listes où il est nommé. Le film, lui, y reste.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte supprimé, ou bloqué.
 * @param {string} onlyFor Se limiter aux listes de ce compte.
 * @return {Promise<void>}
 */
export function detach(
    db: Firestore, uid: string, onlyFor?: string,
): Promise<void> {
  return rewrite(db, uid, () => null, onlyFor);
}

/**
 * Donne sa nouvelle photo à un compte partout où il est nommé : l'ancienne
 * adresse ne répond plus. Les recommandations en attente la portent aussi.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @param {?string} avatarURL La nouvelle adresse, ou null sans photo.
 * @return {Promise<void>}
 */
export async function refreshAvatar(
    db: Firestore, uid: string, avatarURL: string | null,
): Promise<void> {
  const pending = await db.collectionGroup('suggestions')
      .where('fromUid', '==', uid).select().get();
  const writer = db.bulkWriter();
  // Une réponse arrivée entre-temps a effacé la suggestion : rien à corriger.
  writer.onWriteError(() => false);
  for (const doc of pending.docs) {
    writer.update(doc.ref, {fromAvatarURL: avatarURL}).catch(() => undefined);
  }
  await Promise.all([
    writer.close(), rewrite(db, uid, (row) => ({...row, avatarURL})),
  ]);
}
