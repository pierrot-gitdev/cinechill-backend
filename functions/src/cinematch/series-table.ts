/* ===================================================================== *
 *  La table des séries, et la ressemblance de deux d'entre elles
 *
 *  Les séries n'ont pas de carte. Jusqu'au 1er janvier 2027, CinéMatch les
 *  rapprochait surtout par les genres et les conseils directs de TMDB. Jugés
 *  à l'aveugle (`scripts/simulation`), ces conseils sont le plus mauvais
 *  guide : 41 % de bonnes séries quand ils décident, 62 % quand les fiches
 *  écrites décident.
 *
 *  La ressemblance vient ici de 8 189 verdicts, comme celle des films
 *  (`carte/likeness.ts`). Sept indices, du plus fort au plus faible : les
 *  étiquettes partagées, le voisinage chez TMDB, les mesures, les mots-clés,
 *  le sujet, les années, les votes.
 *
 *  Sur des séries de départ neuves, part de bonnes séries avant et après :
 *   - « Trouver ma série » : 47 → 58 %, et 46 → 57 % vont avec les autres
 *     coups de cœur ; avec une retouche : 35 → 48 % ;
 *   - « Une série comme… » : 48 → 56 %, avec réponse : 63 → 66 %.
 *  Regarder plus de 50 candidates n'y ajoute rien. Pour réapprendre les
 *  poids : `SIM_FORMAT=series node scripts/simulation/learn.cjs`.
 *
 *  Le voisinage ne demande pas si TMDB conseille l'une à qui aime l'autre,
 *  mais si elles fréquentent les mêmes séries : trois pas de proche en proche
 *  dans le graphe des conseils, dans les deux sens.
 *
 *  `seriesTable/current` : `{updatedAt, data}`, où `data` est le JSON
 *  compressé des lignes. La tâche du lundi le refait (`refreshSeriesOffers`),
 *  sans un appel de plus à TMDB que pour relever les plateformes.
 * ===================================================================== */

import {gunzipSync, gzipSync} from 'zlib';
import {Firestore, Timestamp} from 'firebase-admin/firestore';
import {
  FacetIndex, FilmFiche, labelLikeness, measureGap, portraitOf,
} from './facettes';
import {
  Fiche, FicheComparer, KEYWORD_WEIGHTS, STORY_WEIGHTS, buildRarity,
  ficheFromTvDetail,
} from './fiche';

/** Ce que la table garde d'une série. */
export interface SeriesRow {
  id: number;
  /** Genres TMDB ramenés à ceux des films. */
  genres: number[];
  keywords: number[];
  year: number | null;
  voteCount: number;
  /** Les séries que TMDB conseille à qui aime celle-ci. */
  related: number[];
}

const PATH = 'seriesTable/current';
/** Le temps entre deux coups d'œil au document, dans une instance. */
const RECHECK_MS = 60 * 60 * 1000;

/** Les indices de la ressemblance. */
export const SIGNALS = [
  'labels', 'gap', 'story', 'keywords', 'years', 'votes', 'walk',
] as const;
type Signals = Record<typeof SIGNALS[number], number>;
/** Les poids, par unité de chaque indice (voir `carte/likeness.ts`). */
const WEIGHTS: Signals = {
  labels: 4.796, gap: 0.352, story: 2.114, keywords: 3.763, years: 0.248,
  votes: 0.306, walk: 0.694,
};
const UNKNOWN_YEAR = 2010;
const MAX_YEARS = 40;
const VOTES: [number, number] = [10, 20000];
/** Les pas dans le graphe des conseils, et ce que vaut chacun. */
const WALK_STEPS = 3;
const WALK_DECAY = 0.6;
/** La part d'une série qu'aucun de ces pas n'atteint. */
const WALK_FLOOR = 1e-5;
/** Une série sans fiche : deux points sous la moyenne (−1,2). */
const UNKNOWN = -3.2;

/**
 * La ligne d'une série, depuis `/tv/{id}` avec ses mots-clés et ses conseils.
 * @param {Record<string, unknown>} detail La fiche TMDB.
 * @param {number[]} genres Ses genres, ramenés à ceux des films.
 * @return {SeriesRow} La ligne.
 */
export function seriesRowOf(
    detail: Record<string, unknown>, genres: number[],
): SeriesRow {
  const sheet = ficheFromTvDetail(detail, genres);
  const year = Number(String(detail.first_air_date ?? '').slice(0, 4));
  const related = (detail.recommendations as {results?: unknown} | undefined)
      ?.results;
  return {
    id: sheet.id, genres, keywords: sheet.keywords, year: year || null,
    voteCount: sheet.voteCount ?? 0,
    related: (Array.isArray(related) ? related : [])
        .map((row) => Number((row as {id?: unknown}).id))
        .filter((id) => Number.isInteger(id) && id > 0),
  };
}

/** Les séries de la table, prêtes à comparer. */
export class SeriesTable {
  private readonly rows: Map<number, SeriesRow>;
  private readonly sheets: Map<number, Fiche>;
  private readonly around: Map<number, Set<number>>;
  private readonly story: FicheComparer;
  private readonly keywords: FicheComparer;
  private index: {pack: Map<number, FilmFiche>; value: FacetIndex} | null =
    null;

  /**
   * @param {SeriesRow[]} rows Les lignes.
   */
  constructor(rows: SeriesRow[]) {
    this.rows = new Map(rows.map((row) => [row.id, row]));
    this.sheets = new Map(rows.map((row) => [row.id, {
      id: row.id, genres: row.genres, keywords: row.keywords, makers: [],
      cast: [], collection: null, decade: null, voteAverage: null,
      voteCount: row.voteCount,
    }]));
    const rarity = buildRarity([...this.sheets.values()]);
    this.story = new FicheComparer(rarity, STORY_WEIGHTS);
    this.keywords = new FicheComparer(rarity, KEYWORD_WEIGHTS);
    this.around = new Map(rows.map((row) => [row.id, new Set([row.id])]));
    for (const row of rows) {
      for (const id of row.related) {
        if (!this.rows.has(id)) continue;
        this.around.get(row.id)?.add(id);
        this.around.get(id)?.add(row.id);
      }
    }
  }

  /**
   * Ce que les conseils de TMDB mettent autour d'une série : on part d'elle,
   * et à chaque pas on se répartit entre les voisines. Une série que tout le
   * monde conseille y perd ce que sa popularité lui donne.
   * @param {number} from La série de départ.
   * @return {function(number): number} La proximité d'une autre, en
   *   logarithme.
   */
  private walkFrom(from: number): (id: number) => number {
    const total = new Map<number, number>();
    let here = new Map<number, number>([[from, 1]]);
    for (let step = 0; step < WALK_STEPS; step++) {
      const next = new Map<number, number>();
      for (const [id, share] of here) {
        const near = this.around.get(id) ?? new Set<number>();
        for (const other of near) {
          next.set(other, (next.get(other) ?? 0) + share / near.size);
        }
      }
      here = next;
      for (const [id, share] of here) {
        total.set(id, (total.get(id) ?? 0) + share * WALK_DECAY ** step);
      }
    }
    return (id) => Math.log10(WALK_FLOOR + (total.get(id) ?? 0) /
      Math.sqrt(this.around.get(id)?.size ?? 1));
  }

  /**
   * Les sept indices de toute série face à celle-ci, du même signe que leur
   * poids : plus haut, c'est plus proche.
   * @param {number} from La série de départ.
   * @param {Map<number, FilmFiche>} pack Les fiches écrites.
   * @return {?function(number): ?Signals} Les indices d'une série, null si
   *   elle manque à la table ou n'a pas de fiche ; null si c'est la série de
   *   départ.
   */
  signalsTo(
      from: number, pack: Map<number, FilmFiche>,
  ): ((id: number) => Signals | null) | null {
    const row = this.rows.get(from);
    const sheet = this.sheets.get(from);
    const written = pack.get(from);
    const portrait = written ?
      portraitOf([{fiche: written, weight: 1}]) : null;
    if (!row || !sheet || !portrait) return null;
    if (this.index?.pack !== pack) {
      this.index = {pack, value: new FacetIndex([...pack.values()])};
    }
    const index = this.index.value;
    const walk = this.walkFrom(from);
    return (id) => {
      const other = this.rows.get(id);
      const otherSheet = this.sheets.get(id);
      const fiche = pack.get(id);
      if (!other || !otherSheet || !fiche) return null;
      return {
        labels: labelLikeness(portrait, fiche, index),
        gap: -measureGap(portrait, fiche),
        story: this.story.similarity(sheet, otherSheet),
        keywords: this.keywords.similarity(sheet, otherSheet),
        years: -Math.min(MAX_YEARS, Math.abs((row.year ?? UNKNOWN_YEAR) -
          (other.year ?? UNKNOWN_YEAR))) / 10,
        votes: Math.log10(
            Math.max(VOTES[0], Math.min(VOTES[1], other.voteCount))),
        walk: walk(id),
      };
    };
  }

  /**
   * La ressemblance de toute série à celle-ci. Elle n'a de sens que comparée
   * à une autre, pour la même série de départ.
   * @param {number} from La série de départ.
   * @param {Map<number, FilmFiche>} pack Les fiches écrites.
   * @return {?function(number): number} La ressemblance, ou null si la série
   *   de départ manque à la table ou n'a pas de fiche.
   */
  likenessTo(
      from: number, pack: Map<number, FilmFiche>,
  ): ((id: number) => number) | null {
    const signals = this.signalsTo(from, pack);
    if (!signals) return null;
    const known = new Map<number, number>();
    return (id) => {
      let value = known.get(id);
      if (value === undefined) {
        const found = signals(id);
        value = found ? SIGNALS.reduce((sum, name) =>
          sum + WEIGHTS[name] * found[name], 0) : UNKNOWN;
        known.set(id, value);
      }
      return value;
    };
  }
}

/**
 * Le document de la table.
 * @param {SeriesRow[]} rows Les lignes.
 * @return {Object} `updatedAt` et `data`.
 */
export function encodeSeriesTable(
    rows: SeriesRow[],
): {updatedAt: Timestamp; data: Buffer} {
  const ids = new Set(rows.map((row) => row.id));
  const lines = rows.map((row) => [row.id, row.genres, row.keywords, row.year,
    row.voteCount, row.related.filter((id) => ids.has(id))]);
  return {updatedAt: Timestamp.now(), data: gzipSync(JSON.stringify(lines))};
}

/**
 * Relit les lignes d'un document.
 * @param {Uint8Array} data Le champ `data`.
 * @return {SeriesRow[]} Les lignes.
 */
export function decodeSeriesRows(data: Uint8Array): SeriesRow[] {
  const lines = JSON.parse(gunzipSync(data).toString('utf8')) as
    [number, number[], number[], number | null, number, number[]][];
  return lines.map(([id, genres, keywords, year, voteCount, related]) =>
    ({id, genres, keywords, year, voteCount, related}));
}

/**
 * Range la table.
 * @param {Firestore} db Firestore.
 * @param {SeriesRow[]} rows Les lignes.
 */
export async function saveSeriesTable(
    db: Firestore, rows: SeriesRow[],
): Promise<void> {
  await db.doc(PATH).set(encodeSeriesTable(rows));
  checkedAt = 0;
}

let cached: {table: SeriesTable; updatedAt: number} | null = null;
let checkedAt = 0;

/**
 * La table, gardée en mémoire d'instance. Sans elle (avant le premier lundi,
 * ou si la tâche a échoué), les séries se classent comme avant.
 * @param {Firestore} db Firestore.
 * @return {Promise<?SeriesTable>} La table, ou null.
 */
export async function loadSeriesTable(
    db: Firestore,
): Promise<SeriesTable | null> {
  if (cached && Date.now() - checkedAt < RECHECK_MS) return cached.table;
  const snap = await db.doc(PATH).get();
  const data = snap.get('data');
  const stamp = snap.get('updatedAt');
  if (!(data instanceof Uint8Array) || !(stamp instanceof Timestamp)) {
    return null;
  }
  checkedAt = Date.now();
  if (cached?.updatedAt !== stamp.toMillis()) {
    cached = {table: new SeriesTable(decodeSeriesRows(data)),
      updatedAt: stamp.toMillis()};
  }
  return cached.table;
}
