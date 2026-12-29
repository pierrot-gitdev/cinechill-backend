/* ===================================================================== *
 *  CinéMatch : les règles communes aux deux moteurs
 *
 *  Ce qui reste du moteur v2 depuis que les cinq se notent par la fiche
 *  (`fiche.ts`) et par la carte (`carte/`) : les filtres durs de la soirée
 *  et leur élargissement, le repos d'un film déjà montré, la règle de la
 *  famille, l'accord d'une série avec le temps qu'on veut lui donner, et le
 *  tirage déterministe. Le score à huit axes, ses poids appris sur les
 *  comparaisons de la Porte et la composition des cinq sont partis avec
 *  `getCineMatchFive` (18 octobre 2026).
 *
 *  Module pur : aucune dépendance Firebase, aucun appel réseau.
 * ===================================================================== */

/** Un film candidat, tel que le moteur le lit. */
export interface EngineFilm {
  id: number;
  genreIds: number[];
  year: number | null;
  voteCount: number | null;
  /** La durée du film, ou celle d'un épisode pour une série. */
  runtime: number | null;
  providerIds: number[];
  /**
   * Vrai si on peut le louer. Absent : on ne le sait pas encore (la carte ne
   * relève que les offres incluses) ; il passe le filtre, et sa fiche du
   * jour tranche avant qu'on le propose.
   */
  rentable?: boolean;
  listed: boolean;
  certification: string | null;
  /** Séries seulement : saisons sorties. */
  seasonCount?: number | null;
  /** Séries seulement : épisodes de ces saisons. */
  episodeCount?: number | null;
  /** Séries seulement : terminée, en cours, annulée. */
  status?: SeriesStatus | null;
}

/**
 * Le moteur des séries est le moteur des films, avec trois différences : on
 * choisit dans quoi s'engager et non une soirée, une série peut ne pas avoir
 * de fin, et essayer ne coûte qu'un épisode. Tout ce qui suit est optionnel :
 * absent, le moteur rend exactement ce qu'il rendait pour un film.
 */
export type SeriesStatus = 'ended' | 'returning' | 'canceled';

/**
 * Le temps total qu'on accepte de donner à une série. Il remplace l'énergie,
 * qui règle une soirée : une série ne se choisit pas pour une soirée.
 */
export type Engagement = 'mini' | 'season' | 'long' | 'any';

/** Un film de la galerie, vu. */
export interface EngineGalleryFilm {
  id: number;
  genreIds: number[];
  loved: boolean;
}

export type Company = 'alone' | 'duo' | 'family';
export type Duration = 'short' | 'medium' | 'long' | 'any';

export interface Situation {
  company: Company;
  /** La durée du film, ou celle d'un épisode quand `kind` vaut `series`. */
  duration: Duration;
  /** Identifiants de plateformes TMDB, en chaîne. Vide = pas de filtre. */
  platformIds: string[];
  /**
   * Films seulement : ceux qu'on peut louer comptent aussi, où que ce soit.
   * Avec `platformIds` vide, on ne cherche que ceux-là.
   */
  includeRent?: boolean;
  /** Absent : un film. */
  kind?: 'film' | 'series';
}

/** Ce que le journal d'exposition sait d'un film, dates en millisecondes. */
export interface ExposureRecord {
  shownCount: number;
  lastShownAt: number | null;
  chosenAt: number | null;
  /** Envoyé à l'app, vu ou non : elle ne déclare que ce qui est apparu. */
  servedAt?: number | null;
  /**
   * Jours de repos depuis la dernière apparition (`restDaysOf`), `Infinity`
   * pour toujours. Absent : le repos court.
   */
  restDays?: number;
}

/** Ce qui a été élargi pour trouver assez de films. */
export interface Widening {
  duration: boolean;
  platforms: boolean;
}

/* --------------------------------------------------------------------- *
 *  Les constantes
 * --------------------------------------------------------------------- */

/** La pénalité maximale d'un film montré, et sa décroissance en jours. */
const EXPOSURE_PENALTY = 1.2;
const EXPOSURE_DECAY_DAYS = 7;
/** Au-delà, un film montré ne pèse plus rien. */
export const EXPOSURE_MEMORY_DAYS = 14;
/** Le repos court : un film lancé, ou mis dans « À voir plus tard ». */
const SHORT_REST_DAYS = 14;
/**
 * Le repos d'un titre vu et laissé de côté, selon le nombre de soirées où il
 * est apparu : la première, la deuxième, puis les suivantes. Quatorze jours
 * pour tous jusqu'au 24 décembre 2026 : une personne qui venait chaque
 * semaine revoyait un film sur deux. Avec 45 jours pour les séries, elle en
 * revoyait encore 40 % ; avec 120, 4 %, et les cinq restent remplis. Moins
 * nombreuses que les films, elles finissent par revenir après deux ans.
 */
const FILM_REST_DAYS = [120, 365, Infinity];
const SERIES_REST_DAYS = [120, 365, 720];
/** À partir de ce nombre de soirées, le repos est le plus long. */
export const LONGEST_REST_FROM = 3;
/** Le plus long des repos qui finissent. */
export const REST_MEMORY_DAYS = 720;
/**
 * Deux apparitions à moins de douze heures font une seule soirée : l'app
 * déclare une affiche à chaque retour sur l'écran.
 */
export const SAME_EVENING_MS = 12 * 3600 * 1000;
/** Un film servi sans qu'on sache s'il a été vu revient plus vite. */
export const SERVED_REST_DAYS = 3;
/**
 * Le repos cède quand il ne laisse plus ce nombre de films qui conviennent :
 * deux propositions de cinq. Les plus anciens reviennent d'abord.
 */
const REST_KEEPS = 10;

const DAY_MS = 24 * 3600 * 1000;

/** Ce que pèse l'accord avec l'engagement demandé, en unités brutes. */
const ENGAGEMENT_WEIGHT = 1.0;
/**
 * Une histoire qui s'arrête sans fin. On la pénalise franchement quand on
 * cherche à s'engager ; à peine quand on veut « une saison pour voir ».
 */
const CANCELED_PENALTY = 0.8;
const CANCELED_PENALTY_TRIAL = 0.3;
/** Une histoire qui a sa fin, un peu plus quand on cherche à durer. */
const ENDED_BONUS = 0.2;
const ENDED_BONUS_LONG = 0.4;
/** Au-delà, une mini-série n'en est plus une. */
const MINI_MAX_HOURS = 8;
/** Une longue histoire, en saisons sorties. */
const LONG_MIN_SEASONS = 3;
/** Le pas d'élargissement de la durée d'un épisode, en minutes. */
const SERIES_WIDEN_STEP = 10;
const GENRE_HORROR = 27;
/** Les classifications écartées quand on regarde en famille. */
const FAMILY_BLOCKED_CERTIFICATIONS = new Set(['16', '18']);

/**
 * Vrai si un film peut se regarder en famille : pas d'horreur, pas de
 * classification 16 ou 18. Les classifications TV françaises s'écrivent
 * parfois « -16 » : seuls les chiffres comptent. Pour un film (« U »,
 * « 12 », « 16 »), rien ne change.
 * @param {number[]} genreIds Genres TMDB.
 * @param {?string} certification Classification.
 * @return {boolean} Vrai si le film passe.
 */
export function familyAllows(
    genreIds: number[], certification: string | null,
): boolean {
  if (genreIds.includes(GENRE_HORROR)) return false;
  const digits = (certification ?? '').replace(/[^0-9]/g, '');
  return !FAMILY_BLOCKED_CERTIFICATIONS.has(digits);
}

/* --------------------------------------------------------------------- *
 *  Filtres durs et élargissement
 * --------------------------------------------------------------------- */

/** Ce que les filtres doivent savoir de la soirée. */
export interface FilterContext {
  situation: Situation;
  /** Films à écarter d'office : la galerie, déjà vue. */
  excludedIds: Set<number>;
  exposure: Map<number, ExposureRecord>;
  now: number;
  /**
   * Ce qu'un refus motivé écarte pour la soirée (« Pas ce genre ce soir »,
   * « Trop long »…). Jamais élargi : la personne vient de le dire.
   */
  avoid?: ((film: EngineFilm) => boolean) | null;
}

/** Le résultat des filtres. */
export interface FilterResult {
  eligible: EngineFilm[];
  /** Les éligibles qui passaient le filtre d'origine, sans élargissement. */
  conforming: Set<number>;
  widened: Widening | null;
}

/** En deçà, on élargit. */
const WIDEN_BELOW = 3;
/** Le pas d'élargissement de la durée, de chaque côté, et le nombre de pas. */
const WIDEN_DURATION_STEP = 15;
const WIDEN_DURATION_STEPS = 4;
/**
 * L'élargissement de durée le plus large, en minutes. Le vivier TMDB s'en
 * sert pour aller chercher, quand il le faut, de quoi élargir vraiment.
 */
export const DURATION_WIDEN_MAX_MINUTES =
  WIDEN_DURATION_STEP * WIDEN_DURATION_STEPS;
/** La même chose pour la durée d'un épisode. */
export const SERIES_DURATION_WIDEN_MAX_MINUTES =
  SERIES_WIDEN_STEP * WIDEN_DURATION_STEPS;

/**
 * Combien de jours un titre apparu à l'écran se repose.
 * @param {Object} shown Ce qu'on sait de ses apparitions.
 * @param {number} shown.evenings Soirées où il est apparu.
 * @param {?number} shown.lastShownAt Dernière apparition.
 * @param {?number} shown.chosenAt Dernier lancement.
 * @param {boolean} shown.wanted Il est dans « À voir plus tard ».
 * @param {string} kind Film ou série.
 * @return {number} Jours, `Infinity` pour toujours.
 */
export function restDaysOf(
    shown: {evenings: number; lastShownAt: number | null;
      chosenAt: number | null; wanted: boolean},
    kind: 'film' | 'series',
): number {
  // Lancé la dernière fois qu'il est apparu : il n'a pas été laissé de côté.
  const chosen = shown.chosenAt !== null &&
    shown.chosenAt >= (shown.lastShownAt ?? 0) - SAME_EVENING_MS;
  if (shown.wanted || chosen) return SHORT_REST_DAYS;
  const steps = kind === 'series' ? SERIES_REST_DAYS : FILM_REST_DAYS;
  return steps[Math.min(Math.max(shown.evenings, 1), steps.length) - 1];
}

/**
 * Vrai si un film déjà proposé doit se reposer : `restDays` jours s'il est
 * apparu à l'écran, trois s'il a seulement été servi.
 * @param {ExposureRecord | undefined} record Journal du film.
 * @param {number} now Instant présent.
 * @return {boolean} Vrai si le film est exclu.
 */
export function isResting(
    record: ExposureRecord | undefined, now: number,
): boolean {
  if (!record) return false;
  const within = (at: number | null | undefined, days: number): boolean =>
    typeof at === 'number' && (now - at) / DAY_MS < days;
  return within(record.lastShownAt, record.restDays ?? SHORT_REST_DAYS) ||
    within(record.servedAt, SERVED_REST_DAYS);
}

/**
 * Les films qui ne se reposent pas, complétés par ceux qui se reposent
 * depuis le plus longtemps quand il n'en reste pas assez. Ceux qui ne
 * devaient plus revenir passent en dernier.
 * @param {T[]} films Les films, dans leur ordre.
 * @param {Map<number, ExposureRecord>} exposure Le journal d'exposition.
 * @param {number} now Instant présent.
 * @param {number} keep Nombre de films à laisser, s'il y en a autant.
 * @return {T[]} Les films gardés, dans le même ordre.
 */
export function freshFirst<T extends {id: number}>(
    films: T[], exposure: Map<number, ExposureRecord>, now: number,
    keep: number,
): T[] {
  const lastSeen = (film: T): number => {
    const record = exposure.get(film.id);
    return Math.max(record?.lastShownAt ?? 0, record?.servedAt ?? 0);
  };
  const retired = (film: T): number =>
    exposure.get(film.id)?.restDays === Infinity ? 1 : 0;
  const resting = films.filter((film) =>
    isResting(exposure.get(film.id), now));
  const back = new Set(resting
      .sort((a, b) => retired(a) - retired(b) || lastSeen(a) - lastSeen(b))
      .slice(0, Math.max(0, keep - (films.length - resting.length)))
      .map((film) => film.id));
  return films.filter((film) => back.has(film.id) ||
    !isResting(exposure.get(film.id), now));
}

/**
 * Vrai si le film tient dans la durée demandée, élargie de `steps` pas.
 * Un film sans durée ne passe jamais quand une durée est demandée : mieux
 * vaut un film de moins qu'une soirée qui déborde.
 * @param {number | null} runtime Durée du film, en minutes.
 * @param {Duration} duration Durée demandée.
 * @param {number} steps Pas d'élargissement.
 * @param {string} kind `series` pour la durée d'un épisode.
 * @return {boolean} Vrai si le film convient.
 */
function fitsDuration(
    runtime: number | null, duration: Duration, steps: number,
    kind?: 'film' | 'series',
): boolean {
  if (duration === 'any') return true;
  if (runtime === null || !(runtime > 0)) return false;
  if (kind === 'series') {
    // La durée d'un épisode : moins d'une demi-heure, autour de trois quarts
    // d'heure, une heure et plus. Le pas d'élargissement est de dix minutes :
    // un épisode de 40 minutes un soir « court » déborde déjà.
    const seriesSlack = steps * SERIES_WIDEN_STEP;
    if (duration === 'short') return runtime <= 35 + seriesSlack;
    if (duration === 'long') return runtime >= 55 - seriesSlack;
    return runtime >= 30 - seriesSlack && runtime <= 60 + seriesSlack;
  }
  const slack = steps * WIDEN_DURATION_STEP;
  if (duration === 'short') return runtime < 90 + slack;
  if (duration === 'long') return runtime > 120 - slack;
  return runtime >= 90 - slack && runtime <= 120 + slack;
}

/**
 * Les filtres durs, puis l'élargissement par paliers s'il reste moins de
 * trois films.
 *
 * L'ordre des paliers dit ce qui compte le plus : la durée cède d'abord,
 * quart d'heure par quart d'heure, parce qu'un film de 1 h 45 un soir
 * « moins d'1 h 30 » reste une soirée tenable ; les plateformes cèdent
 * ensuite, parce qu'un film qui n'est pas chez soi coûte un abonnement. Le
 * palier « plateformes » repart de la durée d'origine : on n'élargit
 * jamais deux choses quand une seule suffit.
 * @param {EngineFilm[]} films Le vivier.
 * @param {FilterContext} ctx La soirée.
 * @return {FilterResult} Les éligibles et ce qui a été élargi.
 */
export function applyFilters(
    films: EngineFilm[], ctx: FilterContext,
): FilterResult {
  const {situation} = ctx;
  const platforms = new Set(
      situation.platformIds
          .map((id) => Number(id))
          .filter((id) => Number.isFinite(id)),
  );

  // Ce qui ne s'élargit jamais : le déjà-vu, et ce qu'on ne montre pas à
  // des enfants.
  const allowed = films.filter((film) => {
    if (!Number.isFinite(film.id) || film.id <= 0) return false;
    if (ctx.excludedIds.has(film.id)) return false;
    if (ctx.avoid && ctx.avoid(film)) return false;
    if (situation.company === 'family' &&
        !familyAllows(film.genreIds, film.certification)) {
      return false;
    }
    return true;
  });

  const rent = situation.includeRent === true;
  const filtersPlace = platforms.size > 0 || rent;
  const onPlatform = (film: EngineFilm): boolean =>
    !filtersPlace ||
    film.providerIds.some((id) => platforms.has(id)) ||
    (rent && film.rentable !== false);
  // Un film déjà proposé, sur la bonne plateforme et de la bonne durée, vaut
  // mieux qu'un film neuf qui ne convient pas : le repos cède avant.
  const rested = new Set(freshFirst(allowed.filter((film) =>
    fitsDuration(film.runtime, situation.duration, 0, situation.kind) &&
    onPlatform(film)), ctx.exposure, ctx.now, REST_KEEPS)
      .map((film) => film.id));
  const base = allowed.filter((film) => rested.has(film.id) ||
    !isResting(ctx.exposure.get(film.id), ctx.now));
  const pass = (steps: number, anyPlatform: boolean): EngineFilm[] =>
    base.filter((film) =>
      fitsDuration(film.runtime, situation.duration, steps, situation.kind) &&
      (anyPlatform || onPlatform(film)));

  const strict = pass(0, false);
  const conforming = new Set(strict.map((film) => film.id));
  if (strict.length >= WIDEN_BELOW) {
    return {eligible: strict, conforming, widened: null};
  }

  const durationSteps = situation.duration === 'any' ?
    [] : Array.from({length: WIDEN_DURATION_STEPS}, (_, i) => i + 1);
  let last = strict;
  let widened: Widening = {duration: false, platforms: false};

  for (const steps of durationSteps) {
    last = pass(steps, false);
    widened = {duration: true, platforms: false};
    if (last.length >= WIDEN_BELOW) {
      return {eligible: last, conforming, widened};
    }
  }

  if (filtersPlace) {
    for (const steps of [0, ...durationSteps]) {
      last = pass(steps, true);
      widened = {duration: steps > 0, platforms: true};
      if (last.length >= WIDEN_BELOW) break;
    }
  }

  // Même élargi à fond, on rend ce qu'on a : deux films valent mieux
  // qu'une erreur. Seul un vivier vide fera dire « rien » à l'appelant.
  const somethingChanged = widened.duration || widened.platforms;
  return {
    eligible: last,
    conforming,
    widened: somethingChanged && last.length > 0 ? widened : null,
  };
}

/* --------------------------------------------------------------------- *
 *  Ce qui décale une note
 * --------------------------------------------------------------------- */

/**
 * La pénalité d'exposition : un film montré récemment recule, d'autant
 * plus que c'était récent. Le remontrer tout de suite dirait qu'on n'a pas
 * vu qu'il n'a pas été choisi.
 * @param {ExposureRecord | undefined} record Journal du film.
 * @param {number} now Instant présent.
 * @return {number} Pénalité, positive.
 */
export function exposurePenalty(
    record: ExposureRecord | undefined, now: number,
): number {
  const last = Math.max(record?.lastShownAt ?? 0, record?.servedAt ?? 0);
  if (last === 0) return 0;
  const days = Math.max(0, (now - last) / DAY_MS);
  if (days >= EXPOSURE_MEMORY_DAYS) return 0;
  return EXPOSURE_PENALTY * Math.exp(-days / EXPOSURE_DECAY_DAYS);
}

/**
 * Le temps total d'une série, en heures. Sans durée d'épisode, trois quarts
 * d'heure : c'est la durée la plus courante d'une fiction.
 * @param {EngineFilm} film La série.
 * @return {number} Heures.
 */
function seriesHours(film: EngineFilm): number {
  return ((film.episodeCount ?? 0) * (film.runtime ?? 45)) / 60;
}

/**
 * L'accord d'une série avec l'engagement demandé.
 * @param {EngineFilm} film La série.
 * @param {?Engagement} engagement Le temps total accepté.
 * @return {number} Positif si elle tient, négatif sinon.
 */
export function engagementFit(
    film: EngineFilm, engagement: Engagement | null | undefined,
): number {
  if (!engagement || engagement === 'any' || engagement === 'season') return 0;
  const seasons = film.seasonCount ?? 0;
  if (engagement === 'mini') {
    const oneShot = seasons === 1 && film.status !== 'returning';
    const hours = seriesHours(film);
    if (oneShot || (hours > 0 && hours <= MINI_MAX_HOURS)) {
      return ENGAGEMENT_WEIGHT;
    }
    return -ENGAGEMENT_WEIGHT * (hours > 20 ? 1 : 0.5);
  }
  return seasons >= LONG_MIN_SEASONS ?
    ENGAGEMENT_WEIGHT : -0.6 * ENGAGEMENT_WEIGHT;
}

/**
 * Ce que le statut d'une série change : une histoire annulée recule, une
 * histoire terminée avance un peu.
 * @param {EngineFilm} film La série.
 * @param {?Engagement} engagement Le temps total accepté.
 * @return {number} Décalage brut.
 */
export function statusTerm(
    film: EngineFilm, engagement: Engagement | null | undefined,
): number {
  if (film.status === 'canceled') {
    return engagement === 'season' || engagement === 'mini' ?
      -CANCELED_PENALTY_TRIAL : -CANCELED_PENALTY;
  }
  if (film.status === 'ended') {
    return engagement === 'long' ? ENDED_BONUS_LONG : ENDED_BONUS;
  }
  return 0;
}

/* --------------------------------------------------------------------- *
 *  Le tirage
 * --------------------------------------------------------------------- */

/**
 * Hachage FNV-1a d'une chaîne, sur 32 bits.
 * @param {string} text Texte.
 * @return {number} Empreinte.
 */
function hashString(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Un générateur pseudo-aléatoire déterministe (mulberry32). Un tirage
 * dépend de sa graine (la personne, le jour, la soirée) : rouvrir l'écran
 * rend les mêmes films, le lendemain en rend d'autres.
 * @param {string} key Graine.
 * @return {function(): number} Tirage sur [0, 1).
 */
export function seededRandom(key: string): () => number {
  let state = hashString(key);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
