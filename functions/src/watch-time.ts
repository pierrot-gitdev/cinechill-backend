/**
 * Le temps passé devant l'écran : la somme des durées de la Galerie.
 *
 * Un film porte `runtime`, en minutes. Une saison porte déjà `episodeRuntime`
 * (durée médiane d'un épisode) et son nombre d'épisodes. `runtime: 0` veut
 * dire « demandé à TMDB, qui ne sait pas » : on ne le redemande pas.
 *
 * La durée s'écrit à l'ajout (`recordRuntime`) : l'app n'a plus qu'à sommer.
 * La même lecture donne le réalisateur et la saga d'un film, qui servent à
 * ranger la Galerie.
 * Le rattrapage des galeries antérieures est dans
 * `scripts/runtime-backfill.mjs`.
 *
 * L'app refait la même addition de son côté (`WatchTime.swift`) : toute règle
 * changée ici change aussi là-bas.
 */

import type {
  Firestore, QueryDocumentSnapshot, QuerySnapshot,
} from 'firebase-admin/firestore';

import * as series from './series';

/** Les champs d'une entrée de galerie que ce calcul lit. */
export interface WatchEntry {
  mediaType?: unknown;
  tmdbId?: unknown;
  season?: unknown;
  runtime?: unknown;
  filmFacts?: unknown;
  episodeRuntime?: unknown;
  airedEpisodes?: unknown;
  episodes?: unknown;
  viewCount?: unknown;
}

/** Les totaux, en minutes. */
export interface WatchTotals {
  movieMinutes: number;
  seriesMinutes: number;
}

/**
 * Une durée lisible dans un champ Firestore.
 * @param {unknown} value Champ lu.
 * @return {number} Un entier positif, ou 0.
 */
function minutes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ?
    Math.round(value) : 0;
}

/**
 * L'entrée attend-elle encore qu'on demande sa durée ?
 * @param {WatchEntry} entry Entrée de galerie.
 * @return {boolean} Vrai si TMDB n'a jamais été interrogé pour elle.
 */
export function needsRuntime(entry: WatchEntry): boolean {
  if (typeof entry.runtime === 'number') return false;
  if (entry.mediaType === 'tv') return minutes(entry.episodeRuntime) === 0;
  return true;
}

/**
 * Le témoin posé avec le réalisateur et la saga. Un film isolé n'a pas de
 * saga, et TMDB ne connaît pas tous les réalisateurs : sans lui, on
 * redemanderait sans fin ce qui n'existe pas.
 */
export const FILM_FACTS = 1;

/**
 * Manque-t-il à cette entrée ce que TMDB sait d'elle ?
 * @param {WatchEntry} entry Entrée de galerie, ou de la table commune.
 * @return {boolean} Vrai s'il faut l'interroger.
 */
export function needsFacts(entry: WatchEntry): boolean {
  return needsRuntime(entry) ||
    (entry.mediaType !== 'tv' && entry.filmFacts !== FILM_FACTS);
}

/**
 * La durée d'une entrée : celle du film, autant de fois qu'il a été vu, ou
 * celle des épisodes sortis de la saison.
 * @param {WatchEntry} entry Entrée de galerie.
 * @return {number} Des minutes, 0 si la durée est inconnue.
 */
export function entryMinutes(entry: WatchEntry): number {
  if (entry.mediaType !== 'tv') {
    return minutes(entry.runtime) * Math.max(1, minutes(entry.viewCount));
  }
  const count = typeof entry.airedEpisodes === 'number' ?
    entry.airedEpisodes : entry.episodes;
  return minutes(entry.episodeRuntime) * minutes(count);
}

/**
 * Additionne la Galerie, films d'un côté, saisons de l'autre.
 * @param {WatchEntry[]} entries Toutes les entrées.
 * @return {WatchTotals} Les deux totaux.
 */
export function watchTotals(entries: WatchEntry[]): WatchTotals {
  const totals = {movieMinutes: 0, seriesMinutes: 0};
  for (const entry of entries) {
    if (entry.mediaType === 'tv') {
      totals.seriesMinutes += entryMinutes(entry);
    } else {
      totals.movieMinutes += entryMinutes(entry);
    }
  }
  return totals;
}

/**
 * La table des durées, commune à tous les comptes : un titre n'est demandé à
 * TMDB qu'une fois, quel que soit le nombre de galeries qui le contiennent.
 */
export const RUNTIMES = 'titleRuntimes';

/** Une lecture TMDB : le corps de la réponse, ou null sur un 404. */
export type TMDBRead = (path: string, query?: Record<string, string>) =>
  Promise<Record<string, unknown> | null>;

/** Les champs à écrire sur une entrée. */
export type EntryFields = Record<string, number | string | null>;

/** Ce qu'on écrit sur l'entrée, et si les autres comptes peuvent le relire. */
export interface Resolved {
  fields: EntryFields;
  shared: boolean;
}

/**
 * Un identifiant TMDB ou un numéro de saison.
 * @param {unknown} value Champ lu.
 * @return {?number} L'entier positif, ou null.
 */
function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ?
    value : null;
}

/**
 * La clé d'un titre dans la table commune.
 * @param {WatchEntry} entry Entrée de galerie.
 * @return {?string} La clé, ou null si l'entrée n'est pas identifiable.
 */
export function runtimeKey(entry: WatchEntry): string | null {
  const id = positive(entry.tmdbId);
  if (id === null) return null;
  if (entry.mediaType !== 'tv') return `movie-${id}`;
  const season = positive(entry.season);
  return season === null ? null : `tv-${id}-s${season}`;
}

/**
 * La durée d'épisode qu'une série déclare, quand ses épisodes n'en ont pas.
 * @param {Record<string, unknown>} show Réponse de `/tv/{id}`.
 * @return {?number} Des minutes, ou null.
 */
function showEpisodeRuntime(show: Record<string, unknown>): number | null {
  const declared = Array.isArray(show.episode_run_time) ?
    (show.episode_run_time as unknown[]).map(minutes).filter((v) => v > 0) :
    [];
  const last = show.last_episode_to_air as {runtime?: unknown} | null;
  return series.median(declared) ?? (minutes(last?.runtime) || null);
}

/**
 * Le réalisateur et la saga d'un film. Le premier réalisateur du générique,
 * le même que celui de la fiche (`getMovieDetails`).
 * @param {?Record<string, unknown>} detail Réponse de `/movie/{id}` avec
 *   `credits`, ou null si TMDB ne connaît pas le film.
 * @return {EntryFields} Les champs à écrire.
 */
function filmFacts(detail: Record<string, unknown> | null): EntryFields {
  const credits = detail?.credits as {crew?: unknown} | undefined;
  const crew = Array.isArray(credits?.crew) ?
    credits?.crew as {job?: unknown; name?: unknown}[] : [];
  const name = crew.find((member) => member.job === 'Director')?.name;
  const saga = detail?.belongs_to_collection as {id?: unknown} | null;
  return {
    filmFacts: FILM_FACTS,
    director: typeof name === 'string' && name ? name : null,
    collectionId: positive(saga?.id),
  };
}

/**
 * Demande à TMDB la durée d'un titre, et pour un film son réalisateur et sa
 * saga.
 *
 * `runtime: 0` sur l'entrée veut dire « demandé, inconnu ». Seule une durée
 * connue et définitive entre dans la table commune : une saison en cours de
 * diffusion compterait encore ses épisodes d'il y a six mois.
 * @param {WatchEntry} entry Entrée de galerie.
 * @param {TMDBRead} read Lecture TMDB. Une panne doit lever une erreur.
 * @param {string} today Date du jour, `YYYY-MM-DD`.
 * @return {Promise<Resolved>} Les champs à écrire.
 */
export async function resolveRuntime(
    entry: WatchEntry, read: TMDBRead, today: string,
): Promise<Resolved> {
  if (entry.mediaType !== 'tv') {
    const detail = runtimeKey(entry) === null ? null :
      await read(`/movie/${entry.tmdbId}`, {append_to_response: 'credits'});
    const runtime = minutes(detail?.runtime);
    return {fields: {runtime, ...filmFacts(detail)}, shared: runtime > 0};
  }
  const unknown = {fields: {runtime: 0}, shared: false};
  if (runtimeKey(entry) === null) return unknown;
  const data = await read(`/tv/${entry.tmdbId}/season/${entry.season}`);
  if (data === null) return unknown;
  const summary = series.summarizeSeason(data.episodes, today);
  let episodeRuntime = summary.episodeRuntime;
  if (episodeRuntime === null) {
    const show = await read(`/tv/${entry.tmdbId}`);
    episodeRuntime = show === null ? null : showEpisodeRuntime(show);
  }
  return {
    fields: {
      runtime: 0,
      episodes: summary.episodes,
      airedEpisodes: summary.airedEpisodes,
      ...(episodeRuntime !== null ? {episodeRuntime} : {}),
    },
    shared: episodeRuntime !== null && summary.episodes > 0 &&
      summary.airedEpisodes === summary.episodes,
  };
}

/** Entrées de galerie lues par page. */
const SETTLE_PAGE = 300;
/** Saisons demandées à TMDB en un passage : au-delà, le lendemain reprend. */
const SETTLE_MAX_SEASONS = 400;

/** Le bilan d'un passage. */
export interface SettleResult {
  read: number;
  seasons: number;
  settled: number;
  failed: number;
}

/**
 * Recompte les saisons rangées en galerie pendant leur diffusion, une fois
 * qu'elles sont terminées.
 *
 * Rangée à quatre épisodes sur dix, une saison comptait quatre épisodes pour
 * toujours. Tant qu'elle n'est pas finie, seule la date du prochain épisode
 * avance : rien ne dit que la personne a vu la suite.
 * @param {Firestore} db La base.
 * @param {Function} read Lit une saison chez TMDB. Une panne lève.
 * @param {string} today Date du jour, `YYYY-MM-DD`.
 * @return {Promise<SettleResult>} Le bilan.
 */
export async function settleSeasons(
    db: Firestore,
    read: (tvId: number, season: number) => Promise<series.SeasonSummary>,
    today: string,
): Promise<SettleResult> {
  const result = {read: 0, seasons: 0, settled: 0, failed: 0};
  const query = db.collectionGroup('gallery')
      .where('nextAirDate', '<=', today)
      .orderBy('nextAirDate')
      .limit(SETTLE_PAGE);
  // La même saison est dans plusieurs galeries : TMDB n'est lu qu'une fois.
  const known = new Map<string, series.SeasonSummary | null>();
  let last: QueryDocumentSnapshot | null = null;
  for (;;) {
    const page: QuerySnapshot =
      await (last ? query.startAfter(last) : query).get();
    result.read += page.size;
    for (const doc of page.docs) {
      const entry = series.parseSeasonEntryId(doc.id);
      if (!entry) continue;
      if (!known.has(doc.id)) {
        if (known.size >= SETTLE_MAX_SEASONS) return result;
        known.set(doc.id, await read(entry.tvId, entry.season)
            .catch(() => null));
      }
      const season = known.get(doc.id);
      if (!season || season.episodes === 0) {
        result.failed++;
        continue;
      }
      const isOver = season.nextAirDate === null;
      try {
        await doc.ref.update({
          nextAirDate: season.nextAirDate,
          ...(isOver ? {
            episodes: season.episodes, airedEpisodes: season.airedEpisodes,
          } : {}),
        });
        if (isOver) result.settled++;
      } catch (error) {
        // 5 : NOT_FOUND. Retirée pendant le passage.
        if ((error as {code?: unknown}).code !== 5) throw error;
      }
    }
    if (page.size < SETTLE_PAGE) break;
    last = page.docs[page.size - 1];
  }
  result.seasons = known.size;
  return result;
}
