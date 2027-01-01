/* ===================================================================== *
 *  Les coups de cœur les plus proches
 *
 *  Le goût durable d'une personne tient en un point de la carte : la
 *  moyenne, à peu près, de tout ce qu'elle a vu. Qui aime les polars et les
 *  dessins animés se retrouve entre les deux, là où sont les films que tout
 *  le monde a vus. C'est pourquoi deux personnes recevaient les mêmes films.
 *
 *  Ici, chaque candidat est comparé aux coups de cœur un par un, par les
 *  fiches écrites (étiquettes et mesures), et seuls les huit plus proches
 *  comptent : un polar est jugé sur les polars aimés, les dessins animés
 *  n'y enlèvent rien.
 *
 *  Mesuré le 23 décembre 2026 (`scripts/carte/loved-check.mjs`, six tirages
 *  neufs, 906 coups de cœur cachés). Sans film de départ : 43,8 % retrouvés
 *  dans les 50 premiers contre 41,6 %, rang médian 78 contre 98, et 16,0 %
 *  de films en commun entre deux personnes contre 19,8 %. Avec un film de
 *  départ : 30 % en commun contre 35 %, sans s'éloigner du film choisi.
 * ===================================================================== */

import {
  FacetIndex, FilmFiche, GAP_SCALE, LABEL_SCALE, MEASURES, labelWeights,
} from '../cinematch/facettes';

/** Réglages. */
export interface LovedParams {
  /** Nombre de coups de cœur retenus pour chaque candidat. */
  neighbors: number;
  /**
   * En deçà, le terme se tait. À sept coups de cœur ou moins, les plus
   * proches sont tous les coups de cœur : rien n'est choisi, et la mesure
   * baisse (69 % des films cachés dans les 50 premiers, puis 58 %).
   */
  minLoved: number;
  /** Ce que vaut un écart type de ressemblance, dans l'unité de la note. */
  weight: number;
  /**
   * Le même, quand la soirée part d'un film choisi : lui passe d'abord. Il a
   * suivi la ressemblance au départ (`EveningParams.eta`) de 0,3 à 1,5 le
   * 1er janvier 2027 : sans cela, les goûts s'effaçaient devant elle.
   */
  anchoredWeight: number;
  /** Le plafond d'un écart, en écarts types. */
  clamp: number;
}

export const DEFAULT_LOVED_PARAMS: LovedParams = {
  neighbors: 8,
  minLoved: 8,
  weight: 0.6,
  anchoredWeight: 1.5,
  clamp: 3,
};

/**
 * Les fiches des films de la carte, rangées en tableaux : comparer 17 000
 * films à 80 coups de cœur par `ficheLikeness` prendrait des secondes.
 */
export interface FicheTable {
  /** Début des étiquettes de chaque film dans `labels`, longueur n + 1. */
  starts: Int32Array;
  /** Numéro de chaque étiquette. */
  labels: Int32Array;
  /** Son poids dans le film, multiplié par sa rareté. */
  weighted: Float64Array;
  /** Son poids dans le film. */
  weights: Float64Array;
  /** La norme des étiquettes de chaque film. */
  norms: Float64Array;
  /** Les mesures, film après film. */
  measures: Float64Array;
  /** 1 si le film a une fiche. */
  written: Uint8Array;
  labelCount: number;
}

/**
 * Range les fiches des films, dans l'ordre de la carte.
 * @param {number[]} ids Les films de la carte.
 * @param {Map<number, FilmFiche>} pack Les fiches écrites.
 * @param {FacetIndex} index Les porteurs parmi tous les films fichés.
 * @return {FicheTable} Le tableau.
 */
export function buildFicheTable(
    ids: number[], pack: Map<number, FilmFiche>, index: FacetIndex,
): FicheTable {
  const n = ids.length;
  const m = MEASURES.length;
  const numbers = new Map<string, number>();
  const starts = new Int32Array(n + 1);
  const labels: number[] = [];
  const weighted: number[] = [];
  const weights: number[] = [];
  const norms = new Float64Array(n);
  const measures = new Float64Array(n * m);
  const written = new Uint8Array(n);
  ids.forEach((id, row) => {
    const sheet = pack.get(id);
    if (sheet) {
      written[row] = 1;
      let carried = 0;
      for (const [key, value] of labelWeights(sheet)) {
        const rarity = index.rarity(key);
        let number = numbers.get(key);
        if (number === undefined) {
          number = numbers.size;
          numbers.set(key, number);
        }
        labels.push(number);
        weights.push(value);
        weighted.push(value * rarity);
        carried += value * value * rarity;
      }
      norms[row] = Math.sqrt(carried);
      MEASURES.forEach((key, at) => {
        measures[row * m + at] = sheet.mesures[key];
      });
    }
    starts[row + 1] = labels.length;
  });
  return {
    starts, labels: Int32Array.from(labels),
    weighted: Float64Array.from(weighted), weights: Float64Array.from(weights),
    norms, measures, written, labelCount: numbers.size,
  };
}

/**
 * La ressemblance de chaque film de la carte à ses coups de cœur les plus
 * proches : la moyenne des `neighbors` meilleures (`ficheLikeness`).
 * @param {FicheTable} table Les fiches rangées.
 * @param {number[]} loved Les rangs des coups de cœur.
 * @param {LovedParams} params Réglages.
 * @return {?Float64Array} Une valeur par rang, NaN sans fiche ; null si trop
 *   peu de coups de cœur ont une fiche.
 */
export function lovedCloseness(
    table: FicheTable, loved: number[], params: LovedParams,
): Float64Array | null {
  const hearts = [...new Set(loved)].filter((row) => table.written[row] === 1);
  if (hearts.length < Math.max(1, params.minLoved)) return null;
  const n = table.written.length;
  const m = MEASURES.length;
  const size = Math.min(params.neighbors, hearts.length);
  // Les `size` meilleures ressemblances de chaque film, la moindre en tête.
  const best = new Float64Array(n * size).fill(-Infinity);
  const wanted = new Float64Array(table.labelCount);
  for (const heart of hearts) {
    const from = table.starts[heart];
    const to = table.starts[heart + 1];
    for (let at = from; at < to; at++) {
      wanted[table.labels[at]] = table.weights[at];
    }
    for (let row = 0; row < n; row++) {
      if (table.written[row] === 0) continue;
      let shared = 0;
      for (let at = table.starts[row]; at < table.starts[row + 1]; at++) {
        shared += wanted[table.labels[at]] * table.weighted[at];
      }
      let gap = 0;
      for (let at = 0; at < m; at++) {
        const d = table.measures[heart * m + at] - table.measures[row * m + at];
        gap += d * d;
      }
      const norm = table.norms[heart] * table.norms[row];
      const value = LABEL_SCALE * (norm > 0 ? shared / norm : 0) -
        GAP_SCALE * Math.sqrt(gap);
      let slot = row * size;
      if (value <= best[slot]) continue;
      const end = slot + size;
      while (slot + 1 < end && best[slot + 1] < value) {
        best[slot] = best[slot + 1];
        slot++;
      }
      best[slot] = value;
    }
    for (let at = from; at < to; at++) wanted[table.labels[at]] = 0;
  }
  const out = new Float64Array(n);
  for (let row = 0; row < n; row++) {
    if (table.written[row] === 0) {
      out[row] = NaN;
      continue;
    }
    let sum = 0;
    for (let at = 0; at < size; at++) sum += best[row * size + at];
    out[row] = sum / size;
  }
  return out;
}

/**
 * Ce que les coups de cœur ajoutent à la note de chaque candidat : leur
 * ressemblance centrée réduite parmi les candidats, plafonnée, pesée. Un
 * film sans fiche n'est ni favorisé ni écarté.
 * @param {Float64Array} closeness La ressemblance de chaque rang.
 * @param {number[]} rows Les candidats.
 * @param {number} weight Le poids d'un écart type.
 * @param {number} clamp Le plafond, en écarts types.
 * @return {Map<number, number>} Ce qui s'ajoute, par rang.
 */
export function lovedBonus(
    closeness: Float64Array, rows: number[], weight: number, clamp: number,
): Map<number, number> {
  const out = new Map<number, number>();
  const known = rows.filter((row) => !Number.isNaN(closeness[row]));
  if (known.length === 0) return out;
  const mean = known.reduce((sum, row) => sum + closeness[row], 0) /
    known.length;
  const spread = Math.sqrt(known.reduce((sum, row) =>
    sum + (closeness[row] - mean) ** 2, 0) / known.length);
  if (!(spread > 1e-9)) return out;
  for (const row of known) {
    const z = (closeness[row] - mean) / spread;
    out.set(row, weight * Math.max(-clamp, Math.min(clamp, z)));
  }
  return out;
}
