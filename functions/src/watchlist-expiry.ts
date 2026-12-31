/**
 * Les 90 jours d'un film en watchlist (décision de Pierre, 13 décembre 2026).
 *
 * Un titre y reste 90 jours, sans nombre maximum, puis la quitte. Une seule
 * source de vérité : le champ `expiresAt` de `users/{uid}/watchlist/{id}`.
 * Absent, il n'y a pas de délai. Le délai d'un film pas encore sorti ne court
 * qu'à partir de sa sortie.
 *
 * Tous les chemins qui mettent un titre en watchlist écrivent `expiresAt`,
 * quel que soit le compte. Le départ, lui, est réservé aux comptes activés :
 * ceux dont l'app sait montrer le délai et le prolonger. Une ancienne app ne
 * dit rien du délai, elle verrait ses films disparaître sans explication.
 *
 * L'état du compte vit dans `users/{uid}/limits/watchlistExpiry`, avec les
 * autres compteurs du serveur : les règles le ferment au client, et il part
 * avec le compte.
 *
 *  - `activatedAt` : la première visite de la nouvelle app.
 *  - `announcedThrough` : toutes les échéances jusqu'à cette date ont eu leur
 *    notification. Une date par compte plutôt qu'une marque par film : rien à
 *    remettre à zéro quand un film est prolongé, son échéance la dépasse.
 *  - `announcedDay` : le jour de la dernière notification, pour n'en envoyer
 *    qu'une même si la tâche est rejouée.
 */

import * as logger from 'firebase-functions/logger';
import {
  DocumentData, DocumentReference, DocumentSnapshot, FieldValue, Firestore,
  QueryDocumentSnapshot, QuerySnapshot, Timestamp, UpdateData,
} from 'firebase-admin/firestore';
import {dayOf} from './metrics';
import {parseSeasonEntryId, SeasonSummary} from './series';

const DAY_MS = 24 * 3600 * 1000;
/** Ce qu'un titre passe dans la watchlist. */
const STAY_DAYS = 90;
/** Le départ est annoncé trois jours avant. */
const NOTICE_DAYS = 3;
/** Saison dont on ne sait rien aujourd'hui : on reposera la question. */
const SEASON_RECHECK_DAYS = 7;
/** Échéances lues d'un coup, et comptes traités ensemble. */
const PAGE_SIZE = 1000;
const ACCOUNT_CONCURRENCY = 10;
/** Départs par transaction, sous la limite de 500 écritures. */
const PURGE_CHUNK = 200;

/** Codes gRPC : le document n'existe plus, ou il a changé depuis la lecture. */
const NOT_FOUND = 5;
const FAILED_PRECONDITION = 9;

/**
 * Une date décalée.
 * @param {Timestamp} from La date de départ.
 * @param {number} days Nombre de jours.
 * @return {Timestamp} La date d'arrivée.
 */
function plusDays(from: Timestamp, days: number): Timestamp {
  return Timestamp.fromMillis(from.toMillis() + days * DAY_MS);
}

/**
 * 90 jours à partir d'un instant, ou d'une date à venir si elle est connue.
 * @param {Timestamp} from L'instant du geste.
 * @param {?string} opens Le jour où le titre peut se voir, `YYYY-MM-DD`.
 * @return {Timestamp} L'échéance.
 */
function deadlineFrom(from: Timestamp, opens: string | null = null): Timestamp {
  const at = opens ? Date.parse(`${opens}T12:00:00Z`) : NaN;
  return plusDays(Number.isFinite(at) && at > from.toMillis() ?
    Timestamp.fromMillis(at) : from, STAY_DAYS);
}

/** Ce qu'il faut savoir d'un titre pour dater son départ. */
interface DatedTitle {
  mediaType?: unknown;
  releaseDate?: unknown;
}

/**
 * La sortie d'un film qui n'est pas encore sorti. Une saison n'en a pas ici :
 * c'est son prochain épisode qui compte, voir `seasonMayLeave`.
 * @param {DatedTitle} title Le titre.
 * @param {Timestamp} now L'instant présent.
 * @return {?string} La date, ou null si le film est sorti ou sans date.
 */
function upcomingRelease(title: DatedTitle, now: Timestamp): string | null {
  const {mediaType, releaseDate} = title;
  return mediaType === 'movie' && typeof releaseDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) &&
    releaseDate > dayOf(now.toDate()) ? releaseDate : null;
}

/**
 * L'échéance d'un titre qui entre en watchlist, ou dont le délai repart.
 * @param {DatedTitle} title Le titre.
 * @param {Timestamp} now L'instant du geste.
 * @return {Timestamp} 90 jours plus tard, ou après la sortie du film.
 */
export function deadlineFor(title: DatedTitle, now: Timestamp): Timestamp {
  return deadlineFrom(now, upcomingRelease(title, now));
}

/**
 * Les champs d'une entrée qui datent son départ.
 * @param {DocumentSnapshot} snap L'entrée.
 * @return {DatedTitle} Son type et sa date de sortie.
 */
export function datedTitle(snap: DocumentSnapshot): DatedTitle {
  return {
    mediaType: snap.get('mediaType'), releaseDate: snap.get('releaseDate'),
  };
}

/**
 * L'état du compte.
 * @param {DocumentReference} userRef Le compte.
 * @return {DocumentReference} `limits/watchlistExpiry`.
 */
function stateRef(userRef: DocumentReference): DocumentReference {
  return userRef.collection('limits').doc('watchlistExpiry');
}

/**
 * Modifie une entrée si elle n'a pas bougé depuis sa lecture. Un geste de la
 * personne entre les deux a toujours raison.
 * @param {QueryDocumentSnapshot} doc L'entrée lue.
 * @param {UpdateData<DocumentData>} data Les champs à écrire.
 * @return {Promise<void>}
 */
async function updateUntouched(
    doc: QueryDocumentSnapshot, data: UpdateData<DocumentData>,
): Promise<void> {
  try {
    await doc.ref.update(data, {lastUpdateTime: doc.updateTime});
  } catch (error) {
    const code = (error as {code?: unknown}).code;
    if (code !== NOT_FOUND && code !== FAILED_PRECONDITION) throw error;
  }
}

/**
 * Active le délai pour un compte, à la première visite de la nouvelle app.
 *
 * Chaque entrée déjà là reçoit 90 jours à partir de cette visite, quelle que
 * soit sa date d'ajout (décision de Pierre) : la même règle pour tous les
 * titres, et rien ne part les premières semaines.
 *
 * Le compte n'est marqué qu'une fois toutes les entrées datées : coupée en
 * route, l'activation se rejoue à la visite suivante.
 * @param {DocumentReference} userRef Le compte.
 * @param {Timestamp} now L'instant de la visite.
 * @return {Promise<boolean>} Vrai si le compte vient d'être activé.
 */
export async function activate(
    userRef: DocumentReference, now = Timestamp.now(),
): Promise<boolean> {
  const ref = stateRef(userRef);
  if ((await ref.get()).get('activatedAt') instanceof Timestamp) return false;

  const entries = await userRef.collection('watchlist')
      .select('mediaType', 'releaseDate').get();
  const writer = userRef.firestore.bulkWriter();
  let failure: unknown = null;
  for (const doc of entries.docs) {
    const expiresAt = deadlineFor(datedTitle(doc), now);
    // Une entrée touchée entre-temps a reçu son échéance par ce geste.
    writer.update(doc.ref, {expiresAt}, {lastUpdateTime: doc.updateTime})
        .catch((error: {code?: unknown}) => {
          if (error.code !== NOT_FOUND && error.code !== FAILED_PRECONDITION) {
            failure = error;
          }
        });
  }
  await writer.close();
  if (failure) throw failure;
  await ref.set({activatedAt: now}, {merge: true});
  return true;
}

/**
 * « Garder 90 jours de plus » : l'échéance seule change.
 *
 * Si l'entrée n'est plus là, deux cas : elle vient de partir, et l'appelant
 * la recrée ; ou le film a été vu entre-temps, et la recréer l'arracherait à
 * la galerie avec son avis. Une notification vieille de deux jours suffit
 * pour tomber sur le second.
 * @param {DocumentReference} userRef Le compte.
 * @param {string} entryId L'entrée.
 * @return {Promise<string>} `renewed`, `seen` ou `gone`.
 */
export async function renew(
    userRef: DocumentReference, entryId: string,
): Promise<'renewed' | 'seen' | 'gone'> {
  const ref = userRef.collection('watchlist').doc(entryId);
  const renewed = await userRef.firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    tx.update(ref, {expiresAt: deadlineFor(datedTitle(snap), Timestamp.now())});
    return true;
  });
  if (renewed) return 'renewed';
  const seen = await userRef.collection('gallery').doc(entryId).get();
  return seen.exists ? 'seen' : 'gone';
}

/** Un titre sur le départ, tel que la notification le nomme. */
interface LeavingEntry {
  title: string;
  /** Le numéro de saison, ou null pour un film. */
  season: number | null;
  /** Jours entiers avant le départ, un au moins. */
  days: number;
}

/** La notification, dans les deux langues de l'app. */
export interface LeavingNotice {
  count: number;
  text: Record<'fr' | 'en', {title: string; body: string}>;
}

/**
 * Rédige l'annonce. Tous les titres partent d'habitude le même jour ; si un
 * passage de la tâche a manqué, les délais diffèrent et on donne le plus long.
 * @param {LeavingEntry[]} entries Les titres, un au moins.
 * @return {LeavingNotice} La notification.
 */
export function leavingNotice(entries: LeavingEntry[]): LeavingNotice {
  const count = entries.length;
  const days = Math.max(...entries.map((entry) => entry.days));
  const same = entries.every((entry) => entry.days === days);
  const whenFr = days === 1 ? 'demain' :
    `${same ? 'dans' : 'd\'ici'} ${days} jours`;
  const whenEn = days === 1 ? 'tomorrow' :
    `${same ? 'in' : 'within'} ${days} days`;
  const seasons = entries.filter((entry) => entry.season !== null).length;

  if (count === 1) {
    const {title, season} = entries[0];
    const nameFr = season === null ? title : `${title}, saison ${season},`;
    const nameEn = season === null ? title : `${title}, season ${season},`;
    return {count, text: {
      fr: {title: `${nameFr} quitte ta watchlist ${whenFr}`,
        body: `Tu peux garder ${season === null ? 'ce film' :
          'cette saison'} 90 jours de plus.`},
      en: {title: `${nameEn} leaves your watchlist ${whenEn}`,
        body: `You can keep this ${season === null ? 'movie' :
          'season'} for 90 more days.`},
    }};
  }
  const [nounFr, nounEn] = seasons === 0 ? ['films', 'movies'] :
    seasons === count ? ['saisons', 'seasons'] : ['titres', 'titles'];
  return {count, text: {
    fr: {title: `${count} ${nounFr} quittent ta watchlist ${whenFr}`,
      body: 'Tu peux les garder 90 jours de plus.'},
    en: {title: `${count} ${nounEn} leave your watchlist ${whenEn}`,
      body: 'You can keep them for 90 more days.'},
  }};
}

/** Ce que la tâche du soir demande au reste du serveur. */
export interface SweepServices {
  /** La saison telle que TMDB la connaît aujourd'hui. Peut lever. */
  season: (tvId: number, season: number) => Promise<SeasonSummary>;
  /** Envoie l'annonce. Ne lève pas. */
  announce: (uid: string, notice: LeavingNotice) => Promise<void>;
  /** Est-ce l'heure de ce compte ? Absent, tous passent. */
  isTurn?: (uid: string) => boolean;
}

/** Ce que la tâche du soir a fait, pour le journal. */
export interface SweepResult {
  read: number;
  accounts: number;
  removed: number;
  postponed: number;
  announced: number;
  /** Échéances retirées à des comptes jamais activés. */
  cleared: number;
  failed: number;
}

/**
 * Dit si une saison peut partir, et repousse son échéance sinon.
 *
 * Une saison dont l'épisode à lancer n'est pas sorti attend, comme la
 * personne : ses 90 jours partiront de la diffusion. Un épisode sorti le
 * reste, donc un « déjà sorti » rangé il y a trois mois suffit pour trancher.
 * Un « pas encore sorti », non : on le redemande à TMDB, et sans réponse on
 * garde la saison une semaine de plus.
 * @param {QueryDocumentSnapshot} doc L'entrée.
 * @param {SweepServices} services L'accès à TMDB.
 * @param {Timestamp} now L'instant du passage.
 * @return {Promise<boolean>} Vrai si elle peut partir.
 */
async function seasonMayLeave(
    doc: QueryDocumentSnapshot, services: SweepServices, now: Timestamp,
): Promise<boolean> {
  const entry = parseSeasonEntryId(doc.id);
  if (!entry) return true;
  const stored = doc.get('nextEpisode');
  const next = typeof stored === 'number' && stored > 0 ? stored : 1;
  if (Number(doc.get('airedEpisodes')) >= next) return true;

  let season: SeasonSummary;
  try {
    season = await services.season(entry.tvId, entry.season);
  } catch (error) {
    logger.warn('watchlist season check failed', {id: doc.id, error});
    await updateUntouched(
        doc, {expiresAt: plusDays(now, SEASON_RECHECK_DAYS)});
    return false;
  }
  // Ce qu'on vient d'apprendre se range : demain, la question ne se repose
  // pas.
  const {episodes, airedEpisodes, nextAirDate} = season;
  const fresh = {
    ...(episodes > 0 ? {episodes} : {}), airedEpisodes, nextAirDate,
  };
  if (airedEpisodes >= next) {
    await updateUntouched(doc, fresh);
    return true;
  }
  await updateUntouched(doc, {
    ...fresh, expiresAt: deadlineFrom(now, nextAirDate),
  });
  return false;
}

/**
 * Dit si un titre peut partir, et repousse son échéance sinon : le délai d'un
 * film attendu ne court pas avant sa sortie.
 * @param {QueryDocumentSnapshot} doc L'entrée.
 * @param {SweepServices} services L'accès à TMDB.
 * @param {Timestamp} now L'instant du passage.
 * @return {Promise<boolean>} Vrai s'il peut partir.
 */
async function mayLeave(
    doc: QueryDocumentSnapshot, services: SweepServices, now: Timestamp,
): Promise<boolean> {
  const release = upcomingRelease(datedTitle(doc), now);
  if (!release) return seasonMayLeave(doc, services, now);
  await updateUntouched(doc, {expiresAt: deadlineFrom(now, release)});
  return false;
}

/**
 * Retire les entrées échues d'un compte.
 *
 * La transaction relit chaque entrée : un film prolongé pendant le passage
 * reste. Elle corrige aussi le record de la watchlist, dont dépend le badge
 * « watchlist vidée » : un film parti tout seul n'a pas été vidé par la
 * personne. Le record perd les films partis, et repart de zéro si le dernier
 * s'en va ainsi. Les deux écritures vont ensemble, sinon l'app, prévenue de
 * la disparition, évaluerait le badge sur l'ancien record.
 * @param {DocumentReference} userRef Le compte.
 * @param {DocumentReference[]} refs Les entrées échues.
 * @param {Timestamp} now L'instant du passage.
 * @return {Promise<number>} Entrées retirées.
 */
async function removeExpired(
    userRef: DocumentReference, refs: DocumentReference[], now: Timestamp,
): Promise<number> {
  const films = userRef.collection('watchlist')
      .where('mediaType', '==', 'movie').count();
  const badgeRef = userRef.collection('preferences').doc('badgeState');
  let removed = 0;
  for (let i = 0; i < refs.length; i += PURGE_CHUNK) {
    const chunk = refs.slice(i, i + PURGE_CHUNK);
    removed += await userRef.firestore.runTransaction(async (tx) => {
      const [snaps, filmCount, badgeSnap] = await Promise.all([
        tx.getAll(...chunk, {fieldMask: ['expiresAt', 'mediaType']}),
        tx.get(films),
        tx.get(badgeRef),
      ]);
      const leaving = snaps.filter((snap) => {
        const expiresAt = snap.get('expiresAt');
        return expiresAt instanceof Timestamp &&
          expiresAt.toMillis() <= now.toMillis();
      });
      const gone = leaving
          .filter((snap) => snap.get('mediaType') === 'movie').length;
      const peak = badgeSnap.get('watchlistPeak');
      if (gone > 0 && typeof peak === 'number') {
        const left = filmCount.data().count - gone;
        tx.set(badgeRef, {
          watchlistPeak: left <= 0 ? 0 : Math.max(left, peak - gone),
          updatedAt: now,
        }, {merge: true});
      }
      for (const snap of leaving) tx.delete(snap.ref);
      return leaving.length;
    });
  }
  return removed;
}

/**
 * Le passage du soir pour un compte.
 * @param {DocumentReference} userRef Le compte.
 * @param {QueryDocumentSnapshot[]} docs Ses entrées échues ou sur le point
 *   de l'être.
 * @param {SweepServices} services TMDB et les notifications.
 * @param {Timestamp} now L'instant du passage.
 * @param {SweepResult} result Le bilan, complété ici.
 * @return {Promise<void>}
 */
async function sweepAccount(
    userRef: DocumentReference, docs: QueryDocumentSnapshot[],
    services: SweepServices, now: Timestamp, result: SweepResult,
): Promise<void> {
  const isDue = (doc: QueryDocumentSnapshot) =>
    (doc.get('expiresAt') as Timestamp).toMillis() <= now.toMillis();
  const state = await stateRef(userRef).get();

  if (!(state.get('activatedAt') instanceof Timestamp)) {
    // Ancienne app : le film reste. Son échéance passée s'efface, sinon la
    // requête la relirait chaque soir pour toujours. L'activation la reposera.
    for (const doc of docs.filter(isDue)) {
      await updateUntouched(doc, {expiresAt: FieldValue.delete()});
      result.cleared++;
    }
    return;
  }

  // Dès l'annonce, et pas seulement au départ : prévenir qu'un titre part
  // dans trois jours alors qu'il restera serait faux.
  const leaving: QueryDocumentSnapshot[] = [];
  for (const doc of docs) {
    if (await mayLeave(doc, services, now)) leaving.push(doc);
    else result.postponed++;
  }

  const due = leaving.filter(isDue).map((doc) => doc.ref);
  if (due.length > 0) {
    // En deux temps : `+= await` relirait un total d'avant les autres comptes.
    const removed = await removeExpired(userRef, due, now);
    result.removed += removed;
  }

  const through = state.get('announcedThrough');
  const known = through instanceof Timestamp ? through.toMillis() : 0;
  const upcoming = leaving.filter((doc) => !isDue(doc) &&
    (doc.get('expiresAt') as Timestamp).toMillis() > known);
  const today = dayOf(now.toDate());
  if (upcoming.length === 0 || state.get('announcedDay') === today) return;
  // Noté avant l'envoi : une tâche rejouée peut perdre une annonce, jamais
  // l'envoyer deux fois.
  await stateRef(userRef).set({
    announcedThrough: plusDays(now, NOTICE_DAYS), announcedDay: today,
  }, {merge: true});
  await services.announce(userRef.id, leavingNotice(upcoming.map((doc) => ({
    title: String(doc.get('title') ?? ''),
    season: parseSeasonEntryId(doc.id)?.season ?? null,
    days: Math.max(1, Math.ceil(((doc.get('expiresAt') as Timestamp)
        .toMillis() - now.toMillis()) / DAY_MS)),
  }))));
  result.announced++;
}

/**
 * Le passage du soir : retire les entrées échues, annonce celles qui partent
 * dans trois jours ou moins.
 *
 * Une seule requête sur toutes les watchlists, par échéance : elle ne lit que
 * les entrées concernées. Parcourir les comptes activés en lirait deux
 * documents chacun, chaque soir, même quand rien ne part.
 * @param {Firestore} db La base.
 * @param {SweepServices} services TMDB et les notifications.
 * @param {Timestamp} now L'instant du passage.
 * @return {Promise<SweepResult>} Le bilan.
 */
export async function sweep(
    db: Firestore, services: SweepServices, now = Timestamp.now(),
): Promise<SweepResult> {
  const result: SweepResult = {
    read: 0, accounts: 0, removed: 0, postponed: 0, announced: 0, cleared: 0,
    failed: 0,
  };
  const query = db.collectionGroup('watchlist')
      .where('expiresAt', '<=', plusDays(now, NOTICE_DAYS))
      .orderBy('expiresAt')
      .select('expiresAt', 'title', 'nextEpisode', 'airedEpisodes',
          'mediaType', 'releaseDate')
      .limit(PAGE_SIZE);
  const byAccount = new Map<string, QueryDocumentSnapshot[]>();
  let last: QueryDocumentSnapshot | null = null;
  for (;;) {
    const page: QuerySnapshot =
      await (last ? query.startAfter(last) : query).get();
    for (const doc of page.docs) {
      const uid = doc.ref.parent.parent?.id;
      if (!uid) continue;
      const list = byAccount.get(uid) ?? [];
      list.push(doc);
      byAccount.set(uid, list);
    }
    result.read += page.size;
    if (page.size < PAGE_SIZE) break;
    last = page.docs[page.size - 1];
  }
  const queue = [...byAccount.entries()]
      .filter(([uid]) => services.isTurn?.(uid) ?? true);
  result.accounts = queue.length;
  await Promise.all(Array.from({length: ACCOUNT_CONCURRENCY}, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [uid, docs] = next;
      try {
        await sweepAccount(
            db.collection('users').doc(uid), docs, services, now, result);
      } catch (error) {
        // Un compte en échec ne prive pas les autres ; demain le reprend.
        result.failed++;
        logger.error('watchlist sweep failed', {uid, error});
      }
    }
  }));
  return result;
}
