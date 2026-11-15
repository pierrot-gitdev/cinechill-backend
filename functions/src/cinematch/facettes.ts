/* ===================================================================== *
 *  La question des facettes : « Tu veux retrouver quoi de Heat ? »
 *
 *  Chaque film fiché (`filmFiches/{id}`, voir `fiches/README.md`) porte des
 *  facettes : une étiquette prise dans une liste fermée (« braquage », « los
 *  angeles », « tension froide ») et une formule propre au film (« Un flic
 *  face à un voleur »). L'étiquette relie les films entre eux ; la formule
 *  est ce qu'on affiche.
 *
 *  Ce module fait deux choses :
 *
 *   1. choisir les facettes du film de départ à proposer : celles qui
 *      départagent vraiment les candidats de la soirée ;
 *   2. noter un candidat selon les facettes retenues par la personne, et
 *      selon la soirée qu'il fait passer (les dix mesures).
 *
 *  Il ne sait rien de Firestore ni des deux moteurs : la note qu'il rend
 *  s'ajoute à la leur (le `bonus` des candidats de la carte, le décalage de
 *  la fiche). Module pur.
 * ===================================================================== */

/** Les sept types de facettes, dans l'ordre de la consigne. */
export const FACET_TYPES = [
  'situation', 'personnages', 'lieu', 'epoque', 'ambiance', 'forme', 'theme',
] as const;
export type FacetType = typeof FACET_TYPES[number];

/** Les dix mesures d'une soirée, de 0 à 4. */
export const MEASURES = [
  'tension', 'noirceur', 'humour', 'emotion', 'exigence', 'rythme',
  'spectacle', 'violence', 'etrangete', 'reflexion',
] as const;

/** Une facette d'un film. */
export interface Facet {
  type: FacetType;
  etiquette: string;
  formule: string;
}

/** La fiche d'un film, telle qu'elle est rangée dans `filmFiches`. */
export interface FilmFiche {
  id: number;
  /** 2 : bien connu du modèle ; 1 : situé vaguement (formules masquées). */
  connu: 1 | 2;
  mesures: Record<string, number>;
  fin: string;
  facettes: Facet[];
}

/**
 * Lit un document `filmFiches`. Un document mal formé ne vaut pas mieux
 * qu'un film sans fiche : il rend null.
 * @param {unknown} raw Le document.
 * @return {?FilmFiche} La fiche.
 */
export function filmFicheOf(raw: unknown): FilmFiche | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const doc = raw as Record<string, unknown>;
  const id = Number(doc.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (doc.connu !== 1 && doc.connu !== 2) return null;
  if (typeof doc.mesures !== 'object' || doc.mesures === null) return null;
  const mesures: Record<string, number> = {};
  for (const key of MEASURES) {
    const value = Number((doc.mesures as Record<string, unknown>)[key]);
    if (!Number.isInteger(value) || value < 0 || value > 4) return null;
    mesures[key] = value;
  }
  if (!Array.isArray(doc.facettes)) return null;
  const facettes: Facet[] = [];
  for (const item of doc.facettes) {
    if (typeof item !== 'object' || item === null) return null;
    const f = item as Record<string, unknown>;
    if (!(FACET_TYPES as readonly string[]).includes(String(f.type)) ||
        typeof f.etiquette !== 'string' || f.etiquette === '' ||
        typeof f.formule !== 'string') {
      return null;
    }
    facettes.push({type: f.type as FacetType, etiquette: f.etiquette,
      formule: f.formule});
  }
  return {id, connu: doc.connu, mesures, fin: String(doc.fin ?? ''), facettes};
}

/**
 * La clé d'une facette : son type et son étiquette. Deux types peuvent
 * porter le même mot, et ce n'est alors pas la même chose.
 * @param {{type: string, etiquette: string}} facet La facette.
 * @return {string} La clé.
 */
export function facetKey(facet: {type: string; etiquette: string}): string {
  return `${facet.type}|${facet.etiquette}`;
}

/** Réglages de la question. */
export interface FacetParams {
  /** Nombre de facettes proposées. */
  options: number;
  /**
   * En dessous, une facette ne mène nulle part : trop peu de candidats la
   * portent pour remplir cinq places avec du choix (comme `keepsTweak`).
   */
  minCarriers: number;
  /**
   * Au-dessus de cette part des candidats, une facette ne départage rien
   * (« aujourd'hui » est portée par un film sur deux).
   */
  maxShare: number;
  /**
   * Ce que vaut une facette retenue, en écarts types de la note du moteur.
   * Mesuré le 15 novembre (`scripts/carte/facettes-check.mjs`) : à 2, une
   * réponse ne change que 1,7 film sur 5 ; à 4, 3,5, et 4,1 des cinq portent
   * la facette ; à 6, les cinq la portent tous et le goût ne compte plus.
   */
  weight: number;
  /** Ce que vaut une soirée semblable (les dix mesures), dans la même unité. */
  measureWeight: number;
  /**
   * La part de ce bonus dans le moteur fiche, dont la note n'a pas la même
   * échelle (environ un écart type, contre deux à trois pour la carte). À
   * 0,35, une réponse y change autant de films que dans la carte (mesuré le
   * 15 novembre).
   */
  ficheScale: number;
}

export const DEFAULT_FACET_PARAMS: FacetParams = {
  options: 5,
  minCarriers: 8,
  maxShare: 0.25,
  weight: 4,
  measureWeight: 0.5,
  ficheScale: 0.35,
};

/** La forme d'une clé de facette envoyée par l'app : « type|étiquette ». */
const FACET_KEY = new RegExp(`^(${FACET_TYPES.join('|')})\\|[^|]{1,60}$`);

/**
 * Lit la facette retenue dans une demande. Une valeur mal formée vaut
 * « aucune facette ».
 * @param {unknown} raw La valeur reçue.
 * @return {?string} La clé.
 */
export function facetKeyOf(raw: unknown): string | null {
  return typeof raw === 'string' && FACET_KEY.test(raw) ? raw : null;
}

/** Combien de candidats portent chaque facette. */
export class FacetIndex {
  private readonly carriers = new Map<string, number>();
  readonly total: number;

  /**
   * @param {Array<FilmFiche>} candidates Les fiches des candidats de la
   *   soirée (films proposables, non vus).
   */
  constructor(candidates: FilmFiche[]) {
    this.total = candidates.length;
    for (const fiche of candidates) {
      const seen = new Set<string>();
      for (const facet of fiche.facettes) {
        const key = facetKey(facet);
        if (seen.has(key)) continue;
        seen.add(key);
        this.carriers.set(key, (this.carriers.get(key) ?? 0) + 1);
      }
    }
  }

  /**
   * @param {string} key Clé de facette.
   * @return {number} Nombre de candidats qui la portent.
   */
  count(key: string): number {
    return this.carriers.get(key) ?? 0;
  }

  /**
   * La rareté d'une facette : ce qu'apprend le fait de la porter. Une
   * facette que personne ne porte ne vaut rien.
   * @param {string} key Clé de facette.
   * @return {number} ln(total / porteurs), ou 0.
   */
  rarity(key: string): number {
    const n = this.count(key);
    return n === 0 || this.total === 0 ? 0 : Math.log(this.total / n);
  }
}

/** Une facette proposée à l'écran. */
export interface FacetOption {
  key: string;
  type: FacetType;
  etiquette: string;
  /** Le texte affiché : la formule, ou l'étiquette si le film est mal connu. */
  label: string;
  /** Nombre de candidats qui la portent. */
  carriers: number;
}

/**
 * Le texte d'une facette. La formule est écrite pour le film ; quand le
 * modèle ne fait que le situer (`connu: 1`), elle n'est pas sûre, et on
 * affiche l'étiquette, majuscule en tête.
 * @param {FilmFiche} fiche La fiche.
 * @param {Facet} facet La facette.
 * @return {string} Le texte.
 */
function labelOf(fiche: FilmFiche, facet: Facet): string {
  if (fiche.connu === 2 && facet.formule.trim() !== '') return facet.formule;
  return facet.etiquette.charAt(0).toLocaleUpperCase('fr') +
    facet.etiquette.slice(1);
}

/**
 * Les facettes du film de départ à proposer.
 *
 * On écarte celles qui ne mènent nulle part (trop peu de candidats) et
 * celles qui ne départagent rien (trop de candidats). Parmi les autres, on
 * prend d'abord la plus rare de chaque type, pour que l'écran offre des
 * directions différentes (ce qui se passe, où, quelle ambiance) plutôt que
 * deux situations voisines ; puis on complète par rareté.
 *
 * Moins de deux facettes possibles : pas de question, la liste est vide et
 * l'appelant garde le film de départ seul.
 * @param {FilmFiche} anchor La fiche du film de départ.
 * @param {FacetIndex} index Les porteurs parmi les candidats.
 * @param {FacetParams} params Réglages.
 * @return {FacetOption[]} Les facettes, la plus rare d'abord.
 */
export function facetOptions(
    anchor: FilmFiche, index: FacetIndex,
    params: FacetParams = DEFAULT_FACET_PARAMS,
): FacetOption[] {
  const usable: FacetOption[] = [];
  const seen = new Set<string>();
  for (const facet of anchor.facettes) {
    const key = facetKey(facet);
    if (seen.has(key)) continue;
    seen.add(key);
    const carriers = index.count(key);
    if (carriers < params.minCarriers) continue;
    if (carriers > params.maxShare * index.total) continue;
    usable.push({key, type: facet.type, etiquette: facet.etiquette,
      label: labelOf(anchor, facet), carriers});
  }
  // La plus rare d'abord ; à égalité, l'ordre de la fiche.
  const byRarity = usable
      .map((option, at) => ({option, at}))
      .sort((a, b) => a.option.carriers - b.option.carriers || a.at - b.at)
      .map((x) => x.option);
  const out: FacetOption[] = [];
  const types = new Set<FacetType>();
  for (const option of byRarity) {
    if (out.length >= params.options) break;
    if (types.has(option.type)) continue;
    types.add(option.type);
    out.push(option);
  }
  for (const option of byRarity) {
    if (out.length >= params.options) break;
    if (!out.includes(option)) out.push(option);
  }
  if (out.length < 2) return [];
  return out.sort((a, b) => a.carriers - b.carriers);
}

/**
 * La part des facettes retenues qu'un candidat porte, chacune comptée selon
 * sa rareté : porter « braquage » dit plus que porter « new york ».
 * @param {FilmFiche} candidate La fiche du candidat.
 * @param {string[]} chosen Les clés retenues par la personne.
 * @param {FacetIndex} index Les porteurs parmi les candidats.
 * @return {number} Entre 0 (aucune) et 1 (toutes).
 */
export function facetMatch(
    candidate: FilmFiche, chosen: string[], index: FacetIndex,
): number {
  if (chosen.length === 0) return 0;
  const carried = new Set(candidate.facettes.map(facetKey));
  let total = 0;
  let got = 0;
  for (const key of chosen) {
    const rarity = index.rarity(key);
    total += rarity;
    if (carried.has(key)) got += rarity;
  }
  return total > 0 ? got / total : 0;
}

/**
 * À quel point deux films font passer la même soirée : l'écart moyen de
 * leurs dix mesures, ramené entre 0 (opposés) et 1 (identiques).
 * @param {FilmFiche} a Une fiche.
 * @param {FilmFiche} b L'autre.
 * @return {number} Entre 0 et 1.
 */
export function eveningCloseness(a: FilmFiche, b: FilmFiche): number {
  let gap = 0;
  for (const key of MEASURES) gap += Math.abs(a.mesures[key] - b.mesures[key]);
  return 1 - gap / (4 * MEASURES.length);
}

/**
 * Ce que la question ajoute à la note d'un candidat, en écarts types de la
 * note du moteur. Un candidat sans fiche ne reçoit rien : il n'est ni
 * écarté ni favorisé, il reste classé par le moteur seul.
 *
 * La proximité de soirée est comptée au-dessus de 0,75 seulement : deux
 * films pris au hasard sont à 0,70 en médiane et à 0,85 au neuvième décile
 * (mesuré le 15 novembre) ; en dessous de 0,75, l'écart ne dit rien.
 * @param {?FilmFiche} candidate La fiche du candidat, s'il en a une.
 * @param {FilmFiche} anchor La fiche du film de départ.
 * @param {string[]} chosen Les clés retenues.
 * @param {FacetIndex} index Les porteurs parmi les candidats.
 * @param {FacetParams} params Réglages.
 * @return {number} Le bonus.
 */
export function facetBonus(
    candidate: FilmFiche | null, anchor: FilmFiche, chosen: string[],
    index: FacetIndex, params: FacetParams = DEFAULT_FACET_PARAMS,
): number {
  if (candidate === null) return 0;
  const evening =
    Math.max(0, eveningCloseness(candidate, anchor) - 0.75) / 0.25;
  return params.weight * facetMatch(candidate, chosen, index) +
    params.measureWeight * evening;
}

/* --------------------------------------------------------------------- *
 *  Le paquet des moteurs
 *
 *  Les moteurs n'ont besoin, pour chaque candidat, que des étiquettes et des
 *  mesures : pas des formules, qui ne servent qu'au film de départ et se
 *  lisent dans son document. Le paquet tient en un document Firestore
 *  (`filmFichesPack/current`) : une liste des étiquettes, et une ligne par
 *  film, « id,connu,mesures,étiquettes », les mesures en dix chiffres, les
 *  étiquettes en indices base 36 séparés par des points, les films séparés
 *  par des points-virgules.
 * --------------------------------------------------------------------- */

export const PACK_VERSION = 1;

/** Le paquet tel qu'il est rangé. */
export interface FichePack {
  version: number;
  labels: string[];
  films: string;
}

/**
 * Range des fiches dans un paquet.
 * @param {FilmFiche[]} fiches Les fiches.
 * @return {FichePack} Le paquet.
 */
export function encodePack(fiches: FilmFiche[]): FichePack {
  const labels: string[] = [];
  const at = new Map<string, number>();
  const lines = fiches.map((fiche) => {
    const keys = [...new Set(fiche.facettes.map(facetKey))].map((key) => {
      if (!at.has(key)) {
        at.set(key, labels.length);
        labels.push(key);
      }
      return (at.get(key) as number).toString(36);
    });
    const measures = MEASURES.map((m) => String(fiche.mesures[m])).join('');
    return `${fiche.id},${fiche.connu},${measures},${keys.join('.')}`;
  });
  return {version: PACK_VERSION, labels, films: lines.join(';')};
}

/**
 * Relit un paquet. Les fiches rendues n'ont pas de formules.
 * @param {unknown} raw Le document.
 * @return {?Map<number, FilmFiche>} Les fiches par film, ou null si le
 *   paquet manque ou date d'un autre format.
 */
export function decodePack(raw: unknown): Map<number, FilmFiche> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const pack = raw as Partial<FichePack>;
  if (pack.version !== PACK_VERSION || !Array.isArray(pack.labels) ||
      typeof pack.films !== 'string') {
    return null;
  }
  const labels = pack.labels.map((key) => {
    const cut = String(key).indexOf('|');
    return {type: String(key).slice(0, cut) as FacetType,
      etiquette: String(key).slice(cut + 1)};
  });
  const out = new Map<number, FilmFiche>();
  for (const line of pack.films.split(';')) {
    const [idRaw, connuRaw, measuresRaw, keysRaw] = line.split(',');
    const id = Number(idRaw);
    const connu = Number(connuRaw);
    if (!Number.isInteger(id) || (connu !== 1 && connu !== 2) ||
        !/^[0-4]{10}$/.test(measuresRaw ?? '')) {
      continue;
    }
    const mesures: Record<string, number> = {};
    MEASURES.forEach((m, i) => {
      mesures[m] = Number(measuresRaw[i]);
    });
    const facettes: Facet[] = (keysRaw ?? '').split('.').filter(Boolean)
        .map((k) => labels[parseInt(k, 36)])
        .filter((label) => label !== undefined)
        .map((label) => ({...label, formule: ''}));
    out.set(id, {id, connu, mesures, fin: '', facettes});
  }
  return out;
}

/**
 * Ce qu'une seule facette retenue ajoute à la note d'un candidat : la même
 * chose que `facetBonus`, sans index (une seule facette, portée ou non).
 * @param {?FilmFiche} candidate La fiche du candidat, s'il en a une.
 * @param {FilmFiche} anchor La fiche du film de départ.
 * @param {string} key La facette retenue.
 * @param {FacetParams} params Réglages.
 * @return {number} Le bonus, à l'échelle de la carte.
 */
export function singleFacetBonus(
    candidate: FilmFiche | null, anchor: FilmFiche, key: string,
    params: FacetParams = DEFAULT_FACET_PARAMS,
): number {
  if (candidate === null) return 0;
  const carries = candidate.facettes.some((f) => facetKey(f) === key);
  const evening =
    Math.max(0, eveningCloseness(candidate, anchor) - 0.75) / 0.25;
  return params.weight * (carries ? 1 : 0) + params.measureWeight * evening;
}
