/**
 * Le temps passé devant l'écran : la somme des durées de la Galerie.
 *
 * Un film porte `runtime`, en minutes. Une saison porte déjà `episodeRuntime`
 * (durée médiane d'un épisode) et son nombre d'épisodes. `runtime: 0` veut
 * dire « demandé à TMDB, qui ne sait pas » : on ne le redemande pas.
 *
 * L'app refait la même addition de son côté (`WatchTime.swift`) : toute règle
 * changée ici change aussi là-bas.
 */

/** Les champs d'une entrée de galerie que ce calcul lit. */
export interface WatchEntry {
  mediaType?: unknown;
  runtime?: unknown;
  episodeRuntime?: unknown;
  airedEpisodes?: unknown;
  episodes?: unknown;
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
 * La durée d'une entrée : celle du film, ou celle des épisodes sortis de la
 * saison.
 * @param {WatchEntry} entry Entrée de galerie.
 * @return {number} Des minutes, 0 si la durée est inconnue.
 */
export function entryMinutes(entry: WatchEntry): number {
  if (entry.mediaType !== 'tv') return minutes(entry.runtime);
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
