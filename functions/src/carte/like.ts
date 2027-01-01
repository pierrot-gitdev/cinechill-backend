/* ===================================================================== *
 *  « Un film comme Prisoners » : la ressemblance d'abord
 *
 *  La version courte du questionnaire : un film choisi par son titre, vu ou
 *  non, et cinq films qui lui ressemblent. Le questionnaire mêle le film de
 *  départ au goût de la personne, et c'est voulu ; ici la question ne porte
 *  que sur le film, et deux personnes doivent recevoir presque la même
 *  réponse.
 *
 *  Quatre signaux disent la ressemblance. Aucun ne connaît les acteurs, les
 *  auteurs ni le pays : on rapproche des histoires.
 *
 *   1. le sujet et le genre chez TMDB (`fiche.STORY_WEIGHTS`) ;
 *   2. la proximité sur la carte (ce qu'on voit et conseille ensemble) ;
 *   3. les étiquettes partagées, pesées par leur rareté (`facettes.ts`) ;
 *   4. l'écart des dix mesures (tension, noirceur, humour…).
 *
 *  Demandé par Pierre le 13 décembre 2026 : pour Novembre, l'ancien calcul
 *  donnait La French (même acteur, même pays) ; celui-ci donne des films
 *  d'attentat et de traque.
 *
 *  Depuis le 1er janvier 2027, leurs poids viennent de verdicts
 *  (`likeness.ts`) au lieu de compter à parts égales : 58 → 61 % de bons
 *  films sans réponse, 65 → 67 % avec. Les votes et la note y entrent déjà ;
 *  la réception et la notoriété ne s'ajoutent qu'à un film choisi sans
 *  étiquettes, où les deux premiers signaux comptent seuls.
 *
 *  Le goût de la personne n'y entre pas, même pour départager : sa galerie
 *  ne sert qu'à retirer ce qu'elle a déjà vu.
 *
 *  Mesuré le 13 décembre 2026 (`scripts/carte/like-check.mjs`) : un goût
 *  pesant le quart d'un signal, essayé avant l'ajout de la notoriété, faisait
 *  perdre des films attendus (3,30 → 3,04 sur cinq) et changeait davantage
 *  les cinq d'une galerie à l'autre (0,74 → 1,22 film).
 *
 *  Deux corrections s'ajoutent depuis le 30 décembre 2026
 *  (`scripts/carte/like-questions-check.mjs`) :
 *
 *   - ce que la personne veut retrouver du film (`facettes.wantedShare`),
 *     demandé juste après l'avoir choisi ;
 *   - le recul d'un cinéma lointain (`originPenalty`). Sur Netflix, un film
 *     sur vingt est indien, et une demande sur huit en recevait un : Spectre
 *     donnait War et Ek Tha Tiger.
 *
 *  Pas de tirage : la même demande rend les mêmes films. La variété vient de
 *  « Pas celui-là » et du repos d'un film montré deux fois.
 *
 *  Module pur : la carte, des fiches, des rangs ; rien de Firebase.
 * ===================================================================== */

import {
  FacetIndex, FilmFiche, Portrait, labelLikeness, measureGap, portraitOf,
} from '../cinematch/facettes';
import {DEFAULT_EVENING_PARAMS, compose, largest} from './evening';
import {learnedLikeness} from './likeness';
import {dot} from './linalg';
import {Carte, norm, proximityTo} from './model';

/** Les réglages du mode. */
export interface LikeParams {
  /** Le poids de la réception, chaque signal de ressemblance valant 1. */
  reception: number;
  /** Celui de la notoriété, plafonnée à `KNOWN_VOTES`. */
  notoriety: number;
  /** Les voisins qui prêtent leur portrait à un film sans fiche. */
  neighbours: number;
  /**
   * L'avance d'un film qui tient la réponse de la personne ; avec plusieurs
   * réponses, celle d'un film qui les tient toutes, fois la racine de leur
   * nombre. Mesuré sur Netflix, 40 films : à 8, 4,6 des cinq tiennent la
   * réponse, et 4,8 au moins une des deux ; à 6, 4,2 et 4,4.
   */
  wanted: number;
  /**
   * Le recul d'un film d'un cinéma lointain et peu connu. À 5, les films
   * indiens passent de 3,3 à 0,4 % des propositions sur Netflix, et les
   * films attendus restent les mêmes (2,24 → 2,22 sur cinq).
   */
  origin: number;
}

export const DEFAULT_LIKE_PARAMS: LikeParams = {
  reception: 1, notoriety: 0.5, neighbours: 20, wanted: 8, origin: 5,
};

/**
 * Le rang d'un candidat sans fiche, en écarts types : un peu sous la moyenne,
 * puisque rien ne dit que son histoire ressemble.
 */
const UNKNOWN = -0.5;

/** Le film choisi et la soirée. */
export interface LikeInput {
  carte: Carte;
  /** Les films qui passent les filtres du soir (rangs de la carte). */
  rows: number[];
  /** Le rang du film choisi, ou null s'il n'est pas sur la carte. */
  anchorRow: number | null;
  /** Sa position (de la carte, ou déduite de sa fiche TMDB). */
  vector: ArrayLike<number> | null;
  /** Son sujet et son genre comparés à un rang de la carte, de 0 à 1. */
  similarityTo: (row: number) => number;
  /** Ses mots-clés TMDB seuls, comparés de même. */
  keywordsTo: (row: number) => number;
  /** Son année de sortie, si TMDB la donne. */
  year: number | null;
  /** Sa fiche écrite, s'il en a une. */
  fiche: FilmFiche | null;
  /** Les fiches écrites, par film ; null si elles n'ont pas pu être lues. */
  pack: Map<number, FilmFiche> | null;
  /** Les porteurs de chaque étiquette parmi tous les films fichés. */
  index: FacetIndex | null;
  receptionOf: (row: number) => number;
  /** L'avance d'un film qui tient la soirée quand on a élargi, ou null. */
  bonusOf: ((row: number) => number) | null;
  count: number;
}

/** Les langues qu'on ne fait jamais reculer : la nôtre et l'anglais. */
const NEAR_LANGUAGES: ReadonlySet<string> = new Set(['fr', 'en']);

/**
 * Le recul d'un film dont le cinéma est loin de celui du film choisi. Entier
 * pour un film peu connu, nul à partir de `KNOWN_VOTES` : Parasite et Oldboy
 * restent des réponses à un film américain. La langue ne rapproche jamais
 * deux films, elle évite seulement une réponse inattendue.
 * @param {Object} film Le candidat.
 * @param {?string} film.language Sa langue d'origine, ou null.
 * @param {number} film.voteCount Ses votes.
 * @param {ReadonlySet<string>} close Les langues proches ce soir : celle du
 *   film choisi, et celles que la personne regarde déjà.
 * @return {number} De 0 (proche ou très connu) à 1.
 */
export function originPenalty(
    film: {language: string | null; voteCount: number},
    close: ReadonlySet<string>,
): number {
  const {language, voteCount} = film;
  if (language === null || NEAR_LANGUAGES.has(language) ||
      close.has(language)) return 0;
  return 1 - Math.min(1, voteCount / KNOWN_VOTES);
}

/**
 * L'étalement de la ressemblance apprise parmi les films notés : celui de
 * quatre signaux additionnés, pour que la réponse de la personne, le recul
 * d'un cinéma lointain et la variété gardent leur poids.
 */
const LEARNED_SPREAD = 2.7;
/** Les films notés en détail, comme dans le moteur du soir. */
const POOL = 200;
/** Le plafond de la réception et de la notoriété, en écarts types. */
const CLAMP = 2;
/**
 * Au-delà de ce nombre de votes, un film est connu, et l'être plus encore ne
 * l'avance pas. En deçà, il recule un peu : sans cela, Night Hunter (1 115
 * votes, 6,6 sur 10) passait deuxième pour Prisoners.
 */
const KNOWN_VOTES = 5000;

/**
 * Centre et réduit des valeurs sur quelques indices. Une valeur inconnue
 * (un film sans fiche) prend `UNKNOWN`.
 * @param {Float64Array} raw Valeurs, NaN si inconnue.
 * @param {ArrayLike<number>} at Les indices pris en compte.
 * @return {Float64Array} Écarts à la moyenne, dans l'ordre de `at`.
 */
function standardizeAt(
    raw: Float64Array, at: ArrayLike<number>,
): Float64Array {
  let sum = 0;
  let squares = 0;
  let n = 0;
  for (let j = 0; j < at.length; j++) {
    const v = raw[at[j]];
    if (Number.isNaN(v)) continue;
    sum += v;
    squares += v * v;
    n++;
  }
  const mean = n > 0 ? sum / n : 0;
  const sd = n > 0 ? Math.sqrt(Math.max(0, squares / n - mean * mean)) : 0;
  return Float64Array.from({length: at.length}, (_, j) => {
    const v = raw[at[j]];
    if (Number.isNaN(v)) return UNKNOWN;
    return sd > 1e-12 ? (v - mean) / sd : 0;
  });
}

/**
 * Le portrait du film choisi : le sien, ou celui de ses voisins sur la carte
 * s'il n'est pas fiché. Mesuré en cachant leur fiche à neuf films : sans
 * portrait, 23 films attendus parmi les cinq premiers ; avec celui des
 * voisins, 29 ; avec leur vraie fiche, 31.
 * @param {LikeInput} input Le film et la soirée.
 * @param {number} neighbours Nombre de voisins.
 * @return {?Portrait} Le portrait, ou null sans fiches.
 */
function anchorPortrait(
    input: LikeInput, neighbours: number,
): Portrait | null {
  const {carte, pack} = input;
  if (input.fiche) return portraitOf([{fiche: input.fiche, weight: 1}]);
  if (!pack) return null;
  const all = Int32Array.from(carte.films.keys());
  const signals = resemblances(input, all).map((raw) =>
    standardizeAt(raw, all));
  const near = Float64Array.from(all, (row) => row === input.anchorRow ?
    -Infinity : signals.reduce((sum, z) => sum + z[row], 0));
  const films: {fiche: FilmFiche; weight: number}[] = [];
  for (const row of largest(near, neighbours)) {
    const fiche = pack.get(carte.films[row].id);
    if (fiche && near[row] > 0) films.push({fiche, weight: near[row]});
  }
  return portraitOf(films);
}

/**
 * Les deux signaux que tout film a : le sujet chez TMDB et la carte.
 * @param {LikeInput} input Le film choisi.
 * @param {ArrayLike<number>} rows Les rangs comparés.
 * @return {Float64Array[]} Un tableau par signal.
 */
function resemblances(
    input: LikeInput, rows: ArrayLike<number>,
): Float64Array[] {
  const {carte, vector} = input;
  const out = [Float64Array.from(rows, input.similarityTo)];
  if (vector) {
    const length = Math.sqrt(dot(vector, vector, carte.k));
    out.push(Float64Array.from(rows, (row) =>
      proximityTo(carte, row, vector, length)));
  }
  return out;
}

/**
 * De la saga du film choisi, ne garde que l'opus qui suit : après John Wick,
 * on propose le chapitre 2, pas le 3, même si le 3 lui ressemble plus. Sans
 * opus plus récent, la note choisit parmi les précédents.
 * @param {LikeInput} input Le film et la soirée.
 * @return {number[]} Les rangs qui restent.
 */
function withNextOpusOnly(input: LikeInput): number[] {
  const {carte, rows, anchorRow} = input;
  const anchor = anchorRow !== null ? carte.films[anchorRow] : null;
  if (!anchor || anchor.collection === null) return rows;
  const released = (row: number) => carte.films[row].releaseDate ?? '';
  const later = rows
      .filter((row) => carte.films[row].collection === anchor.collection &&
        released(row) > (anchor.releaseDate ?? ''))
      .sort((a, b) => released(a) < released(b) ? -1 : 1);
  if (later.length === 0) return rows;
  return rows.filter((row) => row === later[0] ||
    carte.films[row].collection !== anchor.collection);
}

/**
 * Les films qui ressemblent le plus au film choisi.
 *
 * En deux temps, comme le moteur du soir : les 200 plus proches de tout le
 * catalogue, puis leur note entre eux. Notés sur tout le catalogue, deux
 * films du même réalisateur y étaient si loin devant que les autres signaux
 * ne comptaient plus (24 films attendus parmi les cinq premiers, contre 31).
 * @param {LikeInput} input Le film et la soirée.
 * @param {LikeParams} params Réglages.
 * @return {Object} `rows`, les films composés (une saga une fois), et
 *   `ranked`, tout le classement.
 */
export function likeSlate(
    input: LikeInput, params: LikeParams = DEFAULT_LIKE_PARAMS,
): {rows: number[]; ranked: number[]} {
  const {carte, pack, index} = input;
  const rows = withNextOpusOnly(input);
  const signals = resemblances(input, rows);
  const portrait = index ? anchorPortrait(input, params.neighbours) : null;
  let learned: Float64Array | null = null;
  if (portrait && pack && index) {
    const fiches = rows.map((row) => pack.get(carte.films[row].id));
    const [story, near] = signals;
    learned = Float64Array.from(rows, (row, i) => {
      const film = carte.films[row];
      const fiche = fiches[i];
      return learnedLikeness({
        labels: fiche ? labelLikeness(portrait, fiche, index) : null,
        gap: fiche ? measureGap(portrait, fiche) : null,
        carte: near?.[i] ?? 0,
        story: story[i],
        keywords: input.keywordsTo(row),
        years: [input.year, film.year],
        voteCount: film.voteCount,
        voteAverage: film.voteAverage,
      });
    });
  }
  const sumAt = (at: ArrayLike<number>): Float64Array => {
    if (learned) {
      return standardizeAt(learned, at).map((z) => z * LEARNED_SPREAD);
    }
    const out = new Float64Array(at.length);
    for (const raw of signals) {
      standardizeAt(raw, at).forEach((z, j) => {
        out[j] += z;
      });
    }
    // Sans étiquettes, deux signaux valent autant que quatre : la réception
    // garde sa part.
    const scale = 4 / signals.length;
    return out.map((v) => v * scale);
  };
  const bonus = rows.map((row) => input.bonusOf ? input.bonusOf(row) : 0);
  const first = sumAt(Int32Array.from(rows.keys()));
  const pool = largest(first.map((v, i) => v + bonus[i]), POOL);

  const near = sumAt(pool);
  const clamped = (valueOf: (row: number) => number): Float64Array =>
    standardizeAt(Float64Array.from(rows, valueOf), pool)
        .map((z) => Math.max(-CLAMP, Math.min(CLAMP, z)));
  const reception = clamped(input.receptionOf);
  const known = clamped((row) => Math.log10(
      Math.max(1, Math.min(KNOWN_VOTES, carte.films[row].voteCount ?? 0))));
  const notes = new Float64Array(rows.length).fill(-Infinity);
  pool.forEach((i, j) => {
    // La ressemblance apprise compte déjà les votes et la note.
    notes[i] = near[j] + bonus[i] + (learned ? 0 :
      params.reception * reception[j] + params.notoriety * known[j]);
  });
  const picked = compose(carte, {
    rows, norms: Float64Array.from(rows, (row) => norm(carte, row) || 1),
  }, notes, input.count, DEFAULT_EVENING_PARAMS);
  const ranked = Array.from(pool)
      .sort((a, b) => notes[b] - notes[a] || rows[a] - rows[b]);
  return {rows: picked.map((i) => rows[i]), ranked: ranked.map((i) => rows[i])};
}
