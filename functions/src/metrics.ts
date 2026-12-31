/**
 * Les chiffres de l'app (6 décembre 2026) : combien de films par galerie,
 * combien de visites, combien de soirées CinéMatch, combien de calculs.
 *
 * Deux étages :
 *
 *  - `users/{uid}/activity/{jour}` : des compteurs, un document par compte et
 *    par jour actif. Le serveur les incrémente là où l'action lui parvient
 *    déjà ; seule la visite a son propre appel. Ils vivent sous le compte,
 *    donc partent avec lui quand il est supprimé, et se purgent à 13 mois.
 *  - `metrics/{jour}` : les totaux du jour, tous comptes réunis. Écrits chaque
 *    matin pour la veille, gardés sans limite. Aucun identifiant n'y figure.
 *
 * Aucun outil tiers : rien ne sort du projet Firebase de l'app.
 *
 * Le jour est celui de Paris, comme partout ailleurs dans l'app.
 */

import * as logger from 'firebase-functions/logger';
import {Auth} from 'firebase-admin/auth';
import {
  DocumentReference, FieldPath, FieldValue, Firestore, Timestamp,
} from 'firebase-admin/firestore';

/** Deux ouvertures à moins de 30 minutes d'écart font une seule visite. */
export const VISIT_GAP_MS = 30 * 60 * 1000;

/** Les compteurs d'une journée. */
export const ACTIVITY_FIELDS = [
  /** Ouvertures de l'app, espacées d'au moins 30 minutes. */
  'visits',
  /** Soirées CinéMatch guidées commencées (films et séries). */
  'evenings',
  /** Ouvertures de la proposition du jour. */
  'dailyOpens',
  /** Calculs des cinq, dès la demande : un calcul qui échoue y compte. */
  'picks',
  /** Calculs de remplaçants, dès la demande. */
  'replaces',
  /** Calculs de la proposition du jour (la relire n'en relance pas). */
  'dailyRuns',
  /** Calculs des cinq ou de remplaçants qui ont rendu au moins un film. */
  'served',
  /** Soirées où un film a été lancé. */
  'launches',
  /** Propositions du jour lancées. */
  'dailyLaunches',
  /** Films proposés mis de côté (« À voir plus tard »). */
  'laters',
  /**
   * Soirées guidées où un film a été lancé ou gardé pour plus tard, comptées
   * une fois chacune (depuis le 24 décembre 2026).
   */
  'wins',
  /** Affiches des cinq apparues à l'écran, une fois par titre et par soirée. */
  'shownFilms',
  /** Synopsis ouverts depuis les cinq, une fois par titre et par soirée. */
  'synopses',
  /** Bandes-annonces lancées depuis les cinq, comptées de même. */
  'trailers',
  /** Films écartés (« Pas celui-là »). */
  'passes',
  /** Soirées closes par « Rien ne me tente ». */
  'nothing',
  /** Soirées quittées en route. */
  'abandons',
  /** Films lancés puis aimés (« Je l'ai adoré », « Il m'a plu »). */
  'successes',
  /** Cartes tranchées dans Découvrir. */
  'swipes',
] as const;

export type ActivityField = typeof ACTIVITY_FIELDS[number];
export type ActivityCounts = Record<ActivityField, number>;

/** Ce qu'on garde d'un compte pour calculer les totaux. */
export interface AccountStats {
  createdDay: string;
  /**
   * Compte ouvert en silence au premier lancement, sans Apple, Google ni
   * e-mail (depuis le 21 décembre 2026). Il cesse de l'être quand la
   * personne sauvegarde ses films.
   */
  anonymous: boolean;
  galleryFilms: number;
  gallerySeasons: number;
  watchlistFilms: number;
  watchlistSeasons: number;
  cinematchOpen: boolean;
  activity: Map<string, ActivityCounts>;
}

/** La moyenne et la médiane d'une mesure, sur tous les comptes. */
export interface Spread {
  mean: number;
  median: number;
}

/** Les totaux d'une journée, tous comptes réunis. */
export interface DayMetrics {
  day: string;
  accounts: number;
  /**
   * `accounts`, en deux : les comptes anonymes, et ceux rattachés à Apple,
   * Google ou une adresse e-mail. Absents des journées antérieures au
   * 21 décembre 2026, où tous les comptes étaient sauvegardés.
   */
  anonymousAccounts: number;
  savedAccounts: number;
  newAccounts: number;
  activeDay: number;
  active7: number;
  active30: number;
  galleryFilms: Spread;
  gallerySeasons: Spread;
  watchlistFilms: Spread;
  watchlistSeasons: Spread;
  emptyGalleries: number;
  cinematchOpen: number;
  counts: ActivityCounts;
  /** Comptes créés il y a 1, 7 et 30 jours, et ceux revenus ce jour-là. */
  retention: Record<'d1' | 'd7' | 'd30', {created: number; back: number}>;
}

/**
 * Le jour civil `YYYY-MM-DD` à Paris.
 * @param {Date} date L'instant.
 * @return {string} Le jour.
 */
export function dayOf(date: Date): string {
  return date.toLocaleDateString('en-CA', {timeZone: 'Europe/Paris'});
}

/**
 * Décale un jour civil.
 * @param {string} day Jour `YYYY-MM-DD`.
 * @param {number} days Nombre de jours, négatif pour reculer.
 * @return {string} Le jour décalé.
 */
export function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Ajoute aux compteurs du jour. Ne lève jamais : une mesure perdue ne doit
 * pas coûter sa réponse à la personne.
 * @param {DocumentReference} userRef Le compte.
 * @param {Partial<ActivityCounts>} counts Ce qu'il faut ajouter.
 * @return {Promise<void>}
 */
export async function countActivity(
    userRef: DocumentReference, counts: Partial<ActivityCounts>,
): Promise<void> {
  const entries = Object.entries(counts).filter(([, n]) => n > 0);
  if (entries.length === 0) return;
  try {
    await userRef.collection('activity').doc(dayOf(new Date())).set(
        Object.fromEntries(entries.map(([key, n]) =>
          [key, FieldValue.increment(n)])),
        {merge: true});
  } catch (error) {
    logger.warn('countActivity failed', {error});
  }
}

/**
 * Compte une visite, sauf si la précédente du jour a moins de 30 minutes.
 * @param {Firestore} db La base.
 * @param {DocumentReference} userRef Le compte.
 * @param {?string} appVersion La version de l'app.
 * @param {Date} now L'instant de la visite.
 * @return {Promise<boolean>} Vrai si la visite a été comptée.
 */
export async function countVisit(
    db: Firestore, userRef: DocumentReference, appVersion: string | null,
    now = new Date(),
): Promise<boolean> {
  const ref = userRef.collection('activity').doc(dayOf(now));
  return db.runTransaction(async (tx) => {
    const last = (await tx.get(ref)).get('lastVisitAt');
    if (last instanceof Timestamp &&
        now.getTime() - last.toMillis() < VISIT_GAP_MS) {
      return false;
    }
    tx.set(ref, {
      visits: FieldValue.increment(1),
      lastVisitAt: Timestamp.fromDate(now),
      ...(appVersion ? {appVersion} : {}),
    }, {merge: true});
    return true;
  });
}

/** Les documents qui datent l'ouverture de CinéMatch, un par format. */
const OPENINGS = {films: 'cinematch', series: 'cinematchSeries'} as const;

/**
 * CinéMatch s'est-il déjà ouvert pour ce compte ?
 *
 * Une fois ouvert, il le reste : retirer un film ajouté par erreur refermait
 * la porte à 49 films sur 50.
 * @param {DocumentReference} userRef Le compte.
 * @return {Promise<{films: boolean, series: boolean}>} Par format.
 */
export async function openedCineMatch(
    userRef: DocumentReference,
): Promise<{films: boolean; series: boolean}> {
  const milestones = userRef.collection('milestones');
  const [films, series] = await Promise.all([
    milestones.doc(OPENINGS.films).get(),
    milestones.doc(OPENINGS.series).get(),
  ]);
  return {films: films.exists, series: series.exists};
}

/**
 * Note, une seule fois, le jour où CinéMatch s'est ouvert pour ce compte.
 * @param {DocumentReference} userRef Le compte.
 * @param {string} format Films ou séries.
 * @return {Promise<void>}
 */
export async function markCineMatchOpen(
    userRef: DocumentReference, format: keyof typeof OPENINGS,
): Promise<void> {
  const ref = userRef.collection('milestones').doc(OPENINGS[format]);
  try {
    if (!(await ref.get()).exists) await ref.set({openedAt: Timestamp.now()});
  } catch (error) {
    logger.warn('markCineMatchOpen failed', {error});
  }
}

/**
 * Lit tous les comptes, sauf ceux de `config/metrics.excludedUids` (comptes
 * de test, compte de démonstration d'Apple).
 * @param {Firestore} db La base.
 * @param {Auth} auth L'annuaire des comptes, qui date leur création.
 * @param {string} firstDay Premier jour d'activité à lire.
 * @return {Promise<AccountStats[]>} Un relevé par compte, sans identifiant.
 */
export async function loadAccounts(
    db: Firestore, auth: Auth, firstDay: string,
): Promise<AccountStats[]> {
  const config = await db.doc('config/metrics').get();
  const excluded = new Set<string>(config.get('excludedUids') ?? []);
  const users: {uid: string; createdDay: string; anonymous: boolean}[] = [];
  let pageToken: string | undefined;
  do {
    const page = await auth.listUsers(1000, pageToken);
    for (const user of page.users) {
      if (excluded.has(user.uid)) continue;
      users.push({
        uid: user.uid,
        createdDay: dayOf(new Date(user.metadata.creationTime)),
        // Un compte anonyme n'a aucun fournisseur d'identité : ni Apple, ni
        // Google, ni mot de passe.
        anonymous: user.providerData.length === 0,
      });
    }
    pageToken = page.pageToken;
  } while (pageToken);

  const accounts: AccountStats[] = [];
  // Par vingt : assez pour aller vite, assez peu pour ne pas saturer.
  for (let i = 0; i < users.length; i += 20) {
    accounts.push(...await Promise.all(users.slice(i, i + 20)
        .map((user) => loadAccount(db, user, firstDay))));
  }
  return accounts;
}

/**
 * Le relevé d'un compte.
 * @param {Firestore} db La base.
 * @param {Object} user Le compte, le jour de sa création, s'il est anonyme.
 * @param {string} firstDay Premier jour d'activité à lire.
 * @return {Promise<AccountStats>} Le relevé.
 */
async function loadAccount(
    db: Firestore,
    user: {uid: string; createdDay: string; anonymous: boolean},
    firstDay: string,
): Promise<AccountStats> {
  const {uid, createdDay, anonymous} = user;
  const userRef = db.collection('users').doc(uid);
  const size = async (name: string, mediaType: string): Promise<number> =>
    (await userRef.collection(name).where('mediaType', '==', mediaType)
        .count().get()).data().count;
  const [galleryFilms, gallerySeasons, watchlistFilms, watchlistSeasons,
    milestone, activity] = await Promise.all([
    size('gallery', 'movie'), size('gallery', 'tv'),
    size('watchlist', 'movie'), size('watchlist', 'tv'),
    userRef.collection('milestones').doc('cinematch').get(),
    userRef.collection('activity')
        .where(FieldPath.documentId(), '>=', firstDay).get(),
  ]);
  return {
    createdDay, anonymous, galleryFilms, gallerySeasons, watchlistFilms,
    watchlistSeasons,
    cinematchOpen: milestone.exists,
    activity: new Map(activity.docs.map((doc) => [doc.id, countsOf(
        (field) => Number(doc.get(field)) || 0)])),
  };
}

/**
 * Construit un jeu complet de compteurs.
 * @param {Function} read La valeur de chaque compteur.
 * @return {ActivityCounts} Les compteurs.
 */
function countsOf(read: (field: ActivityField) => number): ActivityCounts {
  return Object.fromEntries(ACTIVITY_FIELDS.map((field) =>
    [field, read(field)])) as ActivityCounts;
}

/**
 * Moyenne (au dixième) et médiane.
 * @param {number[]} values Les valeurs.
 * @return {Spread} 0 et 0 sans valeur.
 */
function spreadOf(values: number[]): Spread {
  if (values.length === 0) return {mean: 0, median: 0};
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return {
    mean: Math.round(10 * sorted.reduce((a, b) => a + b, 0) /
      sorted.length) / 10,
    median: sorted.length % 2 === 1 ? sorted[middle] :
      (sorted[middle - 1] + sorted[middle]) / 2,
  };
}

/**
 * Les totaux d'une journée. Les tailles de galerie et de watchlist sont
 * celles du moment de la lecture : elles ne se reconstituent pas après coup.
 * @param {AccountStats[]} everyone Les comptes lus.
 * @param {string} day Le jour à résumer.
 * @return {DayMetrics} Les totaux.
 */
export function summarizeDay(
    everyone: AccountStats[], day: string,
): DayMetrics {
  // La tâche passe à 5 h : un compte créé dans la nuit n'est pas de la veille.
  const accounts = everyone.filter((a) => a.createdDay <= day);
  const activeSince = (first: string): number => accounts.filter((a) =>
    [...a.activity.keys()].some((d) => d >= first && d <= day)).length;
  const returned = (days: number) => {
    const cohort = accounts.filter((a) =>
      a.createdDay === shiftDay(day, -days));
    return {
      created: cohort.length,
      back: cohort.filter((a) => a.activity.has(day)).length,
    };
  };
  return {
    day,
    accounts: accounts.length,
    anonymousAccounts: accounts.filter((a) => a.anonymous).length,
    savedAccounts: accounts.filter((a) => !a.anonymous).length,
    newAccounts: accounts.filter((a) => a.createdDay === day).length,
    activeDay: activeSince(day),
    active7: activeSince(shiftDay(day, -6)),
    active30: activeSince(shiftDay(day, -29)),
    galleryFilms: spreadOf(accounts.map((a) => a.galleryFilms)),
    gallerySeasons: spreadOf(accounts.map((a) => a.gallerySeasons)),
    watchlistFilms: spreadOf(accounts.map((a) => a.watchlistFilms)),
    watchlistSeasons: spreadOf(accounts.map((a) => a.watchlistSeasons)),
    emptyGalleries: accounts.filter((a) =>
      a.galleryFilms + a.gallerySeasons === 0).length,
    cinematchOpen: accounts.filter((a) => a.cinematchOpen).length,
    counts: countsOf((field) => accounts.reduce((sum, a) =>
      sum + (a.activity.get(day)?.[field] ?? 0), 0)),
    retention: {d1: returned(1), d7: returned(7), d30: returned(30)},
  };
}

/**
 * Écrit les totaux de la veille, et le 1er du mois efface les compteurs
 * individuels de plus de 13 mois.
 * @param {Firestore} db La base.
 * @param {Auth} auth L'annuaire des comptes.
 * @param {Date} now L'instant du passage.
 * @return {Promise<DayMetrics>} Les totaux écrits.
 */
export async function runDailyMetrics(
    db: Firestore, auth: Auth, now = new Date(),
): Promise<DayMetrics> {
  const today = dayOf(now);
  const day = shiftDay(today, -1);
  const metrics = summarizeDay(
      await loadAccounts(db, auth, shiftDay(day, -29)), day);
  await db.collection('metrics').doc(day)
      .set({...metrics, computedAt: Timestamp.fromDate(now)});
  if (today.endsWith('-01')) await purgeActivity(db, shiftDay(today, -396));
  return metrics;
}

/**
 * Efface les compteurs individuels antérieurs à un jour.
 * @param {Firestore} db La base.
 * @param {string} before Premier jour gardé.
 * @return {Promise<void>}
 */
export async function purgeActivity(
    db: Firestore, before: string,
): Promise<void> {
  const writer = db.bulkWriter();
  // `listDocuments` rend aussi les comptes sans document à leur racine.
  for (const userRef of await db.collection('users').listDocuments()) {
    const old = await userRef.collection('activity')
        .where(FieldPath.documentId(), '<', before).get();
    for (const doc of old.docs) void writer.delete(doc.ref);
  }
  await writer.close();
}
