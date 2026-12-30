/* ===================================================================== *
 *  La carte : rassembler ses films
 *
 *  Chaque semaine : la liste du catalogue (et la réception de chaque film),
 *  les plateformes françaises, puis les fiches. Une fiche lue il y a moins
 *  de cinq à sept mois est reprise de la carte précédente ; les autres sont
 *  relues chez TMDB, les films jamais lus d'abord. Le délai varie d'un film
 *  à l'autre pour que les relectures s'étalent sur les semaines au lieu de
 *  tomber toutes le même lundi, six mois après la première carte.
 *
 *  La lecture des fiches a un temps imparti : ce qui n'a pas pu être lu
 *  garde sa fiche précédente, ou attend la semaine suivante s'il n'en avait
 *  pas. Une carte un peu incomplète vaut mieux qu'une tâche qui échoue.
 * ===================================================================== */

import {
  CATALOGUE_MIN_RUNTIME, DiscoverPage, Listed, appProviderIds,
  carteFilmFromDetail, includedProviders, listCatalogue, listProviderFilms,
} from './catalog';
import {Carte, CarteFilm} from './model';

/** Ce dont la tâche a besoin chez TMDB. */
export interface CarteSource {
  discover(query: Record<string, string>): Promise<DiscoverPage>;
  /** La liste des plateformes de films en France. */
  providers(): Promise<{provider_id: number; provider_name: string}[]>;
  /** La fiche d'un film avec `CARTE_DETAIL_APPEND`, ou null s'il a
   *  disparu de TMDB. */
  movie(id: number): Promise<Record<string, unknown> | null>;
  /** Les offres d'un film en France (`/movie/{id}/watch/providers`). */
  watchProviders?(id: number): Promise<unknown>;
}

export interface GatherOptions {
  /** Le jour, compté depuis le 1er janvier 1970. */
  today: number;
  /** L'année en cours : la fin du catalogue. */
  lastYear: number;
  previous: Carte | null;
  /** Le temps accordé à la lecture des fiches, en millisecondes. */
  budgetMs: number;
  /** Appels TMDB en même temps. */
  concurrency: number;
  /** L'horloge, remplaçable pour les vérifications. */
  now?: () => number;
}

/** Ce que la tâche a fait, pour le journal. */
export interface GatherReport {
  listed: number;
  kept: number;
  fetched: number;
  /** Films sortis de TMDB depuis la dernière lecture. */
  gone: number;
  /** Fiches dont la lecture a échoué : la précédente est gardée. */
  failed: number;
  /** Films jamais lus, remis à la semaine suivante faute de temps. */
  deferred: number;
  providers: number[];
  onPlatforms: number;
  /** Films dont les offres ont été relues une à une. */
  offersChecked: number;
  /** Plateformes retirées à un film qui n'y est qu'à louer ou à acheter. */
  offersRemoved: number;
  /** Lectures d'offres échouées : la liste de TMDB est gardée telle quelle. */
  offersFailed: number;
}

/**
 * Au bout de combien de jours relire la fiche d'un film : entre 150 et 209,
 * selon son identifiant, sous les six mois permis par TMDB.
 * @param {number} id Identifiant TMDB.
 * @return {number} Jours.
 */
export function staleAfterDays(id: number): number {
  return 150 + (id % 60);
}

/**
 * Au bout de combien de jours revérifier les plateformes d'un film qui n'en a
 * gagné aucune : entre 49 et 62, selon son identifiant, pour que chaque lundi
 * en relise environ un huitième.
 * @param {number} id Identifiant TMDB.
 * @return {number} Jours.
 */
export function offersStaleAfterDays(id: number): number {
  return 49 + (id % 14);
}

/**
 * Le jour d'une date, compté depuis le 1er janvier 1970.
 * @param {number} millis Date en millisecondes.
 * @return {number} Jour.
 */
export function dayOf(millis: number): number {
  return Math.floor(millis / 86_400_000);
}

/**
 * Rassemble les films de la carte.
 * @param {CarteSource} source TMDB.
 * @param {GatherOptions} options Jour, carte précédente, temps imparti.
 * @return {Promise<{films: CarteFilm[], report: GatherReport}>} Les films,
 *   triés par identifiant, et le compte rendu.
 */
export async function gatherFilms(
    source: CarteSource, options: GatherOptions,
): Promise<{films: CarteFilm[]; report: GatherReport}> {
  const discover = (query: Record<string, string>) => source.discover(query);
  const listed = await listCatalogue(
      discover, options.lastYear, options.concurrency);
  const providerIds = appProviderIds(await source.providers());
  const byProvider = await listProviderFilms(
      discover, providerIds, options.lastYear, options.concurrency);
  const previous = new Map<number, CarteFilm>();
  for (const film of options.previous?.films ?? []) previous.set(film.id, film);
  const {counts: offers, checkedDay, rejected} = await checkOffers(source,
      byProvider, listed, providerIds, previous, options.today,
      options.concurrency);

  const ids = [...listed.keys()].sort((a, b) => a - b);
  const lastRead = (id: number) => previous.get(id)?.fetchedDay || -1;
  const toFetch = ids.filter((id) =>
    options.today - lastRead(id) >= staleAfterDays(id));
  toFetch.sort((a, b) => lastRead(a) - lastRead(b) || a - b);

  const fresh = new Map<number, CarteFilm | null>();
  let failed = 0;
  const clock = options.now ?? Date.now;
  const deadline = clock() + options.budgetMs;
  let next = 0;
  const worker = async () => {
    while (next < toFetch.length && clock() < deadline) {
      const id = toFetch[next++];
      try {
        const detail = await source.movie(id);
        fresh.set(id, detail ?
          carteFilmFromDetail(detail, [], options.today) : null);
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({length: options.concurrency}, worker));

  const films: CarteFilm[] = [];
  let kept = 0;
  let gone = 0;
  let deferred = 0;
  for (const id of ids) {
    let film: CarteFilm | undefined;
    if (fresh.has(id)) {
      const read = fresh.get(id);
      if (!read) {
        gone++;
        continue;
      }
      film = read;
    } else {
      film = previous.get(id);
      if (film) kept++;
    }
    if (!film) {
      deferred++;
      continue;
    }
    if (film.runtime !== null && film.runtime < CATALOGUE_MIN_RUNTIME) continue;
    const row = listed.get(id) as Listed;
    films.push({
      ...film,
      voteCount: row.voteCount || film.voteCount,
      voteAverage: row.voteAverage || film.voteAverage,
      language: row.language ?? film.language ?? null,
      providers: byProvider.get(id) ?? [],
      offersDay: checkedDay.get(id) ?? -1,
      offersRejected: rejected.get(id) ?? [],
    });
  }
  // Une lecture échouée qui n'avait pas de fiche précédente compte aussi
  // parmi les films remis à plus tard ; `failed` dit seulement combien.
  return {
    films,
    report: {
      listed: ids.length,
      kept,
      fetched: [...fresh.values()].filter((f) => f !== null).length,
      gone,
      failed,
      deferred,
      providers: providerIds,
      onPlatforms: films.filter((f) => f.providers.length > 0).length,
      ...offers,
    },
  };
}

/**
 * Vérifie où chaque film listé sur une plateforme y est vraiment inclus
 * (voir `includedProviders`), et corrige la liste sur place.
 *
 * Retirer un film d'une plateforme ne demande aucune lecture : s'il la
 * quitte, il sort de sa liste. Le défaut de TMDB ne porte que sur les ajouts.
 * On ne relit donc que :
 *  - les films jamais vérifiés (toute la carte, la première semaine) ;
 *  - ceux que la liste met sur une plateforme nouvelle pour eux : ni celles
 *    où ils étaient inclus, ni celles déjà rejetées (à louer seulement) ;
 *  - les autres par roulement, tous les 49 à 62 jours, pour rattraper un
 *    film passé de l'abonnement à la location sans quitter la liste.
 * Environ 6 500 lectures la première semaine, un millier ensuite.
 *
 * Un film non relu garde sa liste, restreinte aux plateformes vérifiées.
 * Une lecture échouée garde ce que disait la liste : mieux vaut un film en
 * trop sur une plateforme qu'un film qui en disparaît pour une erreur réseau.
 * Sans `watchProviders` (anciens bancs), rien n'est relu.
 * @param {CarteSource} source TMDB.
 * @param {Map<number, number[]>} byProvider Film → plateformes, corrigé.
 * @param {Map<number, unknown>} listed Les films du catalogue.
 * @param {number[]} providerIds Les plateformes de l'app.
 * @param {Map<number, CarteFilm>} previous La carte précédente, par film.
 * @param {number} today Le jour.
 * @param {number} concurrency Appels en même temps.
 * @return {Promise<Object>} Les comptes du journal, le jour de
 *   vérification de chaque film et ses plateformes rejetées.
 */
async function checkOffers(
    source: CarteSource, byProvider: Map<number, number[]>,
    listed: Map<number, unknown>, providerIds: number[],
    previous: Map<number, CarteFilm>, today: number, concurrency: number,
): Promise<{
  counts: {offersChecked: number; offersRemoved: number;
    offersFailed: number};
  checkedDay: Map<number, number>;
  rejected: Map<number, number[]>;
}> {
  const counts = {offersChecked: 0, offersRemoved: 0, offersFailed: 0};
  const checkedDay = new Map<number, number>();
  const rejected = new Map<number, number[]>();
  const read = source.watchProviders?.bind(source);
  if (!read) return {counts, checkedDay, rejected};
  const toRead: number[] = [];
  for (const id of byProvider.keys()) {
    if (!listed.has(id)) continue;
    const before = previous.get(id);
    const day = before?.offersDay ?? -1;
    const listedOn = byProvider.get(id) ?? [];
    const known = new Set([...(before?.providers ?? []),
      ...(before?.offersRejected ?? [])]);
    const gained = listedOn.some((p) => !known.has(p));
    if (day < 0 || gained || today - day >= offersStaleAfterDays(id)) {
      toRead.push(id);
    } else {
      // Rien de neuf : les plateformes rejetées le restent jusqu'au
      // roulement.
      const refused = before?.offersRejected ?? [];
      const kept = listedOn.filter((p) => !refused.includes(p));
      const still = listedOn.filter((p) => refused.includes(p));
      if (kept.length > 0) byProvider.set(id, kept);
      else byProvider.delete(id);
      if (still.length > 0) rejected.set(id, still);
      checkedDay.set(id, day);
    }
  }
  let next = 0;
  const worker = async () => {
    while (next < toRead.length) {
      const id = toRead[next++];
      try {
        const included = includedProviders(await read(id), providerIds);
        const before = byProvider.get(id) ?? [];
        const kept = before.filter((p) => included.includes(p));
        const refused = before.filter((p) => !included.includes(p));
        counts.offersRemoved += refused.length;
        if (kept.length > 0) byProvider.set(id, kept);
        else byProvider.delete(id);
        if (refused.length > 0) rejected.set(id, refused);
        checkedDay.set(id, today);
        counts.offersChecked++;
      } catch {
        // La liste est gardée ; la vérification précédente aussi, s'il y en a.
        const day = previous.get(id)?.offersDay ?? -1;
        if (day >= 0) checkedDay.set(id, day);
        counts.offersFailed++;
      }
    }
  };
  await Promise.all(Array.from({length: concurrency}, worker));
  return {counts, checkedDay, rejected};
}
