/* ===================================================================== *
 *  La ressemblance de deux films, apprise sur des verdicts
 *
 *  Le 1er janvier 2027, 28 150 conseils ont été jugés à l'aveugle
 *  (`scripts/simulation`) : 16 550 paires, 1 081 films de départ. Une
 *  régression a cherché ce qui distingue un bon conseil d'un mauvais parmi
 *  quarante indices. Huit suffisent. Sur des films de départ absents de
 *  l'apprentissage, les cinq mieux notés sont bons à 72,6 %, contre 68,3 %
 *  avec l'ancienne somme et 68,9 % avec quatre signaux à parts égales.
 *
 *  Ce qu'elle dit : les étiquettes partagées comptent le double de tout autre
 *  signal. Les acteurs, les auteurs et la langue n'apportent rien de plus :
 *  on rapproche des histoires, comme Pierre l'a demandé le 13 décembre 2026.
 *
 *  Servis par le moteur, part de bons films sur deux tirages de départs
 *  neufs, environ 360 demandes par ligne :
 *   - « Trouver mon film », sans réponse : 60 → 68 % ;
 *   - le même, avec réponse : 60 → 62 %, avec retouche : 54 → 55 % ;
 *   - « Un film comme… » : 58 → 61 %, avec réponse : 65 → 67 %.
 *  Seul le premier gain est large ; les autres sont petits, aucun ne baisse.
 *
 *  Essayés sans gain : des arbres de décision à la place de la somme, la même
 *  formule pour comparer aux coups de cœur, ne garder que les 60 films les
 *  plus proches, exiger la ressemblance ET le goût. Pour la réapprendre :
 *  `scripts/simulation/learn.cjs`.
 *
 *  Module pur.
 * ===================================================================== */

/** Ce qu'on compare entre le film choisi et un candidat. */
export interface LikenessSignals {
  /** Les étiquettes partagées, de 0 à 1 ; null sans fiche écrite. */
  labels: number | null;
  /** L'écart des dix mesures, 0 pour deux soirées identiques ; null sans. */
  gap: number | null;
  /** La proximité sur la carte, de −1 à 1. */
  carte: number;
  /** Le sujet et le genre chez TMDB, de 0 à 1. */
  story: number;
  /** Les mots-clés TMDB seuls, de 0 à 1. */
  keywords: number;
  /** Les années de sortie, null si inconnues. */
  years: [number | null, number | null];
  voteCount: number;
  voteAverage: number;
}

/**
 * Les poids, par unité de chaque signal. En écarts types : étiquettes 0,85,
 * carte 0,41, mesures 0,37, sujet 0,32, votes 0,25, mots-clés 0,20, années
 * 0,17, note 0,12.
 */
const WEIGHTS = {
  labels: 4.93, gap: 0.344, carte: 1.396, story: 2.766, keywords: 2.315,
  years: 0.142, votes: 0.407, rating: 0.175,
};
/** L'écart des mesures d'un candidat moyen, prêté à un film sans fiche. */
const UNKNOWN_GAP = 4;
/** L'année prêtée à un film qui n'en a pas. */
const UNKNOWN_YEAR = 2000;
/** Au-delà de quarante ans d'écart, rien ne s'ajoute. */
const MAX_YEARS = 40;
/** Les votes comptent par leur logarithme, entre ces deux bornes. */
const VOTES: [number, number] = [10, 20000];

/**
 * La ressemblance apprise. Elle n'a de sens que comparée à celle d'un autre
 * candidat pour le même film de départ.
 * @param {LikenessSignals} s Les signaux.
 * @return {number} La ressemblance, plus haute pour un meilleur conseil.
 */
export function learnedLikeness(s: LikenessSignals): number {
  const [from, to] = s.years.map((year) => year ?? UNKNOWN_YEAR);
  const votes = Math.log10(
      Math.max(VOTES[0], Math.min(VOTES[1], s.voteCount)));
  return WEIGHTS.labels * (s.labels ?? 0) -
    WEIGHTS.gap * (s.gap ?? UNKNOWN_GAP) +
    WEIGHTS.carte * s.carte +
    WEIGHTS.story * s.story +
    WEIGHTS.keywords * s.keywords -
    WEIGHTS.years * Math.min(MAX_YEARS, Math.abs(from - to)) / 10 +
    WEIGHTS.votes * votes +
    WEIGHTS.rating * s.voteAverage;
}
