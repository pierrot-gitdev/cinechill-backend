/* ===================================================================== *
 *  La question des facettes : « Tu veux retrouver quoi de Heat ? »
 *
 *  Chaque film fiché (`filmFiches/{id}`, voir `fiches/README.md`) porte des
 *  facettes : une étiquette prise dans une liste fermée (« braquage », « los
 *  angeles », « tension froide ») et une formule propre au film (« Un flic
 *  face à un voleur »). L'étiquette relie les films entre eux, et c'est elle
 *  qu'on affiche, avec les mots de `facet-labels.ts`. La formule n'est plus
 *  montrée : elle ne valait que pour son film (30 décembre 2026).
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

import {facetText} from './facet-labels';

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
   * portent pour remplir cinq places avec du choix (comme `keepsTweak`),
   * plusieurs soirs de suite.
   */
  minCarriers: number;
  /**
   * Au-dessus de cette part des candidats, une facette ne départage rien
   * (« aujourd'hui » est portée par un film sur deux).
   */
  maxShare: number;
  /**
   * Ce que vaut une facette retenue, en écarts types de la note du moteur.
   * Mesuré le 15 novembre (`scripts/carte/facettes-check.mjs`), quand 43 %
   * des candidats avaient une fiche : à 2, une réponse ne change que 1,7 film
   * sur 5 ; à 4, 3,5 ; à 6, les cinq portent la facette et le goût ne compte
   * plus. Remesuré le 16, toutes les fiches faites (99 % des candidats) :
   * à 4, 4,5 des cinq portent la facette ; à 3, 3,9 ; d'où 3,5.
   */
  weight: number;
  /**
   * Le poids des réponses dans « Trouver mon film ». Mesuré le 1er janvier
   * 2027 sur 170 demandes jugées à l'aveugle (`scripts/simulation`) : de 3,5
   * à 5, l'envie est portée par 84 % des films au lieu de 75 %, à qualité
   * égale ; à 8, le poids de « Un film comme… », les films sont moins bons.
   */
  chosenWeight: number;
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
  minCarriers: 15,
  maxShare: 0.25,
  weight: 3.5,
  chosenWeight: 5,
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

/** Le nombre de réponses gardées dans une demande. */
const MAX_FACETS = 6;

/**
 * Lit les facettes retenues dans « Un film comme… ». Les valeurs mal formées
 * et les doublons tombent.
 * @param {unknown} raw La liste reçue.
 * @return {string[]} Les clés.
 */
export function facetKeysOf(raw: unknown): string[] {
  const keys = (Array.isArray(raw) ? raw : []).map(facetKeyOf)
      .filter((key): key is string => key !== null);
  return [...new Set(keys)].slice(0, MAX_FACETS);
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
  /** Le texte affiché, dans la langue de l'app. */
  label: string;
  /** Nombre de candidats qui la portent. */
  carriers: number;
}

/** Les langues des textes. */
export type FacetLanguage = 'fr' | 'en';

/**
 * L'ordre des propositions : ce qu'on ressent, ce qui se passe, qui le vit,
 * de quoi ça parle, comment c'est raconté. Le décor et l'époque ne servent
 * qu'à compléter.
 *
 * La forme passait avec le décor, et une seconde ambiance suffisait à la
 * chasser : Le Prénom ne proposait plus « Un huis clos ». Jugées à l'aveugle
 * sur 200 titres (31 décembre 2026), les réponses de forme sont une grande
 * raison d'aimer le film huit fois sur dix, celles de décor trois fois.
 */
const ASKED_FIRST: readonly FacetType[] =
  ['ambiance', 'situation', 'personnages', 'theme', 'forme'];
const ASKED_LAST: readonly FacetType[] = ['lieu', 'epoque'];

/**
 * Les facettes du film de départ à proposer.
 *
 * On écarte celles qui ne se montrent pas (`facet-labels.ts`), celles qui ne
 * mènent nulle part (trop peu de candidats) et celles qui ne départagent
 * rien (trop de candidats). Parmi les autres, une par type à chaque tour,
 * dans l'ordre d'`ASKED_FIRST`, la principale de la fiche d'abord. Jamais
 * deux de la même famille : « Une rencontre amoureuse » et « Un couple qui
 * se forme » sont la même réponse.
 *
 * La plus rare passait d'abord : l'écran s'ouvrait sur ce que le film a de
 * plus singulier, le contraire de ce qu'on veut retrouver ailleurs.
 *
 * Moins de deux facettes possibles : pas de question, la liste est vide et
 * l'appelant garde le film de départ seul.
 * @param {FilmFiche} anchor La fiche du film de départ.
 * @param {FacetIndex} index Les porteurs parmi les candidats.
 * @param {FacetLanguage} language La langue des textes.
 * @param {FacetParams} params Réglages.
 * @return {FacetOption[]} Les facettes, dans l'ordre de l'écran.
 */
export function facetOptions(
    anchor: FilmFiche, index: FacetIndex, language: FacetLanguage = 'fr',
    params: FacetParams = DEFAULT_FACET_PARAMS,
): FacetOption[] {
  const usable: (FacetOption & {family: string})[] = [];
  for (const facet of anchor.facettes) {
    const key = facetKey(facet);
    const text = facetText(key);
    const carriers = index.count(key);
    if (!text || carriers < params.minCarriers ||
        carriers > params.maxShare * index.total) continue;
    usable.push({key, type: facet.type, etiquette: facet.etiquette,
      label: text[language], carriers, family: text.family});
  }
  const out: FacetOption[] = [];
  const families = new Set<string>();
  for (const types of [ASKED_FIRST, ASKED_LAST]) {
    let added = true;
    while (added) {
      added = false;
      for (const wantedType of types) {
        if (out.length >= params.options) break;
        const next = usable.find((option) => option.type === wantedType &&
          !families.has(option.family));
        if (!next) continue;
        families.add(next.family);
        const {key, type, etiquette, label, carriers} = next;
        out.push({key, type, etiquette, label, carriers});
        added = true;
      }
    }
  }
  return out.length < 2 ? [] : out;
}

/**
 * Deux étiquettes de même sens : la même, ou deux qui portent le même texte
 * (« crise de couple » est une situation, « couple en crise » des
 * personnages). Qui choisit l'une a lu l'autre.
 * @param {string} a Une étiquette.
 * @param {string} b L'autre.
 * @return {boolean} Vrai si l'écran les écrit pareil.
 */
function sameMeaning(a: string, b: string): boolean {
  if (a === b) return true;
  const text = facetText(a);
  return text !== null && text.fr === facetText(b)?.fr;
}

/** Ce que vaut une étiquette de la même famille que la réponse. */
const RELATED_FACET = 0.5;

/**
 * La part des réponses qu'un film tient : 1 pour une étiquette portée, la
 * moitié pour une voisine (`facet-labels.ts`), 0 sinon, en moyenne sur les
 * réponses. Une fiche ne porte qu'une ou deux étiquettes par type : sans les
 * voisines, un film « tendresse » ne comptait pas pour qui demande de la
 * « chaleur humaine ».
 * @param {?FilmFiche} candidate La fiche du candidat, s'il en a une.
 * @param {string[]} chosen Les réponses.
 * @return {number} De 0 à 1.
 */
export function wantedShare(
    candidate: FilmFiche | null, chosen: string[],
): number {
  if (candidate === null || chosen.length === 0) return 0;
  const keys = candidate.facettes.map(facetKey);
  let got = 0;
  for (const key of chosen) {
    if (keys.some((k) => sameMeaning(k, key))) {
      got += 1;
      continue;
    }
    const family = facetText(key)?.family;
    if (family && keys.some((k) => facetText(k)?.family === family)) {
      got += RELATED_FACET;
    }
  }
  return got / chosen.length;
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
 * Ce que les facettes retenues ajoutent à la note d'un candidat de « Trouver
 * mon film ». Comme dans « Un film comme… », une étiquette voisine vaut la
 * moitié d'une étiquette portée, et deux réponses pèsent √2 fois une seule.
 * @param {?FilmFiche} candidate La fiche du candidat, s'il en a une.
 * @param {FilmFiche} anchor La fiche du film de départ.
 * @param {string[]} keys Les facettes retenues, une au moins.
 * @param {FacetParams} params Réglages.
 * @return {number} Le bonus, à l'échelle de la carte.
 */
export function chosenFacetsBonus(
    candidate: FilmFiche | null, anchor: FilmFiche, keys: string[],
    params: FacetParams = DEFAULT_FACET_PARAMS,
): number {
  if (candidate === null || keys.length === 0) return 0;
  const evening =
    Math.max(0, eveningCloseness(candidate, anchor) - 0.75) / 0.25;
  return params.chosenWeight * Math.sqrt(keys.length) *
    wantedShare(candidate, keys) + params.measureWeight * evening;
}

/* --------------------------------------------------------------------- *
 *  « Un film comme Prisoners » : la ressemblance de deux fiches
 *
 *  Le mode `like` (voir `carte/like.ts`) compare toutes les étiquettes d'un
 *  film à celles d'un autre, et leurs dix mesures. Le film de départ y est un
 *  portrait : sa fiche, ou à défaut la moyenne de ses plus proches voisins.
 * --------------------------------------------------------------------- */

/** Les étiquettes de lieu qui sont un pays, une région ou une ville. */
const GEOGRAPHIC = new Set([
  'afrique', 'allemagne', 'amérique latine', 'angleterre',
  'asie du sud-est', 'australie', 'californie', 'campagne française',
  'canada', 'chicago', 'chine', 'corée', 'espagne',
  'europe de l\'est', 'floride', 'france', 'inde', 'irlande et écosse',
  'italie', 'japon', 'las vegas', 'londres', 'los angeles', 'mexique',
  'moyen-orient', 'new york', 'nouvelle-angleterre', 'paris',
  'provence, côte d\'azur',
  'russie', 'scandinavie', 'sud des états-unis', 'texas',
  // Les étiquettes des séries (`fiches/vocabulaire-series.json`).
  'belgique', 'grèce', 'maghreb', 'turquie', 'washington',
]);

/**
 * Vrai pour une étiquette de décor : un pays, une ville, une décennie. Elle
 * situe le film, elle ne dit rien de ce qui s'y passe.
 * @param {{type: string, etiquette: string}} facet La facette.
 * @return {boolean} Vrai pour un décor.
 */
function isBackdrop(
    facet: {type: string; etiquette: string},
): boolean {
  return facet.type === 'lieu' ? GEOGRAPHIC.has(facet.etiquette) :
    facet.type === 'epoque' && /^(années|aujourd)/.test(facet.etiquette);
}

/** Le poids d'une étiquette qui n'est pas la première de son type. */
const SECOND_LABEL = 0.6;
/** Le poids d'une étiquette de décor. */
const BACKDROP_LABEL = 0.25;

/** Calculés une fois par fiche : une soirée en compare dix-sept mille. */
const weightsOf = new WeakMap<FilmFiche, Map<string, number>>();

/**
 * Ce que pèse chaque étiquette d'une fiche. Les fiches écrivent la
 * principale d'abord dans chaque type : les suivantes, plus discutables,
 * comptent moins, et le décor presque pas.
 * @param {FilmFiche} fiche La fiche.
 * @return {Map<string, number>} Le poids par clé, de 0 à 1.
 */
export function labelWeights(fiche: FilmFiche): Map<string, number> {
  const known = weightsOf.get(fiche);
  if (known) return known;
  const out = new Map<string, number>();
  weightsOf.set(fiche, out);
  const types = new Set<string>();
  for (const facet of fiche.facettes) {
    const key = facetKey(facet);
    if (out.has(key)) continue;
    out.set(key, (types.has(facet.type) ? SECOND_LABEL : 1) *
      (isBackdrop(facet) ? BACKDROP_LABEL : 1));
    types.add(facet.type);
  }
  return out;
}

/** Ce qu'on cherche à retrouver d'un film. */
export interface Portrait {
  /** Le poids de chaque étiquette (voir `labelWeights`). */
  labels: Map<string, number>;
  mesures: Record<string, number>;
}

/**
 * Le portrait d'un groupe de films, chacun comptant selon son poids. Pour un
 * film fiché, le groupe se réduit à lui. Un film sans fiche emprunte le
 * portrait de ses voisins : leurs étiquettes communes ressortent, celles d'un
 * seul s'effacent.
 * @param {Array<{fiche: FilmFiche, weight: number}>} films Les films.
 * @return {?Portrait} Le portrait, ou null sans film.
 */
export function portraitOf(
    films: {fiche: FilmFiche; weight: number}[],
): Portrait | null {
  const total = films.reduce((sum, film) => sum + film.weight, 0);
  if (!(total > 0)) return null;
  const labels = new Map<string, number>();
  const mesures: Record<string, number> = {};
  for (const key of MEASURES) mesures[key] = 0;
  for (const {fiche, weight} of films) {
    const part = weight / total;
    for (const [key, value] of labelWeights(fiche)) {
      labels.set(key, (labels.get(key) ?? 0) + part * value);
    }
    for (const key of MEASURES) mesures[key] += part * fiche.mesures[key];
  }
  return {labels, mesures};
}

/**
 * Les étiquettes qu'un film partage avec un portrait, chacune pesée par sa
 * rareté : partager « enlèvement » dit plus que partager « aujourd'hui ».
 * Cosinus : un film aux nombreuses étiquettes n'y gagne rien.
 * @param {Portrait} portrait Le portrait.
 * @param {FilmFiche} film La fiche du film.
 * @param {FacetIndex} index Les porteurs parmi tous les films fichés.
 * @return {number} De 0 à 1.
 */
export function labelLikeness(
    portrait: Portrait, film: FilmFiche, index: FacetIndex,
): number {
  let shared = 0;
  let wanted = 0;
  let carried = 0;
  for (const [key, part] of portrait.labels) {
    wanted += part * part * index.rarity(key);
  }
  for (const [key, value] of labelWeights(film)) {
    const rarity = index.rarity(key);
    carried += value * value * rarity;
    shared += (portrait.labels.get(key) ?? 0) * value * rarity;
  }
  const norm = Math.sqrt(wanted * carried);
  return norm > 0 ? shared / norm : 0;
}

/**
 * L'écart entre la soirée d'un film et celle d'un portrait : la distance de
 * leurs dix mesures. Au carré, pour qu'un grand écart (une comédie face à un
 * drame) compte plus que plusieurs petits.
 * @param {Portrait} portrait Le portrait.
 * @param {FilmFiche} film La fiche du film.
 * @return {number} Distance, 0 pour deux soirées identiques.
 */
export function measureGap(portrait: Portrait, film: FilmFiche): number {
  let gap = 0;
  for (const key of MEASURES) {
    gap += (portrait.mesures[key] - film.mesures[key]) ** 2;
  }
  return Math.sqrt(gap);
}

/** Ce que valent les étiquettes partagées dans `ficheLikeness`. */
export const LABEL_SCALE = 4;
/** Ce que coûte l'écart des mesures dans `ficheLikeness`. */
export const GAP_SCALE = 0.4;

/**
 * La ressemblance des fiches, étiquettes et mesures ensemble, à l'échelle de
 * la note du moteur fiche. Elle y entre entière en mode `like`, quand la
 * carte ne peut pas servir, et pour moitié dans le questionnaire ; le moteur
 * du soir la lit aussi (`storyCloseness`).
 * @param {Portrait} portrait Le film choisi.
 * @param {?FilmFiche} film La fiche du candidat, s'il en a une.
 * @param {FacetIndex} index Les porteurs parmi tous les films fichés.
 * @return {number} Le décalage, en unités de note.
 */
export function ficheLikeness(
    portrait: Portrait, film: FilmFiche | null, index: FacetIndex,
): number {
  // Sans fiche, l'écart d'un candidat moyen : ni favorisé, ni écarté.
  if (film === null) return -GAP_SCALE * 4;
  return LABEL_SCALE * labelLikeness(portrait, film, index) -
    GAP_SCALE * measureGap(portrait, film);
}

/* --------------------------------------------------------------------- *
 *  La ligne de raison sous chacun des cinq films
 *
 *  Décidée par Pierre le 13 novembre 2026 : sous chaque film, une ligne dit
 *  pourquoi il est là. Le serveur rend une raison structurée ; l'app la met
 *  en phrase dans la langue choisie. Pas de raison solide, pas de ligne : une
 *  raison creuse (« Un film d'action ») coûte plus qu'elle n'apporte.
 * --------------------------------------------------------------------- */

/** Une raison, par ordre de priorité. */
export type FilmReason =
  /** Le film porte la facette retenue ; `formule` en est le texte. */
  {kind: 'facet'; formule: string} |
  /** Le film partage une étiquette rare avec le film de départ. */
  {kind: 'shared'; formule: string} |
  /** Le film ressemble surtout à ce coup de cœur. */
  {kind: 'loved'; id: number; title: string};

/** Vraies, mais elles gâcheraient le film proposé : jamais une raison. */
const SPOILERS = new Set(['forme|retournement final']);

/** Au-delà de cette part des films fichés, une étiquette ne dit rien. */
const REASON_MAX_SHARE = 0.03;
/**
 * La ressemblance minimale à un coup de cœur : la somme des raretés des
 * étiquettes communes (ln(total / porteurs)). Deux étiquettes peu courantes
 * passent, trois étiquettes banales non.
 */
const REASON_MIN_LOVED = 6;
/**
 * En mode `like`, la part au-delà de laquelle une étiquette ne dit rien est
 * plus large : le film est là parce qu'il ressemble au film choisi, et la
 * raison la plus rare passe toujours d'abord. « Aujourd'hui » et « bonne
 * humeur », portées par un film sur huit ou plus, restent dehors.
 */
const LIKE_REASON_MAX_SHARE = 0.08;

/**
 * La raison d'un film.
 * @param {Object} input Le film et la soirée.
 * @param {?FilmFiche} input.candidate Sa fiche.
 * @param {?FilmFiche} input.anchor La fiche du film de départ, s'il y en a un.
 * @param {string[]} input.facets Les facettes retenues.
 * @param {Array<{id: number, title: string, fiche: FilmFiche}>} input.loved
 *   Les coups de cœur qui ont une fiche.
 * @param {FacetIndex} input.index Les porteurs parmi tous les films fichés.
 * @param {FacetLanguage} input.language La langue des textes.
 * @param {Set<string>} input.used Les étiquettes déjà données en raison à
 *   un autre des cinq : on en prend une autre s'il y en a.
 * @param {boolean} input.like Vrai en mode `like` : seul le film choisi est
 *   une raison, jamais un coup de cœur.
 * @return {?FilmReason} La raison, ou null.
 */
export function reasonFor(input: {
  candidate: FilmFiche | null;
  anchor: FilmFiche | null;
  facets: string[];
  loved: {id: number; title: string; fiche: FilmFiche}[];
  index: FacetIndex;
  language: FacetLanguage;
  used?: Set<string>;
  like?: boolean;
}): FilmReason | null {
  const {candidate, anchor, facets, loved, index, language} = input;
  const used = input.used ?? new Set<string>();
  const maxShare = input.like ? LIKE_REASON_MAX_SHARE : REASON_MAX_SHARE;
  if (candidate === null) return null;
  const carried = [...new Set(candidate.facettes.map(facetKey))]
      .filter((key) => !SPOILERS.has(key));
  // Ce qu'on a demandé d'abord. Avec plusieurs réponses, chaque film dit
  // celle que les précédents n'ont pas encore dite.
  const answered = carried
      .filter((key) => facets.some((facet) => sameMeaning(facet, key)))
      .sort((a, b) => Number(used.has(a)) - Number(used.has(b)));
  for (const key of answered) {
    const text = facetText(key);
    if (!text) continue;
    used.add(key);
    return {kind: 'facet', formule: text[language]};
  }
  if (anchor !== null) {
    const anchorKeys = new Set(anchor.facettes.map(facetKey));
    const shared = carried
        .filter((key) => anchorKeys.has(key) &&
          index.count(key) > 0 &&
          index.count(key) <= maxShare * index.total)
        .sort((a, b) => Number(used.has(a)) - Number(used.has(b)) ||
          index.count(a) - index.count(b));
    for (const key of shared) {
      const text = facetText(key);
      if (!text) continue;
      used.add(key);
      return {kind: 'shared', formule: text[language]};
    }
  }
  if (input.like) return null;
  const keys = new Set(candidate.facettes.map(facetKey));
  let best: {id: number; title: string; score: number} | null = null;
  for (const film of loved) {
    // Le film de départ n'est pas une raison : l'écran dit déjà qu'on part
    // de lui.
    if (film.id === candidate.id || film.id === anchor?.id) continue;
    let score = 0;
    for (const key of new Set(film.fiche.facettes.map(facetKey))) {
      if (keys.has(key)) score += index.rarity(key);
    }
    if (score >= REASON_MIN_LOVED && (best === null || score > best.score)) {
      best = {id: film.id, title: film.title, score};
    }
  }
  return best ? {kind: 'loved', id: best.id, title: best.title} : null;
}

/**
 * Les raisons des cinq, dans l'ordre : deux films ne reçoivent la même
 * étiquette que faute d'autre.
 * @param {Array<?FilmFiche>} candidates Les fiches des cinq.
 * @param {Object} context La soirée (voir `reasonFor`).
 * @return {Array<?FilmReason>} Les raisons, dans le même ordre.
 */
export function reasonsFor(
    candidates: (FilmFiche | null)[],
    context: {
      anchor: FilmFiche | null;
      facets: string[];
      loved: {id: number; title: string; fiche: FilmFiche}[];
      index: FacetIndex;
      language: FacetLanguage;
      like?: boolean;
    },
): (FilmReason | null)[] {
  const used = new Set<string>();
  return candidates.map((candidate) =>
    reasonFor({...context, candidate, used}));
}
