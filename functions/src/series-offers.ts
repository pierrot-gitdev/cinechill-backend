/* ===================================================================== *
 *  Où se voit chaque série fichée, pays par pays
 *
 *  CinéMatch cherche les séries les plus proches de celle qu'on a choisie,
 *  parmi les quelque 4 200 fichées. Demander à TMDB où se voit chacune
 *  pendant la soirée prendrait des milliers d'appels ; un relevé par semaine
 *  suffit à écarter celles qui ne sont pas sur les plateformes de la
 *  personne. Il ne fait que ce tri : les offres des séries retenues sont
 *  relues le soir même (`withCurrentOffers`).
 *
 *  `seriesOffers/{pays}` : `{updatedAt, byProvider}`, où `byProvider` est
 *  le JSON de `{plateforme: [séries]}` : en champs, Firestore indexerait
 *  chaque série une à une.
 * ===================================================================== */

import {Firestore, Timestamp} from 'firebase-admin/firestore';

const COLLECTION = 'seriesOffers';
/** Un relevé plus vieux ne trie plus rien : la tâche a dû échouer. */
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
/** Au-delà de cette part de séries illisibles, on garde le relevé d'avant. */
const MAX_FAILED_SHARE = 0.05;
const MEMORY_MS = 60 * 60 * 1000;

type ByProvider = Record<string, number[]>;
const memory = new Map<string, {value: ByProvider | null; at: number}>();

/**
 * Les séries visibles sur ces plateformes, dans ce pays.
 * @param {Firestore} db Firestore.
 * @param {string} region Le pays, `FR`.
 * @param {number[]} platformIds Les plateformes ; vide pour toutes.
 * @param {number} now L'instant de la lecture.
 * @return {Promise<?Set<number>>} Les séries, ou null sans relevé récent.
 */
export async function loadOffered(
    db: Firestore, region: string, platformIds: number[], now = Date.now(),
): Promise<Set<number> | null> {
  let hit = memory.get(region);
  if (!hit || now - hit.at > MEMORY_MS) {
    const snap = await db.collection(COLLECTION).doc(region).get();
    const updatedAt = snap.get('updatedAt');
    const recent = updatedAt instanceof Timestamp &&
      now - updatedAt.toMillis() < MAX_AGE_MS;
    hit = {value: recent ?
      JSON.parse(snap.get('byProvider')) as ByProvider : null, at: now};
    // Un relevé absent se redemande à la soirée suivante.
    if (hit.value) memory.set(region, hit);
  }
  if (!hit.value) return null;
  const lists = platformIds.length === 0 ? Object.values(hit.value) :
    platformIds.map((id) => (hit?.value ?? {})[String(id)] ?? []);
  return new Set(lists.flat());
}

/**
 * Relève les offres de toutes ces séries et écrit un document par pays.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Les séries fichées.
 * @param {Function} read Le champ `watch/providers` d'une série, null si elle
 *   n'existe plus.
 * @param {Function} offersOf Les plateformes où elle est incluse, par pays.
 * @param {number} concurrency Appels en même temps.
 * @return {Promise<Object>} Séries lues, illisibles, et pays écrits.
 */
export async function refreshOffers(
    db: Firestore, ids: number[],
    read: (id: number) => Promise<Record<string, unknown> | null>,
    offersOf: (providers: unknown, region: string) => number[],
    concurrency = 12,
): Promise<{read: number; failed: number; regions: number}> {
  const regions = new Map<string, Map<number, number[]>>();
  let failed = 0;
  let at = 0;
  const work = async (): Promise<void> => {
    while (at < ids.length) {
      const id = ids[at++];
      try {
        const providers = await read(id);
        const byRegion = providers?.results as
          Record<string, unknown> | undefined;
        for (const region of Object.keys(byRegion ?? {})) {
          for (const provider of offersOf(providers, region)) {
            const known = regions.get(region) ?? new Map<number, number[]>();
            regions.set(region, known);
            known.set(provider, [...(known.get(provider) ?? []), id]);
          }
        }
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({length: concurrency}, work));
  if (failed > ids.length * MAX_FAILED_SHARE) {
    throw new Error(`series offers: ${failed}/${ids.length} unreadable`);
  }

  const updatedAt = Timestamp.now();
  const writer = db.bulkWriter();
  const writes = [...regions].map(([region, byProvider]) =>
    writer.set(db.collection(COLLECTION).doc(region), {
      updatedAt,
      byProvider: JSON.stringify(Object.fromEntries(byProvider)),
    }));
  await writer.close();
  await Promise.all(writes);
  memory.clear();
  return {read: ids.length - failed, failed, regions: regions.size};
}
