/**
 * Retrouver un film dont on n'a plus le titre : une date approximative, un
 * genre, un pays.
 *
 * Ce module lit les filtres reçus et les traduit, pour TMDB d'un côté
 * (`/discover`), pour le tri fait ici de l'autre. Le second existe parce que
 * `/search` ne sait filtrer ni par genre, ni par pays, ni par période : dès
 * qu'un titre est tapé, c'est le serveur qui écarte.
 */

export type TitleFormat = 'movie' | 'tv';

/** Les filtres d'une recherche. Un champ vide ne filtre rien. */
export interface TitleFilters {
  /** Première année, comprise. */
  yearFrom: number | null;
  /** Dernière année, comprise. */
  yearTo: number | null;
  /** Genres TMDB du format demandé. Le titre doit les avoir tous. */
  genres: number[];
  /** Pays d'origine, en ISO 3166-1. Le titre vient de l'un d'eux. */
  countries: string[];
}

export type FilterName = 'date' | 'genre' | 'country';

/** Ce que le tri local regarde d'une ligne. */
export interface FilterableRow {
  genre_ids?: number[];
  release_date?: string | null;
}

const YEAR_MIN = 1870;
const YEAR_MAX = 2100;
const GENRES_MAX = 8;
const COUNTRIES_MAX = 20;

/**
 * Les pays disparus, rangés chez celui que l'app propose : TMDB garde
 * l'URSS ou la Tchécoslovaquie comme pays d'origine, et Tarkovski ne doit
 * pas manquer à qui cherche un film russe.
 */
const FORMER_COUNTRIES: Record<string, string[]> = {
  RU: ['SU'],
  CZ: ['XC'],
  SK: ['XC'],
  DE: ['XG'],
  RS: ['YU', 'CS'],
  HR: ['YU'],
  BA: ['YU'],
};

/**
 * Lit une année reçue.
 * @param {unknown} raw Valeur reçue.
 * @return {number|null|undefined} L'année, `null` si absente, `undefined` si
 *   elle n'a pas de sens.
 */
function parseYear(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  return raw >= YEAR_MIN && raw <= YEAR_MAX ? raw : undefined;
}

/**
 * Lit les filtres d'une requête.
 * @param {Record<string, unknown>} body Corps reçu.
 * @return {TitleFilters|null} Les filtres, ou `null` s'ils sont malformés.
 */
export function parseFilters(
    body: Record<string, unknown>,
): TitleFilters | null {
  const yearFrom = parseYear(body.yearFrom);
  const yearTo = parseYear(body.yearTo);
  if (yearFrom === undefined || yearTo === undefined) return null;
  if (yearFrom !== null && yearTo !== null && yearFrom > yearTo) return null;

  const genres = body.genres ?? [];
  if (!Array.isArray(genres) || genres.length > GENRES_MAX ||
      !genres.every((id) => Number.isInteger(id) && id > 0)) return null;

  const countries = body.countries ?? [];
  if (!Array.isArray(countries) || countries.length > COUNTRIES_MAX ||
      !countries.every((code) => typeof code === 'string' &&
        /^[A-Z]{2}$/.test(code))) return null;

  return {
    yearFrom, yearTo,
    genres: [...new Set(genres as number[])],
    countries: [...new Set(countries as string[])],
  };
}

/**
 * Les pays à chercher, pays disparus compris.
 * @param {string[]} countries Pays choisis.
 * @return {string[]} Codes TMDB, sans doublon.
 */
export function originCodes(countries: string[]): string[] {
  return [...new Set(countries.flatMap(
      (code) => [code, ...(FORMER_COUNTRIES[code] ?? [])],
  ))];
}

/**
 * Les filtres effectivement posés.
 * @param {TitleFilters} filters Filtres lus.
 * @return {FilterName[]} Leurs noms, dans l'ordre de l'écran.
 */
export function activeFilters(filters: TitleFilters): FilterName[] {
  const active: FilterName[] = [];
  if (filters.yearFrom !== null || filters.yearTo !== null) {
    active.push('date');
  }
  if (filters.genres.length > 0) active.push('genre');
  if (filters.countries.length > 0) active.push('country');
  return active;
}

/**
 * Les mêmes filtres, moins un.
 * @param {TitleFilters} filters Filtres lus.
 * @param {FilterName} name Celui qu'on retire.
 * @return {TitleFilters} Le reste.
 */
export function withoutFilter(
    filters: TitleFilters, name: FilterName,
): TitleFilters {
  switch (name) {
    case 'date': return {...filters, yearFrom: null, yearTo: null};
    case 'genre': return {...filters, genres: []};
    case 'country': return {...filters, countries: []};
  }
}

/**
 * Les paramètres `/discover` d'une recherche sans titre.
 *
 * Triés par nombre de votes : on cherche un film qu'on a vu ou dont on a
 * entendu parler, il est donc plus souvent connu qu'obscur. La popularité de
 * TMDB, elle, suit l'actualité de la semaine et remonterait les sorties.
 * @param {TitleFormat} format Film ou série.
 * @param {TitleFilters} filters Filtres lus.
 * @param {number} page Page TMDB.
 * @return {Record<string, string>} Les paramètres.
 */
export function discoverParams(
    format: TitleFormat, filters: TitleFilters, page: number,
): Record<string, string> {
  const params: Record<string, string> = {
    include_adult: 'false',
    sort_by: 'vote_count.desc',
    page: String(page),
  };
  const date = format === 'movie' ? 'primary_release_date' : 'first_air_date';
  if (filters.yearFrom !== null) {
    params[`${date}.gte`] = `${filters.yearFrom}-01-01`;
  }
  if (filters.yearTo !== null) {
    params[`${date}.lte`] = `${filters.yearTo}-12-31`;
  }
  // La virgule veut dire « et », la barre « ou ».
  if (filters.genres.length > 0) {
    params.with_genres = filters.genres.join(',');
  }
  if (filters.countries.length > 0) {
    params.with_origin_country = originCodes(filters.countries).join('|');
  }
  return params;
}

/**
 * La date et les genres d'une ligne passent-ils les filtres ? Le pays n'est
 * pas regardé ici : `/search/movie` ne le donne pas, il faut lire la fiche.
 * @param {FilterableRow} row Ligne, avec les genres de son format.
 * @param {TitleFilters} filters Filtres lus.
 * @return {boolean} Vrai si elle reste.
 */
export function matchesDateAndGenres(
    row: FilterableRow, filters: TitleFilters,
): boolean {
  if (filters.yearFrom !== null || filters.yearTo !== null) {
    const year = Number.parseInt(row.release_date?.slice(0, 4) ?? '', 10);
    if (!Number.isFinite(year)) return false;
    if (filters.yearFrom !== null && year < filters.yearFrom) return false;
    if (filters.yearTo !== null && year > filters.yearTo) return false;
  }
  const genres = row.genre_ids ?? [];
  return filters.genres.every((id) => genres.includes(id));
}
