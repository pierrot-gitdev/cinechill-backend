/**
 * Mon hall of fame : les acteurs et les réalisateurs dont on a vu la moitié
 * des films.
 *
 * Ce module dit ce qui compte dans une filmographie, et à partir de quand.
 * Rien ici ne parle à Firestore ni n'envoie de notification : l'accès à TMDB
 * est passé en paramètre.
 *
 * Ce qui compte (décisions du 16 décembre 2026) :
 *
 *  - un réalisateur, ce sont les longs métrages qu'il a réalisés ;
 *  - un acteur, ce sont ses rôles, au cinéma et dans les séries ;
 *  - ni court métrage, ni documentaire, ni concert, ni émission, ni
 *    apparition sous son propre nom ;
 *  - un film à venir n'entre dans le compte qu'à sa sortie en France.
 *
 * Deux seuils écartent ce que personne ne peut finir : les titres que TMDB
 * connaît à peine, et les séries traversées le temps de quelques épisodes.
 *
 * La filmographie lue est rangée dans `artists/{personId}`, commune à tous
 * les comptes. Elle ne porte ni titre ni affiche, qui dépendent de la langue.
 */

import {airedSeasonCount, listSeasons} from './series';

export type ArtistRole = 'director' | 'actor';
export type ReleaseKind = 'theater' | 'streaming';

/** Un titre de la filmographie qui compte, ou comptera à sa sortie. */
export interface ArtistTitle {
  type: 'movie' | 'tv';
  id: number;
  /** La sortie en France, `YYYY-MM-DD`, ou null si TMDB ne la donne pas. */
  date: string | null;
  /** La date que TMDB affiche, faute de mieux. */
  listed: string | null;
  kind: ReleaseKind;
  /** Saisons sorties. Zéro pour un film. */
  seasons: number;
  /** Une série terminée n'a plus à être relue. */
  ended: boolean;
}

/** La filmographie d'un artiste, telle que `artists/{personId}` la garde. */
export interface Artist {
  personId: number;
  name: string;
  profilePath: string | null;
  /** Le code TMDB : 1 pour une femme, 2 pour un homme. */
  gender: number;
  role: ArtistRole;
  titles: ArtistTitle[];
}

/** Un appel TMDB : chemin, paramètres, réponse décodée. */
export type Fetch = (
    path: string, query: Record<string, string>,
) => Promise<Record<string, unknown>>;

type Raw = Record<string, unknown>;

const DOCUMENTARY = 99;
const MUSIC = 10402;
/** Journaux, téléréalité, talk-shows. */
const SHOW_GENRES = new Set([10763, 10764, 10767]);
/** « Self », « Himself », les images d'archives. */
const NOT_A_ROLE =
  /\b(self|himself|herself|themselves|lui-même|elle-même)\b|archive footage/i;
/** En dessous, le titre est introuvable : il rendrait la liste infinissable. */
const MIN_VOTES = 10;
/** Un ou deux épisodes : une apparition, pas un rôle de série. */
const MIN_EPISODES = 3;
/**
 * Et au moins un épisode sur cinq : huit saisons de « Homeland » ne manquent
 * pas à qui suit Timothée Chalamet, qui y passe huit épisodes.
 */
const MIN_EPISODE_SHARE = 0.2;
/** Un an après sa date, un film est sorti partout où il sortira. */
const SETTLED_DAYS = 365;
/** Jusqu'à cette durée, c'est un court métrage (la règle de l'Académie). */
const SHORT_MINUTES = 40;
/** Pages de courts métrages lues, vingt par page. */
const SHORTS_PAGES = 5;
/** Appels TMDB de front pour une même personne. */
const LOOKUPS_AT_ONCE = 8;
/** Une sortie numérique mondiale se reconnaît à la plateforme notée. */
const WORLDWIDE_PLATFORM = /netflix|prime|amazon|disney|apple|max\b/i;

const THEATER_TYPES = [2, 3];
const HOME_TYPES = [4, 5, 6];

/**
 * Un jour décalé.
 * @param {string} day `YYYY-MM-DD`.
 * @param {number} days Nombre de jours.
 * @return {string} Le jour d'arrivée.
 */
export function shifted(day: string, days: number): string {
  return new Date(Date.parse(`${day}T12:00:00Z`) + days * 86400000)
      .toISOString().slice(0, 10);
}

/**
 * Dit si un titre est sorti, donc s'il entre dans le compte. Sans date
 * française, on attend un an après la date affichée par TMDB.
 * @param {ArtistTitle} title Le titre.
 * @param {string} today Date du jour.
 * @return {boolean} Vrai s'il compte.
 */
export function isOut(title: ArtistTitle, today: string): boolean {
  if (title.type === 'tv') return title.seasons > 0;
  if (title.date) return title.date <= today;
  return title.listed !== null &&
    title.listed <= shifted(today, -SETTLED_DAYS);
}

/**
 * Les titres qui comptent aujourd'hui.
 * @param {Artist} artist La filmographie.
 * @param {string} today Date du jour.
 * @return {ArtistTitle[]} Les titres sortis.
 */
export function countedTitles(artist: Artist, today: string): ArtistTitle[] {
  return artist.titles.filter((title) => isOut(title, today));
}

/**
 * Les entrées de galerie qu'il faut pour avoir tout vu d'un titre : le film,
 * ou chacune de ses saisons.
 * @param {ArtistTitle} title Le titre.
 * @return {string[]} Identifiants de galerie.
 */
export function galleryIds(title: ArtistTitle): string[] {
  if (title.type === 'movie') return [`movie-${title.id}`];
  return Array.from({length: title.seasons},
      (_, index) => `tv-${title.id}-s${index + 1}`);
}

/**
 * La liste d'un champ de la réponse TMDB, ou rien.
 * @param {unknown} raw Champ reçu.
 * @return {Raw[]} Les lignes.
 */
function rows(raw: unknown): Raw[] {
  return Array.isArray(raw) ? raw as Raw[] : [];
}

/**
 * Un entier strictement positif.
 * @param {unknown} raw Valeur reçue.
 * @return {number} Le nombre, ou zéro.
 */
function count(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0;
}

/**
 * Une date TMDB complète.
 * @param {unknown} raw Valeur reçue.
 * @return {?string} `YYYY-MM-DD`, ou null.
 */
function day(raw: unknown): string | null {
  const text = typeof raw === 'string' ? raw.slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

/**
 * La date affichée par TMDB pour un film ou une série.
 * @param {Raw} row Ligne de `combined_credits`.
 * @return {?string} La date.
 */
function listedDate(row: Raw): string | null {
  return day(row.media_type === 'tv' ? row.first_air_date : row.release_date);
}

/**
 * Dit si une ligne raconte une histoire : ni documentaire, ni concert, ni
 * émission, ni fiche sans affiche.
 * @param {Raw} row Ligne de `combined_credits`.
 * @param {string} today Date du jour.
 * @return {boolean} Vrai si elle peut compter.
 */
function isFiction(row: Raw, today: string): boolean {
  if (row.adult === true || !count(row.id)) return false;
  if (typeof row.poster_path !== 'string') return false;
  const genres = rows(row.genre_ids) as unknown as number[];
  if (genres.includes(DOCUMENTARY)) return false;
  if (genres.length > 0 && genres.every((id) => id === MUSIC)) return false;
  if (row.media_type === 'tv' && genres.some((id) => SHOW_GENRES.has(id))) {
    return false;
  }
  // Une fiche sans date est un projet. Un titre récent n'a pas encore ses
  // votes ; passé un an, leur absence dit que personne ne le trouve.
  const listed = listedDate(row);
  if (!listed) return false;
  return listed > shifted(today, -SETTLED_DAYS) ||
    (typeof row.vote_count === 'number' && row.vote_count >= MIN_VOTES);
}

/**
 * Les longs et courts métrages de fiction qu'une personne a réalisés.
 * @param {Raw} person Réponse de `/person/{id}` et ses `combined_credits`.
 * @param {string} today Date du jour.
 * @return {Raw[]} Une ligne par film.
 */
function directedRows(person: Raw, today: string): Raw[] {
  const credits = person.combined_credits as {crew?: unknown} | undefined;
  return unique(rows(credits?.crew).filter((row) =>
    row.media_type === 'movie' && row.job === 'Director' &&
    isFiction(row, today)));
}

/**
 * Les films et séries où une personne tient un rôle.
 * @param {Raw} person Réponse de `/person/{id}` et ses `combined_credits`.
 * @param {string} today Date du jour.
 * @return {Raw[]} Une ligne par titre.
 */
function actedRows(person: Raw, today: string): Raw[] {
  const credits = person.combined_credits as {cast?: unknown} | undefined;
  return unique(rows(credits?.cast).filter((row) =>
    (row.media_type === 'movie' || (row.media_type === 'tv' &&
      count(row.episode_count) >= MIN_EPISODES)) &&
    !NOT_A_ROLE.test(typeof row.character === 'string' ? row.character : '') &&
    isFiction(row, today)));
}

/**
 * Une ligne par titre : TMDB en rend une par rôle ou par métier.
 * @param {Raw[]} list Lignes lues.
 * @return {Raw[]} Sans doublon.
 */
function unique(list: Raw[]): Raw[] {
  const byKey = new Map<string, Raw>();
  for (const row of list) {
    const key = `${row.media_type}-${row.id}`;
    if (!byKey.has(key)) byKey.set(key, row);
  }
  return [...byKey.values()];
}

/**
 * Le métier qu'on retient d'une personne. TMDB le dit pour la plupart ; pour
 * une scénariste ou un producteur, on regarde ce qu'il y a à voir.
 * @param {Raw} person Réponse de `/person/{id}`.
 * @param {string} today Date du jour.
 * @return {ArtistRole} Réalisateur ou acteur.
 */
export function roleOf(person: Raw, today: string): ArtistRole {
  if (person.known_for_department === 'Directing') return 'director';
  if (person.known_for_department === 'Acting') return 'actor';
  return directedRows(person, today).length >
    actedRows(person, today).length ? 'director' : 'actor';
}

/**
 * La sortie d'un film en France, d'après `/movie/{id}/release_dates` : la
 * salle d'abord, la maison sinon. Une avant-première n'est pas une sortie.
 * Un film de plateforme n'a souvent qu'une date américaine, la même partout.
 * @param {Raw} payload Réponse TMDB.
 * @return {?Object} La date et le lieu, ou null.
 */
export function frenchRelease(
    payload: Raw,
): {date: string; kind: ReleaseKind} | null {
  const countries = rows(payload.results);
  const french = rows(countries.find((c) =>
    c.iso_3166_1 === 'FR')?.release_dates);
  const earliest = (list: Raw[], types: number[]): string | null =>
    list.filter((entry) => types.includes(entry.type as number))
        .map((entry) => day(entry.release_date))
        .filter((date): date is string => date !== null)
        .sort()[0] ?? null;

  const theater = earliest(french, THEATER_TYPES);
  if (theater) return {date: theater, kind: 'theater'};
  const home = earliest(french, HOME_TYPES);
  if (home) return {date: home, kind: 'streaming'};
  const platform = earliest(countries
      .flatMap((c) => rows(c.release_dates))
      .filter((entry) => typeof entry.note === 'string' &&
        WORLDWIDE_PLATFORM.test(entry.note)), [4]);
  return platform ? {date: platform, kind: 'streaming'} : null;
}

/**
 * Applique `work` à chaque élément, quelques-uns à la fois.
 * @param {T[]} items Éléments.
 * @param {Function} work Traitement.
 * @return {Promise<R[]>} Résultats, dans l'ordre.
 */
async function eachFew<T, R>(
    items: T[], work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from(
      {length: Math.min(LOOKUPS_AT_ONCE, items.length)}, async () => {
        while (next < items.length) {
          const index = next++;
          results[index] = await work(items[index]);
        }
      }));
  return results;
}

/**
 * Les courts métrages parmi ces films. `combined_credits` ne donne pas les
 * durées ; `/discover` sait les filtrer, mais range parfois un long métrage
 * parmi les courts (« Les Infiltrés »). La fiche de chaque suspect tranche.
 * @param {number} personId La personne.
 * @param {Raw[]} films Films de fiction retenus.
 * @param {Fetch} fetch Accès à TMDB.
 * @return {Promise<Set<number>>} Identifiants des courts métrages.
 */
async function shortFilms(
    personId: number, films: Raw[], fetch: Fetch,
): Promise<Set<number>> {
  const listed = new Set<number>();
  for (let page = 1; page <= SHORTS_PAGES; page++) {
    const found = await fetch('/discover/movie', {
      'with_people': String(personId),
      'with_runtime.gte': '1',
      'with_runtime.lte': String(SHORT_MINUTES),
      'page': String(page),
    });
    for (const row of rows(found.results)) listed.add(count(row.id));
    if (page >= (Number(found.total_pages) || 1)) break;
  }
  const suspects = films.map((row) => row.id as number)
      .filter((id) => listed.has(id));
  const runtimes = await eachFew(suspects, async (id) =>
    count((await fetch(`/movie/${id}`, {})).runtime));
  return new Set(suspects.filter((_, index) =>
    runtimes[index] > 0 && runtimes[index] <= SHORT_MINUTES));
}

/**
 * Lit la filmographie d'une personne et date ce qui vient de sortir ou va
 * sortir. Ce qu'on savait déjà d'un titre sorti n'est pas redemandé.
 * @param {Raw} person Réponse de `/person/{id}` et ses `combined_credits`,
 *   lue en français : TMDB y affiche alors les dates françaises.
 * @param {Fetch} fetch Accès à TMDB.
 * @param {string} today Date du jour.
 * @param {?Artist} known La version précédente.
 * @return {Promise<Artist>} La filmographie.
 */
export async function readArtist(
    person: Raw, fetch: Fetch, today: string, known: Artist | null,
): Promise<Artist> {
  const personId = count(person.id);
  const role = roleOf(person, today);
  const all = role === 'director' ?
    directedRows(person, today) : actedRows(person, today);
  const films = all.filter((row) => row.media_type === 'movie');
  const shorts = films.length > 0 ?
    await shortFilms(personId, films, fetch) : new Set<number>();
  const before = new Map((known?.titles ?? [])
      .map((title) => [`${title.type}-${title.id}`, title]));
  const settled = shifted(today, -SETTLED_DAYS);

  const titles = await eachFew(
      all.filter((row) => row.media_type === 'tv' ||
        !shorts.has(row.id as number)),
      async (row): Promise<ArtistTitle | null> => {
        const id = row.id as number;
        const listed = listedDate(row);
        if (row.media_type === 'tv') {
          const old = before.get(`tv-${id}`);
          if (old?.ended) return old;
          const show = await fetch(`/tv/${id}`, {});
          if (count(row.episode_count) <
            count(show.number_of_episodes) * MIN_EPISODE_SHARE) return null;
          return {
            type: 'tv', id, date: listed, listed, kind: 'streaming',
            seasons: airedSeasonCount(listSeasons(show.seasons), today),
            ended: show.status === 'Ended' || show.status === 'Canceled',
          };
        }
        const film: ArtistTitle = {
          type: 'movie', id, date: listed, listed, kind: 'theater',
          seasons: 0, ended: false,
        };
        if (listed !== null && listed <= settled) return film;
        const old = before.get(`movie-${id}`);
        if (old?.date && old.date <= today) return old;
        const release = frenchRelease(
            await fetch(`/movie/${id}/release_dates`, {}));
        return {
          ...film,
          date: release?.date ?? null, kind: release?.kind ?? 'theater',
        };
      });

  return {
    personId,
    name: typeof person.name === 'string' ? person.name : '',
    profilePath: typeof person.profile_path === 'string' ?
      person.profile_path : null,
    gender: count(person.gender),
    role,
    titles: titles.filter((title): title is ArtistTitle => title !== null),
  };
}

/**
 * Rédige l'annonce d'une sortie, dans les deux langues de l'app.
 * @param {string} name L'artiste.
 * @param {Object} title Le titre du film en français et en anglais.
 * @param {ReleaseKind} kind Salle ou plateforme.
 * @return {Object} Titre et corps par langue.
 */
export function releaseText(
    name: string, title: {fr: string; en: string}, kind: ReleaseKind,
): Record<'fr' | 'en', {title: string; body: string}> {
  // « d'Ari Aster », mais « de Yórgos Lánthimos » : l'élision suit le son.
  const of = /^[aeiouàâäéèêëîïôöùûüAEIOUÀÂÄÉÈÊËÎÏÔÖÙÛÜ]/.test(name) ?
    'd\'' : 'de ';
  const inTheaters = kind === 'theater';
  return {
    fr: {
      title: `Le nouveau film ${of}${name}`,
      body: `« ${title.fr} » ${inTheaters ?
        'sort aujourd\'hui au cinéma.' :
        'est disponible aujourd\'hui en streaming.'}`,
    },
    en: {
      title: `${name}'s new movie`,
      body: `“${title.en}” ${inTheaters ?
        'is in theaters today.' : 'is streaming today.'}`,
    },
  };
}

/** Films vus au moins : deux films sur quatre ne font pas une passion. */
const HALL_MIN_SEEN = 3;
/** Films manquants au plus pour qu'un artiste soit annoncé « bientôt ». */
export const NEAR_LEFT = 3;

/** Où un compte en est d'une filmographie. */
export interface Progress {
  seen: number;
  total: number;
  /** Films vus à partir desquels l'artiste entre. */
  need: number;
}

/**
 * Le nombre de films à voir pour qu'un artiste entre dans le hall : la moitié
 * de ses films, et trois au moins. Aucun plafond (décision du 17 décembre
 * 2026) : cinquante-sept films pour Robert De Niro, cela se mérite.
 *
 * L'app a la même règle, dans `ArtistProgress.need` : les deux se changent
 * ensemble.
 * @param {number} total Titres sortis.
 * @return {number} Le seuil.
 */
export function needed(total: number): number {
  return Math.max(HALL_MIN_SEEN, Math.ceil(total / 2));
}

/**
 * Compte les titres vus. Une série compte quand toutes ses saisons le sont.
 * @param {Artist} artist La filmographie.
 * @param {Set<string>} library Identifiants de la galerie.
 * @param {string} today Date du jour.
 * @return {Progress} Vus, en tout, et le seuil.
 */
export function progress(
    artist: Artist, library: Set<string>, today: string,
): Progress {
  const titles = countedTitles(artist, today);
  return {
    seen: titles.filter((title) =>
      galleryIds(title).every((id) => library.has(id))).length,
    total: titles.length,
    need: needed(titles.length),
  };
}

/**
 * Dit si un artiste a sa place dans le hall.
 *
 * Une place gagnée se garde : un nouveau film peut faire repasser sous la
 * moitié sans qu'on y soit pour rien. On ne sort qu'en retirant soi-même des
 * films de sa galerie, ce qui se voit au compte, qui baisse.
 * @param {Progress} now Le compte du jour.
 * @param {?number} before Films vus au dernier passage, ou null si l'artiste
 *   n'a jamais gagné sa place (les ajouts à la main d'avant cette règle).
 * @return {boolean} Vrai s'il y est.
 */
export function belongs(now: Progress, before: number | null): boolean {
  return now.seen >= now.need || (before !== null && now.seen >= before);
}

/**
 * Dit si un artiste est sur le point d'entrer.
 * @param {Progress} now Le compte du jour.
 * @return {boolean} Vrai s'il manque trois films au plus.
 */
export function isNear(now: Progress): boolean {
  const left = now.need - now.seen;
  return now.total >= now.need && now.seen > 0 &&
    left > 0 && left <= NEAR_LEFT;
}

/**
 * Les titres d'une personne, sans bâtir sa filmographie : une seule réponse
 * de TMDB au lieu d'une dizaine. `combined_credits` compte trop large (les
 * courts, les séries traversées), ce que `leftAtLeast` corrige.
 * @param {Raw} person Réponse de `/person/{id}` et ses `combined_credits`.
 * @param {string} today Date du jour.
 * @return {string[]} Identifiants de galerie, la première saison valant
 *   pour toute la série.
 */
export function roughTitles(person: Raw, today: string): string[] {
  const all = roleOf(person, today) === 'director' ?
    directedRows(person, today) : actedRows(person, today);
  return all.map((row) => row.media_type === 'tv' ?
    `tv-${row.id}-s1` : `movie-${row.id}`);
}

/**
 * Estime combien de films manquent au moins. On retire trois titres sur dix
 * pour ne laisser passer personne.
 * @param {string[]} titles Les titres, au plus large (`roughTitles`).
 * @param {Set<string>} library Identifiants de la galerie.
 * @return {number} Films manquants, au plus juste.
 */
export function leftAtLeast(titles: string[], library: Set<string>): number {
  return needed(Math.floor(titles.length * 0.7)) -
    titles.filter((id) => library.has(id)).length;
}

/** Premiers rôles lus par film : au-delà, on ne retient plus les visages. */
const CAST_READ = 5;

/**
 * Les personnes qu'un film fait avancer : son réalisateur et ses cinq
 * premiers rôles. Sans photo, le portrait serait un emplacement vide.
 * @param {Raw} credits Réponse de `/movie/{id}/credits`.
 * @return {number[]} Leurs identifiants.
 */
export function leads(credits: Raw): number[] {
  const people = [
    ...rows(credits.crew).filter((row) => row.job === 'Director'),
    ...rows(credits.cast).slice(0, CAST_READ).filter((row) =>
      !NOT_A_ROLE.test(String(row.character ?? ''))),
  ];
  return [...new Set(people
      .filter((row) => typeof row.profile_path === 'string')
      .map((row) => count(row.id)).filter((id) => id > 0))];
}

/** Un titre à proposer sur l'accueil, et l'artiste qui l'amène. */
export interface ArtistPick<T> {
  row: T;
  artistId: number;
}

/**
 * Mêle les titres de plusieurs artistes : le plus connu de chacun d'abord,
 * puis le deuxième de chacun. Un titre commun n'est montré qu'une fois.
 * @param {Object[]} artists Chaque artiste et ses titres, du plus connu au
 *   moins connu.
 * @param {Function} keyOf L'identité d'un titre.
 * @param {number} limit Titres rendus au plus.
 * @return {ArtistPick[]} La rangée.
 */
export function interleave<T>(
    artists: {id: number; rows: T[]}[], keyOf: (row: T) => string,
    limit: number,
): ArtistPick<T>[] {
  const shown = new Set<string>();
  const out: ArtistPick<T>[] = [];
  const queues = artists.map(({id, rows: list}) => ({id, list: [...list]}));
  while (out.length < limit && queues.some(({list}) => list.length > 0)) {
    for (const {id, list} of queues) {
      let row = list.shift();
      while (row !== undefined && shown.has(keyOf(row))) row = list.shift();
      if (row === undefined || out.length >= limit) continue;
      shown.add(keyOf(row));
      out.push({row, artistId: id});
    }
  }
  return out;
}
