/* ===================================================================== *
 *  Les réponses de TMDB gardées dans Firestore, pour toutes les instances
 *
 *  Le cache en mémoire d'`index.ts` meurt avec l'instance qui le porte :
 *  après quelques minutes sans visite, tout est redemandé à TMDB. Ici, une
 *  fiche ouverte par quelqu'un est servie à tous les autres.
 *
 *  N'y entre que ce qu'un écran affiche. Les lectures de masse (la carte,
 *  les fiches du moteur) n'y passent pas : elles ont leurs propres
 *  documents, et y écriraient des dizaines de milliers d'entrées.
 *
 *  Un document `tmdbCache/{empreinte de l'URL}` porte deux dates :
 *  - `freshUntil` : passé ce moment, la réponse est redemandée à TMDB ;
 *  - `expireAt` : Firestore efface le document (règle TTL, posée dans
 *    `firestore.indexes.json`). Entre les deux, elle ne sert que si TMDB ne
 *    répond pas. Les conditions de TMDB interdisent de garder ses données
 *    plus de six mois : on en est loin.
 * ===================================================================== */

import {createHash} from 'crypto';
import {promisify} from 'util';
import {gunzip, gzip} from 'zlib';
import {Firestore, Timestamp} from 'firebase-admin/firestore';

const zip = promisify(gzip);
const unzip = promisify(gunzip);

export type Payload = Record<string, unknown>;

const COLLECTION = 'tmdbCache';
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

/** Les listes bougent dans la journée ; les offres, d'un jour à l'autre. */
const LISTING_MS = 6 * HOUR;
const DAILY_MS = DAY;
/** Ce qui ne change presque plus : film sorti, saison finie, saga. */
const SETTLED_MS = 30 * DAY;
const CATALOGUE_MS = 7 * DAY;
/** Un film sorti depuis moins longtemps reçoit encore notes et vidéos. */
const SETTLED_AFTER_DAYS = 90;
/** Ce qu'on garde, périmé, pour le jour où TMDB ne répond pas. */
const SPARE_MS = 30 * DAY;
/** Firestore refuse un document de plus d'un mégaoctet. */
const MAX_BYTES = 900 * 1000;

/**
 * Vrai si cette date `YYYY-MM-DD` est passée depuis assez longtemps.
 * @param {unknown} date Date TMDB.
 * @param {number} now Maintenant, en millisecondes.
 * @return {boolean} Faux aussi pour une date absente ou à venir.
 */
function isSettled(date: unknown, now: number): boolean {
  if (typeof date !== 'string' || !date) return false;
  const at = Date.parse(date);
  return Number.isFinite(at) && now - at > SETTLED_AFTER_DAYS * DAY;
}

/**
 * Combien de temps une réponse reste vraie. Zéro : on ne la garde pas.
 * @param {string} path Chemin TMDB appelé.
 * @param {Payload} payload La réponse.
 * @param {number} now Maintenant, en millisecondes.
 * @return {number} Durée en millisecondes.
 */
export function lifetimeOf(
    path: string, payload: Payload, now: number,
): number {
  // Une liste vide vient d'un genre ou d'une plateforme qui n'existe pas.
  if (Array.isArray(payload.results) && payload.results.length === 0) return 0;
  if (path.endsWith('/watch/providers')) return DAILY_MS;
  if (/^\/(genre|collection)\//.test(path)) return SETTLED_MS;
  // Le catalogue des plateformes : une nouvelle venue attend une semaine.
  if (path.startsWith('/watch/providers')) return CATALOGUE_MS;
  if (/^\/person\/\d+$/.test(path)) return DAILY_MS;
  if (/^\/movie\/\d+$/.test(path)) {
    return isSettled(payload.release_date, now) ? SETTLED_MS : DAILY_MS;
  }
  // La fiche d'une série porte aussi ses plateformes : jamais plus d'un jour.
  if (/^\/tv\/\d+$/.test(path)) return DAILY_MS;
  if (/^\/tv\/\d+\/season\/\d+$/.test(path)) {
    const episodes = Array.isArray(payload.episodes) ?
      payload.episodes as {air_date?: unknown}[] : [];
    return episodes.length > 0 &&
      episodes.every((episode) => isSettled(episode.air_date, now)) ?
      SETTLED_MS : DAILY_MS;
  }
  return LISTING_MS;
}

/** Ce qu'une lecture a donné : la réponse rendue, et d'où elle vient. */
export interface Served {
  payload: Payload;
  /** Vrai si TMDB n'a pas répondu et qu'une réponse périmée a servi. */
  stale: boolean;
}

/**
 * Rend la réponse gardée, ou la demande à TMDB et la garde.
 *
 * Le stockage n'est jamais une raison d'échouer : une lecture ou une
 * écriture Firestore ratée laisse passer la réponse de TMDB.
 * @param {Firestore} db Firestore.
 * @param {string} url Adresse complète, langue comprise. Sans le jeton.
 * @param {string} path Chemin TMDB, qui décide de la durée.
 * @param {function(): Promise<Payload>} load L'appel à TMDB.
 * @param {function(unknown): boolean} isGone Vrai si l'erreur dit que la
 *   page n'existe plus : la réponse périmée ne sert pas alors.
 * @param {function(string, unknown): void} warn Journal.
 * @return {Promise<Served>} La réponse.
 */
export async function serve(
    db: Firestore,
    url: string,
    path: string,
    load: () => Promise<Payload>,
    isGone: (error: unknown) => boolean,
    warn: (message: string, error: unknown) => void,
): Promise<Served> {
  const id = createHash('sha256').update(url).digest('hex');
  const ref = db.collection(COLLECTION).doc(id);

  let kept: Payload | null = null;
  let isFresh = false;
  try {
    const snap = await ref.get();
    const body: unknown = snap.get('body');
    const freshUntil: unknown = snap.get('freshUntil');
    if (Buffer.isBuffer(body)) {
      kept = JSON.parse((await unzip(body)).toString('utf8')) as Payload;
      isFresh = freshUntil instanceof Timestamp &&
        freshUntil.toMillis() > Date.now();
    }
  } catch (error) {
    warn('tmdb store: read failed', error);
  }
  if (kept && isFresh) return {payload: kept, stale: false};

  let payload: Payload;
  try {
    payload = await load();
  } catch (error) {
    if (!kept || isGone(error)) throw error;
    warn('tmdb store: served stale', error);
    return {payload: kept, stale: true};
  }

  const now = Date.now();
  const lifetime = lifetimeOf(path, payload, now);
  if (lifetime > 0) {
    try {
      const body = await zip(JSON.stringify(payload));
      if (body.length <= MAX_BYTES) {
        // Attendue : après la réponse, l'instance n'a plus de processeur et
        // l'écriture se perdrait.
        await ref.set({
          url,
          body,
          freshUntil: Timestamp.fromMillis(now + lifetime),
          expireAt: Timestamp.fromMillis(now + lifetime + SPARE_MS),
        });
      }
    } catch (error) {
      warn('tmdb store: write failed', error);
    }
  }
  return {payload, stale: false};
}
