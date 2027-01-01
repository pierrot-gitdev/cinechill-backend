/* ===================================================================== *
 *  « On n'a rien trouvé de très proche sur tes plateformes »
 *
 *  Sur une seule plateforme, il n'y a parfois rien de proche du titre
 *  choisi : un anime demandé sur Canal+ donnait 24 heures chrono, sans un
 *  mot. L'app le dit, et propose de chercher partout quand on y trouve mieux.
 *
 *  Tout se lit sur le troisième des cinq, d'après la ressemblance apprise.
 *  Elle sert d'ordinaire à comparer deux titres pour un même départ ; jugée à
 *  l'aveugle sur des demandes neuves, sa valeur dit aussi lesquelles sont
 *  ratées. Parmi les séries annoncées, 5 à 13 % de bons titres, et 77 à 85 %
 *  en cherchant partout (74 demandes).
 *
 *  Pour les films, la valeur seule repère moins bien (74 à 77 fois sur 100) :
 *  on y ajoute ce qu'on perd à ne pas chercher partout (79 à 82). L'ajouter
 *  aux séries n'apporte rien. Ces films-là ne sont pas tous loin, mais partout
 *  il y a mieux : 27 à 34 % de bons, puis 91 à 95 % (47 demandes). L'app dit
 *  donc autre chose.
 *
 *  Module pur.
 * ===================================================================== */

/** Où commence la distance, pour un format. */
export interface Limits {
  /** Loin, si le troisième titre servi est sous cette ressemblance. */
  far: number;
  /**
   * Loin aussi, si le même titre, moins ce qu'il perd sur celui d'une
   * recherche partout, est sous cette valeur ; null pour ne pas en tenir
   * compte.
   */
  behind: number | null;
}

export const FILM_LIMITS: Limits = {far: 3.31, behind: 1.5};
/**
 * Quand la personne a dit ce qu'elle veut retrouver du film, un film qui le
 * tient est plus proche qu'il n'en a l'air : sans ce crédit, une demande sur
 * cinq s'annonçait loin, à tort une fois sur deux.
 */
export const FILM_ANSWER_LIMITS: Limits = {far: 4.6, behind: null};
/** Le crédit d'un film qui tient toute la réponse. */
export const ANSWER_CREDIT = 2;
export const SERIES_LIMITS: Limits = {far: -1.84, behind: null};
/** Le crédit n'aide pas les séries : un seuil plus bas suffit. */
export const SERIES_ANSWER_LIMITS: Limits = {far: -2.2, behind: null};

/** Les cinq sont loin du titre choisi. */
export interface Distance {
  /**
   * Aucun n'est vraiment proche. Faux : certains conviennent, mais une
   * recherche partout en donnerait de bien plus proches.
   */
  far: boolean;
  /** De plus proches existent hors des plateformes demandées. */
  elsewhere: boolean;
}

/**
 * Le milieu des ressemblances, celle du troisième titre sur cinq.
 * @param {number[]} values Les ressemblances.
 * @return {number} La médiane, NaN sans valeur.
 */
function middle(values: number[]): number {
  const sorted = [...values].sort((a, b) => b - a);
  return sorted[Math.floor(sorted.length / 2)] ?? NaN;
}

/**
 * Dit si les titres servis sont loin du titre choisi.
 * @param {number[]} served Leur ressemblance au titre choisi.
 * @param {Limits} limits Les limites du format.
 * @param {?function(): number[]} everywhere La ressemblance des titres qu'une
 *   recherche sans plateforme servirait ; null si la soirée n'en demande
 *   aucune.
 * @return {?Distance} La distance, ou null si les titres sont proches.
 */
export function distanceOf(
    served: number[], limits: Limits, everywhere: (() => number[]) | null,
): Distance | null {
  const here = middle(served);
  const isFar = here < limits.far;
  if (Number.isNaN(here) || (!isFar && limits.behind === null)) return null;
  const there = everywhere ? middle(everywhere()) : NaN;
  const isBehind = limits.behind !== null &&
    2 * here - there < limits.behind;
  return isFar || isBehind ?
    {far: isFar, elsewhere: there >= limits.far} : null;
}
