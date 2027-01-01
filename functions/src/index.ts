import {setGlobalOptions} from 'firebase-functions/v2/options';
import {
  HttpsFunction, HttpsOptions, Request, onRequest as onHttpsRequest,
} from 'firebase-functions/v2/https';
import {onSchedule} from 'firebase-functions/v2/scheduler';
import {onDocumentWritten} from 'firebase-functions/v2/firestore';
import {defineSecret, defineString} from 'firebase-functions/params';
import * as logger from 'firebase-functions/logger';
import {Response} from 'express';
import {initializeApp, getApps} from 'firebase-admin/app';
import {getAppCheck} from 'firebase-admin/app-check';
import {getAuth} from 'firebase-admin/auth';
import {getMessaging, TokenMessage} from 'firebase-admin/messaging';
import {getStorage} from 'firebase-admin/storage';
import {createHash, randomBytes, randomUUID} from 'crypto';
import {
  CollectionReference,
  DocumentData,
  DocumentReference,
  DocumentSnapshot,
  FieldPath,
  FieldValue,
  Firestore,
  getFirestore,
  Query,
  QueryDocumentSnapshot,
  QuerySnapshot,
  Timestamp,
  WriteBatch,
} from 'firebase-admin/firestore';
import * as engine from './cinematch/engine';
import * as fiche from './cinematch/fiche';
import * as distance from './cinematch/distance';
import * as facettes from './cinematch/facettes';
import {
  loadFichePack, loadSeriesFichePack,
} from './cinematch/facettes-store';
import * as metrics from './metrics';
import * as series from './series';
import * as watchTime from './watch-time';
import * as sharedLink from './shared-link';
import * as titleSearch from './title-search';
import * as seriesOffers from './series-offers';
import * as seriesTable from './cinematch/series-table';
import * as recommendationLedger from './recommendation-ledger';
import * as pendingSuggestions from './pending-suggestions';
import * as watchlistUndo from './watchlist-undo';
import * as watchlistExpiry from './watchlist-expiry';
import * as hallOfFame from './hall-of-fame';
import * as tmdbStore from './tmdb-store';
import * as deck from './deck/engine';
import {compressJSON} from './compress';
import {
  CARTE_DETAIL_APPEND, DiscoverPage, ficheOfCarteFilm, includedProviders,
  storyFiche,
} from './carte/catalog';
import * as carteAxes from './carte/axes';
import * as carteEvening from './carte/evening';
import * as carteLike from './carte/like';
import * as carteLikeness from './carte/likeness';
import * as carteLoved from './carte/loved';
import * as carteModel from './carte/model';
import {CarteSource} from './carte/pipeline';
import * as carteSession from './carte/session';
import * as carteStore from './carte/store';

/**
 * Les trois services de l'Admin SDK dont le backend se sert, sous la forme
 * qu'avait l'ancien espace de noms `admin` : `getAdmin().firestore()`,
 * `.auth()`, `.appCheck()`. La v14 du SDK a supprimé cet espace de noms ;
 * garder la même forme d'appel évite de réécrire les cent cinquante sites
 * qui s'en servent, et ne change rien à ce qu'ils obtiennent. `.messaging()`
 * s'y ajoute pour les notifications, sous la même forme.
 */
const adminServices = {
  firestore: (): Firestore => getFirestore(),
  auth: () => getAuth(),
  appCheck: () => getAppCheck(),
  messaging: () => getMessaging(),
};

/**
 * Initialise l'Admin SDK une seule fois, quel que soit le nombre de fonctions
 * qui l'utilisent dans cette invocation.
 * @return {object} Les services de l'Admin SDK, prêts à l'emploi.
 */
function getAdmin(): typeof adminServices {
  if (getApps().length === 0) initializeApp();
  return adminServices;
}

// Un déclencheur Firestore reconstruit son événement avec l'app par défaut
// avant d'appeler la moindre ligne d'ici : elle doit exister au chargement.
getAdmin();

setGlobalOptions({maxInstances: 10, region: 'europe-west1'});

/**
 * `onRequest` de Firebase, dont les réponses JSON partent compressées.
 * @param {HttpsOptions} options Les réglages de la fonction.
 * @param {Function} handler Ce qui répond.
 * @return {HttpsFunction} La fonction à exporter.
 */
function onRequest(
    options: HttpsOptions,
    handler: (req: Request, res: Response) => void | Promise<void>,
): HttpsFunction {
  return onHttpsRequest(options, (req, res) => {
    compressJSON(req, res);
    return handler(req, res);
  });
}

const tmdbApiKey = defineSecret('TMDB_API_KEY');

const TMDB_BASE = 'https://api.themoviedb.org/3';

/**
 * La mémoire des fonctions qui chargent la carte des films. Carte, index et
 * fiches tiennent dans 240 Mo au repos et montent à près de 500 pendant un
 * calcul. Aux 256 Mo par défaut, `getCineMatchPicks` était coupée en plein
 * calcul (trois fois le 8 novembre 2026) et l'app ne recevait aucun film.
 */
const CARTE_MEMORY = '1GiB';
/**
 * Un calcul à la fois par instance (décision de Pierre, 6 décembre 2026).
 * Une instance n'a qu'un processeur : deux calculs ensemble se ralentissent
 * l'un l'autre. Les demandes simultanées ouvrent d'autres instances, jusqu'à
 * `maxInstances`, puis attendent dans la file de Cloud Run. Celle-ci rend 429
 * après une dizaine de secondes : l'app se remet alors dans la file.
 */
const CARTE_RUN = {memory: CARTE_MEMORY, concurrency: 1} as const;
const DEFAULT_LANGUAGE = 'fr-FR';
const DEFAULT_REGION = 'FR';

/**
 * Un code pays à deux lettres, ou la région par défaut.
 *
 * Les points d'entrée publics recopiaient la valeur reçue dans l'URL TMDB,
 * donc dans la clé du cache : une suite de valeurs uniques suffisait à le
 * vider pour tout le monde.
 * @param {unknown} raw Valeur reçue.
 * @return {string} Code pays en majuscules.
 */
function regionOf(raw: unknown): string {
  return typeof raw === 'string' && /^[A-Za-z]{2}$/.test(raw) ?
    raw.toUpperCase() : DEFAULT_REGION;
}

/** Délai maximal d'une réponse TMDB, au-delà de quoi l'appel échoue. */
const TMDB_TIMEOUT_MS = 10000;

/**
 * Error wrapper for non-2xx TMDB responses.
 */
class TMDBRequestError extends Error {
  status: number;
  details: string;

  /**
   * @param {number} status Upstream HTTP status code.
   * @param {string} details Upstream response body.
   */
  constructor(status: number, details: string) {
    super(`TMDB request failed with status ${status}`);
    this.status = status;
    this.details = details;
  }
}

/**
 * Parse and clamp a page query value.
 * @param {unknown} value Raw page query.
 * @return {number} Bounded page number.
 */
function parsePage(value: unknown): number {
  const raw = Number(value ?? 1);
  if (!Number.isFinite(raw)) return 1;
  return Math.max(1, Math.min(500, Math.floor(raw)));
}

/**
 * Parse an optional integer query parameter.
 * @param {unknown} value Raw query value.
 * @return {?number} Integer or null when invalid/absent.
 */
function parseOptionalInt(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const raw = Number(value);
  if (!Number.isFinite(raw)) return null;
  return Math.floor(raw);
}

/**
 * Parse provider IDs from query string "1,2,3".
 * @param {unknown} value Raw provider query value.
 * @return {number[]} List of numeric provider IDs.
 */
function parseProviderIDs(value: unknown): number[] {
  if (!value) return [];
  const raw = String(value);
  if (!raw.trim()) return [];
  return raw
      .split(',')
      .map((part) => Number(part.trim()))
      .filter((id) => Number.isFinite(id) && id > 0)
      .map((id) => Math.floor(id));
}

/**
 * Ce qu'il faut connaître pour interroger TMDB : de quoi s'authentifier, et
 * dans quelle langue répondre.
 *
 * Les deux voyagent ensemble parce qu'ils ont la même portée — celle d'une
 * requête entrante — et parce que les laisser séparés a une conséquence
 * concrète : on oublie la langue. Elle était jusqu'ici écrite en dur à
 * vingt-cinq endroits, et il suffisait d'en manquer un pour renvoyer un
 * synopsis français à une application en anglais.
 */
interface TMDBContext {
  token: string;
  language: string;
  /** Le pays où la personne regarde : ses plateformes, ses salles. */
  region: string;
}

/** Les langues traduites. Toute autre demande retombe sur le français. */
const SUPPORTED_LANGUAGES = ['fr-FR', 'en-US'] as const;

/**
 * Lit la langue demandée dans l'en-tête `Accept-Language`, et déclare que la
 * réponse en dépend.
 *
 * On ne fait pas de négociation de contenu complète : le client est notre
 * application, elle envoie une étiquette qu'elle a choisie dans ses réglages.
 * On se contente donc de reconnaître la famille de langue et de retomber sur
 * le français pour tout le reste — mieux vaut une langue par défaut qu'une
 * réponse vide de TMDB pour un code exotique.
 *
 * Le `Vary` est posé ici plutôt que dans chaque point d'entrée, pour la même
 * raison que la langue est posée dans `tmdbGET` : lire l'en-tête et oublier de
 * déclarer qu'on en dépend est précisément l'erreur qu'on ne veut pas pouvoir
 * commettre. Rien ne met ces réponses en cache aujourd'hui — c'est le jour où
 * elles passeront derrière un CDN que l'oubli coûterait cher, en servant à
 * tout le monde la langue du premier arrivé.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse en cours, pour y déclarer la variation.
 * @return {string} Étiquette de langue supportée par TMDB.
 */
function requestedLanguage(req: Request, res: Response): string {
  // `vary` plutôt que `set` : il complète l'en-tête au lieu de l'écraser.
  res.vary('Accept-Language');
  const header = String(req.get('accept-language') ?? '').toLowerCase();
  const exact = SUPPORTED_LANGUAGES.find((tag) =>
    header.startsWith(tag.toLowerCase()));
  if (exact) return exact;
  if (header.startsWith('en')) return 'en-US';
  return DEFAULT_LANGUAGE;
}

/**
 * Le pays où la personne regarde.
 *
 * L'app l'envoie avec chaque requête (`X-Watch-Region`). Les versions
 * d'avant le 23 décembre 2026 ne le disent que dans la situation d'une
 * soirée ou l'adresse, toujours « FR » : elles gardent la France.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse en cours, pour y déclarer la variation.
 * @return {string} Code pays en majuscules.
 */
function requestedRegion(req: Request, res: Response): string {
  res.vary('X-Watch-Region');
  const situation = (req.body as {situation?: {watchRegion?: unknown}} |
    undefined)?.situation;
  return regionOf(req.get('x-watch-region') ?? req.query.watchRegion ??
    situation?.watchRegion);
}

/**
 * Assemble le contexte TMDB d'une requête entrante.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse en cours.
 * @return {TMDBContext} Contexte prêt pour `tmdbGET`.
 */
function tmdb(req: Request, res: Response): TMDBContext {
  return {
    token: tmdbApiKey.value(),
    language: requestedLanguage(req, res),
    region: requestedRegion(req, res),
  };
}

/**
 * Le contexte d'une tâche sans requête : en français, pour la France.
 * @return {TMDBContext} Contexte prêt pour `tmdbGET`.
 */
function backgroundTMDB(): TMDBContext {
  return {
    token: tmdbApiKey.value(), language: DEFAULT_LANGUAGE,
    region: DEFAULT_REGION,
  };
}

/**
 * Call TMDB API using bearer auth.
 *
 * La langue est posée ici, une fois pour toutes : aucun appelant n'a plus à y
 * penser, et aucun ne peut l'oublier. Un appelant qui aurait une raison de la
 * forcer peut toujours la mettre dans `query`, qui a le dernier mot.
 *
 * La mise en cache est posée ici pour exactement la même raison, et c'est ce
 * qui la rend sûre : la clé est l'URL finale, celle que TMDB verra. Elle porte
 * donc par construction la langue, la page, la région et tout paramètre qu'un
 * appelant pourrait ajouter demain. Un cache posé chez les appelants aurait
 * demandé de recomposer cette clé à la main partout, et il aurait suffi d'en
 * oublier un pour servir à quelqu'un la réponse destinée à un autre.
 *
 * Toutes les réponses de TMDB sont publiques et sans utilisateur : il n'existe
 * pas d'appel qu'il faudrait exclure.
 * @param {string} path TMDB endpoint path.
 * @param {Record<string, string>} query Query parameters.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Record<string, unknown>>} Decoded JSON payload.
 */
async function tmdbGET(
    path: string,
    query: Record<string, string>,
    ctx: TMDBContext,
): Promise<Record<string, unknown>> {
  const params = new URLSearchParams({language: ctx.language, ...query});
  const url = `${TMDB_BASE}${path}?${params.toString()}`;

  return cached(url, cacheTTLFor(path), () => tmdbFetch(url, ctx.token));
}

/**
 * L'appel à TMDB lui-même, sans cache.
 *
 * Le jeton ne fait pas partie de l'URL, donc d'aucune clé de cache : il est
 * le même pour tout le monde, et l'y mettre n'aurait fait que dupliquer
 * chaque entrée à sa rotation.
 * @param {string} url Adresse complète, langue comprise.
 * @param {string} token Jeton TMDB.
 * @return {Promise<Record<string, unknown>>} Decoded JSON payload.
 */
async function tmdbFetch(
    url: string, token: string,
): Promise<Record<string, unknown>> {
  // Sans délai, une réponse TMDB qui ne vient jamais gardait la fonction
  // ouverte jusqu'à son propre délai, et sa promesse dans le cache.
  const tmdbRes = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(TMDB_TIMEOUT_MS),
  });

  if (!tmdbRes.ok) {
    const details = await tmdbRes.text();
    throw new TMDBRequestError(tmdbRes.status, details);
  }

  return await tmdbRes.json() as Record<string, unknown>;
}

/**
 * `tmdbGET`, gardé aussi dans Firestore pour toutes les instances (voir
 * `tmdb-store.ts`).
 *
 * Pour ce qu'un écran affiche : une fiche, une liste commune. Pas pour les
 * lectures de masse, ni pour une requête que chacun tape différemment : on
 * paierait une écriture que personne ne relirait.
 * @param {string} path TMDB endpoint path.
 * @param {Record<string, string>} query Query parameters.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Record<string, unknown>>} Decoded JSON payload.
 */
async function tmdbShared(
    path: string,
    query: Record<string, string>,
    ctx: TMDBContext,
): Promise<Record<string, unknown>> {
  const params = new URLSearchParams({language: ctx.language, ...query});
  const url = `${TMDB_BASE}${path}?${params.toString()}`;
  return cached(url, cacheTTLFor(path), async () => {
    const served = await tmdbStore.serve(
        getAdmin().firestore(), url, path,
        () => tmdbFetch(url, ctx.token),
        (error) => error instanceof TMDBRequestError && error.status === 404,
        (message, error) => logger.warn(message, {path, error}),
    );
    // Une réponse périmée dépanne cette requête, pas les six heures qui
    // suivent : la prochaine retente TMDB.
    if (served.stale) tmdbCache.delete(url);
    return served.payload;
  });
}

/**
 * Les films seuls d'une collection de bibliothèque.
 *
 * Les séries sont tenues à l'écart de CinéMatch, de la Porte, des badges et
 * de tout ce qui lit `tmdbId` comme l'identifiant d'un film. Ce n'est pas
 * qu'une décision de produit : les espaces d'identifiants TMDB des films et
 * des séries se recoupent, et la série 1399 serait lue comme le film 1399.
 *
 * Le filtre est posé à la requête plutôt qu'à chaque boucle, pour qu'aucune
 * lecture ne puisse l'oublier. Il est sûr : les quatre écrivains de la galerie
 * et de la watchlist posent `mediaType` et refusent un objet qui n'en a pas.
 * @param {CollectionReference} ref Galerie ou watchlist.
 * @return {Query} Les seuls films.
 */
function filmsIn(
    ref: CollectionReference,
): Query {
  return ref.where('mediaType', '==', 'movie');
}

/**
 * Combien de titres une galerie contient : un par film, un par série, quel
 * que soit le nombre de ses saisons. C'est le « Vus » de tous les écrans.
 * @param {CollectionReference} gallery La galerie.
 * @return {Promise<number>} Le compte.
 */
async function seenTitleCount(gallery: CollectionReference): Promise<number> {
  const [films, seasons] = await Promise.all([
    filmsIn(gallery).count().get(),
    gallery.where('mediaType', '==', 'tv').select('tmdbId').get(),
  ]);
  return films.data().count + seriesCountOf(seasons.docs);
}

/**
 * Le nombre de séries différentes parmi des saisons.
 * @param {DocumentSnapshot[]} seasons Les saisons.
 * @return {number} Le compte.
 */
function seriesCountOf(seasons: DocumentSnapshot[]): number {
  return new Set(seasons.map((doc) => doc.get('tmdbId'))).size;
}

/**
 * La date du jour au format TMDB, `YYYY-MM-DD`.
 * @return {string} La date, en UTC.
 */
function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Return TMDB error to client when available.
 * @param {unknown} error Caught error.
 * @param {Object} res HTTP response object.
 * @return {boolean} True when handled as TMDB error.
 */
function sendTMDBError(
    error: unknown,
    res: {status: (code: number) =>
      {json: (payload: Record<string, unknown>) => void}},
): boolean {
  if (!(error instanceof TMDBRequestError)) {
    return false;
  }
  logger.error('TMDB upstream error', {
    status: error.status,
    details: error.details,
  });
  res.status(error.status).json({
    error: 'tmdb_error',
    details: error.details,
  });
  return true;
}

/* ===================================================================== *
 *  App Check : distinguer notre application d'un client fabriqué
 * ===================================================================== */

/**
 * Le degré d'exigence sur l'attestation, réglable sans changer le code.
 *
 * Trois valeurs, et l'ordre dans lequel on les traverse est la seule façon
 * sûre d'activer App Check sur une application déjà distribuée :
 *
 * - `off` : rien n'est vérifié.
 * - `monitor` (défaut) : on vérifie et on journalise, mais on laisse passer.
 *   C'est l'état dans lequel il faut déployer, puis observer les journaux
 *   quelques jours.
 * - `enforce` : un jeton absent ou invalide fait un 401.
 *
 * Le défaut est `monitor` et non `enforce` à dessein : un déploiement ne doit
 * jamais pouvoir couper le service à des binaires déjà installés qui n'ont pas
 * encore la version cliente capable d'attester.
 */
const appCheckMode = defineString('APP_CHECK_MODE', {default: 'monitor'});

/**
 * Vérifie l'attestation de l'application appelante.
 *
 * C'est la seule protection qui vaille pour les points d'entrée ouverts : ils
 * n'ont pas d'utilisateur à authentifier, et leur URL est extractible du
 * binaire. L'authentification Firebase ne les couvrirait pas davantage, un
 * compte étant gratuit et illimité à créer.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse, pour le refus en mode `enforce`.
 * @return {Promise<boolean>} Faux quand la requête a déjà reçu son refus.
 */
async function passesAppCheck(
    req: Request, res: Response,
): Promise<boolean> {
  const mode = appCheckMode.value();
  if (mode === 'off') return true;

  const token = req.header('X-Firebase-AppCheck') ?? '';
  if (!token) {
    if (mode !== 'enforce') {
      logger.warn('app check: jeton absent', {path: req.path});
      return true;
    }
    res.status(401).json({error: 'missing_app_check'});
    return false;
  }

  try {
    await getAdmin().appCheck().verifyToken(token);
    return true;
  } catch (error) {
    if (mode !== 'enforce') {
      logger.warn('app check: jeton refusé', {path: req.path, error});
      return true;
    }
    res.status(401).json({error: 'invalid_app_check'});
    return false;
  }
}

/* ===================================================================== *
 *  Le cache TMDB : ce qui est identique pour tout le monde
 * ===================================================================== */

/**
 * Un cache en mémoire d'instance, volontairement sans stockage partagé.
 *
 * Les instances Cloud Run restent chaudes plusieurs minutes sous charge, ce
 * qui suffit largement pour ce qu'on met dedans : des réponses TMDB qui ne
 * dépendent d'aucun utilisateur et changent au mieux une fois par jour. Un
 * cache partagé (Redis, Firestore) coûterait une dépendance et un aller-retour
 * réseau pour économiser un aller-retour réseau.
 *
 * On stocke la *promesse* et non la valeur : deux requêtes simultanées sur la
 * même clé partagent alors un seul appel TMDB au lieu d'en lancer deux. C'est
 * exactement le cas de l'enrichissement, qui part à soixante requêtes de
 * front, et de l'accueil, que tout le monde ouvre en même temps.
 */
interface CacheEntry {
  expiresAt: number;
  value: Promise<unknown>;
}

const tmdbCache = new Map<string, CacheEntry>();

/**
 * Au-delà, on évince la plus ancienne entrée insérée.
 *
 * Le chiffre borne la mémoire, et c'est le seul réglage à surveiller ici : une
 * réponse de liste pèse quelques dizaines de kilo-octets, une fiche détaillée
 * environ le double. Trois cents entrées représentent donc de l'ordre de 15 à
 * 20 Mo par instance, un coût fixe qui ne dépend pas du trafic — à la
 * différence de la mémoire consommée par les requêtes en vol.
 */
const TMDB_CACHE_MAX_ENTRIES = 300;

/** Genres, plateformes, sagas : des tables de référence, stables. */
const CACHE_TTL_REFERENCE = 24 * 3600 * 1000;
/** Le voisinage d'un film : TMDB le recalcule lentement. */
const CACHE_TTL_NEIGHBORS = 12 * 3600 * 1000;
/** Listes et fiches : réévaluées dans la journée. */
const CACHE_TTL_LISTING = 6 * 3600 * 1000;

/**
 * Combien de temps retenir la réponse d'un chemin TMDB.
 *
 * Le classement suit une seule question : au bout de combien de temps la
 * réponse cesse-t-elle d'être vraie ? Le nombre de parties d'une saga ne bouge
 * pas d'une année sur l'autre ; les tendances de la semaine, si, mais pas dans
 * l'heure.
 * @param {string} path Chemin TMDB appelé.
 * @return {number} Durée de validité en millisecondes.
 */
function cacheTTLFor(path: string): number {
  if (path.startsWith('/genre/') || path.startsWith('/watch/providers') ||
      path.startsWith('/collection/')) {
    return CACHE_TTL_REFERENCE;
  }
  if (path.includes('/recommendations') || path.includes('/similar')) {
    return CACHE_TTL_NEIGHBORS;
  }
  return CACHE_TTL_LISTING;
}

/**
 * Sert une valeur depuis le cache, ou la charge et la retient.
 *
 * Un échec n'est jamais mis en cache : l'entrée est retirée dès que la
 * promesse est rejetée, pour que l'appel suivant retente au lieu de servir
 * l'erreur pendant six heures.
 * @param {string} key Clé de cache. Doit porter tout ce qui fait varier la
 *   réponse, la langue en premier lieu.
 * @param {number} ttlMillis Durée de validité.
 * @param {function(): Promise<T>} load Comment obtenir la valeur.
 * @return {Promise<T>} La valeur, fraîche ou retenue.
 */
async function cached<T>(
    key: string, ttlMillis: number, load: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const hit = tmdbCache.get(key);
  if (hit && hit.expiresAt > now) return hit.value as Promise<T>;

  const value = load();
  // Le `catch` est posé tout de suite, et non au moment de la lecture : sans
  // lui, un rejet sur une entrée que personne n'attend encore remonterait en
  // « unhandled rejection » et tuerait le processus.
  value.catch(() => {
    if (tmdbCache.get(key)?.value === value) tmdbCache.delete(key);
  });

  // `Map` conserve l'ordre d'insertion : la première clé est la plus ancienne.
  if (!tmdbCache.has(key) && tmdbCache.size >= TMDB_CACHE_MAX_ENTRIES) {
    const oldest = tmdbCache.keys().next();
    if (!oldest.done) tmdbCache.delete(oldest.value);
  }
  tmdbCache.set(key, {expiresAt: now + ttlMillis, value});
  return value;
}

/** Les pages d'une liste que Firestore garde pour tout le monde. */
const SHARED_LIST_PAGES = 3;

export const getPopularMovies = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        if (!await passesAppCheck(req, res)) return;

        const page = parsePage(req.query.page);
        const genreID = parseOptionalInt(req.query.genreId);
        const providerIDs = parseProviderIDs(req.query.providerIds);
        const ctx = tmdb(req, res);

        const useDiscover = genreID !== null || providerIDs.length > 0;
        const path = useDiscover ? '/discover/movie' : '/movie/popular';

        const query: Record<string, string> = {
          page: String(page),
        };

        if (useDiscover) {
          query.sort_by = 'popularity.desc';
          query.include_adult = 'false';
          query.include_video = 'false';
          if (genreID !== null && genreID > 0) {
            query.with_genres = String(genreID);
          }
          if (providerIDs.length > 0) {
            query.watch_region = ctx.region;
            query.with_watch_providers = providerIDs.join('|');
            // Sans ce filtre, TMDB matche n'importe quel type d'offre de la
            // plateforme — y compris location/achat à l'unité. Un film encore
            // en salle mais déjà disponible à la location passerait le filtre
            // alors qu'il n'est pas inclus dans l'abonnement de l'utilisateur.
            query.with_watch_monetization_types = 'flatrate|free|ads';
          }
        }

        // Au-delà des premières pages, presque personne ne relira la réponse.
        const read = page <= SHARED_LIST_PAGES ? tmdbShared : tmdbGET;
        const data = await read(path, query, ctx);
        const rows = Array.isArray(data.results) ?
          data.results as DiscoverRow[] : [];

        res.status(200).json({
          page: data.page ?? page,
          total_pages: data.total_pages ?? 1,
          results: providerIDs.length > 0 ?
            await keepIncludedOn(rows, providerIDs, ctx) : rows,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) {
          return;
        }
        logger.error('getPopularMovies failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Les films d'une liste TMDB vraiment inclus sur l'une des plateformes. La
 * recherche de TMDB ne relie pas « sur cette plateforme » à « inclus dans
 * un abonnement » : un film à louer sur l'une et inclus sur une autre y
 * passait (voir `includedProviders`). Chaque film est relu ; une lecture
 * échouée l'écarte : sans réponse, rien ne dit qu'il est sur la plateforme.
 * @param {DiscoverRow[]} rows Les films de la liste.
 * @param {number[]} providerIds Les plateformes demandées.
 * @param {TMDBContext} ctx Jeton, langue et pays de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Les films gardés, dans l'ordre.
 */
async function keepIncludedOn(
    rows: DiscoverRow[], providerIds: number[], ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  const offers = await Promise.allSettled(rows.map((row) =>
    tmdbShared(`/movie/${row.id}/watch/providers`, {}, ctx)));
  return rows.filter((row, i) => {
    const read = offers[i];
    return read.status === 'fulfilled' &&
      includedProviders(read.value, providerIds, ctx.region).length > 0;
  });
}

export const getMovieDetails = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        if (!await passesAppCheck(req, res)) return;

        const idRaw = Number(req.query.id);
        if (!Number.isFinite(idRaw) || idRaw <= 0) {
          res.status(400).json({error: 'invalid_id'});
          return;
        }

        const id = Math.floor(idRaw);
        // La fiche et les plateformes sont lues à part : la première ne bouge
        // presque plus une fois le film sorti, les secondes changent d'un jour
        // à l'autre, et servent aussi au filtre de `getPopularMovies`.
        const ctx = tmdb(req, res);
        const [detail, offers] = await Promise.all([
          tmdbShared(`/movie/${id}`, {
            append_to_response: 'credits,videos', ...videoLanguages(ctx),
          }, ctx),
          // Sans ses plateformes, la fiche reste une fiche.
          tmdbShared(`/movie/${id}/watch/providers`, {}, ctx).catch(() => null),
        ]);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const data = detail as any;

        const trailerKey = trailerKeyFrom(data, ctx.language);

        const crew = Array.isArray(data.credits?.crew) ? data.credits.crew : [];
        const director: string | null =
          (crew.find((c: {job?: string; name?: string}) =>
            c.job === 'Director') as {name?: string} | undefined)?.name ?? null;

        // Avec leur identifiant : ils ouvrent leur page, comme les acteurs.
        const directors = crew
            .filter((c: {id?: unknown; job?: string; name?: unknown}) =>
              c.job === 'Director' && typeof c.id === 'number' &&
              typeof c.name === 'string')
            .slice(0, 3)
            .map((c: {id: number; name: string; profile_path?: unknown}) => ({
              id: c.id,
              name: c.name,
              profile_path:
                typeof c.profile_path === 'string' ? c.profile_path : null,
            }));

        const cast = Array.isArray(data.credits?.cast) ?
          data.credits.cast.slice(0, 15).map((c: {
            id?: unknown; name?: unknown; character?: unknown;
            profile_path?: unknown
          }) => ({
            // L'identifiant ouvre la filmographie de l'acteur dans l'app.
            id: typeof c.id === 'number' ? c.id : null,
            name: typeof c.name === 'string' ? c.name : '',
            character: roleName(c.character),
            profile_path:
              typeof c.profile_path === 'string' ? c.profile_path : null,
          })) : [];

        const genreNames: string[] = Array.isArray(data.genres) ?
          data.genres.map((g: {name?: unknown}) =>
            typeof g.name === 'string' ? g.name : ''
          ).filter(Boolean) : [];
        // Les identifiants à côté des noms, sous la clé de `getTVDetails` :
        // l'app classe par genre sans dépendre de la langue des libellés.
        const genreIds: number[] = Array.isArray(data.genres) ?
          data.genres.map((g: {id?: unknown}) => g.id)
              .filter((id: unknown): id is number =>
                typeof id === 'number' && Number.isInteger(id)) : [];

        // La saga alimente le badge « L'Intégrale ». Le second appel n'a lieu
        // que pour les films qui appartiennent effectivement à une collection,
        // soit une minorité — le détail d'un film isolé ne coûte rien de plus.
        const collection = data.belongs_to_collection as {id?: number} | null;
        let collectionID: number | null = null;
        let collectionCount: number | null = null;
        if (collection && typeof collection.id === 'number') {
          collectionID = collection.id;
          try {
            const parts = await tmdbShared(
                `/collection/${collection.id}`, {}, ctx);
            if (Array.isArray(parts.parts)) {
              collectionCount = parts.parts.length;
            }
          } catch {
            collectionCount = null;
          }
        }

        res.status(200).json({
          id: data.id,
          title: data.title ?? null,
          name: data.name ?? null,
          overview: data.overview ?? null,
          // TMDB les renvoie déjà dans la même réponse — les transmettre ne
          // coûte aucun appel supplémentaire.
          tagline: typeof data.tagline === 'string' && data.tagline ?
            data.tagline : null,
          poster_path: data.poster_path ?? null,
          backdrop_path: data.backdrop_path ?? null,
          vote_average: data.vote_average ?? null,
          vote_count: data.vote_count ?? null,
          runtime: typeof data.runtime === 'number' ? data.runtime : null,
          release_date: data.release_date ?? null,
          first_air_date: data.first_air_date ?? null,
          director,
          trailer_key: trailerKey,
          genre_names: genreNames,
          genre_ids: genreIds,
          collection_id: collectionID,
          collection_count: collectionCount,
          credits: {cast, directors},
          // Le nom date d'avant les autres pays : ce sont les offres du pays
          // de la requête.
          watch_providers_fr: providersFrom(offers, ctx.region),
          rent_providers: rentalsFrom(offers, ctx.region),
          // Faux quand TMDB n'a pas répondu : l'app ne dit alors pas que le
          // film n'est nulle part.
          offers_known: offers !== null,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getMovieDetails failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  Les séries — fiches, saisons, et ce que la bibliothèque en retient
 *
 *  Voir `series.ts` pour le modèle. Ici, seulement ce qui parle à TMDB et à
 *  Firestore.
 * ===================================================================== */

/**
 * Ce que TMDB rattache à une série, chargé en un seul appel et partagé par
 * toutes les lectures : la fiche, l'enrichissement de la watchlist et
 * l'écriture d'une saison passent par la même clé de cache.
 */
const TV_DETAIL_APPEND = 'aggregate_credits,videos,watch/providers';

/**
 * La demande d'une fiche de série. Une seule forme pour tous : l'adresse est
 * la clé du cache.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Record<string, string>} Les paramètres.
 */
function tvDetailQuery(ctx: TMDBContext): Record<string, string> {
  return {append_to_response: TV_DETAIL_APPEND, ...videoLanguages(ctx)};
}

/** Saisons enrichies en un seul appel, au plus. */
const SEASONS_ENRICH_MAX = 30;

/** Les langues des films les plus vus, hors français et anglais. */
const VIDEO_LANGUAGES = [
  'ja', 'ko', 'es', 'it', 'de', 'pt', 'hi', 'zh', 'da', 'sv', 'ru',
];

/**
 * Les langues de vidéo à demander avec une fiche. Sans ce paramètre, TMDB ne
 * rend que celles de la langue de l'app, et un film peu connu n'avait pas de
 * bande-annonce en français alors que l'originale existe.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Record<string, string>} Le paramètre, à joindre à la demande.
 */
function videoLanguages(ctx: TMDBContext): Record<string, string> {
  const wanted = new Set(
      [ctx.language.slice(0, 2), 'en', 'null', ...VIDEO_LANGUAGES]);
  return {include_video_language: [...wanted].join(',')};
}

/**
 * La bande-annonce YouTube d'une fiche TMDB, film ou série : dans la langue
 * de l'app, sinon en anglais, sinon dans celle du film. Un extrait ne sert
 * qu'à défaut de bande-annonce.
 * @param {Record<string, unknown>} detail La fiche, `videos` compris.
 * @param {string} language La langue de l'app, `fr-FR`.
 * @return {?string} Clé YouTube, ou null.
 */
function trailerKeyFrom(
    detail: Record<string, unknown>, language: string,
): string | null {
  const results = (detail.videos as {results?: unknown} | undefined)?.results;
  if (!Array.isArray(results)) return null;
  const rows = (results as {
    type?: string; site?: string; key?: string; iso_639_1?: string | null;
  }[]).filter((v) => v.site === 'YouTube' && typeof v.key === 'string');
  const order = [language.slice(0, 2), 'en', detail.original_language];
  const rank = (v: {type?: string; iso_639_1?: string | null}) => {
    const at = order.indexOf(v.iso_639_1 ?? undefined);
    return (v.type === 'Trailer' ? 0 : 10) + (at < 0 ? order.length : at);
  };
  // Tri stable : à égalité, l'ordre de TMDB reste.
  rows.sort((a, b) => rank(a) - rank(b));
  return rows[0]?.key ?? null;
}

/**
 * Toutes les plateformes où un titre est inclus dans un pays : abonnement,
 * gratuit ou avec publicité.
 * @param {unknown} providers Champ `watch/providers` de la fiche.
 * @param {string} region Le pays, `FR`.
 * @return {number[]} Identifiants des plateformes.
 */
function includedOffersOf(providers: unknown, region: string): number[] {
  return providersFrom(providers, region)
      .map((provider) => Number(provider.provider_id))
      .filter((id) => Number.isInteger(id));
}

/**
 * Les plateformes où un titre est inclus dans un pays, au format de la fiche
 * film. Le gratuit et la publicité comptent : un film choisi parce qu'il est
 * sur Arte ou TF1+ ouvrait une fiche qui ne les citait pas.
 * @param {unknown} providers Champ `watch/providers` de la fiche.
 * @param {string} region Le pays, `FR`.
 * @param {string[]} kinds Les façons de le voir à retenir.
 * @return {Record<string, unknown>[]} Plateformes, abonnements d'abord.
 */
function providersFrom(
    providers: unknown, region: string,
    kinds: readonly string[] = ['flatrate', 'free', 'ads'],
): Record<string, unknown>[] {
  const offers = (providers as {
    results?: Record<string, Record<string, unknown> | undefined>;
  } | null)?.results?.[region];
  if (!offers) return [];
  const byId = new Map<unknown, Record<string, unknown>>();
  for (const offer of kinds) {
    const list = offers[offer];
    if (!Array.isArray(list)) continue;
    for (const p of list as Record<string, unknown>[]) {
      if (byId.has(p.provider_id)) continue;
      byId.set(p.provider_id, {
        provider_id: p.provider_id,
        provider_name: p.provider_name,
        logo_path: p.logo_path ?? null,
      });
    }
  }
  return [...byId.values()];
}

/**
 * Les services où un titre se loue, sans ceux où il est déjà inclus.
 * @param {unknown} providers Champ `watch/providers` de la fiche.
 * @param {string} region Le pays, `FR`.
 * @return {Record<string, unknown>[]} Les services.
 */
function rentalsFrom(
    providers: unknown, region: string,
): Record<string, unknown>[] {
  const included = new Set(includedOffersOf(providers, region));
  return providersFrom(providers, region, ['rent'])
      .filter((p) => !included.has(Number(p.provider_id)));
}

/**
 * Un entier strictement positif, ou null.
 * @param {unknown} raw Valeur reçue.
 * @return {?number} L'entier, ou null.
 */
function positiveInt(raw: unknown): number | null {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.floor(value);
}

/** Ce que la bibliothèque retient d'une saison, calculé côté serveur. */
interface SeasonFields {
  seriesTitle: string | null;
  seriesPosterPath: string | null;
  genreIds: number[];
  seasonName: string | null;
  seasonPosterPath: string | null;
  seasonOverview: string | null;
  seasonVote: number | null;
  seasonAirDate: string | null;
  episodes: number;
  episodeRuntime: number | null;
  airedEpisodes: number;
  nextAirDate: string | null;
  providerIds: number[];
  trailerKey: string | null;
}

/**
 * Charge ce qu'il faut savoir d'une saison pour la ranger.
 *
 * Le serveur le calcule lui-même plutôt que de croire le client : une saison
 * peut entrer par la fiche, par le deck ou par la feuille « j'ai vu les
 * autres », et seule la première connaît ses épisodes.
 * @param {number} tvId Identifiant TMDB de la série.
 * @param {number} season Numéro de la saison.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<SeasonFields>} La saison, prête à ranger.
 */
async function seasonFields(
    tvId: number, season: number, ctx: TMDBContext,
): Promise<SeasonFields> {
  const [seriesData, seasonData] = await Promise.all([
    tmdbShared(`/tv/${tvId}`, tvDetailQuery(ctx), ctx),
    tmdbShared(`/tv/${tvId}/season/${season}`, {}, ctx),
  ]);
  const summary = series.summarizeSeason(seasonData.episodes, todayISO());
  const text = (value: unknown) =>
    typeof value === 'string' && value.length > 0 ? value : null;
  return {
    seriesTitle: text(seriesData.name),
    seriesPosterPath: text(seriesData.poster_path),
    genreIds: series.normalizeTvGenres(seriesData.genres),
    seasonName: text(seasonData.name),
    seasonPosterPath: text(seasonData.poster_path),
    seasonOverview: text(seasonData.overview),
    seasonVote: typeof seasonData.vote_average === 'number' &&
      seasonData.vote_average > 0 ? seasonData.vote_average : null,
    seasonAirDate: text(seasonData.air_date),
    episodes: summary.episodes,
    episodeRuntime: summary.episodeRuntime,
    airedEpisodes: summary.airedEpisodes,
    nextAirDate: summary.nextAirDate,
    providerIds: includedOffersOf(seriesData['watch/providers'], ctx.region),
    trailerKey: trailerKeyFrom(seriesData, ctx.language),
  };
}

/**
 * Les champs d'un document de saison, à partir de ce que le serveur sait et,
 * à défaut, de ce que le client a envoyé.
 * @param {number} season Numéro de la saison.
 * @param {?SeasonFields} fields Ce que TMDB a rendu, ou null s'il a échoué.
 * @param {MediaItemPayload} item Ce que le client a envoyé.
 * @return {Record<string, unknown>} Champs à fusionner dans le document.
 */
function seasonDocFields(
    season: number, fields: SeasonFields | null, item: MediaItemPayload,
): Record<string, unknown> {
  return {
    // Le titre reste celui de la série : « Severance », jamais
    // « Severance S2 ». La saison a son propre champ.
    title: fields?.seriesTitle ?? item.title,
    posterPath: fields?.seasonPosterPath ?? fields?.seriesPosterPath ??
      item.posterPath ?? null,
    seriesPosterPath: fields?.seriesPosterPath ?? item.posterPath ?? null,
    overview: fields?.seasonOverview ?? item.overview ?? null,
    voteAverage: fields?.seasonVote ?? item.voteAverage ?? null,
    genreIds: fields ? fields.genreIds :
      series.normalizeTvGenres(item.genreIds ?? []),
    releaseDate: fields?.seasonAirDate ?? item.releaseDate ?? null,
    season,
    seasonName: fields?.seasonName ?? null,
    episodes: fields?.episodes ?? null,
    episodeRuntime: fields?.episodeRuntime ?? null,
    airedEpisodes: fields?.airedEpisodes ?? null,
    nextAirDate: fields?.nextAirDate ?? null,
    providerIds: fields?.providerIds ?? [],
  };
}

/**
 * Range dans la watchlist ce que TMDB vient de dire de ses saisons.
 *
 * L'app lit ses entrées telles qu'elles sont écrites : sans cela, la fiche
 * d'une série annonçait encore « épisode 4 le 3 janvier » la semaine d'après,
 * alors que la watchlist, rafraîchie à part, proposait de le lancer.
 * @param {string} uid Le compte.
 * @param {object[]} seasons Les saisons relues.
 * @return {Promise<void>}
 */
async function storeSeasonFacts(
    uid: string,
    seasons: {tvId: number; season: number; fields: SeasonFields}[],
): Promise<void> {
  if (seasons.length === 0) return;
  const db = getAdmin().firestore();
  const queue = db.collection('users').doc(uid).collection('watchlist');
  const snaps = await db.getAll(...seasons.map((entry) =>
    queue.doc(`tv-${entry.tvId}-s${entry.season}`)));
  await Promise.all(snaps.map(async (snap, index) => {
    if (!snap.exists) return;
    const {episodes, episodeRuntime, airedEpisodes, nextAirDate} =
      seasons[index].fields;
    // Une saison vidée par TMDB ne retire rien à ce qu'on savait.
    if (episodes === 0) return;
    const fresh = {
      episodes, airedEpisodes, nextAirDate,
      ...(episodeRuntime !== null ? {episodeRuntime} : {}),
    };
    const isSame = Object.entries(fresh)
        .every(([key, value]) => (snap.get(key) ?? null) === value);
    if (isSame) return;
    await snap.ref.update(fresh).catch((error) => {
      // 5 : NOT_FOUND. Retirée pendant la lecture de TMDB.
      if ((error as {code?: unknown}).code !== 5) throw error;
    });
  }));
}

/**
 * La fiche d'une série : le dossier de ses saisons.
 *
 * Même forme que la fiche film partout où c'est possible — casting,
 * plateformes, bande-annonce, noms de genres — pour que l'app la lise avec
 * les mêmes types.
 */
export const getTvDetails = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const id = positiveInt(req.query.id);
        if (id === null) {
          res.status(400).json({error: 'invalid_id'});
          return;
        }

        const ctx = tmdb(req, res);
        const data = await tmdbShared(`/tv/${id}`, tvDetailQuery(ctx), ctx);
        const today = todayISO();
        const seasons = series.listSeasons(data.seasons);
        // `episode_run_time` seul. Le dernier épisode diffusé est le plus
        // souvent un final, plus long que les autres : 80 minutes pour une
        // série qui en fait 53. Mieux vaut pas de durée qu'une durée fausse ;
        // la fiche d'une saison, elle, la calcule sur tous ses épisodes.
        const runtimes = Array.isArray(data.episode_run_time) ?
          (data.episode_run_time as unknown[])
              .filter((v): v is number => typeof v === 'number') : [];

        const aggregate = data.aggregate_credits as
          {cast?: unknown} | undefined;
        const cast = Array.isArray(aggregate?.cast) ?
          (aggregate?.cast as Record<string, unknown>[]).slice(0, 15)
              .map((member) => {
                const roles = Array.isArray(member.roles) ?
                  member.roles as {character?: unknown}[] : [];
                return {
                  id: typeof member.id === 'number' ? member.id : null,
                  name: typeof member.name === 'string' ? member.name : '',
                  character: roleName(roles[0]?.character),
                  profile_path: typeof member.profile_path === 'string' ?
                    member.profile_path : null,
                };
              }) : [];

        const names = (raw: unknown) => Array.isArray(raw) ?
          (raw as {name?: unknown}[])
              .map((entry) => entry.name)
              .filter((name): name is string =>
                typeof name === 'string' && name.length > 0) : [];

        res.status(200).json({
          id: data.id,
          name: data.name ?? null,
          overview: data.overview ?? null,
          tagline: typeof data.tagline === 'string' && data.tagline ?
            data.tagline : null,
          poster_path: data.poster_path ?? null,
          backdrop_path: data.backdrop_path ?? null,
          vote_average: data.vote_average ?? null,
          vote_count: data.vote_count ?? null,
          first_air_date: data.first_air_date ?? null,
          status: data.status ?? null,
          genre_names: names(data.genres),
          genre_ids: series.normalizeTvGenres(data.genres),
          creators: names(data.created_by),
          networks: names(data.networks),
          episode_run_time: series.median(runtimes),
          seasons,
          aired_season_count: series.airedSeasonCount(seasons, today),
          trailer_key: trailerKeyFrom(data, ctx.language),
          credits: {cast},
          watch_providers_fr:
            providersFrom(data['watch/providers'], ctx.region),
          rent_providers: rentalsFrom(data['watch/providers'], ctx.region),
          offers_known: true,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getTvDetails failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * La fiche d'une saison : ses épisodes, leurs durées et leurs dates.
 */
export const getTvSeason = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const id = positiveInt(req.query.id);
        const season = positiveInt(req.query.season);
        if (id === null || season === null) {
          res.status(400).json({error: 'invalid_season'});
          return;
        }

        const data = await tmdbShared(
            `/tv/${id}/season/${season}`, {}, tmdb(req, res),
        );
        const summary = series.summarizeSeason(data.episodes, todayISO());
        const episodes = Array.isArray(data.episodes) ?
          (data.episodes as Record<string, unknown>[]).map((episode) => ({
            episode_number: episode.episode_number ?? null,
            name: typeof episode.name === 'string' ? episode.name : '',
            runtime: typeof episode.runtime === 'number' ?
              episode.runtime : null,
            air_date: typeof episode.air_date === 'string' &&
              episode.air_date ? episode.air_date : null,
          })) : [];

        res.status(200).json({
          tv_id: id,
          season_number: season,
          name: data.name ?? null,
          overview: typeof data.overview === 'string' && data.overview ?
            data.overview : null,
          poster_path: data.poster_path ?? null,
          air_date: data.air_date ?? null,
          vote_average: typeof data.vote_average === 'number' &&
            data.vote_average > 0 ? data.vote_average : null,
          episodes,
          episode_count: summary.episodes,
          episode_run_time: summary.episodeRuntime,
          aired_episodes: summary.airedEpisodes,
          next_air_date: summary.nextAirDate,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getTvSeason failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Rafraîchit ce que la watchlist doit savoir de ses saisons : la durée d'un
 * épisode, les plateformes, et surtout ce qui est déjà sorti.
 *
 * Une saison en cours de diffusion change de semaine en semaine : ce qui
 * était rangé au moment de l'ajout ne dit plus si l'épisode à lancer est
 * sorti. Ce point d'accès est le pendant de `enrichCandidates`, qui reste
 * réservé aux films parce que CinéMatch s'en sert.
 */
export const enrichSeasons = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = (req.body as Record<string, unknown> | undefined)?.seasons;
        const wanted = (Array.isArray(raw) ? raw : [])
            .map((entry) => ({
              tvId: positiveInt((entry as Record<string, unknown>)?.tvId),
              season: positiveInt((entry as Record<string, unknown>)?.season),
            }))
            .filter((entry): entry is {tvId: number; season: number} =>
              entry.tvId !== null && entry.season !== null);
        if (wanted.length === 0) {
          res.status(400).json({error: 'no_seasons'});
          return;
        }
        if (wanted.length > SEASONS_ENRICH_MAX) {
          res.status(400).json({
            error: 'too_many_seasons', max: SEASONS_ENRICH_MAX,
          });
          return;
        }

        const ctx = tmdb(req, res);
        const settled = await Promise.allSettled(
            wanted.map((entry) => seasonFields(entry.tvId, entry.season, ctx)),
        );
        // L'app a sa réponse même si le rangement échoue.
        await storeSeasonFacts(uid, settled.flatMap((result, index) =>
          result.status === 'fulfilled' ?
            [{...wanted[index], fields: result.value}] : [],
        )).catch((error) => logger.warn('season facts not stored', {error}));
        const seasons = settled.flatMap((result, index) => {
          if (result.status !== 'fulfilled') return [];
          const fields = result.value;
          return [{
            tv_id: wanted[index].tvId,
            season: wanted[index].season,
            episodes: fields.episodes,
            episode_runtime: fields.episodeRuntime,
            aired_episodes: fields.airedEpisodes,
            next_air_date: fields.nextAirDate,
            provider_ids: fields.providerIds,
            trailer_key: fields.trailerKey,
          }];
        });
        res.status(200).json({seasons});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('enrichSeasons failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Pose l'épisode à lancer d'une saison de la watchlist.
 *
 * Ce n'est pas un état : la saison reste « à voir » tant qu'elle n'est pas
 * vue. Le champ dit seulement quoi lancer ce soir. Il n'existe que dans la
 * watchlist ; marquer la saison vue passe par `setMediaStatus`, qui le perd
 * en la rangeant en galerie.
 */
export const setNextEpisode = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 20},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const parsed = series.parseSeasonEntryId(body.itemId);
        const next = positiveInt(body.nextEpisode);
        if (!parsed || next === null) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }

        const ref = getAdmin().firestore().collection('users').doc(uid)
            .collection('watchlist').doc(body.itemId as string);
        const snap = await ref.get();
        if (!snap.exists) {
          res.status(404).json({error: 'not_in_watchlist'});
          return;
        }
        // TMDB complète souvent une saison après coup : avant de refuser, on
        // la relit. Un épisode pas encore sorti à l'écriture se relit aussi,
        // et une panne n'empêche alors pas d'avancer.
        let episodes = snap.get('episodes');
        const isBeyond = typeof episodes === 'number' && episodes > 0 &&
          next > episodes;
        const aired = snap.get('airedEpisodes');
        if (isBeyond || (typeof aired === 'number' && next > aired)) {
          try {
            const fields = await seasonFields(
                parsed.tvId, parsed.season, tmdb(req, res));
            await storeSeasonFacts(uid, [{...parsed, fields}]);
            if (fields.episodes > 0) episodes = fields.episodes;
          } catch (error) {
            if (isBeyond) throw error;
            logger.warn('setNextEpisode kept old facts', {error});
          }
        }
        if (typeof episodes === 'number' && episodes > 0 && next > episodes) {
          res.status(400).json({error: 'episode_out_of_range', episodes});
          return;
        }

        const now = Timestamp.now();
        await ref.set({
          nextEpisode: next,
          nextEpisodeAt: now,
          // Avancer dans une saison, c'est la regarder : ses 90 jours
          // repartent.
          expiresAt: watchlistExpiry.deadlineFor({mediaType: 'tv'}, now),
        }, {merge: true});
        res.status(200).json({ok: true});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('setNextEpisode failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Le plancher de votes d'une couverture de genre : une note ne veut rien dire
 * sans le nombre de gens qui l'ont donnée.
 */
const GENRE_COVER_MIN_VOTES = 2000;

/**
 * L'affiche qui illustre chaque genre dans « Parcourir ».
 *
 * L'app la choisissait elle-même, en demandant la liste populaire de chacun
 * des dix-neuf genres : dix-neuf requêtes pour dix-neuf images. Ici, TMDB
 * n'est relu qu'une fois par instance et par six heures, pour tout le monde.
 *
 * La mieux notée des affiches que beaucoup de gens ont vues ; à défaut, la
 * plus votée. Un film n'illustre qu'un genre. Une liste qui échoue fait
 * échouer l'appel : l'app garde la réponse une semaine, et garderait le trou.
 * @param {object[]} genres Les genres de TMDB.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Record<string, string>>} Chemin d'affiche par genre.
 */
async function genreCovers(
    genres: {id?: unknown}[], ctx: TMDBContext,
): Promise<Record<string, string>> {
  const ids = genres.map((genre) => genre.id)
      .filter((id): id is number => typeof id === 'number');
  // La même requête, à la lettre, que la page 1 de `getPopularMovies` : les
  // deux partagent leur entrée de cache.
  const lists = await Promise.all(ids.map((id) =>
    tmdbShared('/discover/movie', {
      page: '1',
      sort_by: 'popularity.desc',
      include_adult: 'false',
      include_video: 'false',
      with_genres: String(id),
    }, ctx)));

  const used = new Set<number>();
  const covers: Record<string, string> = {};
  ids.forEach((id, index) => {
    const rows = lists[index].results;
    const available = (Array.isArray(rows) ? rows as DiscoverRow[] : [])
        .filter((row) => row.poster_path && !used.has(row.id));
    const known = available.filter((row) =>
      (row.vote_count ?? 0) >= GENRE_COVER_MIN_VOTES);
    const pool = known.length > 0 ? known : available;
    const value = (row: DiscoverRow): number =>
      (known.length > 0 ? row.vote_average : row.vote_count) ?? 0;
    const [best] = [...pool].sort((a, b) => value(b) - value(a));
    if (!best?.poster_path) return;
    used.add(best.id);
    covers[String(id)] = best.poster_path;
  });
  return covers;
}

export const getMovieGenres = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        if (!await passesAppCheck(req, res)) return;

        const ctx = tmdb(req, res);
        const data = await tmdbShared('/genre/movie/list', {}, ctx);

        const genres = Array.isArray(data.genres) ? data.genres : [];
        // Les couvertures ne partent que sur demande : le répertoire des
        // genres sert partout, elles ne servent qu'à « Parcourir ».
        if (req.query.covers === '1') {
          res.status(200).json({
            genres, covers: await genreCovers(genres as {id?: unknown}[], ctx),
          });
          return;
        }
        res.status(200).json({genres});
      } catch (error) {
        if (sendTMDBError(error, res)) {
          return;
        }
        logger.error('getMovieGenres failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

export const getMovieProviders = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        if (!await passesAppCheck(req, res)) return;

        const ctx = tmdb(req, res);
        const data = await tmdbShared('/watch/providers/movie', {
          watch_region: ctx.region,
        }, ctx);

        const providers = Array.isArray(data.results) ? data.results : [];
        res.status(200).json({results: providers});
      } catch (error) {
        if (sendTMDBError(error, res)) {
          return;
        }
        logger.error('getMovieProviders failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

type MediaStatus = 'toWatch' | 'seen' | 'none';

interface MediaItemPayload {
  id: string;
  tmdbId: number;
  mediaType: string;
  title: string;
  posterPath?: string;
  overview?: string;
  voteAverage?: number;
  /** Renseignés depuis la fiche film, qui seule les connaît. Alimentent les
   * badges « Signature » et « L'Intégrale » ; absents ailleurs, sans
   * gravité. */
  director?: string;
  collectionId?: number;
  collectionTotal?: number;
  genreIds: number[];
  releaseDate?: string;
  /** L'épisode à lancer, pour une saison mise dans la file depuis la liste de
   * ses épisodes. Ignoré partout ailleurs. */
  nextEpisode?: number;
}

/** Longueurs maximales des textes d'un film reçus du client. */
const MEDIA_TITLE_MAX = 300;
const MEDIA_OVERVIEW_MAX = 3000;
const MEDIA_DIRECTOR_MAX = 200;
/** Un chemin d'affiche TMDB : `/kqjL17yufvn9OVLyXYpvtyrFfak.jpg`. */
const POSTER_PATH_PATTERN = /^\/[A-Za-z0-9._-]{1,100}$/;
/** `movie-603`, `tv-1399`, `tv-1399-s2`. */
const MEDIA_ID_PATTERN = /^(movie|tv)-(\d{1,9})(-s\d{1,3})?$/;

/**
 * Un film ou une saison tel que le client l'envoie, vérifié et borné.
 *
 * Le serveur recopie ces champs dans la galerie, la watchlist, et jusque
 * dans la boîte de suggestions de quelqu'un d'autre : sans ce contrôle, un
 * client modifié pouvait y écrire un titre ou un synopsis de son choix, de
 * n'importe quelle longueur, sous un identifiant sans rapport avec le film.
 * L'identifiant doit désormais correspondre au numéro TMDB, les textes sont
 * tronqués, l'affiche doit être un chemin TMDB. L'app envoie déjà tout cela
 * sous cette forme : rien ne change pour elle.
 * @param {unknown} raw L'objet reçu.
 * @return {?MediaItemPayload} L'objet nettoyé, ou null s'il est invalide.
 */
function sanitizeMediaItem(raw: unknown): MediaItemPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id : '';
  const match = MEDIA_ID_PATTERN.exec(id);
  const tmdbId = Number(item.tmdbId);
  if (!match || !Number.isInteger(tmdbId) || tmdbId <= 0 ||
    Number(match[2]) !== tmdbId || item.mediaType !== match[1]) {
    return null;
  }
  // Une saison n'existe que pour une série.
  if (match[1] === 'movie' && match[3]) return null;
  const title = typeof item.title === 'string' ?
    item.title.trim().slice(0, MEDIA_TITLE_MAX) : '';
  if (!title) return null;
  const text = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value.length > 0 ?
      value.slice(0, max) : undefined;
  const finite = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const posterPath = typeof item.posterPath === 'string' &&
    POSTER_PATH_PATTERN.test(item.posterPath) ? item.posterPath : undefined;
  const releaseDate = typeof item.releaseDate === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(item.releaseDate) ?
    item.releaseDate : undefined;
  const genreIds = Array.isArray(item.genreIds) ?
    item.genreIds.filter((g): g is number =>
      Number.isInteger(g) && (g as number) > 0).slice(0, 20) : [];
  const out: MediaItemPayload & {
    voteCount?: number | null; originalLanguage?: string | null;
  } = {
    id, tmdbId, mediaType: match[1], title, genreIds,
  };
  if (posterPath) out.posterPath = posterPath;
  const overview = text(item.overview, MEDIA_OVERVIEW_MAX);
  if (overview) out.overview = overview;
  const voteAverage = finite(item.voteAverage);
  if (voteAverage !== undefined) out.voteAverage = voteAverage;
  if (releaseDate) out.releaseDate = releaseDate;
  const director = text(item.director, MEDIA_DIRECTOR_MAX);
  if (director) out.director = director;
  const collectionId = positiveInt(item.collectionId);
  if (collectionId !== null) out.collectionId = collectionId;
  const collectionTotal = positiveInt(item.collectionTotal);
  if (collectionTotal !== null && collectionTotal <= 200) {
    out.collectionTotal = collectionTotal;
  }
  const nextEpisode = positiveInt(item.nextEpisode);
  if (nextEpisode !== null) out.nextEpisode = nextEpisode;
  const voteCount = finite(item.voteCount);
  if (voteCount !== undefined) out.voteCount = voteCount;
  if (typeof item.originalLanguage === 'string' &&
    /^[a-z]{2,3}$/.test(item.originalLanguage)) {
    out.originalLanguage = item.originalLanguage;
  }
  return out;
}

/**
 * Les champs communs d'une entrée de galerie ou de watchlist, tirés d'un
 * film déjà nettoyé.
 * @param {MediaItemPayload} item Le film, passé par `sanitizeMediaItem`.
 * @param {Timestamp} now Date d'ajout.
 * @return {Object} Les champs à écrire.
 */
function mediaEntryFields(item: MediaItemPayload, now: Timestamp) {
  return {
    id: item.id,
    tmdbId: item.tmdbId,
    mediaType: item.mediaType,
    title: item.title,
    posterPath: item.posterPath ?? null,
    overview: item.overview ?? null,
    voteAverage: item.voteAverage ?? null,
    director: item.director ?? null,
    collectionId: item.collectionId ?? null,
    collectionTotal: item.collectionTotal ?? null,
    genreIds: item.genreIds ?? [],
    releaseDate: item.releaseDate ?? null,
    addedAt: now,
  };
}

/** Au-delà, ce n'est plus un compte, c'est une faute de frappe. */
const VIEW_COUNT_MAX = 99;

/**
 * Le nombre de fois où un film de la galerie a été vu. L'entrée n'a pas de
 * champ tant qu'il n'a été vu qu'une fois.
 * @param {unknown} raw Le champ `viewCount`.
 * @return {number} Une fois au moins.
 */
function viewCountOf(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 1 ?
    Math.min(raw, VIEW_COUNT_MAX) : 1;
}

/**
 * Le compte de vues d'une entrée qu'on réécrit.
 * @param {?DocumentSnapshot} snap L'entrée d'avant, si on l'a lue.
 * @return {Object} Les champs à recopier.
 */
function keptViews(snap: DocumentSnapshot | null | undefined) {
  const viewCount = viewCountOf(snap?.get('viewCount'));
  const lastSeenAt = snap?.get('lastSeenAt');
  return {
    ...(viewCount > 1 ? {viewCount} : {}),
    ...(lastSeenAt instanceof Timestamp ? {lastSeenAt} : {}),
  };
}

/**
 * Ce qu'une entrée de galerie gagne quand on revoit son film. Sa date
 * d'ajout ne bouge pas : la galerie se range par première fois.
 * @param {unknown} viewCount Le compte d'avant.
 * @param {Timestamp} now L'instant du geste.
 * @return {Object} Les champs à écrire.
 */
function seenAgain(viewCount: unknown, now: Timestamp) {
  return {
    viewCount: Math.min(viewCountOf(viewCount) + 1, VIEW_COUNT_MAX),
    lastSeenAt: now,
  };
}

/**
 * « Revoir » : le film entre en watchlist et reste en galerie, avec son avis
 * et son compte. `rewatch` marque l'entrée : la voir l'enlève de la
 * watchlist et ajoute une fois, la retirer ne touche pas à la galerie.
 *
 * Les gestes sur une telle entrée se décident dans une transaction : deux
 * appuis sur « Je l'ai vu » ne comptent qu'une fois, le second ne trouve plus
 * rien à voir.
 * @param {DocumentReference} userRef Le compte.
 * @param {MediaItemPayload} item Le film, nettoyé.
 * @param {MediaStatus} status Le geste.
 * @param {Object} options Ce que l'app demande de plus.
 * @param {boolean} options.rewatch Vrai pour « Revoir ».
 * @param {boolean} options.everywhere Vrai pour retirer aussi de la galerie.
 * @param {Object} options.season Les champs d'une saison, vides pour un film.
 * @return {Promise<boolean>} Faux si le geste suit le chemin ordinaire.
 */
async function handleRewatch(
    userRef: DocumentReference, item: MediaItemPayload, status: MediaStatus,
    options: {
      rewatch: boolean; everywhere: boolean; season: Record<string, unknown>;
    },
): Promise<boolean> {
  const galleryRef = userRef.collection('gallery').doc(item.id);
  const watchlistRef = userRef.collection('watchlist').doc(item.id);
  return userRef.firestore.runTransaction(async (tx) => {
    const [seen, queued] = await Promise.all([
      tx.get(galleryRef), tx.get(watchlistRef),
    ]);
    if (!seen.exists) return false;
    const now = Timestamp.now();
    if (status === 'toWatch') {
      if (!options.rewatch) return false;
      // Redemander ne rajeunit rien : le délai se prolonge par `renew`.
      if (!queued.exists) {
        tx.set(watchlistRef, {
          ...mediaEntryFields(item, now), ...options.season, rewatch: true,
          expiresAt: watchlistExpiry.deadlineFor(item, now),
        });
      }
      return true;
    }
    if (queued.get('rewatch') !== true) return false;
    if (status === 'none' && options.everywhere) return false;
    const kept = watchlistUndo.keep(userRef, queued, status, seen, now);
    tx.set(kept.ref, kept.data);
    tx.delete(watchlistRef);
    if (status === 'seen') {
      tx.update(galleryRef, seenAgain(seen.get('viewCount'), now));
    }
    return true;
  });
}

/** Ce qu'un geste sur la bibliothèque répond à l'app. */
interface EntryReply {
  code: number;
  reply: Record<string, unknown>;
}

/**
 * Range un titre : à voir, vu, ou nulle part. C'est le corps de
 * `setMediaStatus`, que `setLibraryEntries` reprend pour chaque titre d'une
 * sélection.
 * @param {string} uid Le compte.
 * @param {Record<string, unknown>} body La demande de l'app.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<EntryReply>} La réponse.
 */
async function applyMediaStatus(
    uid: string, body: Record<string, unknown>, ctx: TMDBContext,
): Promise<EntryReply> {
  const status = body.status as MediaStatus | undefined;
  const item = sanitizeMediaItem(body.item);

  if (!status || !['toWatch', 'seen', 'none'].includes(status)) {
    return {code: 400, reply: {error: 'invalid_status'}};
  }
  if (!item) {
    return {code: 400, reply: {error: 'invalid_item'}};
  }

  // « Annuler » : le titre revient tel qu'il était, avec son ami, sa
  // vidéo et son épisode. Sans rien à rendre, il se rajoute par le
  // chemin habituel.
  const isUndo = status === 'toWatch' && body.restore === true;
  if (isUndo && await watchlistUndo.restore(
      getAdmin().firestore().collection('users').doc(uid), item.id)) {
    return {code: 200, reply: {ok: true}};
  }

  // « Garder 90 jours de plus » ne touche qu'à l'échéance : réécrire
  // l'entrée perdrait sa date d'ajout, ses recommandeurs et ses vidéos.
  // Une entrée qui vient de partir se recrée par le chemin habituel ;
  // un film à revoir aussi, lui qui est toujours dans la galerie.
  if (status === 'toWatch' && body.renew === true) {
    const kept = await watchlistExpiry.renew(
        getAdmin().firestore().collection('users').doc(uid), item.id);
    const lapsedRewatch = kept === 'seen' && body.rewatch === true;
    if (kept !== 'gone' && !lapsedRewatch) {
      return {code: 200, reply: {ok: true, alreadySeen: kept === 'seen'}};
    }
  }

  // Une série se range saison par saison, jamais entière : `tv-1399`
  // seul est refusé, `tv-1399-s2` est accepté. Les champs de la saison
  // viennent de TMDB, pas du client.
  let seasonExtras: Record<string, unknown> = {};
  if (item.mediaType === 'tv') {
    const parsed = series.parseSeasonEntryId(item.id);
    if (!parsed || parsed.tvId !== item.tmdbId) {
      return {code: 400, reply: {error: 'invalid_season'}};
    }
    const fields = status === 'none' ? null :
        await seasonFields(parsed.tvId, parsed.season, ctx)
            .catch(() => null);
    seasonExtras = seasonDocFields(parsed.season, fields, item);
    const next = positiveInt(item.nextEpisode);
    const episodes = fields?.episodes ?? 0;
    if (status === 'toWatch' && next !== null &&
        (episodes === 0 || next <= episodes)) {
      seasonExtras.nextEpisode = next;
    }
  } else if (item.mediaType !== 'movie') {
    return {code: 400, reply: {error: 'invalid_media_type'}};
  }

  const a = getAdmin();
  const db = a.firestore();
  const userRef = db.collection('users').doc(uid);
  const watchlistRef = userRef.collection('watchlist').doc(item.id);
  const galleryRef = userRef.collection('gallery').doc(item.id);

  // L'écriture remplace le document : on relit d'abord ce que la
  // Galerie sait déjà (coup de cœur, « pas aimé », pays d'origine
  // enrichi, recommandeurs) pour ne pas l'effacer quand le film reste
  // vu. La watchlist aussi : ses recommandeurs suivent le film en
  // galerie, pour que la notification N3 parte maintenant et qu'un
  // coup de cœur posé plus tard sache encore à qui la dire.
  const [previousSnap, queuedSnap] = await Promise.all([
    galleryRef.get(), watchlistRef.get(),
  ]);

  // Une saison vue ne repart pas « à voir » : l'écriture l'ôterait de
  // la galerie avec son cœur et sa date. « Revoir » l'y laisse.
  if (item.mediaType === 'tv' && status === 'toWatch' && !isUndo &&
      body.rewatch !== true && previousSnap.exists) {
    return {code: 200, reply: {ok: true, alreadySeen: true}};
  }

  const previousLovedAt = previousSnap.get('lovedAt');
  const previousDislikedAt = previousSnap.get('dislikedAt');
  const previousOrigin = previousSnap.get('originCountry');
  // Ranger le film répond aux recommandations qui l'attendaient.
  const pending = status === 'none' ? [] :
      await pendingSuggestions.find(userRef, [item.id]);
  const recommendedBy = mergeRecommenders(
      previousSnap.get('recommendedBy'),
      queuedSnap.get('recommendedBy'),
      pending.map((row) => row.recommender),
  );

  // L'abandon : retirer de la file une saison commencée. Rien n'en
  // reste dans la bibliothèque — on l'a décidé, un abandon n'est pas un
  // souvenir — mais le moteur des séries s'en souvient comme d'un « pas
  // pour moi ». Reprendre la série plus tard efface le signal. L'app
  // pose la question, et `stopped: false` veut dire « je la retire
  // seulement ». Une version qui ne la pose pas n'envoie rien.
  const abandonsRef = userRef.collection('taste').doc('seriesAbandons');
  let abandoned = false;
  if (item.mediaType === 'tv' && status === 'none' &&
      body.stopped !== false && !previousSnap.exists) {
    const next = queuedSnap.get('nextEpisode');
    abandoned = typeof next === 'number' && next >= 2;
  }

  if (await handleRewatch(userRef, item, status, {
    rewatch: body.rewatch === true,
    everywhere: body.everywhere === true,
    season: seasonExtras,
  })) {
    return {code: 200, reply: {ok: true}};
  }

  const batch = db.batch();
  if (abandoned) {
    batch.set(abandonsRef, {
      [String(item.tmdbId)]: Timestamp.now(),
    }, {merge: true});
  } else if (item.mediaType === 'tv' && status !== 'none') {
    batch.set(abandonsRef, {
      [String(item.tmdbId)]: FieldValue.delete(),
    }, {merge: true});
  }
  batch.delete(watchlistRef);
  batch.delete(galleryRef);
  pendingSuggestions.settle(batch, userRef, pending);

  const now = Timestamp.now();
  if (status !== 'toWatch' && queuedSnap.exists) {
    const kept = watchlistUndo.keep(
        userRef, queuedSnap, status, previousSnap, now);
    batch.set(kept.ref, kept.data);
  }
  const data = {
    ...mediaEntryFields(item, now),
    ...seasonExtras,
  };

  if (status === 'toWatch') {
    // Le coup de cœur ne suit pas : il ne vit que sur un film de la
    // Galerie, et « à voir » contredit « vu et adoré ». Choix assumé,
    // le même que dans recordSwipes.
    batch.set(watchlistRef, {
      ...data, expiresAt: watchlistExpiry.deadlineFor(item, now),
      ...(recommendedBy.length > 0 ? {recommendedBy} : {}),
    });
    // Le garder pour plus tard contredit « Ne plus me le proposer ».
    batch.delete(userRef.collection(REFUSED_FOREVER).doc(
        `${item.mediaType === 'tv' ? 'series' : 'film'}_${item.tmdbId}`));
  } else if (status === 'seen') {
    batch.set(galleryRef, {
      ...data,
      ...(previousLovedAt instanceof Timestamp ?
          {lovedAt: previousLovedAt} : {}),
      ...(previousDislikedAt instanceof Timestamp ?
          {dislikedAt: previousDislikedAt} : {}),
      ...(Array.isArray(previousOrigin) ?
          {originCountry: previousOrigin} : {}),
      ...keptViews(previousSnap),
      ...(recommendedBy.length > 0 ? {recommendedBy} : {}),
    });
  }

  await batch.commit();

  // N3, à l'entrée en galerie seulement : reclasser un film déjà vu
  // n'apprend rien de neuf à ceux qui l'avaient recommandé.
  if (status === 'seen' && !previousSnap.exists &&
      recommendedBy.length > 0) {
    await notifyRecommenders(db, uid, item, recommendedBy, false);
  }
  if (status === 'toWatch') await notifyAllAccepted(db, uid, pending);

  return {code: 200, reply: {ok: true}};
}

export const setMediaStatus = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const {code, reply} = await applyMediaStatus(
            uid, (req.body ?? {}) as Record<string, unknown>, tmdb(req, res));
        res.status(code).json(reply);
      } catch (error) {
        logger.error('setMediaStatus failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Ce que quelqu'un pense d'un film qu'il a vu. */
type Opinion = 'loved' | 'disliked' | 'none';

/**
 * L'avis demandé. `loved` est la forme des versions qui ne connaissent que
 * le cœur : le retirer n'y touche pas à « pas aimé ».
 * @param {Record<string, unknown>} body La demande de l'app.
 * @return {Opinion | 'unloved' | null} L'avis, null s'il est illisible.
 */
function requestedOpinion(
    body: Record<string, unknown>,
): Opinion | 'unloved' | null {
  if (body.opinion === 'loved' || body.opinion === 'disliked' ||
    body.opinion === 'none') return body.opinion;
  if (typeof body.loved !== 'boolean') return null;
  return body.loved ? 'loved' : 'unloved';
}

/**
 * Pose, change ou retire l'avis sur un titre de la Galerie.
 *
 * Trois valeurs, jamais une note : l'app a déjà refusé deux fois l'échelle
 * d'étoiles, et ce point d'entrée n'en rouvre pas la porte. Il n'opère que
 * sur un film déjà vu : l'app n'a aucun chemin pour le demander ailleurs.
 *
 * Le cœur et « pas aimé » se contredisent : le geste le plus récent gagne.
 * Redire le même avis ne rajeunit pas sa date.
 * @param {string} uid Le compte.
 * @param {Record<string, unknown>} body La demande de l'app.
 * @return {Promise<EntryReply>} La réponse.
 */
async function applyOpinion(
    uid: string, body: Record<string, unknown>,
): Promise<EntryReply> {
  const itemId = typeof body.itemId === 'string' ? body.itemId : '';
  const opinion = requestedOpinion(body);
  if (!itemId || itemId.includes('/') || !opinion) {
    return {code: 400, reply: {error: 'invalid_request'}};
  }

  const db = getAdmin().firestore();
  const galleryRef = db.collection('users').doc(uid)
      .collection('gallery').doc(itemId);
  const snap = await galleryRef.get();
  if (!snap.exists) return {code: 404, reply: {error: 'not_in_gallery'}};

  const now = Timestamp.now();
  const wasLoved = snap.get('lovedAt') instanceof Timestamp;
  if (opinion === 'loved') {
    if (!wasLoved) {
      await galleryRef.update({lovedAt: now, dislikedAt: FieldValue.delete()});
      // N3, variante « adoré », pour qui avait recommandé le film.
      const title = snap.get('title');
      const tmdbId = snap.get('tmdbId');
      const mediaType = snap.get('mediaType');
      if (typeof title === 'string' && typeof tmdbId === 'number' &&
        typeof mediaType === 'string') {
        await notifyRecommenders(db, uid, {
          id: itemId, mediaType, tmdbId, title,
          posterPath: snap.get('posterPath') ?? null,
          releaseDate: snap.get('releaseDate') ?? null,
        }, snap.get('recommendedBy'), true);
      }
    }
  } else if (opinion === 'disliked') {
    if (wasLoved || !(snap.get('dislikedAt') instanceof Timestamp)) {
      await galleryRef.update({dislikedAt: now, lovedAt: FieldValue.delete()});
    }
  } else {
    await galleryRef.update({
      lovedAt: FieldValue.delete(),
      ...(opinion === 'none' ? {dislikedAt: FieldValue.delete()} : {}),
    });
  }
  return {code: 200, reply: {ok: true}};
}

/** Pose ou retire l'avis sur un titre de la Galerie. Voir `applyOpinion`. */
export const setGalleryLove = onRequest(
    {invoker: 'public', timeoutSeconds: 20},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const {code, reply} = await applyOpinion(
            uid, (req.body ?? {}) as Record<string, unknown>);
        res.status(code).json(reply);
      } catch (error) {
        logger.error('setGalleryLove failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Titres acceptés dans une même demande. L'app découpe au-delà. */
const LIBRARY_ENTRIES_MAX = 100;
/** Titres écrits à la fois. */
const LIBRARY_ENTRIES_CONCURRENCY = 10;

/**
 * Applique un geste à toute une sélection de la watchlist ou de la galerie.
 *
 * Chaque entrée a la forme d'une demande à `setMediaStatus` (`status`) ou à
 * `setGalleryLove` (`opinion`). La réponse nomme les titres qui n'ont pas pu
 * être écrits : l'app les garde sélectionnés, et le reste est fait.
 */
export const setLibraryEntries = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 120},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw: unknown = req.body?.entries;
        if (!Array.isArray(raw) || raw.length === 0 ||
          raw.length > LIBRARY_ENTRIES_MAX ||
          raw.some((entry) => typeof entry !== 'object' || entry === null)) {
          res.status(400).json({error: 'invalid_entries'});
          return;
        }
        const entries = raw as Record<string, unknown>[];
        const idOf = (entry: Record<string, unknown>) =>
          entry.itemId ?? (entry.item as {id?: unknown} | undefined)?.id;

        const ctx = tmdb(req, res);
        const done = await mapWithConcurrency(
            entries, LIBRARY_ENTRIES_CONCURRENCY, async (entry) => {
              try {
                const {code} = entry.status === undefined ?
                  await applyOpinion(uid, entry) :
                  await applyMediaStatus(uid, entry, ctx);
                return code < 300;
              } catch (error) {
                logger.warn('setLibraryEntries: entry failed', {error});
                return false;
              }
            });
        res.status(200).json({
          failed: entries.filter((_, index) => !done[index]).map(idOf),
        });
      } catch (error) {
        logger.error('setLibraryEntries failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Pose le nombre de fois où un film de la galerie a été vu.
 *
 * L'app envoie le compte voulu, pas « un de plus » : une requête rejouée
 * après une coupure ne compte pas deux fois.
 */
export const setViewCount = onRequest(
    {invoker: 'public', timeoutSeconds: 20},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const itemId = typeof body.itemId === 'string' ? body.itemId : '';
        const count = body.count;
        if (!/^(movie-\d+|tv-\d+-s\d+)$/.test(itemId) ||
          typeof count !== 'number' ||
          !Number.isInteger(count) || count < 1 || count > VIEW_COUNT_MAX) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }

        const db = getAdmin().firestore();
        const galleryRef = db.collection('users').doc(uid)
            .collection('gallery').doc(itemId);
        const found = await db.runTransaction(async (tx) => {
          const snap = await tx.get(galleryRef);
          if (!snap.exists) return false;
          tx.update(galleryRef, {
            viewCount: count > 1 ? count : FieldValue.delete(),
            ...(count > viewCountOf(snap.get('viewCount')) ?
              {lastSeenAt: Timestamp.now()} : {}),
          });
          return true;
        });
        if (!found) {
          res.status(404).json({error: 'not_in_gallery'});
          return;
        }
        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('setViewCount failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Les quatre réponses de la notification du lendemain (N5). */
const FILM_VERDICTS = ['loved', 'liked', 'disliked', 'notWatched'] as const;

/**
 * L'avis sur un film regardé la veille, donné depuis la notification N5 ou
 * la fiche du film.
 *
 * Les trois avis rangent le film en galerie, comme `setMediaStatus` « vu » :
 * il compte comme vu partout (propositions, « Films vus », « Genres variés »).
 * « Pas aimé » pose `dislikedAt`, que les lecteurs de goût écartent : un
 * film vu et pas aimé ne doit ni tirer le profil vers lui, ni servir de
 * graine, ni passer pour un coup de cœur. « Pas regardé » ne touche à rien.
 */
export const setFilmVerdict = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const verdict = oneOf(req.body?.verdict, FILM_VERDICTS);
        if (!verdict) {
          res.status(400).json({error: 'invalid_verdict'});
          return;
        }
        const item = sanitizeMediaItem(req.body?.item);
        if (!item) {
          res.status(400).json({error: 'invalid_item'});
          return;
        }
        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        // Une série lancée depuis CinéMatch a aussi son avis du lendemain
        // (lot 1, 16 novembre 2026). Il va au journal des soirées de séries,
        // qui apprend ainsi lesquelles ont tenu ; la galerie, elle, se range
        // saison par saison, par un autre chemin, et n'est pas touchée.
        if (item.mediaType === 'tv') {
          await journalFilmVerdict(userRef, item.tmdbId, verdict, 'series');
          res.status(200).json({ok: true});
          return;
        }
        if (item.mediaType !== 'movie') {
          res.status(400).json({error: 'invalid_media_type'});
          return;
        }
        // « Pas regardé » ne touche pas la galerie, mais il dit quelque chose
        // de la soirée : le film lancé n'a pas tenu jusqu'au soir.
        await journalFilmVerdict(userRef, item.tmdbId, verdict);
        if (verdict === 'notWatched') {
          res.status(200).json({ok: true});
          return;
        }

        const galleryRef = userRef.collection('gallery').doc(item.id);
        const watchlistRef = userRef.collection('watchlist').doc(item.id);
        const pending = await pendingSuggestions.find(userRef, [item.id]);

        const outcome = await db.runTransaction(async (tx) => {
          const [gallerySnap, watchlistSnap] = await Promise.all([
            tx.get(galleryRef),
            tx.get(watchlistRef),
          ]);
          const now = Timestamp.now();
          const lovedAt = gallerySnap.get('lovedAt');
          const dislikedAt = gallerySnap.get('dislikedAt');
          const wasLoved = lovedAt instanceof Timestamp;
          // Les recommandeurs de la watchlist suivent le film en galerie,
          // pour la notification N3 et pour un cœur posé plus tard.
          const recommendedBy = mergeRecommenders(
              gallerySnap.get('recommendedBy'),
              watchlistSnap.get('recommendedBy'),
              pending.map((row) => row.recommender),
          );
          pendingSuggestions.settle(tx, userRef, pending);
          // Redire le même avis ne rajeunit pas sa date.
          const keptLoved = wasLoved ? lovedAt : now;
          const keptDisliked = dislikedAt instanceof Timestamp ?
            dislikedAt : now;

          if (watchlistSnap.exists) tx.delete(watchlistRef);
          if (gallerySnap.exists) {
            tx.update(galleryRef, {
              lovedAt: verdict === 'loved' ? keptLoved : FieldValue.delete(),
              dislikedAt: verdict === 'disliked' ?
                keptDisliked : FieldValue.delete(),
              // L'avis du lendemain sur un film à revoir dit qu'il l'a été.
              ...(watchlistSnap.get('rewatch') === true ?
                seenAgain(gallerySnap.get('viewCount'), now) : {}),
              ...(recommendedBy.length > 0 ? {recommendedBy} : {}),
            });
          } else {
            tx.set(galleryRef, {
              ...mediaEntryFields(item, now),
              ...(verdict === 'loved' ? {lovedAt: now} : {}),
              ...(verdict === 'disliked' ? {dislikedAt: now} : {}),
              ...(recommendedBy.length > 0 ? {recommendedBy} : {}),
            });
          }
          return {entered: !gallerySnap.exists, wasLoved, recommendedBy};
        });

        // N3 : à l'entrée en galerie, ou quand l'avis devient « adoré ».
        const loved = verdict === 'loved';
        if (outcome.recommendedBy.length > 0 &&
          (outcome.entered || (loved && !outcome.wasLoved))) {
          await notifyRecommenders(
              db, uid, item, outcome.recommendedBy, loved,
          );
        }

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('setFilmVerdict failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Les libellés et les fiches de films partagés
// ===========================================================================

/**
 * Les noms de genres affichés dans les « raisons » d'une recommandation.
 *
 * Ils ne viennent pas de TMDB — ils sont écrits ici parce que la raison se
 * compose côté serveur, sans second appel réseau. Ils suivent donc la langue
 * de la requête comme le reste, table par table.
 */
const GENRE_LABELS: Record<string, Record<number, string>> = {
  'en-US': {
    28: 'Action',
    12: 'Adventure',
    16: 'Animation',
    35: 'Comedy',
    80: 'Crime',
    99: 'Documentary',
    18: 'Drama',
    10751: 'Family',
    14: 'Fantasy',
    36: 'History',
    27: 'Horror',
    10402: 'Music',
    9648: 'Mystery',
    10749: 'Romance',
    878: 'Science fiction',
    10770: 'TV movie',
    53: 'Thriller',
    10752: 'War',
    37: 'Western',
  },
  'fr-FR': {
    28: 'Action',
    12: 'Aventure',
    16: 'Animation',
    35: 'Comédie',
    80: 'Policier',
    99: 'Documentaire',
    18: 'Drame',
    10751: 'Famille',
    14: 'Fantastique',
    36: 'Histoire',
    27: 'Horreur',
    10402: 'Musique',
    9648: 'Mystère',
    10749: 'Romance',
    878: 'Science-fiction',
    10770: 'Téléfilm',
    53: 'Thriller',
    10752: 'Guerre',
    37: 'Western',
  },
};

/** Les autres tags de « raison », qui ne dépendent d'aucun genre. */
const REASON_LABELS: Record<string, Record<string, string>> = {
  'en-US': {
    short: 'Under 1h35',
    long: '2h +',
    wellRated: 'Well rated',
    onYourPlatform: 'On your platform',
    fallback: 'CinéMatch pick',
    otherGenres: 'Other',
  },
  'fr-FR': {
    short: '< 1h35',
    long: '2h +',
    wellRated: 'Bien noté',
    onYourPlatform: 'Disponible sur ta plateforme',
    fallback: 'Sélection CinéMatch',
    otherGenres: 'Autres',
  },
};

const GENRE_HORROR = 27;

/** Films de la watchlist enrichis, au plus, par appel. */
const ENRICH_BATCH_MAX = 60;

interface DiscoverRow {
  id: number;
  /** Absent partout sauf là où films et séries se côtoient. Absent = film. */
  media_type?: 'movie' | 'tv';
  /** Saisons déjà sorties, pour une série uniquement. */
  season_count?: number;
  title?: string;
  overview?: string | null;
  poster_path?: string | null;
  vote_average?: number | null;
  vote_count?: number | null;
  popularity?: number | null;
  genre_ids?: number[];
  release_date?: string | null;
  origin_country?: string[];
}

interface EnrichedCandidate extends DiscoverRow {
  runtimeMinutes: number | null;
  belongsToCollection: boolean;
  castPopularities: number[];
  providerIds: number[];
  /** Où le louer ce soir : boutique, nom et logo. Vide : nulle part. */
  rentOffers?: Record<string, unknown>[];
  trailerKey: string | null;
  /** Classification française du film ('U', '10', '12', '16', '18'), à défaut
   * l'américaine. `null` quand TMDB n'en connaît aucune, ce qui est le cas le
   * plus fréquent : c'est pourquoi elle sert à EXCLURE et jamais à retenir. */
  certification?: string | null;
  /** La fiche CinéMatch, tirée du même appel de détail. */
  fiche?: fiche.Fiche;
}

/** Les sorties d'un film dans un pays, telles que `release_dates` les rend. */
interface ReleaseDatesByCountry {
  iso_3166_1?: string;
  release_dates?: {certification?: string}[];
}

/**
 * La classification d'âge d'un film, lue sur `release_dates`.
 *
 * La France d'abord, les États-Unis à défaut. TMDB renvoie plusieurs sorties
 * par pays (salle, vidéo, streaming) et toutes ne portent pas la mention : on
 * garde la première non vide.
 * @param {Record<string, unknown>} detail Fiche TMDB avec `release_dates`.
 * @return {string | null} La classification, ou null si aucune n'est connue.
 */
function certificationFrom(detail: Record<string, unknown>): string | null {
  const results = (detail.release_dates as {
    results?: ReleaseDatesByCountry[]
  } | undefined)?.results;
  if (!Array.isArray(results)) return null;
  for (const code of ['FR', 'US']) {
    const entry = results.find((r) => r.iso_3166_1 === code);
    for (const release of entry?.release_dates ?? []) {
      const value = (release.certification ?? '').trim();
      if (value) return value;
    }
  }
  return null;
}

/**
 * Fetch le détail TMDB (runtime, casting, collection, providers FR) pour un
 * candidat de la shortlist — une seule requête par film grâce à
 * append_to_response.
 * @param {DiscoverRow} row Ligne issue du pool /discover.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<EnrichedCandidate | null>} Candidat enrichi, ou null en
 *   cas d'échec (le film est alors simplement ignoré).
 */
async function enrichCandidate(
    row: DiscoverRow, ctx: TMDBContext,
): Promise<EnrichedCandidate | null> {
  try {
    const detail = await tmdbGET(`/movie/${row.id}`, {
      append_to_response:
        'credits,videos,watch/providers,keywords,release_dates',
      ...videoLanguages(ctx),
    }, ctx);

    const creditsCast = (detail.credits as {cast?: unknown} | undefined)?.cast;
    const cast: {popularity?: number}[] = Array.isArray(creditsCast) ?
      creditsCast as {popularity?: number}[] : [];
    const castPopularities = cast
        .slice(0, 5)
        .map((member) => member.popularity)
        .filter((p): p is number => typeof p === 'number');

    // Abonnement, gratuit ou avec publicité : Arte et TF1+ ne sont pas des
    // abonnements, et leurs films étaient écartés des plateformes choisies.
    const providerIds = includedOffersOf(
        detail['watch/providers'], ctx.region);
    const rentOffers = providersFrom(
        detail['watch/providers'], ctx.region, ['rent']);

    const certification = certificationFrom(detail);

    const trailerKey = trailerKeyFrom(detail, ctx.language);

    // Le pays d'origine n'existe que sur la fiche détaillée : les endpoints de
    // liste de TMDB ne le renvoient pas du tout. C'est donc ici, et nulle part
    // avant, qu'on peut le connaître — et c'est pourquoi la garantie d'origine
    // s'applique à la finalisation, sur des candidats déjà enrichis.
    const detailOrigins = Array.isArray(detail.origin_country) ?
      (detail.origin_country as unknown[])
          .filter((c): c is string => typeof c === 'string') : [];
    const productionCountries = Array.isArray(detail.production_countries) ?
      (detail.production_countries as {iso_3166_1?: unknown}[])
          .map((c) => c.iso_3166_1)
          .filter((c): c is string => typeof c === 'string') : [];
    const originCountry = detailOrigins.length > 0 ?
      detailOrigins : productionCountries;

    // Un film venu de la carte n'arrive qu'avec son identifiant : ce qui
    // s'affiche se lit alors sur la fiche, dans la langue de l'appel.
    const detailGenres = Array.isArray(detail.genres) ?
      (detail.genres as {id?: unknown}[])
          .map((g) => g.id)
          .filter((id): id is number => typeof id === 'number') : [];
    const text = (key: string): string | null =>
      typeof detail[key] === 'string' ? detail[key] as string : null;
    const num = (key: string): number | null =>
      typeof detail[key] === 'number' ? detail[key] as number : null;
    return {
      ...row,
      title: row.title ?? text('title') ?? undefined,
      overview: row.overview ?? text('overview'),
      poster_path: row.poster_path ?? text('poster_path'),
      release_date: row.release_date ?? text('release_date'),
      vote_average: row.vote_average ?? num('vote_average'),
      vote_count: row.vote_count ?? num('vote_count'),
      popularity: row.popularity ?? num('popularity'),
      genre_ids: row.genre_ids ?? detailGenres,
      origin_country: originCountry,
      runtimeMinutes:
        typeof detail.runtime === 'number' ? detail.runtime : null,
      belongsToCollection: detail.belongs_to_collection !== null &&
        detail.belongs_to_collection !== undefined,
      castPopularities,
      providerIds,
      rentOffers,
      trailerKey,
      certification,
      // Le même appel porte déjà l'équipe, les acteurs et les identifiants
      // des mots-clés : la fiche ne coûte rien de plus.
      fiche: fiche.ficheFromMovieDetail(detail),
    };
  } catch (error) {
    logger.warn('enrichCandidate failed, skipping', {id: row.id, error});
    return null;
  }
}

/** Au-delà, on classe sans les fiches de films qui ne sont pas revenues. */
const ENRICH_PATIENCE_MS = 1000;

/**
 * Enrichit plusieurs films à la fois, sans attendre les derniers.
 *
 * TMDB rend une fiche en 0,1 s, mais sur quatre-vingts il en traîne souvent
 * une ou deux, et toute la proposition les attendait (jusqu'à 4 s mesurées
 * le 6 décembre 2026, 10 s au pire). Passé `ENRICH_PATIENCE_MS`, on continue
 * dès que les trois quarts sont là ; un film absent est ignoré, comme un film
 * dont la fiche a échoué.
 * @param {DiscoverRow[]} rows Les films.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {Object} patience Le délai, et la part des fiches qui suffit une
 *   fois passé.
 * @return {Promise<EnrichedCandidate[]>} Les films enrichis, dans l'ordre.
 */
async function enrichRows(
    rows: DiscoverRow[], ctx: TMDBContext,
    patience: {ms: number; share: number} =
    {ms: ENRICH_PATIENCE_MS, share: 0.75},
): Promise<EnrichedCandidate[]> {
  const out: (EnrichedCandidate | null)[] = rows.map(() => null);
  const enough = Math.ceil(rows.length * patience.share);
  await new Promise<void>((resolve) => {
    let settled = 0;
    let patient = true;
    const check = (): void => {
      if (settled === rows.length || (!patient && settled >= enough)) {
        clearTimeout(timer);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      patient = false;
      check();
    }, patience.ms);
    rows.forEach((row, index) => {
      // `enrichCandidate` ne rejette jamais.
      void enrichCandidate(row, ctx).then((candidate) => {
        out[index] = candidate;
        settled++;
        check();
      });
    });
    check();
  });
  return out.filter((c): c is EnrichedCandidate => c !== null);
}

/**
 * Verify the Firebase bearer token on a request, sending the appropriate
 * error response and returning null if it's missing/invalid.
 *
 * L'attestation de l'application est vérifiée d'abord, et au même endroit :
 * c'est ce qui garantit qu'aucun point d'entrée authentifié ne peut l'oublier.
 * Un compte Firebase étant gratuit et illimité à créer, le jeton utilisateur
 * dit qui appelle, jamais depuis quoi.
 * @param {Request} req Incoming request.
 * @param {Response} res Response to write an error to on failure.
 * @return {Promise<string | null>} The authenticated uid, or null.
 */
async function verifyAuth(req: Request, res: Response): Promise<string | null> {
  if (!await passesAppCheck(req, res)) return null;

  const authHeader = req.headers.authorization ?? '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
  if (!token) {
    res.status(401).json({error: 'missing_token'});
    return null;
  }
  try {
    const a = getAdmin();
    return (await a.auth().verifyIdToken(token)).uid;
  } catch {
    res.status(401).json({error: 'invalid_token'});
    return null;
  }
}

/**
 * JSON shape of a `DiscoverRow` as sent to/echoed back by the client.
 * @param {DiscoverRow} row Row to serialize.
 * @return {Object} Plain object ready for `res.json`.
 */
function discoverRowToJSON(row: DiscoverRow) {
  return {
    id: row.id,
    title: row.title ?? null,
    overview: row.overview ?? null,
    poster_path: row.poster_path ?? null,
    vote_average: row.vote_average ?? null,
    vote_count: row.vote_count ?? null,
    popularity: row.popularity ?? null,
    genre_ids: row.genre_ids ?? [],
    release_date: row.release_date ?? null,
    origin_country: row.origin_country ?? [],
  };
}

/* ===================================================================== *
 *  La Porte : les quatre artéfacts qui gardent CinéMatch
 * ===================================================================== */

/**
 * Les seuils des quatre artéfacts. Des constantes serveur, pas des valeurs
 * client : elles s'ajustent sans release, et la porte raconte toujours l'état
 * que le serveur mesure réellement.
 *
 * Il y en avait cinq jusqu'au 18 octobre 2026 : « Tes préférences » faisait
 * jouer douze comparaisons entre films vus. Retirée, parce qu'au moment où on
 * la posait la galerie comptait déjà cent films et douze coups de cœur : douze
 * duels n'y ajoutaient presque rien, et la personne n'en voyait rien.
 *
 * Et quatre jusqu'au 25 octobre : « La Promesse » demandait dix films en
 * watchlist. Retirée, parce que la watchlist n'apprend rien au moteur : la
 * carte des goûts se lit sur la galerie, et un film de la watchlist n'y gagne
 * qu'un petit bonus, qu'il y en ait un ou dix. L'étape bloquait CinéMatch
 * sans le rendre plus juste.
 *
 * « Tes déceptions » l'a remplacée le même jour : deux planches de douze films
 * de la galerie, « lesquels n'as-tu pas aimés ? ». La carte lit un « vu » comme
 * un petit oui ; presque toute la galerie vient du deck, qui ne distingue pas
 * « vu et aimé » de « vu et détesté », et les « Pas aimé » n'arrivaient que
 * par l'avis du lendemain. Le moteur savait ce qu'on aime, il devinait ce
 * qu'on n'aime pas. L'étape compte les films passés en revue, pas les
 * déceptions : « je les ai tous aimés » est une réponse.
 */
/*
 * Les seuils ont baissé le 16 novembre 2026, décision de Pierre du 13 : cent
 * films avant la première proposition, c'était l'abandon assuré. Mesuré sur
 * le moteur réel : à 50 films, six envies pleines et 88 % des films de départ
 * ont assez de voisins pour la troisième question (40 % à 20 films). Une seule
 * planche de déceptions suffit à ce stade.
 */
const DOOR_MEMOIRE_TARGET = 50;
const DOOR_EVENTAIL_TARGET = 6;
const DOOR_COEUR_TARGET = 6;
const DOOR_DECEPTIONS_TARGET = 12;
/** Films d'une planche des déceptions. */
const DECEPTIONS_GRID_SIZE = 12;

/**
 * La Porte des séries : les trois premières étapes, à l'échelle des séries.
 * Pas de « Tes déceptions » : le moteur des séries ne lit pas les « Pas
 * aimé », l'étape n'y apprendrait rien.
 *
 * Moins que pour les films : on regarde bien moins de séries, un cinéphile en
 * connaît rarement plus de trente.
 *
 * Quinze séries jusqu'au 17 décembre 2026, dix depuis. Le moteur ne lit le
 * goût que dans les coups de cœur : mesuré sur le catalogue avec des galeries
 * simulées, dix séries et quatre cœurs classent aussi bien que quinze et
 * quatre. Plus bas, c'est l'écran « Plutôt du côté de… » qui manque de séries
 * proches (affiché 72 % du temps à dix, 64 % à huit, 45 % à six). Les quatre
 * cœurs restent : à trois, « Peu importe » perd 7 % du goût retrouvé.
 */
const SERIES_DOOR_MEMOIRE_TARGET = 10;
const SERIES_DOOR_EVENTAIL_TARGET = 4;
const SERIES_DOOR_COEUR_TARGET = 4;

interface DoorArtifact {
  key: string;
  done: boolean;
  current: number;
  target: number;
}

interface DoorState {
  unlocked: boolean;
  artifacts: DoorArtifact[];
}

/**
 * Mesure l'état des quatre artéfacts sur la bibliothèque telle qu'elle est.
 * @param {QuerySnapshot} gallerySnap La Galerie.
 * @param {Set<number>} reviewed Films passés en revue dans les planches des
 *   déceptions.
 * @param {boolean} opened CinéMatch s'est déjà ouvert : il le reste, même
 *   si un film quitte la galerie (décision de Pierre du 31 décembre 2026).
 * @return {DoorState} La porte, artéfact par artéfact.
 */
function doorStateFrom(
    gallerySnap: QuerySnapshot, reviewed: Set<number>, opened: boolean,
): DoorState {
  const genres = new Set<number>();
  let lovedCount = 0;

  for (const doc of gallerySnap.docs) {
    const genreIds = doc.get('genreIds');
    if (Array.isArray(genreIds)) {
      for (const id of genreIds) {
        if (typeof id === 'number') genres.add(id);
      }
    }
    if (doc.get('lovedAt') instanceof Timestamp) lovedCount++;
  }

  // Une galerie où presque tout est déjà jugé ne bloque pas : une fois
  // pleine, l'étape vaut ce qui reste à passer en revue, et elle est finie
  // quand la planche suivante serait vide. Avant, l'objectif reste entier :
  // réduit dès le premier film, il se fêtait à un film puis se défaisait.
  const left = deceptionsLeft(gallerySnap.docs, reviewed);
  const isFull = gallerySnap.size >= DOOR_MEMOIRE_TARGET;
  const deceptions = isFull ?
    Math.min(DOOR_DECEPTIONS_TARGET, Math.max(1, reviewed.size + left)) :
    DOOR_DECEPTIONS_TARGET;
  const artifact = (key: string, current: number, target: number) =>
    ({key, current, target, done: current >= target});
  const artifacts = [
    artifact('memoire', gallerySnap.size, DOOR_MEMOIRE_TARGET),
    artifact('eventail', genres.size, DOOR_EVENTAIL_TARGET),
    artifact('coeur', lovedCount, DOOR_COEUR_TARGET),
    artifact('deceptions',
        isFull && left === 0 ?
          Math.max(deceptions, reviewed.size) : reviewed.size,
        deceptions),
  ];
  return {unlocked: opened || artifacts.every((a) => a.done), artifacts};
}

/**
 * La Porte des séries, sur la bibliothèque telle qu'elle est.
 *
 * La Mémoire compte des séries, pas des saisons : avoir vu une saison de
 * Dark, c'est connaître Dark. Le Cœur compte des saisons, parce que c'est là
 * qu'il se pose.
 * @param {QuerySnapshot} tvGallerySnap Saisons vues.
 * @param {boolean} opened CinéMatch des séries s'est déjà ouvert.
 * @return {DoorState} La Porte, au même format que celle des films.
 */
function seriesDoorStateFrom(
    tvGallerySnap: QuerySnapshot, opened: boolean,
): DoorState {
  const seriesIds = new Set<number>();
  const genres = new Set<number>();
  let loved = 0;
  for (const doc of tvGallerySnap.docs) {
    const id = Number(doc.get('tmdbId'));
    if (Number.isFinite(id)) seriesIds.add(id);
    const genreIds = doc.get('genreIds');
    if (Array.isArray(genreIds)) {
      for (const genreId of genreIds) {
        if (typeof genreId === 'number') genres.add(genreId);
      }
    }
    if (doc.get('lovedAt') instanceof Timestamp) loved++;
  }
  const artifact = (key: string, current: number, target: number) =>
    ({key, current, target, done: current >= target});
  const artifacts = [
    artifact('memoire', seriesIds.size, SERIES_DOOR_MEMOIRE_TARGET),
    artifact('eventail', genres.size, SERIES_DOOR_EVENTAIL_TARGET),
    artifact('coeur', loved, SERIES_DOOR_COEUR_TARGET),
  ];
  return {unlocked: opened || artifacts.every((a) => a.done), artifacts};
}

/**
 * L'état des deux Portes de CinéMatch, mesuré sur la galerie.
 */
export const getDoors = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const [gallerySnap, tvGallerySnap, deceptionsSnap, opened] =
          await Promise.all([
            filmsIn(userRef.collection('gallery')).get(),
            userRef.collection('gallery').where('mediaType', '==', 'tv').get(),
            deceptionsRef(userRef).get(),
            metrics.openedCineMatch(userRef),
          ]);
        const door = doorStateFrom(
            gallerySnap, reviewedIdsOf(deceptionsSnap), opened.films);
        const seriesDoor = seriesDoorStateFrom(tvGallerySnap, opened.series);
        await Promise.all([
          door.unlocked && !opened.films ?
            metrics.markCineMatchOpen(userRef, 'films') : null,
          seriesDoor.unlocked && !opened.series ?
            metrics.markCineMatchOpen(userRef, 'series') : null,
        ]);
        res.status(200).json({door, series_door: seriesDoor});
      } catch (error) {
        logger.error('getDoors failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  Tes déceptions : « lesquels n'as-tu pas aimés ? »
 * ===================================================================== */

/**
 * Le document qui garde les films déjà passés en revue.
 * @param {DocumentReference} userRef Le compte.
 * @return {DocumentReference} `preferences/deceptions`.
 */
function deceptionsRef(userRef: DocumentReference): DocumentReference {
  return userRef.collection('preferences').doc('deceptions');
}

/**
 * Les films déjà passés en revue.
 * @param {DocumentSnapshot} snap `preferences/deceptions`.
 * @return {Set<number>} Leurs identifiants TMDB.
 */
function reviewedIdsOf(snap: DocumentSnapshot): Set<number> {
  const raw = snap.get('reviewed');
  return new Set(Array.isArray(raw) ?
    raw.filter((id): id is number => Number.isInteger(id)) : []);
}

/**
 * Les films de la galerie qu'une planche peut montrer : vus, ni adorés ni
 * déjà « Pas aimé », pas encore passés en revue.
 * @param {QueryDocumentSnapshot[]} docs Les documents de la galerie.
 * @param {Set<number>} reviewed Films déjà passés en revue.
 * @return {QueryDocumentSnapshot[]} Les candidats.
 */
function deceptionCandidates(
    docs: QueryDocumentSnapshot[], reviewed: Set<number>,
): QueryDocumentSnapshot[] {
  return docs.filter((doc) => {
    const id = Number(doc.get('tmdbId'));
    return doc.get('mediaType') === 'movie' && Number.isInteger(id) &&
      !reviewed.has(id) &&
      !(doc.get('lovedAt') instanceof Timestamp) &&
      !(doc.get('dislikedAt') instanceof Timestamp);
  });
}

/**
 * Combien de films une planche des déceptions pourrait encore montrer.
 *
 * Une saga dont un film est déjà adoré ou « Pas aimé » n'y passe pas (voir
 * `composeTastePage`) : la compter laissait l'étape à 5 sur 10 devant une
 * planche vide. Les sagas non rangées avec le film sont inconnues ici ;
 * `getTasteGrid` les passe en revue quand la planche se vide.
 * @param {QueryDocumentSnapshot[]} docs Les documents de la galerie.
 * @param {Set<number>} reviewed Films déjà passés en revue.
 * @return {number} Le nombre de films restants.
 */
function deceptionsLeft(
    docs: QueryDocumentSnapshot[], reviewed: Set<number>,
): number {
  const answered = new Set(docs
      .filter((doc) => doc.get('lovedAt') instanceof Timestamp ||
        doc.get('dislikedAt') instanceof Timestamp)
      .map((doc) => doc.get('collectionId'))
      .filter((id) => typeof id === 'number'));
  return deceptionCandidates(docs, reviewed)
      .filter((doc) => !answered.has(doc.get('collectionId'))).length;
}

/** Ce qu'une planche de goût demande. */
const TASTE_KINDS = ['loved', 'disliked'] as const;

/**
 * Le premier genre d'un film de la galerie.
 * @param {QueryDocumentSnapshot} doc Le document.
 * @return {?number} Son genre principal.
 */
function firstGenreOf(doc: QueryDocumentSnapshot): number | null {
  const genres = doc.get('genreIds');
  return Array.isArray(genres) && typeof genres[0] === 'number' ?
    genres[0] : null;
}

/**
 * Une page de planche de goût : douze films, une saga au plus, et aucune
 * saga dont un film a déjà sa réponse (adoré ou pas aimé) : la réponse
 * serait presque toujours la même. Un genre par case tant que la liste le
 * permet, puis on complète dans l'ordre reçu.
 * @param {QueryDocumentSnapshot[]} ranked Les candidats, dans l'ordre voulu.
 * @param {function(QueryDocumentSnapshot): ?string} sagaOf La saga d'un film.
 * @param {Set<string>} answered Les sagas déjà répondues.
 * @return {QueryDocumentSnapshot[]} La page.
 */
function composeTastePage(
    ranked: QueryDocumentSnapshot[],
    sagaOf: (doc: QueryDocumentSnapshot) => string | null,
    answered: Set<string>,
): QueryDocumentSnapshot[] {
  const page: QueryDocumentSnapshot[] = [];
  const sagas = new Set<string>();
  const genres = new Set<number>();
  for (const strict of [true, false]) {
    for (const doc of ranked) {
      if (page.length >= DECEPTIONS_GRID_SIZE) break;
      if (page.includes(doc)) continue;
      const saga = sagaOf(doc);
      if (saga && (answered.has(saga) || sagas.has(saga))) continue;
      const genre = firstGenreOf(doc);
      if (strict && genre !== null && genres.has(genre)) continue;
      page.push(doc);
      if (saga) sagas.add(saga);
      if (genre !== null) genres.add(genre);
    }
  }
  return page;
}

/**
 * Une page de planche de goût, pour l'une des deux questions.
 *
 * - `loved` (« Quels films as-tu adorés ? ») : les mieux notés d'abord, là où
 *   l'on a le plus de chances de trouver un vrai coup de cœur. Films ou
 *   saisons (`format: "series"`), sans ceux déjà montrés (`excludeIds`).
 * - `disliked` (« Lesquels n'as-tu pas aimés ? ») : les films que la carte
 *   croit le plus aimés. Ils tirent le plus le goût vers eux : une déception
 *   cachée parmi eux est celle qui fausse le plus les propositions. Sans
 *   ceux déjà passés en revue.
 *
 * Une saga par page, plus aucune saga déjà répondue, un genre par case. Pour
 * les séries, la série tient lieu de saga : une saison adorée suffit.
 */
export const getTasteGrid = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30,
      memory: '1GiB'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const kind = oneOf(req.body?.kind, TASTE_KINDS);
        if (!kind) {
          res.status(400).json({error: 'invalid_kind'});
          return;
        }
        const series = kind === 'loved' && req.body?.format === 'series';
        const excluded = new Set((Array.isArray(req.body?.excludeIds) ?
          req.body.excludeIds as unknown[] : [])
            .filter((id): id is string => typeof id === 'string')
            .slice(0, 1000));

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const gallery = userRef.collection('gallery');
        const [gallerySnap, deceptionsSnap, carte] = await Promise.all([
          series ? gallery.where('mediaType', '==', 'tv').get() :
            filmsIn(gallery).get(),
          kind === 'disliked' ? deceptionsRef(userRef).get() : null,
          kind === 'disliked' ?
            carteStore.currentCarte(db).catch(() => null) : null,
        ]);
        const docs = gallerySnap.docs;
        const isMarked = (doc: QueryDocumentSnapshot) =>
          doc.get('lovedAt') instanceof Timestamp ||
          doc.get('dislikedAt') instanceof Timestamp;
        const candidates = kind === 'disliked' && deceptionsSnap ?
          deceptionCandidates(docs, reviewedIdsOf(deceptionsSnap)) :
          docs.filter((doc) => !isMarked(doc) && !excluded.has(doc.id));

        // La saga de chaque film : celle rangée avec lui, sinon le cache des
        // sagas, le même que celui des mosaïques.
        const sagaIds = new Map<number, number | null>();
        if (!series) {
          const missing = docs
              .filter((doc) => typeof doc.get('collectionId') !== 'number')
              .map((doc) => Number(doc.get('tmdbId')))
              .filter((id) => Number.isInteger(id));
          const resolved = await resolveSagaIds(db, missing, tmdb(req, res));
          resolved.forEach((value, id) => sagaIds.set(id, value));
        }
        const sagaOf = (doc: QueryDocumentSnapshot): string | null => {
          const id = Number(doc.get('tmdbId'));
          if (series) return Number.isInteger(id) ? `tv-${id}` : null;
          const stored = doc.get('collectionId');
          const saga = typeof stored === 'number' ? stored : sagaIds.get(id);
          return typeof saga === 'number' ? `c-${saga}` : null;
        };
        const answered = new Set(docs.filter(isMarked)
            .map(sagaOf)
            .filter((saga): saga is string => saga !== null));

        const rating = (doc: QueryDocumentSnapshot) =>
          Number(doc.get('voteAverage') ?? 0) || 0;
        let ranked = [...candidates].sort((a, b) => rating(b) - rating(a));
        if (kind === 'disliked' && carte) {
          const marks = docs
              .map((doc) => ({
                id: Number(doc.get('tmdbId')),
                loved: doc.get('lovedAt') instanceof Timestamp,
                disliked: doc.get('dislikedAt') instanceof Timestamp,
              }))
              .filter((mark) => Number.isInteger(mark.id));
          const {mean} = carteModel.placePerson(carte, marks);
          const score = new Map<string, number>();
          for (const doc of candidates) {
            const row = carte.index.get(Number(doc.get('tmdbId')));
            if (row === undefined) continue;
            let dot = 0;
            for (let d = 0; d < carte.k; d++) {
              dot += mean[d] * carte.vectors[row * carte.k + d];
            }
            score.set(doc.id, dot);
          }
          // Les films placés sur la carte d'abord, par affinité ; les autres
          // ensuite, par note.
          ranked = ranked.sort((a, b) => {
            const sa = score.get(a.id);
            const sb = score.get(b.id);
            if (sa !== undefined && sb !== undefined) return sb - sa;
            if (sa !== undefined) return -1;
            if (sb !== undefined) return 1;
            return rating(b) - rating(a);
          });
        }

        const page = composeTastePage(ranked, sagaOf, answered);
        // Plus rien à montrer, mais des films restent : leur saga a déjà sa
        // réponse. Ils passent en revue, sinon l'étape n'arriverait jamais au
        // bout.
        if (kind === 'disliked' && page.length === 0 && candidates.length > 0) {
          await deceptionsRef(userRef).set({
            reviewed: FieldValue.arrayUnion(
                ...candidates.map((doc) => Number(doc.get('tmdbId')))),
            updatedAt: Timestamp.now(),
          }, {merge: true});
        }
        res.status(200).json({
          films: page.map((doc) => {
            const season = /-s(\d+)$/.exec(doc.id);
            return {
              id: doc.id,
              tmdbId: Number(doc.get('tmdbId')),
              title: String(doc.get('title') ?? ''),
              posterPath: doc.get('posterPath') ?? null,
              releaseDate: doc.get('releaseDate') ?? null,
              season: season ? Number(season[1]) : null,
            };
          }),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getTasteGrid failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * La réponse à une planche des déceptions : les films montrés passent en
 * revue, ceux qui ont été touchés deviennent « Pas aimé ». Rien n'est écrit
 * pour les autres : ne pas toucher un film dit seulement qu'il n'a pas déçu.
 */
export const recordDeceptionGrid = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const ids = (value: unknown) => (Array.isArray(value) ? value : [])
            .map(Number)
            .filter((id) => Number.isInteger(id) && id > 0)
            .slice(0, DECEPTIONS_GRID_SIZE);
        const shown = ids(req.body?.shown);
        const shownSet = new Set(shown);
        const disliked = ids(req.body?.disliked)
            .filter((id) => shownSet.has(id));
        if (shown.length === 0) {
          res.status(400).json({error: 'invalid_grid'});
          return;
        }

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const now = Timestamp.now();
        const batch = db.batch();
        const refs = disliked.map((id) =>
          userRef.collection('gallery').doc(`movie-${id}`));
        const snaps = refs.length > 0 ? await db.getAll(...refs) : [];
        snaps.forEach((snap) => {
          // Seul un film de la galerie devient « Pas aimé » : la planche n'en
          // montre pas d'autres.
          if (!snap.exists) return;
          batch.update(snap.ref, {
            dislikedAt: now, lovedAt: FieldValue.delete(),
          });
        });
        batch.set(deceptionsRef(userRef), {
          reviewed: FieldValue.arrayUnion(...shown),
          updatedAt: now,
        }, {merge: true});
        await batch.commit();

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('recordDeceptionGrid failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Ce qu'une séance des cinq a donné : le film lancé (« Je le regarde »), un
 * film écarté (« Pas celui-là ») ou mis de côté (« À voir plus tard »).
 * L'avis du lendemain passe par `setFilmVerdict`.
 */
export const recordSessionOutcome = onRequest(
    {invoker: 'public', timeoutSeconds: 20},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        // Les séances de séries ont leur propre historique : un identifiant
        // de série retrouverait sinon la séance d'un film homonyme.
        const format = cineMatchFormatOf(body.format);
        const store = cineMatchStoreFor(format);
        const userRef = getAdmin().firestore().collection('users').doc(uid);
        const eveningId = eveningIdOf(body.eveningId);

        // Le début et la fin d'une soirée, sans film : le journal sait
        // désormais combien de soirées commencent, où elles s'arrêtent, et
        // lesquelles finissent sur « Rien ne me tente » (lot 1, 16 novembre
        // 2026). C'est le dénominateur des soirées réussies.
        if (body.kind === 'start' || body.kind === 'abandon' ||
            body.kind === 'nothing') {
          if (!eveningId) {
            res.status(400).json({error: 'missing_evening'});
            return;
          }
          const step = typeof body.step === 'string' &&
            /^[a-z]{2,20}$/.test(body.step) ? body.step : null;
          // La proposition du jour s'ouvre comme une soirée mais n'en est
          // pas une : les chiffres la comptent à part.
          const daily = step === 'daily';
          await Promise.all([
            journalEvening(userRef, format, eveningId, {
              type: body.kind, ...(step ? {step} : {}),
            }),
            metrics.countActivity(userRef,
                body.kind === 'start' ?
                  (daily ? {dailyOpens: 1} : {evenings: 1}) :
                  body.kind === 'nothing' ? {nothing: 1} :
                    daily ? {} : {abandons: 1}),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        const tmdbId = Number(body.tmdbId);
        if (!Number.isFinite(tmdbId)) {
          res.status(400).json({error: 'invalid_tmdb_id'});
          return;
        }
        // « À voir plus tard » : le film part dans la watchlist (l'app l'y
        // range elle-même). C'est un intérêt, pas un refus : il n'entre pas
        // dans `passes`, et aucun lecteur du journal ne le prend pour un
        // film écarté (`eveningAvoid`, `touchesFromJournal`).
        if (body.kind === 'later') {
          await Promise.all([
            journalEvening(userRef, format, eveningId,
                {type: 'later', id: tmdbId}),
            metrics.countActivity(userRef, {laters: 1}),
            countEveningWin(userRef, format, eveningId),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        // Un synopsis ouvert, une bande-annonce lancée : des signes d'intérêt
        // bien plus fréquents qu'un lancement. L'app les envoie une fois par
        // titre et par soirée.
        if (body.kind === 'synopsis' || body.kind === 'trailer') {
          await Promise.all([
            journalEvening(userRef, format, eveningId,
                {type: body.kind, id: tmdbId}),
            metrics.countActivity(userRef,
                body.kind === 'synopsis' ? {synopses: 1} : {trailers: 1}),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        const historySnap = await userRef.collection(store.history)
            .orderBy('createdAt', 'desc').limit(20).get();

        if (body.kind === 'launch') {
          // On retrouve la séance qui a proposé ce film pour y noter son
          // lancement : le client n'a pas à la transporter.
          const doc = historySnap.docs.find((d) => {
            const ids = d.get('tmdbIds');
            return Array.isArray(ids) && ids.includes(tmdbId);
          });
          if (!doc) {
            res.status(404).json({error: 'session_not_found'});
            return;
          }
          const films = doc.get('films');
          const film = Array.isArray(films) ?
            (films as Record<string, unknown>[])
                .find((f) => Number(f.id) === tmdbId) : undefined;

          const launchedAt = Timestamp.now();
          await Promise.all([
            doc.ref.set({
              launched: {
                tmdbId,
                title: film?.title ?? null,
                rank: film?.rank ?? null,
                at: launchedAt,
              },
            }, {merge: true}),
            // `launchedIds` sert à retrouver la soirée le lendemain, quand
            // l'avis arrive par la notification, sans identifiant de soirée.
            journalEvening(userRef, format, eveningId,
                {type: 'launch', id: tmdbId, rank: film?.rank ?? null},
                {launchedIds: FieldValue.arrayUnion(tmdbId)}),
            // Une séance lancée compte une fois, même relancée.
            // `unlaunchedAt` : déjà comptée avant « Choisir un autre film ».
            metrics.countActivity(userRef,
              doc.get('launched') || doc.get('unlaunchedAt') ? {} :
              doc.get('kind') === 'daily' ?
                {dailyLaunches: 1} : {launches: 1}),
            countEveningWin(userRef, format, eveningId),
          ]);
          // Le journal d'exposition distingue « montré et laissé de côté »
          // de « montré et lancé » : un film lancé garde le repos court.
          await userRef.collection(store.exposure).doc(String(tmdbId))
              .set({tmdbId, chosenAt: launchedAt}, {merge: true});
          res.status(200).json({ok: true});
          return;
        }

        // « Choisir un autre film », après « Je le regarde » : le lancement
        // n'a pas eu lieu. La séance oublie son film, le film retrouve le
        // repos d'un titre montré et laissé, et l'avis du lendemain ne se
        // rattache plus à cette soirée.
        if (body.kind === 'unlaunch') {
          const doc = historySnap.docs.find((d) =>
            Number(d.get('launched')?.tmdbId) === tmdbId);
          await Promise.all([
            doc?.ref.set({
              launched: FieldValue.delete(),
              unlaunchedAt: Timestamp.now(),
            }, {merge: true}),
            journalEvening(userRef, format, eveningId,
                {type: 'unlaunch', id: tmdbId},
                {launchedIds: FieldValue.arrayRemove(tmdbId)}),
            userRef.collection(store.exposure).doc(String(tmdbId))
                .set({chosenAt: FieldValue.delete()}, {merge: true}),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        // « Je le garde, en fait » : le refus est retiré. Son filtre ne vaut
        // plus pour la soirée, et un « Il ne me dit rien » est oublié.
        if (body.kind === 'unpass') {
          await Promise.all([
            journalEvening(userRef, format, eveningId,
                {type: 'unpass', id: tmdbId}),
            userRef.collection(REFUSED_FOREVER).doc(`${format}_${tmdbId}`)
                .delete(),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        if (body.kind === 'pass') {
          // « Ce n'est pas lui » — le refus à la granularité du film, daté.
          // Le trait s'en servira comme preuve contre la position du refusé.
          const doc = historySnap.docs.find((d) => {
            const ids = d.get('tmdbIds');
            return Array.isArray(ids) && ids.includes(tmdbId);
          });
          if (!doc) {
            res.status(404).json({error: 'session_not_found'});
            return;
          }
          // La raison du refus, en un toucher (voir `REFUSAL_REASONS`).
          // « Il ne me dit rien » l'écarte pour toujours ; les autres ne
          // valent que pour la soirée, que le journal relit.
          const reason = refusalReasonOf(body.reason);
          await Promise.all([
            doc.ref.set({
              passes: FieldValue.arrayUnion({
                tmdbId,
                at: Timestamp.now(),
                ...(reason ? {reason} : {}),
              }),
            }, {merge: true}),
            journalEvening(userRef, format, eveningId,
                {type: 'pass', id: tmdbId, ...(reason ? {reason} : {})}),
            metrics.countActivity(userRef, {passes: 1}),
            reason === 'taste' ?
              userRef.collection(REFUSED_FOREVER).doc(`${format}_${tmdbId}`)
                  .set({tmdbId, format, at: Timestamp.now()}) :
              Promise.resolve(),
          ]);
          res.status(200).json({ok: true});
          return;
        }

        res.status(400).json({error: 'unknown_kind'});
      } catch (error) {
        logger.error('recordSessionOutcome failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Enrichit les films de la watchlist avec ce que seule la fiche TMDB donne :
 * durée, casting, saga, bande-annonce, plateformes. C'est ce qui permet à la
 * watchlist de dire ce qui tient dans une soirée et où le voir.
 */
export const enrichCandidates = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const rawCandidates =
          Array.isArray(body.candidates) ? body.candidates : [];
        const rows: DiscoverRow[] = rawCandidates
            .filter((c): c is Record<string, unknown> =>
              typeof c === 'object' && c !== null)
            .map((c) => ({
              id: Number(c.id),
              title: typeof c.title === 'string' ? c.title : undefined,
              overview: typeof c.overview === 'string' ? c.overview : null,
              poster_path:
                typeof c.poster_path === 'string' ? c.poster_path : null,
              vote_average:
                typeof c.vote_average === 'number' ? c.vote_average : null,
              vote_count:
                typeof c.vote_count === 'number' ? c.vote_count : null,
              popularity:
                typeof c.popularity === 'number' ? c.popularity : null,
              genre_ids:
                Array.isArray(c.genre_ids) ? c.genre_ids as number[] : [],
              release_date:
                typeof c.release_date === 'string' ? c.release_date : null,
              origin_country: Array.isArray(c.origin_country) ?
                c.origin_country as string[] : [],
            }))
            .filter((row) => Number.isFinite(row.id));

        if (rows.length === 0) {
          res.status(400).json({error: 'no_candidates'});
          return;
        }
        if (rows.length > ENRICH_BATCH_MAX) {
          res.status(400).json({
            error: 'too_many_candidates', max: ENRICH_BATCH_MAX,
          });
          return;
        }

        const enrichedResults = await Promise.allSettled(
            rows.map((row) => enrichCandidate(row, tmdb(req, res))),
        );
        const enriched = enrichedResults
            .filter((r) => r.status === 'fulfilled')
            .map((r) =>
              (r as PromiseFulfilledResult<EnrichedCandidate | null>).value)
            .filter((c): c is EnrichedCandidate => c !== null);

        res.status(200).json({
          candidates: enriched.map((c) => {
            return {
              ...discoverRowToJSON(c),
              runtime_minutes: c.runtimeMinutes,
              belongs_to_collection: c.belongsToCollection,
              cast_popularities: c.castPopularities,
              provider_ids: c.providerIds,
              trailer_key: c.trailerKey,
            };
          }),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('enrichCandidates failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Swipe — getSwipeFeed / recordSwipes / getProbeGrid / getDeckSheet
//
// Alimente le deck Découvrir. Le moteur (`deck/engine.ts`) tient le modèle
// de « déjà vu » de chaque personne et choisit les cartes ; ici, on lit et
// on écrit Firestore, on interroge TMDB, et on garde le vivier en cache. Le
// pourquoi de chaque pièce est dans l'audit du 11 octobre 2026 : le moteur
// précédent classait par notoriété et n'entendait presque pas les « pas vu ».
// ===========================================================================

/**
 * Durée pendant laquelle un film écarté (« pas vu ») ne revient pas dans le
 * deck : quatre-vingt-dix jours, puis il est oublié.
 *
 * Elle doublait à chaque nouveau skip, jusqu'à un an, avec un bouton
 * « Remettre les films passés » dans les réglages pour rattraper ce qui
 * avait été enterré trop loin. Une durée fixe rend le bouton inutile (choix
 * de Pierre, 19 oct. 2026).
 */
const SWIPE_SKIP_COOLDOWN_DAYS = 90;
const SWIPE_SKIP_COOLDOWN_MS = SWIPE_SKIP_COOLDOWN_DAYS * 24 * 3600 * 1000;
/**
 * Cooldown d'un opus déduit d'un « pas vu » sur la tête de sa saga. C'est
 * une déduction, pas une déclaration, et elle doit s'oublier vite.
 */
const SWIPE_SAGA_SIBLING_COOLDOWN_DAYS = 14;
/** Nombre max d'exclusions « skip » chargées par appel. */
const SWIPE_MAX_ACTIVE_SKIPS = 1000;
/** Cartes précédentes prises en compte par la pénalité de diversité. */
const SWIPE_DIVERSITY_WINDOW = 3;
/** Décisions acceptées en un seul appel à `recordSwipes`. */
const SWIPE_MAX_DECISIONS = 40;
/** Les derniers numéros de décision reçus, gardés pour reconnaître un second
 * envoi : dix paquets pleins, plus que l'app n'en renvoie jamais. */
const SWIPE_RECEIPTS_KEPT = 400;
/**
 * Les onze genres que CinéMatch interroge (voir `GENRE_TMDB_IDS`).
 *
 * Ce ne sont pas « les genres TMDB » : ce sont ceux dont le moteur se sert
 * pour trancher une soirée. C'est donc exactement eux que la Galerie doit
 * couvrir, et donc eux que le deck cherche à remplir. Histoire, Guerre,
 * Western, Documentaire et Téléfilm n'entrent pas dans le compte : les
 * proposer au titre de la couverture ferait balayer des cartes pour un
 * terrain que personne ne mesure ensuite.
 */
const SWIPE_COVERAGE_GENRES = [
  18, 35, 53, 28, 10749, 27, 80, 12, 878, 14, 10751,
];
/**
 * Sagas résolues par lot quand le cache global ne les connaît pas encore.
 *
 * `/discover` et `/recommendations` ne disent pas à quelle saga appartient un
 * film : seule la fiche le dit. On n'en paie que les manques, une fois par
 * film et pour tous les comptes, et le cache se remplit de lui-même.
 */
const SWIPE_SAGA_RESOLVE_PER_BATCH = 12;
/**
 * Films de la galerie dont on lit la saga pour composer une planche : les
 * plus récents suffisent, et le cache des sagas répond sans TMDB.
 */
const GRID_SAGA_GALLERY_MAX = 400;
/** Sagas dont on propage un « pas vu » dans un même appel, au plus. */
const SWIPE_SAGA_SKIP_PROPAGATION = 3;
/** D'où vient un candidat : sert à la composition du lot et aux journaux. */
type SwipeSource =
  | 'neighbors'
  | 'family'
  | 'coverage'
  | 'franchise'
  | 'people'
  | 'pillars'
  | 'france'
  | 'theaters';

interface SwipeCandidate extends DiscoverRow {
  source: SwipeSource;
  score: number;
  /** Saga du film, quand elle est connue. `null` = film isolé, confirmé. */
  collectionId?: number | null;
  /** Nombre d'opus de cette saga, pour que le client sache quoi proposer. */
  collectionTotal?: number | null;
  /** Probabilité estimée d'avoir vu le film, renvoyée pour le journal. */
  pSeen?: number;
  families?: string[];
  kind?: string;
}
/** Compteurs agrégés persistés dans `preferences/swipeProfile`. */
interface SwipeCounters {
  genreSeen: Record<string, number>;
  genreWanted: Record<string, number>;
  genreSkipped: Record<string, number>;
  decadeSeen: Record<string, number>;
  decadeSkipped: Record<string, number>;
}
/**
 * Ce que l'utilisateur a déclaré lui-même dans les réglages, par opposition à
 * ce que l'app déduit de ses swipes. Lu côté serveur plutôt que transmis par le
 * client : une règle « jamais d'horreur » ne doit pas pouvoir être contournée
 * selon l'écran d'où part la requête.
 */
interface DeclaredProfile {
  bannedGenreIDs: Set<number>;
}
const EMPTY_DECLARED_PROFILE: DeclaredProfile = {
  bannedGenreIDs: new Set<number>(),
};
/**
 * Lit `users/{uid}/preferences/profile`, en tolérant son absence — la grande
 * majorité des comptes n'aura jamais ouvert les réglages.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur authentifié.
 * @return {Promise<DeclaredProfile>} Profil déclaré, vide par défaut.
 */
async function fetchDeclaredProfile(
    db: Firestore,
    uid: string,
): Promise<DeclaredProfile> {
  const snap = await db.collection('users').doc(uid)
      .collection('preferences').doc('profile').get();
  if (!snap.exists) return EMPTY_DECLARED_PROFILE;

  const rawGenres = snap.get('bannedGenreIds');
  const bannedGenreIDs = new Set<number>();
  if (Array.isArray(rawGenres)) {
    for (const value of rawGenres) {
      if (typeof value === 'number' && Number.isFinite(value)) {
        bannedGenreIDs.add(Math.floor(value));
      }
    }
  }

  // `birthDecade`, déclarée dans les anciens réglages, n'est plus lue : le
  // deck apprend seul, par ses familles d'époque, si l'on connaît les vieux
  // films (retiré le 19 oct. 2026).
  return {bannedGenreIDs};
}
/**
 * Décennie d'un film à partir de sa date de sortie TMDB.
 * @param {?string} releaseDate Date `YYYY-MM-DD` ou null.
 * @return {?number} Décennie (1990, 2000, ...) ou null.
 */
function decadeOf(releaseDate: string | null | undefined): number | null {
  if (!releaseDate || releaseDate.length < 4) return null;
  const year = Number(releaseDate.slice(0, 4));
  if (!Number.isFinite(year) || year < 1900) return null;
  return Math.floor(year / 10) * 10;
}
/**
 * Borne une valeur dans [0, 1].
 * @param {number} value Valeur à borner.
 * @return {number} Valeur bornée.
 */
function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}
/**
 * Lit les compteurs de swipe, en tolérant un document absent ou partiel.
 * @param {DocumentSnapshot} snap Snapshot du document.
 * @return {SwipeCounters} Compteurs normalisés.
 */
function parseSwipeCounters(
    snap: DocumentSnapshot,
): SwipeCounters {
  const data = (snap.exists ? snap.data() : {}) ?? {};
  const asRecord = (value: unknown): Record<string, number> => {
    if (!value || typeof value !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
      if (typeof raw === 'number' && Number.isFinite(raw)) out[key] = raw;
    }
    return out;
  };
  return {
    genreSeen: asRecord(data.genreSeen),
    genreWanted: asRecord(data.genreWanted),
    genreSkipped: asRecord(data.genreSkipped),
    decadeSeen: asRecord(data.decadeSeen),
    decadeSkipped: asRecord(data.decadeSkipped),
  };
}
/**
 * Copie mélangée (Fisher-Yates).
 * @param {T[]} items Éléments à mélanger.
 * @return {T[]} Copie mélangée, l'original n'est pas modifié.
 */
function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
/**
 * Extrait les lignes exploitables d'une réponse de liste TMDB.
 * @param {PromiseSettledResult<Record<string, unknown>>} settled Réponse.
 * @param {string} key Clé du tableau (`results` ou `parts`).
 * @return {DiscoverRow[]} Lignes brutes.
 */
function rowsFrom(
    settled: PromiseSettledResult<Record<string, unknown>>,
    key: 'results' | 'parts',
): DiscoverRow[] {
  if (settled.status !== 'fulfilled') return [];
  const raw = settled.value[key];
  return Array.isArray(raw) ? raw as DiscoverRow[] : [];
}
/**
 * Sources D et E — franchises et têtes d'affiche récurrentes. Les deux
 * partagent les mêmes appels de détail (`append_to_response=credits`) : une
 * seule requête par graine sert à la fois à trouver la saga et le casting.
 * @param {number[]} seeds Films de la galerie dont on lit la fiche.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<{franchise: DiscoverRow[], people: DiscoverRow[]}>}
 *   Candidats des deux sources.
 */
async function fetchFranchiseAndPeopleCandidates(
    seeds: number[], ctx: TMDBContext,
): Promise<{franchise: DiscoverRow[]; people: DiscoverRow[]}> {
  if (seeds.length === 0) return {franchise: [], people: []};

  const detailSettled = await Promise.allSettled(
      seeds.map((id) => tmdbGET(`/movie/${id}`, {
        append_to_response: 'credits',
      }, ctx)),
  );

  const collectionIds = new Set<number>();
  const personIds = new Set<number>();

  for (const settled of detailSettled) {
    if (settled.status !== 'fulfilled') continue;
    const detail = settled.value;

    const collection = detail.belongs_to_collection as
      {id?: number} | null | undefined;
    if (collection && typeof collection.id === 'number') {
      collectionIds.add(collection.id);
    }

    const credits = detail.credits as Record<string, unknown> | undefined;
    const cast = Array.isArray(credits?.cast) ?
      credits?.cast as {id?: number; order?: number}[] : [];
    for (const member of cast.slice(0, 2)) {
      if (typeof member.id === 'number') personIds.add(member.id);
    }
    const crew = Array.isArray(credits?.crew) ?
      credits?.crew as {id?: number; job?: string}[] : [];
    const director = crew.find((member) => member.job === 'Director');
    if (director && typeof director.id === 'number') {
      personIds.add(director.id);
    }
  }

  const [collectionSettled, peopleSettled] = await Promise.all([
    Promise.allSettled(
        Array.from(collectionIds).map((id) => tmdbGET(`/collection/${id}`, {
        }, ctx)),
    ),
    Promise.allSettled(
        Array.from(personIds).slice(0, 2).map((id) =>
          tmdbGET('/discover/movie', {
            'include_adult': 'false',
            'include_video': 'false',
            'with_cast': String(id),
            'vote_count.gte': '500',
            'sort_by': 'vote_count.desc',
            'page': '1',
          }, ctx)),
    ),
  ]);

  return {
    franchise: collectionSettled.flatMap((result) => rowsFrom(result, 'parts')),
    people: peopleSettled.flatMap((result) => rowsFrom(result, 'results')),
  };
}
/**
 * Ordonne les cartes pour l'affichage en pénalisant la ressemblance avec les
 * dernières servies — sans ça, les quotas produisent des séries de huit films
 * du même genre d'affilée, et le deck devient monotone à swiper.
 * @param {SwipeCandidate[]} cards Cartes sélectionnées.
 * @return {SwipeCandidate[]} Cartes réordonnées.
 */
function orderForDeck(cards: SwipeCandidate[]): SwipeCandidate[] {
  const remaining = [...cards].sort((a, b) => b.score - a.score);
  const ordered: SwipeCandidate[] = [];

  while (remaining.length > 0) {
    const window = ordered.slice(-SWIPE_DIVERSITY_WINDOW);
    let bestIndex = 0;
    let bestScore = -Infinity;

    remaining.forEach((candidate, index) => {
      const penalty = window.reduce((sum, previous) => {
        const shared = (candidate.genre_ids ?? [])
            .filter((g) => (previous.genre_ids ?? []).includes(g)).length;
        const sameDecade = decadeOf(candidate.release_date) !== null &&
          decadeOf(candidate.release_date) === decadeOf(previous.release_date);
        const sameSource = candidate.source === previous.source;
        return sum + (shared >= 2 ? 10 : shared === 1 ? 4 : 0) +
          (sameDecade ? 4 : 0) + (sameSource ? 3 : 0);
      }, 0);
      const adjusted = candidate.score - penalty;
      if (adjusted > bestScore) {
        bestScore = adjusted;
        bestIndex = index;
      }
    });

    ordered.push(remaining[bestIndex]);
    remaining.splice(bestIndex, 1);
  }

  return ordered;
}
/* ===================================================================== *
 *  Le vivier du deck — mis en cache par personne
 *
 *  Un vivier coûte une vingtaine d'appels TMDB. Le refaire à chaque lot de
 *  dix cartes doublerait la latence de la recharge pour rien : le modèle
 *  change à chaque carte, mais le vivier d'où il pioche peut tenir deux
 *  lots. On le refait quand il a servi deux lots, quand il a vieilli, quand
 *  la phase ou le mode change, ou quand il reste trop peu de films à servir.
 * ===================================================================== */

/**
 * Monte quand la forme ou les règles du vivier changent : les anciens se
 * refont. 2 : seuls les films visibles chez soi y entrent.
 */
const DECK_POOL_VERSION = 2;
/** Lots servis par un même vivier avant de le refaire. */
const DECK_POOL_MAX_LOTS = 2;
const DECK_POOL_MAX_AGE_MS = 6 * 3600 * 1000;
/** En dessous de ce nombre de films encore servables, on le refait. */
const DECK_POOL_MIN_FRESH = 25;
/** Taille maximale d'un vivier, loin sous la limite d'un document. */
const DECK_POOL_MAX_ROWS = 220;
/** Films vus ou adorés dont on demande les recommandations. */
const DECK_NEIGHBOR_SEEDS = 6;
/** Familles interrogées par vivier, et pendant le repérage. */
const DECK_FAMILY_QUERIES = 4;
const DECK_REPERAGE_FAMILY_QUERIES = 6;
/**
 * Sondes par genre de CinéMatch, au-delà on arrête.
 *
 * Huit films par genre, c'était imposer vingt films d'horreur à qui n'en
 * regarde pas. Trois sondes suffisent à apprendre qu'un genre est absent, et
 * pour CinéMatch, savoir qu'un genre est absent est déjà l'information utile.
 */
const DECK_COVERAGE_PROBES_PER_GENRE = 3;
/** Genres sondés par vivier au titre de la couverture. */
const DECK_COVERAGE_GENRES_PER_POOL = 2;
/** Galerie à partir de laquelle on cherche aussi sagas et têtes d'affiche. */
const DECK_FRANCHISE_MIN_GALLERY = 8;
/**
 * Pages de films en français parcourues par le vivier d'une application en
 * français, une tirée au sort par vivier. Sans cette requête, La Grande
 * Vadrouille ou Les Bronzés n'entraient presque jamais dans le vivier : les
 * familles ne cherchent le français que par la comédie et le film d'auteur,
 * et leurs votes TMDB les classent loin derrière. Ils y concourent ensuite
 * comme les autres, et reculent d'eux-mêmes chez qui les refuse.
 */
const DECK_FRENCH_PAGES = 3;

/** Une ligne du vivier, telle que Firestore la garde. */
interface DeckPoolRow extends DiscoverRow {
  original_language: string | null;
  source: SwipeSource;
  /** Familles posées par la requête qui a ramené le film. */
  tagged: string[];
  /** Films vus ou adorés qui le recommandent. */
  neighborCount: number;
}

/** Ce que la construction du vivier doit savoir de la personne. */
interface DeckPoolInput {
  model: deck.DeckModel;
  phase: deck.DeckPhase;
  mode: deck.DeckMode;
  /** Galerie, watchlist et écarts en cours : jamais dans le vivier. */
  excluded: Set<number>;
  galleryDocs: QueryDocumentSnapshot[];
  /** Films tout juste balayés « vu », pas encore écrits en galerie. */
  pendingSeenIds: number[];
  counters: SwipeCounters;
  declared: DeclaredProfile;
  watchlistSize: number;
  /** Application en français : le public français compte. */
  french: boolean;
}

/**
 * Une ligne TMDB réduite à ce que le vivier garde, sans `undefined` :
 * Firestore les refuse.
 * @param {Record<string, unknown>} raw Ligne `/discover` ou recommandation.
 * @param {SwipeSource} source Source.
 * @param {string[]} tagged Familles posées par la requête.
 * @return {?DeckPoolRow} La ligne, ou null si elle est inexploitable.
 */
function poolRowFrom(
    raw: Record<string, unknown>, source: SwipeSource, tagged: string[],
): DeckPoolRow | null {
  const id = Number(raw.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  const numberOrNull = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    id,
    title: typeof raw.title === 'string' ? raw.title : '',
    overview: typeof raw.overview === 'string' ? raw.overview : null,
    poster_path: typeof raw.poster_path === 'string' ? raw.poster_path : null,
    vote_average: numberOrNull(raw.vote_average),
    vote_count: numberOrNull(raw.vote_count),
    popularity: numberOrNull(raw.popularity),
    genre_ids: Array.isArray(raw.genre_ids) ?
      (raw.genre_ids as unknown[])
          .filter((g): g is number => typeof g === 'number') : [],
    release_date: typeof raw.release_date === 'string' && raw.release_date ?
      raw.release_date : null,
    origin_country: Array.isArray(raw.origin_country) ?
      (raw.origin_country as unknown[])
          .filter((c): c is string => typeof c === 'string') : [],
    original_language: typeof raw.original_language === 'string' ?
      raw.original_language : null,
    source,
    tagged,
    neighborCount: 0,
  };
}

/* --------------------------------------------------------------------- *
 *  Ce qu'on a le droit de servir : un vrai film, qu'on peut voir chez soi
 *
 *  Le deck demande « tu l'as vu ? ». La question n'a de sens que pour un
 *  film sorti, et la réponse « à voir » n'en a que pour un film qu'on peut
 *  regarder : un film encore en salle, une suite annoncée (Uncharted 2) ou
 *  une fiche de projet (« Untitled Michael Sequel ») ne sont pas des cartes.
 *  TMDB les renvoie pourtant dans ses recommandations et ses sagas.
 * --------------------------------------------------------------------- */

/** Votes TMDB minimum : un film que personne n'a noté, personne ne l'a vu. */
const SERVE_MIN_VOTES = 20;
/**
 * Au-delà d'un an après sa première sortie, un film est chez soi : on ne le
 * vérifie plus. En deçà, on demande à TMDB s'il est sorti en vidéo.
 */
const SERVE_SETTLED_DAYS = 365;
/** Sorties qui mettent un film à la maison : numérique, physique, télé. */
const HOME_RELEASE_TYPES = [4, 5, 6];
/**
 * Pays lus pour la sortie vidéo : la France d'abord, les États-Unis parce
 * que TMDB y est le plus complet et qu'une sortie numérique y précède
 * rarement de beaucoup la nôtre.
 */
const HOME_RELEASE_COUNTRIES = ['FR', 'US'];
/** Un film pas encore sorti en vidéo est revérifié au bout d'une semaine. */
const HOME_RECHECK_MS = 7 * 24 * 3600 * 1000;
/** Fiches de sorties payées à TMDB par appel, au plus. */
const HOME_FETCH_PER_CALL = 25;

/**
 * Un titre de fiche de projet, pas de film.
 * @param {?string} title Titre.
 * @return {boolean} Vrai pour « Untitled… » et ses équivalents.
 */
function isPlaceholderTitle(title: string | null | undefined): boolean {
  return /^\s*(untitled|sans titre|projet sans titre)\b/i.test(title ?? '');
}

/**
 * Ce qui se vérifie sur la ligne seule : une affiche, une date passée, des
 * votes, un vrai titre.
 *
 * Un nombre de votes inconnu ne refuse pas : seules les lignes relues de la
 * bibliothèque n'en ont pas (un film mis en watchlist depuis la fiche), et
 * la date de sortie suffit à les juger.
 * @param {DiscoverRow} row Ligne TMDB.
 * @param {string} today Date du jour, `YYYY-MM-DD`.
 * @param {boolean} requirePoster Exiger une affiche.
 * @return {boolean} Vrai si la ligne peut être un film servi.
 */
function looksServable(
    row: DiscoverRow, today: string, requirePoster = true,
): boolean {
  return (!requirePoster || !!row.poster_path) &&
    !!row.release_date && row.release_date <= today &&
    (row.vote_count === null || row.vote_count === undefined ||
      row.vote_count >= SERVE_MIN_VOTES) &&
    !isPlaceholderTitle(row.title);
}

/**
 * La date de sortie à la maison d'un film, d'après `/release_dates` : la plus
 * ancienne sortie numérique, physique ou télé en France ou aux États-Unis.
 * @param {Record<string, unknown>} payload Réponse TMDB.
 * @return {?string} Date `YYYY-MM-DD`, ou null si aucune n'est connue.
 */
function homeReleaseFrom(payload: Record<string, unknown>): string | null {
  const results = Array.isArray(payload.results) ? payload.results : [];
  let earliest: string | null = null;
  for (const raw of results) {
    const country = raw as {iso_3166_1?: string; release_dates?: unknown};
    if (!HOME_RELEASE_COUNTRIES.includes(country.iso_3166_1 ?? '')) continue;
    const dates = Array.isArray(country.release_dates) ?
      country.release_dates as {type?: number; release_date?: string}[] : [];
    for (const entry of dates) {
      if (!HOME_RELEASE_TYPES.includes(entry.type ?? 0)) continue;
      const day = (entry.release_date ?? '').slice(0, 10);
      if (day.length === 10 && (earliest === null || day < earliest)) {
        earliest = day;
      }
    }
  }
  return earliest;
}

/**
 * Garde les films qu'on peut servir : un vrai film, sorti, et visible chez
 * soi. Un film sorti il y a plus d'un an passe sans appel ; un film plus
 * récent doit avoir une sortie vidéo connue de TMDB, sinon il est encore en
 * salle ou pas sorti du tout, et il attend.
 *
 * La réponse est gardée dans `filmAxes/{id}`, le cache global des fiches :
 * une fois sorti en vidéo, un film le reste, et il n'est plus jamais
 * revérifié. Un film dont on n'a pas pu lire les sorties dans cet appel est
 * écarté pour ce tour : dans le doute, on ne le sert pas.
 * @param {Firestore} db Firestore.
 * @param {T[]} rows Lignes candidates.
 * @param {TMDBContext} ctx Jeton et langue.
 * @param {boolean} requirePoster Exiger une affiche : la feuille de saga
 *   sait montrer un opus sans affiche, par son titre.
 * @return {Promise<T[]>} Lignes servables, dans le même ordre.
 */
async function servableRows<T extends DiscoverRow>(
    db: Firestore, rows: T[], ctx: TMDBContext,
    requirePoster = true,
): Promise<T[]> {
  const today = todayISO();
  const settledBefore = new Date(Date.now() - SERVE_SETTLED_DAYS * 86400000)
      .toISOString().slice(0, 10);
  const basic = rows.filter((row) => looksServable(row, today, requirePoster));
  const recent = Array.from(new Set(basic
      .filter((row) => (row.release_date ?? '') > settledBefore)
      .map((row) => row.id)));
  if (recent.length === 0) return basic;

  const available = new Set<number>();
  const snaps = await db.getAll(
      ...recent.map((id) => db.collection('filmAxes').doc(String(id))));
  const missing: number[] = [];
  snaps.forEach((snap, index) => {
    const id = recent[index];
    const home = snap.get('homeReleaseDate');
    const checked = snap.get('homeCheckedAt');
    if (typeof home === 'string' && home <= today) {
      available.add(id);
    } else if (checked instanceof Timestamp &&
      Date.now() - checked.toMillis() < HOME_RECHECK_MS) {
      // Vérifié il y a moins d'une semaine, pas encore à la maison.
    } else {
      missing.push(id);
    }
  });

  const now = Timestamp.now();
  await Promise.all(missing.slice(0, HOME_FETCH_PER_CALL).map(async (id) => {
    try {
      const payload = await tmdbGET(`/movie/${id}/release_dates`, {}, ctx);
      const home = homeReleaseFrom(payload);
      if (home !== null && home <= today) available.add(id);
      await db.collection('filmAxes').doc(String(id)).set(
          {homeReleaseDate: home, homeCheckedAt: now}, {merge: true});
    } catch {
      // Fiche injoignable : le film attend le prochain tour.
    }
  }));

  return basic.filter((row) =>
    (row.release_date ?? '') <= settledBefore || available.has(row.id));
}

/**
 * Les votes d'un film tels que le moteur du deck les lit : ceux de TMDB,
 * relevés pour un film en français dans une application en français (voir
 * `deck.frenchVotes`).
 * @param {?string} originalLanguage Langue d'origine TMDB.
 * @param {?number} voteCount Votes TMDB.
 * @param {boolean} french Application en français.
 * @return {?number} Votes à lire.
 */
function deckVotes(
    originalLanguage: string | null | undefined,
    voteCount: number | null | undefined,
    french: boolean,
): number | null {
  if (!french) return voteCount ?? null;
  return deck.frenchVotes(originalLanguage ?? null, voteCount ?? null);
}

/**
 * Une ligne du vivier, dans le vocabulaire du moteur.
 * @param {DeckPoolRow} row Ligne.
 * @param {boolean} french Application en français.
 * @return {deck.DeckCandidate} Candidat.
 */
function candidateOf(row: DeckPoolRow, french = false): deck.DeckCandidate {
  return {
    id: row.id,
    source: row.source,
    neighborCount: row.neighborCount,
    genreIds: row.genre_ids ?? [],
    originalLanguage: row.original_language,
    year: yearOf(row.release_date),
    voteCount: deckVotes(row.original_language, row.vote_count, french),
    voteAverage: row.vote_average ?? null,
    taggedFamilies: row.tagged,
  };
}

/**
 * Les graines du voisinage : ce que la personne vient de balayer « vu »
 * d'abord, puis ses coups de cœur, puis ses ajouts récents, et un ancien
 * tiré au sort pour ne pas se refermer sur la dernière lubie.
 *
 * Un film recommandé par plusieurs graines est le meilleur candidat du
 * vivier : la V1 n'en tenait pas compte, et ne demandait qu'à quatre films.
 * @param {QueryDocumentSnapshot[]} docs Galerie.
 * @param {number[]} pendingSeenIds Films vus pas encore écrits.
 * @return {number[]} Graines, six au plus.
 */
function deckSeeds(
    docs: QueryDocumentSnapshot[], pendingSeenIds: number[],
): number[] {
  const millis = (value: unknown) =>
    value instanceof Timestamp ? value.toMillis() : 0;
  // Un film « pas aimé » reste vu, mais son voisinage TMDB n'est pas ce
  // qu'on veut proposer : il ne sème pas.
  const entries = docs
      .filter((doc) => !(doc.get('dislikedAt') instanceof Timestamp))
      .map((doc) => ({
        tmdbId: doc.get('tmdbId') as unknown,
        addedAt: millis(doc.get('addedAt')),
        lovedAt: millis(doc.get('lovedAt')),
      }))
      .filter((e): e is {tmdbId: number; addedAt: number; lovedAt: number} =>
        typeof e.tmdbId === 'number');
  const loved = entries.filter((e) => e.lovedAt > 0)
      .sort((a, b) => b.lovedAt - a.lovedAt)
      .map((e) => e.tmdbId);
  const recent = [...entries].sort((a, b) => b.addedAt - a.addedAt)
      .map((e) => e.tmdbId);
  const ordered = [
    ...[...pendingSeenIds].reverse().slice(0, 3),
    ...loved.slice(0, 2),
    ...recent.slice(0, 3),
    ...shuffled(recent.slice(3)).slice(0, 1),
  ];
  return Array.from(new Set(ordered)).slice(0, DECK_NEIGHBOR_SEEDS);
}

/**
 * Les familles à interroger pour ce vivier.
 *
 * - Repérage : les trois que le tirage préfère, et trois jamais sondées.
 * - Récolte et finitions : les quatre que le tirage préfère.
 * - Recentrage : les quatre où la personne a le plus de vécu, sans tirage.
 * @param {DeckPoolInput} input Personne.
 * @return {deck.Family[]} Familles.
 */
function poolFamilies(input: DeckPoolInput): deck.Family[] {
  const {model} = input;
  const banned = input.declared.bannedGenreIDs;
  const open = deck.QUERYABLE_FAMILIES.filter((f) => {
    if (deck.isClosed(model, f.key)) return false;
    const genres = f.query.genres ?? [];
    return genres.length === 0 || !genres.every((g) => banned.has(g));
  });
  const mean = (f: deck.Family) => deck.beliefOf(model, f.key).m;

  if (input.mode === 'recentrage') {
    return [...open].sort((a, b) => mean(b) - mean(a))
        .slice(0, DECK_FAMILY_QUERIES);
  }
  const draws = deck.drawFamilies(model, Math.random,
      deck.drawTemperature(input.phase, input.mode));
  const byDraw = [...open].sort((a, b) =>
    (draws.get(b.key) ?? 0) - (draws.get(a.key) ?? 0));
  if (input.phase !== 'reperage') return byDraw.slice(0, DECK_FAMILY_QUERIES);

  const chosen = byDraw.slice(0, 3);
  const untested = shuffled(open.filter((f) => {
    const b = deck.beliefOf(model, f.key);
    return b.seen + b.skipped === 0 && !chosen.includes(f);
  }));
  return [...chosen, ...untested]
      .slice(0, DECK_REPERAGE_FAMILY_QUERIES);
}

/**
 * Les genres de CinéMatch à sonder : moins de trois sondes et moins de
 * trois films en galerie. Plus, s'il manque des genres à l'Éventail à 50
 * films, les genres absents de la galerie.
 * @param {DeckPoolInput} input Personne.
 * @return {number[]} Genres, deux au plus.
 */
function coverageGenres(input: DeckPoolInput): number[] {
  const banned = input.declared.bannedGenreIDs;
  const galleryCounts = new Map<number, number>();
  for (const doc of input.galleryDocs) {
    const ids = doc.get('genreIds');
    if (!Array.isArray(ids)) continue;
    for (const id of ids) {
      if (typeof id === 'number') {
        galleryCounts.set(id, (galleryCounts.get(id) ?? 0) + 1);
      }
    }
  }
  const probes = (g: number) => {
    const key = String(g);
    return (input.counters.genreSeen[key] ?? 0) +
      (input.counters.genreSkipped[key] ?? 0) +
      (input.counters.genreWanted[key] ?? 0);
  };
  const eventailShort = input.galleryDocs.length >= 50 &&
    galleryCounts.size < 6;
  const wanted = SWIPE_COVERAGE_GENRES.filter((g) => !banned.has(g))
      .filter((g) => eventailShort ? !galleryCounts.has(g) :
        probes(g) < DECK_COVERAGE_PROBES_PER_GENRE &&
        (galleryCounts.get(g) ?? 0) < DECK_COVERAGE_PROBES_PER_GENRE);
  return shuffled(wanted).slice(0, DECK_COVERAGE_GENRES_PER_POOL);
}

/**
 * Construit un vivier.
 * @param {DeckPoolInput} input Personne.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<DeckPoolRow[]>} Lignes, dédoublonnées.
 */
async function buildDeckPool(
    input: DeckPoolInput, ctx: TMDBContext,
): Promise<DeckPoolRow[]> {
  const floor = deck.voteFloor(input.model);
  const base = {'include_adult': 'false', 'include_video': 'false',
    'sort_by': 'vote_count.desc'};
  const seeds = deckSeeds(input.galleryDocs, input.pendingSeenIds);
  const families = poolFamilies(input);
  const calm = input.phase === 'reperage' || input.mode === 'recentrage';
  const page = () => calm ? '1' : String(1 + Math.floor(Math.random() * 2));

  const familyCalls = families.map((family) => tmdbGET('/discover/movie', {
    ...base,
    ...deck.familyDiscoverParams(family),
    'vote_count.gte': String(deck.familyVoteFloor(family, floor)),
    'page': page(),
  }, ctx).then((payload) => ({family, payload})));

  const neighborCalls = seeds.map((id) =>
    tmdbGET(`/movie/${id}/recommendations`, {page: '1'}, ctx));

  const coverage = input.mode === 'normal' ? coverageGenres(input) : [];
  const coverageCalls = coverage.map((genreId) => tmdbGET('/discover/movie', {
    ...base,
    'with_genres': String(genreId),
    'vote_count.gte': '3000',
    'page': '1',
  }, ctx));

  const franchiseCall = seeds.length > 0 &&
    input.galleryDocs.length >= DECK_FRANCHISE_MIN_GALLERY ?
    fetchFranchiseAndPeopleCandidates(seeds.slice(0, 2), ctx) :
    Promise.resolve({franchise: [], people: []});

  // Les films en français, pour une application en français, tous genres
  // confondus. Le plancher suit celui de la personne, ramené à l'échelle des
  // votes relevés (`deck.FRENCH_VOTE_FACTOR`).
  const frenchCall = input.french ? tmdbGET('/discover/movie', {
    ...base,
    'with_original_language': 'fr',
    'vote_count.gte': String(Math.round(floor / deck.FRENCH_VOTE_FACTOR)),
    'page': String(1 + Math.floor(Math.random() * DECK_FRENCH_PAGES)),
  }, ctx) : Promise.resolve(null);

  const [familySettled, neighborSettled, coverageSettled,
    franchise, frenchPage] = await Promise.all([
    Promise.allSettled(familyCalls),
    Promise.allSettled(neighborCalls),
    Promise.allSettled(coverageCalls),
    franchiseCall.catch(() => ({franchise: [], people: []})),
    frenchCall.catch(() => null),
  ]);

  const today = todayISO();
  const banned = input.declared.bannedGenreIDs;
  const pool = new Map<number, DeckPoolRow>();
  const admit = (
      raw: unknown, source: SwipeSource, tagged: string[],
  ): DeckPoolRow | null => {
    if (!raw || typeof raw !== 'object') return null;
    const row = poolRowFrom(raw as Record<string, unknown>, source, tagged);
    if (!row || input.excluded.has(row.id)) return null;
    // Une sortie à venir, une fiche de projet, un film que personne n'a
    // noté : pas une carte. La sortie vidéo se vérifie une fois le vivier
    // assemblé, en un seul passage.
    if (!looksServable(row, today)) return null;
    // « Jamais de… » est un filtre dur, pas une préférence à sous-pondérer.
    if ((row.genre_ids ?? []).some((id) => banned.has(id))) return null;
    const known = pool.get(row.id);
    if (known) {
      for (const key of tagged) {
        if (!known.tagged.includes(key)) known.tagged.push(key);
      }
      return known;
    }
    pool.set(row.id, row);
    return row;
  };

  // L'ordre décide de l'étiquette d'un film ramené par plusieurs sources :
  // la plus parlante d'abord.
  for (const settled of neighborSettled) {
    for (const raw of rowsFrom(settled, 'results')) {
      const row = admit(raw, 'neighbors', []);
      if (row) row.neighborCount += 1;
    }
  }
  for (const raw of franchise.franchise) admit(raw, 'franchise', []);
  for (const raw of franchise.people) admit(raw, 'people', []);
  for (const settled of coverageSettled) {
    for (const raw of rowsFrom(settled, 'results')) admit(raw, 'coverage', []);
  }
  if (frenchPage) {
    const rows = Array.isArray(frenchPage.results) ? frenchPage.results : [];
    for (const raw of rows) admit(raw, 'france', []);
  }
  for (const settled of familySettled) {
    if (settled.status !== 'fulfilled') continue;
    const {family, payload} = settled.value;
    const rows = Array.isArray(payload.results) ? payload.results : [];
    for (const raw of rows) admit(raw, 'family', [family.key]);
  }

  return Array.from(pool.values()).slice(0, DECK_POOL_MAX_ROWS);
}

/**
 * Le vivier, réduit à ce qu'on peut voir chez soi.
 * @param {DeckPoolInput} input Personne.
 * @param {Firestore} db Firestore.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<DeckPoolRow[]>} Lignes servables.
 */
async function buildServablePool(
    input: DeckPoolInput, db: Firestore, ctx: TMDBContext,
): Promise<DeckPoolRow[]> {
  return servableRows(db, await buildDeckPool(input, ctx), ctx);
}

/**
 * Le vivier de la personne, du cache ou refait.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur.
 * @param {DeckPoolInput} input Personne.
 * @param {Set<number>} blocked Ce qui ne peut pas être servi maintenant.
 * @param {boolean} fresh Le client demande un vivier neuf (après une
 *   mosaïque, qui vient de beaucoup apprendre au modèle).
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<DeckPoolRow[]>} Lignes.
 */
async function loadDeckPool(
    db: Firestore,
    uid: string,
    input: DeckPoolInput,
    blocked: Set<number>,
    fresh: boolean,
    ctx: TMDBContext,
): Promise<DeckPoolRow[]> {
  const ref = db.collection('users').doc(uid)
      .collection('preferences').doc('deckPool');
  const snap = fresh ? null : await ref.get();
  if (snap?.exists) {
    const rows = snap.get('rows');
    const builtAt = snap.get('builtAt');
    const lots = snap.get('lots');
    const usable = snap.get('v') === DECK_POOL_VERSION &&
      Array.isArray(rows) &&
      builtAt instanceof Timestamp &&
      Date.now() - builtAt.toMillis() < DECK_POOL_MAX_AGE_MS &&
      typeof lots === 'number' && lots < DECK_POOL_MAX_LOTS &&
      snap.get('mode') === input.mode &&
      snap.get('phase') === input.phase;
    if (usable) {
      const typed = rows as DeckPoolRow[];
      const servable = typed.filter((row) => !blocked.has(row.id)).length;
      if (servable >= DECK_POOL_MIN_FRESH) {
        await ref.update({lots: FieldValue.increment(1)});
        return typed;
      }
    }
  }

  const rows = await buildServablePool(input, db, ctx);
  await ref.set({
    v: DECK_POOL_VERSION,
    builtAt: Timestamp.now(),
    lots: 1,
    mode: input.mode,
    phase: input.phase,
    rows,
  });
  return rows;
}

/**
 * Ce qu'une décision apprend au modèle, ou null si elle ne lui apprend
 * rien (une série, qui a son propre profil).
 *
 * Un « à voir » compte comme un demi-« vu » sur l'affinité seule ; une case
 * laissée vide dans une mosaïque ou une feuille compte comme un demi-« pas
 * vu ». Les décisions de la feuille de saga n'entrent pas dans le rendement
 * glissant : elles ne disent rien de la qualité du deck.
 * @param {SwipeDecisionPayload} d Décision.
 * @param {boolean} french Application en français.
 * @return {?deck.Observation} Observation.
 */
function observationOf(
    d: SwipeDecisionPayload, french = false,
): deck.Observation | null {
  if (d.item.mediaType !== 'movie') return null;
  // Ne pas avoir vu un film à l'affiche ne dit rien des goûts.
  if (d.log?.kind === 'theaters' && d.decision === 'skipped') return null;
  const voteCount = deckVotes(
      d.item.originalLanguage, d.item.voteCount, french);
  const logged = (d.log?.families ?? [])
      .filter((key) => deck.FAMILIES.some((f) => f.key === key));
  const families = logged.length > 0 ? logged : deck.familiesOf({
    genreIds: d.item.genreIds ?? [],
    originalLanguage: d.item.originalLanguage ?? null,
    year: yearOf(d.item.releaseDate),
    voteCount: d.item.voteCount ?? null,
    voteAverage: d.item.voteAverage ?? null,
  });
  const fromDeck = d.via === 'deck' || d.via === 'reserve';
  if (d.decision === 'watchlist') {
    return {families, voteCount, seen: 1,
      weight: 0.5, familiesOnly: true, fromDeck, countsForClosing: false};
  }
  return {
    families,
    voteCount,
    seen: d.decision === 'seen' ? 1 : 0,
    weight: d.soft ? 0.5 : 1,
    fromDeck,
    countsForClosing: d.via !== 'sheet' && d.via !== 'saga',
  };
}

/**
 * Le modèle de la personne, décisions encore en route comprises. Celles-ci
 * ne sont pas écrites : `recordSwipes` les apprendra pour de bon à leur
 * arrivée. Elles servent à ce que le lot demandé tienne compte des refus des
 * dernières secondes, que la V1 ignorait.
 * @param {DocumentSnapshot} profileSnap `swipeProfile`.
 * @param {SwipeDecisionPayload[]} pending Décisions en route.
 * @param {boolean} french Application en français.
 * @return {deck.DeckModel} Modèle.
 */
function modelWithPending(
    profileSnap: DocumentSnapshot,
    pending: SwipeDecisionPayload[],
    french: boolean,
): deck.DeckModel {
  const model = deck.parseModel(profileSnap.get('model'));
  for (const decision of pending) {
    const obs = observationOf(decision, french);
    if (obs) deck.learn(model, obs);
  }
  return model;
}

/**
 * Une carte du lot, telle que l'app la lit.
 * @param {SwipeCandidate} c Carte.
 * @param {number} position Rang dans le lot.
 * @param {{lotId: string, phase: string, mode: string}} meta Lot.
 * @return {Record<string, unknown>} Carte.
 */
function deckCardJSON(
    c: SwipeCandidate & {original_language?: string | null},
    position: number,
    meta: {lotId: string; phase: string; mode: string},
): Record<string, unknown> {
  return {
    ...discoverRowToJSON(c),
    media_type: 'movie',
    source: c.source,
    collection_id: c.collectionId ?? null,
    collection_total: c.collectionTotal ?? null,
    original_language: c.original_language ?? null,
    p_seen: typeof c.pSeen === 'number' ?
      Math.round(c.pSeen * 1000) / 1000 : null,
    families: c.families ?? [],
    kind: c.kind ?? 'main',
    lot_id: meta.lotId,
    phase: meta.phase,
    mode: meta.mode,
    position,
  };
}

/**
 * Identifiant court d'un lot, pour relier les décisions à ce qui a été servi.
 * @return {string} Identifiant.
 */
function newLotId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

/**
 * Ce que la Porte compte et que le choix des cartes doit savoir.
 * @param {QueryDocumentSnapshot[]} docs Galerie.
 * @return {{lovedCount: number, genreCount: number}} Comptes.
 */
function galleryFacts(
    docs: QueryDocumentSnapshot[],
): {lovedCount: number; genreCount: number} {
  let lovedCount = 0;
  const genres = new Set<number>();
  for (const doc of docs) {
    if (doc.get('lovedAt') instanceof Timestamp) lovedCount++;
    const ids = doc.get('genreIds');
    if (Array.isArray(ids)) {
      for (const id of ids) if (typeof id === 'number') genres.add(id);
    }
  }
  return {lovedCount, genreCount: genres.size};
}

/**
 * Le lot de films : vivier, notes, composition, règle des sagas.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur.
 * @param {object} args Ce que la requête a apporté.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<Record<string, unknown>>} Réponse prête à envoyer.
 */
async function buildFilmLot(
    db: Firestore,
    uid: string,
    args: {
      exclusions: Awaited<ReturnType<typeof fetchSwipeExclusions>>;
      profileSnap: DocumentSnapshot;
      declared: DeclaredProfile;
      sessionExcluded: Set<number>;
      pending: SwipeDecisionPayload[];
      mode: deck.DeckMode;
      fresh: boolean;
    },
    ctx: TMDBContext,
): Promise<Record<string, unknown>> {
  const {exclusions, declared} = args;
  const french = ctx.language === 'fr-FR';
  const pendingFilms = args.pending.filter((d) => d.item.mediaType === 'movie');
  const model = modelWithPending(args.profileSnap, pendingFilms, french);
  const pendingSeen = pendingFilms.filter((d) => d.decision === 'seen');
  const pendingSeenIds = pendingSeen.map((d) => d.item.tmdbId);
  const gallerySize = exclusions.galleryDocs.length + pendingSeenIds.length;
  const phase = deck.phaseOf(model, gallerySize);

  const blocked = new Set<number>(exclusions.excluded);
  for (const id of args.sessionExcluded) blocked.add(id);
  for (const d of pendingFilms) blocked.add(d.item.tmdbId);

  const input: DeckPoolInput = {
    model,
    phase,
    mode: args.mode,
    excluded: exclusions.excluded,
    galleryDocs: exclusions.galleryDocs,
    // Un « pas aimé » en route est vu, mais ne sème pas (voir `deckSeeds`).
    pendingSeenIds: pendingSeen.filter((d) => !d.disliked)
        .map((d) => d.item.tmdbId),
    counters: parseSwipeCounters(args.profileSnap),
    declared,
    watchlistSize: exclusions.watchlistSize,
    french,
  };
  const rows = await loadDeckPool(db, uid, input, blocked, args.fresh, ctx);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const facts = galleryFacts(exclusions.galleryDocs);

  const lotContext: deck.LotContext = {
    model,
    phase,
    mode: args.mode,
    gallerySize,
    lovedCount: facts.lovedCount,
    watchlistSize: exclusions.watchlistSize,
    galleryGenreCount: facts.genreCount,
    rolling: deck.rollingYield(model.recent),
    random: Math.random,
  };
  const scored = deck.scoreCandidates(
      rows.filter((row) => !blocked.has(row.id))
          .map((row) => candidateOf(row, french)),
      lotContext,
  );
  const lot = deck.composeLot(scored, lotContext);

  const asSwipe = (c: deck.ScoredCandidate): SwipeCandidate => {
    const row = byId.get(c.id) as DeckPoolRow;
    return {
      ...row,
      score: c.value,
      pSeen: c.pSeen,
      families: c.families,
      kind: c.kind,
    };
  };
  // La règle de saga passe sur le lot, puis sur la réserve en sachant ce
  // que le lot a déjà pris : une saga ne paraît qu'une fois.
  // La règle de saga peut remplacer une carte par un opus que le vivier n'a
  // pas vérifié : le lot repasse par la même porte.
  const cards = await servableRows(db,
      await applySagaRule(db, lot.cards.map(asSwipe), blocked, ctx), ctx);
  const reserveBlocked = new Set(blocked);
  for (const c of cards) reserveBlocked.add(c.id);
  // Les sagas du lot : sans elles, la réserve pouvait garder la suite d'une
  // saga dont le lot sert déjà le premier opus.
  const lotSagas = new Set(cards.map((c) => c.collectionId)
      .filter((id): id is number => typeof id === 'number'));
  const reserve = (await servableRows(db, await applySagaRule(
      db, lot.reserve.map(asSwipe), reserveBlocked, ctx, lotSagas,
  ), ctx)).filter((c) => !cards.some((card) => card.id === c.id));

  const meta = {lotId: newLotId(), phase, mode: args.mode};
  const served = new Set([...reserveBlocked, ...reserve.map((c) => c.id)]);
  const theaters = cards.length > 0 ?
    await theaterCards(served, declared, ctx) : [];
  const shown = withTheaters(cards.map((c, i) => deckCardJSON(c, i, meta)),
      theaters.map((c, i) => deckCardJSON(c, i, meta)));
  if (cards.length === 0) {
    logger.info('getSwipeFeed: empty deck', {
      uid, poolSize: rows.length, gallerySize, phase, mode: args.mode,
      sessionExcluded: args.sessionExcluded.size,
    });
  }
  return {
    cards: shown,
    reserve: reserve.map((c, i) => deckCardJSON(c, i, meta)),
    gallery_size: exclusions.galleryDocs.length,
    exhausted: cards.length === 0,
    lot_id: meta.lotId,
    phase,
    mode: args.mode,
    // La mosaïque de départ, à la première ouverture de Découvrir. Pas pour
    // un compte qui a déjà une galerie fournie : il n'en a plus besoin.
    start_grid: !model.startGridDone && exclusions.galleryDocs.length < 30 &&
      model.n < 10,
  };
}

/** Un film à l'affiche toutes les tant de cartes. */
const THEATER_SPACING = 10;
/** Films à l'affiche dans un même lot, au plus. */
const THEATERS_PER_LOT = 3;

/**
 * Les films à l'affiche à glisser dans le lot. Ils ne passent ni par le
 * modèle ni par `servableRows`, qui écarte exprès ce qui n'est pas encore
 * visible chez soi : ici c'est le sujet. Ni les films déjà vus, à voir ou
 * refusés, ni les genres bannis.
 * @param {Set<number>} blocked Films à ne pas servir.
 * @param {DeclaredProfile} declared Réponses de la personne.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<SwipeCandidate[]>} Les plus populaires d'abord. Vide si
 *   TMDB ne répond pas : le lot part sans eux.
 */
async function theaterCards(
    blocked: Set<number>, declared: DeclaredProfile, ctx: TMDBContext,
): Promise<SwipeCandidate[]> {
  const rows = await fetchInTheaters(ctx).catch(() => []);
  const today = todayISO();
  return rows
      .filter((row) => !blocked.has(row.id) &&
        looksServable(row, today, true) &&
        !(row.genre_ids ?? []).some((id) => declared.bannedGenreIDs.has(id)))
      .slice(0, THEATERS_PER_LOT)
      .map((row) => ({
        ...row, source: 'theaters' as const, kind: 'theaters', score: 0,
      }));
}

/**
 * Glisse les films à l'affiche parmi les cartes : le premier en cinquième
 * position, les suivants toutes les dix. Un lot trop court pour un rang n'en
 * reçoit pas à ce rang.
 * @param {T[]} cards Cartes du lot.
 * @param {T[]} theaters Films à l'affiche.
 * @return {T[]} Le lot complété.
 */
function withTheaters<T>(cards: T[], theaters: T[]): T[] {
  const lot = [...cards];
  theaters.forEach((film, index) => {
    const at = THEATER_SPACING / 2 - 1 + index * THEATER_SPACING;
    if (at <= lot.length) lot.splice(at, 0, film);
  });
  return lot.map((card, position) => ({...card, position}));
}

/* ===================================================================== *
 *  Les sagas — le premier opus d'abord
 *
 *  Deux règles, et elles font gagner plus de temps que tout le reste du
 *  moteur réuni.
 *
 *  1. Un opus de milieu de saga ne se demande pas. « Tu as vu le
 *     Prisonnier d'Azkaban ? » est une mauvaise question : si la réponse est
 *     oui, les sept autres restent à demander un par un ; si c'est non, on
 *     ne sait pas si la personne connaît la saga. Le premier opus, lui,
 *     tranche les deux d'un coup — c'est le plus vu de sa saga, et sa
 *     réponse vaut pour la suite.
 *  2. Une saga ne paraît qu'une fois par lot. Trois Harry Potter dans
 *     vingt-cinq cartes, c'est trois cartes pour une information.
 *
 *  Le coût : `/discover` et `/recommendations` ne disent pas à quelle saga
 *  appartient un film, seule la fiche le dit. On le résout donc une fois par
 *  film, dans `filmAxes`, le cache global des fiches partagé par tous les
 *  comptes (son nom date des huit axes qu'il portait).
 * ===================================================================== */

/** Une saga et ses opus, triés par date de sortie. */
interface SagaCache {
  id: number;
  name: string;
  parts: DiscoverRow[];
}

/**
 * Normalise une partie de saga pour Firestore : pas d'`undefined`, et rien
 * de plus que ce dont une carte a besoin.
 * @param {Record<string, unknown>} raw Partie brute de `/collection/{id}`.
 * @return {?DiscoverRow} Ligne exploitable, ou null si l'id manque.
 */
function sagaPartFrom(raw: Record<string, unknown>): DiscoverRow | null {
  const id = Number(raw.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  return {
    id,
    title: typeof raw.title === 'string' ? raw.title : '',
    overview: typeof raw.overview === 'string' ? raw.overview : null,
    poster_path: typeof raw.poster_path === 'string' ? raw.poster_path : null,
    vote_average: typeof raw.vote_average === 'number' ?
      raw.vote_average : null,
    vote_count: typeof raw.vote_count === 'number' ? raw.vote_count : null,
    popularity: typeof raw.popularity === 'number' ? raw.popularity : null,
    genre_ids: Array.isArray(raw.genre_ids) ?
      (raw.genre_ids as unknown[])
          .filter((g): g is number => typeof g === 'number') : [],
    release_date: typeof raw.release_date === 'string' && raw.release_date ?
      raw.release_date : null,
    origin_country: [],
  };
}

/** Le temps qu'une saga rangée sert avant d'être relue chez TMDB. */
const SAGA_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/**
 * Le document d'une saga. Ses titres et ses résumés sont dans une langue :
 * l'anglais a le sien, sans quoi le premier lecteur choisirait pour tous.
 * @param {Firestore} db Firestore.
 * @param {number} collectionId Identifiant TMDB de la saga.
 * @param {string} language Langue de la requête en cours.
 * @return {DocumentReference} Le document.
 */
function sagaRef(
    db: Firestore, collectionId: number, language: string,
): DocumentReference {
  const suffix = language === DEFAULT_LANGUAGE ? '' : `-${language}`;
  return db.collection('collections').doc(`${collectionId}${suffix}`);
}

/**
 * Charge une saga, du cache Firestore ou de TMDB.
 *
 * Relue au bout de trente jours : sans cela, une suite sortie après le
 * premier passage n'apparaissait jamais, et TMDB interdit de garder ses
 * données plus de six mois. Si TMDB ne répond pas, l'ancienne sert encore.
 * @param {Firestore} db Firestore.
 * @param {number} collectionId Identifiant TMDB de la saga.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<?SagaCache>} La saga, ou null si TMDB ne la rend pas.
 */
async function loadSaga(
    db: Firestore,
    collectionId: number,
    ctx: TMDBContext,
): Promise<SagaCache | null> {
  const ref = sagaRef(db, collectionId, ctx.language);
  const cached = await ref.get();
  let kept: SagaCache | null = null;
  if (cached.exists && Array.isArray(cached.get('parts'))) {
    kept = {
      id: collectionId,
      name: typeof cached.get('name') === 'string' ? cached.get('name') : '',
      parts: cached.get('parts') as DiscoverRow[],
    };
    const updatedAt = millisOf(cached.get('updatedAt')) ?? 0;
    if (Date.now() - updatedAt < SAGA_MAX_AGE_MS) return kept;
  }

  let payload: Record<string, unknown>;
  try {
    payload = await tmdbGET(`/collection/${collectionId}`, {}, ctx);
  } catch {
    return kept;
  }
  const raw = Array.isArray(payload.parts) ?
    payload.parts as Record<string, unknown>[] : [];
  const parts = raw
      .map(sagaPartFrom)
      .filter((part): part is DiscoverRow => part !== null)
      // Sans date de sortie, un opus ne peut pas prétendre être le premier :
      // il passe derrière ceux qui en ont une.
      .sort((a, b) =>
        (a.release_date ?? '9999').localeCompare(b.release_date ?? '9999'));
  if (parts.length === 0) return kept;

  const saga: SagaCache = {
    id: collectionId,
    name: typeof payload.name === 'string' ? payload.name : '',
    parts,
  };
  await ref.set({
    name: saga.name,
    parts: saga.parts,
    updatedAt: Timestamp.now(),
  });
  return saga;
}

/**
 * À quelle saga appartient chacun de ces films.
 *
 * Lit le cache global d'abord, ne paie TMDB que pour les manques, et plafonne
 * ce qu'il paie : un lot ne doit pas doubler son coût réseau parce que le
 * cache est froid. Les manques non résolus ce tour-ci le seront au suivant.
 * @param {Firestore} db Firestore.
 * @param {number[]} tmdbIds Films à résoudre.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Map<number, ?number>>} Saga de chaque film, null si isolé.
 */
async function resolveSagaIds(
    db: Firestore,
    tmdbIds: number[],
    ctx: TMDBContext,
): Promise<Map<number, number | null>> {
  const resolved = new Map<number, number | null>();
  const unique = Array.from(new Set(tmdbIds));
  if (unique.length === 0) return resolved;

  const refs = unique.map((id) =>
    db.collection('filmAxes').doc(String(id)));
  const snaps = await db.getAll(...refs);
  const missing: number[] = [];
  snaps.forEach((snap, index) => {
    const id = unique[index];
    // `sagaAt` est le témoin de résolution, et non `collectionId` : un film
    // isolé y vaut `null`, qu'on ne saurait pas distinguer d'un champ absent.
    if (snap.exists && snap.get('sagaAt') !== undefined) {
      const value = snap.get('collectionId');
      resolved.set(id, typeof value === 'number' ? value : null);
    } else {
      missing.push(id);
    }
  });

  const now = Timestamp.now();
  await Promise.all(
      missing.slice(0, SWIPE_SAGA_RESOLVE_PER_BATCH).map(async (id) => {
        try {
          const detail = await tmdbGET(`/movie/${id}`, {}, ctx);
          const collection = detail.belongs_to_collection as
            {id?: number} | null | undefined;
          const collectionId = collection && typeof collection.id === 'number' ?
            collection.id : null;
          resolved.set(id, collectionId);
          await db.collection('filmAxes').doc(String(id))
              .set({collectionId, sagaAt: now}, {merge: true});
        } catch {
          // Une fiche injoignable laisse le film tel quel : il sera servi
          // sans sa saga, et résolu au prochain passage.
        }
      }),
  );
  return resolved;
}

/**
 * Le premier opus encore à demander d'une saga.
 * @param {SagaCache} saga La saga.
 * @param {Set<number>} blocked Films déjà classés, en attente ou déjà servis.
 * @param {string} today Date du jour au format `YYYY-MM-DD`.
 * @return {?DiscoverRow} L'opus à servir, ou null s'il n'en reste aucun.
 */
function sagaHead(
    saga: SagaCache, blocked: Set<number>, today: string,
): DiscoverRow | null {
  for (const part of saga.parts) {
    if (blocked.has(part.id)) continue;
    if (!part.poster_path) continue;
    // Une suite annoncée n'est pas une carte : personne ne peut l'avoir vue.
    if (!part.release_date || part.release_date > today) continue;
    return part;
  }
  return null;
}

/**
 * Applique les deux règles de saga au lot composé.
 *
 * Un opus de milieu de saga est **remplacé** par le premier qui reste à
 * demander, à la même place et avec le même score ; les doublons de saga
 * disparaissent. Le lot peut donc rendre moins de cartes qu'il n'en avait :
 * c'est voulu, et le client recharge bien avant d'être à sec.
 * @param {Firestore} db Firestore.
 * @param {SwipeCandidate[]} deck Lot composé, dans l'ordre d'affichage.
 * @param {Set<number>} blocked Films déjà classés, en attente ou déjà servis.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {Set<number>} servedSagas Sagas déjà servies ailleurs (le lot,
 *   quand la règle passe sur la réserve).
 * @return {Promise<SwipeCandidate[]>} Lot corrigé.
 */
async function applySagaRule(
    db: Firestore,
    deck: SwipeCandidate[],
    blocked: Set<number>,
    ctx: TMDBContext,
    servedSagas: Set<number> = new Set(),
): Promise<SwipeCandidate[]> {
  if (deck.length === 0) return deck;

  const sagaByFilm = await resolveSagaIds(db, deck.map((c) => c.id), ctx);
  const sagaIds = Array.from(new Set(
      Array.from(sagaByFilm.values())
          .filter((id): id is number => typeof id === 'number'),
  ));
  const sagas = new Map<number, SagaCache>();
  await Promise.all(sagaIds.map(async (id) => {
    const saga = await loadSaga(db, id, ctx);
    if (saga) sagas.set(id, saga);
  }));

  const today = new Date().toISOString().slice(0, 10);
  const out: SwipeCandidate[] = [];
  const served = new Set<number>(servedSagas);
  const shown = new Set<number>();

  for (const card of deck) {
    const sagaId = sagaByFilm.get(card.id) ?? null;
    if (sagaId === null) {
      out.push(card);
      shown.add(card.id);
      continue;
    }
    if (served.has(sagaId)) continue;
    served.add(sagaId);

    const saga = sagas.get(sagaId);
    if (!saga) {
      out.push({...card, collectionId: sagaId});
      shown.add(card.id);
      continue;
    }
    const head = sagaHead(saga, blocked, today);
    if (!head || head.id === card.id || shown.has(head.id)) {
      out.push({
        ...card, collectionId: sagaId, collectionTotal: saga.parts.length,
      });
      shown.add(card.id);
      continue;
    }
    out.push({
      ...head,
      // La carte vient désormais de la règle de saga, et le dire sert à lire
      // les logs : un lot où tout est `franchise` est un lot de rattrapage.
      source: 'franchise',
      score: card.score,
      // Le premier opus hérite de ce que le moteur pensait de celui qu'il
      // remplace : même saga, mêmes familles, et il est plus vu que lui.
      pSeen: card.pSeen,
      families: card.families,
      kind: card.kind,
      collectionId: sagaId,
      collectionTotal: saga.parts.length,
    });
    shown.add(head.id);
  }
  return out;
}

/**
 * Les opus à mettre en cooldown après un « pas vu » sur une tête de saga.
 *
 * Ne lit que le cache, jamais TMDB : un film ne peut être écarté que s'il a
 * été servi, et le deck a donc déjà résolu sa saga en le servant. Si le cache
 * ne sait rien, on ne propage rien — c'est un raccourci, pas une obligation.
 * @param {Firestore} db Firestore.
 * @param {{id: string, tmdbId: number}[]} skipped Films écartés dans ce lot.
 * @return {Promise<number[]>} ids TMDB des autres opus à refroidir.
 */
async function sagaSiblingsToCool(
    db: Firestore,
    skipped: {id: string; tmdbId: number}[],
): Promise<number[]> {
  if (skipped.length === 0) return [];

  const refs = skipped.map((entry) =>
    db.collection('filmAxes').doc(String(entry.tmdbId)));
  const snaps = await db.getAll(...refs);

  const heads: {tmdbId: number; collectionId: number}[] = [];
  snaps.forEach((snap, index) => {
    const collectionId = snap.exists ? snap.get('collectionId') : null;
    if (typeof collectionId !== 'number') return;
    heads.push({tmdbId: skipped[index].tmdbId, collectionId});
  });
  if (heads.length === 0) return [];

  const chosen = heads.slice(0, SWIPE_SAGA_SKIP_PROPAGATION);
  // Les dates de sortie suffisent ici : l'une ou l'autre langue convient.
  const sagaSnaps = await db.getAll(...chosen.flatMap((entry) =>
    SUPPORTED_LANGUAGES.map((language) =>
      sagaRef(db, entry.collectionId, language))));

  const skippedIds = new Set(skipped.map((entry) => entry.tmdbId));
  const siblings = new Set<number>();
  chosen.forEach((entry, index) => {
    const first = index * SUPPORTED_LANGUAGES.length;
    const parts = sagaSnaps
        .slice(first, first + SUPPORTED_LANGUAGES.length)
        .map((snap) => snap.get('parts') as unknown)
        .find((value) => Array.isArray(value));
    if (!Array.isArray(parts) || parts.length < 2) return;
    const released = (parts as DiscoverRow[])
        .filter((part) => typeof part.release_date === 'string');
    // Seul le premier opus parle pour les autres. « Pas vu Fury Road » ne dit
    // rien de « Mad Max 1 », et un deuxième opus ne dit rien du premier.
    if (released[0]?.id !== entry.tmdbId) return;
    for (const part of released.slice(1)) {
      if (!skippedIds.has(part.id)) siblings.add(part.id);
    }
  });
  return Array.from(siblings);
}

/**
 * Les opus d'une saga, pour la feuille qui propose d'ajouter les autres.
 *
 * Même cache que le deck, donc le plus souvent aucun appel TMDB.
 */
export const getCollection = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const id = Number(req.query.id);
        if (!Number.isFinite(id) || id <= 0) {
          res.status(400).json({error: 'invalid_id'});
          return;
        }

        const db = getAdmin().firestore();
        const ctx = tmdb(req, res);
        const saga = await loadSaga(db, id, ctx);
        if (!saga) {
          res.status(404).json({error: 'collection_not_found'});
          return;
        }

        // Les opus qu'on peut voir chez soi : ni la suite annoncée, ni celle
        // qui est encore en salle.
        res.status(200).json({
          id: saga.id,
          name: saga.name,
          parts: (await servableRows(db, saga.parts, ctx, false))
              .map(discoverRowToJSON),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getCollection failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Sagas rendues par appel, et lues de front chez TMDB à froid. */
const COLLECTIONS_PER_CALL = 50;
const COLLECTIONS_PARALLEL = 10;

/**
 * Plusieurs sagas d'un coup, pour ranger la Galerie par saga et dire ce qui
 * manque à chacune. Une saga que TMDB ne rend pas est absente de la réponse.
 */
export const getCollections = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const ids = Array.from(new Set(String(req.query.ids ?? '').split(',')
            .map(Number)
            .filter((id) => Number.isInteger(id) && id > 0)));
        if (ids.length === 0 || ids.length > COLLECTIONS_PER_CALL) {
          res.status(400).json({error: 'invalid_ids'});
          return;
        }

        const db = getAdmin().firestore();
        const ctx = tmdb(req, res);
        const sagas: SagaCache[] = [];
        for (let at = 0; at < ids.length; at += COLLECTIONS_PARALLEL) {
          const loaded = await Promise.all(
              ids.slice(at, at + COLLECTIONS_PARALLEL)
                  .map((id) => loadSaga(db, id, ctx)));
          for (const saga of loaded) if (saga) sagas.push(saga);
        }

        // Un seul contrôle des sorties pour toutes : la même règle que
        // `getCollection`, sans une lecture par saga.
        const served = new Set((await servableRows(
            db, sagas.flatMap((saga) => saga.parts), ctx, false))
            .map((part) => part.id));
        res.status(200).json({
          sagas: sagas.map((saga) => ({
            id: saga.id,
            name: saga.name,
            parts: saga.parts.filter((part) => served.has(part.id))
                .map(discoverRowToJSON),
          })),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getCollections failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  La filmographie d'un acteur, ouverte depuis le casting d'une fiche
 * ===================================================================== */

/**
 * Les genres TMDB des émissions où un acteur paraît sous son propre nom :
 * talk-shows, journaux, téléréalité. Ce ne sont pas des rôles, et une
 * actrice connue en compte des dizaines.
 */
const PERSON_NON_ROLE_TV_GENRES = new Set([10763, 10764, 10767]);

/**
 * Le nom du rôle, sans les mentions de TMDB : « Narrator (voice)
 * (uncredited) » devient « Narrator ». Elles restent en anglais dans toutes
 * les langues.
 * @param {unknown} raw Le champ `character` de TMDB.
 * @return {string | null} Le rôle, ou rien s'il ne restait que la mention.
 */
function roleName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s*\([^()]*\)/g, '').replace(/\s+/g, ' ').trim();
  return name.length > 0 ? name : null;
}

/** Un rôle « dans son propre rôle » : cérémonies, making-of, documentaires. */
const PERSON_SELF_ROLE =
  /\b(self|himself|herself|themselves|lui-même|elle-même)\b/i;

/** Au-delà, la liste ne se lit plus : on garde les plus récents. */
const PERSON_CREDITS_LIMIT = 400;

/** Un film ou une série de la filmographie, tel que l'app le lit. */
interface PersonCredit {
  media_type: 'movie' | 'tv';
  id: number;
  title: string;
  overview: string | null;
  poster_path: string | null;
  vote_average: number | null;
  vote_count: number | null;
  genre_ids: number[];
  release_date: string | null;
  character: string | null;
}

/** La réponse de `getPersonCredits`. */
interface PersonCreditsJSON {
  id: number;
  name: string;
  profile_path: string | null;
  credits: PersonCredit[];
}

/**
 * Lit la réponse TMDB d'une personne et de ses `combined_credits`.
 *
 * On ne garde que les rôles : un film ou une série où l'acteur joue un
 * personnage. Un même titre revient une fois par rôle chez TMDB ; il n'en
 * reste qu'une ligne, qui nomme les personnages ensemble. Les plus récents
 * passent en tête, les titres sans date à la fin.
 * @param {Record<string, unknown>} data Réponse brute de `/person/{id}`.
 * @return {PersonCreditsJSON} La filmographie, prête à servir.
 */
function personCreditsJSON(data: Record<string, unknown>): PersonCreditsJSON {
  const combined = data.combined_credits as {cast?: unknown} | undefined;
  const raw = Array.isArray(combined?.cast) ?
    combined?.cast as Record<string, unknown>[] : [];

  const byKey = new Map<string, PersonCredit>();
  for (const entry of raw) {
    const mediaType = entry.media_type;
    if (mediaType !== 'movie' && mediaType !== 'tv') continue;
    if (entry.adult === true) continue;
    const id = entry.id;
    if (typeof id !== 'number' || !Number.isInteger(id)) continue;

    const title = mediaType === 'movie' ? entry.title : entry.name;
    if (typeof title !== 'string' || title.length === 0) continue;

    const genreIds = Array.isArray(entry.genre_ids) ?
      (entry.genre_ids as unknown[])
          .filter((g): g is number => typeof g === 'number') : [];
    if (mediaType === 'tv' &&
        genreIds.some((g) => PERSON_NON_ROLE_TV_GENRES.has(g))) {
      continue;
    }

    const character = roleName(entry.character);
    if (character && PERSON_SELF_ROLE.test(character)) continue;

    const key = `${mediaType}-${id}`;
    const known = byKey.get(key);
    if (known) {
      if (character && known.character !== character &&
          !(known.character ?? '').split(' / ').includes(character)) {
        known.character = known.character ?
          `${known.character} / ${character}` : character;
      }
      continue;
    }

    const date = mediaType === 'movie' ?
      entry.release_date : entry.first_air_date;
    byKey.set(key, {
      media_type: mediaType,
      id,
      title,
      overview: typeof entry.overview === 'string' && entry.overview ?
        entry.overview : null,
      poster_path: typeof entry.poster_path === 'string' ?
        entry.poster_path : null,
      vote_average: typeof entry.vote_average === 'number' ?
        entry.vote_average : null,
      vote_count: typeof entry.vote_count === 'number' ?
        entry.vote_count : null,
      genre_ids: genreIds,
      release_date: typeof date === 'string' && date.length >= 4 ?
        date : null,
      character,
    });
  }

  // Les dates TMDB sont des chaînes `YYYY-MM-DD` : elles se comparent
  // comme des chaînes.
  const credits = Array.from(byKey.values()).sort((a, b) => {
    if (a.release_date === b.release_date) return 0;
    if (a.release_date === null) return 1;
    if (b.release_date === null) return -1;
    return a.release_date < b.release_date ? 1 : -1;
  }).slice(0, PERSON_CREDITS_LIMIT);

  return {
    id: typeof data.id === 'number' ? data.id : 0,
    name: typeof data.name === 'string' ? data.name : '',
    profile_path: typeof data.profile_path === 'string' ?
      data.profile_path : null,
    credits,
  };
}

/**
 * Les films et séries où un acteur a joué, pour la feuille qui s'ouvre
 * depuis le casting. Un seul appel TMDB, mis en cache comme une fiche.
 */
export const getPersonCredits = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const idRaw = Number(req.query.id);
        if (!Number.isFinite(idRaw) || idRaw <= 0) {
          res.status(400).json({error: 'invalid_id'});
          return;
        }

        const data = await tmdbShared(`/person/${Math.floor(idRaw)}`,
            {append_to_response: 'combined_credits'}, tmdb(req, res));
        res.status(200).json(personCreditsJSON(data));
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getPersonCredits failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Charge les ids à exclure : galerie, watchlist, et films écartés dont le
 * cooldown court encore. `resurfaceAt` étant calculé à l'écriture, l'exclusion
 * tient en une seule requête indexée.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur authentifié.
 * @return {Promise<{excluded: Set<number>,
 *   galleryDocs: QueryDocumentSnapshot[]}>} Exclusions et
 *   documents de galerie (réutilisés pour bâtir le profil).
 */
async function fetchSwipeExclusions(
    db: Firestore,
    uid: string,
): Promise<{
  excluded: Set<number>;
  tvExcluded: Set<number>;
  galleryDocs: QueryDocumentSnapshot[];
  tvGalleryDocs: QueryDocumentSnapshot[];
  watchlistSize: number;
}> {
  const userRef = db.collection('users').doc(uid);
  const now = Timestamp.now();

  const [
    gallerySnap, watchlistSnap, tvGallerySnap, tvWatchlistSnap, skipsSnap,
    abandons,
  ] = await Promise.all([
    filmsIn(userRef.collection('gallery')).get(),
    filmsIn(userRef.collection('watchlist')).get(),
    userRef.collection('gallery').where('mediaType', '==', 'tv').get(),
    userRef.collection('watchlist').where('mediaType', '==', 'tv').get(),
    userRef.collection('swipeSkips')
        .where('resurfaceAt', '>', now)
        .limit(SWIPE_MAX_ACTIVE_SKIPS)
        .get(),
    loadSeriesAbandons(userRef),
  ]);

  // Deux ensembles, jamais un : la série 1399 et le film 1399 n'ont rien à
  // voir. Une série est écartée dès qu'une de ses saisons est rangée — le
  // deck demande si on la connaît, et cette question a déjà sa réponse.
  const excluded = new Set<number>();
  const tvExcluded = new Set<number>();
  const add = (target: Set<number>, doc: DocumentSnapshot) => {
    const id = doc.get('tmdbId');
    if (typeof id === 'number') target.add(id);
  };
  for (const doc of gallerySnap.docs) add(excluded, doc);
  for (const doc of watchlistSnap.docs) add(excluded, doc);
  for (const doc of tvGallerySnap.docs) add(tvExcluded, doc);
  for (const doc of tvWatchlistSnap.docs) add(tvExcluded, doc);
  for (const id of abandons) tvExcluded.add(id);
  // Les écarts antérieurs aux séries n'ont pas de `mediaType` : ce sont tous
  // des films. Ceux écrits avant la durée fixe portent parfois un
  // `resurfaceAt` à six mois ou un an : c'est la date du skip qui décide,
  // pour qu'ils soient oubliés comme les autres.
  const forgottenBefore = now.toMillis() - SWIPE_SKIP_COOLDOWN_MS;
  for (const doc of skipsSnap.docs) {
    const skippedAt = doc.get('lastSkippedAt');
    if (skippedAt instanceof Timestamp &&
      skippedAt.toMillis() < forgottenBefore) continue;
    add(doc.get('mediaType') === 'tv' ? tvExcluded : excluded, doc);
  }

  return {
    excluded,
    tvExcluded,
    galleryDocs: gallerySnap.docs,
    tvGalleryDocs: tvGallerySnap.docs,
    // Les films seuls : la Promesse de la Porte des films ne compte qu'eux.
    watchlistSize: watchlistSnap.size,
  };
}

/* ===================================================================== *
 *  Les fiches des séries — un cache partagé, comme `filmAxes`
 *
 *  Le deck des séries et le moteur des séries lisent la même chose : le
 *  nombre de saisons sorties, le statut, le type, la durée d'un épisode, les
 *  plateformes et la classification. Tout
 *  vient d'une seule fiche TMDB, payée une fois par série pour tous les
 *  comptes, et rafraîchie au bout de deux semaines : une série vivante
 *  change de saison, de statut et de plateforme.
 * ===================================================================== */

/**
 * Monte quand le calcul d'une fiche change : les anciennes se refont. 2 : la
 * fiche CinéMatch (créateurs, acteurs, mots-clés).
 */
const TV_META_VERSION = 2;
/** Ce que la fiche d'une série doit rapporter en un appel. */
const TV_META_APPEND =
  'videos,watch/providers,keywords,content_ratings,aggregate_credits';
const TV_META_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
/**
 * La fiction seule. Une téléréalité, un talk-show ou un journal n'a ni
 * histoire ni axes, et le dire « vu » n'apprend rien de ce qu'on aime.
 */
const TV_KEPT_TYPES = new Set(['Scripted', 'Miniseries']);
/** Jeunesse, actualités, téléréalité, talk-show : hors du vivier. */
const TV_EXCLUDED_GENRES = [10762, 10763, 10764, 10767];

/** Ce que la bibliothèque des séries sait d'une série. */
interface TvMeta {
  id: number;
  name: string;
  overview: string | null;
  posterPath: string | null;
  firstAirDate: string | null;
  voteCount: number;
  voteAverage: number | null;
  genreIds: number[];
  /** Durée d'un épisode, en minutes. */
  episodeRuntime: number | null;
  /** Saisons dont le premier épisode est sorti. */
  seasonCount: number;
  /** Épisodes de ces saisons. */
  episodeCount: number;
  status: 'ended' | 'returning' | 'canceled' | null;
  type: string | null;
  providerIds: number[];
  certification: string | null;
  trailerKey: string | null;
  /** La fiche CinéMatch : créateurs, acteurs, mots-clés. */
  fiche?: fiche.Fiche;
}

/**
 * Lit le statut TMDB dans le vocabulaire du moteur. « En production »,
 * « prévue », « pilote » : la série continue.
 * @param {unknown} raw Statut TMDB.
 * @return {?string} Statut normalisé.
 */
function tvStatusOf(raw: unknown): TvMeta['status'] {
  if (raw === 'Ended') return 'ended';
  if (raw === 'Canceled') return 'canceled';
  if (typeof raw === 'string' && raw.length > 0) return 'returning';
  return null;
}

/**
 * Une fiche de série, depuis `/tv/{id}` et ses compléments. Ses genres sont
 * ramenés aux genres de films, pour que la fiche se compare à celles des
 * films.
 * @param {Record<string, unknown>} detail Fiche TMDB.
 * @param {string} language Langue de la bande-annonce, `fr-FR`.
 * @return {TvMeta} La fiche normalisée.
 */
function tvMetaFromDetail(
    detail: Record<string, unknown>, language: string,
): TvMeta {
  const today = todayISO();
  const seasons = series.listSeasons(detail.seasons)
      .filter((s) => s.air_date !== null && s.air_date <= today);
  const genreIds = series.normalizeTvGenres(detail.genres);
  const runtimes = Array.isArray(detail.episode_run_time) ?
    (detail.episode_run_time as unknown[])
        .filter((v): v is number => typeof v === 'number') : [];
  // À défaut de durée déclarée, le dernier épisode diffusé : il penche vers
  // un final plus long, mais le moteur n'en tire qu'un format — court,
  // moyen, long — et une durée approchée vaut mieux qu'un filtre aveugle.
  const lastEpisode = detail.last_episode_to_air as
    {runtime?: unknown} | null | undefined;
  const episodeRuntime = series.median(runtimes) ??
    (typeof lastEpisode?.runtime === 'number' && lastEpisode.runtime > 0 ?
      lastEpisode.runtime : null);
  const ratings = (detail.content_ratings as {results?: unknown})?.results;
  const french = Array.isArray(ratings) ?
    (ratings as {iso_3166_1?: unknown; rating?: unknown}[])
        .find((r) => r.iso_3166_1 === 'FR') : undefined;
  const voteCount =
    typeof detail.vote_count === 'number' ? detail.vote_count : 0;

  return {
    id: Number(detail.id),
    name: typeof detail.name === 'string' ? detail.name : '',
    overview: typeof detail.overview === 'string' && detail.overview ?
      detail.overview : null,
    posterPath: typeof detail.poster_path === 'string' ?
      detail.poster_path : null,
    firstAirDate: typeof detail.first_air_date === 'string' &&
      detail.first_air_date ? detail.first_air_date : null,
    voteCount,
    voteAverage: typeof detail.vote_average === 'number' &&
      detail.vote_average > 0 ? detail.vote_average : null,
    genreIds,
    episodeRuntime,
    seasonCount: seasons.length,
    episodeCount: seasons.reduce((sum, s) => sum + s.episode_count, 0),
    status: tvStatusOf(detail.status),
    type: typeof detail.type === 'string' ? detail.type : null,
    // Celles de France : la fiche est gardée pour tout le monde. Une soirée
    // relit celles du jour, dans son pays (`withCurrentOffers`).
    providerIds: includedOffersOf(detail['watch/providers'], DEFAULT_REGION),
    certification: typeof french?.rating === 'string' && french.rating ?
      french.rating : null,
    trailerKey: trailerKeyFrom(detail, language),
    fiche: fiche.ficheFromTvDetail(detail, genreIds),
  };
}

/**
 * Les fiches de ces séries, du cache ou de TMDB.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Séries voulues.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {number} maxFetch Fiches payées à TMDB, au plus, dans cet appel.
 * @return {Promise<Map<number, TvMeta>>} Les fiches trouvées.
 */
async function loadTvMeta(
    db: Firestore,
    ids: number[],
    ctx: TMDBContext,
    maxFetch: number,
): Promise<Map<number, TvMeta>> {
  const out = new Map<number, TvMeta>();
  const unique = Array.from(new Set(ids)).filter((id) => id > 0);
  if (unique.length === 0) return out;

  const snaps = await db.getAll(
      ...unique.map((id) => db.collection('tvMeta').doc(String(id))));
  const now = Date.now();
  const missing: number[] = [];
  snaps.forEach((snap, index) => {
    const updated = snap.get('updatedAt');
    const fresh = snap.exists && snap.get('v') === TV_META_VERSION &&
      updated instanceof Timestamp &&
      now - updated.toMillis() < TV_META_MAX_AGE_MS;
    if (fresh) {
      out.set(unique[index], snap.get('meta') as TvMeta);
    } else {
      missing.push(unique[index]);
    }
  });

  await Promise.all(missing.slice(0, maxFetch).map(async (id) => {
    try {
      const detail = await tmdbGET(`/tv/${id}`, {
        append_to_response: TV_META_APPEND, ...videoLanguages(ctx),
      }, ctx);
      const meta = tvMetaFromDetail(detail, ctx.language);
      out.set(id, meta);
      await db.collection('tvMeta').doc(String(id)).set({
        v: TV_META_VERSION,
        meta,
        updatedAt: Timestamp.now(),
      });
    } catch {
      // Une fiche injoignable laisse la série de côté pour ce tour.
    }
  }));
  return out;
}

/**
 * Les mêmes fiches, avec les plateformes du jour dans le pays de la requête.
 * La fiche gardée a jusqu'à quatorze jours et ne connaît que la France.
 * @param {Map<number, TvMeta>} metas Les fiches gardées.
 * @param {TMDBContext} ctx Jeton, langue et pays de la requête en cours.
 * @return {Promise<Map<number, TvMeta>>} Des copies. Une série dont les
 *   offres ne se lisent pas n'est sur aucune plateforme.
 */
async function withCurrentOffers(
    metas: Map<number, TvMeta>, ctx: TMDBContext,
): Promise<Map<number, TvMeta>> {
  return new Map(await Promise.all([...metas].map(
      async ([id, meta]): Promise<[number, TvMeta]> => {
        const offers = await tmdbGET(`/tv/${id}/watch/providers`, {}, ctx)
            .catch(() => null);
        return [id, {...meta,
          providerIds: includedOffersOf(offers, ctx.region)}];
      })));
}

/**
 * Garde la série dans le vivier : fiction, avec au moins une saison.
 * @param {TvMeta} meta Fiche de la série.
 * @return {boolean} Vrai si elle peut être proposée.
 */
function isKeptSeries(meta: TvMeta): boolean {
  return meta.seasonCount > 0 &&
    (meta.type === null || TV_KEPT_TYPES.has(meta.type)) &&
    !meta.genreIds.some((id) => TV_EXCLUDED_GENRES.includes(id));
}

/* ===================================================================== *
 *  Le deck des séries
 *
 *  Le même principe que celui des films — on ne peut demander « tu la
 *  connais ? » que sur ce que tout le monde a vu, et on couvre le terrain
 *  plutôt que de flatter un goût — avec ses propres mesures : on connaît
 *  bien moins de séries que de films, et TMDB en compte bien moins de votes.
 * ===================================================================== */

/** Cartes d'un lot de séries. */
const SERIES_FEED_SIZE = 20;
/** Notoriété minimale d'une série proposée. */
const SERIES_VOTE_COUNT_FLOOR = 300;
/** Séries visées par genre avant qu'un genre cesse d'être « en manque ». */
const SERIES_COVERAGE_TARGET = 3;
/**
 * Les genres qu'une série peut couvrir. TMDB n'a pas de genre « thriller »,
 * « horreur » ni « romance » pour la télévision : ils ne peuvent pas manquer.
 */
const SERIES_COVERAGE_GENRES = [18, 35, 80, 9648, 10751, 28, 12, 878, 14];
/** Graines de voisinage tirées de la galerie des séries. */
const SERIES_SEEDS = 4;
/** Fiches payées à TMDB par lot, au plus. */
const SERIES_META_PER_BATCH = 25;

/**
 * Le genre TV qu'on demande à TMDB pour couvrir un genre de film.
 * @param {number} genreId Genre de film.
 * @return {number} Genre TV.
 */
function tvGenreFor(genreId: number): number {
  if (genreId === 28 || genreId === 12) return 10759;
  if (genreId === 878 || genreId === 14) return 10765;
  if (genreId === 10752) return 10768;
  return genreId;
}

/**
 * Une ligne `/discover/tv` ou `/recommendations`, dans le vocabulaire du
 * deck.
 * @param {Record<string, unknown>} raw Ligne TMDB.
 * @return {?DiscoverRow} La ligne, ou null sans identifiant.
 */
function seriesRowFrom(raw: Record<string, unknown>): DiscoverRow | null {
  const id = Number(raw.id);
  if (!Number.isFinite(id) || id <= 0) return null;
  return {
    id,
    media_type: 'tv',
    title: typeof raw.name === 'string' ? raw.name : undefined,
    overview: typeof raw.overview === 'string' ? raw.overview : null,
    poster_path: typeof raw.poster_path === 'string' ? raw.poster_path : null,
    vote_average: typeof raw.vote_average === 'number' ?
      raw.vote_average : null,
    vote_count: typeof raw.vote_count === 'number' ? raw.vote_count : null,
    popularity: typeof raw.popularity === 'number' ? raw.popularity : null,
    genre_ids: series.normalizeTvGenres(raw.genre_ids),
    release_date: typeof raw.first_air_date === 'string' &&
      raw.first_air_date ? raw.first_air_date : null,
    origin_country: Array.isArray(raw.origin_country) ?
      raw.origin_country as string[] : [],
  };
}

/**
 * Le lot de cartes du deck des séries.
 * @param {Firestore} db Firestore.
 * @param {QueryDocumentSnapshot[]} tvGalleryDocs Saisons vues.
 * @param {Set<number>} blocked Séries rangées, écartées ou déjà servies.
 * @param {DeclaredProfile} declared Genres bannis, génération.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Record<string, unknown>[]>} Cartes prêtes à envoyer.
 */
async function buildSeriesDeck(
    db: Firestore,
    tvGalleryDocs: QueryDocumentSnapshot[],
    blocked: Set<number>,
    declared: DeclaredProfile,
    ctx: TMDBContext,
): Promise<Record<string, unknown>[]> {
  // La galerie des séries, série par série : trois saisons de Dark sont une
  // série, pas trois.
  const bySeries = new Map<number, {genreIds: number[]; addedAt: number}>();
  // Une série dont une saison est « pas aimée » compte pour la couverture,
  // mais ne sème rien et ne nourrit pas le goût de genre.
  const dislikedSeries = new Set<number>();
  for (const doc of tvGalleryDocs) {
    const id = Number(doc.get('tmdbId'));
    if (!Number.isFinite(id)) continue;
    if (doc.get('dislikedAt') instanceof Timestamp) dislikedSeries.add(id);
    const added = (doc.get('addedAt') as Timestamp | undefined)
        ?.toMillis() ?? 0;
    const known = bySeries.get(id);
    const genreIds = Array.isArray(doc.get('genreIds')) ?
      doc.get('genreIds') as number[] : [];
    if (!known || known.addedAt < added) {
      bySeries.set(id, {genreIds, addedAt: added});
    }
  }
  const genreCounts = new Map<number, number>();
  const likedGenreCounts = new Map<number, number>();
  for (const [seriesId, entry] of bySeries) {
    for (const id of entry.genreIds) {
      genreCounts.set(id, (genreCounts.get(id) ?? 0) + 1);
      if (!dislikedSeries.has(seriesId)) {
        likedGenreCounts.set(id, (likedGenreCounts.get(id) ?? 0) + 1);
      }
    }
  }
  const banned = declared.bannedGenreIDs;
  const deficient = SERIES_COVERAGE_GENRES
      .filter((id) => !banned.has(id))
      .filter((id) => (genreCounts.get(id) ?? 0) < SERIES_COVERAGE_TARGET)
      .sort((a, b) => (genreCounts.get(a) ?? 0) - (genreCounts.get(b) ?? 0));
  const seeds = [...bySeries.entries()]
      .filter(([id]) => !dislikedSeries.has(id))
      .sort((a, b) => b[1].addedAt - a[1].addedAt)
      .slice(0, SERIES_SEEDS)
      .map(([id]) => id);

  const base = {
    'include_adult': 'false',
    'with_type': '2|4',
    'without_genres': TV_EXCLUDED_GENRES.join('|'),
    'sort_by': 'vote_count.desc',
  };
  const page = () => String(1 + Math.floor(Math.random() * 6));
  const probes = shuffled(deficient.slice(0, 5)).slice(0, 3);
  const [pillars, coverage, neighbors] = await Promise.all([
    Promise.allSettled([page(), page()].map((p) => tmdbGET('/discover/tv', {
      ...base, 'vote_count.gte': String(SERIES_VOTE_COUNT_FLOOR), 'page': p,
    }, ctx))),
    Promise.allSettled(probes.map((genreId) => tmdbGET('/discover/tv', {
      ...base,
      'with_genres': String(tvGenreFor(genreId)),
      'vote_count.gte': String(SERIES_VOTE_COUNT_FLOOR),
      'page': String(1 + Math.floor(Math.random() * 3)),
    }, ctx))),
    Promise.allSettled(seeds.map((id) =>
      tmdbGET(`/tv/${id}/recommendations`, {page: '1'}, ctx))),
  ]);

  const pool = new Map<number, SwipeCandidate>();
  const take = (
      settled: PromiseSettledResult<Record<string, unknown>>[],
      source: SwipeSource,
  ) => {
    for (const result of settled) {
      for (const raw of rowsFrom(result, 'results')) {
        const row = seriesRowFrom(raw as unknown as Record<string, unknown>);
        if (!row || pool.has(row.id) || blocked.has(row.id)) continue;
        if (!row.poster_path) continue;
        if ((row.genre_ids ?? []).some((id) => banned.has(id))) continue;
        pool.set(row.id, {...row, source, score: 0});
      }
    }
  };
  take(neighbors, 'neighbors');
  take(coverage, 'coverage');
  take(pillars, 'pillars');

  // Le score : la notoriété d'abord, sur l'échelle des séries (cent votes
  // pour une inconnue, quinze mille pour une évidence), puis ce qu'elle
  // couvre, puis un goût de genre encore grossier.
  const maxCount = Math.max(1, ...likedGenreCounts.values());
  const scored = [...pool.values()].map((row) => {
    const notoriety = clamp01(
        (Math.log10(Math.max(1, row.vote_count ?? 0)) - 2) / 2.2);
    let cover = 0;
    let taste = 0;
    for (const id of row.genre_ids ?? []) {
      const owned = genreCounts.get(id) ?? 0;
      if (SERIES_COVERAGE_GENRES.includes(id)) {
        cover = Math.max(cover, clamp01(
            (SERIES_COVERAGE_TARGET - owned) / SERIES_COVERAGE_TARGET));
      }
      taste = Math.max(taste, (likedGenreCounts.get(id) ?? 0) / maxCount);
    }
    const bonus = row.source === 'neighbors' ? 4 : 2;
    return {
      ...row,
      score: 100 * (0.55 * notoriety + 0.25 * cover +
        0.20 * taste) + bonus + Math.random() * 4,
    };
  }).sort((a, b) => b.score - a.score);

  // Le plafond de genre, comme pour les films : un lot de séries ne doit pas
  // être un lot de séries policières.
  const cap = Math.ceil(SERIES_FEED_SIZE / 3);
  const load = new Map<number, number>();
  const picked: SwipeCandidate[] = [];
  for (const relaxed of [false, true]) {
    for (const candidate of scored) {
      if (picked.length >= SERIES_FEED_SIZE + 5) break;
      if (picked.includes(candidate)) continue;
      const genres = candidate.genre_ids ?? [];
      if (!relaxed && genres.some((id) => (load.get(id) ?? 0) >= cap)) continue;
      picked.push(candidate);
      for (const id of genres) load.set(id, (load.get(id) ?? 0) + 1);
    }
  }

  // Les fiches disent ce que `/discover` tait : le type, et le nombre de
  // saisons sorties, que la carte écrit et que la feuille propose de ranger.
  const metas = await loadTvMeta(
      db, picked.map((c) => c.id), ctx, SERIES_META_PER_BATCH);
  const kept = picked.filter((c) => {
    const meta = metas.get(c.id);
    return meta !== undefined && isKeptSeries(meta);
  }).slice(0, SERIES_FEED_SIZE);

  return orderForDeck(kept).map((candidate) => ({
    ...discoverRowToJSON(candidate),
    media_type: 'tv',
    season_count: metas.get(candidate.id)?.seasonCount ?? null,
    source: candidate.source,
    collection_id: null,
    collection_total: null,
  }));
}

/**
 * Ids déjà servis dans la session courante, envoyés par le client.
 * @param {unknown} value Payload brut de la requête.
 * @return {Set<number>} Ids valides, dédupliqués.
 */
function parseExcludeIds(value: unknown): Set<number> {
  const ids = new Set<number>();
  if (!Array.isArray(value)) return ids;
  for (const raw of value) {
    const id = Number(raw);
    if (Number.isFinite(id) && id > 0) ids.add(Math.floor(id));
  }
  return ids;
}

/**
 * Renvoie un lot de cartes à swiper, personnalisé et déjà purgé de tout ce que
 * l'utilisateur a classé ou écarté récemment.
 */
export const getSwipeFeed = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const a = getAdmin();
        const db = a.firestore();
        const body = req.body as Record<string, unknown> | undefined;
        const sessionExcluded = parseExcludeIds(body?.excludeIds);
        // Les séries déjà servies dans la session, à part : leurs
        // identifiants recoupent ceux des films.
        const sessionTvExcluded = parseExcludeIds(body?.excludeTvIds);

        const [exclusions, countersSnap, declared] = await Promise.all([
          fetchSwipeExclusions(db, uid),
          db.collection('users').doc(uid)
              .collection('preferences').doc('swipeProfile').get(),
          fetchDeclaredProfile(db, uid),
        ]);

        // Le deck des séries, quand l'interrupteur est sur Séries. Les deux
        // profils ne se mêlent pas : un lot de séries ne compte que des séries.
        if (body?.format === 'tv') {
          const tvBlocked = new Set<number>(exclusions.tvExcluded);
          for (const id of sessionTvExcluded) tvBlocked.add(id);
          const seriesCards = await buildSeriesDeck(
              db, exclusions.tvGalleryDocs, tvBlocked, declared,
              tmdb(req, res),
          );
          res.status(200).json({
            cards: seriesCards,
            gallery_size: exclusions.tvGalleryDocs.length,
            exhausted: seriesCards.length === 0,
          });
          return;
        }

        // Les films. Les décisions encore en route sur le téléphone viennent
        // avec la demande : sans elles, le lot ne tenait pas compte des refus
        // des dernières secondes, ceux qui ont justement fait demander un
        // recentrage.
        const lot = await buildFilmLot(db, uid, {
          exclusions,
          profileSnap: countersSnap,
          declared,
          sessionExcluded,
          pending: parseSwipeDecisions(body?.pending),
          mode: body?.mode === 'recentrage' ? 'recentrage' : 'normal',
          fresh: body?.fresh === true,
        }, tmdb(req, res));
        res.status(200).json(lot);
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getSwipeFeed failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Une décision de swipe telle qu'envoyée par le client. */
interface SwipeDecisionPayload {
  decision: 'seen' | 'skipped' | 'watchlist';
  /** Le second cran du balayage droite : vu ET adoré. Un modificateur de
   * « seen », pas un quatrième verbe — la liste des décisions reste fermée. */
  loved: boolean;
  /** L'autre second cran : vu ET pas aimé. Jamais avec `loved`, qui gagne. */
  disliked: boolean;
  /**
   * Une case laissée vide dans une mosaïque ou une feuille : un demi-« pas
   * vu » pour le modèle, sans cooldown ni compteur. Rien n'est écrit en
   * bibliothèque, puisque personne n'a rien répondu.
   */
  soft: boolean;
  /** « J'ai arrêté » sans avoir fini de saison : la série ne doit plus être
   * proposée. Accompagne un « skipped » sur une série. */
  stopped: boolean;
  /** Le numéro que l'app donne à la décision, pour qu'un second envoi après
   * une réponse perdue ne compte pas. Absent des anciennes versions. */
  sentId?: string;
  /** D'où vient la décision : seules celles du deck font le rendement. */
  via: 'deck' | 'reserve' | 'grid' | 'sheet' | 'saga';
  /** Ce que le serveur avait dit de la carte en la servant. */
  log?: {
    lotId?: string;
    pSeen?: number;
    families?: string[];
    kind?: string;
    phase?: string;
    mode?: string;
    position?: number;
  };
  item: MediaItemPayload & {
    voteCount?: number | null;
    originalLanguage?: string | null;
  };
}

const SWIPE_VIAS = ['deck', 'reserve', 'grid', 'sheet', 'saga'] as const;

/**
 * Le journal d'une carte, tel que le client le renvoie, nettoyé.
 * @param {unknown} raw Valeur brute.
 * @return {?Object} Journal, ou undefined.
 */
function parseSwipeLog(raw: unknown): SwipeDecisionPayload['log'] {
  if (!raw || typeof raw !== 'object') return undefined;
  const data = raw as Record<string, unknown>;
  const text = (value: unknown) =>
    typeof value === 'string' ? value.slice(0, 40) : undefined;
  const num = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  return {
    lotId: text(data.lotId),
    pSeen: num(data.pSeen),
    families: Array.isArray(data.families) ?
      data.families.filter((k): k is string => typeof k === 'string')
          .slice(0, 8) : undefined,
    kind: text(data.kind),
    phase: text(data.phase),
    mode: text(data.mode),
    position: num(data.position),
  };
}

/**
 * Valide et normalise le lot de décisions envoyé par le client, en ignorant
 * silencieusement les entrées malformées plutôt que de rejeter tout le lot —
 * une décision perdue vaut mieux qu'un lot entier rejeté côté deck.
 * @param {unknown} value Corps brut de la requête.
 * @return {SwipeDecisionPayload[]} Décisions exploitables.
 */
function parseSwipeDecisions(value: unknown): SwipeDecisionPayload[] {
  if (!Array.isArray(value)) return [];
  const decisions: SwipeDecisionPayload[] = [];
  for (const raw of value.slice(0, SWIPE_MAX_DECISIONS)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const decision = entry.decision;
    if (decision !== 'seen' && decision !== 'skipped' &&
      decision !== 'watchlist') continue;
    let item = sanitizeMediaItem(entry.item) as
      SwipeDecisionPayload['item'] | null;
    if (!item) continue;
    if (item.mediaType === 'tv') {
      if (decision === 'skipped') {
        // « Pas vue » vaut pour la série entière : le deck ne demande jamais
        // une saison, il demande si on connaît la série.
        item = {...item, id: `tv-${item.tmdbId}`};
      } else {
        // « Vue » et « à voir » rangent une saison, jamais la série entière.
        const parsed = series.parseSeasonEntryId(item.id);
        if (!parsed || parsed.tvId !== item.tmdbId) continue;
      }
    } else if (item.mediaType !== 'movie') {
      continue;
    }
    decisions.push({
      decision,
      loved: decision === 'seen' && entry.loved === true,
      disliked: decision === 'seen' && entry.disliked === true &&
        entry.loved !== true,
      soft: decision === 'skipped' && entry.soft === true,
      stopped: decision === 'skipped' && item.mediaType === 'tv' &&
        entry.stopped === true,
      sentId: typeof entry.sentId === 'string' &&
        /^[A-Za-z0-9-]{8,64}$/.test(entry.sentId) ? entry.sentId : undefined,
      via: SWIPE_VIAS.find((v) => v === entry.via) ?? 'deck',
      log: parseSwipeLog(entry.log),
      item,
    });
  }
  return decisions;
}

/**
 * Enregistre un lot de décisions de swipe. Le client swipe plus vite qu'un
 * aller-retour réseau : il accumule localement et flushe par paquets, l'UI
 * n'attend jamais cette écriture.
 */
export const recordSwipes = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = req.body as Record<string, unknown> | undefined;
        const sent = parseSwipeDecisions(body?.decisions);
        // Le modèle apprend sur les votes que le lot a lus pour servir la
        // carte : relevés par le public français dans une app en français.
        const french = requestedLanguage(req, res) === 'fr-FR';
        // La mosaïque de départ passée sans rien toucher n'envoie aucune
        // décision, mais elle ne doit pas se rouvrir.
        const startGridDone = body?.startGridDone === true;
        const a = getAdmin();
        const db = a.firestore();
        const userRef = db.collection('users').doc(uid);
        const now = Timestamp.now();

        // L'app renvoie un paquet dont la réponse s'est perdue. Ce qui est
        // déjà écrit ne se réécrit pas : les compteurs avanceraient deux
        // fois, et un film déplacé entre-temps reviendrait où il était.
        const receiptsRef = userRef.collection('limits').doc('swipeReceipts');
        const newIds = sent.map((d) => d.sentId)
            .filter((id): id is string => id !== undefined);
        const stored = newIds.length > 0 ?
          (await receiptsRef.get()).get('ids') : null;
        const receivedIds: string[] = Array.isArray(stored) ? stored : [];
        const received = new Set(receivedIds);
        const decisions = sent.filter((d) =>
          d.sentId === undefined || !received.has(d.sentId));
        if (decisions.length === 0 && !startGridDone) {
          res.status(200).json({ok: true, recorded: 0});
          return;
        }

        // L'écriture « seen » remplace le document : sans cette lecture, un
        // film re-balayé perdrait le coup de cœur et le pays d'origine qu'il
        // portait déjà.
        const previousGallery = new Map<string, {
          lovedAt: Timestamp | null;
          dislikedAt: Timestamp | null;
          originCountry: string[] | null;
          views: ReturnType<typeof keptViews>;
        }>();
        const seenIds = decisions
            .filter((d) => d.decision === 'seen')
            .map((d) => d.item.id);
        // Les recommandeurs suivent le film de la watchlist à la galerie, et
        // apprennent qu'il est vu : la même règle que dans setMediaStatus.
        const recommenders = new Map<string, Record<string, unknown>[]>();
        // Balayer un film qu'un ami a recommandé répond à sa recommandation.
        const pending = await pendingSuggestions.find(userRef, decisions
            .filter((d) => d.decision !== 'skipped').map((d) => d.item.id));
        const pendingNames = (id: string) => pending
            .filter((row) => row.itemId === id).map((row) => row.recommender);
        for (const {itemId} of pending) {
          recommenders.set(itemId, pendingNames(itemId));
        }
        if (seenIds.length > 0) {
          const ids = Array.from(new Set(seenIds));
          const snaps = await db.getAll(
              ...ids.map((id) => userRef.collection('gallery').doc(id)));
          const queued = await db.getAll(
              ...ids.map((id) => userRef.collection('watchlist').doc(id)));
          ids.forEach((id, i) => {
            const names = mergeRecommenders(
                snaps[i].get('recommendedBy'), queued[i].get('recommendedBy'),
                pendingNames(id));
            if (names.length > 0) recommenders.set(id, names);
          });
          for (const snap of snaps) {
            if (!snap.exists) continue;
            const lovedAt = snap.get('lovedAt');
            const dislikedAt = snap.get('dislikedAt');
            const originCountry = snap.get('originCountry');
            previousGallery.set(snap.id, {
              lovedAt: lovedAt instanceof Timestamp ?
                lovedAt : null,
              dislikedAt: dislikedAt instanceof Timestamp ?
                dislikedAt : null,
              originCountry: Array.isArray(originCountry) ?
                originCountry.filter(
                    (c): c is string => typeof c === 'string',
                ) : null,
              views: keptViews(snap),
            });
          }
        }

        // Un « pas vu » sur le premier opus d'une saga vaut pour la suite :
        // qui n'a pas vu le premier Harry Potter n'a pas vu les sept autres,
        // et les lui demander un par un coûte sept cartes pour rien. Les
        // autres opus prennent le cooldown de base, sans escalade — c'est une
        // déduction, pas une déclaration, et elle doit s'oublier vite.
        const sagaCooldown = await sagaSiblingsToCool(
            db,
            decisions
                .filter((d) => d.decision === 'skipped' && !d.soft &&
                  d.item.mediaType === 'movie')
                .map((d) => ({id: d.item.id, tmdbId: d.item.tmdbId})),
        );

        // Les saisons rangées depuis le deck reçoivent leurs épisodes et leurs
        // plateformes ici : le deck ne les connaît pas, et « J'ai vu les 8 »
        // en envoie huit d'un coup.
        const seasonExtras = new Map<string, Record<string, unknown>>();
        await Promise.all(decisions
            .filter((d) =>
              d.item.mediaType === 'tv' && d.decision !== 'skipped')
            .map(async (d) => {
              const parsed = series.parseSeasonEntryId(d.item.id);
              if (!parsed) return;
              const fields = await seasonFields(
                  parsed.tvId, parsed.season, tmdb(req, res),
              ).catch(() => null);
              seasonExtras.set(
                  d.item.id, seasonDocFields(parsed.season, fields, d.item),
              );
            }));

        const counters = {
          genreSeen: {} as Record<string, FieldValue>,
          genreWanted: {} as Record<string, FieldValue>,
          genreSkipped: {} as Record<string, FieldValue>,
          decadeSeen: {} as Record<string, FieldValue>,
          decadeSkipped: {} as Record<string, FieldValue>,
        };
        const increments = new Map<string, Map<string, number>>();
        const bump = (bucket: keyof typeof counters, key: string) => {
          const inner = increments.get(bucket) ?? new Map<string, number>();
          inner.set(key, (inner.get(key) ?? 0) + 1);
          increments.set(bucket, inner);
        };

        const batch = db.batch();
        pendingSuggestions.settle(batch, userRef, pending);

        for (const {
          decision, loved, disliked, soft, stopped, via, log, item,
        } of decisions) {
          const galleryRef = userRef.collection('gallery').doc(item.id);
          const watchlistRef = userRef.collection('watchlist').doc(item.id);
          const skipRef = userRef.collection('swipeSkips').doc(item.id);
          const decade = decadeOf(item.releaseDate);
          const genreIds = item.genreIds ?? [];
          // Les compteurs nourrissent le profil du deck, qui est un profil de
          // films : une série n'y entre pas, comme elle n'entre pas dans
          // CinéMatch.
          const isFilm = item.mediaType === 'movie';
          const freshRelease = log?.kind === 'theaters';

          // Le journal : une ligne par décision sur un film, avec ce que le
          // serveur pensait de la carte en la servant. C'est lui qui dira le
          // rendement réel du deck et réglera les seuils des garde-fous.
          if (isFilm) {
            batch.set(userRef.collection('swipeLog').doc(), {
              tmdbId: item.tmdbId,
              decision,
              loved,
              disliked,
              soft,
              via,
              voteCount: item.voteCount ?? null,
              genreIds,
              originalLanguage: item.originalLanguage ?? null,
              releaseDate: item.releaseDate ?? null,
              lotId: log?.lotId ?? null,
              pSeen: log?.pSeen ?? null,
              families: log?.families ?? [],
              kind: log?.kind ?? null,
              phase: log?.phase ?? null,
              mode: log?.mode ?? null,
              position: log?.position ?? null,
              decidedAt: now,
            });
          }

          // Une case laissée vide n'écrit rien d'autre : ni cooldown, ni
          // compteur. Seul le modèle l'apprend, à demi-poids.
          if (soft) continue;

          // Une série lâchée ne revient pas au bout du délai d'un « pas vue » :
          // elle rejoint les abandons, que le moteur des séries lit déjà.
          // Ranger une de ses saisons plus tard l'en retire.
          if (item.mediaType === 'tv' && (stopped || decision !== 'skipped')) {
            batch.set(userRef.collection('taste').doc('seriesAbandons'), {
              [String(item.tmdbId)]: stopped ? now : FieldValue.delete(),
            }, {merge: true});
          }

          if (decision === 'skipped') {
            // Une case laissée vide n'arrive pas ici : elle n'écarte rien.
            batch.set(skipRef, {
              tmdbId: item.tmdbId,
              // Sans lui, un « pas vue » sur la série 1399 écarterait le film
              // 1399 : les deux espaces d'identifiants se recoupent.
              mediaType: item.mediaType,
              skipCount: FieldValue.increment(1),
              lastSkippedAt: now,
              resurfaceAt: Timestamp.fromMillis(
                  now.toMillis() + SWIPE_SKIP_COOLDOWN_MS,
              ),
            }, {merge: true});
            if (isFilm && !freshRelease) {
              for (const genreId of genreIds) {
                bump('genreSkipped', String(genreId));
              }
              if (decade !== null) bump('decadeSkipped', String(decade));
            }
            continue;
          }

          const data = {
            id: item.id,
            tmdbId: item.tmdbId,
            mediaType: item.mediaType,
            title: item.title,
            posterPath: item.posterPath ?? null,
            overview: item.overview ?? null,
            voteAverage: item.voteAverage ?? null,
            // Absent des entrées ajoutées ailleurs dans l'app : c'est ce qui
            // permet au profil d'apprendre le niveau de « niche » de
            // l'utilisateur, sans jamais bloquer sur son absence.
            voteCount: item.voteCount ?? null,
            genreIds,
            releaseDate: item.releaseDate ?? null,
            addedAt: now,
            ...(seasonExtras.get(item.id) ?? {}),
          };

          // Un film ne peut pas être à la fois vu et à voir : le classement
          // le plus récent remplace le précédent, comme dans setMediaStatus.
          batch.delete(skipRef);
          if (decision === 'seen') {
            const previous = previousGallery.get(item.id);
            // Un cœur au swipe contredit un « pas aimé » antérieur, et
            // l'inverse : le geste le plus récent gagne. Sans l'un ni
            // l'autre, l'avis déjà posé reste.
            const lovedAt = loved ? now :
              disliked ? null : previous?.lovedAt ?? null;
            // Redire « pas aimé » ne rajeunit pas sa date.
            const dislikedAt = loved ? null :
              previous?.dislikedAt ?? (disliked ? now : null);
            batch.delete(watchlistRef);
            batch.set(galleryRef, {
              ...data,
              ...(lovedAt ? {lovedAt} : {}),
              ...(dislikedAt ? {dislikedAt} : {}),
              ...(recommenders.has(item.id) ?
                {recommendedBy: recommenders.get(item.id)} : {}),
              ...(previous?.originCountry ?
                {originCountry: previous.originCountry} : {}),
              ...(previous?.views ?? {}),
            });
            if (isFilm) {
              for (const genreId of genreIds) {
                bump('genreSeen', String(genreId));
              }
              if (decade !== null) bump('decadeSeen', String(decade));
            }
          } else {
            // Reclasser un film vu en « à voir » emporte son coup de cœur, et
            // c'est voulu : le cœur ne vit que sur un film de la Galerie, et
            // « je veux le voir » contredit « je l'ai vu et adoré ». Le pays
            // d'origine repart aussi ; l'enrichissement le rapprendra.
            batch.delete(galleryRef);
            // La saison qu'on regarde entre dans la file à son épisode.
            const episodes = Number(seasonExtras.get(item.id)?.episodes ?? 0);
            const next = item.nextEpisode;
            batch.set(watchlistRef, {
              ...data,
              ...(item.mediaType === 'tv' && next !== undefined &&
                (episodes === 0 || next <= episodes) ?
                {nextEpisode: next} : {}),
              expiresAt: watchlistExpiry.deadlineFor(item, now),
              ...(recommenders.has(item.id) ?
                {recommendedBy: recommenders.get(item.id)} : {}),
            });
            if (isFilm) {
              for (const genreId of genreIds) {
                bump('genreWanted', String(genreId));
              }
            }
          }
        }

        // « Pas aimé » répond à la question des planches : le film compte
        // comme passé en revue pour « Tes déceptions ». Les films seuls,
        // cette étape n'existe pas pour les séries.
        const reviewed = decisions
            .filter((d) => d.disliked && d.item.mediaType === 'movie')
            .map((d) => d.item.tmdbId);
        if (reviewed.length > 0) {
          batch.set(deceptionsRef(userRef), {
            reviewed: FieldValue.arrayUnion(...reviewed),
            updatedAt: now,
          }, {merge: true});
        }

        // Les opus déduits : `merge` et pas de `skipCount`, pour qu'un vrai
        // « pas vu » plus tard reparte de un et garde son escalade à lui.
        for (const tmdbId of sagaCooldown) {
          batch.set(
              userRef.collection('swipeSkips').doc(`movie-${tmdbId}`),
              {
                tmdbId,
                viaSaga: true,
                lastSkippedAt: now,
                resurfaceAt: Timestamp.fromMillis(
                    now.toMillis() +
                    SWIPE_SAGA_SIBLING_COOLDOWN_DAYS * 24 * 3600 * 1000,
                ),
              },
              {merge: true},
          );
        }

        for (const [bucket, inner] of increments) {
          for (const [key, amount] of inner) {
            counters[bucket as keyof typeof counters][key] =
              FieldValue.increment(amount);
          }
        }

        batch.set(
            userRef.collection('preferences').doc('swipeProfile'),
            {
              ...counters,
              // Total exact des cartes tranchées : les compteurs par genre
              // sur-comptent (un film porte plusieurs genres) et ceux par
              // décennie ratent les mises en watchlist.
              totalDecisions: FieldValue.increment(
                  decisions.filter((d) => !d.soft).length),
              updatedAt: now,
            },
            {merge: true},
        );
        if (newIds.length > 0) {
          batch.set(receiptsRef, {
            ids: [...new Set([...receivedIds, ...newIds])]
                .slice(-SWIPE_RECEIPTS_KEPT),
          });
        }

        await batch.commit();

        // N3, à l'entrée en galerie seulement, comme depuis la fiche. Le
        // cœur posé dans le même geste donne sa variante « adoré ».
        const told = new Set<string>();
        await Promise.all(decisions.map(async (d) => {
          const names = recommenders.get(d.item.id);
          if (d.decision !== 'seen' || !names || told.has(d.item.id) ||
            previousGallery.has(d.item.id)) return;
          told.add(d.item.id);
          await notifyRecommenders(db, uid, d.item, names, d.loved);
        }));
        const queuedNow = new Set(decisions
            .filter((d) => d.decision === 'watchlist').map((d) => d.item.id));
        await notifyAllAccepted(
            db, uid, pending.filter((row) => queuedNow.has(row.itemId)));

        // Le modèle de « déjà vu » apprend chaque décision. À part du lot
        // d'écritures, dans une transaction : c'est une lecture-écriture, et
        // la feuille de saga peut écrire en même temps que le deck.
        const observations = decisions
            .map((d) => observationOf(d, french))
            .filter((obs): obs is deck.Observation => obs !== null);
        if (observations.length > 0 || startGridDone) {
          const profileRef =
            userRef.collection('preferences').doc('swipeProfile');
          await db.runTransaction(async (tx) => {
            const snap = await tx.get(profileRef);
            const model = deck.parseModel(snap.get('model'));
            for (const obs of observations) deck.learn(model, obs);
            if (startGridDone) model.startGridDone = true;
            tx.set(profileRef, {model}, {merge: true});
          });
        }

        await metrics.countActivity(userRef,
            {swipes: decisions.filter((d) => !d.soft).length});
        res.status(200).json({ok: true, recorded: decisions.length});
      } catch (error) {
        logger.error('recordSwipes failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  Les mosaïques — plusieurs films d'un geste
 *
 *  Neuf affiches, « lesquels as-tu vus ? ». Neuf réponses en dix secondes
 *  apprennent davantage que neuf cartes, et chaque affiche touchée entre en
 *  galerie. La mosaïque de départ s'ouvre à la première venue sur Découvrir ;
 *  celle de relance remplace le deck quand il ne trouve plus rien.
 * ===================================================================== */

const GRID_STAGES: deck.GridStage[] =
  ['start1', 'start2', 'start3', 'relance1', 'relance2'];
/** Votes minimum d'une affiche de mosaïque : on sonde par le plus vu. */
const GRID_VOTE_FLOOR = 200;

/**
 * Les films les plus vus d'une famille, toutes langues de la famille
 * confondues. Le cache de `tmdbGET` sert les appels répétés.
 * @param {deck.Family} family Famille.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<DeckPoolRow[]>} Films, du plus voté au moins voté.
 */
async function familyProbes(
    family: deck.Family, ctx: TMDBContext,
): Promise<DeckPoolRow[]> {
  const languages = family.query.languages ?? [null];
  const settled = await Promise.allSettled(languages.map((language) => {
    const params = deck.familyDiscoverParams(family);
    if (language) params['with_original_language'] = language;
    return tmdbGET('/discover/movie', {
      'include_adult': 'false',
      'include_video': 'false',
      ...params,
      'vote_count.gte': String(deck.familyVoteFloor(family, GRID_VOTE_FLOOR)),
      'sort_by': 'vote_count.desc',
      'page': '1',
    }, ctx);
  }));
  const rows = settled.flatMap((result) => rowsFrom(result, 'results'))
      .map((raw) => poolRowFrom(
          raw as unknown as Record<string, unknown>, 'family', [family.key]))
      .filter((row): row is DeckPoolRow => row !== null && !!row.poster_path);
  // Le plus vu d'abord, au sens du public de l'application : en français,
  // Les Visiteurs passe devant un film que ses votes TMDB mettaient avant.
  const french = ctx.language === 'fr-FR';
  const votes = (row: DeckPoolRow) =>
    deckVotes(row.original_language, row.vote_count, french) ?? 0;
  return rows.sort((a, b) => votes(b) - votes(a));
}

/**
 * Renvoie les neuf affiches d'une mosaïque, ou les résultats d'une
 * recherche « un film que tu as aimé » dans la seconde relance.
 */
export const getProbeGrid = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = req.body as Record<string, unknown> | undefined;
        const stage = GRID_STAGES.find((s) => s === body?.stage) ?? 'start1';
        const query = typeof body?.query === 'string' ?
          body.query.trim().slice(0, 80) : '';
        const db = getAdmin().firestore();
        const ctx = tmdb(req, res);

        const [exclusions, profileSnap, declared] = await Promise.all([
          fetchSwipeExclusions(db, uid),
          db.collection('users').doc(uid)
              .collection('preferences').doc('swipeProfile').get(),
          fetchDeclaredProfile(db, uid),
        ]);
        const blocked = new Set<number>(exclusions.excluded);
        for (const id of parseExcludeIds(body?.excludeIds)) blocked.add(id);
        const banned = declared.bannedGenreIDs;
        // Ce qui est propre à la personne. Le reste (sorti, noté, visible
        // chez soi) passe par `servableRows`, la même porte que le deck.
        const servable = (row: DeckPoolRow) => !blocked.has(row.id) &&
          !(row.genre_ids ?? []).some((id) => banned.has(id));

        const meta = {lotId: `grid-${stage}`, phase: 'reperage', mode: 'grid'};
        const toCard = (row: DeckPoolRow, i: number) => {
          const families = deck.familiesOf(candidateOf(row));
          return deckCardJSON(
              {...row, score: 0, families, kind: 'probe'}, i, meta);
        };

        if (query.length >= 2) {
          const payload = await tmdbGET('/search/movie', {
            'query': query, 'include_adult': 'false', 'page': '1',
          }, ctx);
          const found = (Array.isArray(payload.results) ? payload.results : [])
              .map((raw) => poolRowFrom(
                  raw as Record<string, unknown>, 'family', []))
              .filter((row): row is DeckPoolRow =>
                row !== null && servable(row));
          const rows = (await servableRows(db, found, ctx))
              // Le titre exact d'abord, puis le plus vu : « Alien » doit
              // rendre Alien, pas une parodie au titre plus proche.
              .sort((a, b) => {
                const wanted = query.toLocaleLowerCase();
                const exact = (row: DeckPoolRow) =>
                  (row.title ?? '').toLocaleLowerCase() === wanted ? 1 : 0;
                return exact(b) - exact(a) ||
                  (b.vote_count ?? 0) - (a.vote_count ?? 0);
              })
              .slice(0, deck.GRID_SIZE);
          res.status(200).json({cards: rows.map(toCard), stage});
          return;
        }

        const model = deck.parseModel(profileSnap.get('model'));
        const plan = deck.gridPlan(stage, model, Math.random)
            .filter(({key}) => {
              const genres = deck.FAMILIES
                  .find((f) => f.key === key)?.query.genres ?? [];
              return genres.length === 0 ||
                !genres.every((g) => banned.has(g));
            });
        const probes = await Promise.all(plan.map(({key}) =>
          familyProbes(deck.FAMILIES.find((f) => f.key === key) as deck.Family,
              ctx)
              .then((rows) => servableRows(db, rows.filter(servable), ctx))
              .catch(() => [] as DeckPoolRow[])));

        // Une saga ne vaut qu'une affiche : qui a vu un opus a presque
        // toujours vu les autres, et trois Harry Potter sur neuf cases
        // posaient trois fois la même question. Les sagas des planches
        // précédentes et de la galerie sont déjà connues : elles ne
        // reviennent pas.
        const galleryIds = exclusions.galleryDocs
            .map((doc) => doc.get('tmdbId'))
            .filter((id): id is number => typeof id === 'number')
            .slice(0, GRID_SAGA_GALLERY_MAX);
        const previous = Array.from(parseExcludeIds(body?.excludeIds));
        const sagaOf = await resolveSagaIds(db, [
          ...probes.flat().map((row) => row.id), ...previous, ...galleryIds,
        ], ctx);
        const takenSagas = new Set<number>();
        for (const id of [...previous, ...galleryIds]) {
          const saga = sagaOf.get(id);
          if (typeof saga === 'number') takenSagas.add(saga);
        }

        const chosen: DeckPoolRow[] = [];
        const taken = new Set<number>();
        plan.forEach(({count}, index) => {
          let left = count;
          for (const row of probes[index]) {
            if (left === 0) break;
            if (taken.has(row.id)) continue;
            const saga = sagaOf.get(row.id);
            if (typeof saga === 'number') {
              if (takenSagas.has(saga)) continue;
              takenSagas.add(saga);
            }
            chosen.push(row);
            taken.add(row.id);
            left--;
          }
        });

        res.status(200).json({
          // La saga de chaque affiche : l'app propose le reste de la saga
          // d'un film coché, comme après un « vu » dans le deck.
          cards: chosen.slice(0, deck.GRID_SIZE).map((row, i) => ({
            ...toCard(row, i),
            collection_id: sagaOf.get(row.id) ?? null,
          })),
          stage,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getProbeGrid failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  La feuille du réalisateur
 *
 *  Après un « vu », six affiches à cocher au plus : les autres films du
 *  réalisateur, si c'est le deuxième qu'on voit de lui. C'est la feuille de
 *  saga, étendue à ce qui n'est pas une saga.
 * ===================================================================== */

/** Affiches d'une feuille, au plus et au moins. */
const SHEET_MAX = 6;
const SHEET_DIRECTOR_MIN = 3;

/**
 * Renvoie la feuille à proposer après un « vu », ou rien.
 */
export const getDeckSheet = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = req.body as Record<string, unknown> | undefined;
        const tmdbId = Number(body?.tmdbId);
        if (!Number.isFinite(tmdbId) || tmdbId <= 0) {
          res.status(400).json({error: 'invalid_tmdb_id'});
          return;
        }
        const db = getAdmin().firestore();
        const ctx = tmdb(req, res);

        const [exclusions, declared, detail] = await Promise.all([
          fetchSwipeExclusions(db, uid),
          fetchDeclaredProfile(db, uid),
          tmdbGET(`/movie/${tmdbId}`, {append_to_response: 'credits'}, ctx),
        ]);
        const blocked = new Set<number>(exclusions.excluded);
        blocked.add(tmdbId);
        for (const id of parseExcludeIds(body?.excludeIds)) blocked.add(id);
        const banned = declared.bannedGenreIDs;
        // Ce qui est propre à la personne ; le reste passe par
        // `servableRows`, la même porte que le deck.
        const servable = (row: DeckPoolRow) => !blocked.has(row.id) &&
          !(row.genre_ids ?? []).some((id) => banned.has(id));
        const meta = {
          lotId: `sheet-${tmdbId}`, phase: 'recolte', mode: 'sheet',
        };
        const galleryIds = new Set(exclusions.galleryDocs
            .map((doc) => doc.get('tmdbId'))
            .filter((id): id is number => typeof id === 'number'));

        // Le réalisateur, et lui seul : « deux films de lui vus » est un signal
        // plus sûr que n'importe quel voisinage.
        const credits = detail.credits as Record<string, unknown> | undefined;
        const crew = Array.isArray(credits?.crew) ?
          credits?.crew as {id?: number; job?: string; name?: string}[] : [];
        const director = crew.find((member) => member.job === 'Director');
        if (director && typeof director.id === 'number' && director.name) {
          const person = await tmdbGET(
              `/person/${director.id}/movie_credits`, {}, ctx,
          ).catch(() => null);
          const directed = (Array.isArray(person?.crew) ? person.crew : [])
              .filter((raw) =>
                (raw as {job?: string}).job === 'Director')
              .map((raw) => poolRowFrom(
                  raw as Record<string, unknown>, 'people', []))
              .filter((row): row is DeckPoolRow => row !== null);
          const owned = directed.filter((row) => galleryIds.has(row.id))
              .length + (galleryIds.has(tmdbId) ? 0 : 1);
          const others = (await servableRows(db, Array.from(
              new Map(directed.map((row) => [row.id, row])).values())
              .filter((row) => servable(row) && (row.vote_count ?? 0) >= 200),
          ctx))
              .sort((a, b) => (b.vote_count ?? 0) - (a.vote_count ?? 0))
              .slice(0, SHEET_MAX);
          if (owned >= 2 && others.length >= SHEET_DIRECTOR_MIN) {
            res.status(200).json({
              kind: 'director',
              name: director.name,
              cards: others.map((row, i) => deckCardJSON({
                ...row, score: 0,
                families: deck.familiesOf(candidateOf(row)), kind: 'sheet',
              }, i, meta)),
            });
            return;
          }
        }

        res.status(200).json({kind: null, name: null, cards: []});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getDeckSheet failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Compte — deleteAccount
// ===========================================================================

/** Documents supprimés par lot, sous la limite de 500 d'un batch Firestore. */
const DELETE_BATCH_SIZE = 400;

/**
 * Les clés de reprise d'un compte anonyme, par empreinte (voir
 * `issueRestoreKey`). Fermée au client (firestore.rules).
 */
const RESTORE_KEYS = 'restoreKeys';

/**
 * Referme le lien de suivi des deux côtés avant la suppression d'un compte.
 *
 * `recursiveDelete` n'efface que l'arbre du compte supprimé : les entrées
 * `following`/`followers` que d'autres comptes pointent vers lui — et leurs
 * compteurs — resteraient sinon orphelines. Traité par lots de 200 entrées
 * (deux écritures chacune) pour rester loin de la limite de 500 opérations
 * d'un batch, même pour un compte à des milliers d'abonnés.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte sur le point d'être supprimé.
 * @return {Promise<void>}
 */
async function detachFromFollowGraph(
    db: Firestore, uid: string,
): Promise<void> {
  const userRef = db.collection('users').doc(uid);

  const [followersSnap, followingSnap] = await Promise.all([
    userRef.collection('followers').get(),
    userRef.collection('following').get(),
  ]);

  // Un profil déjà effacé (l'autre a supprimé son compte, ou n'a jamais
  // choisi de pseudo) ferait échouer tout le batch sur `update`, et la
  // suppression avec, à chaque nouvel essai. `set` en fusion l'aurait
  // recréé vide, avec un compteur négatif : on saute ces profils, le lien
  // lui-même est effacé quoi qu'il arrive.
  const profiles = await readPublicProfiles(db, [...new Set([
    ...followersSnap.docs.map((doc) => doc.id),
    ...followingSnap.docs.map((doc) => doc.id),
  ])]);
  const hasProfile = (id: string) => profiles.get(id)?.exists === true;

  const writes: Array<(batch: WriteBatch) => void> = [];

  for (const doc of followersSnap.docs) {
    // doc.id est quelqu'un qui suit le compte supprimé : chez lui,
    // following/{uid} doit disparaître, et son compteur diminuer.
    const followerUid = doc.id;
    const linkRef = db.collection('users').doc(followerUid)
        .collection('following').doc(uid);
    const profileRef = db.collection('publicProfiles').doc(followerUid);
    writes.push((batch) => {
      batch.delete(linkRef);
      if (!hasProfile(followerUid)) return;
      batch.update(profileRef, {
        followingCount: FieldValue.increment(-1),
      });
    });
  }

  for (const doc of followingSnap.docs) {
    // doc.id est quelqu'un que le compte supprimé suivait : chez lui,
    // followers/{uid} doit disparaître, et son compteur diminuer.
    const targetUid = doc.id;
    const linkRef = db.collection('users').doc(targetUid)
        .collection('followers').doc(uid);
    const profileRef = db.collection('publicProfiles').doc(targetUid);
    writes.push((batch) => {
      batch.delete(linkRef);
      if (!hasProfile(targetUid)) return;
      batch.update(profileRef, {
        followerCount: FieldValue.increment(-1),
      });
    });
  }

  const CHUNK = 200;
  for (let i = 0; i < writes.length; i += CHUNK) {
    const batch = db.batch();
    for (const write of writes.slice(i, i + CHUNK)) write(batch);
    await batch.commit();
  }
}

/**
 * Efface les traces d'un compte dans les arbres des autres : les blocages
 * qui le visent, l'index inverse de ceux qu'il avait posés, et le registre
 * de ses jetons d'appareil.
 *
 * `recursiveDelete` efface ses propres `blocks`, `blockedBy` et `devices`,
 * mais pas ce qui pointe vers lui depuis ailleurs. Un blocage resté chez
 * quelqu'un viserait un compte qui n'existe plus, et apparaîtrait dans sa
 * liste sans profil à montrer.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte sur le point d'être supprimé.
 * @return {Promise<void>}
 */
async function detachFromBlocksAndDevices(
    db: Firestore, uid: string,
): Promise<void> {
  const userRef = db.collection('users').doc(uid);
  const [blocksSnap, blockedBySnap, devicesSnap] = await Promise.all([
    userRef.collection('blocks').select().get(),
    userRef.collection('blockedBy').select().get(),
    userRef.collection('devices').select().get(),
  ]);
  const refs: DocumentReference[] = [
    ...blocksSnap.docs.map((doc) => blockedByRef(db, doc.id, uid)),
    ...blockedBySnap.docs.map((doc) => blockRef(db, doc.id, uid)),
  ];
  // Un jeton passé depuis à un autre compte reste au registre de celui-ci.
  if (!devicesSnap.empty) {
    const registry = await db.getAll(...devicesSnap.docs
        .map((doc) => db.collection('deviceTokens').doc(doc.id)));
    for (const snap of registry) {
      if (snap.get('uid') === uid) refs.push(snap.ref);
    }
  }
  for (let i = 0; i < refs.length; i += DELETE_BATCH_SIZE) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + DELETE_BATCH_SIZE)) batch.delete(ref);
    await batch.commit();
  }
}

/**
 * Retire des boîtes des autres les films que ce compte leur a recommandés.
 *
 * Chaque suggestion copie le pseudo, le nom et l'avatar de l'expéditeur :
 * restée chez le destinataire, elle montrerait un compte qui n'existe plus.
 * Les destinataires ne se déduisent pas de `following` (on peut avoir cessé
 * de suivre quelqu'un depuis), d'où la requête sur toutes les boîtes, qui
 * demande l'index `suggestions.fromUid` en portée collection group
 * (`firestore.indexes.json`). Tant qu'il n'est pas construit, la requête
 * échoue : on se rabat alors sur les comptes suivis plutôt que de bloquer
 * la suppression du compte.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte sur le point d'être supprimé.
 * @return {Promise<void>}
 */
async function deleteSentSuggestions(
    db: Firestore, uid: string,
): Promise<void> {
  let refs: DocumentReference[];
  try {
    const snap = await db.collectionGroup('suggestions')
        .where('fromUid', '==', uid).select().get();
    refs = snap.docs.map((doc) => doc.ref);
  } catch (error) {
    logger.warn('deleteSentSuggestions: collection group failed', {error});
    const followingSnap = await db.collection('users').doc(uid)
        .collection('following').select().get();
    await Promise.all(followingSnap.docs.map((doc) =>
      deletePendingSuggestions(db, uid, doc.id)));
    return;
  }
  for (let i = 0; i < refs.length; i += DELETE_BATCH_SIZE) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + DELETE_BATCH_SIZE)) batch.delete(ref);
    await batch.commit();
  }
}

/**
 * Libère le pseudo et efface le profil public d'un compte.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte sur le point d'être supprimé.
 * @return {Promise<void>}
 */
async function deletePublicIdentity(
    db: Firestore, uid: string,
): Promise<void> {
  const profileRef = db.collection('publicProfiles').doc(uid);
  const profileSnap = await profileRef.get();
  if (!profileSnap.exists) return;

  const batch = db.batch();
  const handleNormalized = profileSnap.get('handleNormalized') as
    string | undefined;
  if (handleNormalized) {
    batch.delete(db.collection('usernames').doc(handleNormalized));
  }
  batch.delete(profileRef);
  await batch.commit();
}

/**
 * Efface un compte et tout ce qui s'y rattache.
 *
 * L'ordre compte : le graphe social d'abord (il a besoin des
 * sous-collections que `recursiveDelete` s'apprête à effacer), puis
 * l'identité publique, puis les données propres au compte, le compte Auth en
 * dernier. L'inverse laisserait des documents orphelins qu'aucun jeton ne
 * permettrait plus d'atteindre.
 *
 * Partagé par `deleteAccount` et par la fusion d'un compte anonyme
 * (`mergeAccount`), qui efface le compte du téléphone une fois ses films
 * recopiés.
 * @param {string} uid Le compte à effacer.
 * @return {Promise<void>}
 */
async function purgeAccount(uid: string): Promise<void> {
  const a = getAdmin();
  const db = a.firestore();
  const userRef = db.collection('users').doc(uid);

  // Les recommandations envoyées d'abord : leur repli relit `following`,
  // encore intact à ce stade.
  await deleteSentSuggestions(db, uid);
  await detachFromFollowGraph(db, uid);
  await detachFromBlocksAndDevices(db, uid);
  await recommendationLedger.detach(db, uid);
  await deletePublicIdentity(db, uid);

  // Ce que le serveur tient hors de l'arbre du compte : l'index de goût (la
  // liste de ses films), son classement de suggestions et ses clés de
  // reprise. `recursiveDelete` ne les atteindrait pas.
  // Les clés sont cherchées par leur compte, pas par la liste posée sur
  // `users/{uid}` : une clé absente de la liste part aussi.
  const restoreKeys = await db.collection(RESTORE_KEYS)
      .where('uid', '==', uid).select().get();
  const cleanup = db.batch();
  cleanup.delete(db.collection('tasteIndex').doc(uid));
  cleanup.delete(db.collection('followSuggestionCache').doc(uid));
  for (const doc of restoreKeys.docs) cleanup.delete(doc.ref);
  await cleanup.commit();

  // `recursiveDelete` descend dans toutes les sous-collections, y compris
  // celles ajoutées plus tard (`dismissedFollowSuggestions`, `blocks`,
  // `blockedBy`, `devices` comprises) : rien à maintenir ici quand le schéma
  // évolue.
  await db.recursiveDelete(userRef);
  await deleteAvatarFile(uid);
  await a.auth().deleteUser(uid);
}

/**
 * Efface le compte et tout ce qui s'y rattache.
 *
 * Obligation App Store pour toute app permettant de créer un compte. Le
 * détail est dans `purgeAccount`.
 */
export const deleteAccount = onRequest(
    {invoker: 'public', timeoutSeconds: 120},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        await purgeAccount(uid);

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('deleteAccount failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Compte — fusion d'un compte anonyme (mergeAccount)
//
// Depuis le 21 décembre 2026, l'app ne demande plus de créer un compte : au
// premier lancement, elle ouvre en silence un compte anonyme Firebase. On
// peut ensuite « Sauvegarder mes films » en y rattachant Apple ou Google.
// Quand cette identité appartient déjà à un compte Cinechill, le rattachement
// échoue (`credentialAlreadyInUse`). L'app ouvre alors le compte existant à
// côté, sans quitter le compte anonyme, et appelle cette route avec les deux
// jetons : les films du téléphone passent dans le compte existant, puis le
// compte anonyme est effacé.
// ===========================================================================

/**
 * Les sous-collections qui ne passent pas d'un compte à l'autre.
 *
 * - `devices` : les jetons de notification. L'app réinscrit son appareil
 *   sous le compte où elle est connectée, et `purgeAccount` retire du
 *   registre ceux du compte anonyme.
 * - `following`, `followers`, `blocks`, `blockedBy`,
 *   `dismissedFollowSuggestions` : le graphe social. Chaque lien a son
 *   double chez l'autre compte et un compteur dans `publicProfiles`, tenus
 *   ensemble par `followUser` et `blockUser`. Recopier un côté seul
 *   laisserait l'autre pointer vers le compte anonyme et fausserait les
 *   compteurs. Un compte anonyme n'a d'ailleurs presque jamais de pseudo,
 *   sans lequel personne ne peut le suivre. `purgeAccount` défait ses liens
 *   proprement des deux côtés.
 * - `limits` : des compteurs et des curseurs propres à un compte
 *   (recommandations du jour, questions posées, index du hall, état de la
 *   watchlist). Les additionner n'aurait pas de sens ; ceux du compte gardé
 *   continuent.
 * - `activity`, `milestones` : les mesures d'usage (`metrics.ts`). Elles
 *   décrivent ce compte-là ; les recopier compterait deux fois les mêmes
 *   visites dans les totaux déjà écrits.
 * - `removedWatchlist` : de quoi annuler un retrait de la dernière journée.
 * - `recommendedTo` : où le compte anonyme est nommé. `purgeAccount` s'en
 *   sert pour retirer son nom, puis l'efface.
 */
const MERGE_SKIPPED = new Set([
  'devices', 'following', 'followers', 'blocks', 'blockedBy',
  'dismissedFollowSuggestions', 'limits', 'activity', 'milestones',
  watchlistUndo.REMOVED_COLLECTION, recommendationLedger.LEDGER_COLLECTION,
]);

/** Champs de `users/{uid}` qui décrivent le compte, jamais recopiés. */
const MERGE_SKIPPED_ROOT_FIELDS = new Set(['restoreKeyHashes']);

/**
 * Les écritures d'une fusion, envoyées par lots de 400.
 */
class MergeWriter {
  private batch: WriteBatch;
  private pending = 0;
  written = 0;

  /**
   * @param {Firestore} db Firestore.
   */
  constructor(private readonly db: Firestore) {
    this.batch = db.batch();
  }

  /**
   * Écrit un document.
   * @param {DocumentReference} ref Où.
   * @param {Object} data Quoi.
   * @param {boolean} merge Ajouter les champs plutôt que tout remplacer.
   * @return {Promise<void>}
   */
  async set(ref: DocumentReference, data: DocumentData, merge = false) {
    this.batch.set(ref, data, {merge});
    await this.count();
  }

  /**
   * Efface un document.
   * @param {DocumentReference} ref Lequel.
   * @return {Promise<void>}
   */
  async delete(ref: DocumentReference) {
    this.batch.delete(ref);
    await this.count();
  }

  /**
   * Envoie ce qui reste.
   * @return {Promise<void>}
   */
  async flush() {
    if (this.pending === 0) return;
    await this.batch.commit();
    this.written += this.pending;
    this.batch = this.db.batch();
    this.pending = 0;
  }

  /**
   * Envoie le lot quand il est plein.
   * @return {Promise<void>}
   */
  private async count() {
    this.pending++;
    if (this.pending >= DELETE_BATCH_SIZE) await this.flush();
  }
}

/**
 * Ceux des documents nommés qui existent déjà dans une collection.
 * @param {Firestore} db Firestore.
 * @param {CollectionReference} col La collection.
 * @param {string[]} ids Les identifiants à chercher.
 * @return {Promise<Set<string>>} Ceux qui existent.
 */
async function existingIds(
    db: Firestore, col: CollectionReference, ids: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
    const refs = ids.slice(i, i + DELETE_BATCH_SIZE).map((id) => col.doc(id));
    if (refs.length === 0) continue;
    for (const snap of await db.getAll(...refs)) {
      if (snap.exists) found.add(snap.id);
    }
  }
  return found;
}

/**
 * Recopie les données d'un compte dans un autre. Le compte d'arrivée gagne
 * toujours : un document qu'il a déjà n'est pas touché, et sur sa racine
 * seuls les champs qui lui manquent sont ajoutés.
 *
 * Les sous-collections sont lues par `listCollections` : une collection
 * ajoutée plus tard passe d'elle-même, sauf à l'écarter dans
 * `MERGE_SKIPPED`. Chaque document garde son identifiant, ce qui rend la
 * copie rejouable sans doublon si l'app réessaie après une coupure, même
 * pour les journaux à identifiants aléatoires (`swipeLog`,
 * `recommendationHistory`, journaux des soirées).
 *
 * Trois règles de plus :
 *
 * - Les préférences (plateformes, profil déclaré, onboarding, cœurs du
 *   deck, top 10) vont ensemble. Si le compte d'arrivée en a une seule, il
 *   les garde toutes et rien n'est recopié : mêler ses plateformes au profil
 *   déclaré du téléphone ferait un ensemble que personne n'a choisi. La
 *   photo (`preferences/avatar`) ne passe jamais, son fichier est rangé
 *   sous le compte anonyme et part avec lui.
 * - Un film n'est jamais à la fois vu et à voir (`setMediaStatus` retire
 *   l'un quand il écrit l'autre). Un film vu sur le téléphone sort donc de
 *   la watchlist du compte gardé, et un film à voir sur le téléphone n'y
 *   entre pas s'il est déjà vu. Avoir vu un film est un fait, pas un
 *   réglage : il l'emporte, d'où qu'il vienne. Seul un film « à revoir »
 *   est dans les deux.
 * - La galerie passe en premier, pour que la watchlist sache ce qui est vu.
 * @param {Firestore} db Firestore.
 * @param {string} from Le compte anonyme.
 * @param {string} to Le compte gardé.
 * @return {Promise<number>} Le nombre de documents écrits ou effacés.
 */
async function mergeAccountData(
    db: Firestore, from: string, to: string,
): Promise<number> {
  const fromRef = db.collection('users').doc(from);
  const toRef = db.collection('users').doc(to);
  const [collections, toGallery, toWatchlist, toPrefs, fromRoot, toRoot] =
    await Promise.all([
      fromRef.listCollections(),
      toRef.collection('gallery').select().get(),
      toRef.collection('watchlist').select('rewatch').get(),
      toRef.collection('preferences').select().limit(1).get(),
      fromRef.get(),
      toRef.get(),
    ]);
  const seen = new Set(toGallery.docs.map((doc) => doc.id));
  // Un film « à revoir » est dans les deux listes, et c'est voulu.
  const queued = new Set(toWatchlist.docs
      .filter((doc) => doc.get('rewatch') !== true).map((doc) => doc.id));
  const rank = (id: string) => id === 'gallery' ? 0 : 1;
  const ordered = [...collections].sort((x, y) => rank(x.id) - rank(y.id));
  const writer = new MergeWriter(db);

  for (const source of ordered) {
    if (MERGE_SKIPPED.has(source.id)) continue;
    if (source.id === 'preferences' && !toPrefs.empty) continue;
    const docs = (await source.get()).docs;
    const target = toRef.collection(source.id);
    const taken = await existingIds(db, target, docs.map((doc) => doc.id));
    for (const doc of docs) {
      if (taken.has(doc.id)) continue;
      if (source.id === 'preferences' && doc.id === 'avatar') continue;
      if (source.id === 'watchlist' && seen.has(doc.id) &&
          doc.get('rewatch') !== true) continue;
      await writer.set(target.doc(doc.id), doc.data());
      // Le titre recommandé change de compte : le registre de l'ami aussi.
      for (const friend of recommendationLedger.namedIn(
          doc.get('recommendedBy'))) {
        const line = recommendationLedger.line(db, friend, to, doc.id);
        await writer.set(line.ref, line.data);
      }
      if (source.id !== 'gallery') continue;
      seen.add(doc.id);
      if (queued.has(doc.id)) {
        await writer.delete(toRef.collection('watchlist').doc(doc.id));
      }
    }
  }

  const kept = toRoot.data() ?? {};
  const missing = Object.entries(fromRoot.data() ?? {}).filter(([key]) =>
    !(key in kept) && !MERGE_SKIPPED_ROOT_FIELDS.has(key));
  if (missing.length > 0) {
    await writer.set(toRef, Object.fromEntries(missing), true);
  }
  await writer.flush();
  return writer.written;
}

/**
 * Remet d'aplomb ce que le serveur tient hors de l'arbre d'un compte et qui
 * se déduit de sa galerie, après une fusion qui vient de la grossir.
 *
 * - `tasteIndex/{uid}` et `followSuggestionCache/{uid}` sont des caches
 *   reconstruits à la lecture (`tasteIdsFor`, `getFollowSuggestions`) :
 *   les effacer suffit, le prochain appel les refait avec tous les films.
 *   Sans cela, les « films en commun » attendraient trois jours.
 * - `publicProfiles.galleryCount` n'est tenu que par `evaluateBadges`.
 *   On l'écrit tout de suite, aux mêmes conditions (profil existant
 *   seulement).
 *
 * Rien à faire pour le reste, qui se relit de la galerie : les badges sont
 * réévalués par l'app à l'ouverture suivante (ceux du téléphone déjà
 * obtenus ont été recopiés et le restent), le hall of fame lit à chaque
 * passage les films qu'il ne connaît pas encore (`surveyHall`), le temps
 * devant l'écran est une somme faite par l'app, et la carte des films relit
 * toutes les galeries à sa construction.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte gardé.
 * @return {Promise<void>}
 */
async function refreshDerivedAfterMerge(
    db: Firestore, uid: string,
): Promise<void> {
  const profileRef = db.collection('publicProfiles').doc(uid);
  const [profile, titles] = await Promise.all([
    profileRef.get(),
    seenTitleCount(db.collection('users').doc(uid).collection('gallery')),
  ]);
  const batch = db.batch();
  batch.delete(db.collection('tasteIndex').doc(uid));
  batch.delete(db.collection('followSuggestionCache').doc(uid));
  if (profile.exists && profile.get('galleryCount') !== titles) {
    batch.update(profileRef, {galleryCount: titles});
  }
  await batch.commit();
}

/**
 * Le nombre de films (pas de saisons) d'une galerie.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @return {Promise<number>} Le compte.
 */
async function galleryFilmCount(db: Firestore, uid: string): Promise<number> {
  const gallery = db.collection('users').doc(uid).collection('gallery');
  return (await filmsIn(gallery).count().get()).data().count;
}

/**
 * Le compte anonyme désigné par un jeton, vérifié.
 *
 * Les deux conditions comptent : le jeton dit comment la session a été
 * ouverte, la fiche Auth dit ce que le compte est devenu depuis. Un compte
 * qui a rattaché Apple ou Google après coup garde un jeton anonyme encore
 * valide une heure, mais il a désormais une identité à lui et ne doit plus
 * être effacé par une fusion.
 *
 * Une session rouverte par une clé de reprise (`restoreSession`) se
 * présente en `custom`, et non plus en `anonymous`, sur le même compte
 * anonyme. Elle est acceptée aux mêmes conditions : aucun fournisseur
 * d'identité, aucune adresse e-mail. Sans cela, quelqu'un qui a réinstallé
 * l'app ne pourrait plus verser ses films dans son compte existant.
 * @param {unknown} token Le jeton reçu.
 * @return {Promise<string | 'invalid' | 'not_anonymous'>} Le compte, ou la
 *   raison du refus.
 */
async function anonymousSource(
    token: unknown,
): Promise<string | 'invalid' | 'not_anonymous'> {
  if (typeof token !== 'string' || !token) return 'invalid';
  const auth = getAdmin().auth();
  let decoded;
  try {
    decoded = await auth.verifyIdToken(token);
  } catch {
    return 'invalid';
  }
  let user;
  try {
    user = await auth.getUser(decoded.uid);
  } catch (error) {
    // Une panne passagère ne doit pas répondre `invalid_source` : l'app
    // croirait la fusion faite. Elle part en 500, et l'app réessaie.
    if ((error as {code?: string}).code !== 'auth/user-not-found') {
      throw error;
    }
    // Déjà effacé : une fusion précédente est allée au bout, et l'app
    // réessaie après une coupure. Elle prend ce refus pour un succès.
    return 'invalid';
  }
  const provider = decoded.firebase.sign_in_provider;
  if ((provider !== 'anonymous' && provider !== 'custom') ||
      user.providerData.length > 0 || user.email) {
    return 'not_anonymous';
  }
  return decoded.uid;
}

/**
 * Verse les films d'un compte anonyme dans le compte existant, puis efface
 * le compte anonyme.
 *
 * `Authorization: Bearer <jeton du compte gardé>` ; corps
 * `{fromIdToken, commit}`, `fromIdToken` étant le jeton du compte anonyme.
 *
 * - `commit: false` : `{fromFilms, toFilms, fromSeries, toSeries,
 *   fromHandle, fromFollowers}`, ce que contient chaque galerie et le profil
 *   public qui disparaîtra, pour que l'app dise ce qui va se passer avant.
 * - `commit: true` : recopie (`mergeAccountData`), remet les caches
 *   d'aplomb, efface le compte anonyme (`purgeAccount`), puis
 *   `{ok: true, toFilms}`.
 *
 * Refus : 401 `invalid_source` (jeton illisible, expiré, ou compte déjà
 * effacé, ce que l'app prend pour une fusion faite), 400 `not_anonymous`,
 * 400 `same_account`.
 *
 * Pas exportée : elle ne vit que dans `api`, et en tient le délai de deux
 * minutes. Une galerie de mille films se recopie en quelques secondes.
 */
const mergeAccount = onRequest(
    {invoker: 'public', timeoutSeconds: 120},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const to = await verifyAuth(req, res);
        if (!to) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const from = await anonymousSource(body.fromIdToken);
        if (from === 'invalid') {
          res.status(401).json({error: 'invalid_source'});
          return;
        }
        if (from === 'not_anonymous') {
          res.status(400).json({error: 'not_anonymous'});
          return;
        }
        if (from === to) {
          res.status(400).json({error: 'same_account'});
          return;
        }

        const db = getAdmin().firestore();
        if (body.commit !== true) {
          const galleryOf = (uid: string) =>
            db.collection('users').doc(uid).collection('gallery');
          const [fromFilms, toFilms, fromAll, toAll, profile] =
            await Promise.all([
              galleryFilmCount(db, from), galleryFilmCount(db, to),
              seenTitleCount(galleryOf(from)), seenTitleCount(galleryOf(to)),
              db.collection('publicProfiles').doc(from).get(),
            ]);
          const handle = profile.get('handle');
          const followers = Number(profile.get('followerCount'));
          res.status(200).json({
            fromFilms, toFilms,
            fromSeries: Math.max(0, fromAll - fromFilms),
            toSeries: Math.max(0, toAll - toFilms),
            // Le profil public du téléphone ne suit pas : l'app le dit avant.
            fromHandle: typeof handle === 'string' && handle ? handle : null,
            fromFollowers: followers > 0 ? followers : 0,
          });
          return;
        }

        const written = await mergeAccountData(db, from, to);
        const toFilms = await galleryFilmCount(db, to);
        await refreshDerivedAfterMerge(db, to);
        await purgeAccount(from);
        logger.info('mergeAccount done', {from, to, written, toFilms});
        res.status(200).json({ok: true, toFilms});
      } catch (error) {
        logger.error('mergeAccount failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Compte — reprise d'un compte anonyme (Android et iPhone)
//
// Un compte anonyme disparaît avec l'app : la désinstaller ou changer de
// téléphone perd la session, et les films avec. L'app garde donc un secret
// là où la sauvegarde du téléphone l'emporte : Google Block Store sur
// Android, le trousseau iCloud sur iPhone. À la réinstallation, elle le
// présente ici et reçoit de quoi rouvrir le même compte.
//
// Seule l'empreinte du secret est rangée (`restoreKeys/{sha256}`) : une
// fuite de la base ne donne aucune clé utilisable. Cinq clés au plus par
// compte, une par appareil (`issueRestoreKey`).
// ===========================================================================

/** 32 octets en base64url, sans remplissage. */
const RESTORE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * L'empreinte rangée d'une clé de reprise.
 * @param {string} key La clé, telle que l'app la garde.
 * @return {string} Son SHA-256, en hexadécimal.
 */
function restoreKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Les clés gardées par compte : une par appareil (iPhone dans le trousseau
 * iCloud, Android dans Block Store), avec de la marge pour un changement de
 * téléphone ou une réinstallation.
 */
const RESTORE_KEYS_PER_ACCOUNT = 5;

/**
 * Émet une nouvelle clé de reprise pour le compte connecté, anonyme ou non.
 * Réponse : `{key}`, à ranger tel quel.
 *
 * Un compte peut tenir des clés de plusieurs appareils : émettre ne retire
 * pas la précédente, qui est peut-être celle d'un autre téléphone. Au-delà
 * de cinq, les plus anciennes partent.
 *
 * Les empreintes du compte sont listées, de la plus ancienne à la plus
 * récente, dans `users/{uid}.restoreKeyHashes`. Retrouver les plus
 * anciennes par une requête (`uid` égal, tri sur `createdAt`) demanderait un
 * index composite de plus pour une collection où chaque compte a cinq
 * documents au plus ; la liste se lit et s'écrit dans la même transaction
 * que les clés, ce qu'une requête ne permet pas.
 */
const issueRestoreKey = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const key = randomBytes(32).toString('base64url');
        const hash = restoreKeyHash(key);
        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        // En transaction : deux appareils qui émettent en même temps
        // perdraient sinon l'empreinte de l'un des deux, et sa clé ne
        // partirait plus jamais.
        await db.runTransaction(async (tx) => {
          const stored = (await tx.get(userRef)).get('restoreKeyHashes');
          const hashes = Array.isArray(stored) ?
            stored.filter((h): h is string => typeof h === 'string') : [];
          hashes.push(hash);
          const dropped = hashes.splice(
              0, Math.max(0, hashes.length - RESTORE_KEYS_PER_ACCOUNT));
          for (const old of dropped) {
            tx.delete(db.collection(RESTORE_KEYS).doc(old));
          }
          tx.set(db.collection(RESTORE_KEYS).doc(hash),
              {uid, createdAt: Timestamp.now()});
          tx.set(userRef, {restoreKeyHashes: hashes}, {merge: true});
        });
        res.status(200).json({key});
      } catch (error) {
        logger.error('issueRestoreKey failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Rouvre un compte à partir de sa clé de reprise : `{key}` donne
 * `{customToken}`, que l'app passe à `signInWithCustomToken`.
 *
 * Sans authentification Firebase, forcément : l'app n'a pas encore de
 * session. L'attestation de l'app (App Check) est vérifiée comme partout.
 *
 * Pas de limite de débit : la base n'en a que par compte (`limits`), et il
 * n'y a pas de compte ici. Elle ne servirait d'ailleurs à rien. Une clé
 * vaut 256 bits tirés au hasard : même à un milliard d'essais par seconde,
 * en trouver une parmi un million prendrait plus de 10^50 ans.
 *
 * `createCustomToken` signe le jeton avec le compte de service des
 * fonctions. Il faut à ce compte le rôle « Service Account Token Creator »
 * (`iam.serviceAccounts.signBlob`) sur lui-même : sans lui, l'appel échoue
 * en production et la route répond 500.
 *
 * Refus : 400 `invalid_key` (forme), 404 `unknown_key` (clé inconnue ou
 * compte effacé depuis).
 */
const restoreSession = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;

        const key = (req.body as Record<string, unknown> | undefined)?.key;
        if (typeof key !== 'string' || !RESTORE_KEY_PATTERN.test(key)) {
          res.status(400).json({error: 'invalid_key'});
          return;
        }
        const a = getAdmin();
        const ref = a.firestore().collection(RESTORE_KEYS)
            .doc(restoreKeyHash(key));
        const uid = (await ref.get()).get('uid');
        if (typeof uid !== 'string') {
          res.status(404).json({error: 'unknown_key'});
          return;
        }
        try {
          await a.auth().getUser(uid);
        } catch (error) {
          if ((error as {code?: string}).code !== 'auth/user-not-found') {
            throw error;
          }
          // Un compte effacé hors de `purgeAccount` (console) : la clé ne
          // mène plus nulle part.
          await ref.delete();
          res.status(404).json({error: 'unknown_key'});
          return;
        }
        const customToken = await a.auth().createCustomToken(uid);
        res.status(200).json({customToken});
      } catch (error) {
        logger.error('restoreSession failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Accueil — getHomeRows
//
// Les trois rangées personnalisées de l'accueil en un seul appel authentifié :
// le serveur a déjà la galerie et le profil déclaré en main, les découper en
// trois requêtes ferait payer trois fois la même lecture Firestore.
// ===========================================================================

/** Fenêtre considérée comme « encore à l'affiche », en jours. */
const THEATERS_WINDOW_DAYS = 56;
/** Films renvoyés par rangée. */
const HOME_ROW_SIZE = 20;

/**
 * Date au format `YYYY-MM-DD` attendu par TMDB.
 * @param {Date} date Date à formater.
 * @return {string} Date au format `YYYY-MM-DD`.
 */
function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Les films sortis en salle en France sur la fenêtre récente.
 *
 * `/discover` plutôt que `/movie/now_playing` : la fenêtre, le tri et le
 * filtrage restent sous contrôle, ce qui permet ensuite de classer selon les
 * goûts — impossible avec `now_playing`, qui renvoie une liste figée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Films à l'affiche.
 */
async function fetchInTheaters(ctx: TMDBContext): Promise<DiscoverRow[]> {
  const now = new Date();
  const from =
    new Date(now.getTime() - THEATERS_WINDOW_DAYS * 24 * 3600 * 1000);

  // La fenêtre glisse chaque nuit. Elle figure dans les paramètres, donc dans
  // l'URL, donc dans la clé de cache : la veille s'évince d'elle-même.
  const requests = [1, 2].map((page) => tmdbShared('/discover/movie', {
    'region': ctx.region,
    'include_adult': 'false',
    'include_video': 'false',
    // 3 = sortie en salle, 2 = première limitée.
    'with_release_type': '3|2',
    'primary_release_date.gte': isoDate(from),
    'primary_release_date.lte': isoDate(now),
    'sort_by': 'popularity.desc',
    'page': String(page),
  }, ctx));

  const settled = await Promise.allSettled(requests);
  return settled.flatMap((result) => rowsFrom(result, 'results'));
}

/** Nombre de tendances garanties après filtrage — jamais moins. */
const TRENDING_MIN_SIZE = 10;
/** Pages initiales, récupérées en parallèle. */
const TRENDING_INITIAL_PAGES = 3;
/** Plafond de pages en cas de repli : borne le pire cas en latence. */
const TRENDING_MAX_PAGES = 6;

/**
 * Un lot de pages de `/trending/movie/week`, récupérées en parallèle.
 * @param {number[]} pages Pages à récupérer.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Lignes brutes, non filtrées.
 */
async function fetchTrendingPages(
    pages: number[], ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  // Films et séries ensemble, dans le classement que TMDB établit pour les
  // deux : « ce qui se regarde cette semaine » ne se demande pas de quel
  // format il s'agit. Les personnes, que la même liste renvoie, sont écartées.
  const settled = await Promise.allSettled(pages.map((page) => tmdbShared(
      '/trending/all/week',
      {page: String(page)},
      ctx,
  )));
  return mediaRowsFromMulti(
      settled.flatMap((result) => rowsFrom(result, 'results')),
  );
}

/**
 * Les films et les séries d'une liste mêlée de TMDB (`/trending/all`,
 * `/search/multi`), ramenés à une seule forme de ligne.
 *
 * Les séries y portent `name` et `first_air_date` là où les films portent
 * `title` et `release_date`, et leurs genres propres : on les aligne ici
 * pour que tout ce qui suit lise une série comme un film. Les personnes,
 * que ces listes renvoient aussi, sont écartées.
 * @param {DiscoverRow[]} rows Lignes brutes de TMDB.
 * @return {DiscoverRow[]} Films et séries, dans l'ordre reçu.
 */
function mediaRowsFromMulti(rows: DiscoverRow[]): DiscoverRow[] {
  return rows.flatMap((row): DiscoverRow[] => {
    const raw = row as DiscoverRow & {
      name?: string; first_air_date?: string; media_type?: string;
    };
    if (raw.media_type === 'movie') return [{...raw, media_type: 'movie'}];
    if (raw.media_type !== 'tv') return [];
    return [{
      ...raw,
      media_type: 'tv',
      title: raw.name,
      release_date: raw.first_air_date ?? null,
      genre_ids: series.normalizeTvGenres(raw.genre_ids),
    }];
  });
}

/**
 * Ajoute à chaque série d'une rangée son nombre de saisons sorties : c'est
 * ce que la plaque de l'affiche écrit à la place du mot « série ».
 * @param {DiscoverRow[]} rows Rangée déjà nettoyée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} La même rangée, séries complétées.
 */
async function withSeasonCounts(
    rows: DiscoverRow[], ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  const today = todayISO();
  return Promise.all(rows.map(async (row) => {
    if (row.media_type !== 'tv') return row;
    try {
      const detail = await tmdbShared(
          `/tv/${row.id}`, tvDetailQuery(ctx), ctx,
      );
      return {
        ...row,
        season_count: series.airedSeasonCount(
            series.listSeasons(detail.seasons), today,
        ),
      };
    } catch {
      return row;
    }
  }));
}

/**
 * Une ligne d'accueil, avec son format : l'app ouvre une fiche de film ou un
 * dossier de série selon lui.
 * @param {DiscoverRow} row Ligne nettoyée.
 * @return {Record<string, unknown>} La ligne, prête à envoyer.
 */
function homeRowToJSON(row: DiscoverRow): Record<string, unknown> {
  return {
    ...discoverRowToJSON(row),
    media_type: row.media_type ?? 'movie',
    season_count: row.season_count ?? null,
  };
}

/**
 * Complète une liste de tendances jusqu'au plancher garanti, si besoin.
 *
 * Les plus gros cartons du box-office trustent souvent le haut du classement
 * brut — exactement ceux qu'exclut `theatricalExclusion`. Le chargement
 * initial (3 pages) suffit presque toujours après ce filtrage ; cette boucle
 * ne paie le coût d'un aller-retour de plus que dans le cas contraire, plutôt
 * que d'espérer que 3 pages suffisent toujours.
 * @param {DiscoverRow[]} initial Lignes déjà récupérées.
 * @param {DeclaredProfile} declared Profil déclaré, pour le même filtrage
 *   que la réponse finale.
 * @param {Set<number>} theatricalExclusion Films encore à l'affiche.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Lignes brutes, assez nombreuses pour
 *   couvrir `TRENDING_MIN_SIZE` une fois nettoyées par l'appelant.
 */
async function backfillTrending(
    initial: DiscoverRow[],
    declared: DeclaredProfile,
    theatricalExclusion: Set<number>,
    ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  let rows = initial;
  let nextPage = TRENDING_INITIAL_PAGES + 1;
  while (
    cleanHomeRow(rows, declared, theatricalExclusion).length <
      TRENDING_MIN_SIZE &&
    nextPage <= TRENDING_MAX_PAGES
  ) {
    rows = rows.concat(await fetchTrendingPages([nextPage], ctx));
    nextPage++;
  }
  return rows;
}

/**
 * Assainit une rangée : affiche obligatoire, genres bannis écartés, doublons
 * et identifiants exclus retirés, taille plafonnée.
 * @param {DiscoverRow[]} rows Lignes brutes.
 * @param {DeclaredProfile} declared Profil déclaré.
 * @param {Set<number>} excluded Identifiants à retirer.
 * @return {DiscoverRow[]} Rangée propre.
 */
function cleanHomeRow(
    rows: DiscoverRow[],
    declared: DeclaredProfile,
    excluded: Set<number>,
): DiscoverRow[] {
  const seen = new Set<string>();
  const out: DiscoverRow[] = [];
  for (const row of rows) {
    if (typeof row.id !== 'number') continue;
    // La clé porte le format : la série 1399 et le film 1399 sont deux
    // lignes, et les exclusions — des films à l'affiche, la graine — ne
    // concernent que les films.
    const isFilm = (row.media_type ?? 'movie') === 'movie';
    const key = `${isFilm ? 'movie' : 'tv'}-${row.id}`;
    if (seen.has(key)) continue;
    if (!row.poster_path) continue;
    if (isFilm && excluded.has(row.id)) continue;
    const isBanned =
      (row.genre_ids ?? []).some((id) => declared.bannedGenreIDs.has(id));
    if (isBanned) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= HOME_ROW_SIZE) break;
  }
  return out;
}

/**
 * Renvoie les rangées personnalisées de l'accueil : à l'affiche, semée par la
 * galerie, et tendances.
 */
export const getHomeRows = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const a = getAdmin();
        const db = a.firestore();
        const userRef = db.collection('users').doc(uid);

        // Le profil de goût n'est plus construit ici : les deux rangées qui
        // s'en servaient rangent désormais par popularité et par date d'ajout.
        // Il coûtait une lecture de `preferences/swipeProfile` à chaque
        // ouverture de l'accueil, pour un score que plus personne ne lit.
        // Une version de l'app antérieure aux séries ouvrirait la série 1399
        // comme le film 1399 : sans la marque, les tendances restent des films.
        const seriesAware =
          (req.body as Record<string, unknown> | undefined)?.series === true;
        // Quatre champs suffisent ici : une galerie de mille films se lisait
        // en entier pour en tirer un titre et une date.
        const [gallerySnap, declared] = await Promise.all([
          filmsIn(userRef.collection('gallery'))
              .select('tmdbId', 'title', 'addedAt', 'dislikedAt').get(),
          fetchDeclaredProfile(db, uid),
        ]);

        const titleById = new Map<number, string>();
        for (const doc of gallerySnap.docs) {
          const id = doc.get('tmdbId');
          const title = doc.get('title');
          if (typeof id === 'number' && typeof title === 'string') {
            titleById.set(id, title);
          }
        }

        // Le dernier film ajouté à la galerie, et lui seul.
        //
        // La graine venait de `pickSeedIds`, qui mêle les ajouts récents à
        // quelques anciens puis mélange le tout : la rangée changeait de film
        // de référence à chaque ouverture, sans que rien ne l'explique. Ce
        // brassage a son sens pour le deck de swipe, qui doit couvrir large et
        // ne pas se refermer sur la dernière lubie ; l'accueil, lui, a besoin
        // d'être compris du premier coup d'œil, et « parce que tu as vu X »
        // n'est lisible que si X est le film qu'on vient de marquer.
        // Sauf s'il est « pas aimé » : « parce que tu as vu X » proposerait
        // alors exactement ce qu'on vient de dire ne pas vouloir.
        const seedId = gallerySnap.docs
            .filter((doc) => !(doc.get('dislikedAt') instanceof Timestamp))
            .map((doc) => ({
              id: doc.get('tmdbId') as unknown,
              addedAt: doc.get('addedAt') as
                Timestamp | undefined,
            }))
            .filter((entry): entry is {
              id: number;
              addedAt: Timestamp | undefined;
            } => typeof entry.id === 'number')
            .sort((left, right) =>
              (right.addedAt?.toMillis() ?? 0) -
              (left.addedAt?.toMillis() ?? 0))[0]?.id ?? null;
        // Deux chaînes indépendantes partent ensemble. Les tendances passent
        // par quatre étapes qui s'attendent ; « parce que tu as vu » et la
        // rangée du Hall n'en dépendent pas, et attendaient pourtant la fin de
        // la dernière avant de commencer. `Promise.all` tient les deux : une
        // erreur de l'une ne laisse pas l'autre échouer sans personne pour la
        // recevoir.
        const sideRows = async (): Promise<[
          DiscoverRow[], Record<string, unknown>[],
        ]> => Promise.all([
          (seedId === null ? Promise.resolve([] as DiscoverRow[]) :
            tmdbShared(`/movie/${seedId}/recommendations`, {
              page: '1',
            }, tmdb(req, res))
                .then((data) => Array.isArray(data.results) ?
                  data.results as DiscoverRow[] : [])
                .catch(() => [] as DiscoverRow[]))
              .then((raw) => servableRows(db, raw, tmdb(req, res))),
          // Une rangée de plus ne doit jamais coûter l'accueil.
          (req.body as Record<string, unknown> | undefined)?.hall === true ?
            hallHomeRow(db, uid, declared, tmdb(req, res)).catch((error) => {
              logger.warn('hall home row failed', {error});
              return [];
            }) : Promise.resolve([]),
        ]);

        const mainRows = async () => {
          const [theaters, trendingInitial] = await Promise.all([
            fetchInTheaters(tmdb(req, res)),
            fetchTrendingPages(
                Array.from({length: TRENDING_INITIAL_PAGES}, (_, i) => i + 1),
                tmdb(req, res),
            ),
          ]);

          // Popularité décroissante, et rien d'autre. La rangée a d'abord
          // classé par correspondance avec les goûts, la popularité ne servant
          // qu'à départager ; l'ordre obtenu était juste mais illisible,
          // puisque rien à l'écran n'explique pourquoi tel film passe devant
          // tel autre. « Au cinéma en ce moment » énonce un fait, pas une
          // recommandation : on range donc par ce que le titre laisse attendre.
          //
          // Les deux pages viennent déjà de TMDB en `popularity.desc`, mais on
          // retrie explicitement : leur concaténation n'est ordonnée que tant
          // que les pages arrivent dans l'ordre, ce que `allSettled` ne promet
          // pas.
          const rankedTheaters = [...theaters].sort(
              (left, right) =>
                (right.popularity ?? 0) - (left.popularity ?? 0));

          // Un film encore en salle a déjà sa rangée dédiée : le retrouver
          // aussi dans les tendances ferait doublon et brouillerait la
          // distinction entre « au cinéma » et « disponible ailleurs en ce
          // moment ».
          const theatricalExclusion = new Set(
              theaters
                  .filter((row) => typeof row.id === 'number')
                  .map((row) => row.id),
          );
          const trending = await backfillTrending(
              trendingInitial, declared, theatricalExclusion, tmdb(req, res),
          );

          // Les films des tendances passent par la même porte que le deck :
          // un film annoncé fait parler de lui bien avant qu'on puisse le
          // voir. Les séries gardent leur place, dans l'ordre de TMDB.
          const servableTrendingFilms = new Set((await servableRows(
              db, trending.filter((row) => row.media_type !== 'tv'),
              tmdb(req, res),
          )).map((row) => row.id));
          const trendingRow = await withSeasonCounts(
              cleanHomeRow(
                  trending.filter((row) => row.media_type === 'tv' ?
                    seriesAware : servableTrendingFilms.has(row.id)),
                  declared, theatricalExclusion,
              ),
              tmdb(req, res),
          );
          return {rankedTheaters, trendingRow};
        };

        const [{rankedTheaters, trendingRow}, [seeded, hallRow]] =
          await Promise.all([mainRows(), sideRows()]);

        const noExclusion = new Set<number>();
        const seededExclusion = seedId === null ?
          noExclusion : new Set<number>([seedId]);

        res.status(200).json({
          hall_of_fame: hallRow,
          in_theaters: cleanHomeRow(rankedTheaters, declared, noExclusion)
              .map(homeRowToJSON),
          trending: trendingRow.map(homeRowToJSON),
          because_you_watched: seedId === null ? null : {
            seed_id: seedId,
            seed_title: titleById.get(seedId) ?? null,
            items: cleanHomeRow(seeded, declared, seededExclusion)
                .map(homeRowToJSON),
          },
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getHomeRows failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Recherche de titres — searchTitles
// ===========================================================================

/** Longueur maximale d'une recherche transmise à TMDB. */
const SEARCH_TITLES_QUERY_MAX = 80;
/** Résultats renvoyés au plus. */
const SEARCH_TITLES_MAX = 20;

/**
 * Cherche des films et des séries par leur titre.
 *
 * Rien n'est filtré ni selon les genres refusés ni selon la bibliothèque :
 * une recherche explicite rend ce qui a été demandé. Écarter un film qu'on
 * vient de taper mot pour mot laisserait croire qu'il n'existe pas.
 *
 * Le titre exact remonte en tête, le reste garde l'ordre de pertinence de
 * TMDB. Sans ce coup de pouce, « Alien » se perd derrière les suites plus
 * populaires dont le titre le contient.
 *
 * Avec `page`, films et séries sont lus à part, vingt de chaque, et
 * `hasMore` dit s'il en reste. `format` demande la suite de l'un des deux.
 * Sans `page`, une seule liste mêlée : la forme des versions d'avant.
 */
export const searchTitles = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = req.body?.query;
        const query = typeof raw === 'string' ?
          raw.trim().slice(0, SEARCH_TITLES_QUERY_MAX) : '';
        if ([...query].length < 2) {
          res.status(400).json({error: 'invalid_query'});
          return;
        }

        const ctx = tmdb(req, res);
        // La suite d'une liste, format par format. La première page en porte
        // deux : l'app devine d'après elles quel onglet montrer.
        const page = positiveInt(req.body?.page);
        const format = req.body?.format;
        if (page !== null) {
          const asked: titleSearch.TitleFormat[] =
            format === 'movie' || format === 'tv' ? [format] : ['movie', 'tv'];
          if (page > BROWSE_PAGE_MAX) {
            res.status(400).json({error: 'invalid_request'});
            return;
          }
          const lists = await Promise.all(asked.map((kind) =>
            searchPage(kind, query, page, ctx)));
          const found = await withSeasonCounts(
              lists.flatMap((list) => list.rows), ctx);
          res.status(200).json({
            results: found.map(browseRowToJSON),
            page,
            hasMore: Object.fromEntries(
                asked.map((kind, index) => [kind, lists[index].hasMore])),
          });
          return;
        }

        const payload = await tmdbGET('/search/multi', {
          query,
          include_adult: 'false',
          page: '1',
        }, ctx);
        const results = Array.isArray(payload.results) ?
          payload.results as DiscoverRow[] : [];

        const wanted = normalizeSearchText(query);
        const ranked = mediaRowsFromMulti(results)
            .filter((row) => !!row.title?.trim())
            .map((row, index) => ({
              row,
              index,
              exact: normalizeSearchText(row.title ?? '') === wanted,
            }))
            // L'index départage explicitement : l'ordre de TMDB est celui
            // de la pertinence, on ne le perd pas au tri.
            .sort((a, b) => Number(b.exact) - Number(a.exact) ||
              a.index - b.index)
            .slice(0, SEARCH_TITLES_MAX)
            .map((entry) => entry.row);

        const rows = await withSeasonCounts(ranked, ctx);
        res.status(200).json({results: rows.map(homeRowToJSON)});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('searchTitles failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Recherche filtrée — browseTitles
// ===========================================================================

/** Titres par page. C'est la taille d'une page TMDB. */
const BROWSE_PAGE_SIZE = 20;
/** TMDB refuse toute page au-delà. */
const BROWSE_PAGE_MAX = 500;
/**
 * Pages de `/search` lues quand un titre est tapé avec des filtres. Cent
 * résultats : au-delà, TMDB ne rend plus que des titres lointains.
 */
const BROWSE_SEARCH_PAGES = 5;
/** Fiches lues en parallèle pour connaître le pays d'un film. */
const BROWSE_DETAIL_CONCURRENCY = 10;

/** Une page de titres filtrés. */
interface BrowsePage {
  rows: DiscoverRow[];
  total: number;
  hasMore: boolean;
}

/**
 * Met une ligne `/discover` ou `/search` d'un seul format à la forme
 * commune : ces listes ne portent pas `media_type`, et les séries y ont
 * leurs propres noms de champs.
 *
 * Les genres restent ceux du format : les filtres se comparent à eux. Ils
 * sont ramenés aux genres de films à l'envoi (voir `browseRowToJSON`).
 * @param {DiscoverRow} row Ligne brute.
 * @param {titleSearch.TitleFormat} format Format de la liste.
 * @return {DiscoverRow} La ligne.
 */
function browseRow(
    row: DiscoverRow, format: titleSearch.TitleFormat,
): DiscoverRow {
  if (format === 'movie') return {...row, media_type: 'movie'};
  const raw = row as DiscoverRow & {name?: string; first_air_date?: string};
  return {
    ...raw,
    media_type: 'tv',
    title: raw.name,
    release_date: raw.first_air_date ?? null,
  };
}

/**
 * Une ligne filtrée, prête à envoyer.
 * @param {DiscoverRow} row Ligne, avec les genres de son format.
 * @return {Record<string, unknown>} La ligne envoyée.
 */
function browseRowToJSON(row: DiscoverRow): Record<string, unknown> {
  return homeRowToJSON(row.media_type === 'tv' ?
    {...row, genre_ids: series.normalizeTvGenres(row.genre_ids)} : row);
}

/**
 * Les lignes d'une page TMDB qui ont un titre à afficher.
 * @param {Record<string, unknown>} payload Réponse de TMDB.
 * @param {titleSearch.TitleFormat} format Format de la liste.
 * @return {DiscoverRow[]} Les lignes.
 */
function browseRowsOf(
    payload: Record<string, unknown>, format: titleSearch.TitleFormat,
): DiscoverRow[] {
  const results = Array.isArray(payload.results) ?
    payload.results as DiscoverRow[] : [];
  return results.map((row) => browseRow(row, format))
      .filter((row) => !!row.title?.trim());
}

/**
 * Les titres qui passent les filtres, sans titre tapé : TMDB fait tout.
 * @param {titleSearch.TitleFormat} format Film ou série.
 * @param {titleSearch.TitleFilters} filters Filtres lus.
 * @param {number} page Page demandée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<BrowsePage>} La page.
 */
async function browseByFilters(
    format: titleSearch.TitleFormat,
    filters: titleSearch.TitleFilters,
    page: number,
    ctx: TMDBContext,
): Promise<BrowsePage> {
  const payload = await tmdbGET(
      `/discover/${format}`,
      titleSearch.discoverParams(format, filters, page), ctx,
  );
  const total = Number(payload.total_results) || 0;
  const pages = Math.min(Number(payload.total_pages) || 0, BROWSE_PAGE_MAX);
  return {
    rows: browseRowsOf(payload, format), total, hasMore: page < pages,
  };
}

/**
 * Les pays d'origine d'un titre. TMDB les donne avec une série trouvée par
 * son titre, jamais avec un film : il faut alors lire sa fiche.
 * @param {DiscoverRow} row Ligne trouvée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<string[]>} Les codes, vides si la fiche est illisible.
 */
async function originOf(
    row: DiscoverRow, ctx: TMDBContext,
): Promise<string[]> {
  if (row.media_type === 'tv') return row.origin_country ?? [];
  try {
    const detail = await tmdbGET(`/movie/${row.id}`, {}, ctx);
    return Array.isArray(detail.origin_country) ?
      detail.origin_country as string[] : [];
  } catch (error) {
    logger.warn('originOf failed', {id: row.id, error});
    return [];
  }
}

/**
 * Les titres qui portent ce qui est tapé et passent les filtres.
 *
 * Le titre exact passe devant, comme dans `searchTitles`.
 * @param {titleSearch.TitleFormat} format Film ou série.
 * @param {string} query Titre tapé.
 * @param {titleSearch.TitleFilters} filters Filtres lus.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Tous les titres trouvés, classés.
 */
async function searchWithFilters(
    format: titleSearch.TitleFormat,
    query: string,
    filters: titleSearch.TitleFilters,
    ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  const read = (page: number) => tmdbGET(`/search/${format}`, {
    query, include_adult: 'false', page: String(page),
  }, ctx);
  const first = await read(1);
  const pages = Math.min(
      Number(first.total_pages) || 1, BROWSE_SEARCH_PAGES,
  );
  const rest = await Promise.all(
      Array.from({length: Math.max(0, pages - 1)}, (_, i) => read(i + 2)),
  );

  const seen = new Set<number>();
  const candidates = [first, ...rest]
      .flatMap((payload) => browseRowsOf(payload, format))
      .filter((row) => {
        if (seen.has(row.id)) return false;
        seen.add(row.id);
        return titleSearch.matchesDateAndGenres(row, filters);
      });

  let kept = candidates;
  if (filters.countries.length > 0) {
    const wanted = new Set(titleSearch.originCodes(filters.countries));
    const origins = await mapWithConcurrency(
        candidates, BROWSE_DETAIL_CONCURRENCY, (row) => originOf(row, ctx),
    );
    kept = candidates.filter((_, index) =>
      origins[index].some((code) => wanted.has(code)));
  }

  const typed = normalizeSearchText(query);
  const isExact = (row: DiscoverRow) =>
    Number(normalizeSearchText(row.title ?? '') === typed);
  // Tri stable : à égalité, l'ordre de pertinence de TMDB reste.
  return [...kept].sort((a, b) => isExact(b) - isExact(a));
}

/**
 * Une page de titres trouvés par leur nom, le titre exact en tête.
 * @param {titleSearch.TitleFormat} format Film ou série.
 * @param {string} query Titre tapé.
 * @param {number} page Page demandée, à partir de 1.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<BrowsePage>} La page.
 */
async function searchPage(
    format: titleSearch.TitleFormat, query: string, page: number,
    ctx: TMDBContext,
): Promise<BrowsePage> {
  const payload = await tmdbGET(`/search/${format}`, {
    query, include_adult: 'false', page: String(page),
  }, ctx);
  const wanted = normalizeSearchText(query);
  const isExact = (row: DiscoverRow) =>
    Number(normalizeSearchText(row.title ?? '') === wanted);
  return {
    rows: browseRowsOf(payload, format)
        .sort((a, b) => isExact(b) - isExact(a)),
    total: Number(payload.total_results) || 0,
    hasMore: page < Math.min(Number(payload.total_pages) || 0, BROWSE_PAGE_MAX),
  };
}

/**
 * Cherche des films ou des séries par période, genre et pays, avec ou sans
 * titre.
 *
 * Quand rien ne passe, `relaxed` dit combien de titres rendrait le retrait
 * de chaque filtre : l'app le propose au lieu d'un écran sans issue.
 */
export const browseTitles = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const format = body.format;
        const page = body.page ?? 1;
        const filters = titleSearch.parseFilters(body);
        if ((format !== 'movie' && format !== 'tv') || !filters ||
            typeof page !== 'number' || !Number.isInteger(page) ||
            page < 1 || page > BROWSE_PAGE_MAX) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }
        const active = titleSearch.activeFilters(filters);
        if (active.length === 0) {
          res.status(400).json({error: 'missing_filter'});
          return;
        }
        const query = typeof body.query === 'string' ?
          body.query.trim().slice(0, SEARCH_TITLES_QUERY_MAX) : '';
        const ctx = tmdb(req, res);

        const run = async (
            wanted: titleSearch.TitleFilters, at: number,
        ): Promise<BrowsePage> => {
          if (!query) return browseByFilters(format, wanted, at, ctx);
          const found = await searchWithFilters(format, query, wanted, ctx);
          const end = at * BROWSE_PAGE_SIZE;
          return {
            rows: found.slice(end - BROWSE_PAGE_SIZE, end),
            total: found.length,
            hasMore: end < found.length,
          };
        };

        const result = await run(filters, page);
        const relaxed = result.total > 0 ? [] : await Promise.all(
            active.map(async (name) => {
              const wider = titleSearch.withoutFilter(filters, name);
              // Le dernier filtre retiré, il ne reste rien à compter sans
              // titre : ce serait le catalogue entier.
              if (!query && active.length === 1) return {name, total: 0};
              return {name, total: (await run(wider, 1)).total};
            }),
        );

        // Les saisons ne s'écrivent que dans la liste, celle qu'on voit
        // avec un titre. La grille d'affiches n'en montre pas.
        const rows = query ?
          await withSeasonCounts(result.rows, ctx) : result.rows;
        res.status(200).json({
          results: rows.map(browseRowToJSON),
          page,
          total: result.total,
          hasMore: result.hasMore,
          relaxed: relaxed.filter((entry) => entry.total > 0),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('browseTitles failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Partage d'une vidéo — resolveSharedLink, addSharedToWatchlist
//
// L'extension de partage, ou le champ « Ajouter depuis une vidéo » de l'app,
// envoie le lien d'une vidéo TikTok (TikTok seulement depuis le 10 décembre
// 2026). Le premier point d'entrée propose les films dont la vidéo parle ;
// le second range celui qu'on a choisi dans la liste « À voir », en gardant
// le lien de la vidéo. Voir `shared-link.ts`.
// ===========================================================================

/** Candidats rendus au plus par resolveSharedLink. */
const SHARED_CANDIDATES_MAX = 8;
/** Recherches TMDB tirées d'une même source (légende, écran, oral). */
const SHARED_QUERIES_PER_SOURCE = 6;
/** Recherches TMDB tirées de la transcription de ce qui est dit. */
const SHARED_QUERIES_SPOKEN = 12;
/** Recherches TMDB lancées au plus pour un partage. */
const SHARED_QUERIES_MAX = 20;
/** Vidéos gardées au plus sur une même entrée de watchlist. */
const SHARED_SOURCES_MAX = 5;

/**
 * Le texte partagé, adresses retirées. Certaines applications envoient la
 * légende avec le lien ; d'autres, seulement du texte (« Regarde Dune »).
 * @param {string | null} text Texte reçu.
 * @return {string | null} Texte sans adresse.
 */
function sharedTextWithoutURL(text: string | null): string | null {
  if (!text) return null;
  return sharedLink.cleanText(text.replace(/https?:\/\/\S+/g, ' '));
}

export const resolveSharedLink = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const text = sharedLink.cleanText(req.body?.text);
        // Un lien TikTok, rien d'autre : sans lui, il n'y a ni transcription
        // ni texte posé sur la vidéo à lire.
        const parsed = sharedLink.parseSharedURL(req.body?.url);
        if (!parsed) {
          res.status(400).json({error: 'unsupported_link'});
          return;
        }

        const facts = await sharedLink.fetchVideoFacts(parsed.url);
        const caption = facts.caption ?? sharedTextWithoutURL(text);
        // La page porte le texte posé sur la vidéo et la transcription de ce
        // qui est dit : la vidéo n'est pas téléchargée.
        const screenText = facts.screenText;
        const speech = facts.speech;

        // Le texte écrit sur la vidéo d'abord : c'est là que les créateurs
        // posent le titre. La légende ensuite, l'oral en dernier, parce que
        // la transcription écorche souvent les titres anglais.
        const queries: string[] = [];
        const seenQueries = new Set<string>();
        const sources: [string | null, number, boolean][] = [
          [screenText, SHARED_QUERIES_PER_SOURCE, false],
          [caption, SHARED_QUERIES_PER_SOURCE, false],
          // Une vidéo parlée cite souvent cinq films ou plus.
          [speech, SHARED_QUERIES_SPOKEN, true],
        ];
        for (const [source, limit, spoken] of sources) {
          if (!source) continue;
          for (const query of sharedLink.captionQueries(
              source, limit, spoken)) {
            const key = sharedLink.normalizeForMatch(query);
            if (seenQueries.has(key)) continue;
            seenQueries.add(key);
            queries.push(query);
          }
        }
        queries.splice(SHARED_QUERIES_MAX);
        const everything = [caption, screenText, speech]
            .filter((part): part is string => !!part).join('\n');

        const ctx = tmdb(req, res);
        const searches = await Promise.all(queries.map(async (query) => {
          try {
            const payload = await tmdbGET('/search/multi', {
              query,
              include_adult: 'false',
              page: '1',
            }, ctx);
            const results = Array.isArray(payload.results) ?
              payload.results as DiscoverRow[] : [];
            return {query, rows: mediaRowsFromMulti(results)};
          } catch {
            return {query, rows: [] as DiscoverRow[]};
          }
        }));

        const byKey = new Map<string, {
          row: DiscoverRow; input: sharedLink.ScoredInput;
        }>();
        for (const {query, rows} of searches) {
          rows.filter((row) => !!row.title?.trim()).slice(0, 8)
              .forEach((row, rank) => {
                const key = `${row.media_type ?? 'movie'}-${row.id}`;
                const known = byKey.get(key);
                if (known) {
                  known.input.ranks.push({query, rank});
                  return;
                }
                const raw = row as DiscoverRow & {
                  original_title?: string; original_name?: string;
                };
                byKey.set(key, {row, input: {
                  key,
                  title: row.title ?? '',
                  originalTitle: raw.original_title ?? raw.original_name ??
                    null,
                  voteCount: row.vote_count ?? 0,
                  ranks: [{query, rank}],
                }});
              });
        }

        const ranked = sharedLink.rankCandidates(
            [...byKey.values()].map((entry) => entry.input),
            everything, queries,
        ).slice(0, SHARED_CANDIDATES_MAX);
        const inCaption = new Map(ranked.map((r) => [r.key, r.inCaption]));
        const rows = await withSeasonCounts(
            ranked.flatMap((r) => byKey.get(r.key)?.row ?? []), ctx,
        );

        res.status(200).json({
          platform: facts.platform,
          source_url: facts.url,
          author: facts.author,
          caption: caption ? caption.slice(0, 400) : null,
          screen_text: screenText ? screenText.slice(0, 600) : null,
          speech: speech ? speech.slice(0, 1200) : null,
          query: queries[0] ?? null,
          results: rows.map((row) => ({
            ...homeRowToJSON(row),
            in_caption:
              inCaption.get(`${row.media_type ?? 'movie'}-${row.id}`) ?? false,
          })),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('resolveSharedLink failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** La vidéo d'où vient un film, telle qu'on la garde sur l'entrée. */
interface SharedSource {
  platform: sharedLink.SharedPlatform;
  url: string;
  author: string | null;
}

/**
 * Valide la source envoyée par l'extension : une adresse d'un hôte connu,
 * rendue propre côté serveur, jamais recopiée telle quelle.
 * @param {unknown} raw Valeur reçue.
 * @return {SharedSource | null} La source acceptée.
 */
function sanitizeSharedSource(raw: unknown): SharedSource | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  const parsed = sharedLink.parseSharedURL(source.url);
  if (!parsed) return null;
  const author = sharedLink.cleanText(source.author)?.slice(0, 80) ?? null;
  return {
    platform: parsed.platform,
    url: sharedLink.canonicalURL(parsed.url),
    author,
  };
}

/**
 * Le numéro de saison d'une entrée de série, ou null.
 * @param {string} id Identifiant du document.
 * @return {number | null} La saison.
 */
function seasonOfEntry(id: string): number | null {
  return series.parseSeasonEntryId(id)?.season ?? null;
}

export const addSharedToWatchlist = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const item = sanitizeMediaItem(req.body?.item);
        if (!item || (item.mediaType !== 'movie' && item.mediaType !== 'tv')) {
          res.status(400).json({error: 'invalid_item'});
          return;
        }
        // Sans source, le film s'ajoute quand même : un partage de simple
        // texte, ou depuis un site qu'on ne sait pas lire, finit par une
        // recherche à la main. Il n'ira pas dans « Vus sur les réseaux ».
        const rawSource = req.body?.source;
        const source = rawSource == null ? null :
          sanitizeSharedSource(rawSource);
        if (rawSource != null && !source) {
          res.status(400).json({error: 'invalid_source'});
          return;
        }

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);

        // Une série se range par saison. La vidéo parle de la série : on
        // prend la première saison pas encore vue. Une saison déjà dans la
        // file reçoit la vidéo, sans en ajouter une autre.
        let entryId = item.id;
        let season: number | null = null;
        let seasonExtras: Record<string, unknown> = {};
        if (item.mediaType === 'tv') {
          const [gallery, queued] = await Promise.all([
            userRef.collection('gallery').where('tmdbId', '==', item.tmdbId)
                .get(),
            userRef.collection('watchlist').where('tmdbId', '==', item.tmdbId)
                .get(),
          ]);
          const seasonsOf = (docs: {id: string}[]) => docs
              .map((doc) => seasonOfEntry(doc.id))
              .filter((s): s is number => s !== null);
          const queuedSeasons = seasonsOf(queued.docs);
          const seenSeasons = new Set(seasonsOf(gallery.docs));
          if (queuedSeasons.length > 0) {
            season = Math.min(...queuedSeasons);
          } else {
            season = seasonOfEntry(item.id) ?? 1;
            while (seenSeasons.has(season)) season++;
            // Une saison que TMDB ne connaît pas (404) n'existe pas. Une
            // panne, elle, ne dit rien : la prendre pour une absence
            // annonçait « Déjà vu ». La première saison, elle, se range sans
            // attendre TMDB.
            const isFirst = season === 1;
            const fields = await seasonFields(
                item.tmdbId, season, tmdb(req, res),
            ).catch((error) => {
              if (isFirst || (error instanceof TMDBRequestError &&
                error.status === 404)) return null;
              throw error;
            });
            // Toutes les saisons sorties sont vues : rien à mettre de côté.
            if (season > 1 && !fields?.episodes) {
              res.status(200).json({
                status: 'alreadySeen', entry_id: `tv-${item.tmdbId}`,
                season: null,
              });
              return;
            }
            seasonExtras = seasonDocFields(season, fields, item);
          }
          entryId = `tv-${item.tmdbId}-s${season}`;
        }

        const watchlistRef = userRef.collection('watchlist').doc(entryId);
        const galleryRef = userRef.collection('gallery').doc(entryId);
        const now = Timestamp.now();
        const stamped = source ? {...source, at: now} : null;
        const pending = await pendingSuggestions.find(userRef, [entryId]);

        const status = await db.runTransaction(async (tx) => {
          const [seen, queued] = await Promise.all([
            tx.get(galleryRef), tx.get(watchlistRef),
          ]);
          if (seen.exists) return 'alreadySeen';
          pendingSuggestions.settle(tx, userRef, pending);
          const names = mergeRecommenders(queued.get('recommendedBy'),
              pending.map((row) => row.recommender));
          const recommendedBy = names.length > 0 ? {recommendedBy: names} : {};
          if (queued.exists) {
            const previous = queued.get('socialSources');
            const list = Array.isArray(previous) ? previous : [];
            const fresh = stamped &&
              !list.some((entry) => entry?.url === stamped.url);
            // Partager de nouveau un titre, c'est encore vouloir le voir.
            tx.update(watchlistRef, {
              expiresAt: watchlistExpiry.deadlineFor(
                  watchlistExpiry.datedTitle(queued), now),
              ...recommendedBy,
              ...(fresh ? {
                socialSources: [stamped, ...list]
                    .slice(0, SHARED_SOURCES_MAX),
              } : {}),
            });
            return 'alreadyQueued';
          }
          tx.set(watchlistRef, {
            ...mediaEntryFields({...item, id: entryId}, now),
            ...seasonExtras,
            expiresAt: watchlistExpiry.deadlineFor(item, now),
            ...(stamped ? {socialSources: [stamped]} : {}),
            ...recommendedBy,
          });
          return 'added';
        });
        if (status !== 'alreadySeen') {
          await notifyAllAccepted(db, uid, pending);
        }

        res.status(200).json({status, entry_id: entryId, season});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('addSharedToWatchlist failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Badges — evaluateBadges
//
// Évalué côté serveur, jamais côté client : un badge qu'on peut s'attribuer
// soi-même ne vaut rien. La fonction renvoie l'état des quinze badges avec
// leur progression, et persiste ceux qui viennent d'être obtenus — une fois
// débloqué, un badge le reste, même si la galerie rétrécit ensuite.
// ===========================================================================

/** Genres TMDB utilisés par les badges de genre. */
const GENRE_ACTION = 28;

interface BadgeState {
  id: string;
  unlocked: boolean;
  unlockedAt: string | null;
  current: number;
  target: number;
  /** Détail lisible de ce qui manque, quand on peut le dire précisément. */
  detail: string | null;
}

interface GalleryFact {
  tmdbId: number;
  /** Pour nommer le film qui a fait tomber un badge. */
  title: string | null;
  posterPath: string | null;
  genreIds: number[];
  year: number | null;
  decade: number | null;
  director: string | null;
  collectionId: number | null;
  collectionTotal: number | null;
  addedAt: Date | null;
}

/**
 * Jour civil `YYYY-MM-DD` à Paris, et non en UTC : la journée des questions
 * et des films du jour, la même pour tout le monde.
 * @param {Date} date Instant à convertir.
 * @return {string} Jour civil.
 */
function parisDay(date: Date): string {
  return date.toLocaleDateString('en-CA', {timeZone: 'Europe/Paris'});
}

/**
 * Plus longue série de jours consécutifs ayant reçu au moins un ajout.
 *
 * On mesure la plus longue série *jamais* atteinte, pas celle en cours : un
 * accomplissement ne se reperd pas parce qu'on a sauté un jour.
 * @param {string[]} days Jours civils, doublons autorisés.
 * @return {number} Longueur de la plus longue série.
 */
function longestDayStreak(days: string[]): number {
  const unique = Array.from(new Set(days)).sort();
  if (unique.length === 0) return 0;

  let best = 1;
  let run = 1;
  for (let i = 1; i < unique.length; i++) {
    const previous = new Date(`${unique[i - 1]}T00:00:00Z`).getTime();
    const current = new Date(`${unique[i]}T00:00:00Z`).getTime();
    const gapDays = Math.round((current - previous) / 86400000);
    run = gapDays === 1 ? run + 1 : 1;
    if (run > best) best = run;
  }
  return best;
}

/**
 * Transforme les documents de galerie en faits exploitables par les règles.
 * @param {QueryDocumentSnapshot[]} docs Documents de galerie.
 * @return {GalleryFact[]} Faits normalisés.
 */
function toGalleryFacts(
    docs: QueryDocumentSnapshot[],
): GalleryFact[] {
  return docs.map((doc) => {
    const releaseDate = doc.get('releaseDate');
    const year = typeof releaseDate === 'string' && releaseDate.length >= 4 ?
      Number(releaseDate.slice(0, 4)) : null;
    const addedAt = doc.get('addedAt');

    return {
      tmdbId: typeof doc.get('tmdbId') === 'number' ? doc.get('tmdbId') : 0,
      title: typeof doc.get('title') === 'string' ? doc.get('title') : null,
      posterPath: typeof doc.get('posterPath') === 'string' ?
        doc.get('posterPath') : null,
      genreIds: Array.isArray(doc.get('genreIds')) ? doc.get('genreIds') : [],
      year: year !== null && Number.isFinite(year) ? year : null,
      decade: year !== null && Number.isFinite(year) ?
        Math.floor(year / 10) * 10 : null,
      director: typeof doc.get('director') === 'string' ?
        doc.get('director') : null,
      collectionId: typeof doc.get('collectionId') === 'number' ?
        doc.get('collectionId') : null,
      collectionTotal: typeof doc.get('collectionTotal') === 'number' ?
        doc.get('collectionTotal') : null,
      addedAt: addedAt instanceof Timestamp ?
        addedAt.toDate() : null,
    };
  });
}

/**
 * Compte les valeurs distinctes d'une clé, en ignorant les nulls.
 * @param {T[]} items Éléments à compter.
 * @param {function(T): ?string} key Extrait la clé d'un élément.
 * @return {Map<string, number>} Effectif par valeur de clé.
 */
function countBy<T>(
    items: T[], key: (item: T) => string | null,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) {
    const k = key(item);
    if (k === null) continue;
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/**
 * Une liste écrite comme on la dit : « 1930, 1940 et 1950 ».
 * @param {string[]} items Les éléments.
 * @param {string} and Le mot qui précède le dernier.
 * @return {string} La liste.
 */
function joined(items: string[], and: string): string {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${and} ${items[items.length - 1]}`;
}

/**
 * Ce que raconte le détail d'un badge, dans chaque langue.
 *
 * Même parti que `GENRE_LABELS` et `REASON_LABELS` un peu plus haut, et pour la
 * même raison : ces phrases se composent ici, à partir de chiffres que seul le
 * serveur a en main, et sans second aller-retour. Elles suivent donc la langue
 * de la requête, table par table.
 *
 * Le prix de ce choix est qu'elles échappent au catalogue de l'app. La solution
 * plus fidèle à la règle serait de renvoyer les chiffres bruts et de composer
 * côté client ; elle coûte un aller-retour de conception pour cinq phrases.
 */
const BADGE_DETAIL_LABELS: Record<string, {
  missingDecades: (years: number[]) => string;
  genresWithTen: (n: number) => string;
  dayStreak: (n: number) => string;
  watchlistFloor: (peak: number) => string;
  watchlistLeft: (n: number) => string;
  bestCollection: (percent: number) => string;
}> = {
  'fr-FR': {
    missingDecades: (years) =>
      `Il te manque les années ${joined(years.map(String), 'et')}.`,
    genresWithTen: (n) => n === 0 ?
      'Aucun genre n\'a encore 10 films.' :
      `${n} ${n > 1 ? 'genres ont' : 'genre a'} déjà 10 films ou plus.`,
    dayStreak: (n) => n === 0 ?
      'Ajoute un film chaque jour pour commencer.' :
      `Ton record : ${n} jour${n > 1 ? 's' : ''} de suite.`,
    watchlistFloor: (peak) =>
      'Ta watchlist doit d\'abord atteindre 15 films. ' +
      `Ton record : ${peak}.`,
    watchlistLeft: (n) =>
      `Il reste ${n} film${n > 1 ? 's' : ''} dans ta watchlist.`,
    bestCollection: (percent) =>
      `Tu as vu ${percent} % de ta saga la plus avancée.`,
  },
  'en-US': {
    missingDecades: (years) =>
      `You're missing the ${joined(years.map((y) => `${y}s`), 'and')}.`,
    genresWithTen: (n) => n === 0 ?
      'No genre has 10 movies yet.' :
      `${n} ${n > 1 ? 'genres have' : 'genre has'} 10 movies or more.`,
    dayStreak: (n) => n === 0 ?
      'Add a movie every day to get started.' :
      `Your best: ${n} ${n > 1 ? 'days' : 'day'} in a row.`,
    watchlistFloor: (peak) =>
      `Your watchlist has to reach 15 movies first. Your best: ${peak}.`,
    watchlistLeft: (n) =>
      `${n} movie${n > 1 ? 's' : ''} left on your watchlist.`,
    bestCollection: (percent) =>
      `You've seen ${percent}% of your most advanced saga.`,
  },
};

/**
 * Applique les quinze règles.
 * @param {GalleryFact[]} facts Galerie normalisée.
 * @param {number} watchlistSize Taille actuelle de la watchlist.
 * @param {number} watchlistPeak Plus grande taille jamais atteinte.
 * @param {number} totalDecisions Nombre de cartes tranchées au swipe.
 * @param {string} language Langue de la requête en cours.
 * @param {string} timeZone Fuseau de la personne : une nuit et une journée
 *   se comptent à son heure.
 * @return {BadgeState[]} État des quinze badges, sans les dates d'obtention.
 */
function computeBadgeStates(
    facts: GalleryFact[],
    watchlistSize: number,
    watchlistPeak: number,
    totalDecisions: number,
    language: string,
    timeZone: string,
): BadgeState[] {
  const say = BADGE_DETAIL_LABELS[language] ??
    BADGE_DETAIL_LABELS[DEFAULT_LANGUAGE];
  const size = facts.length;

  const decades = new Set<number>();
  for (const fact of facts) if (fact.decade !== null) decades.add(fact.decade);

  const genreCounts = new Map<number, number>();
  for (const fact of facts) {
    for (const genreId of fact.genreIds) {
      genreCounts.set(genreId, (genreCounts.get(genreId) ?? 0) + 1);
    }
  }
  const genresWithTen = Array.from(genreCounts.values())
      .filter((n) => n >= 10).length;

  const clocks = facts
      .map((f) => f.addedAt)
      .filter((d): d is Date => d !== null)
      .map((d) => localClock(d, timeZone));
  const streak = longestDayStreak(clocks.map((clock) => clock.day));

  const directorCounts = countBy(facts, (f) => f.director);
  const topDirector = Math.max(0, ...Array.from(directorCounts.values()));

  // Une saga est complète quand le nombre d'épisodes possédés atteint le
  // nombre total d'épisodes que TMDB lui connaît.
  const collectionOwned = new Map<number, number>();
  const collectionTotal = new Map<number, number>();
  for (const fact of facts) {
    if (fact.collectionId === null) continue;
    collectionOwned.set(
        fact.collectionId, (collectionOwned.get(fact.collectionId) ?? 0) + 1,
    );
    if (fact.collectionTotal !== null) {
      collectionTotal.set(fact.collectionId, fact.collectionTotal);
    }
  }
  let bestCollectionRatio = 0;
  let completedCollections = 0;
  for (const [id, owned] of collectionOwned) {
    const total = collectionTotal.get(id);
    if (!total || total < 2) continue;
    if (owned >= total) completedCollections++;
    bestCollectionRatio = Math.max(bestCollectionRatio, owned / total);
  }

  const nightAdds = clocks
      .filter(({minutes}) => minutes >= 2 * 60 && minutes < 5 * 60).length;

  const preSeventies =
    facts.filter((f) => f.year !== null && f.year < 1970).length;

  const missingDecades = [
    1930, 1940, 1950, 1960, 1970, 1980, 1990, 2000, 2010, 2020,
  ].filter((d) => !decades.has(d));

  const rule = (
      id: string, current: number, target: number, detail: string | null = null,
  ): BadgeState => ({
    id,
    unlocked: current >= target,
    unlockedAt: null,
    current: Math.min(current, target),
    target,
    detail,
  });

  return [
    rule('first_reel', size, 1),
    rule('centenary', size, 100),
    rule('cinematheque', size, 500),
    rule('archaeologist', preSeventies, 25),
    rule('traveler', decades.size, 8,
      missingDecades.length > 0 && decades.size < 8 ?
        say.missingDecades(missingDecades) : null),
    rule('steel_heart', genreCounts.get(GENRE_ACTION) ?? 0, 75),
    rule('sleepless', genreCounts.get(27) ?? 0, 40),
    rule('panoramic', genresWithTen, 8, say.genresWithTen(genresWithTen)),
    rule('marathon', streak, 7, say.dayStreak(streak)),
    rule('ritual', streak, 60, say.dayStreak(streak)),
    rule('clean_list',
      watchlistPeak >= 15 && watchlistSize === 0 ? 1 : 0, 1,
      watchlistPeak < 15 ?
        say.watchlistFloor(watchlistPeak) :
        say.watchlistLeft(watchlistSize)),
    rule('sorter', totalDecisions, 500),
    rule('signature', topDirector, 8),
    rule('integral', completedCollections > 0 ? 1 : 0, 1,
      bestCollectionRatio > 0 ?
        say.bestCollection(Math.round(bestCollectionRatio * 100)) : null),
    rule('night_owl', nightAdds, 15),
  ];
}

/**
 * Les badges qui se comptent sur la galerie. Les autres (`clean_list`,
 * `sorter`) tombent sur un geste qui n'ajoute aucun film.
 */
const GALLERY_BADGES = new Set([
  'first_reel', 'centenary', 'cinematheque', 'archaeologist', 'traveler',
  'steel_heart', 'sleepless', 'panoramic', 'marathon', 'ritual', 'signature',
  'integral', 'night_owl',
]);
/** Films récents examinés pour trouver celui qui a fait tomber un badge. */
const BADGE_TRIGGER_LOOKBACK = 10;

/** Le film qui a fait tomber un badge, tel que l'app le montre. */
interface BadgeTrigger {
  tmdbId: number;
  title: string | null;
  posterPath: string | null;
}

/**
 * Le film qui a fait tomber ce badge : le plus récent dont le retrait le
 * referme. Sans lui, la félicitation arrive quelques cartes plus loin et ne
 * dit pas ce qui l'a méritée.
 * @param {string} badgeId Le badge tout juste obtenu.
 * @param {GalleryFact[]} facts La galerie.
 * @param {function(GalleryFact[]): BadgeState[]} evaluate Les règles, sur
 *   une galerie donnée.
 * @return {?BadgeTrigger} Le film, ou null s'il n'est pas parmi les récents.
 */
function badgeTriggerFor(
    badgeId: string,
    facts: GalleryFact[],
    evaluate: (facts: GalleryFact[]) => BadgeState[],
): BadgeTrigger | null {
  if (!GALLERY_BADGES.has(badgeId)) return null;
  const recent = facts
      .filter((fact) => fact.addedAt !== null)
      .sort((a, b) =>
        (b.addedAt?.getTime() ?? 0) - (a.addedAt?.getTime() ?? 0))
      .slice(0, BADGE_TRIGGER_LOOKBACK);
  let remaining = facts;
  for (const fact of recent) {
    remaining = remaining.filter((other) => other !== fact);
    const state = evaluate(remaining).find((s) => s.id === badgeId);
    if (!state?.unlocked) {
      return {
        tmdbId: fact.tmdbId, title: fact.title, posterPath: fact.posterPath,
      };
    }
  }
  return null;
}

/**
 * Relit le film déclencheur gardé sur un badge déjà obtenu.
 * @param {unknown} raw Champ `unlockedBy` du document.
 * @return {?BadgeTrigger} Le film, ou null.
 */
function parseBadgeTrigger(raw: unknown): BadgeTrigger | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.tmdbId !== 'number') return null;
  return {
    tmdbId: record.tmdbId,
    title: typeof record.title === 'string' ? record.title : null,
    posterPath: typeof record.posterPath === 'string' ?
      record.posterPath : null,
  };
}

/**
 * Renvoie l'état complet des badges et persiste les nouvelles obtentions.
 */
export const evaluateBadges = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const a = getAdmin();
        const db = a.firestore();
        const userRef = db.collection('users').doc(uid);

        const publicProfileRef = db.collection('publicProfiles').doc(uid);
        const [
          gallerySnap, watchlistSnap, swipeSnap, badgesSnap, stateSnap,
          publicProfileSnap, devicesSnap, seasonsSnap,
        ] = await Promise.all([
          filmsIn(userRef.collection('gallery')).get(),
          filmsIn(userRef.collection('watchlist')).get(),
          userRef.collection('preferences').doc('swipeProfile').get(),
          userRef.collection('badges').get(),
          userRef.collection('preferences').doc('badgeState').get(),
          publicProfileRef.get(),
          userRef.collection('devices').select('timeZone', 'updatedAt').get(),
          userRef.collection('gallery').where('mediaType', '==', 'tv')
              .select('tmdbId').get(),
        ]);
        const timeZone = timeZonesOf(devicesSnap.docs).get(uid) ??
          DEFAULT_DEVICE_TIMEZONE;

        const counters = parseSwipeCounters(swipeSnap);
        const sumValues = (record: Record<string, number>): number =>
          Object.values(record).reduce((total, n) => total + n, 0);
        // `totalDecisions` n'existe que pour les comptes récents : on retombe
        // sur les compteurs par décennie, qui valent un par film tranché.
        const storedTotal = swipeSnap.get('totalDecisions');
        const totalDecisions = typeof storedTotal === 'number' ? storedTotal :
          sumValues(counters.decadeSeen) + sumValues(counters.decadeSkipped);

        const previousPeak = stateSnap.get('watchlistPeak');
        const watchlistPeak = Math.max(
            typeof previousPeak === 'number' ? previousPeak : 0,
            watchlistSnap.size,
        );

        const facts = toGalleryFacts(gallerySnap.docs);
        const language = requestedLanguage(req, res);
        const evaluate = (subset: GalleryFact[]): BadgeState[] =>
          computeBadgeStates(
              subset, watchlistSnap.size, watchlistPeak, totalDecisions,
              language, timeZone,
          );
        const states = evaluate(facts);

        const alreadyUnlocked = new Map<string, Timestamp>();
        const triggers = new Map<string, BadgeTrigger | null>();
        for (const doc of badgesSnap.docs) {
          const at = doc.get('unlockedAt');
          if (at instanceof Timestamp) {
            alreadyUnlocked.set(doc.id, at);
            triggers.set(doc.id, parseBadgeTrigger(doc.get('unlockedBy')));
          }
        }

        const now = Timestamp.now();
        const batch = db.batch();
        let writes = 0;

        const payload = states.map((state) => {
          const existing = alreadyUnlocked.get(state.id);
          if (existing) {
            // Déjà obtenu : il le reste, quoi qu'il arrive à la galerie.
            return {
              ...state,
              unlocked: true,
              unlockedAt: existing.toDate().toISOString(),
              current: state.target,
              unlockedBy: triggers.get(state.id) ?? null,
            };
          }
          if (state.unlocked) {
            const trigger = badgeTriggerFor(state.id, facts, evaluate);
            batch.set(userRef.collection('badges').doc(state.id), {
              id: state.id, unlockedAt: now, unlockedBy: trigger,
            });
            writes++;
            return {
              ...state,
              unlockedAt: now.toDate().toISOString(),
              unlockedBy: trigger,
            };
          }
          return state;
        });

        if (watchlistPeak !== previousPeak) {
          batch.set(
              userRef.collection('preferences').doc('badgeState'),
              {watchlistPeak, updatedAt: now},
              {merge: true},
          );
          writes++;
        }

        // `publicProfiles.galleryCount` se rafraîchit ici, et nulle part
        // ailleurs. Il alimente le tri des profils suggérés et le sous-titre
        // « N vus » des listes du Hall ; le compte exact, lui, reste calculé à
        // la volée par `getPublicProfile`.
        //
        // Ici plutôt que dans `setMediaStatus` et `recordSwipes` : ces deux
        // fonctions écrivent sans lire, et leur faire tenir un compteur juste
        // demanderait de relire l'état de chaque film avant de l'écrire. Cette
        // fonction, elle, a déjà la galerie entière en main. L'app l'appelle
        // quand un badge peut tomber, tous les vingt-cinq films, et à
        // l'ouverture si la galerie a bougé depuis
        // (`BadgesViewModel.needsEvaluation`) : le compteur peut retarder de
        // quelques films jusqu'à l'ouverture suivante.
        //
        // Conditionné à l'existence du profil : tout le monde n'a pas réservé
        // de pseudo, et un `set` créerait ici un profil fantôme sans identité.
        const titles = gallerySnap.size + seriesCountOf(seasonsSnap.docs);
        if (publicProfileSnap.exists &&
            publicProfileSnap.get('galleryCount') !== titles) {
          batch.update(publicProfileRef, {galleryCount: titles});
          writes++;
        }

        if (writes > 0) await batch.commit();

        res.status(200).json({badges: payload});
      } catch (error) {
        logger.error('evaluateBadges failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ===========================================================================
// Le Hall — dimension sociale
//
// `claimHandle` est la brique de base : sans pseudo unique, ni la recherche
// ni le profil public n'ont de quoi exister. `usernames/{handle}` sert
// uniquement de garde-fou d'unicité — jamais lu par le client, voir
// firestore.rules — et n'est modifié qu'à l'intérieur de la transaction
// ci-dessous, seule façon d'empêcher deux comptes de réserver le même
// pseudo en même temps.
// ===========================================================================

const HANDLE_MIN_LENGTH = 3;
const HANDLE_MAX_LENGTH = 20;
/**
 * Minuscules, chiffres, point, tiret et tiret bas — rien d'ambigu à l'oral.
 * Le tiret est en fin de classe : ailleurs, il y désignerait un intervalle.
 */
const HANDLE_PATTERN = /^[a-z0-9_.-]+$/;

/**
 * Normalise un pseudo pour comparaison/stockage : espaces retirés, minuscules.
 * @param {string} raw Pseudo tel que saisi.
 * @return {string} Pseudo normalisé.
 */
function normalizeHandle(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Normalise un nom pour la recherche par préfixe — mêmes règles que
 * `SocialStore.normalize` côté client : « Léa » doit trouver « lea ».
 * @param {string} raw Nom tel qu'affiché.
 * @return {string} Nom normalisé, sans accents ni casse.
 */
function normalizeSearchText(raw: string): string {
  return raw
      .trim()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
}

/**
 * Longueur au-delà de laquelle un mot n'est plus indexé : la recherche
 * côté client coupe le mot tapé à la même longueur.
 */
const SEARCH_PREFIX_MAX_LENGTH = 20;
/** Ce qui sépare deux mots d'un nom ou d'une recherche. */
const SEARCH_WORD_BREAK = /[\s\-'’._]+/;
/** Plafond du tableau, loin des limites d'un document Firestore. */
const SEARCH_PREFIXES_MAX = 300;

/**
 * Tous les débuts de mots d'un profil, pour la recherche par `array-contains`.
 *
 * Une requête Firestore ne sait chercher qu'un préfixe du champ entier :
 * « martin » ne trouvait pas « Léa Martin », seulement « léa m… ». En
 * indexant le début de chaque mot du nom et du pseudo, le premier mot tapé
 * suffit, où qu'il tombe dans le nom. Le découpage suit les séparateurs
 * qu'on trouve réellement dans les noms (« Jean-Luc », « O'Brien », « Dr.
 * House ») et dans les pseudos (« lea.martin », « lea_m »).
 *
 * Le script `scripts/backfill-search-prefixes.mjs` en porte une copie :
 * toute modification ici doit y être reportée à l'identique.
 * @param {string} handle Pseudo, normalisé ou non.
 * @param {string} displayName Nom affiché.
 * @return {string[]} Préfixes normalisés, sans doublon.
 */
function searchPrefixesFor(handle: string, displayName: string): string[] {
  const name = normalizeSearchText(displayName);
  const normalizedHandle = normalizeSearchText(handle);
  const words = [
    ...name.split(SEARCH_WORD_BREAK),
    // Le pseudo entier, séparateurs compris : « lea.m » doit se trouver tel
    // quel, pas seulement par « lea » puis « m ».
    normalizedHandle,
    ...normalizedHandle.split(/[._-]+/),
  ];
  const prefixes = new Set<string>();
  for (const word of words) {
    // Par points de code, pas par unités UTF-16 : un préfixe ne doit jamais
    // couper un emoji en deux.
    const chars = [...word];
    const longest = Math.min(chars.length, SEARCH_PREFIX_MAX_LENGTH);
    for (let length = 1; length <= longest; length++) {
      prefixes.add(chars.slice(0, length).join(''));
    }
  }
  return [...prefixes].slice(0, SEARCH_PREFIXES_MAX);
}

/**
 * Un pseudo utilisable : longueur et alphabet, une fois normalisé.
 * @param {string} normalized Pseudo déjà normalisé.
 * @return {boolean} Vrai si le pseudo respecte le format attendu.
 */
function isValidHandle(normalized: string): boolean {
  return (
    normalized.length >= HANDLE_MIN_LENGTH &&
    normalized.length <= HANDLE_MAX_LENGTH &&
    HANDLE_PATTERN.test(normalized) &&
    // `__abc__` respecte l'alphabet, mais Firestore réserve ces
    // identifiants : le document `usernames/__abc__` ne peut pas exister.
    !/^__.*__$/.test(normalized)
  );
}

/**
 * Réserve un pseudo pour l'utilisateur authentifié, et crée ou met à jour
 * son profil public en conséquence.
 *
 * Un changement de pseudo est autorisé une fois : au-delà,
 * `handle_change_limit`. Resoumettre le pseudo déjà actif est sans effet
 * (`ok: true`, sans écriture).
 */
/* ===================================================================== *
 *  La photo de profil
 *
 *  Elle restait sur le téléphone : le profil public naissait avec une photo
 *  vide que rien ne remplissait, et aucune photo n'apparaissait chez les
 *  autres. L'app envoie la photo choisie, réduite à 256 pixels ; le serveur
 *  la range dans Storage et en inscrit l'adresse sur le profil public. Sans
 *  photo choisie, celle du compte Google, quand il y en a une.
 * ===================================================================== */

/** Taille maximale d'une photo reçue, en octets. */
const AVATAR_MAX_BYTES = 300 * 1024;

/**
 * Le bucket Storage du projet.
 * @return {string} Son nom.
 */
function avatarBucketName(): string {
  return `${process.env.GCLOUD_PROJECT}.firebasestorage.app`;
}

/**
 * Le chemin de la photo d'un compte dans le bucket.
 * @param {string} uid Le compte.
 * @return {string} `avatars/{uid}.jpg`.
 */
function avatarPath(uid: string): string {
  return `avatars/${uid}.jpg`;
}

/**
 * Le document qui garde l'adresse de la photo choisie, pour un compte qui
 * n'a pas encore de profil public.
 * @param {DocumentReference} userRef Le compte.
 * @return {DocumentReference} `preferences/avatar`.
 */
function avatarRef(userRef: DocumentReference): DocumentReference {
  return userRef.collection('preferences').doc('avatar');
}

/**
 * La photo du compte Google, si le compte en a une hébergée chez Google.
 * @param {Object} user L'utilisateur Firebase Auth.
 * @return {?string} Son adresse.
 */
function googlePhotoOf(user: {photoURL?: string}): string | null {
  const url = user.photoURL;
  if (typeof url !== 'string') return null;
  try {
    const host = new URL(url).hostname;
    return host.endsWith('googleusercontent.com') ? url : null;
  } catch {
    return null;
  }
}

/**
 * Efface la photo rangée dans Storage. Absente, rien à faire.
 * @param {string} uid Le compte.
 * @return {Promise<void>}
 */
async function deleteAvatarFile(uid: string): Promise<void> {
  try {
    await getStorage().bucket(avatarBucketName()).file(avatarPath(uid))
        .delete({ignoreNotFound: true});
  } catch (error) {
    logger.warn('deleteAvatarFile failed', {uid, error});
  }
}

/**
 * Publie la photo de profil, ou la retire.
 *
 * Corps : `{image: "<jpeg en base64>"}` pour publier, `{image: null}` pour
 * retirer la photo choisie ; le profil reprend alors la photo Google, s'il y
 * en a une. `{image: null, keepChosen: true}` publie la photo Google sans
 * toucher à une photo déjà choisie : un téléphone neuf n'en a aucune, et son
 * premier lancement effaçait celle que tout le monde voyait. Répond
 * `{avatarURL}`.
 */
export const setAvatar = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = req.body?.image;
        let avatarURL: string | null;
        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);

        if (typeof raw === 'string') {
          const bytes = Buffer.from(raw, 'base64');
          // Un JPEG commence par FF D8 FF : rien d'autre n'est rangé.
          const isJPEG = bytes.length > 3 && bytes[0] === 0xff &&
            bytes[1] === 0xd8 && bytes[2] === 0xff;
          if (!isJPEG || bytes.length > AVATAR_MAX_BYTES) {
            res.status(400).json({error: 'invalid_image'});
            return;
          }
          const token = randomUUID();
          await getStorage().bucket(avatarBucketName()).file(avatarPath(uid))
              .save(bytes, {
                contentType: 'image/jpeg',
                metadata: {
                  cacheControl: 'public, max-age=86400',
                  // Le jeton fait l'adresse de lecture : les règles du bucket
                  // restent fermées à tout client.
                  metadata: {firebaseStorageDownloadTokens: token},
                },
              });
          avatarURL = 'https://firebasestorage.googleapis.com/v0/b/' +
            `${avatarBucketName()}/o/${encodeURIComponent(avatarPath(uid))}` +
            `?alt=media&token=${token}`;
          await avatarRef(userRef).set({url: avatarURL}, {merge: true});
        } else if (raw === null) {
          const chosen = req.body?.keepChosen === true ?
            (await avatarRef(userRef).get()).get('url') : null;
          if (typeof chosen === 'string') {
            avatarURL = chosen;
          } else {
            await deleteAvatarFile(uid);
            await avatarRef(userRef).delete();
            avatarURL = googlePhotoOf(await getAuth().getUser(uid));
          }
        } else {
          res.status(400).json({error: 'invalid_image'});
          return;
        }

        const profileRef = db.collection('publicProfiles').doc(uid);
        const profile = await profileRef.get();
        if (profile.exists) {
          await profileRef.update({avatarURL, updatedAt: Timestamp.now()});
          // La photo est copiée chez les amis à qui on a recommandé un film.
          // En échec, il leur reste l'initiale : la photo, elle, est publiée.
          if ((profile.get('avatarURL') ?? null) !== avatarURL) {
            await recommendationLedger.refreshAvatar(db, uid, avatarURL)
                .catch((error) =>
                  logger.warn('refreshAvatar failed', {uid, error}));
          }
        }
        res.status(200).json({avatarURL});
      } catch (error) {
        logger.error('setAvatar failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

export const claimHandle = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const rawHandle = req.body?.handle;
        if (typeof rawHandle !== 'string') {
          res.status(400).json({error: 'invalid_handle'});
          return;
        }
        const handleNormalized = normalizeHandle(rawHandle);
        if (!isValidHandle(handleNormalized)) {
          res.status(400).json({error: 'invalid_handle'});
          return;
        }

        const a = getAdmin();
        const db = a.firestore();
        const usernameRef = db.collection('usernames').doc(handleNormalized);
        const profileRef = db.collection('publicProfiles').doc(uid);
        // Lu une seule fois, hors transaction : une lecture Auth n'a rien à
        // faire dans un bloc que Firestore peut rejouer plusieurs fois.
        // Les films sont déjà là quand on choisit son pseudo : sans ce compte,
        // les listes disaient « Aucun film vu » jusqu'au badge suivant.
        const [authUser, avatarSnap, seenTitles] = await Promise.all([
          a.auth().getUser(uid),
          avatarRef(db.collection('users').doc(uid)).get(),
          seenTitleCount(
              db.collection('users').doc(uid).collection('gallery')),
        ]);
        const pendingAvatar = typeof avatarSnap.get('url') === 'string' ?
          avatarSnap.get('url') as string : null;

        const outcome = await db.runTransaction(async (tx) => {
          const [usernameSnap, profileSnap] = await Promise.all([
            tx.get(usernameRef),
            tx.get(profileRef),
          ]);

          if (usernameSnap.exists && usernameSnap.get('uid') !== uid) {
            return {status: 409 as const, error: 'handle_taken' as const};
          }

          const previousHandleNormalized =
            profileSnap.get('handleNormalized') as string | undefined;
          if (previousHandleNormalized === handleNormalized) {
            // Même pseudo qu'aujourd'hui : idempotent, rien à écrire.
            return {status: 200 as const};
          }

          const changeCount =
            (profileSnap.get('handleChangeCount') as number | undefined) ?? 0;
          if (profileSnap.exists && changeCount >= 1) {
            return {
              status: 409 as const,
              error: 'handle_change_limit' as const,
            };
          }

          const now = Timestamp.now();

          if (profileSnap.exists && previousHandleNormalized) {
            tx.delete(db.collection('usernames').doc(previousHandleNormalized));
          }
          tx.set(usernameRef, {uid, createdAt: now});

          if (profileSnap.exists) {
            // Les préfixes de l'ancien pseudo partent avec lui : sans ça, le
            // profil resterait trouvable sous un nom qu'il ne porte plus.
            const storedName = profileSnap.get('displayName');
            const currentName = typeof storedName === 'string' && storedName ?
              storedName : handleNormalized;
            tx.update(profileRef, {
              handle: rawHandle.trim(),
              handleNormalized,
              searchPrefixes: searchPrefixesFor(handleNormalized, currentName),
              handleChangeCount: FieldValue.increment(1),
              updatedAt: now,
            });
          } else {
            const displayName = authUser.displayName ?? handleNormalized;
            tx.set(profileRef, {
              handle: rawHandle.trim(),
              handleNormalized,
              displayName,
              // Sans ce champ, la recherche ne trouverait un profil que par
              // pseudo — jamais par prénom ou nom.
              displayNameNormalized: normalizeSearchText(displayName),
              searchPrefixes: searchPrefixesFor(handleNormalized, displayName),
              // La photo choisie, envoyée avant le pseudo ; à défaut, celle
              // du compte Google.
              avatarURL: pendingAvatar ?? googlePhotoOf(authUser),
              badgeSignature: null,
              followerCount: 0,
              followingCount: 0,
              galleryCount: seenTitles,
              handleChangeCount: 0,
              createdAt: now,
              updatedAt: now,
            });
          }

          return {status: 200 as const};
        });

        if (outcome.status !== 200) {
          res.status(outcome.status).json({error: outcome.error});
          return;
        }
        res.status(200).json({ok: true, handle: rawHandle.trim()});
      } catch (error) {
        logger.error('claimHandle failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Dit si un pseudo est libre, sans le réserver.
 *
 * Public et non authentifiée : à l'inscription, ce contrôle a lieu *avant*
 * la création du compte, donc avant qu'un jeton Firebase n'existe. Le seul
 * renseignement exposé est un booléen sur un format déjà normalisé — la
 * collection `usernames` reste par ailleurs fermée en lecture
 * (voir firestore.rules), et cette route ne l'ouvre pas davantage : elle ne
 * renvoie jamais l'`uid` associé, seulement l'existence du document.
 *
 * `claimHandle` reste la seule source de vérité : un pseudo dit « libre »
 * ici peut être pris entretemps par un autre compte, et c'est la réponse de
 * `claimHandle` à l'inscription qui tranche pour de bon.
 */
export const handleAvailable = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }

        // Le seul point d'entrée qui ne peut pas être authentifié : il est
        // appelé pendant la saisie, avant que le compte n'existe. C'est donc
        // l'attestation seule qui le protège de l'énumération de pseudos.
        if (!await passesAppCheck(req, res)) return;

        const raw = req.query.handle;
        if (typeof raw !== 'string') {
          res.status(400).json({error: 'invalid_handle'});
          return;
        }
        const handleNormalized = normalizeHandle(raw);
        if (!isValidHandle(handleNormalized)) {
          res.status(400).json({error: 'invalid_handle'});
          return;
        }

        const db = getAdmin().firestore();
        const usernameRef = db.collection('usernames').doc(handleNormalized);
        const snap = await usernameRef.get();

        res.status(200).json({available: !snap.exists});
      } catch (error) {
        logger.error('handleAvailable failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Nom affiché le plus long accepté, en points de code, comme le client. */
const DISPLAY_NAME_MAX_LENGTH = 60;

/**
 * Change le nom affiché du profil public, et tout ce que la recherche en tire.
 *
 * Le client écrivait jusqu'ici `displayName` lui-même. Il ne peut pas écrire
 * `searchPrefixes`, et ne doit pas le pouvoir : un tableau libre permettrait à
 * n'importe qui d'y glisser des mots pour sortir dans les recherches des
 * autres. Le nom passe donc par ici, et les préfixes en sont dérivés.
 *
 * En transaction avec la lecture du pseudo : un changement de pseudo
 * simultané (claimHandle) ne peut pas faire écrire les préfixes d'un pseudo
 * qui n'est déjà plus le bon.
 */
export const setPublicName = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = req.body?.displayName;
        const displayName = typeof raw === 'string' ? raw.trim() : '';
        const length = [...displayName].length;
        if (length === 0 || length > DISPLAY_NAME_MAX_LENGTH) {
          res.status(400).json({error: 'invalid_name'});
          return;
        }

        const db = getAdmin().firestore();
        const profileRef = db.collection('publicProfiles').doc(uid);
        const found = await db.runTransaction(async (tx) => {
          const profileSnap = await tx.get(profileRef);
          if (!profileSnap.exists) return false;
          const handle = profileSnap.get('handleNormalized');
          tx.update(profileRef, {
            displayName,
            displayNameNormalized: normalizeSearchText(displayName),
            searchPrefixes: searchPrefixesFor(
                typeof handle === 'string' ? handle : '', displayName,
            ),
            updatedAt: Timestamp.now(),
          });
          return true;
        });

        if (!found) {
          res.status(404).json({error: 'own_profile_missing'});
          return;
        }
        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('setPublicName failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Le graphe de suivi.
//
// `following` et `followers` sont deux vues du même lien, sur deux comptes
// différents : le client ne peut jamais écrire les deux à la fois, et
// firestore.rules le lui interdit. `applyFollowChange` les tient en
// transaction, compteurs de `publicProfiles` inclus — sans elle, un compteur
// pourrait dériver de la liste réelle au moindre écrit partiel.
// ---------------------------------------------------------------------------

/** Résultat d'un changement de suivi, prêt à devenir une réponse HTTP. */
interface FollowChangeOutcome {
  status: number;
  error?: string;
  /** Vrai quand le lien a réellement changé : seul ce cas notifie. */
  changed?: boolean;
}

/**
 * Applique ou retire le lien de suivi entre deux comptes, compteurs compris.
 * Idempotente : suivre deux fois, ou se désabonner sans être abonné, réussit
 * sans rien réécrire.
 * @param {Firestore} db Firestore.
 * @param {string} followerUid Celui qui suit.
 * @param {string} targetUid Celui qui est suivi.
 * @param {boolean} follow Vrai pour suivre, faux pour se désabonner.
 * @return {Promise<FollowChangeOutcome>} Résultat à renvoyer au client.
 */
async function applyFollowChange(
    db: Firestore,
    followerUid: string,
    targetUid: string,
    follow: boolean,
): Promise<FollowChangeOutcome> {
  const followingRef = db.collection('users').doc(followerUid)
      .collection('following').doc(targetUid);
  const followerRef = db.collection('users').doc(targetUid)
      .collection('followers').doc(followerUid);
  const ownProfileRef = db.collection('publicProfiles').doc(followerUid);
  const targetProfileRef = db.collection('publicProfiles').doc(targetUid);

  return db.runTransaction(async (tx) => {
    const [
      linkSnap, ownProfileSnap, targetProfileSnap, blockedSnap, blockerSnap,
    ] = await Promise.all([
      tx.get(followingRef),
      tx.get(ownProfileRef),
      tx.get(targetProfileRef),
      tx.get(blockRef(db, targetUid, followerUid)),
      tx.get(blockRef(db, followerUid, targetUid)),
    ]);

    if (!ownProfileSnap.exists) {
      return {status: 404, error: 'own_profile_missing'};
    }
    // Un blocage, dans un sens ou dans l'autre, se présente comme un profil
    // introuvable : la même réponse que pour un compte supprimé, qui ne dit
    // pas à l'un que l'autre l'a bloqué. Se désabonner reste toujours
    // possible.
    if (follow && (blockedSnap.exists || blockerSnap.exists)) {
      return {status: 404, error: 'target_not_found'};
    }
    if (follow && !targetProfileSnap.exists) {
      return {status: 404, error: 'target_not_found'};
    }
    if (linkSnap.exists === follow) {
      // Déjà dans l'état demandé : idempotent, rien à écrire.
      return {status: 200};
    }

    const now = Timestamp.now();
    const delta = follow ? 1 : -1;

    if (follow) {
      tx.set(followingRef, {since: now});
      tx.set(followerRef, {since: now});
    } else {
      tx.delete(followingRef);
      tx.delete(followerRef);
    }
    tx.update(ownProfileRef, {
      followingCount: FieldValue.increment(delta),
    });
    if (targetProfileSnap.exists) {
      tx.update(targetProfileRef, {
        followerCount: FieldValue.increment(delta),
      });
    }

    return {status: 200, changed: true};
  });
}

/**
 * Lit et valide le `targetUid` d'une requête de suivi.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse, pour l'erreur en cas de payload invalide.
 * @param {string} followerUid Compte à l'origine de la requête.
 * @return {string | null} L'identifiant cible, ou `null` si déjà répondu.
 */
function readTargetUid(
    req: Request, res: Response, followerUid: string,
): string | null {
  const targetUid = req.body?.targetUid;
  if (typeof targetUid !== 'string' || !targetUid) {
    res.status(400).json({error: 'invalid_target'});
    return null;
  }
  if (targetUid === followerUid) {
    res.status(400).json({error: 'cannot_follow_self'});
    return null;
  }
  return targetUid;
}

/** Suit le profil `targetUid` depuis le compte authentifié. */
export const followUser = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = readTargetUid(req, res, uid);
        if (!targetUid) return;

        const db = getAdmin().firestore();
        const outcome = await applyFollowChange(db, uid, targetUid, true);
        // N4, seulement pour un abonnement neuf : suivre deux fois de suite
        // ne dit rien de plus la seconde fois.
        if (outcome.changed) await notifyNewFollower(db, targetUid, uid);
        res.status(outcome.status).json(
            outcome.status === 200 ? {ok: true} : {error: outcome.error},
        );
      } catch (error) {
        logger.error('followUser failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Se désabonne du profil `targetUid` depuis le compte authentifié. */
export const unfollowUser = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = readTargetUid(req, res, uid);
        if (!targetUid) return;

        const db = getAdmin().firestore();
        const outcome = await applyFollowChange(db, uid, targetUid, false);
        res.status(outcome.status).json(
            outcome.status === 200 ? {ok: true} : {error: outcome.error},
        );
      } catch (error) {
        logger.error('unfollowUser failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Comptes à suivre — getFollowSuggestions / dismissFollowSuggestion.
//
// Trois sources de candidats : ceux qui me suivent sans que je les suive,
// ceux que suivent les gens que je suis, et les comptes les plus actifs pour
// qu'un nouveau venu sans graphe ait quand même quelqu'un à qui parler. Les
// films en commun départagent.
//
// Le calcul coûteux (deux sauts dans le graphe, index de goût) est gardé en
// cache par compte. Ce qui doit être exact à la seconde, qui je suis déjà et
// qui j'ai écarté, est relu à chaque appel : une suggestion qu'on vient de
// suivre ou d'écarter ne doit jamais réapparaître au rafraîchissement.
// ---------------------------------------------------------------------------

/** Suggestions renvoyées au plus. */
const FOLLOW_SUGGESTIONS_MAX = 20;
/** Durée de vie du classement mis en cache. */
const FOLLOW_SUGGESTION_CACHE_MS = 12 * 3600 * 1000;
/** Comptes suivis dont on lit à leur tour les abonnements. */
const FOLLOW_TWO_HOP_SOURCES = 30;
/** Abonnements lus chez chacun d'eux, les plus récents d'abord. */
const FOLLOW_TWO_HOP_FANOUT = 50;
/** Comptes actifs ajoutés aux candidats, galerie la plus fournie d'abord. */
const FOLLOW_ACTIVE_ACCOUNTS = 60;
/** Candidats notés au plus, toutes sources confondues. */
const FOLLOW_CANDIDATES_MAX = 150;
/** Films en commun à partir desquels un inconnu vaut d'être montré. */
const FOLLOW_COMMON_FILMS_MIN = 3;
/** Galerie minimale d'un compte que rien d'autre ne recommande. */
const FOLLOW_ACTIVE_GALLERY_MIN = 5;
/**
 * Profils relus à chaque appel servi depuis le cache : de quoi remplir la
 * liste même si quelques comptes ont disparu entretemps.
 */
const FOLLOW_REFRESH_WINDOW = 30;
/** Âge au-delà duquel l'index de goût d'un compte est reconstruit. */
const TASTE_INDEX_MAX_AGE_MS = 3 * 24 * 3600 * 1000;
/** Index de goût lus ou reconstruits en parallèle, au plus. */
const TASTE_INDEX_CONCURRENCY = 10;

/** Un compte suggéré, tel que l'app l'affiche et tel que le cache le garde. */
interface FollowSuggestion {
  uid: string;
  handle: string;
  displayName: string;
  avatarURL: string | null;
  galleryCount: number;
  followerCount: number;
  followingCount: number;
  followsYou: boolean;
  mutualCount: number;
  mutualName: string | null;
  commonCount: number;
}

/**
 * Applique `fn` à chaque élément, jamais plus de `limit` à la fois.
 *
 * Cent cinquante reconstructions d'index lancées d'un coup ouvriraient
 * autant de requêtes de galerie simultanées : la latence d'une seule
 * requête ne s'en trouve pas meilleure, et Firestore commence à refuser.
 * @param {T[]} items Éléments à traiter.
 * @param {number} limit Appels simultanés au plus.
 * @param {Function} fn Traitement d'un élément.
 * @return {Promise<R[]>} Résultats, dans l'ordre des éléments.
 */
async function mapWithConcurrency<T, R>(
    items: T[], limit: number, fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from(
      {length: Math.min(limit, items.length)},
      async () => {
        while (next < items.length) {
          const index = next++;
          results[index] = await fn(items[index]);
        }
      },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Les films de la galerie d'un compte, par identifiant TMDB.
 *
 * Tenu dans `tasteIndex/{uid}` et reconstruit paresseusement : comparer deux
 * galeries ne demande que leurs identifiants, et relire la galerie entière de
 * cent cinquante comptes à chaque calcul coûterait des milliers de lectures.
 * Trois jours de retard sur un ajout ne changent rien à un « films en
 * commun ». Pas de déclencheur Firestore pour le tenir à jour : la base n'en
 * a aucun, et ce n'est pas un compteur pour lequel il vaudrait d'en ouvrir un.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte dont on veut les films.
 * @return {Promise<number[]>} Identifiants TMDB des films vus.
 */
async function tasteIdsFor(db: Firestore, uid: string): Promise<number[]> {
  const ref = db.collection('tasteIndex').doc(uid);
  const snap = await ref.get();
  const updatedAt = snap.get('updatedAt');
  const stored = snap.get('ids');
  if (
    updatedAt instanceof Timestamp &&
    Date.now() - updatedAt.toMillis() < TASTE_INDEX_MAX_AGE_MS &&
    Array.isArray(stored)
  ) {
    return stored.filter((id): id is number => typeof id === 'number');
  }

  // `filmsIn` : une série 1399 serait lue comme le film 1399.
  const gallery = await filmsIn(
      db.collection('users').doc(uid).collection('gallery'),
  ).select('tmdbId').get();
  const ids = [...new Set(gallery.docs
      .map((doc) => doc.get('tmdbId'))
      .filter((id): id is number => typeof id === 'number'))];
  await ref.set({ids, updatedAt: Timestamp.now()});
  return ids;
}

/**
 * Le nom à montrer pour un profil : son nom affiché, à défaut son pseudo.
 * @param {DocumentSnapshot} snap Profil public.
 * @return {string | null} Le nom, ou `null` si le profil n'a ni l'un ni
 *   l'autre.
 */
function profileName(snap: DocumentSnapshot): string | null {
  const displayName = snap.get('displayName');
  if (typeof displayName === 'string' && displayName.trim()) {
    return displayName;
  }
  const handle = snap.get('handle');
  return typeof handle === 'string' && handle ? handle : null;
}

/**
 * Les champs d'une suggestion qui viennent du profil public.
 * @param {DocumentSnapshot} snap Profil public.
 * @return {Object | null} Les champs, ou `null` si le profil n'existe pas
 *   ou n'a pas de pseudo : un compte sans pseudo ne peut pas être suivi.
 */
function suggestionProfileFields(snap: DocumentSnapshot): Pick<
    FollowSuggestion,
    'handle' | 'displayName' | 'avatarURL' | 'galleryCount' |
    'followerCount' | 'followingCount'
> | null {
  const handle = snap.get('handle');
  if (!snap.exists || typeof handle !== 'string' || !handle) return null;
  const count = (field: string) => {
    const value = snap.get(field);
    return typeof value === 'number' ? value : 0;
  };
  const avatarURL = snap.get('avatarURL');
  return {
    handle,
    displayName: profileName(snap) ?? handle,
    avatarURL: typeof avatarURL === 'string' ? avatarURL : null,
    galleryCount: count('galleryCount'),
    followerCount: count('followerCount'),
    followingCount: count('followingCount'),
  };
}

/**
 * Lit des profils publics par paquets, `getAll` n'aimant pas les listes
 * démesurées.
 * @param {Firestore} db Firestore.
 * @param {string[]} uids Comptes à lire.
 * @return {Promise<Map<string, DocumentSnapshot>>} Profils, par compte.
 */
async function readPublicProfiles(
    db: Firestore, uids: string[],
): Promise<Map<string, DocumentSnapshot>> {
  const CHUNK = 100;
  const chunks: string[][] = [];
  for (let i = 0; i < uids.length; i += CHUNK) {
    chunks.push(uids.slice(i, i + CHUNK));
  }
  const snaps = await Promise.all(chunks.map((chunk) => db.getAll(
      ...chunk.map((id) => db.collection('publicProfiles').doc(id)),
  )));
  return new Map(snaps.flat().map((snap) => [snap.id, snap]));
}

/**
 * Le rang d'une suggestion : qui me suit, puis qui est suivi par ceux que je
 * suis, puis qui a vu les mêmes films, puis le reste.
 * @param {FollowSuggestion} candidate Candidat noté.
 * @return {number} De 4 (le plus haut) à 1.
 */
function followSuggestionTier(candidate: FollowSuggestion): number {
  if (candidate.followsYou) return 4;
  if (candidate.mutualCount > 0) return 3;
  if (candidate.commonCount >= FOLLOW_COMMON_FILMS_MIN) return 2;
  return 1;
}

/**
 * Rassemble, note et classe les candidats d'un compte. C'est le calcul que
 * le cache épargne.
 * @param {Firestore} db Firestore.
 * @param {string} me Compte pour lequel on cherche.
 * @param {QueryDocumentSnapshot[]} followingDocs Mes abonnements, avec leur
 *   date.
 * @param {Set<string>} followers Mes abonnés.
 * @return {Promise<FollowSuggestion[]>} Candidats classés, du meilleur au
 *   moins bon, sans ceux que je suis déjà.
 */
async function scoreFollowCandidates(
    db: Firestore,
    me: string,
    followingDocs: QueryDocumentSnapshot[],
    followers: Set<string>,
): Promise<FollowSuggestion[]> {
  const following = new Set(followingDocs.map((doc) => doc.id));
  const eligible = (id: string) => id !== me && !following.has(id);
  const millis = (value: unknown) =>
    value instanceof Timestamp ? value.toMillis() : 0;

  // Les abonnements récents d'abord : ils disent mieux qui l'on fréquente
  // aujourd'hui, et c'est le plus récent qui sera nommé comme ami commun.
  const sources = [...followingDocs]
      .sort((a, b) => millis(b.get('since')) - millis(a.get('since')))
      .slice(0, FOLLOW_TWO_HOP_SOURCES)
      .map((doc) => doc.id);

  const [hops, activeSnap] = await Promise.all([
    Promise.all(sources.map((source) => db.collection('users').doc(source)
        .collection('following')
        .orderBy('since', 'desc')
        .limit(FOLLOW_TWO_HOP_FANOUT)
        .select()
        .get())),
    db.collection('publicProfiles')
        .orderBy('galleryCount', 'desc')
        .limit(FOLLOW_ACTIVE_ACCOUNTS)
        .get(),
  ]);

  const mutualCounts = new Map<string, number>();
  const mutualVia = new Map<string, string>();
  hops.forEach((snap, index) => {
    for (const doc of snap.docs) {
      if (!eligible(doc.id)) continue;
      mutualCounts.set(doc.id, (mutualCounts.get(doc.id) ?? 0) + 1);
      // `sources` est trié du plus récent au plus ancien : le premier
      // arrivé est l'ami commun le plus proche.
      if (!mutualVia.has(doc.id)) mutualVia.set(doc.id, sources[index]);
    }
  });

  // L'ordre de fusion décide qui survit au plafond : les signaux les plus
  // forts d'abord, les comptes actifs en dernier.
  const byMutual = [...mutualCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
  const candidateIds = [...new Set([
    ...[...followers].filter(eligible),
    ...byMutual,
    ...activeSnap.docs.map((doc) => doc.id).filter(eligible),
  ])].slice(0, FOLLOW_CANDIDATES_MAX);

  // Les comptes actifs ont déjà leur profil en main ; les amis communs, eux,
  // ne sont lus que pour leur nom.
  const profiles = new Map<string, DocumentSnapshot>(
      activeSnap.docs.map((doc) => [doc.id, doc]),
  );
  const viaIds = candidateIds
      .map((id) => mutualVia.get(id))
      .filter((id): id is string => !!id);
  const toRead = [...new Set([...candidateIds, ...viaIds])]
      .filter((id) => !profiles.has(id));
  for (const [id, snap] of await readPublicProfiles(db, toRead)) {
    profiles.set(id, snap);
  }

  const candidates: FollowSuggestion[] = [];
  for (const id of candidateIds) {
    const snap = profiles.get(id);
    const fields = snap ? suggestionProfileFields(snap) : null;
    if (!fields) continue;
    const via = mutualVia.get(id);
    const viaSnap = via ? profiles.get(via) : undefined;
    candidates.push({
      uid: id,
      ...fields,
      followsYou: followers.has(id),
      mutualCount: mutualCounts.get(id) ?? 0,
      mutualName: viaSnap?.exists ? profileName(viaSnap) : null,
      commonCount: 0,
    });
  }

  // Une galerie vide n'a rien en commun avec personne : inutile alors de
  // lire ou reconstruire l'index des cent cinquante autres.
  const mine = new Set(await tasteIdsFor(db, me));
  if (mine.size > 0) {
    const theirs = await mapWithConcurrency(
        candidates, TASTE_INDEX_CONCURRENCY, async (candidate) => {
          try {
            return await tasteIdsFor(db, candidate.uid);
          } catch (error) {
            // Un index illisible coûte un « films en commun », pas la liste.
            logger.warn('tasteIdsFor failed', {uid: candidate.uid, error});
            return [];
          }
        },
    );
    candidates.forEach((candidate, index) => {
      candidate.commonCount =
        theirs[index].filter((id) => mine.has(id)).length;
    });
  }

  return candidates
      // Un compte que rien ne rattache à moi doit au moins avoir de quoi
      // montrer : une galerie vide n'aide personne à décider.
      .filter((candidate) => followSuggestionTier(candidate) > 1 ||
        candidate.galleryCount >= FOLLOW_ACTIVE_GALLERY_MIN)
      .sort((a, b) =>
        followSuggestionTier(b) - followSuggestionTier(a) ||
        b.mutualCount - a.mutualCount ||
        b.commonCount - a.commonCount ||
        b.galleryCount - a.galleryCount);
}

/**
 * Relit le profil des premières suggestions d'un classement en cache.
 *
 * Le cache vit douze heures : un compte supprimé entretemps y resterait, et
 * le suivre échouerait. Un nom ou un avatar changé y resterait aussi.
 * Relire une trentaine de profils coûte peu au regard de ces deux erreurs.
 * @param {Firestore} db Firestore.
 * @param {FollowSuggestion[]} cached Suggestions déjà filtrées, classées.
 * @return {Promise<FollowSuggestion[]>} Les premières, à jour, sans les
 *   comptes disparus.
 */
async function refreshFollowSuggestions(
    db: Firestore, cached: FollowSuggestion[],
): Promise<FollowSuggestion[]> {
  const head = cached.slice(0, FOLLOW_REFRESH_WINDOW);
  const profiles = await readPublicProfiles(db, head.map((s) => s.uid));
  return head.flatMap((suggestion) => {
    const snap = profiles.get(suggestion.uid);
    const fields = snap ? suggestionProfileFields(snap) : null;
    return fields ? [{...suggestion, ...fields}] : [];
  });
}

/**
 * Les comptes que le compte authentifié pourrait suivre, du plus au moins
 * proche, avec de quoi dire pourquoi chacun est là.
 */
export const getFollowSuggestions = onRequest(
    {invoker: 'public', timeoutSeconds: 60, memory: '512MiB'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const cacheRef = db.collection('followSuggestionCache').doc(uid);
        const [followingSnap, followersSnap, dismissedSnap, cacheSnap,
          blocked] = await Promise.all([
          userRef.collection('following').get(),
          userRef.collection('followers').select().get(),
          userRef.collection('dismissedFollowSuggestions').select().get(),
          cacheRef.get(),
          blockedSet(db, uid),
        ]);
        const following = new Set(followingSnap.docs.map((doc) => doc.id));
        const followers = new Set(followersSnap.docs.map((doc) => doc.id));
        const dismissed = new Set(dismissedSnap.docs.map((doc) => doc.id));
        // Le blocage, comme l'écart, est relu à chaque appel : le cache de
        // douze heures ne doit pas remontrer quelqu'un qu'on vient de bloquer,
        // ni montrer à quelqu'un le compte qui l'a bloqué.
        const visible = (candidate: FollowSuggestion) =>
          candidate.uid !== uid &&
          !following.has(candidate.uid) &&
          !dismissed.has(candidate.uid) &&
          !blocked.has(candidate.uid);

        const createdAt = cacheSnap.get('createdAt');
        const cached = cacheSnap.get('candidates');
        let suggestions: FollowSuggestion[];
        if (
          createdAt instanceof Timestamp &&
          Date.now() - createdAt.toMillis() < FOLLOW_SUGGESTION_CACHE_MS &&
          Array.isArray(cached)
        ) {
          // Les abonnés sont relus à chaque appel : « Te suit » est la raison
          // la plus forte, et ne doit pas attendre douze heures. Un nouvel
          // abonné absent du cache passe en tête, son profil est relu juste
          // après comme les autres.
          const fromCache = (cached as FollowSuggestion[]).filter(visible)
              .map((c) => ({...c, followsYou: followers.has(c.uid)}));
          const known = new Set(fromCache.map((c) => c.uid));
          const newFollowers: FollowSuggestion[] = [...followers]
              .filter((f) => !known.has(f) &&
                visible({uid: f} as FollowSuggestion))
              .map((f) => ({
                uid: f, handle: '', displayName: '', avatarURL: null,
                galleryCount: 0, followerCount: 0, followingCount: 0,
                followsYou: true, mutualCount: 0, mutualName: null,
                commonCount: 0,
              }));
          const merged = [...newFollowers, ...fromCache]
              // Tri stable : seuls les abonnés remontent, le reste garde
              // l'ordre du calcul.
              .sort((a, b) => Number(b.followsYou) - Number(a.followsYou));
          suggestions = await refreshFollowSuggestions(db, merged);
        } else {
          const scored = await scoreFollowCandidates(
              db, uid, followingSnap.docs, followers,
          );
          await cacheRef.set({candidates: scored, createdAt: Timestamp.now()});
          suggestions = scored.filter(visible);
        }

        res.status(200).json({
          followingCount: following.size,
          suggestions: suggestions.slice(0, FOLLOW_SUGGESTIONS_MAX),
        });
      } catch (error) {
        logger.error('getFollowSuggestions failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Écarte un compte des suggestions, pour de bon.
 *
 * Idempotente : écarter deux fois le même compte réécrit la même date. Le
 * cache des suggestions n'est pas touché, le filtre de `getFollowSuggestions`
 * relit cette liste à chaque appel.
 */
export const dismissFollowSuggestion = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = req.body?.targetUid;
        // Un `/` ferait de l'identifiant un chemin, et un uid Firebase ne
        // dépasse pas 128 caractères : refusé ici plutôt qu'en erreur 500.
        if (
          typeof targetUid !== 'string' || !targetUid ||
          targetUid === uid || targetUid.includes('/') ||
          targetUid.length > 128
        ) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }

        const db = getAdmin().firestore();
        await db.collection('users').doc(uid)
            .collection('dismissedFollowSuggestions').doc(targetUid)
            .set({at: Timestamp.now()});
        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('dismissFollowSuggestion failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Tous les profils — listProfiles.
//
// La liste complète, sous les profils à suivre. Elle passe par le serveur et
// non par Firestore, que l'app sait pourtant lire : seul le serveur sait qui
// m'a bloqué, et ces comptes ne doivent pas me remontrer la personne.
// ---------------------------------------------------------------------------

/** Profils par page. */
const PROFILE_PAGE_SIZE = 20;
/**
 * Lectures enchaînées au plus pour remplir une page. Au-delà, la page part
 * incomplète, avec son curseur : l'app demande la suite.
 */
const PROFILE_PAGE_READS = 5;

/**
 * Les profils publics, du plus au moins fourni en films vus.
 *
 * Ceux que je suis y figurent : une liste « tous les profils » qui en
 * cacherait serait fausse. Le curseur porte le compte de films et
 * l'identifiant du dernier profil lu, pas un numéro de page : un profil qui
 * change de rang entre deux pages ne décale pas les autres.
 */
export const listProfiles = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = req.body?.cursor as
          {count?: unknown; uid?: unknown} | null | undefined;
        let cursor: {count: number; uid: string} | null = null;
        if (raw !== undefined && raw !== null) {
          const {count, uid: last} = raw;
          if (
            typeof count !== 'number' || !Number.isFinite(count) ||
            typeof last !== 'string' || !last ||
            last.includes('/') || last.length > 128
          ) {
            res.status(400).json({error: 'invalid_cursor'});
            return;
          }
          cursor = {count, uid: last};
        }

        const db = getAdmin().firestore();
        const hidden = await blockedSet(db, uid);
        hidden.add(uid);

        const profiles: Record<string, unknown>[] = [];
        let hasMore = true;
        for (
          let reads = 0;
          hasMore && profiles.length < PROFILE_PAGE_SIZE &&
            reads < PROFILE_PAGE_READS;
          reads++
        ) {
          const wanted = PROFILE_PAGE_SIZE - profiles.length;
          let query = db.collection('publicProfiles')
              .orderBy('galleryCount', 'desc')
              .orderBy(FieldPath.documentId(), 'desc');
          if (cursor) query = query.startAfter(cursor.count, cursor.uid);
          // Une lecture de plus que voulu, pour savoir s'il reste une suite
          // sans annoncer une page qui serait vide.
          const snap = await query.limit(wanted + 1).get();
          const docs = snap.docs.slice(0, wanted);
          hasMore = snap.size > wanted;
          for (const doc of docs) {
            cursor = {count: doc.get('galleryCount') as number, uid: doc.id};
            if (hidden.has(doc.id)) continue;
            const fields = suggestionProfileFields(doc);
            if (fields) profiles.push({uid: doc.id, ...fields});
          }
        }

        res.status(200).json({profiles, cursor: hasMore ? cursor : null});
      } catch (error) {
        logger.error('listProfiles failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Profils rendus par une recherche, au plus. */
const PROFILE_SEARCH_MAX = 100;
/** Une saisie plus longue qu'un nom et un pseudo réunis ne cherche rien. */
const PROFILE_SEARCH_QUERY_MAX = 80;

/**
 * Cherche un profil par n'importe quel mot du nom ou du pseudo.
 *
 * L'app lisait `publicProfiles` elle-même, sans pouvoir savoir qui l'avait
 * bloquée : la personne bloquée trouvait encore l'autre, avec sa photo, et
 * comprenait en touchant son profil. Ici le blocage compte dans les deux sens.
 *
 * Corps : `{query}`. Réponse : `{profiles}`, les pseudos trouvés d'abord.
 */
const searchProfiles = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;
        const raw = req.body?.query;
        if (typeof raw !== 'string' || raw.length > PROFILE_SEARCH_QUERY_MAX) {
          res.status(400).json({error: 'invalid_query'});
          return;
        }
        const needle = normalizeSearchText(raw.trim().replace(/^@/, ''));
        const words = needle.split(SEARCH_WORD_BREAK).filter(Boolean);
        if (words.length === 0) {
          res.status(200).json({profiles: []});
          return;
        }

        const db = getAdmin().firestore();
        const profiles = db.collection('publicProfiles');
        const prefix = [...words[0]].slice(0, SEARCH_PREFIX_MAX_LENGTH)
            .join('');
        const startingWith = (field: string) => profiles
            .where(field, '>=', needle).where(field, '<', `${needle}\uf8ff`)
            .limit(PROFILE_SEARCH_MAX).get();
        const [hidden, byHandle, byWord, byName] = await Promise.all([
          blockedSet(db, uid),
          startingWith('handleNormalized'),
          profiles.where('searchPrefixes', 'array-contains', prefix)
              .limit(PROFILE_SEARCH_MAX).get(),
          startingWith('displayNameNormalized'),
        ]);
        hidden.add(uid);

        const found = new Map<string, Record<string, unknown>>();
        for (const doc of [...byHandle.docs, ...byWord.docs, ...byName.docs]) {
          if (hidden.has(doc.id) || found.has(doc.id)) continue;
          // Chaque mot tapé commence un mot du nom ou du pseudo : « lea mar »
          // trouve Léa Martin, pas Léa Dumont.
          const starts = new Set(searchPrefixesFor(
              String(doc.get('handle') ?? ''),
              String(doc.get('displayName') ?? '')));
          if (!words.every((word) => starts.has(
              [...word].slice(0, SEARCH_PREFIX_MAX_LENGTH).join(''))) &&
            !byHandle.docs.includes(doc)) continue;
          const fields = suggestionProfileFields(doc);
          if (fields) found.set(doc.id, {uid: doc.id, ...fields});
        }
        res.status(200).json({
          profiles: [...found.values()].slice(0, PROFILE_SEARCH_MAX),
        });
      } catch (error) {
        logger.error('searchProfiles failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Recommander un film — sendSuggestion / respondToSuggestion.
//
// Les trois vérifications d'envoi (lien de suivi, film vu par l'expéditeur,
// pas encore vu par le destinataire) croisent des documents dans deux arbres
// différents : aucune règle Firestore déclarative ne peut les exprimer. La
// suggestion est stockée sous un identifiant déterministe
// `{fromUid}_{itemId}`, ce qui rend « déjà recommandé, en attente » gratuit
// à vérifier — c'est la même existence de document que la transaction
// regarde de toute façon.
// ---------------------------------------------------------------------------

/** Le film stocké sur une suggestion, réinjecté ensuite dans la watchlist. */
interface SuggestionItem {
  id: string;
  tmdbId: number;
  mediaType: string;
  title: string;
  posterPath: string | null;
  overview: string | null;
  voteAverage: number | null;
  genreIds: number[];
  releaseDate: string | null;
}

/**
 * Lit et valide l'item film d'une requête, avec la même règle que
 * `setMediaStatus` — c'est le format que le client envoie déjà partout.
 * @param {Request} req Requête entrante.
 * @param {Response} res Réponse, pour l'erreur en cas de payload invalide.
 * @return {MediaItemPayload | null} L'item, ou `null` si déjà répondu.
 */
function readMediaItem(req: Request, res: Response): MediaItemPayload | null {
  const item = sanitizeMediaItem(req.body?.item);
  if (!item) {
    res.status(400).json({error: 'invalid_item'});
    return null;
  }
  return item;
}

/**
 * Recommandations envoyées par jour et par compte, au plus. Bien au-dessus
 * d'un usage réel ; assez bas pour qu'un compte ne puisse pas noyer la
 * boîte de quelqu'un.
 */
const SUGGESTIONS_PER_DAY = 30;

/**
 * Recommande un film déjà vu par l'expéditeur à quelqu'un qu'il suit, qui ne
 * l'a pas encore vu.
 */
export const sendSuggestion = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const fromUid = await verifyAuth(req, res);
        if (!fromUid) return;

        const targetUid = readTargetUid(req, res, fromUid);
        if (!targetUid) return;

        const item = readMediaItem(req, res);
        if (!item) return;

        const a = getAdmin();
        const db = a.firestore();
        const followingRef = db.collection('users').doc(fromUid)
            .collection('following').doc(targetUid);
        const senderGalleryRef = db.collection('users').doc(fromUid)
            .collection('gallery').doc(item.id);
        const targetGalleryRef = db.collection('users').doc(targetUid)
            .collection('gallery').doc(item.id);
        const senderProfileRef = db.collection('publicProfiles').doc(fromUid);
        const suggestionRef = db.collection('users').doc(targetUid)
            .collection('suggestions').doc(`${fromUid}_${item.id}`);
        const answeredRef =
          recommendationLedger.line(db, fromUid, targetUid, item.id).ref;
        // Le compteur du jour, hors de `preferences` : le client ne peut
        // pas l'écrire (aucune règle ne l'ouvre).
        const quotaRef = db.collection('users').doc(fromUid)
            .collection('limits').doc('suggestions');
        const today = todayISO();
        let sentItem: SuggestionItem | null = null;

        const outcome = await db.runTransaction(async (tx) => {
          const [
            followingSnap, senderGallerySnap, targetGallerySnap,
            senderProfileSnap, existingSnap, quotaSnap,
            blockedSnap, blockerSnap, answeredSnap,
          ] = await Promise.all([
            tx.get(followingRef),
            tx.get(senderGalleryRef),
            tx.get(targetGalleryRef),
            tx.get(senderProfileRef),
            tx.get(suggestionRef),
            tx.get(quotaRef),
            tx.get(blockRef(db, targetUid, fromUid)),
            tx.get(blockRef(db, fromUid, targetUid)),
            tx.get(answeredRef),
          ]);
          const sentToday = quotaSnap.get('day') === today ?
            Number(quotaSnap.get('count')) || 0 : 0;

          if (!senderProfileSnap.exists) {
            return {
              status: 404 as const,
              error: 'own_profile_missing' as const,
            };
          }
          // Avant « pas abonné » : bloquer défait l'abonnement, et répondre
          // `not_following` dirait à l'expéditeur que quelque chose a changé.
          if (blockedSnap.exists || blockerSnap.exists) {
            return {status: 404 as const, error: 'target_not_found' as const};
          }
          if (!followingSnap.exists) {
            return {status: 403 as const, error: 'not_following' as const};
          }
          if (!senderGallerySnap.exists) {
            return {status: 400 as const, error: 'not_in_gallery' as const};
          }
          if (targetGallerySnap.exists) {
            return {
              status: 409 as const,
              error: 'target_already_seen' as const,
            };
          }
          // En attente, ou déjà répondu : un refus ne se redemande pas.
          if (existingSnap.exists ||
            recommendationLedger.isRecent(answeredSnap.get('at'))) {
            return {status: 409 as const, error: 'already_suggested' as const};
          }
          if (sentToday >= SUGGESTIONS_PER_DAY) {
            return {status: 429 as const, error: 'daily_limit' as const};
          }

          // Le film recommandé est celui de la galerie de l'expéditeur, tel
          // que le serveur l'y a écrit, et non ce que la requête raconte : un
          // client modifié pouvait sinon déposer chez quelqu'un un titre et
          // un synopsis de son choix.
          const own = senderGallerySnap;
          const read = <T>(key: string, type: string): T | null =>
            typeof own.get(key) === type ? own.get(key) as T : null;
          const stored: SuggestionItem = {
            id: item.id,
            tmdbId: read<number>('tmdbId', 'number') ?? item.tmdbId,
            mediaType: read<string>('mediaType', 'string') ?? item.mediaType,
            title: read<string>('title', 'string') ?? item.title,
            posterPath: read<string>('posterPath', 'string'),
            overview: read<string>('overview', 'string'),
            voteAverage: read<number>('voteAverage', 'number'),
            genreIds: Array.isArray(own.get('genreIds')) ?
              own.get('genreIds') : [],
            releaseDate: read<string>('releaseDate', 'string'),
          };
          tx.set(suggestionRef, {
            fromUid,
            fromHandle: senderProfileSnap.get('handle') ?? null,
            fromDisplayName: senderProfileSnap.get('displayName') ?? null,
            fromAvatarURL: senderProfileSnap.get('avatarURL') ?? null,
            item: stored,
            createdAt: Timestamp.now(),
          });
          sentItem = stored;
          tx.set(quotaRef, {day: today, count: sentToday + 1});

          return {status: 200 as const};
        });

        // N1. `sentItem` vient de la dernière exécution de la transaction,
        // celle qui a réussi.
        if (outcome.status === 200 && sentItem) {
          await notifySuggestion(
              db, targetUid, fromUid, suggestionRef.id, sentItem,
          );
        }
        res.status(outcome.status).json(
            outcome.status === 200 ? {ok: true} : {error: outcome.error},
        );
      } catch (error) {
        logger.error('sendSuggestion failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Accepte ou refuse une recommandation reçue.
 *
 * Refuser supprime la suggestion et laisse une ligne chez l'expéditeur, qui
 * ne pourra pas renvoyer le même film avant 90 jours. Accepter l'ajoute à la
 * watchlist — ou, si le film y est déjà, ajoute simplement ce recommandeur à
 * `recommendedBy` plutôt que de dupliquer l'entrée : l'identifiant du
 * document watchlist est déjà celui du film, pas d'un événement.
 *
 * Le cas « vu entretemps » (course entre l'envoi et la réponse) se résout
 * sans erreur : la suggestion disparaît, rien n'est ajouté, et
 * `alreadySeen: true` le dit au client.
 */
export const respondToSuggestion = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const suggestionId = req.body?.suggestionId;
        const accept = req.body?.accept;
        if (typeof suggestionId !== 'string' || !suggestionId) {
          res.status(400).json({error: 'invalid_suggestion'});
          return;
        }
        if (typeof accept !== 'boolean') {
          res.status(400).json({error: 'invalid_accept'});
          return;
        }

        const a = getAdmin();
        const db = a.firestore();
        const userRef = db.collection('users').doc(uid);
        const suggestionRef =
          userRef.collection('suggestions').doc(suggestionId);

        const outcome = await db.runTransaction(async (tx) => {
          const suggestionSnap = await tx.get(suggestionRef);
          if (!suggestionSnap.exists) {
            return {
              status: 404 as const,
              error: 'suggestion_not_found' as const,
            };
          }

          const sender = suggestionSnap.get('fromUid');
          const answered = () => {
            tx.delete(suggestionRef);
            const itemId = suggestionSnap.get('item.id');
            if (typeof sender !== 'string' || typeof itemId !== 'string') {
              return;
            }
            const line = recommendationLedger.line(db, sender, uid, itemId);
            tx.set(line.ref, line.data);
          };

          if (!accept) {
            answered();
            return {status: 200 as const, alreadySeen: false, accepted: null};
          }

          const item = suggestionSnap.get('item') as SuggestionItem;
          const galleryRef = userRef.collection('gallery').doc(item.id);
          const watchlistRef = userRef.collection('watchlist').doc(item.id);
          const [gallerySnap, watchlistSnap] = await Promise.all([
            tx.get(galleryRef),
            tx.get(watchlistRef),
          ]);

          if (gallerySnap.exists) {
            // Vu entretemps, par un autre chemin : la recommandation n'a
            // simplement plus d'objet.
            answered();
            return {status: 200 as const, alreadySeen: true, accepted: null};
          }

          const now = Timestamp.now();
          const recommender = {
            uid: suggestionSnap.get('fromUid') ?? null,
            displayName: suggestionSnap.get('fromDisplayName') ?? null,
            avatarURL: suggestionSnap.get('fromAvatarURL') ?? null,
            at: now,
          };

          if (watchlistSnap.exists) {
            tx.update(watchlistRef, {
              recommendedBy: mergeRecommenders(
                  watchlistSnap.get('recommendedBy'), [recommender]),
              expiresAt: watchlistExpiry.deadlineFor(
                  watchlistExpiry.datedTitle(watchlistSnap), now),
            });
          } else {
            tx.set(watchlistRef, {
              id: item.id,
              tmdbId: item.tmdbId,
              mediaType: item.mediaType,
              title: item.title,
              posterPath: item.posterPath,
              overview: item.overview,
              voteAverage: item.voteAverage,
              genreIds: item.genreIds ?? [],
              releaseDate: item.releaseDate,
              addedAt: now,
              expiresAt: watchlistExpiry.deadlineFor(item, now),
              recommendedBy: [recommender],
            });
          }

          answered();
          return {
            status: 200 as const,
            alreadySeen: false,
            accepted: typeof sender === 'string' ?
              {fromUid: sender, title: item.title} : null,
          };
        });

        if (outcome.status !== 200) {
          res.status(outcome.status).json({error: outcome.error});
          return;
        }
        // N2, pour l'expéditeur. Pas quand le film était déjà vu : rien
        // n'a été ajouté à la watchlist.
        if (outcome.accepted) {
          await notifySuggestionAccepted(
              db, outcome.accepted.fromUid, uid, outcome.accepted.title,
          );
        }
        res.status(200).json({ok: true, alreadySeen: outcome.alreadySeen});
      } catch (error) {
        logger.error('respondToSuggestion failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Les abonnements du compte, chacun avec son état vis-à-vis d'un film donné.
 *
 * C'est cette fonction qui permet au sélecteur d'ami de n'offrir que ce qui
 * est possible : sans elle, le client devrait lire la galerie d'autrui pour
 * savoir qui a déjà vu le film — ce que les règles Firestore interdisent, et
 * à raison. Le serveur croise ici trois arbres et ne renvoie qu'un booléen
 * par personne, jamais le contenu d'une galerie.
 */
export const getSuggestionTargets = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const itemId = req.body?.itemId;
        if (typeof itemId !== 'string' || !itemId) {
          res.status(400).json({error: 'invalid_item'});
          return;
        }

        const db = getAdmin().firestore();
        const [followingSnap, blocked] = await Promise.all([
          db.collection('users').doc(uid).collection('following').get(),
          blockedSet(db, uid),
        ]);
        // Bloquer défait déjà l'abonnement ; le filtre couvre la course
        // entre les deux écritures.
        const targetUids = followingSnap.docs.map((doc) => doc.id)
            .filter((id) => !blocked.has(id));
        if (targetUids.length === 0) {
          res.status(200).json({targets: []});
          return;
        }

        // Quatre lectures par abonnement, toutes ponctuelles et parallèles :
        // le profil public (affichage), sa galerie pour ce film (déjà vu ?),
        // la suggestion éventuellement en attente et la réponse déjà donnée.
        // Aucune requête ne dépend du résultat d'une autre.
        const targets = await Promise.all(targetUids.map(async (targetUid) => {
          const [
            profileSnap, gallerySnap, suggestionSnap, answeredSnap,
          ] = await Promise.all([
            db.collection('publicProfiles').doc(targetUid).get(),
            db.collection('users').doc(targetUid)
                .collection('gallery').doc(itemId).get(),
            db.collection('users').doc(targetUid)
                .collection('suggestions').doc(`${uid}_${itemId}`).get(),
            recommendationLedger.line(db, uid, targetUid, itemId).ref.get(),
          ]);

          if (!profileSnap.exists) return null;

          const answered = recommendationLedger.isRecent(
              answeredSnap.get('at'));
          const suggestedAt = suggestionSnap.get('createdAt') ??
            (answered ? answeredSnap.get('at') : null);
          return {
            uid: targetUid,
            handle: profileSnap.get('handle') ?? null,
            displayName: profileSnap.get('displayName') ?? null,
            avatarURL: profileSnap.get('avatarURL') ?? null,
            alreadySeen: gallerySnap.exists,
            alreadySuggested: suggestionSnap.exists || answered,
            suggestedAt: suggestedAt instanceof Timestamp ?
              suggestedAt.toDate().toISOString() : null,
          };
        }));

        type Target = NonNullable<(typeof targets)[number]>;
        const clean = targets.filter((t): t is Target => t !== null);
        // Ceux à qui on peut réellement envoyer remontent en tête : la liste
        // se lit alors de haut en bas sans avoir à sauter les lignes mortes.
        clean.sort((a, b) => {
          const blockedA = a.alreadySeen || a.alreadySuggested ? 1 : 0;
          const blockedB = b.alreadySeen || b.alreadySuggested ? 1 : 0;
          if (blockedA !== blockedB) return blockedA - blockedB;
          return (a.displayName ?? '').localeCompare(b.displayName ?? '');
        });

        res.status(200).json({targets: clean});
      } catch (error) {
        logger.error('getSuggestionTargets failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Pour un ami donné : lesquels de mes films a-t-il déjà vus, lesquels lui
 * ai-je déjà recommandés.
 *
 * L'inverse de `getSuggestionTargets`, pour qui part de l'ami. Sa galerie
 * reste à lui : seuls les films que j'ai vus aussi sortent, et rien ne dit
 * ce qu'il en a pensé.
 */
export const getFriendFilms = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;
        const targetUid = readTargetUid(req, res, uid);
        if (!targetUid) return;

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const targetRef = db.collection('users').doc(targetUid);
        const [following, blocked, blocker] = await Promise.all([
          userRef.collection('following').doc(targetUid).get(),
          blockRef(db, targetUid, uid).get(),
          blockRef(db, uid, targetUid).get(),
        ]);
        if (blocked.exists || blocker.exists) {
          res.status(404).json({error: 'target_not_found'});
          return;
        }
        if (!following.exists) {
          res.status(403).json({error: 'not_following'});
          return;
        }

        const [mine, theirs, sent, answered] = await Promise.all([
          filmsIn(userRef.collection('gallery')).select().get(),
          filmsIn(targetRef.collection('gallery')).select().get(),
          targetRef.collection('suggestions')
              .where('fromUid', '==', uid).select().get(),
          userRef.collection(recommendationLedger.LEDGER_COLLECTION)
              .where('uid', '==', targetUid).get(),
        ]);
        const own = new Set(mine.docs.map((doc) => doc.id));
        const prefix = `${uid}_`.length;
        const suggested = new Set([
          ...sent.docs.map((doc) => doc.id.slice(prefix)),
          ...answered.docs
              .filter((doc) => recommendationLedger.isRecent(doc.get('at')))
              .map((doc) => String(doc.get('itemId'))),
        ]);
        res.status(200).json({
          seen: theirs.docs.map((doc) => doc.id).filter((id) => own.has(id)),
          suggested: [...suggested].filter((id) => own.has(id)),
        });
      } catch (error) {
        logger.error('getFriendFilms failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Affiches renvoyées avec un profil public — un aperçu, pas la galerie. */
const PUBLIC_PROFILE_POSTERS = 12;
/** Genres détaillés sur l'ADN cinéphile ; le reste tombe dans « Autres ». */
const PUBLIC_PROFILE_GENRES = 5;

/* ===================================================================== *
 *  Le temps passé devant l'écran
 * ===================================================================== */

/**
 * Écrit la durée d'un titre à son entrée en Galerie, et pour un film son
 * réalisateur et sa saga.
 *
 * Un déclencheur plutôt qu'un ajout dans chaque chemin d'écriture : la fiche,
 * le deck, la grille de départ et les chemins à venir passent tous par là,
 * sans que l'ajout attende TMDB. Une panne passagère fait rejouer l'événement.
 */
export const recordRuntime = onDocumentWritten(
    {
      document: 'users/{uid}/gallery/{entryId}',
      secrets: [tmdbApiKey],
      retry: true,
      cpu: 1,
      concurrency: 40,
    },
    async (event) => {
      const after = event.data?.after;
      const entry = after?.data() as watchTime.WatchEntry | undefined;
      const {uid, entryId} = event.params;
      if (after && !entry && entryId.startsWith('movie-')) {
        // Un film retiré de la galerie quitte le top 10 : remis plus tard, il
        // n'y revient pas de lui-même.
        await topFilmsRef(getAdmin().firestore(), uid)
            .update({ids: FieldValue.arrayRemove(entryId)})
            .catch((error) => {
              // 5 : NOT_FOUND. Ce compte n'a pas de top 10.
              if ((error as {code?: unknown}).code !== 5) throw error;
            });
      }
      // Un retrait, ou l'écriture que cette fonction vient de faire.
      if (!after || !entry || !watchTime.needsFacts(entry)) return;

      const key = watchTime.runtimeKey(entry);
      const shared = key === null ? null :
        getAdmin().firestore().collection(watchTime.RUNTIMES).doc(key);
      const ctx = backgroundTMDB();
      let fields = (await shared?.get())?.data();
      // Une ligne d'avant les réalisateurs ne porte que la durée.
      if (!fields ||
        watchTime.needsFacts({mediaType: entry.mediaType, ...fields})) {
        const resolved = await watchTime.resolveRuntime(
            entry,
            async (path, query) => {
              try {
                return await tmdbGET(path, query ?? {}, ctx);
              } catch (error) {
                if (error instanceof TMDBRequestError &&
                  error.status === 404) return null;
                throw error;
              }
            },
            todayISO(),
        );
        fields = resolved.fields;
        if (resolved.shared) await shared?.set(fields);
      }
      // Le nombre d'opus grandit avec les suites : il vient du cache des
      // sagas, relu tous les trente jours, et non de la table commune.
      if (typeof fields.collectionId === 'number') {
        const saga = await loadSaga(
            getAdmin().firestore(), fields.collectionId, ctx);
        if (saga) fields = {...fields, collectionTotal: saga.parts.length};
      }

      // `update` et non `set` : une entrée retirée entretemps ne doit pas
      // renaître avec une durée pour seul contenu.
      try {
        await after.ref.update(fields);
      } catch (error) {
        // 5 : NOT_FOUND.
        if ((error as {code?: unknown}).code !== 5) throw error;
      }
    },
);

/**
 * Un film de la galerie, avec de quoi ouvrir sa fiche (identifiant TMDB,
 * date, genres, note). Une app plus ancienne ignore ces champs.
 * @param {DocumentSnapshot} doc L'entrée de galerie.
 * @return {Object} Ce que le profil public en montre.
 */
function publicFilmJSON(doc: DocumentSnapshot): Record<string, unknown> {
  const read = (key: string, type: string): unknown =>
    typeof doc.get(key) === type ? doc.get(key) : null;
  const genreIds = doc.get('genreIds');
  return {
    posterPath: read('posterPath', 'string'),
    title: read('title', 'string'),
    tmdbId: read('tmdbId', 'number'),
    releaseDate: read('releaseDate', 'string'),
    genreIds: Array.isArray(genreIds) ?
      genreIds.filter((id) => typeof id === 'number') : [],
    voteAverage: read('voteAverage', 'number'),
  };
}

/** Films dans un top, au plus. */
const TOP_FILMS_MAX = 10;

/**
 * Le top 10 d'un compte : `{ids: ['movie-27205', …]}`, dans l'ordre. Dans
 * `preferences`, que son propriétaire lit et que lui seul écrit, ici.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @return {DocumentReference} `preferences/topFilms`.
 */
function topFilmsRef(db: Firestore, uid: string): DocumentReference {
  return db.collection('users').doc(uid)
      .collection('preferences').doc('topFilms');
}

/**
 * Les films d'un top 10.
 * @param {DocumentSnapshot} snap `preferences/topFilms`.
 * @return {string[]} Identifiants de galerie, dans l'ordre.
 */
function readTopFilms(snap: DocumentSnapshot): string[] {
  const ids = snap.get('ids');
  return Array.isArray(ids) ?
    ids.filter((id): id is string => typeof id === 'string') : [];
}

/**
 * Enregistre le top 10 : des films de sa galerie, dans l'ordre. Une liste
 * vide l'efface.
 */
export const setTopFilms = onRequest(
    {invoker: 'public', timeoutSeconds: 20},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const ids = req.body?.ids as unknown;
        if (!Array.isArray(ids) || ids.length > TOP_FILMS_MAX ||
          new Set(ids).size !== ids.length ||
          !ids.every((id) => typeof id === 'string' &&
            /^movie-\d{1,10}$/.test(id))) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }
        const db = getAdmin().firestore();
        const gallery = db.collection('users').doc(uid).collection('gallery');
        const missing = await db.runTransaction(async (tx) => {
          const films = ids.length === 0 ? [] : await tx.getAll(
              ...(ids as string[]).map((id) => gallery.doc(id)));
          if (films.some((doc) => !doc.exists ||
            doc.get('dislikedAt') instanceof Timestamp)) return true;
          if (ids.length === 0) tx.delete(topFilmsRef(db, uid));
          else tx.set(topFilmsRef(db, uid), {ids, updatedAt: Timestamp.now()});
          return false;
        });
        res.status(missing ? 409 : 200)
            .json(missing ? {error: 'not_in_gallery'} : {ok: true});
      } catch (error) {
        logger.error('setTopFilms failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Le profil public d'un utilisateur, enrichi de quoi décider de le suivre.
 *
 * La galerie d'autrui n'est jamais exposée telle quelle — les règles
 * Firestore l'interdisent au client, et c'est volontaire. Le serveur en
 * dérive ici deux agrégats : la répartition par genre (l'information qui
 * décide réellement d'un abonnement) et une poignée d'affiches récentes.
 * La watchlist, elle, ne sort pas : une intention de voir est une note à
 * soi-même, pas une déclaration publique.
 */
export const getPublicProfile = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = req.body?.targetUid;
        if (typeof targetUid !== 'string' || !targetUid) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }

        const db = getAdmin().firestore();
        const targetGallery =
          db.collection('users').doc(targetUid).collection('gallery');
        const [
          profileSnap, gallerySnap, seasonSnap, blockerSnap, hallSnap, topSnap,
        ] = await Promise.all([
          db.collection('publicProfiles').doc(targetUid).get(),
          filmsIn(targetGallery).get(),
          targetGallery.where('mediaType', '==', 'tv').get(),
          targetUid === uid ? null : blockRef(db, targetUid, uid).get(),
          hallRef(db, targetUid).orderBy('addedAt').get(),
          topFilmsRef(db, targetUid).get(),
        ]);

        // Qui a été bloqué voit un profil introuvable. Le bloqueur, lui,
        // voit encore le profil qu'il a bloqué : c'est de là qu'il débloque.
        if (!profileSnap.exists || blockerSnap?.exists) {
          res.status(404).json({error: 'target_not_found'});
          return;
        }

        const docs = gallerySnap.docs;
        // L'ADN et les affiches se lisent comme des goûts : un film « pas
        // aimé » n'y figure pas. Il reste compté dans `galleryCount`, qui dit
        // combien de titres ont été vus, une série comptant pour un.
        const liked = docs
            .filter((doc) => !(doc.get('dislikedAt') instanceof Timestamp));

        // Répartition par genre, sur le premier genre de chaque film — le
        // même choix que la galerie côté client, pour que les deux écrans
        // racontent la même chose.
        const counts = new Map<number, number>();
        for (const doc of liked) {
          const ids = doc.get('genreIds');
          if (!Array.isArray(ids) || ids.length === 0) continue;
          const primary = ids[0];
          if (typeof primary !== 'number') continue;
          counts.set(primary, (counts.get(primary) ?? 0) + 1);
        }
        const total = [...counts.values()].reduce((a, b) => a + b, 0);
        const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        const top = ranked.slice(0, PUBLIC_PROFILE_GENRES);
        // Le profil public d'un ami se lit dans *votre* langue, pas dans la
        // sienne : c'est votre requête qui la porte.
        const language = requestedLanguage(req, res);
        const names = GENRE_LABELS[language] ?? GENRE_LABELS[DEFAULT_LANGUAGE];
        const labels = REASON_LABELS[language] ??
          REASON_LABELS[DEFAULT_LANGUAGE];
        const genres = top.map(([id, n]) => ({
          id,
          name: names[id] ?? `Genre ${id}`,
          share: total > 0 ? n / total : 0,
        }));
        const remainder = ranked.slice(PUBLIC_PROFILE_GENRES)
            .reduce((sum, [, n]) => sum + n, 0);
        if (remainder > 0 && total > 0) {
          genres.push({
            id: -1,
            name: labels.otherGenres,
            share: remainder / total,
          });
        }

        // Les plus récemment ajoutés, affiche obligatoire. Chaque affiche
        // porte de quoi ouvrir la fiche du film (identifiant TMDB, date,
        // genres, note) ; une app plus ancienne ignore ces champs.
        const posters = liked
            .filter((doc) => !!doc.get('posterPath'))
            .sort((a, b) => (millisOf(b.get('addedAt')) ?? 0) -
              (millisOf(a.get('addedAt')) ?? 0))
            .slice(0, PUBLIC_PROFILE_POSTERS)
            .map(publicFilmJSON);
        // Son top 10, dans son ordre. Un film retiré de la galerie ou passé
        // « pas aimé » n'en est plus.
        const byId = new Map(liked.map((doc) => [doc.id, doc]));
        const topFilms = readTopFilms(topSnap).flatMap((id) => {
          const doc = byId.get(id);
          return doc ? [publicFilmJSON(doc)] : [];
        });

        res.status(200).json({
          uid: targetUid,
          // Deux totaux seulement : aucun titre de série ne sort.
          watchTime: watchTime.watchTotals(
              [...docs, ...seasonSnap.docs]
                  .map((doc) => doc.data() as watchTime.WatchEntry)),
          handle: profileSnap.get('handle') ?? null,
          displayName: profileSnap.get('displayName') ?? null,
          avatarURL: profileSnap.get('avatarURL') ?? null,
          badgeSignature: profileSnap.get('badgeSignature') ?? null,
          followerCount: profileSnap.get('followerCount') ?? 0,
          followingCount: profileSnap.get('followingCount') ?? 0,
          galleryCount: docs.length + seriesCountOf(seasonSnap.docs),
          // Ce que montre « Sa galerie », qui n'ouvre que sur des films.
          filmCount: liked.length,
          genres,
          posters,
          topFilms,
          // Des portraits et des noms : ce qu'il a vu de chacun reste à lui.
          hallOfFame: hallSnap.docs.filter((doc) =>
            doc.get('hidden') !== true).map((doc) => ({
            personId: doc.get('personId'),
            name: doc.get('name'),
            profilePath: doc.get('profilePath') ?? null,
          })),
        });
      } catch (error) {
        logger.error('getPublicProfile failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * La galerie complète d'un profil, pour l'écran « Sa galerie ».
 *
 * `getPublicProfile` n'en donne qu'une douzaine d'affiches. Ici, tous les
 * films, avec ce qu'il faut pour les ranger comme la galerie de l'app (année,
 * genres, note TMDB, date d'ajout). Mêmes règles que le profil : qui a été
 * bloqué ne voit rien, et un film « pas aimé » n'y figure pas, puisque la
 * galerie publique se lit comme des goûts. La watchlist ne sort jamais.
 */
export const getPublicGallery = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = req.body?.targetUid;
        if (typeof targetUid !== 'string' || !targetUid) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }

        const db = getAdmin().firestore();
        const [profileSnap, gallerySnap, blockerSnap] = await Promise.all([
          db.collection('publicProfiles').doc(targetUid).get(),
          filmsIn(
              db.collection('users').doc(targetUid).collection('gallery'),
          ).get(),
          targetUid === uid ? null : blockRef(db, targetUid, uid).get(),
        ]);

        if (!profileSnap.exists || blockerSnap?.exists) {
          res.status(404).json({error: 'target_not_found'});
          return;
        }

        const items = gallerySnap.docs
            .filter((doc) => !(doc.get('dislikedAt') instanceof Timestamp))
            .flatMap((doc) => {
              const tmdbId = doc.get('tmdbId');
              const title = doc.get('title');
              if (typeof tmdbId !== 'number' || typeof title !== 'string') {
                return [];
              }
              const addedAt = doc.get('addedAt');
              const genreIds = doc.get('genreIds');
              const voteAverage = doc.get('voteAverage');
              const releaseDate = doc.get('releaseDate');
              const posterPath = doc.get('posterPath');
              return [{
                tmdbId,
                title,
                posterPath: typeof posterPath === 'string' ? posterPath : null,
                voteAverage: typeof voteAverage === 'number' ?
                  voteAverage : null,
                genreIds: Array.isArray(genreIds) ?
                  genreIds.filter((id) => typeof id === 'number') : [],
                releaseDate: typeof releaseDate === 'string' ?
                  releaseDate : null,
                addedAt: addedAt instanceof Timestamp ?
                  addedAt.toMillis() : null,
                loved: doc.get('lovedAt') instanceof Timestamp,
              }];
            });

        res.status(200).json({uid: targetUid, items});
      } catch (error) {
        logger.error('getPublicGallery failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Blocage et signalement.
//
// Bloquer coupe le lien dans les deux sens, et sans le dire : celui qui est
// bloqué ne voit qu'un profil introuvable (`target_not_found`), le même que
// pour un compte supprimé. Le dire lui apprendrait qui l'a bloqué, et c'est
// précisément ce qu'on ne veut pas qu'il sache.
//
// `users/{uid}/blocks/{cible}` est la liste du bloqueur, qu'il peut relire.
// `users/{cible}/blockedBy/{uid}` en est l'index inverse, que personne ne lit
// côté client : il permet d'exclure en une lecture ceux qui m'ont bloqué, et
// de nettoyer les listes des autres à la suppression d'un compte sans requête
// de groupe de collections (qui exigerait un index à déployer).
// ---------------------------------------------------------------------------

/**
 * Un uid reçu du client, utilisable comme identifiant de document.
 * @param {unknown} raw Valeur reçue.
 * @param {string} self Compte appelant : on ne se vise pas soi-même.
 * @return {string | null} L'uid, ou `null` s'il est invalide.
 */
function parseOtherUid(raw: unknown, self: string): string | null {
  // Un `/` ferait de l'identifiant un chemin, et un uid Firebase ne dépasse
  // pas 128 caractères.
  if (typeof raw !== 'string' || !raw || raw === self ||
    raw.includes('/') || raw.length > 128) {
    return null;
  }
  return raw;
}

/**
 * Le document qui dit que `owner` a bloqué `target`.
 * @param {Firestore} db Firestore.
 * @param {string} owner Celui qui bloque.
 * @param {string} target Celui qui est bloqué.
 * @return {DocumentReference} La référence.
 */
function blockRef(
    db: Firestore, owner: string, target: string,
): DocumentReference {
  return db.collection('users').doc(owner).collection('blocks').doc(target);
}

/**
 * L'index inverse : chez `target`, la trace que `owner` l'a bloqué.
 * @param {Firestore} db Firestore.
 * @param {string} target Celui qui est bloqué.
 * @param {string} owner Celui qui bloque.
 * @return {DocumentReference} La référence.
 */
function blockedByRef(
    db: Firestore, target: string, owner: string,
): DocumentReference {
  return db.collection('users').doc(target)
      .collection('blockedBy').doc(owner);
}

/**
 * Les comptes avec lesquels le lien est coupé, dans un sens ou dans l'autre.
 * @param {Firestore} db Firestore.
 * @param {string} uid Compte concerné.
 * @return {Promise<Set<string>>} Ceux qu'il a bloqués et ceux qui l'ont
 *   bloqué.
 */
async function blockedSet(db: Firestore, uid: string): Promise<Set<string>> {
  const userRef = db.collection('users').doc(uid);
  const [blocks, blockedBy] = await Promise.all([
    userRef.collection('blocks').select().get(),
    userRef.collection('blockedBy').select().get(),
  ]);
  return new Set([...blocks.docs, ...blockedBy.docs].map((doc) => doc.id));
}

/**
 * Supprime les recommandations en attente de `fromUid` chez `toUid`.
 * @param {Firestore} db Firestore.
 * @param {string} fromUid Expéditeur.
 * @param {string} toUid Destinataire.
 * @return {Promise<void>}
 */
async function deletePendingSuggestions(
    db: Firestore, fromUid: string, toUid: string,
): Promise<void> {
  const snap = await db.collection('users').doc(toUid)
      .collection('suggestions').where('fromUid', '==', fromUid)
      .select().get();
  for (let i = 0; i < snap.docs.length; i += DELETE_BATCH_SIZE) {
    const batch = db.batch();
    for (const doc of snap.docs.slice(i, i + DELETE_BATCH_SIZE)) {
      batch.delete(doc.ref);
    }
    await batch.commit();
  }
}

/**
 * Bloque un compte.
 *
 * Idempotente : bloquer deux fois garde la date du premier blocage. Les
 * abonnements tombent dans les deux sens, compteurs compris, et les
 * recommandations en attente aussi : laisser dans la boîte de quelqu'un un
 * film envoyé par la personne qu'il vient de bloquer serait le contraire de
 * ce qu'il a demandé.
 */
export const blockUser = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = parseOtherUid(req.body?.targetUid, uid);
        if (!targetUid) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }

        const db = getAdmin().firestore();
        await db.runTransaction(async (tx) => {
          const existing = await tx.get(blockRef(db, uid, targetUid));
          if (existing.exists) return;
          const now = Timestamp.now();
          tx.set(blockRef(db, uid, targetUid), {at: now});
          tx.set(blockedByRef(db, targetUid, uid), {at: now});
        });

        // Le blocage est écrit d'abord : un `followUser` qui arriverait
        // entre-temps le lit dans sa transaction et refuse.
        await applyFollowChange(db, uid, targetUid, false);
        await applyFollowChange(db, targetUid, uid, false);
        await Promise.all([
          deletePendingSuggestions(db, uid, targetUid),
          deletePendingSuggestions(db, targetUid, uid),
          // Leurs noms quittent aussi « Par X » dans la liste de l'autre.
          recommendationLedger.detach(db, targetUid, uid),
          recommendationLedger.detach(db, uid, targetUid),
        ]);

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('blockUser failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Débloque un compte. Aucun abonnement n'est rétabli : ils ont été défaits
 * au blocage, et c'est à chacun de décider s'il veut les refaire.
 */
export const unblockUser = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const targetUid = parseOtherUid(req.body?.targetUid, uid);
        if (!targetUid) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }

        const db = getAdmin().firestore();
        const batch = db.batch();
        batch.delete(blockRef(db, uid, targetUid));
        batch.delete(blockedByRef(db, targetUid, uid));
        await batch.commit();

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('unblockUser failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Les comptes bloqués, les plus récents d'abord, avec de quoi les
 * reconnaître. Un compte supprimé depuis n'a plus de profil : il est omis,
 * il n'y a plus personne à débloquer.
 */
export const getBlockedUsers = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const db = getAdmin().firestore();
        const snap = await db.collection('users').doc(uid)
            .collection('blocks').orderBy('at', 'desc').get();
        const ids = snap.docs.map((doc) => doc.id);
        const profiles = await readPublicProfiles(db, ids);
        const users = ids.flatMap((id) => {
          const profile = profiles.get(id);
          if (!profile?.exists) return [];
          return [{
            uid: id,
            handle: profile.get('handle') ?? null,
            displayName: profile.get('displayName') ?? null,
            avatarURL: profile.get('avatarURL') ?? null,
          }];
        });

        res.status(200).json({users});
      } catch (error) {
        logger.error('getBlockedUsers failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Les motifs d'un signalement, tels que l'app les propose. */
const REPORT_REASONS = ['spam', 'offensive', 'impersonation', 'other'] as const;
/** La note libre, en points de code. */
const REPORT_NOTE_MAX = 500;
/**
 * Signalements par jour et par compte, au plus : bien au-delà d'un usage de
 * bonne foi, assez bas pour qu'un compte ne puisse pas noyer la modération.
 */
const REPORTS_PER_DAY = 20;

/**
 * Signale un compte.
 *
 * Le rapport garde le nom et le pseudo que la cible portait au moment du
 * signalement : un compte qui en change aussitôt après ne doit pas pouvoir
 * effacer ce qu'on a vu. `reports` est fermé au client, en lecture comme en
 * écriture : seule la console le lit.
 */
export const reportUser = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const targetUid = parseOtherUid(body.targetUid, uid);
        if (!targetUid) {
          res.status(400).json({error: 'invalid_target'});
          return;
        }
        const reason = oneOf(body.reason, REPORT_REASONS);
        if (!reason) {
          res.status(400).json({error: 'invalid_reason'});
          return;
        }
        if (body.note !== undefined && body.note !== null &&
          typeof body.note !== 'string') {
          res.status(400).json({error: 'invalid_note'});
          return;
        }
        // Tronquée plutôt que refusée : un signalement trop bavard reste un
        // signalement, et l'app borne déjà la saisie.
        const note = typeof body.note === 'string' ?
          [...body.note.trim()].slice(0, REPORT_NOTE_MAX).join('') : '';
        const rawContext = body.context && typeof body.context === 'object' ?
          body.context as Record<string, unknown> : null;
        const context: Record<string, string> = {};
        if (typeof rawContext?.suggestionId === 'string' &&
          rawContext.suggestionId.length > 0) {
          context.suggestionId = rawContext.suggestionId.slice(0, 300);
        }
        if (typeof rawContext?.itemId === 'string' &&
          MEDIA_ID_PATTERN.test(rawContext.itemId)) {
          context.itemId = rawContext.itemId;
        }

        const db = getAdmin().firestore();
        const quotaRef = db.collection('users').doc(uid)
            .collection('limits').doc('reports');
        const targetProfileRef = db.collection('publicProfiles').doc(targetUid);
        const reportRef = db.collection('reports').doc();
        const today = todayISO();

        const outcome = await db.runTransaction(async (tx) => {
          const [quotaSnap, targetSnap] = await Promise.all([
            tx.get(quotaRef),
            tx.get(targetProfileRef),
          ]);
          const sentToday = quotaSnap.get('day') === today ?
            Number(quotaSnap.get('count')) || 0 : 0;
          if (sentToday >= REPORTS_PER_DAY) {
            return {status: 429 as const, error: 'daily_limit' as const};
          }
          tx.set(reportRef, {
            reporterUid: uid,
            targetUid,
            reason,
            note,
            context: Object.keys(context).length > 0 ? context : null,
            at: Timestamp.now(),
            target: {
              handle: targetSnap.get('handle') ?? null,
              displayName: targetSnap.get('displayName') ?? null,
            },
          });
          tx.set(quotaRef, {day: today, count: sentToday + 1});
          return {status: 200 as const};
        });

        res.status(outcome.status).json(
            outcome.status === 200 ? {ok: true} : {error: outcome.error},
        );
      } catch (error) {
        logger.error('reportUser failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Les appareils — registerDevice / unregisterDevice.
//
// Un document par jeton FCM, sous `users/{uid}/devices/{empreinte}`, avec la
// langue choisie dans l'app et le fuseau de l'appareil : la notification se
// rédige dans la langue de chaque téléphone, et la nuit se compte à son heure
// à lui. `deviceTokens/{empreinte}` dit à quel compte un jeton appartient :
// sur un iPhone partagé, le jeton passe d'un compte à l'autre, et l'ancien ne
// doit plus rien y recevoir.
// ---------------------------------------------------------------------------

/** Les langues que l'app propose dans ses réglages. */
const DEVICE_LANGUAGES = ['fr', 'en'] as const;
type DeviceLanguage = typeof DEVICE_LANGUAGES[number];
/** Le fuseau quand l'appareil n'en a pas donné de valide. */
const DEFAULT_DEVICE_TIMEZONE = 'Europe/Paris';
/** Un jeton FCM fait environ 160 caractères ; la borne est large. */
const DEVICE_TOKEN_MAX = 4096;

/**
 * L'identifiant d'un appareil : l'empreinte de son jeton, tronquée. Le jeton
 * entier n'a rien à faire dans un chemin de document.
 * @param {string} token Jeton FCM.
 * @return {string} 32 caractères hexadécimaux.
 */
function deviceIdFor(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 32);
}

/**
 * Un fuseau IANA que le moteur d'Intl sait lire, ou `null`.
 * @param {unknown} raw Valeur reçue ou stockée.
 * @return {string | null} Le fuseau.
 */
function validTimeZone(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-US', {timeZone: raw});
    return raw;
  } catch {
    return null;
  }
}

/**
 * Le fuseau de chaque compte : celui de l'appareil servi le plus récemment.
 * @param {QueryDocumentSnapshot[]} devices Des appareils, `timeZone` et
 *   `updatedAt` compris.
 * @return {Map<string, string>} Par compte. Un compte sans appareil n'y est
 *   pas.
 */
function timeZonesOf(devices: QueryDocumentSnapshot[]): Map<string, string> {
  const latest = new Map<string, {at: number; timeZone: string}>();
  for (const doc of devices) {
    const uid = doc.ref.parent.parent?.id;
    if (!uid) continue;
    const at = millisOf(doc.get('updatedAt')) ?? 0;
    if (at < (latest.get(uid)?.at ?? 0)) continue;
    latest.set(uid, {at,
      timeZone: validTimeZone(doc.get('timeZone')) ?? DEFAULT_DEVICE_TIMEZONE});
  }
  return new Map([...latest].map(([uid, {timeZone}]) => [uid, timeZone]));
}

/**
 * L'heure et le jour de chacun, au passage d'une tâche qui tourne toutes les
 * heures : une annonce de 18 h arrivait à midi à Montréal.
 * @param {Firestore} db Firestore.
 * @param {string} scheduleTime L'heure prévue du passage, pas celle d'un
 *   nouvel essai après une panne.
 * @return {Promise<Object>} `accounts`, les comptes qui ont un appareil, et
 *   `clock`, qui rend `{day, hour}` pour un compte.
 */
async function localClocks(db: Firestore, scheduleTime: string): Promise<{
  accounts: string[];
  clock: (uid: string) => {day: string; hour: number};
}> {
  const devices = await db.collectionGroup('devices')
      .select('timeZone', 'updatedAt').get();
  const zones = timeZonesOf(devices.docs);
  const planned = new Date(scheduleTime);
  const now = Number.isNaN(planned.getTime()) ? new Date() : planned;
  const read = new Map<string, {day: string; hour: number}>();
  return {
    accounts: [...zones.keys()],
    clock: (uid) => {
      const zone = zones.get(uid) ?? DEFAULT_DEVICE_TIMEZONE;
      const known = read.get(zone);
      if (known) return known;
      const {day, minutes} = localClock(now, zone);
      const fresh = {day, hour: Math.floor(minutes / 60)};
      read.set(zone, fresh);
      return fresh;
    },
  };
}

/**
 * Le jeton d'une requête d'appareil.
 * @param {unknown} raw Valeur reçue.
 * @return {string | null} Le jeton, ou `null` s'il est invalide.
 */
function parseDeviceToken(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length > 0 &&
    raw.length <= DEVICE_TOKEN_MAX ? raw : null;
}

/**
 * Rattache un appareil au compte, ou met à jour sa langue et son fuseau.
 * L'app l'appelle à chaque lancement et à chaque changement de langue.
 */
export const registerDevice = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const token = parseDeviceToken(body.token);
        if (!token) {
          res.status(400).json({error: 'invalid_device_token'});
          return;
        }
        // Une langue ou un fuseau illisible ne doit pas priver l'appareil de
        // notifications : le défaut de l'app prend le relais.
        const language = oneOf(body.language, DEVICE_LANGUAGES) ?? 'fr';
        const timeZone = validTimeZone(body.timeZone) ??
          DEFAULT_DEVICE_TIMEZONE;
        const appVersion = typeof body.appVersion === 'string' ?
          body.appVersion.slice(0, 32) : null;

        const db = getAdmin().firestore();
        const id = deviceIdFor(token);
        const registryRef = db.collection('deviceTokens').doc(id);
        const deviceRef = db.collection('users').doc(uid)
            .collection('devices').doc(id);

        await db.runTransaction(async (tx) => {
          const registry = await tx.get(registryRef);
          const previousUid = registry.get('uid');
          if (typeof previousUid === 'string' && previousUid !== uid) {
            // iPhone partagé : le compte précédent ne doit plus recevoir les
            // notifications de celui qui tient maintenant le téléphone.
            tx.delete(db.collection('users').doc(previousUid)
                .collection('devices').doc(id));
          }
          const now = Timestamp.now();
          tx.set(deviceRef, {token, language, timeZone, appVersion,
            updatedAt: now});
          tx.set(registryRef, {uid, updatedAt: now});
        });

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('registerDevice failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Détache un appareil du compte. Appelée à la déconnexion, avant `signOut` :
 * après, le jeton d'identité n'existe plus pour le demander.
 */
export const unregisterDevice = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const token = parseDeviceToken(req.body?.token);
        if (!token) {
          res.status(400).json({error: 'invalid_device_token'});
          return;
        }

        const db = getAdmin().firestore();
        const id = deviceIdFor(token);
        const registryRef = db.collection('deviceTokens').doc(id);
        await db.runTransaction(async (tx) => {
          const registry = await tx.get(registryRef);
          tx.delete(db.collection('users').doc(uid)
              .collection('devices').doc(id));
          if (registry.get('uid') === uid) tx.delete(registryRef);
        });

        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('unregisterDevice failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

// ---------------------------------------------------------------------------
// Les notifications — notify et ses quatre déclencheurs.
//
// Un seul point de sortie, `notify`, que chaque déclencheur appelle après
// avoir réussi son propre travail. Il ne lève jamais : une notification
// perdue ne vaut pas une recommandation refusée. Il est attendu avant la
// réponse, et non lancé après : une fonction v2 qui a répondu peut perdre
// son processeur, et l'envoi avec.
//
// Deux réglages de délicatesse, sans tâche planifiée ni report : la nuit
// (22 h 30 à 9 h, à l'heure de l'appareil) et au-delà de trois notifications
// dans la journée, la notification arrive en mode passif, sans son ni
// réveil de l'écran, rangée dans le centre de notifications.
// ---------------------------------------------------------------------------

/** Notifications actives par jour, au plus ; les suivantes sont passives. */
const NOTIFY_ACTIVE_PER_DAY = 3;
/** Début de la nuit, en minutes depuis minuit : 22 h 30. */
const NOTIFY_NIGHT_START = 22 * 60 + 30;
/** Fin de la nuit : 9 h. */
const NOTIFY_NIGHT_END = 9 * 60;
/** Fenêtre de regroupement des recommandations et des abonnés. */
const NOTIFY_GROUP_WINDOW_MS = 3600 * 1000;
/** Un réabonnement dans ce délai ne renotifie pas. */
const NOTIFY_REFOLLOW_WINDOW_MS = 24 * 3600 * 1000;
/** Au-delà, voir un film recommandé n'est plus une nouvelle pour personne. */
const NOTIFY_RECOMMENDATION_MAX_AGE_MS = 90 * 24 * 3600 * 1000;
/** Les erreurs FCM qui disent qu'un jeton ne servira plus jamais. */
const DEAD_TOKEN_ERRORS = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

type PushType =
  'suggestion' | 'suggestionAccepted' | 'recommendedSeen' | 'follower' |
  'watchlistExpiry' | 'artistRelease';

/**
 * Celles du réglage « Départs et sorties ». Les autres viennent des amis et
 * suivent `social`. Les deux tenaient dans un seul réglage : couper ses amis
 * privait aussi de l'annonce des films qui quittent la watchlist.
 */
const UPDATE_PUSHES: ReadonlySet<PushType> =
  new Set(['watchlistExpiry', 'artistRelease']);

/** Une notification, rédigée dans chacune des langues de l'app. */
interface PushMessage {
  type: PushType;
  /** L'autre personne, dont le geste déclenche l'envoi. Null sans elle. */
  fromUid: string | null;
  text: Record<DeviceLanguage, {title: string; body: string}>;
  /** Les champs de données, en chaînes, que l'app lit au toucher. */
  data: Record<string, string>;
  threadId: string;
  collapseId?: string;
  category?: string;
}

/**
 * Le jour civil et l'heure, en minutes, dans un fuseau donné.
 * @param {Date} date Instant.
 * @param {string} timeZone Fuseau IANA, déjà validé.
 * @return {Object} `{day: 'YYYY-MM-DD', minutes}`.
 */
function localClock(
    date: Date, timeZone: string,
): {day: string; minutes: number} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const part = (type: string) =>
    parts.find((p) => p.type === type)?.value ?? '00';
  return {
    day: `${part('year')}-${part('month')}-${part('day')}`,
    minutes: Number(part('hour')) * 60 + Number(part('minute')),
  };
}

/**
 * Dit si une heure locale tombe la nuit.
 * @param {number} minutes Minutes depuis minuit.
 * @return {boolean} Vrai entre 22 h 30 et 9 h.
 */
function isNightMinutes(minutes: number): boolean {
  return minutes >= NOTIFY_NIGHT_START || minutes < NOTIFY_NIGHT_END;
}

/**
 * Le nom d'une personne dans une notification : son nom affiché, sinon son
 * pseudo précédé de `@`.
 * @param {DocumentSnapshot} snap Profil public.
 * @return {string | null} Le nom, ou `null` sans profil.
 */
function pushName(snap: DocumentSnapshot): string | null {
  if (!snap.exists) return null;
  const displayName = snap.get('displayName');
  if (typeof displayName === 'string' && displayName.trim()) {
    return displayName.trim();
  }
  const handle = snap.get('handle');
  return typeof handle === 'string' && handle ? `@${handle}` : null;
}

/**
 * Le film tel que l'app l'ouvre depuis une notification, en JSON.
 * @param {Object} item Champs du film, d'où qu'ils viennent.
 * @return {string} `{id, mediaType, tmdbId, title, posterPath, year}`.
 */
function pushItemJSON(item: {
  id: string; mediaType: string; tmdbId: number; title: string;
  posterPath?: string | null; releaseDate?: string | null;
}): string {
  const year = typeof item.releaseDate === 'string' ?
    Number(item.releaseDate.slice(0, 4)) : NaN;
  return JSON.stringify({
    id: item.id,
    mediaType: item.mediaType,
    tmdbId: item.tmdbId,
    title: item.title,
    posterPath: item.posterPath ?? null,
    year: Number.isInteger(year) && year > 0 ? year : null,
  });
}

/**
 * Envoie une notification à tous les appareils d'un compte. Ne lève jamais.
 * @param {string} uid Destinataire.
 * @param {PushMessage} message La notification.
 * @return {Promise<void>}
 */
async function notify(uid: string, message: PushMessage): Promise<void> {
  try {
    await deliverPush(uid, message);
  } catch (error) {
    logger.warn('notify failed', {uid, type: message.type, error});
  }
}

/**
 * Le travail de `notify`, qui peut lever.
 * @param {string} uid Destinataire.
 * @param {PushMessage} message La notification.
 * @return {Promise<void>}
 */
async function deliverPush(uid: string, message: PushMessage): Promise<void> {
  const {fromUid} = message;
  if (uid === fromUid) return;
  const db = getAdmin().firestore();
  const userRef = db.collection('users').doc(uid);
  const [prefSnap, blockSnaps, devicesSnap] = await Promise.all([
    userRef.collection('preferences').doc('notifications').get(),
    fromUid ? db.getAll(
        blockRef(db, uid, fromUid),
        blockRef(db, fromUid, uid),
    ) : [],
    userRef.collection('devices').get(),
  ]);
  // Absent vaut oui : seul un « non » explicite coupe. Qui avait tout coupé
  // avant que le réglage se dédouble reste sans annonces.
  const social = prefSnap.get('social');
  const wanted = UPDATE_PUSHES.has(message.type) ?
    prefSnap.get('updates') ?? social : social;
  if (wanted === false) return;
  if (blockSnaps.some((snap) => snap.exists)) return;

  const emulator = process.env.FUNCTIONS_EMULATOR === 'true';
  const devices = devicesSnap.docs
      .filter((doc) => typeof doc.get('token') === 'string')
      .map((doc) => ({
        id: doc.id,
        token: doc.get('token') as string,
        language: oneOf(doc.get('language'), DEVICE_LANGUAGES) ?? 'fr',
        timeZone: validTimeZone(doc.get('timeZone')) ??
          DEFAULT_DEVICE_TIMEZONE,
        updatedAt: millisOf(doc.get('updatedAt')) ?? 0,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  // En émulateur, un appareil fictif suffit à journaliser le texte rédigé.
  if (devices.length === 0) {
    if (!emulator) return;
    devices.push({id: 'none', token: '', language: 'fr',
      timeZone: DEFAULT_DEVICE_TIMEZONE, updatedAt: 0});
  }

  const now = new Date();
  const targets = devices.map((device) => ({
    ...device, night: isNightMinutes(localClock(now, device.timeZone).minutes),
  }));
  // Le budget se compte au jour de l'appareil servi le plus récemment : un
  // compte n'a qu'une journée, même avec deux téléphones.
  const today = localClock(now, devices[0].timeZone).day;
  const wantsActive = targets.some((target) => !target.night);
  const budgetRef = userRef.collection('limits').doc('notifications');
  const activeAllowed = wantsActive && await db.runTransaction(async (tx) => {
    const snap = await tx.get(budgetRef);
    const count = snap.get('day') === today ?
      Number(snap.get('count')) || 0 : 0;
    if (count >= NOTIFY_ACTIVE_PER_DAY) return false;
    tx.set(budgetRef, {day: today, count: count + 1});
    return true;
  });

  const prepared = targets.map((target) => {
    const passive = target.night || !activeAllowed;
    const text = message.text[target.language];
    const aps: Record<string, unknown> = {
      'alert': {title: text.title, body: text.body},
      'threadId': message.threadId,
      'interruption-level': passive ? 'passive' : 'active',
    };
    if (!passive) aps.sound = 'default';
    if (message.category) aps.category = message.category;
    const tokenMessage: TokenMessage = {
      token: target.token,
      data: message.data,
      apns: {
        headers: message.collapseId ?
          {'apns-collapse-id': message.collapseId} : {},
        payload: {aps},
      },
      // Android ne lit pas le bloc `apns`. L'app y compose elle-même sa
      // notification, boutons compris : tout voyage donc en données. Ce bloc
      // remplace `data` sur Android seulement, l'iPhone ne le voit pas.
      android: {
        priority: passive ? 'normal' : 'high',
        data: {
          ...message.data,
          title: text.title,
          body: text.body,
          threadId: message.threadId,
          level: passive ? 'passive' : 'active',
          ...(message.category ? {category: message.category} : {}),
          ...(message.collapseId ? {collapseId: message.collapseId} : {}),
        },
      },
    };
    return {target, passive, text, tokenMessage};
  });

  if (emulator) {
    // Les tests lisent ce journal : rien ne part vers FCM depuis un poste.
    await db.collection('notificationLog').add({
      to: uid,
      from: fromUid,
      type: message.type,
      data: message.data,
      threadId: message.threadId,
      collapseId: message.collapseId ?? null,
      category: message.category ?? null,
      deliveries: prepared.map(({target, passive, text}) => ({
        deviceId: target.id,
        language: target.language,
        level: passive ? 'passive' : 'active',
        sound: !passive,
        title: text.title,
        body: text.body,
      })),
      at: Timestamp.now(),
    });
    return;
  }

  const result = await getAdmin().messaging()
      .sendEach(prepared.map((p) => p.tokenMessage));
  const dead: string[] = [];
  result.responses.forEach((response, index) => {
    const code = response.error?.code;
    if (!code) return;
    if (DEAD_TOKEN_ERRORS.has(code)) {
      dead.push(prepared[index].target.id);
    } else {
      logger.warn('notify: send failed', {uid, code});
    }
  });
  if (dead.length > 0) {
    // Le jeton d'une app désinstallée ne reviendra pas : le garder ferait
    // payer un envoi raté à chaque notification.
    const batch = db.batch();
    for (const id of dead) {
      batch.delete(userRef.collection('devices').doc(id));
      batch.delete(db.collection('deviceTokens').doc(id));
    }
    await batch.commit();
  }
}

/**
 * N1 : une recommandation reçue. Au-delà d'une recommandation du même
 * expéditeur dans l'heure, une seule notification les annonce toutes, et
 * remplace la précédente.
 * @param {Firestore} db Firestore.
 * @param {string} toUid Destinataire.
 * @param {string} fromUid Expéditeur.
 * @param {string} suggestionId La suggestion qui vient d'être écrite.
 * @param {Object} item Le film recommandé.
 * @return {Promise<void>}
 */
async function notifySuggestion(
    db: Firestore, toUid: string, fromUid: string, suggestionId: string,
    item: SuggestionItem,
): Promise<void> {
  try {
    const since = Date.now() - NOTIFY_GROUP_WINDOW_MS;
    const [profileSnap, pendingSnap] = await Promise.all([
      db.collection('publicProfiles').doc(fromUid).get(),
      db.collection('users').doc(toUid).collection('suggestions')
          .where('fromUid', '==', fromUid).select('createdAt').get(),
    ]);
    const name = pushName(profileSnap);
    if (!name) return;
    const recent = pendingSnap.docs
        .filter((doc) => (millisOf(doc.get('createdAt')) ?? 0) >= since)
        .length;
    const base = {
      type: 'suggestion' as const,
      fromUid,
      threadId: `user-${fromUid}`,
      collapseId: `sugg-${fromUid}`,
    };
    if (recent <= 1) {
      await notify(toUid, {
        ...base,
        text: {
          fr: {title: `${name} te recommande ${item.title}`,
            body: 'Accepte pour l\'ajouter à ta watchlist.'},
          en: {title: `${name} recommends ${item.title}`,
            body: 'Accept to add it to your watchlist.'},
        },
        data: {type: 'suggestion', route: 'suggestions', uid: fromUid,
          suggestionId, item: pushItemJSON(item)},
        category: 'SUGGESTION',
      });
    } else {
      await notify(toUid, {
        ...base,
        text: {
          fr: {title: `${name} te recommande ${recent} titres`,
            body: 'Touche pour les voir.'},
          en: {title: `${name} recommends ${recent} titles`,
            body: 'Tap to see them.'},
        },
        data: {type: 'suggestion', route: 'suggestions', uid: fromUid},
      });
    }
  } catch (error) {
    logger.warn('notifySuggestion failed', {error});
  }
}

/**
 * N2 : une recommandation acceptée, dite à celui qui l'avait envoyée.
 * @param {Firestore} db Firestore.
 * @param {string} toUid L'expéditeur de la recommandation.
 * @param {string} accepterUid Celui qui l'a acceptée.
 * @param {string} title Titre du film.
 * @return {Promise<void>}
 */
async function notifySuggestionAccepted(
    db: Firestore, toUid: string, accepterUid: string, title: string,
): Promise<void> {
  try {
    const name = pushName(
        await db.collection('publicProfiles').doc(accepterUid).get(),
    );
    if (!name) return;
    await notify(toUid, {
      type: 'suggestionAccepted',
      fromUid: accepterUid,
      text: {
        fr: {title: `${name} a ajouté ${title} à sa watchlist`,
          body: 'C\'était ta recommandation.'},
        en: {title: `${name} added ${title} to their watchlist`,
          body: 'It was your recommendation.'},
      },
      data: {type: 'suggestionAccepted', route: 'profile', uid: accepterUid},
      threadId: `user-${accepterUid}`,
    });
  } catch (error) {
    logger.warn('notifySuggestionAccepted failed', {error});
  }
}

/**
 * N2 pour les recommandations réglées en rangeant le film depuis sa fiche,
 * le deck ou une vidéo.
 * @param {Firestore} db Firestore.
 * @param {string} uid Celui qui a rangé le film.
 * @param {pendingSuggestions.Pending[]} pending Les recommandations réglées.
 * @return {Promise<void>}
 */
async function notifyAllAccepted(
    db: Firestore, uid: string, pending: pendingSuggestions.Pending[],
): Promise<void> {
  await Promise.all(pending.map(({fromUid, title}) =>
    notifySuggestionAccepted(db, fromUid, uid, title)));
}

/**
 * Les recommandeurs d'un film, sans doublon, dans la fenêtre de 90 jours.
 * @param {unknown[]} lists Des tableaux `recommendedBy`, d'où qu'ils
 *   viennent.
 * @return {Object[]} Les entrées, les plus anciennes d'abord, une par
 *   recommandeur.
 */
function mergeRecommenders(...lists: unknown[]): Record<string, unknown>[] {
  const byUid = new Map<string, Record<string, unknown>>();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const row = raw as Record<string, unknown>;
      if (typeof row.uid !== 'string' || !row.uid) continue;
      if (!byUid.has(row.uid)) byUid.set(row.uid, row);
    }
  }
  return [...byUid.values()];
}

/**
 * N3 : un film recommandé a été vu, ou adoré. Chaque recommandeur des 90
 * derniers jours l'apprend ; l'« adoré » remplace le « vu » sur l'écran.
 * @param {Firestore} db Firestore.
 * @param {string} uid Celui qui a vu le film.
 * @param {Object} item Le film.
 * @param {unknown} recommendedBy Les recommandeurs, tels que stockés.
 * @param {boolean} loved Vrai pour la variante « adoré ».
 * @return {Promise<void>}
 */
async function notifyRecommenders(
    db: Firestore, uid: string,
    item: {id: string; mediaType: string; tmdbId: number; title: string;
      posterPath?: string | null; releaseDate?: string | null},
    recommendedBy: unknown, loved: boolean,
): Promise<void> {
  try {
    const since = Date.now() - NOTIFY_RECOMMENDATION_MAX_AGE_MS;
    const recipients = mergeRecommenders(recommendedBy)
        .filter((row) => (millisOf(row.at) ?? 0) >= since)
        .map((row) => row.uid as string)
        .filter((recipient) => recipient !== uid);
    if (recipients.length === 0) return;
    const name = pushName(
        await db.collection('publicProfiles').doc(uid).get(),
    );
    if (!name) return;
    const message: PushMessage = {
      type: 'recommendedSeen',
      fromUid: uid,
      text: {
        fr: {title: loved ? `${name} a adoré ${item.title}` :
          `${name} a vu ${item.title}`,
        body: 'C\'était ta recommandation.'},
        en: {title: loved ? `${name} loved ${item.title}` :
          `${name} watched ${item.title}`,
        body: 'It was your recommendation.'},
      },
      data: {type: 'recommendedSeen', route: 'item', uid,
        item: pushItemJSON(item)},
      threadId: `user-${uid}`,
      collapseId: `seen-${uid}-${item.id}`,
    };
    await Promise.all(
        recipients.map((recipient) => notify(recipient, message)),
    );
  } catch (error) {
    logger.warn('notifyRecommenders failed', {error});
  }
}

/**
 * N4 : un nouvel abonné. Plusieurs dans l'heure se regroupent en une seule
 * notification ; quelqu'un qui se désabonne puis se réabonne dans les 24 h
 * ne renotifie pas, sans quoi le geste deviendrait un moyen de harceler.
 * @param {Firestore} db Firestore.
 * @param {string} targetUid Le compte suivi.
 * @param {string} followerUid Le nouvel abonné.
 * @return {Promise<void>}
 */
async function notifyNewFollower(
    db: Firestore, targetUid: string, followerUid: string,
): Promise<void> {
  try {
    const nowMillis = Date.now();
    const recentRef = db.collection('users').doc(targetUid)
        .collection('limits').doc('followNotifications');
    const fresh = await db.runTransaction(async (tx) => {
      const snap = await tx.get(recentRef);
      const stored = snap.get('recent');
      const recent: Record<string, number> = {};
      if (stored && typeof stored === 'object') {
        for (const [id, at] of Object.entries(stored)) {
          if (typeof at === 'number' &&
            nowMillis - at < NOTIFY_REFOLLOW_WINDOW_MS) {
            recent[id] = at;
          }
        }
      }
      if (recent[followerUid] !== undefined) return false;
      recent[followerUid] = nowMillis;
      tx.set(recentRef, {recent});
      return true;
    });
    if (!fresh) return;

    const [profileSnap, countSnap] = await Promise.all([
      db.collection('publicProfiles').doc(followerUid).get(),
      db.collection('users').doc(targetUid).collection('followers')
          .where('since', '>=',
              Timestamp.fromMillis(nowMillis - NOTIFY_GROUP_WINDOW_MS))
          .count().get(),
    ]);
    const name = pushName(profileSnap);
    if (!name) return;
    const count = countSnap.data().count;
    const base = {
      type: 'follower' as const,
      fromUid: followerUid,
      threadId: 'followers',
      collapseId: 'followers',
    };
    if (count <= 1) {
      await notify(targetUid, {
        ...base,
        text: {
          fr: {title: `${name} te suit`,
            body: 'Touche pour voir sa galerie.'},
          en: {title: `${name} follows you`,
            body: 'Tap to see their gallery.'},
        },
        data: {type: 'follower', route: 'profile', uid: followerUid},
      });
    } else {
      await notify(targetUid, {
        ...base,
        text: {
          fr: {title: `${count} personnes te suivent`,
            body: 'Touche pour voir qui.'},
          en: {title: `${count} people follow you`, body: 'Tap to see who.'},
        },
        data: {type: 'follower', route: 'followers', uid: followerUid},
      });
    }
  } catch (error) {
    logger.warn('notifyNewFollower failed', {error});
  }
}

/* ===================================================================== *
 *  CinéMatch v2 : les points d'entrée
 *
 *  Le moteur vit dans `cinematch/engine.ts`, pur et vérifiable seul. Ce qui
 *  suit ne fait que construire ses entrées (le vivier TMDB, la galerie
 *  positionnée, le journal d'exposition, la watchlist, le graphe de
 *  préférence) et écrire ce que la soirée laisse derrière elle.
 * ===================================================================== */

/** La watchlist n'a qu'une place dans les cinq : inutile d'en enrichir plus. */
const CINEMATCH_WATCHLIST_MAX = 8;
/** Le plancher de votes du vivier : assez pour que la fiche soit fiable. */
const CINEMATCH_VOTE_FLOOR = 150;
/** La tranche peu connue : bien notée, peu vue. */
const CINEMATCH_QUIET_VOTE_CEILING = 2000;
/** Films par appel d'exposition, au plus. */
const CINEMATCH_EXPOSURE_MAX_IDS = 20;

const CINEMATCH_COMPANIES: readonly engine.Company[] =
  ['alone', 'duo', 'family'];
const CINEMATCH_DURATIONS: readonly engine.Duration[] =
  ['short', 'medium', 'long', 'any'];
const CINEMATCH_ENGAGEMENTS: readonly engine.Engagement[] =
  ['mini', 'season', 'long', 'any'];

/**
 * Films ou séries : deux profils qui ne se mêlent pas. Chacun a son journal
 * d'exposition, son historique, son journal des soirées et sa proposition du
 * jour. Les identifiants TMDB des films et des séries se recoupent : un
 * stockage commun prendrait l'un pour l'autre.
 */
type CineMatchFormat = 'film' | 'series';

/** Où vit chaque profil, document ou collection. */
interface CineMatchStore {
  exposure: string;
  history: string;
  /** Le journal des soirées, écran par écran (voir `journalEvening`). */
  evenings: string;
  daily: string;
}

/**
 * Le format d'une requête. Absent, c'est un film : les versions de l'app
 * qui ne connaissent pas les séries ne l'envoient pas.
 * @param {unknown} raw Valeur brute.
 * @return {CineMatchFormat} Le format.
 */
function cineMatchFormatOf(raw: unknown): CineMatchFormat {
  return raw === 'series' ? 'series' : 'film';
}

/**
 * Les noms de stockage d'un format.
 * @param {CineMatchFormat} format Films ou séries.
 * @return {CineMatchStore} Collections et documents.
 */
function cineMatchStoreFor(format: CineMatchFormat): CineMatchStore {
  return format === 'series' ? {
    exposure: 'cinematchSeriesExposure',
    history: 'seriesHistory',
    evenings: 'seriesEvenings',
    daily: 'dailySeries',
  } : {
    exposure: 'cinematchExposure',
    history: 'recommendationHistory',
    evenings: 'cinematchEvenings',
    daily: 'daily',
  };
}

/* --------------------------------------------------------------------- *
 *  Le journal des soirées
 * --------------------------------------------------------------------- */

/**
 * Une soirée CinéMatch, de l'écran des styles à l'avis du lendemain.
 *
 * Pourquoi : jusqu'au 18 octobre 2026, le moteur ne gardait que les cinq
 * proposés. Les écrans de départ, ce qu'ils montraient et ce qu'on y a
 * touché étaient perdus, si bien qu'aucun réglage ne pouvait s'apprendre sur
 * ce que les gens font vraiment, et qu'aucune version du moteur ne pouvait
 * se mesurer contre une autre. Ce qui n'est pas noté ce soir est perdu pour
 * toujours.
 *
 * L'app tire un identifiant par soirée et l'envoie avec chaque appel. Une
 * soirée est un document ; chaque écran y ajoute un événement : ce qui a été
 * servi, dans l'ordre, et ce que la requête dit du geste précédent (le film
 * de départ, le second film, la retouche, une page suivante de films de
 * départ qui vaut « Aucun de ceux-là »).
 */
const EVENING_ID_PATTERN = /^[A-Za-z0-9]{8,64}$/;

/**
 * L'identifiant de soirée envoyé par l'app, ou null.
 * @param {unknown} raw Valeur brute.
 * @return {?string} Identifiant valide.
 */
function eveningIdOf(raw: unknown): string | null {
  return typeof raw === 'string' && EVENING_ID_PATTERN.test(raw) ? raw : null;
}

/**
 * Ajoute un événement au journal d'une soirée. Ne lève jamais : un journal
 * qui échoue ne doit pas coûter sa réponse à la personne.
 * @param {DocumentReference} userRef Le compte.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {?string} eveningId La soirée, ou null (rien n'est écrit).
 * @param {Record<string, unknown>} event L'événement, avec son `type`.
 * @param {Record<string, unknown>} fields Champs de la soirée à fusionner.
 * @return {Promise<void>}
 */
async function journalEvening(
    userRef: DocumentReference,
    format: CineMatchFormat,
    eveningId: string | null,
    event: Record<string, unknown> & {type: string},
    fields: Record<string, unknown> = {},
): Promise<void> {
  if (!eveningId) return;
  try {
    const now = Timestamp.now();
    await userRef.collection(cineMatchStoreFor(format).evenings)
        .doc(eveningId)
        .set({
          format,
          updatedAt: now,
          events: FieldValue.arrayUnion({...event, at: now}),
          ...fields,
        }, {merge: true});
  } catch (error) {
    logger.warn('journalEvening failed', {error, type: event.type});
  }
}

/**
 * Compte une soirée guidée terminée par un film lancé ou gardé pour plus
 * tard, la première fois seulement. La proposition du jour n'est pas une
 * soirée guidée : elle ne compte pas.
 *
 * Ne lève jamais : une mesure perdue ne coûte pas sa réponse à la personne.
 * @param {DocumentReference} userRef Le compte.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {?string} eveningId La soirée.
 * @return {Promise<void>}
 */
async function countEveningWin(
    userRef: DocumentReference, format: CineMatchFormat,
    eveningId: string | null,
): Promise<void> {
  if (!eveningId) return;
  const ref = userRef.collection(cineMatchStoreFor(format).evenings)
      .doc(eveningId);
  try {
    const first = await userRef.firestore.runTransaction(async (tx) => {
      const evening = await tx.get(ref);
      const events = evening.get('events');
      const daily = Array.isArray(events) && events.some((event) =>
        event?.type === 'start' && event?.step === 'daily');
      if (daily || evening.get('wonAt')) return false;
      tx.set(ref, {wonAt: Timestamp.now()}, {merge: true});
      return true;
    });
    if (first) await metrics.countActivity(userRef, {wins: 1});
  } catch (error) {
    logger.warn('countEveningWin failed', {error});
  }
}

/**
 * Rattache l'avis du lendemain à la soirée où le film a été lancé, et à la
 * séance des cinq qui l'avait proposé. Sans ce lien, l'avis restait une
 * donnée de galerie et ne disait rien de la soirée qui l'avait produit.
 * @param {DocumentReference} userRef Le compte.
 * @param {number} tmdbId Le film.
 * @param {string} verdict L'avis (`loved`, `liked`, `disliked`, `notWatched`).
 * @param {CineMatchFormat} format Films ou séries.
 * @return {Promise<void>}
 */
async function journalFilmVerdict(
    userRef: DocumentReference,
    tmdbId: number,
    verdict: string,
    format: CineMatchFormat = 'film',
): Promise<void> {
  try {
    const store = cineMatchStoreFor(format);
    const [evenings, history] = await Promise.all([
      userRef.collection(store.evenings)
          .where('launchedIds', 'array-contains', tmdbId).get(),
      userRef.collection(store.history)
          .orderBy('createdAt', 'desc').limit(30).get(),
    ]);
    const now = Timestamp.now();
    const latest = evenings.docs.sort((a, b) =>
      (millisOf(b.get('updatedAt')) ?? 0) -
      (millisOf(a.get('updatedAt')) ?? 0))[0];
    const writes: Promise<unknown>[] = [];
    const liked = (value: unknown) => value === 'loved' || value === 'liked';
    if (latest) {
      // Redonner son avis ne compte pas un second succès.
      if (liked(verdict) && !liked(latest.get('verdicts')?.[tmdbId])) {
        writes.push(metrics.countActivity(userRef, {successes: 1}));
      }
      writes.push(latest.ref.set({
        updatedAt: now,
        events: FieldValue.arrayUnion(
            {type: 'verdict', id: tmdbId, verdict, at: now}),
        verdicts: {[String(tmdbId)]: verdict},
      }, {merge: true}));
    }
    const session = history.docs.find(
        (doc) => Number(doc.get('launched')?.tmdbId) === tmdbId);
    if (session) {
      writes.push(session.ref.set(
          {filmVerdict: {verdict, at: now}}, {merge: true}));
    }
    await Promise.all(writes);
  } catch (error) {
    logger.warn('journalFilmVerdict failed', {error});
  }
}

/** La situation telle que le client l'envoie. */
interface CineMatchSituationPayload extends engine.Situation {
  /**
   * Séries seulement : le temps total qu'on accepte de donner. Il était la
   * seconde question ; c'est une contrainte et non une envie, il rejoint
   * donc la situation de la soirée.
   */
  engagement?: engine.Engagement;
  watchRegion: string;
}

/**
 * Une valeur parmi une liste fermée, ou null.
 * @param {unknown} value Valeur brute.
 * @param {T[]} allowed Valeurs admises.
 * @return {T | null} La valeur si elle est admise.
 */
function oneOf<T extends string>(
    value: unknown, allowed: readonly T[],
): T | null {
  return typeof value === 'string' && (allowed as readonly string[])
      .includes(value) ? value as T : null;
}

/**
 * Une liste d'identifiants TMDB : entiers positifs, sans doublon.
 * @param {unknown} raw Valeur brute.
 * @param {number} max Longueur maximale retenue.
 * @return {number[]} Identifiants, dans l'ordre reçu.
 */
function parseTmdbIdList(raw: unknown, max: number): number[] {
  if (!Array.isArray(raw)) return [];
  const out: number[] = [];
  for (const value of raw) {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0 || out.includes(id)) continue;
    out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/** Remplacer les films déjà vus d'une proposition : ce que l'app envoie. */
interface CineMatchReplace {
  /** La séance des cinq, à compléter plutôt qu'à doubler. */
  sessionId: string | null;
  /** Les films restés dans la proposition : ils ne reviennent pas. */
  keepIds: number[];
  /** Les films déjà vus : un remplaçant chacun. */
  seenIds: number[];
  /** Les films écartés (« Pas celui-là ») : un remplaçant chacun aussi. */
  refusedIds?: number[];
  /**
   * Pourquoi, film par film. La raison part aussi par `recordSessionOutcome`,
   * mais ce second appel peut arriver après la demande de remplacement : la
   * demande porte donc ses propres raisons.
   */
  reasons?: Map<number, RefusalReason>;
}

/**
 * Écrit la séance des cinq, ou la complète pour un remplacement.
 *
 * Un remplacement ne crée pas de seconde séance : les remplaçants
 * rejoignent celle des cinq, pour que le lancement de l'un d'eux s'y
 * accroche comme celui des autres, et les films vus y sont notés.
 * @param {CollectionReference} history La collection.
 * @param {CineMatchReplace | null} replace Le remplacement, s'il y en a un.
 * @param {number[]} ids Les films proposés.
 * @param {Object[]} films Leur bloc d'historique.
 * @param {Object} answers Les réponses de la soirée.
 * @return {Promise<string>} L'identifiant de la séance.
 */
async function writeFiveHistory(
    history: CollectionReference,
    replace: CineMatchReplace | null,
    ids: number[],
    films: Record<string, unknown>[],
    answers: Record<string, unknown>,
): Promise<string> {
  const now = Timestamp.now();
  if (replace?.sessionId) {
    const ref = history.doc(replace.sessionId);
    const snap = await ref.get();
    if (snap.exists && snap.get('kind') === 'five') {
      await ref.set({
        tmdbIds: FieldValue.arrayUnion(...ids),
        // `arrayUnion` refuse une liste vide : un remplacement de films
        // écartés seulement (« Pas celui-là ») échouait avec une 500.
        ...(replace.seenIds.length > 0 ?
          {seenIds: FieldValue.arrayUnion(...replace.seenIds)} : {}),
        ...(replace.refusedIds && replace.refusedIds.length > 0 ?
          {refusedIds: FieldValue.arrayUnion(...replace.refusedIds)} : {}),
        films: FieldValue.arrayUnion(
            ...films.map((film) => ({...film, replacement: true}))),
        replacedAt: now,
      }, {merge: true});
      return ref.id;
    }
  }
  const ref = history.doc();
  await ref.set({
    createdAt: now,
    kind: 'five',
    tmdbIds: ids,
    films,
    answers,
    ...(replace ? {seenIds: replace.seenIds} : {}),
  });
  return ref.id;
}

/**
 * Les plateformes retirées de l'app (`StreamingPlatform.retiredProviderIDs`
 * côté app) : une sélection enregistrée avant leur retrait, ou envoyée par
 * une ancienne version de l'app, les perd ici. Pathé Home (2601) ne fait que
 * louer et vendre ; le garder ramenait des films à louer comme s'ils étaient
 * inclus.
 */
const RETIRED_PROVIDER_IDS = new Set(['2601']);

/**
 * Relit la situation de la soirée, avec des défauts sûrs.
 * @param {unknown} raw Bloc `situation` du corps de requête.
 * @return {CineMatchSituationPayload} Situation normalisée.
 */
function parseCineMatchSituation(raw: unknown): CineMatchSituationPayload {
  const record = (typeof raw === 'object' && raw !== null) ?
    raw as Record<string, unknown> : {};
  const platformIds = (Array.isArray(record.platformIds) ?
    record.platformIds : [])
      .map((value) => String(value).trim())
      .filter((value) => /^\d+$/.test(value) &&
        !RETIRED_PROVIDER_IDS.has(value));
  return {
    company: oneOf(record.company, CINEMATCH_COMPANIES) ?? 'alone',
    duration: oneOf(record.duration, CINEMATCH_DURATIONS) ?? 'any',
    platformIds: [...new Set(platformIds)],
    includeRent: record.includeRent === true,
    watchRegion: regionOf(record.watchRegion),
    engagement: oneOf(record.engagement, CINEMATCH_ENGAGEMENTS) ?? 'any',
  };
}

/**
 * Vrai si la soirée limite où regarder : des plateformes, ou la location.
 * @param {engine.Situation} situation La soirée.
 * @return {boolean} Vrai s'il y a un filtre.
 */
function filtersPlace(situation: engine.Situation): boolean {
  return situation.platformIds.length > 0 || situation.includeRent === true;
}

/**
 * Un instant Firestore en millisecondes, ou null.
 * @param {unknown} value Valeur lue sur un document.
 * @return {number | null} Millisecondes.
 */
function millisOf(value: unknown): number | null {
  return value instanceof Timestamp ? value.toMillis() : null;
}

/** Un film de la galerie, et ce qu'il faut pour l'afficher. */
interface CineMatchGalleryEntry {
  film: engine.EngineGalleryFilm;
  title: string | null;
  posterPath: string | null;
  releaseDate: string | null;
  lovedAtMillis: number | null;
}

/** La galerie, lue pour CinéMatch. */
interface CineMatchGallery {
  /** Les films vus, hors « Pas aimé » : ce que le moteur lit comme un goût. */
  entries: CineMatchGalleryEntry[];
  /** Tous les films vus, « Pas aimé » compris : jamais proposés. */
  seenIds: Set<number>;
  /** Documents de la galerie, comptés comme la Mémoire les compte. */
  size: number;
}

/**
 * Lit la galerie de films pour CinéMatch.
 * @param {DocumentReference} userRef Document utilisateur.
 * @return {Promise<CineMatchGallery>} La galerie lue.
 */
async function loadCineMatchGallery(
    userRef: DocumentReference,
): Promise<CineMatchGallery> {
  const gallerySnap = await filmsIn(userRef.collection('gallery')).get();
  const entries: CineMatchGalleryEntry[] = [];
  const seenIds = new Set<number>();
  for (const doc of gallerySnap.docs) {
    // Les séries ont leur propre espace d'identifiants TMDB : les exclure
    // ici écarterait des films sans rapport.
    if (doc.get('mediaType') === 'tv') continue;
    const tmdbId = Number(doc.get('tmdbId'));
    if (!Number.isInteger(tmdbId) || tmdbId <= 0) continue;
    seenIds.add(tmdbId);
    if (doc.get('mediaType') !== 'movie') continue;
    // « Pas aimé » : vu, donc dans `seenIds` et dans `size`, mais hors de ce
    // que le moteur lit comme un goût (coups de cœur, référence de rareté).
    // Toutes les listes de candidats passent déjà par `seenIds` : il ne peut
    // pas revenir en proposition.
    if (doc.get('dislikedAt') instanceof Timestamp) continue;
    const genreIds = doc.get('genreIds');
    const lovedAtMillis = millisOf(doc.get('lovedAt'));
    const title = doc.get('title');
    const posterPath = doc.get('posterPath');
    const releaseDate = doc.get('releaseDate');
    entries.push({
      film: {
        id: tmdbId,
        genreIds: Array.isArray(genreIds) ?
          genreIds.filter((g): g is number => typeof g === 'number') : [],
        loved: lovedAtMillis !== null,
      },
      title: typeof title === 'string' ? title : null,
      posterPath: typeof posterPath === 'string' ? posterPath : null,
      releaseDate: typeof releaseDate === 'string' ? releaseDate : null,
      lovedAtMillis,
    });
  }
  return {entries, seenIds, size: gallerySnap.size};
}

/**
 * Avoir vu ce qui est sorti vaut un « j'aime ». C'est la note que les séries
 * ont et que le cinéma n'a pas : on ne regarde pas six saisons d'une série
 * qu'on n'aime pas. Au-dessous de deux saisons, le compte ne dit rien.
 */
const SERIES_COMPLETION_LOVED = 0.8;
/** Fiches de séries payées par lecture de la galerie, au plus. */
const SERIES_GALLERY_META_BATCH = 15;

/**
 * La galerie des séries, lue pour CinéMatch : une entrée par série, pas par
 * saison, avec sa fiche.
 *
 * Une série compte comme aimée si une de ses saisons porte un cœur, ou si
 * l'on a vu presque tout ce qui est sorti. Une série sans fiche encore n'est
 * pas perdue : elle reste écartée des propositions, et entrera dans les
 * comparaisons à l'appel suivant.
 * @param {Firestore} db Firestore.
 * @param {DocumentReference} userRef Document utilisateur.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<CineMatchGallery>} La galerie des séries.
 */
async function loadSeriesGallery(
    db: Firestore,
    userRef: DocumentReference,
    ctx: TMDBContext,
): Promise<CineMatchGallery> {
  const snap = await userRef.collection('gallery')
      .where('mediaType', '==', 'tv').get();
  const bySeries = new Map<number,
    {seasons: Set<number>; lovedAt: number | null; disliked: boolean}>();
  for (const doc of snap.docs) {
    const id = Number(doc.get('tmdbId'));
    if (!Number.isInteger(id) || id <= 0) continue;
    const entry = bySeries.get(id) ??
      {seasons: new Set<number>(), lovedAt: null, disliked: false};
    const season = doc.get('season');
    if (typeof season === 'number') entry.seasons.add(season);
    if (doc.get('dislikedAt') instanceof Timestamp) entry.disliked = true;
    const loved = millisOf(doc.get('lovedAt'));
    if (loved !== null && (entry.lovedAt === null || loved > entry.lovedAt)) {
      entry.lovedAt = loved;
    }
    bySeries.set(id, entry);
  }

  const metas = await loadTvMeta(
      db, [...bySeries.keys()], ctx, SERIES_GALLERY_META_BATCH);
  const entries: CineMatchGalleryEntry[] = [];
  for (const [id, entry] of bySeries) {
    // Une saison « pas aimée » retire la série du goût, comme un film ; elle
    // reste vue (`seenIds`, `size`).
    if (entry.disliked) continue;
    const meta = metas.get(id);
    if (!meta) continue;
    const completion = entry.seasons.size / Math.max(1, meta.seasonCount);
    const loved = entry.lovedAt !== null ||
      (meta.seasonCount >= 2 && completion >= SERIES_COMPLETION_LOVED);
    entries.push({
      film: {
        id,
        genreIds: meta.genreIds,
        loved,
      },
      title: meta.name,
      posterPath: meta.posterPath,
      releaseDate: meta.firstAirDate,
      lovedAtMillis: entry.lovedAt,
    });
  }
  return {
    entries,
    seenIds: new Set(bySeries.keys()),
    size: bySeries.size,
  };
}

/**
 * Les séries lâchées en route : jamais reproposées.
 * @param {DocumentReference} userRef Document utilisateur.
 * @return {Promise<number[]>} Leurs identifiants.
 */
async function loadSeriesAbandons(
    userRef: DocumentReference,
): Promise<number[]> {
  const snap = await userRef.collection('taste').doc('seriesAbandons').get();
  return Object.keys(snap.exists ? snap.data() ?? {} : {})
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * Les paramètres `/discover/movie` d'une soirée.
 *
 * La durée et les plateformes sont posées dès la requête, pour ne pas
 * remplir le vivier de films qu'on jetterait ; la garantie, elle, se joue
 * dans le moteur, sur la durée réelle et les plateformes de la fiche.
 * Quand on relâche, la durée s'ouvre exactement de ce que le moteur peut
 * élargir, pas davantage.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @return {Record<string, string>} Paramètres TMDB.
 */
function cineMatchDiscoverParams(
    situation: CineMatchSituationPayload, relaxed: boolean,
): Record<string, string> {
  const query: Record<string, string> = {
    'include_adult': 'false',
    'include_video': 'false',
    'vote_count.gte': String(CINEMATCH_VOTE_FLOOR),
  };
  if (situation.company === 'family') {
    query.without_genres = String(GENRE_HORROR);
  }

  const slack = relaxed ? engine.DURATION_WIDEN_MAX_MINUTES : 0;
  if (situation.duration === 'short') {
    query['with_runtime.lte'] = String(89 + slack);
  } else if (situation.duration === 'medium') {
    query['with_runtime.gte'] = String(90 - slack);
    query['with_runtime.lte'] = String(120 + slack);
  } else if (situation.duration === 'long') {
    query['with_runtime.gte'] = String(121 - slack);
  }

  if (!relaxed && situation.includeRent) {
    // TMDB ne sait pas dire « inclus ici, ou à louer n'importe où » : on
    // demande les films qui se voient ce soir d'une façon ou d'une autre, et
    // le moteur trie sur les offres de chaque fiche.
    query.watch_region = situation.watchRegion;
    query.with_watch_monetization_types = 'flatrate|free|ads|rent';
  } else if (!relaxed && situation.platformIds.length > 0) {
    query.watch_region = situation.watchRegion;
    query.with_watch_providers = situation.platformIds.join('|');
    // Location et achat exclus : seul compte ce que la plateforme couvre.
    query.with_watch_monetization_types = 'flatrate|free|ads';
  }
  return query;
}

/**
 * Le catalogue d'une soirée : plusieurs tris et une tranche peu connue,
 * pour que le vivier ne soit pas fait des mêmes succès à chaque fois.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Films sans doublon.
 */
async function fetchCineMatchCatalogue(
    situation: CineMatchSituationPayload,
    relaxed: boolean,
    ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  const base = cineMatchDiscoverParams(situation, relaxed);
  const today = new Date().toISOString().slice(0, 10);
  const slices: Record<string, string>[] = [
    {sort_by: 'popularity.desc', page: '1'},
    {sort_by: 'popularity.desc', page: '2'},
    {'sort_by': 'vote_average.desc', 'vote_count.gte': '500', 'page': '1'},
    {'sort_by': 'primary_release_date.desc', 'page': '1',
      'primary_release_date.lte': today},
    {sort_by: 'vote_count.desc', page: '1'},
    // La tranche peu connue : sans elle, « En forme, plus de découvertes »
    // n'aurait aucun pari sous la main.
    {'sort_by': 'vote_average.desc', 'page': '1',
      'vote_count.lte': String(CINEMATCH_QUIET_VOTE_CEILING)},
    {'sort_by': 'vote_average.desc', 'page': '2',
      'vote_count.lte': String(CINEMATCH_QUIET_VOTE_CEILING)},
  ];
  const responses = await Promise.allSettled(slices.map((slice) =>
    tmdbGET('/discover/movie', {...base, ...slice}, ctx)));
  const byId = new Map<number, DiscoverRow>();
  for (const settled of responses) {
    if (settled.status !== 'fulfilled') continue;
    const results = Array.isArray(settled.value.results) ?
      settled.value.results as DiscoverRow[] : [];
    for (const row of results) {
      if (typeof row.id === 'number' && !byId.has(row.id)) {
        byId.set(row.id, row);
      }
    }
  }
  return [...byId.values()];
}

/**
 * Relit un document de watchlist sous la forme d'une ligne de vivier.
 * @param {QueryDocumentSnapshot} doc Document.
 * @return {DiscoverRow | null} Ligne, ou null pour une série ou un film
 *   sans identifiant.
 */
function watchlistRowFrom(
    doc: QueryDocumentSnapshot,
): DiscoverRow | null {
  if (doc.get('mediaType') === 'tv') return null;
  const id = doc.get('tmdbId');
  if (typeof id !== 'number') return null;
  const read = <T>(key: string, type: string): T | null =>
    typeof doc.get(key) === type ? doc.get(key) as T : null;
  return {
    id,
    title: read<string>('title', 'string') ?? undefined,
    overview: read<string>('overview', 'string'),
    poster_path: read<string>('posterPath', 'string'),
    vote_average: read<number>('voteAverage', 'number'),
    vote_count: read<number>('voteCount', 'number'),
    popularity: null,
    genre_ids: Array.isArray(doc.get('genreIds')) ?
      doc.get('genreIds') as number[] : [],
    release_date: read<string>('releaseDate', 'string'),
  };
}

/** Tout ce que la soirée sait avant d'aller chercher des films. */
interface CineMatchSetup {
  situation: CineMatchSituationPayload;
  gallery: CineMatchGallery;
  watchlistRows: DiscoverRow[];
  watchlistIds: Set<number>;
  exposure: Map<number, engine.ExposureRecord>;
  now: number;
  /** Séries : les séries abandonnées, jamais reproposées. */
  extraExcludedIds?: number[];
  /** Ce que les refus motivés de la soirée écartent (voir `eveningAvoid`). */
  avoid?: ((film: engine.EngineFilm) => boolean) | null;
}

/**
 * Les raisons d'un « Pas celui-là », en un toucher (décision de Pierre du 13
 * novembre 2026, d'après le prototype) :
 *  - `genre` : « Pas ce genre ce soir », son genre principal est écarté de
 *    la soirée ;
 *  - `lighter` : « Trop sombre », la soirée écarte les films aussi sombres ;
 *  - `darker` : « Trop léger », elle écarte les films aussi légers ;
 *  - `shorter` : « Trop long », elle écarte les films aussi longs ;
 *  - `taste` : « Il ne me dit rien », il ne sera plus jamais proposé.
 */
const REFUSAL_REASONS = ['genre', 'lighter', 'darker', 'shorter', 'taste'];
type RefusalReason = 'genre' | 'lighter' | 'darker' | 'shorter' | 'taste';

/**
 * Lit la raison d'un refus.
 * @param {unknown} raw La valeur reçue.
 * @return {?RefusalReason} La raison, ou null.
 */
function refusalReasonOf(raw: unknown): RefusalReason | null {
  return typeof raw === 'string' && REFUSAL_REASONS.includes(raw) ?
    raw as RefusalReason : null;
}

/** Les films écartés pour toujours (« Il ne me dit rien »). */
const REFUSED_FOREVER = 'cinematchRefused';

/**
 * Les films ou séries écartés pour toujours.
 * @param {DocumentReference} userRef Le compte.
 * @param {CineMatchFormat} format Films ou séries.
 * @return {Promise<number[]>} Leurs identifiants.
 */
async function loadRefusedForever(
    userRef: DocumentReference, format: CineMatchFormat,
): Promise<number[]> {
  const snap = await userRef.collection(REFUSED_FOREVER)
      .where('format', '==', format).get();
  return snap.docs.map((doc) => Number(doc.get('tmdbId')))
      .filter((id) => Number.isInteger(id) && id > 0);
}

/**
 * Les films écartés ce soir et non repris depuis. Les autres moteurs les
 * laissent de côté parce qu'ils viennent d'être montrés ; le mode `like`, qui
 * remontre un film déjà montré, doit les connaître.
 * @param {Array<Object>} events Les événements de la soirée, dans l'ordre.
 * @return {number[]} Leurs identifiants.
 */
function refusedTonight(events: Record<string, unknown>[]): number[] {
  const refused = new Set<number>();
  for (const event of events) {
    if (event.type === 'pass') refused.add(Number(event.id));
    if (event.type === 'unpass') refused.delete(Number(event.id));
    if (event.type === 'replace') {
      for (const id of parseTmdbIdList(event.refusedIds, 5)) refused.add(id);
    }
  }
  return [...refused];
}

/**
 * La noirceur d'un film d'après sa fiche : noirceur, tension et violence,
 * de 0 à 12.
 * @param {facettes.FilmFiche} fiche La fiche.
 * @return {number} La noirceur.
 */
function darknessOf(fiche: facettes.FilmFiche): number {
  return fiche.mesures.noirceur + fiche.mesures.tension +
    fiche.mesures.violence;
}

/**
 * Le ton d'un film pour la retouche : sa noirceur, moins son humour.
 * @param {facettes.FilmFiche} fiche La fiche.
 * @return {number} De −4 (très léger) à 12 (très sombre).
 */
function gravityOf(fiche: facettes.FilmFiche): number {
  return darknessOf(fiche) - fiche.mesures.humour;
}

/**
 * Les retouches qui ont un sens pour ce titre. Le ton se lit dans la fiche
 * écrite, comme dans la retouche elle-même ; sans elle, dans les genres.
 * @param {fiche.Fiche} anchor Le titre choisi.
 * @param {?facettes.FilmFiche} sheet Sa fiche écrite.
 * @return {fiche.TweakKey[]} Les retouches, dans l'ordre d'affichage.
 */
function sensibleTweaks(
    anchor: fiche.Fiche, sheet: facettes.FilmFiche | null,
): fiche.TweakKey[] {
  const sensible = fiche.availableTweaks(anchor, new Date().getFullYear());
  return !sheet ? sensible : fiche.TWEAKS.filter((tweak) =>
    tweak === 'lighter' ? gravityOf(sheet) >= LIGHTER_FROM :
      tweak === 'darker' ? gravityOf(sheet) <= DARKER_UNTIL :
        sensible.includes(tweak));
}

/**
 * Ce que les refus motivés de la soirée écartent, lus dans son journal : un
 * genre, une durée, un ton. Les raisons ne valent que pour la soirée : demain,
 * l'envie aura changé. Un film refusé hors de la carte ne dit ni son genre ni
 * sa durée, et seul son ton compte.
 * @param {Array<Object>} events Les événements de la soirée.
 * @param {?CarteRuntime} rt La carte.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches.
 * @param {?number} wantedGenre Le genre qu'on vient de redemander : choisir
 *   un film de départ de ce genre après « Pas ce genre » lève ce refus.
 * @return {?function(engine.EngineFilm): boolean} Le filtre, ou null.
 */
function eveningAvoid(
    events: Record<string, unknown>[], rt: CarteRuntime | null,
    pack: Map<number, facettes.FilmFiche> | null,
    wantedGenre: number | null = null,
): ((film: engine.EngineFilm) => boolean) | null {
  const genres = new Set<number>();
  let maxRuntime = Infinity;
  let maxDarkness = Infinity;
  let minDarkness = -Infinity;
  // Le dernier mot compte : un refus retiré (« Je le garde, en fait ») ne
  // filtre plus rien.
  const latest = new Map<number, Record<string, unknown>>();
  for (const event of events) {
    const id = Number(event.id);
    if ((event.type === 'pass' || event.type === 'unpass') &&
        Number.isInteger(id)) {
      latest.set(id, event);
    }
  }
  for (const event of latest.values()) {
    if (event.type !== 'pass') continue;
    const reason = refusalReasonOf(event.reason);
    const id = Number(event.id);
    if (!reason || reason === 'taste' || !Number.isInteger(id)) continue;
    const row = rt?.carte.index.get(id);
    const film = row !== undefined ? rt?.carte.films[row] : undefined;
    const sheet = pack?.get(id);
    if (reason === 'genre' && film && film.genres.length > 0) {
      genres.add(film.genres[0]);
    } else if (reason === 'shorter' && film?.runtime) {
      maxRuntime = Math.min(maxRuntime, film.runtime - 10);
    } else if (reason === 'lighter' && sheet) {
      maxDarkness = Math.min(maxDarkness, darknessOf(sheet) - 1);
    } else if (reason === 'darker' && sheet) {
      minDarkness = Math.max(minDarkness, darknessOf(sheet) + 1);
    }
  }
  if (wantedGenre !== null) genres.delete(wantedGenre);
  if (genres.size === 0 && maxRuntime === Infinity &&
      maxDarkness === Infinity && minDarkness === -Infinity) {
    return null;
  }
  return (film) => {
    if (film.genreIds.length > 0 && genres.has(film.genreIds[0])) return true;
    // Une durée ou un ton inconnus ne tiennent pas la promesse (« On cherche
    // plus court », « plus léger ») : le film est écarté lui aussi.
    if (maxRuntime < Infinity &&
        (film.runtime === null || film.runtime > maxRuntime)) return true;
    if (maxDarkness === Infinity && minDarkness === -Infinity) return false;
    const sheet = pack?.get(film.id);
    if (!sheet) return true;
    const dark = darknessOf(sheet);
    return dark > maxDarkness || dark < minDarkness;
  };
}

/**
 * Le nombre de soirées où un titre est apparu. Avant le 24 décembre 2026, le
 * journal ne comptait que les apparitions, plusieurs par soirée : un titre
 * de cette époque compte pour une.
 * @param {DocumentSnapshot} doc Le titre au journal d'exposition.
 * @return {number} Nombre de soirées.
 */
function shownEveningsOf(doc: DocumentSnapshot): number {
  const evenings = doc.get('shownEvenings');
  if (typeof evenings === 'number') return evenings;
  return doc.get('lastShownAt') instanceof Timestamp ? 1 : 0;
}

/**
 * Ce que la personne a déjà eu sous les yeux, et ce qu'on vient de lui
 * envoyer.
 *
 * L'app ne déclare que les affiches apparues, et seulement en quittant
 * l'écran. Du 1er au 22 décembre 2026, 46 des 51 films revenus n'avaient
 * laissé aucune trace ici : relancer dans la minute rendait les mêmes. Les
 * propositions servies, que le serveur note lui-même, comblent ce trou.
 * @param {DocumentReference} userRef Le compte.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {number} now Instant présent, en millisecondes.
 * @return {Promise<Map<number, engine.ExposureRecord>>} Par titre.
 */
async function loadExposure(
    userRef: DocumentReference, format: CineMatchFormat, now: number,
): Promise<Map<number, engine.ExposureRecord>> {
  const store = cineMatchStoreFor(format);
  const exposureRef = userRef.collection(store.exposure);
  const fields = ['tmdbId', 'shownCount', 'shownEvenings', 'lastShownAt',
    'chosenAt'];
  const daysAgo = (days: number) =>
    Timestamp.fromMillis(now - days * 24 * 3600 * 1000);
  const [shown, retired, served, wanted] = await Promise.all([
    exposureRef.where('lastShownAt', '>=', daysAgo(engine.REST_MEMORY_DAYS))
        .select(...fields).get(),
    // Ceux qui ne reviennent plus, même après deux ans.
    exposureRef.where('shownEvenings', '>=', engine.LONGEST_REST_FROM)
        .select(...fields).get(),
    userRef.collection(store.history)
        .where('createdAt', '>=', daysAgo(engine.SERVED_REST_DAYS))
        .select('createdAt', 'replacedAt', 'tmdbIds').get(),
    // Un titre gardé pour plus tard échappe au long repos.
    userRef.collection('watchlist')
        .where('mediaType', '==', format === 'series' ? 'tv' : 'movie')
        .select('tmdbId').get(),
  ]);
  const wantedIds = new Set(wanted.docs.map((doc) =>
    Number(doc.get('tmdbId'))));
  const out = new Map<number, engine.ExposureRecord>();
  for (const doc of [...shown.docs, ...retired.docs]) {
    const id = Number(doc.get('tmdbId') ?? doc.id);
    if (!Number.isInteger(id) || out.has(id)) continue;
    const count = doc.get('shownCount');
    const lastShownAt = millisOf(doc.get('lastShownAt'));
    const chosenAt = millisOf(doc.get('chosenAt'));
    out.set(id, {
      shownCount: typeof count === 'number' ? count : 0,
      lastShownAt,
      chosenAt,
      restDays: engine.restDaysOf({
        evenings: shownEveningsOf(doc), lastShownAt, chosenAt,
        wanted: wantedIds.has(id),
      }, format),
    });
  }
  for (const doc of served.docs) {
    const at = millisOf(doc.get('replacedAt')) ??
      millisOf(doc.get('createdAt'));
    const ids = doc.get('tmdbIds');
    if (at === null || !Array.isArray(ids)) continue;
    for (const id of ids as number[]) {
      const record = out.get(id) ??
        {shownCount: 0, lastShownAt: null, chosenAt: null};
      out.set(id, {...record, servedAt: Math.max(record.servedAt ?? 0, at)});
    }
  }
  return out;
}

/**
 * Lit tout ce que la soirée sait déjà : galerie, watchlist et journal
 * d'exposition.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @return {Promise<CineMatchSetup>} La soirée, prête pour le vivier.
 */
async function loadCineMatchSetup(
    db: Firestore,
    uid: string,
    situation: CineMatchSituationPayload,
): Promise<CineMatchSetup> {
  const now = Date.now();
  const userRef = db.collection('users').doc(uid);
  const [gallery, watchlistSnap, exposure, refusedIds] = await Promise.all([
    loadCineMatchGallery(userRef),
    filmsIn(userRef.collection('watchlist')).get(),
    loadExposure(userRef, 'film', now),
    loadRefusedForever(userRef, 'film'),
  ]);

  const watchlistRows: DiscoverRow[] = [];
  for (const doc of watchlistSnap.docs) {
    const row = watchlistRowFrom(doc);
    if (row) watchlistRows.push(row);
  }
  return {
    situation,
    gallery,
    watchlistRows,
    watchlistIds: new Set(watchlistRows.map((row) => row.id)),
    exposure,
    now,
    extraExcludedIds: refusedIds,
  };
}

/**
 * L'année d'une date TMDB.
 * @param {string | null | undefined} date Date `YYYY-MM-DD`.
 * @return {number | null} Année.
 */
function yearOf(date: string | null | undefined): number | null {
  const year = Number((date ?? '').slice(0, 4));
  return Number.isInteger(year) && year > 1800 ? year : null;
}

/**
 * Le ton d'un film, pour proposer « Trop sombre » ou « Trop léger » quand on
 * l'écarte : sombre à partir d'une noirceur de 6 sur 12 (noirceur, tension et
 * violence réunies). Gardé par film, la fiche ne change pas d'une soirée à
 * l'autre.
 */
const DARK_FROM = 6;
const fiveTones = new Map<number, 'dark' | 'light'>();

/** L'index des étiquettes de tout le paquet, calculé une fois par paquet. */
const packIndexes = new WeakMap<Map<number, facettes.FilmFiche>,
  facettes.FacetIndex>();

/**
 * Les porteurs de chaque étiquette parmi tous les films fichés.
 * @param {Map<number, facettes.FilmFiche>} pack Le paquet.
 * @return {facettes.FacetIndex} L'index.
 */
function packIndex(
    pack: Map<number, facettes.FilmFiche>,
): facettes.FacetIndex {
  let index = packIndexes.get(pack);
  if (!index) {
    index = new facettes.FacetIndex([...pack.values()]);
    packIndexes.set(pack, index);
  }
  return index;
}

/**
 * La langue des étiquettes affichées.
 * @param {string} language La langue de la demande (« fr-FR », « en-US »).
 * @return {facettes.FacetLanguage} La langue.
 */
function facetLanguage(language: string): facettes.FacetLanguage {
  return language.startsWith('fr') ? 'fr' : 'en';
}

/**
 * La ligne de raison de chacun des cinq (voir `facettes.reasonsFor`). Sans
 * paquet de fiches, ou si la lecture échoue, aucun film n'a de raison : la
 * proposition part quand même.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Les films servis, dans l'ordre.
 * @param {Object} context La soirée.
 * @param {?number} context.anchorId Le film de départ.
 * @param {string[]} context.facets Les facettes retenues.
 * @param {CineMatchGalleryEntry[]} context.entries La galerie.
 * @param {string} context.language La langue de l'app.
 * @param {boolean} context.like Vrai en mode `like`.
 * @return {Promise<Map<number, facettes.FilmReason>>} Les raisons trouvées.
 */
async function fiveReasons(
    db: Firestore, ids: number[],
    context: {anchorId: number | null; facets: string[];
      entries: CineMatchGalleryEntry[]; language: string; like?: boolean},
): Promise<Map<number, facettes.FilmReason>> {
  const out = new Map<number, facettes.FilmReason>();
  try {
    const pack = await loadFichePack(db);
    if (!pack || ids.length === 0) return out;
    for (const id of ids) {
      const sheet = pack.get(id);
      if (sheet) {
        fiveTones.set(id, darknessOf(sheet) >= DARK_FROM ? 'dark' : 'light');
      }
    }
    const index = packIndex(pack);
    const loved = context.entries
        .filter((entry) => entry.lovedAtMillis !== null && entry.title)
        .map((entry) => ({id: entry.film.id, title: entry.title as string,
          fiche: pack.get(entry.film.id)}))
        .filter((film): film is {id: number; title: string;
          fiche: facettes.FilmFiche} => film.fiche !== undefined);
    const reasons = facettes.reasonsFor(ids.map((id) => pack.get(id) ?? null), {
      anchor: context.anchorId !== null ?
        pack.get(context.anchorId) ?? null : null,
      facets: context.facets,
      loved,
      index,
      language: facetLanguage(context.language),
      like: context.like ?? false,
    });
    ids.forEach((id, i) => {
      const reason = reasons[i];
      if (reason) out.set(id, reason);
    });
  } catch (error) {
    logger.error('fiveReasons failed', {error});
  }
  return out;
}

/**
 * Un des cinq, et sa raison s'il en a une.
 * @param {EnrichedCandidate} c Le film.
 * @param {Map<number, facettes.FilmReason>} reasons Les raisons des cinq.
 * @return {Object} Le film, au format de l'app.
 */
function cineMatchFiveFilmWithReason(
    c: EnrichedCandidate, reasons: Map<number, facettes.FilmReason>,
) {
  const reason = reasons.get(c.id);
  const tone = fiveTones.get(c.id);
  return {...cineMatchFiveFilmJSON(c), ...(reason ? {reason} : {}),
    ...(tone ? {tone} : {})};
}

/**
 * La forme JSON d'un film proposé.
 * @param {EnrichedCandidate} c Fiche enrichie.
 * @return {Object} `FiveFilm` du contrat.
 */
function cineMatchFiveFilmJSON(c: EnrichedCandidate) {
  return {
    id: c.id,
    title: c.title ?? null,
    poster_path: c.poster_path ?? null,
    overview: c.overview ?? null,
    release_date: c.release_date ?? null,
    genre_ids: c.genre_ids ?? [],
    runtime_minutes: c.runtimeMinutes,
    provider_ids: c.providerIds,
    ...(c.rentOffers?.length ? {rent_offers: c.rentOffers} : {}),
    trailer_key: c.trailerKey,
  };
}

/* ===================================================================== *
 *  CinéMatch des séries
 *
 *  Le même moteur, sur un autre vivier : `/discover/tv` filtré sur la durée
 *  d'un épisode, le voisinage des séries qu'on relance, la watchlist des
 *  séries. La galerie compte des séries et non des saisons, et les films
 *  aimés prêtent leur goût tant que le profil de séries est mince.
 * ===================================================================== */

/** Plancher de votes d'une série proposée : on en vote bien moins. */
const SERIES_CINEMATCH_VOTE_FLOOR = 100;
/** La tranche peu connue des séries. */
const SERIES_QUIET_VOTE_CEILING = 1500;

/**
 * Tout ce que la soirée sait déjà, côté séries : galerie des séries,
 * séries dans la file, duels, exposition, abandons, et les films aimés tant
 * qu'il le faut.
 * @param {Firestore} db Firestore.
 * @param {string} uid Utilisateur.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<CineMatchSetup>} La soirée, prête pour le vivier.
 */
async function loadSeriesSetup(
    db: Firestore,
    uid: string,
    situation: CineMatchSituationPayload,
    ctx: TMDBContext,
): Promise<CineMatchSetup> {
  const now = Date.now();
  const userRef = db.collection('users').doc(uid);
  const [gallery, watchlistSnap, exposure, abandons, refusedIds] =
    await Promise.all([
      loadSeriesGallery(db, userRef, ctx),
      userRef.collection('watchlist').where('mediaType', '==', 'tv').get(),
      loadExposure(userRef, 'series', now),
      loadSeriesAbandons(userRef),
      loadRefusedForever(userRef, 'series'),
    ]);

  // On propose des séries à commencer, jamais à reprendre : une série dont
  // la file sait déjà quel épisode lancer n'attend aucune décision.
  const watchlistIds = new Set<number>();
  const startedIds = new Set<number>();
  for (const doc of watchlistSnap.docs) {
    const id = Number(doc.get('tmdbId'));
    if (!Number.isInteger(id) || id <= 0) continue;
    const next = doc.get('nextEpisode');
    const season = doc.get('season');
    if ((typeof next === 'number' && next >= 2) ||
        (typeof season === 'number' && season >= 2)) {
      startedIds.add(id);
    } else {
      watchlistIds.add(id);
    }
  }

  return {
    // TMDB ne connaît presque aucune série à louer.
    situation: {...situation, includeRent: false, kind: 'series'},
    gallery,
    watchlistRows: [],
    watchlistIds,
    exposure,
    now,
    extraExcludedIds: [...abandons, ...startedIds, ...refusedIds],
  };
}

/**
 * Les paramètres `/discover/tv` d'une soirée. La durée est celle d'un
 * épisode, sur les mêmes paliers que le moteur.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @return {Record<string, string>} Paramètres TMDB.
 */
function seriesDiscoverParams(
    situation: CineMatchSituationPayload, relaxed: boolean,
): Record<string, string> {
  const query: Record<string, string> = {
    'include_adult': 'false',
    'with_type': '2|4',
    'without_genres': TV_EXCLUDED_GENRES.join('|'),
    'vote_count.gte': String(SERIES_CINEMATCH_VOTE_FLOOR),
  };
  const slack = relaxed ? engine.SERIES_DURATION_WIDEN_MAX_MINUTES : 0;
  if (situation.duration === 'short') {
    query['with_runtime.lte'] = String(35 + slack);
  } else if (situation.duration === 'medium') {
    query['with_runtime.gte'] = String(Math.max(1, 30 - slack));
    query['with_runtime.lte'] = String(60 + slack);
  } else if (situation.duration === 'long') {
    query['with_runtime.gte'] = String(55 - slack);
  }
  if (!relaxed && situation.platformIds.length > 0) {
    query.watch_region = situation.watchRegion;
    query.with_watch_providers = situation.platformIds.join('|');
    query.with_watch_monetization_types = 'flatrate|free|ads';
  }
  return query;
}

/**
 * Le catalogue des séries d'une soirée : plusieurs tris et une tranche peu
 * connue.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<DiscoverRow[]>} Séries sans doublon.
 */
async function fetchSeriesCatalogue(
    situation: CineMatchSituationPayload,
    relaxed: boolean,
    ctx: TMDBContext,
): Promise<DiscoverRow[]> {
  const base = seriesDiscoverParams(situation, relaxed);
  const today = new Date().toISOString().slice(0, 10);
  const slices: Record<string, string>[] = [
    {sort_by: 'popularity.desc', page: '1'},
    {sort_by: 'popularity.desc', page: '2'},
    {'sort_by': 'vote_average.desc', 'vote_count.gte': '500', 'page': '1'},
    {'sort_by': 'first_air_date.desc', 'page': '1',
      'first_air_date.lte': today},
    {sort_by: 'vote_count.desc', page: '1'},
    {sort_by: 'vote_count.desc', page: '2'},
    {'sort_by': 'vote_average.desc', 'page': '1',
      'vote_count.lte': String(SERIES_QUIET_VOTE_CEILING)},
  ];
  const responses = await Promise.allSettled(slices.map((slice) =>
    tmdbGET('/discover/tv', {...base, ...slice}, ctx)));
  const byId = new Map<number, DiscoverRow>();
  for (const settled of responses) {
    for (const raw of rowsFrom(settled, 'results')) {
      const row = seriesRowFrom(raw as unknown as Record<string, unknown>);
      if (row && !byId.has(row.id)) byId.set(row.id, row);
    }
  }
  return [...byId.values()];
}

/**
 * Une série, dans la langue du moteur.
 * @param {TvMeta} meta Fiche de la série.
 * @param {boolean} listed Vrai si une de ses saisons est dans la file.
 * @return {engine.EngineFilm} La série.
 */
function engineSeriesFrom(meta: TvMeta, listed: boolean): engine.EngineFilm {
  return {
    id: meta.id,
    genreIds: meta.genreIds,
    year: yearOf(meta.firstAirDate),
    voteCount: meta.voteCount,
    runtime: meta.episodeRuntime,
    providerIds: meta.providerIds,
    listed,
    certification: meta.certification,
    seasonCount: meta.seasonCount,
    episodeCount: meta.episodeCount,
    status: meta.status,
  };
}

/**
 * La forme JSON d'une série proposée : celle d'un film, plus ce qu'il faut
 * pour dire dans quoi on s'engage.
 * @param {TvMeta} meta Fiche de la série.
 * @return {Object} `FiveFilm` du contrat, côté séries.
 */
function cineMatchSeriesJSON(meta: TvMeta) {
  return {
    id: meta.id,
    title: meta.name,
    poster_path: meta.posterPath,
    overview: meta.overview,
    release_date: meta.firstAirDate,
    genre_ids: meta.genreIds,
    runtime_minutes: meta.episodeRuntime,
    provider_ids: meta.providerIds,
    trailer_key: meta.trailerKey,
    media_type: 'tv',
    season_count: meta.seasonCount,
    episode_count: meta.episodeCount,
    status: meta.status,
  };
}

/**
 * Le rang d'un jour dans son année, 1 = 1er janvier.
 * @param {string} day Jour civil `YYYY-MM-DD`.
 * @return {number} Jour de l'année.
 */
function dayOfYearFrom(day: string): number {
  const [year, month, date] = day.split('-').map(Number);
  const start = Date.UTC(year, 0, 1);
  return Math.round((Date.UTC(year, month - 1, date) - start) / 86400000) + 1;
}

/**
 * La proposition du jour : un film, le même toute la journée.
 *
 * Il est tiré des cinq d'une soirée sans questions, et mémorisé : rouvrir
 * l'app ne doit pas le changer, sans quoi « du jour » ne voudrait rien
 * dire. Le jour est celui de Paris, comme partout ailleurs dans l'app.
 *
 * Une seule exception : `seenId`, le film du jour que la personne vient de
 * ranger dans sa galerie (« Je l'ai déjà vu »). Il ne peut plus être sa
 * proposition : on en tire une autre, qui devient celle du jour.
 */
export const getCineMatchDaily = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60,
      ...CARTE_RUN},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const situation = parseCineMatchSituation(body.situation);
        const format = cineMatchFormatOf(body.format);
        const store = cineMatchStoreFor(format);
        const today = parisDay(new Date());
        const eveningId = eveningIdOf(body.eveningId);
        const seenRaw = Number(body.seenId);
        const seenId = Number.isInteger(seenRaw) && seenRaw > 0 ?
          seenRaw : null;
        // Le film vu est écarté même si la galerie ne le montre pas encore à
        // la lecture : l'écriture de l'app peut avoir un temps de retard.
        const excludeSeen = (setup: CineMatchSetup): CineMatchSetup =>
          seenId === null ? setup : {
            ...setup,
            extraExcludedIds: [...(setup.extraExcludedIds ?? []), seenId],
          };

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const dailyRef = userRef.collection('cinematch').doc(store.daily);
        const [stored, refusedForever] = await Promise.all([
          dailyRef.get(), loadRefusedForever(userRef, format),
        ]);
        const storedFilm = stored.get('film');
        const storedId = Number(stored.get('tmdbId'));
        const storedSeen = seenId !== null && storedId === seenId;
        // « Il ne me dit rien » vaut aussi pour la proposition du jour, même
        // quand elle a été choisie avant le refus.
        if (stored.get('date') === today && !storedSeen &&
            !refusedForever.includes(storedId) &&
            typeof storedFilm === 'object' && storedFilm !== null) {
          await journalEvening(userRef, format, eveningId, {
            type: 'daily', situation, served: [Number(stored.get('tmdbId'))],
            cached: true, engine: stored.get('engine') ?? 'fiche',
          });
          res.status(200).json({film: storedFilm, date: today});
          return;
        }

        await metrics.countActivity(userRef, {dailyRuns: 1});
        const ctx = tmdb(req, res);
        // La proposition du jour passe par le même classement que les cinq,
        // sans film choisi : la ressemblance aux coups de cœur et la
        // réception. Le rang suit le jour de l'année, pour ne pas reproposer
        // le même film tant que la galerie ne bouge pas.
        const request: PicksRequest = {
          anchorId: null, secondId: null, tweak: null, style: null, count: 5,
        };
        const dayIndex = ((dayOfYearFrom(today) % 5) + 5) % 5;

        if (format === 'series') {
          const setup =
            excludeSeen(await loadSeriesSetup(db, uid, situation, ctx));
          const result = await runSeriesPicks(db, setup, request, ctx);
          const top = result.picks
              .filter((pick) => result.enriched.has(pick.fiche.id));
          const pick = top.length > 0 ? top[dayIndex % top.length] : null;
          const meta = pick ? result.enriched.get(pick.fiche.id) : undefined;
          if (!pick || !meta) {
            res.status(200).json({film: null, date: today});
            return;
          }
          const film = cineMatchSeriesJSON(meta);
          await Promise.all([
            journalEvening(userRef, format, eveningId, {
              type: 'daily', situation, served: [meta.id], cached: false,
              afterSeen: seenId,
            }),
            dailyRef.set({date: today, tmdbId: meta.id, film}),
            userRef.collection(store.history).add({
              createdAt: Timestamp.now(),
              kind: 'daily',
              tmdbIds: [meta.id],
              films: picksHistoryFilms([pick], result.sources,
                  (id) => result.enriched.get(id)?.name ?? null),
              answers: {situation, engine: 'fiche'},
            }),
          ]);
          res.status(200).json({film, date: today});
          return;
        }

        // Un jour sur deux, au hasard mais le même toute la journée, la
        // proposition vient de la carte : les deux moteurs se mesurent aussi
        // ici, sur ce qui est lancé puis aimé.
        const rt = carteServes(situation) ?
          await loadCarteRuntime(db).catch((error) => {
            logger.error('loadCarteRuntime failed', {error});
            return null;
          }) : null;
        if (rt && engine.seededRandom(`${uid}:${today}:daily-engine`)() < 0.5) {
          const daily = await carteDaily(db, rt, uid, situation, today,
              seenId, refusedForever, ctx)
              .catch((error) => {
                logger.error('carteDaily failed', {error});
                return null;
              });
          if (daily) {
            const film = cineMatchFiveFilmJSON(daily.candidate);
            const id = daily.candidate.id;
            await Promise.all([
              journalEvening(userRef, format, eveningId, {
                type: 'daily', situation, served: [id], cached: false,
                afterSeen: seenId, engine: 'carte',
                propensity: daily.propensity,
              }),
              dailyRef.set({date: today, tmdbId: id, film, engine: 'carte'}),
              userRef.collection('recommendationHistory').add({
                createdAt: Timestamp.now(),
                kind: 'daily',
                tmdbIds: [id],
                films: [{
                  id, title: daily.candidate.title ?? null, rank: 1,
                  team: 'carte', source: 'carte',
                  propensity: daily.propensity,
                }],
                answers: {situation, engine: 'carte'},
              }),
            ]);
            res.status(200).json({film, date: today});
            return;
          }
        }

        const setup =
          excludeSeen(await loadCineMatchSetup(db, uid, situation));
        const result = await runFilmPicks(db, setup, request, ctx, rt);
        const top = result.picks
            .filter((pick) => result.enriched.has(pick.fiche.id));
        const pick = top.length > 0 ? top[dayIndex % top.length] : null;
        const candidate = pick ?
          result.enriched.get(pick.fiche.id) : undefined;
        if (!pick || !candidate) {
          // Rien n'est mémorisé : la prochaine ouverture retentera.
          res.status(200).json({film: null, date: today});
          return;
        }

        const film = cineMatchFiveFilmJSON(candidate);
        const now = Timestamp.now();
        await Promise.all([
          journalEvening(userRef, format, eveningId, {
            type: 'daily', situation, served: [candidate.id], cached: false,
            afterSeen: seenId, engine: 'fiche',
          }),
          dailyRef.set({date: today, tmdbId: candidate.id, film,
            engine: 'fiche'}),
          userRef.collection('recommendationHistory').add({
            createdAt: now,
            kind: 'daily',
            tmdbIds: [candidate.id],
            films: picksHistoryFilms([pick], result.sources,
                (id) => result.enriched.get(id)?.title ?? null),
            answers: {situation, engine: 'fiche'},
          }),
        ]);
        res.status(200).json({film, date: today});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getCineMatchDaily failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Le journal d'exposition : ce qui est apparu à l'écran, et quand.
 *
 * « Montré » veut dire apparu, pas seulement envoyé : c'est le client qui
 * sait qu'une carte a été vue. Les cinq et la proposition du jour comptent
 * leurs apparitions (le moteur fait reculer, puis reposer, un film montré
 * sans être choisi) ; les affiches de comparaison ne gardent que leur date,
 * pour que les suivantes tournent dans la galerie.
 */
export const recordCineMatchExposure = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const kind = oneOf(body.kind, ['five', 'daily', 'poster'] as const);
        if (!kind) {
          res.status(400).json({error: 'invalid_kind'});
          return;
        }
        if (Array.isArray(body.tmdbIds) &&
            body.tmdbIds.length > CINEMATCH_EXPOSURE_MAX_IDS) {
          res.status(400).json({
            error: 'too_many_ids', max: CINEMATCH_EXPOSURE_MAX_IDS,
          });
          return;
        }
        const ids = parseTmdbIdList(body.tmdbIds, CINEMATCH_EXPOSURE_MAX_IDS);
        if (ids.length === 0) {
          res.status(400).json({error: 'invalid_tmdb_ids'});
          return;
        }

        const db = getAdmin().firestore();
        const format = cineMatchFormatOf(body.format);
        const userRef = db.collection('users').doc(uid);
        const exposureRef = userRef
            .collection(cineMatchStoreFor(format).exposure);
        const now = Timestamp.now();
        // Une transaction : deux envois de la même soirée peuvent se croiser,
        // et chacun compterait une soirée de plus.
        const fresh = kind === 'poster' ? 0 :
          await db.runTransaction(async (tx) => {
            const refs = [...new Set(ids)]
                .map((id) => exposureRef.doc(String(id)));
            let counted = 0;
            for (const snap of await tx.getAll(...refs)) {
              const last = millisOf(snap.get('lastShownAt'));
              const again = last !== null &&
                now.toMillis() - last < engine.SAME_EVENING_MS;
              if (!again) counted++;
              tx.set(snap.ref, {
                tmdbId: Number(snap.id),
                shownCount: FieldValue.increment(1),
                shownEvenings: shownEveningsOf(snap) + (again ? 0 : 1),
                lastShownAt: now,
              }, {merge: true});
            }
            return counted;
          });
        if (kind === 'poster') {
          const batch = db.batch();
          for (const tmdbId of ids) {
            batch.set(exposureRef.doc(String(tmdbId)),
                {tmdbId, posterLastShownAt: now}, {merge: true});
          }
          await batch.commit();
        }
        await Promise.all([
          journalEvening(userRef, format, eveningIdOf(body.eveningId),
              {type: 'shown', kind, ids}),
          metrics.countActivity(userRef,
              kind === 'five' ? {shownFilms: fresh} : {}),
        ]);
        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('recordCineMatchExposure failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  CinéMatch, lot 1 : un style, un film proche, puis les cinq
 *
 *  Les deux questions du soir et les quatre comparaisons sont remplacées
 *  par deux touchers : un style de films (« Tu as envie de quoi ce soir ? »),
 *  puis un film de la galerie dans ce style (« Un film proche de… »). Les
 *  cinq se classent par la fiche (`cinematch/fiche.ts`) : la ressemblance
 *  au film choisi, aux coups de cœur, et la réception.
 *
 *  Le style ne retire aucun candidat. Mesuré le 11 octobre sur douze films :
 *  ne garder que les candidats du style faisait perdre un bon conseil sur
 *  quatre (Past Lives pour La La Land, RRR pour Mad Max). Il sert à choisir
 *  les six films qu'on montre, et il ajoute une source de candidats.
 * ===================================================================== */

/** Au-delà, une fiche se refait : TMDB interdit d'en garder plus de 6 mois. */
const FICHE_MAX_AGE_MS = 150 * 24 * 3600 * 1000;
/** Films proposés par tour de l'écran « Un film proche de… ». */
const STARTERS_PER_PAGE = 6;
/** Films déjà montrés pendant la visite que l'app renvoie, au plus. */
const STARTERS_SHOWN_MAX = 120;
/** Affiches par tuile de style. */
const STYLE_TILE_FILMS = 3;
/** Fiches payées à TMDB, au plus, pour ordonner les films d'un style. */
const STARTERS_FICHE_FETCH = 24;
/** Une affiche montrée dans ce délai passe après les autres. */
const STARTER_REST_MS = 14 * 24 * 3600 * 1000;
/** Candidats enrichis avant le classement : un appel de fiche chacun. */
const PICKS_ENRICH_MAX = 80;
const SERIES_PICKS_ENRICH_MAX = 50;
/** Les places gardées, parmi elles, aux séries de la même histoire. */
const SERIES_STORY_PLACES = 30;
/** Les plus proches regardées tant que le relevé des offres manque. */
const SERIES_STORY_UNSORTED = 80;
/** Coups de cœur dont on paie la fiche, au plus, par soirée. */
const PICKS_LOVED_FETCH = 20;
/** Coups de cœur récents dont on lit le voisinage, sans film choisi. */
const PICKS_TASTE_SEEDS = 8;
/** Sous ce nombre de candidats du style, le style ne filtre plus. */
const STYLE_MIN_CANDIDATES = 10;
/**
 * Ce que pèse la source d'un candidat à la présélection. Les films trouvés
 * autour du film choisi passent devant le catalogue général : c'est autour
 * de lui qu'on cherche ce soir.
 */
const PICK_SOURCE_WEIGHTS: Record<string, number> = {
  anchor: 3, second: 3, keywords: 2, crew: 2, genre: 2, style: 1, taste: 1,
  watchlist: 1, catalogue: 0,
};
/**
 * La place de chaque source dans la présélection. Un tri unique laissait
 * une source bavarde tout prendre : quarante films Marvel venus des genres
 * d'Interstellar évinçaient les films de Christopher Nolan.
 */
const PICK_SOURCE_QUOTAS: Record<string, number> = {
  anchor: 20, second: 12, crew: 12, keywords: 12, genre: 14, style: 8,
  taste: 24, watchlist: 8, catalogue: 10,
};
/**
 * Les films de la galerie dont on paie la fiche pour trouver les voisins du
 * film choisi (« Plutôt du côté de… ? ») : ceux qui partagent le plus de
 * genres avec lui. Au-delà, un voisin réel serait rarissime.
 */
const NEAR_CANDIDATES = 40;
/**
 * L'avance d'un film qui tient la durée et les plateformes demandées, quand
 * il a fallu élargir pour en trouver assez : la même que dans le moteur v2.
 */
const PICK_CONFORMING_BONUS = 3;
/**
 * La part de l'histoire partagée (`facettes.ficheLikeness`) dans la note du
 * moteur fiche, pendant le questionnaire : il garde une place au goût. Avec
 * elle, 1,9 film attendu parmi ses cinq, contre 1,4 sans (13 décembre 2026).
 */
const PICK_LIKENESS_SHARE = 0.5;
/**
 * Ce que pèse, pour une série, une réponse à « Tu veux retrouver quoi de
 * Friends ? ». À 2, 87 % des cinq tiennent la réponse ; à 1, 70 % ; à 3, 95 %,
 * mais les séries proches s'effacent (`series-check.mjs --question`).
 */
const SERIES_WANTED_WEIGHT = 2;
/** La même avec la ressemblance apprise, qui s'étale davantage. */
const SERIES_LEARNED_WANTED_WEIGHT = 3;
/** Les coups de cœur les plus proches qui disent si une série plaira. */
const SERIES_LOVED_NEIGHBORS = 3;
/** En deçà, un film n'est pas un long métrage de soirée. */
const PICK_MIN_FEATURE_MINUTES = 70;
/**
 * La réception minimale, sur 10, après le lissage par le nombre de votes :
 * Hacker (5,4 sur 2 200 votes) passait parmi les films proches de Heat.
 */
const PICK_MIN_RECEPTION = 5.8;
/** Les genres de séries de TMDB qui existent sous un autre numéro. */
const FILM_TO_TV_GENRES: Record<number, number> = {
  28: 10759, 12: 10759, 878: 10765, 14: 10765, 10752: 10768, 36: 10768,
};
/** Les genres que `/discover/tv` connaît. */
const TV_DISCOVER_GENRES = new Set([
  10759, 16, 35, 80, 99, 18, 10751, 9648, 10765, 10768, 37,
]);

/**
 * Les fiches de ces films, du cache commun `filmAxes` ou de TMDB.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Films voulus.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {number} maxFetch Fiches payées à TMDB, au plus, dans cet appel.
 * @return {Promise<Map<number, fiche.Fiche>>} Les fiches trouvées.
 */
async function loadMovieFiches(
    db: Firestore,
    ids: number[],
    ctx: TMDBContext,
    maxFetch: number,
): Promise<Map<number, fiche.Fiche>> {
  const out = new Map<number, fiche.Fiche>();
  const unique = Array.from(new Set(ids))
      .filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) return out;
  const snaps = await db.getAll(
      ...unique.map((id) => db.collection('filmAxes').doc(String(id))));
  const now = Date.now();
  const missing: number[] = [];
  snaps.forEach((snap, index) => {
    const at = snap.get('ficheAt');
    const stored: unknown = snap.get('fiche');
    const fresh = snap.exists &&
      snap.get('ficheV') === fiche.FICHE_VERSION &&
      at instanceof Timestamp && now - at.toMillis() < FICHE_MAX_AGE_MS &&
      fiche.isFiche(stored);
    if (fresh) {
      out.set(unique[index], stored as fiche.Fiche);
    } else {
      missing.push(unique[index]);
    }
  });
  await Promise.all(missing.slice(0, maxFetch).map(async (id) => {
    try {
      const detail = await tmdbGET(
          `/movie/${id}`, {append_to_response: 'keywords,credits'}, ctx);
      const sheet = fiche.ficheFromMovieDetail(detail);
      out.set(id, sheet);
      await db.collection('filmAxes').doc(String(id)).set({
        fiche: sheet,
        ficheV: fiche.FICHE_VERSION,
        ficheAt: Timestamp.now(),
      }, {merge: true});
    } catch {
      // Une fiche injoignable : le film reste comparé par ses genres.
    }
  }));
  return out;
}

/**
 * Les fiches de ces séries, depuis leurs fiches `tvMeta`.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Séries voulues.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {number} maxFetch Fiches payées à TMDB, au plus, dans cet appel.
 * @return {Promise<Map<number, fiche.Fiche>>} Les fiches trouvées.
 */
async function loadSeriesFiches(
    db: Firestore,
    ids: number[],
    ctx: TMDBContext,
    maxFetch: number,
): Promise<Map<number, fiche.Fiche>> {
  const metas = await loadTvMeta(db, ids, ctx, maxFetch);
  const out = new Map<number, fiche.Fiche>();
  for (const [id, meta] of metas) {
    if (meta.fiche) out.set(id, meta.fiche);
  }
  return out;
}

/** Un film (ou une série) de la galerie, tel que l'écran de départ le lit. */
interface StarterFilm {
  id: number;
  title: string | null;
  posterPath: string | null;
  releaseDate: string | null;
  genreIds: number[];
  loved: boolean;
  lovedAtMillis: number | null;
}

/**
 * La galerie, pour l'écran de départ : tous les films vus, positionnés ou
 * non (seuls leurs genres comptent pour les styles), ou une entrée par série.
 * @param {Firestore} db Firestore.
 * @param {DocumentReference} userRef Document utilisateur.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<StarterFilm[]>} Les films de la galerie.
 */
async function loadStarterGallery(
    db: Firestore,
    userRef: DocumentReference,
    format: CineMatchFormat,
    ctx: TMDBContext,
): Promise<StarterFilm[]> {
  if (format === 'series') {
    const gallery = await loadSeriesGallery(db, userRef, ctx);
    return gallery.entries.map((entry) => ({
      id: entry.film.id,
      title: entry.title,
      posterPath: entry.posterPath,
      releaseDate: entry.releaseDate,
      genreIds: entry.film.genreIds,
      loved: entry.film.loved,
      lovedAtMillis: entry.lovedAtMillis,
    }));
  }
  const snap = await filmsIn(userRef.collection('gallery')).get();
  const out: StarterFilm[] = [];
  for (const doc of snap.docs) {
    const id = Number(doc.get('tmdbId'));
    if (!Number.isInteger(id) || id <= 0) continue;
    // L'écran de départ propose de partir d'un film qu'on a aimé : un film
    // « pas aimé » n'y a pas sa place, ni dans le compte des styles.
    if (doc.get('dislikedAt') instanceof Timestamp) continue;
    const genreIds = doc.get('genreIds');
    const title = doc.get('title');
    const posterPath = doc.get('posterPath');
    const releaseDate = doc.get('releaseDate');
    const lovedAtMillis = millisOf(doc.get('lovedAt'));
    out.push({
      id,
      title: typeof title === 'string' ? title : null,
      posterPath: typeof posterPath === 'string' ? posterPath : null,
      releaseDate: typeof releaseDate === 'string' ? releaseDate : null,
      genreIds: Array.isArray(genreIds) ?
        genreIds.filter((g): g is number => typeof g === 'number') : [],
      loved: lovedAtMillis !== null,
      lovedAtMillis,
    });
  }
  return out;
}

/**
 * La forme JSON d'un film de l'écran de départ.
 * @param {StarterFilm} film Le film.
 * @param {boolean} inGallery Faux pour un film connu ajouté faute de mieux.
 * @return {Object} Film du contrat.
 */
function starterFilmJSON(film: StarterFilm, inGallery = true) {
  return {
    id: film.id,
    title: film.title,
    poster_path: film.posterPath,
    release_date: film.releaseDate,
    genre_ids: film.genreIds,
    loved: film.loved,
    in_gallery: inGallery,
  };
}

/**
 * Les trois affiches d'une tuile : des films qu'on reconnaît d'un coup
 * d'œil. Seulement ceux dont c'est le genre principal, coups de cœur
 * d'abord : une tuile « Action » complétée par un drame se lisait comme une
 * erreur, et la même affiche revenait dans trois tuiles. Les autres films du
 * style ne servent que si aucun n'en a fait son genre principal. Le jour fait
 * tourner les affiches à rang égal.
 * @param {StarterFilm[]} members Les films du style.
 * @param {fiche.StyleKey} style Le style.
 * @param {function(): number} random Tirage du jour.
 * @return {StarterFilm[]} Trois films au plus.
 */
function tileFilms(
    members: StarterFilm[],
    style: fiche.StyleKey,
    random: () => number,
): StarterFilm[] {
  const core = members.filter((film) =>
    fiche.isCoreStyle(film.genreIds, style));
  return (core.length > 0 ? core : members)
      .map((film) => ({film, rank: film.loved ? 1 : 0, jitter: random()}))
      .sort((a, b) => b.rank - a.rank || a.jitter - b.jitter)
      .slice(0, STYLE_TILE_FILMS)
      .map((entry) => entry.film);
}

/**
 * Les genres `/discover/tv` d'un style.
 * @param {fiche.StyleKey} style Le style.
 * @return {number[]} Genres de séries, peut-être aucun.
 */
function tvGenresOfStyle(style: fiche.StyleKey): number[] {
  return Array.from(new Set(fiche.styleGenres(style)
      .map((id) => FILM_TO_TV_GENRES[id] ?? id)
      .filter((id) => TV_DISCOVER_GENRES.has(id))));
}

/**
 * Des films connus d'un style, quand la galerie n'en a pas six : on les
 * reconnaît même sans les avoir vus.
 * @param {fiche.StyleKey} style Le style.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {Set<number>} exclude Films déjà montrés.
 * @param {number} count Nombre voulu.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Object[]>} Films du contrat.
 */
async function knownFilmsOfStyle(
    style: fiche.StyleKey,
    format: CineMatchFormat,
    exclude: Set<number>,
    count: number,
    ctx: TMDBContext,
): Promise<ReturnType<typeof starterFilmJSON>[]> {
  if (count <= 0) return [];
  const genres = format === 'series' ?
    tvGenresOfStyle(style) : fiche.styleGenres(style);
  if (genres.length === 0) return [];
  const payload = await tmdbGET(
      format === 'series' ? '/discover/tv' : '/discover/movie', {
        'with_genres': genres.join('|'),
        'sort_by': 'vote_count.desc',
        'include_adult': 'false',
        'page': '1',
      }, ctx);
  const raw = Array.isArray(payload.results) ?
    payload.results as Record<string, unknown>[] : [];
  const rows = format === 'series' ?
    raw.map(seriesRowFrom).filter((r): r is DiscoverRow => r !== null) :
    raw as unknown as DiscoverRow[];
  return rows
      .filter((row) => typeof row.id === 'number' && !exclude.has(row.id))
      .slice(0, count)
      .map((row) => starterFilmJSON({
        id: row.id,
        title: row.title ?? null,
        posterPath: row.poster_path ?? null,
        releaseDate: row.release_date ?? null,
        genreIds: row.genre_ids ?? [],
        loved: false,
        lovedAtMillis: null,
      }, false));
}

/**
 * L'écran « Plutôt du côté de… ? » : les films de la galerie proches du film
 * choisi, différents entre eux, et les retouches qui ont un sens pour lui.
 * On ne compare que les films qui partagent au moins un genre avec lui :
 * un voisin sans genre commun est rarissime, et chaque fiche se paie.
 * @param {Firestore} db Firestore.
 * @param {CineMatchFormat} format Films ou séries.
 * @param {number} nearId Le film choisi.
 * @param {StarterFilm[]} gallery La galerie.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Object>} `{near, films, tweaks}`.
 */
async function nearStarters(
    db: Firestore,
    format: CineMatchFormat,
    nearId: number,
    gallery: StarterFilm[],
    ctx: TMDBContext,
): Promise<Record<string, unknown>> {
  const load = (ids: number[], max: number) => format === 'series' ?
    loadSeriesFiches(db, ids, ctx, max) : loadMovieFiches(db, ids, ctx, max);
  const anchor = (await load([nearId], 1)).get(nearId);
  if (!anchor) return {near: nearId, films: [], tweaks: []};
  const close = gallery
      .filter((film) => film.id !== nearId)
      .map((film) => ({film, overlap: genreOverlap(film.genreIds,
          anchor.genres)}))
      .filter((entry) => entry.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap || a.film.id - b.film.id)
      .slice(0, NEAR_CANDIDATES)
      .map((entry) => entry.film);
  const sheets = await load(close.map((film) => film.id), NEAR_CANDIDATES);
  const sheetOf = (film: StarterFilm): fiche.Fiche =>
    sheets.get(film.id) ?? fiche.thinFiche({
      id: film.id, genreIds: film.genreIds, releaseDate: film.releaseDate,
    });
  // La rareté se mesure sur toute la galerie : les films qui ne partagent
  // aucun genre avec le film choisi y comptent par leurs genres.
  const comparer = new fiche.FicheComparer(fiche.buildRarity(
      [anchor, ...gallery.filter((film) => film.id !== nearId).map(sheetOf)]));
  const order = fiche.nearFilms(anchor, close.map(sheetOf), comparer,
      new Set(gallery.filter((film) => film.loved).map((film) => film.id)),
      STARTERS_PER_PAGE);
  const byId = new Map(gallery.map((film) => [film.id, film]));
  const pack = await (format === 'series' ? loadSeriesFichePack(db) :
    loadFichePack(db)).catch((error) => {
    logger.error('loadFichePack failed', {format, error});
    return null;
  });
  const sheet = pack?.get(nearId) ?? null;
  return {
    near: nearId,
    films: order
        .map((id) => byId.get(id))
        .filter((film): film is StarterFilm => film !== undefined)
        .map((film) => starterFilmJSON(film)),
    tweaks: sensibleTweaks(anchor, sheet),
  };
}

/**
 * L'écran de départ de CinéMatch.
 *
 * Sans style : les dix styles, du plus présent dans la galerie au moins
 * présent, chacun avec son nombre de films et trois affiches. L'app montre
 * les six premiers ; les autres vont sous « Un autre style ».
 *
 * Avec un style : six films de la galerie dans ce style, variés, les coups
 * de cœur d'abord, ceux montrés ces quatorze derniers jours en dernier. Les
 * mêmes toute la journée ; `page` passe aux six suivants (« Pas ceux-là »)
 * et revient au début une fois le style parcouru.
 *
 * `shownIds` : les films déjà montrés pendant la visite. Ils sont écartés
 * des six suivants, quel que soit l'ordre du moment : il bouge tant que les
 * fiches du style entrent en cache (24 par appel), et une page comptée sur
 * l'ordre de l'appel précédent remontrait un film. Testé le 12 octobre sur
 * 44 thrillers : deux films de la première page revenaient à la deuxième.
 *
 * Avec `nearId` (le film choisi) : l'écran « Plutôt du côté de… ? », six
 * films de la galerie proches de lui et différents entre eux, et les
 * retouches de « Comme Heat, mais… ? » qui ont un sens pour lui.
 *
 * Avec `nearId` et `mode: 'like'` : la question de « Un film comme… », ce
 * qu'on veut retrouver du film (`likeQuestion`).
 */
export const getCineMatchStarters = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30,
      ...CARTE_RUN},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const format = cineMatchFormatOf(body.format);
        const style = fiche.styleKeyOf(body.style);
        const pageRaw = Number(body.page);
        const page = Number.isInteger(pageRaw) && pageRaw >= 0 &&
          pageRaw <= 100 ? pageRaw : 0;
        const shownIds =
          new Set(parseTmdbIdList(body.shownIds, STARTERS_SHOWN_MAX));
        const nearRaw = Number(body.nearId);
        const nearId = Number.isInteger(nearRaw) && nearRaw > 0 ?
          nearRaw : null;
        const eveningId = eveningIdOf(body.eveningId);

        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const ctx = tmdb(req, res);
        // Les films passent par la carte quand il y en a une ; une erreur de
        // sa part retombe sur la fiche, sans priver la soirée de ses écrans.
        const rt = format === 'film' ?
          await loadCarteRuntime(db).catch((error) => {
            logger.error('loadCarteRuntime failed', {error});
            return null;
          }) : null;
        // « Un film comme… » : sa seule question. Une panne ou un film sans
        // fiche rend une liste vide, et l'app part chercher les cinq.
        if (nearId !== null && body.mode === 'like') {
          const situation = parseCineMatchSituation(body.situation);
          const asked = format === 'series' ?
            seriesLikeQuestion(db, uid, nearId, situation, ctx) :
            rt ? likeQuestion(db, rt, uid, nearId, situation, ctx) : [];
          const options = await Promise.resolve(asked).catch((error) => {
            logger.error('likeQuestion failed', {format, error});
            return [];
          });
          await journalEvening(userRef, format, eveningId, {
            type: 'likeQuestion',
            anchorId: nearId,
            facets: options.map((option) => ({
              key: option.key, carriers: option.carriers,
            })),
          });
          res.status(200).json({
            near: nearId, films: [], tweaks: [],
            facets: options.map((option) => ({
              key: option.key, label: option.label,
            })),
          });
          return;
        }
        const carteGallery = rt ? await loadCarteGallery(userRef) : null;
        const films = carteGallery ? carteGallery.films :
          await loadStarterGallery(db, userRef, format, ctx);
        const day = parisDay(new Date());

        if (nearId !== null) {
          const fromCarte = rt && carteGallery ?
            await carteNear(db, rt, uid, carteGallery, nearId, eveningId, ctx)
                .catch((error) => {
                  logger.error('carteNear failed', {error});
                  return null;
                }) : null;
          if (fromCarte) {
            await journalEvening(userRef, format, eveningId, {
              ...fromCarte.journal, type: 'near',
            });
            res.status(200).json(fromCarte.response);
            return;
          }
          const near = await nearStarters(db, format, nearId, films, ctx);
          await journalEvening(userRef, format, eveningId, {
            type: 'near',
            anchorId: nearId,
            served: (near.films as {id: number}[]).map((film) => film.id),
            tweaks: near.tweaks,
          });
          res.status(200).json(near);
          return;
        }

        if (style === null) {
          const random = engine.seededRandom(`${uid}:${day}:styles`);
          const styles = fiche.STYLES
              .map((entry, order) => {
                const members = films.filter((film) =>
                  fiche.inStyle(film.genreIds, entry.key));
                return {
                  order,
                  json: {
                    key: entry.key,
                    count: members.length,
                    films: tileFilms(members, entry.key, random)
                        .map((film) => starterFilmJSON(film)),
                  },
                };
              })
              .sort((a, b) => b.json.count - a.json.count || a.order - b.order)
              .map((entry) => entry.json);
          await journalEvening(userRef, format, eveningId, {
            type: 'styles', served: styles.map((entry) => entry.key),
          });
          res.status(200).json({styles});
          return;
        }

        const members = films.filter((film) =>
          fiche.inStyle(film.genreIds, style));
        const ids = members.map((film) => film.id);
        const pages =
          Math.max(1, Math.ceil(members.length / STARTERS_PER_PAGE));

        if (rt && carteGallery) {
          const answered = await (async () => {
            const [posters, events] = await Promise.all([
              userRef.collection(cineMatchStoreFor(format).exposure)
                  .where('posterLastShownAt', '>',
                      Timestamp.fromMillis(Date.now() - STARTER_REST_MS))
                  .get(),
              eveningEvents(userRef, eveningId),
            ]);
            const recent = new Set(posters.docs
                .map((doc) => Number(doc.get('tmdbId') ?? doc.id))
                .filter((id) => Number.isInteger(id)));
            return carteStarters(rt, uid, carteGallery, members, shownIds,
                recent, events, `${day}:${style}:${shownIds.size}`);
          })().catch((error) => {
            logger.error('carteStarters failed', {error});
            return null;
          });
          if (answered) {
            const current = answered.restarted ? 0 : page % pages;
            const filler = await knownFilmsOfStyle(style, format,
                new Set(ids), STARTERS_PER_PAGE - answered.films.length, ctx);
            await journalEvening(userRef, format, eveningId, {
              type: 'starters',
              style,
              page: current,
              served: [...answered.films.map((film) => film.id),
                ...filler.map((film) => film.id)],
              afterShown: shownIds.size,
              restarted: answered.restarted,
              engine: 'carte',
            });
            res.status(200).json({
              style,
              page: current,
              films: [...answered.films.map((film) => starterFilmJSON(film)),
                ...filler],
              hasMore: pages > 1,
              restarted: answered.restarted,
            });
            return;
          }
        }

        const [posterSnap, sheets] = await Promise.all([
          userRef.collection(cineMatchStoreFor(format).exposure)
              .where('posterLastShownAt', '>',
                  Timestamp.fromMillis(Date.now() - STARTER_REST_MS))
              .get(),
          format === 'series' ?
            loadSeriesFiches(db, ids, ctx, STARTERS_FICHE_FETCH) :
            loadMovieFiches(db, ids, ctx, STARTERS_FICHE_FETCH),
        ]);
        const recent = new Set(posterSnap.docs
            .map((doc) => Number(doc.get('tmdbId') ?? doc.id))
            .filter((id) => Number.isInteger(id)));
        const memberFiches = members.map((film) => sheets.get(film.id) ??
          fiche.thinFiche({
            id: film.id, genreIds: film.genreIds,
            releaseDate: film.releaseDate,
          }));
        const comparer =
          new fiche.FicheComparer(fiche.buildRarity(memberFiches));
        const order = fiche.orderVaried(memberFiches, comparer, {
          random: engine.seededRandom(`${uid}:${day}:${style}`),
          loved: new Set(members.filter((f) => f.loved).map((f) => f.id)),
          recent,
          core: new Set(members
              .filter((f) => fiche.isCoreStyle(f.genreIds, style))
              .map((f) => f.id)),
        });

        // Sans liste, la page dit où l'on en est. Avec, on prend les six
        // premiers pas encore montrés, et l'on repart du début une fois le
        // style parcouru (`restarted`, pour que l'app remette sa liste à
        // zéro).
        let current = page % pages;
        let pageIds: number[];
        let restarted = false;
        if (shownIds.size === 0) {
          pageIds = order.slice(current * STARTERS_PER_PAGE,
              (current + 1) * STARTERS_PER_PAGE);
        } else {
          const unseen = order.filter((id) => !shownIds.has(id));
          restarted = unseen.length === 0;
          if (restarted) current = 0;
          pageIds = (restarted ? order : unseen).slice(0, STARTERS_PER_PAGE);
        }
        const byId = new Map(members.map((film) => [film.id, film]));
        const shown = pageIds
            .map((id) => byId.get(id))
            .filter((film): film is StarterFilm => film !== undefined);
        const filler = await knownFilmsOfStyle(style, format, new Set(ids),
            STARTERS_PER_PAGE - shown.length, ctx);
        // Une page demandée avec des films déjà montrés, c'est « Pas
        // ceux-là » : aucun des six précédents ne convenait.
        await journalEvening(userRef, format, eveningId, {
          type: 'starters',
          style,
          page: current,
          served: [...shown.map((film) => film.id),
            ...filler.map((film) => film.id)],
          afterShown: shownIds.size,
          restarted,
        });
        res.status(200).json({
          style,
          page: current,
          films: [...shown.map((film) => starterFilmJSON(film)), ...filler],
          hasMore: pages > 1,
          restarted,
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getCineMatchStarters failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Ce que l'app demande pour les cinq. */
interface PicksRequest {
  anchorId: number | null;
  /** Le second film (« Plutôt du côté de… ? »), seulement avec le premier. */
  secondId: number | null;
  /** La retouche (« Comme Heat, mais… ? »), seulement avec un film choisi. */
  tweak: fiche.TweakKey | null;
  style: fiche.StyleKey | null;
  /** Nombre de films voulus : cinq, ou un par film à remplacer. */
  count: number;
  /**
   * « Tu veux retrouver quoi de Heat ? » : ce que la facette retenue ajoute
   * à la note d'un film, à l'échelle de la carte. Null sans facette.
   */
  facetBonus?: ((id: number) => number) | null;
  /**
   * Ce que l'histoire partagée avec les films choisis (étiquettes et mesures
   * des fiches écrites) ajoute à la note du moteur fiche. Null si un film
   * ou une série choisie n'a pas de fiche.
   */
  likeness?: ((id: number) => number) | null;
  /** « Un film comme Prisoners » : la ressemblance d'abord. Sinon null. */
  like?: LikeRequest | null;
  /** Des remplaçants : la distance se dit une fois, pour les cinq. */
  replaces?: boolean;
}

/** Ce que le mode `like` ajoute à une demande (voir `carte/like.ts`). */
interface LikeRequest {
  /** Les films gardés d'un remplacement : leur saga ne revient pas. */
  keepIds: number[];
  /** Ce que la personne veut retrouver du film choisi. Vide : tout. */
  facets: string[];
}

/** Les candidats d'une soirée, prêts à classer. */
interface PickPool<E> {
  films: engine.EngineFilm[];
  fiches: Map<number, fiche.Fiche>;
  sources: Map<number, string>;
  /** Les candidats lus chez TMDB. Un film lu sur la carte n'y est pas. */
  enriched: Map<number, E>;
}

/** Le vivier des films, et ses lignes : de quoi enrichir les finalistes. */
interface FilmPickPool extends PickPool<EnrichedCandidate> {
  rows: Map<number, DiscoverRow>;
}

/** Le résultat d'une soirée. */
interface PicksResult<E> {
  picks: fiche.RankedPick[];
  /** Tout le classement, pour le diagnostic sur émulateur. */
  ranked: fiche.RankedPick[];
  widened: engine.Widening | null;
  anchor: fiche.Fiche | null;
  sources: Map<number, string>;
  enriched: Map<number, E>;
  /** Séries seulement : les cinq sont loin de la série choisie. */
  distant?: distance.Distance | null;
}

/**
 * La part des genres d'un film que partage le film choisi.
 * @param {number[]} genres Genres du candidat.
 * @param {number[]} anchorGenres Genres du film choisi.
 * @return {number} De 0 à 1.
 */
function genreOverlap(genres: number[], anchorGenres: number[]): number {
  if (genres.length === 0 || anchorGenres.length === 0) return 0;
  const shared = genres.filter((id) => anchorGenres.includes(id)).length;
  return shared / new Set([...genres, ...anchorGenres]).size;
}

/**
 * Les genres du film choisi qui le distinguent : les moins courants dans la
 * galerie d'abord. « Drame », porté par la moitié des films, passe en
 * dernier.
 * @param {number[]} genres Genres du film choisi.
 * @param {CineMatchGallery} gallery La galerie.
 * @param {number} count Nombre voulu.
 * @return {number[]} Genres.
 */
function distinctiveGenres(
    genres: number[], gallery: CineMatchGallery, count = 2,
): number[] {
  const frequency = new Map<number, number>();
  for (const entry of gallery.entries) {
    for (const id of entry.film.genreIds) {
      frequency.set(id, (frequency.get(id) ?? 0) + 1);
    }
  }
  return genres
      .map((id, order) => ({id, order, n: frequency.get(id) ?? 0}))
      .sort((a, b) => a.n - b.n || a.order - b.order)
      .slice(0, count)
      .map((entry) => entry.id);
}

/**
 * Présélectionne les lignes qui méritent une fiche complète : chaque source
 * a sa place, et dans chaque source passent d'abord les films qui partagent
 * les genres du film choisi, puis les plus connus.
 * @param {DiscoverRow[]} rows Lignes servables.
 * @param {Map<number, string>} sources Source de chaque ligne.
 * @param {?fiche.Fiche} anchor Le film choisi.
 * @param {number} max Lignes gardées.
 * @param {?function(number): number} likeness L'histoire partagée avec la
 *   série choisie, si elle a une fiche.
 * @return {DiscoverRow[]} Lignes à enrichir.
 */
function preselectPickRows(
    rows: DiscoverRow[],
    sources: Map<number, string>,
    anchor: fiche.Fiche | null,
    max: number,
    likeness: ((id: number) => number) | null = null,
): DiscoverRow[] {
  const votes = rows.map((row) => row.vote_count ?? 0).sort((a, b) => a - b);
  const votePercentile = (count: number): number => {
    if (votes.length <= 1) return 0.5;
    let below = 0;
    while (below < votes.length && votes[below] < count) below++;
    return below / (votes.length - 1);
  };
  const value = (row: DiscoverRow): number =>
    (anchor ? 2 * genreOverlap(row.genre_ids ?? [], anchor.genres) : 0) +
    0.5 * votePercentile(row.vote_count ?? 0) +
    (likeness ? likeness(row.id) : 0);
  const ranked = rows
      .map((row) => ({row, value: value(row),
        source: sources.get(row.id) ?? 'catalogue'}))
      .sort((a, b) => b.value - a.value || a.row.id - b.row.id);
  // Chaque source a sa place ; ce qui reste se remplit par le classement.
  const taken = new Set<number>();
  const out: DiscoverRow[] = [];
  const used = new Map<string, number>();
  for (const entry of ranked) {
    if (out.length >= max) break;
    const quota = PICK_SOURCE_QUOTAS[entry.source] ?? 0;
    const count = used.get(entry.source) ?? 0;
    if (count >= quota) continue;
    used.set(entry.source, count + 1);
    taken.add(entry.row.id);
    out.push(entry.row);
  }
  for (const entry of ranked) {
    if (out.length >= max) break;
    if (!taken.has(entry.row.id)) out.push(entry.row);
  }
  return out;
}

/**
 * Les candidats du style choisi, quand la personne n'a choisi que lui. Sans
 * film de départ, rien d'autre ne dit ce qu'elle veut : « Rire » rendait
 * surtout des drames. Avec un film de départ, c'est lui qui parle. Le
 * filtre est levé s'il ne laisse pas de quoi choisir.
 * @param {Array} items Les candidats.
 * @param {Function} genresOf Les genres d'un candidat, null si on ne les
 *   connaît pas encore : il est alors gardé.
 * @param {boolean} anchored Vrai si un film de départ est choisi.
 * @param {?fiche.StyleKey} style Le style choisi.
 * @return {Array} Les candidats du style, ou tous.
 */
function keepStyle<T>(
    items: T[], genresOf: (item: T) => number[] | null,
    anchored: boolean, style: fiche.StyleKey | null,
): T[] {
  if (anchored || style === null) return items;
  const kept = items.filter((item) => {
    const genres = genresOf(item);
    return genres === null || fiche.inStyle(genres, style);
  });
  return kept.length >= STYLE_MIN_CANDIDATES ? kept : items;
}

/**
 * Note la source d'une ligne, en gardant la plus forte si elle en a deux.
 * @param {Map<number, DiscoverRow>} rows Lignes déjà retenues.
 * @param {Map<number, string>} sources Leur source.
 * @param {DiscoverRow} row La ligne.
 * @param {string} source Sa source.
 */
function takePickRow(
    rows: Map<number, DiscoverRow>,
    sources: Map<number, string>,
    row: DiscoverRow,
    source: string,
): void {
  if (!rows.has(row.id)) rows.set(row.id, row);
  const previous = sources.get(row.id);
  if (previous === undefined ||
      (PICK_SOURCE_WEIGHTS[source] ?? 0) >
        (PICK_SOURCE_WEIGHTS[previous] ?? 0)) {
    sources.set(row.id, source);
  }
}

/**
 * Les candidats d'une soirée de films : le catalogue habituel, et autour du
 * film choisi ce que TMDB recommande et juge similaire, les films qui
 * partagent ses mots-clés les plus rares, ceux de son réalisateur ; les
 * films connus du style ; la watchlist. Sans film choisi, le voisinage des
 * coups de cœur récents. Avec un second film, ce que TMDB recommande autour
 * de lui et les films de son réalisateur.
 *
 * Un candidat présent sur la carte y lit ce que le classement demande :
 * quatre-vingts fiches demandées à TMDB d'un coup en laissaient une quinzaine
 * en route, abandonnées parce qu'elles tardaient (mesuré en production en
 * décembre 2026). Seuls les finalistes passent encore par TMDB
 * (`settleFilmPicks`). « En famille » garde l'ancien chemin : la carte ne
 * connaît pas les classifications d'âge.
 * @param {CineMatchSetup} setup La soirée.
 * @param {?fiche.Fiche} anchor Le film choisi.
 * @param {?fiche.Fiche} second Le second film, s'il y en a un.
 * @param {?fiche.StyleKey} style Le style choisi.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {?CarteRuntime} rt La carte, si elle sert cette soirée.
 * @return {Promise<FilmPickPool>} Les candidats, prêts à classer.
 */
async function buildFilmPickPool(
    setup: CineMatchSetup,
    anchor: fiche.Fiche | null,
    second: fiche.Fiche | null,
    style: fiche.StyleKey | null,
    relaxed: boolean,
    ctx: TMDBContext,
    rt: CarteRuntime | null,
): Promise<FilmPickPool> {
  const {situation, gallery} = setup;
  const base = cineMatchDiscoverParams(situation, relaxed);
  const requests: {source: string; path: string;
    query: Record<string, string>}[] = [];
  if (anchor) {
    const at = `/movie/${anchor.id}`;
    requests.push({source: 'anchor', path: `${at}/recommendations`,
      query: {page: '1'}});
    requests.push({source: 'anchor', path: `${at}/recommendations`,
      query: {page: '2'}});
    requests.push({source: 'anchor', path: `${at}/similar`,
      query: {page: '1'}});
    const keywords = fiche.anchorKeywords(anchor, null);
    if (keywords.length > 0) {
      requests.push({source: 'keywords', path: '/discover/movie', query: {
        ...base, with_keywords: keywords.join('|'),
        sort_by: 'vote_count.desc', page: '1',
      }});
    }
    const makers = anchor.makers.slice(0, 2);
    if (makers.length > 0) {
      requests.push({source: 'crew', path: '/discover/movie', query: {
        ...base, with_crew: makers.join('|'),
        sort_by: 'vote_count.desc', page: '1',
      }});
    }
    // Les films qui ont les mêmes genres, ensemble : c'est là que se
    // trouvent les voisins que ni les recommandations de TMDB ni le
    // réalisateur ne ramènent. Les deux genres les moins courants de la
    // galerie : « Aventure et Science-fiction » pour Interstellar, et non
    // « Aventure et Drame », ses deux premiers genres TMDB.
    const genres = distinctiveGenres(anchor.genres, gallery);
    if (genres.length > 0) {
      for (const page of ['1', '2']) {
        requests.push({source: 'genre', path: '/discover/movie', query: {
          ...base, with_genres: genres.join(','),
          sort_by: 'vote_count.desc', page,
        }});
      }
    }
    if (second) {
      requests.push({source: 'second',
        path: `/movie/${second.id}/recommendations`, query: {page: '1'}});
      if (second.makers.length > 0) {
        requests.push({source: 'second', path: '/discover/movie', query: {
          ...base, with_crew: String(second.makers[0]),
          sort_by: 'vote_count.desc', page: '1',
        }});
      }
    }
  } else {
    const loved = gallery.entries
        .filter((entry) => entry.lovedAtMillis !== null)
        .sort((a, b) => (b.lovedAtMillis ?? 0) - (a.lovedAtMillis ?? 0))
        .slice(0, PICKS_TASTE_SEEDS);
    for (const entry of loved) {
      requests.push({source: 'taste',
        path: `/movie/${entry.film.id}/recommendations`, query: {page: '1'}});
    }
  }
  if (style) {
    requests.push({source: 'style', path: '/discover/movie', query: {
      ...base, with_genres: fiche.styleGenres(style).join('|'),
      sort_by: 'vote_count.desc', page: '1',
    }});
  }

  const [catalogue, settled] = await Promise.all([
    fetchCineMatchCatalogue(situation, relaxed, ctx),
    Promise.allSettled(requests.map((r) => tmdbGET(r.path, r.query, ctx))),
  ]);
  const excluded = new Set(setup.extraExcludedIds ?? []);
  const keepListed = (row: DiscoverRow): boolean =>
    typeof row.id === 'number' && row.id !== anchor?.id &&
    row.id !== second?.id &&
    !gallery.seenIds.has(row.id) && !excluded.has(row.id) &&
    !(situation.company === 'family' &&
      (row.genre_ids ?? []).includes(GENRE_HORROR));
  // Le plancher de votes du catalogue vaut pour toutes les sources : les
  // recommandations de TMDB ramenaient sans lui des téléfilms que personne
  // n'a vus (« Monster High » parmi les films proches du Voyage de Chihiro).
  const keep = (row: DiscoverRow): boolean => keepListed(row) &&
    (row.vote_count ?? 0) >= CINEMATCH_VOTE_FLOOR;

  const rows = new Map<number, DiscoverRow>();
  const sources = new Map<number, string>();
  for (const row of catalogue) {
    if (keep(row)) takePickRow(rows, sources, row, 'catalogue');
  }
  settled.forEach((result, index) => {
    for (const row of rowsFrom(result, 'results')) {
      if (keep(row)) takePickRow(rows, sources, row, requests[index].source);
    }
  });
  for (const row of setup.watchlistRows.slice(0, CINEMATCH_WATCHLIST_MAX)) {
    if (keepListed(row)) takePickRow(rows, sources, row, 'watchlist');
  }

  const servable = keepStyle(engine.freshFirst(await servableRows(
      getAdmin().firestore(), [...rows.values()], ctx),
  setup.exposure, setup.now, PICKS_ENRICH_MAX / 2),
  (row) => row.genre_ids ?? null, anchor !== null, style);
  const shortlist =
    preselectPickRows(servable, sources, anchor, PICKS_ENRICH_MAX);
  const onCarte = new Map<number, number>();
  if (rt && situation.company !== 'family') {
    for (const {id} of shortlist) {
      const index = rt.carte.index.get(id);
      if (index !== undefined) onCarte.set(id, index);
    }
  }
  const enriched = new Map((await enrichRows(
      shortlist.filter((row) => !onCarte.has(row.id)), ctx))
      .map((candidate) => [candidate.id, candidate]));

  const films: engine.EngineFilm[] = [];
  const fiches = new Map<number, fiche.Fiche>();
  for (const row of shortlist) {
    const index = onCarte.get(row.id);
    const candidate = enriched.get(row.id);
    const listed = setup.watchlistIds.has(row.id);
    if (rt && index !== undefined) {
      const film = rt.carte.films[index];
      const sheet = rt.fiches[index];
      // Les votes de la liste sont du jour, ceux de la carte du lundi.
      const voteCount = row.vote_count || sheet.voteCount;
      fiches.set(row.id, {
        ...sheet, voteCount, voteAverage: row.vote_average || sheet.voteAverage,
      });
      films.push({
        id: row.id,
        genreIds: row.genre_ids ?? film.genres,
        year: yearOf(row.release_date) ?? film.year,
        voteCount,
        runtime: film.runtime,
        providerIds: film.providers,
        listed,
        certification: null,
      });
    } else if (candidate?.fiche) {
      fiches.set(row.id, candidate.fiche);
      films.push({
        id: row.id,
        genreIds: candidate.genre_ids ?? [],
        year: yearOf(candidate.release_date),
        voteCount: candidate.vote_count ?? null,
        runtime: candidate.runtimeMinutes,
        providerIds: candidate.providerIds,
        rentable: isRentable(candidate),
        listed,
        certification: candidate.certification ?? null,
      });
    }
  }
  return {films, fiches, sources, enriched,
    rows: new Map(shortlist.map((row) => [row.id, row]))};
}

/**
 * Vrai si on peut louer ce film ce soir.
 * @param {EnrichedCandidate} candidate La fiche du jour.
 * @return {boolean} Vrai s'il se loue quelque part.
 */
function isRentable(candidate: EnrichedCandidate): boolean {
  return (candidate.rentOffers?.length ?? 0) > 0;
}

/** Les finalistes lus en plus du compte : de quoi départager les moteurs. */
const PICKS_FINALISTS_SPARE = 4;
/** Les classements refaits, au plus, quand un finaliste ne tient pas. */
const PICKS_SETTLE_ROUNDS = 3;
/**
 * Avec la location, on ne sait qu'à la fiche du jour si un film se loue :
 * les productions des plateformes ne se louent pas, et il faut plus de tours
 * pour les remplacer.
 */
const RENT_SETTLE_ROUNDS = 5;
/**
 * Le délai des finalistes, qu'on attend tous : une fiche en retard écartait
 * l'un des meilleurs films. Ils ne sont qu'une dizaine ; passé deux
 * secondes, on continue sans ceux qui manquent.
 */
const FINALISTS_PATIENCE = {ms: 2000, share: 1};

/**
 * Classe un vivier, puis lit chez TMDB la fiche du jour des finalistes : leur
 * bande-annonce, et les plateformes où ils sont vraiment ce soir. La carte
 * date du lundi : un film parti d'une plateforme depuis, ou dont TMDB a
 * corrigé la durée, est reclassé avec sa fiche du jour. Un film dont la
 * fiche ne vient pas quitte le vivier.
 * @param {FilmPickPool} pool Les candidats, corrigés sur place.
 * @param {number} count Nombre voulu.
 * @param {Function} rank Le classement du vivier.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {boolean} includeRent La soirée accepte les films à louer.
 * @return {Promise<Object>} Le dernier classement.
 */
async function settleFilmPicks<R extends {
  picks: fiche.RankedPick[]; ranked: fiche.RankedPick[];
}>(
    pool: FilmPickPool, count: number, rank: () => R, ctx: TMDBContext,
    includeRent = false,
): Promise<R> {
  let result = rank();
  const rounds = includeRent ? RENT_SETTLE_ROUNDS : PICKS_SETTLE_ROUNDS;
  for (let round = 0; round < rounds; round++) {
    const finalists = [...new Set([...result.picks, ...result.ranked]
        .map((pick) => pick.fiche.id))]
        .slice(0, count + PICKS_FINALISTS_SPARE);
    const missing = finalists.filter((id) => !pool.enriched.has(id));
    if (missing.length === 0) break;
    const found = await enrichRows(missing
        .map((id) => pool.rows.get(id))
        .filter((row): row is DiscoverRow => row !== undefined), ctx,
    FINALISTS_PATIENCE);
    for (const candidate of found) pool.enriched.set(candidate.id, candidate);
    const asked = new Set(missing);
    let moved = false;
    pool.films = pool.films.flatMap((film) => {
      if (!asked.has(film.id)) return [film];
      const candidate = pool.enriched.get(film.id);
      if (!candidate) {
        moved = true;
        return [];
      }
      // La carte ne retient que les plateformes de l'app : une offre en plus
      // ne change rien au classement, une offre en moins peut le changer.
      if (film.providerIds.some((id) => !candidate.providerIds.includes(id)) ||
        film.runtime !== candidate.runtimeMinutes ||
        (includeRent && !isRentable(candidate))) {
        moved = true;
      }
      return [{...film, providerIds: candidate.providerIds,
        rentable: isRentable(candidate), runtime: candidate.runtimeMinutes}];
    });
    if (!moved) break;
    result = rank();
  }
  return result;
}

/**
 * La table des séries. Une panne la rend absente : la soirée continue sans.
 * @param {Firestore} db Firestore.
 * @return {Promise<?seriesTable.SeriesTable>} La table, ou null.
 */
function loadSeriesTable(
    db: Firestore,
): Promise<seriesTable.SeriesTable | null> {
  return seriesTable.loadSeriesTable(db).catch((error) => {
    logger.error('loadSeriesTable failed', {error});
    return null;
  });
}

/**
 * La ressemblance apprise aux séries choisies (`cinematch/series-table.ts`).
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches des séries.
 * @param {?seriesTable.SeriesTable} table La table des séries.
 * @param {PicksRequest} request La série de départ et la seconde.
 * @return {?function(number): number} La ressemblance, ou null si une série
 *   choisie manque à la table ou n'a pas de fiche.
 */
function seriesLikenessTo(
    pack: Map<number, facettes.FilmFiche> | null,
    table: seriesTable.SeriesTable | null, request: PicksRequest,
): ((id: number) => number) | null {
  if (!pack || !table || request.anchorId === null) return null;
  const first = table.likenessTo(request.anchorId, pack);
  if (!first || request.secondId === null) return first;
  const second = table.likenessTo(request.secondId, pack);
  return second && ((id) => fiche.pairSimilarity(first(id), second(id)));
}

/**
 * La ressemblance d'une série aux coups de cœur : la moyenne des trois plus
 * proches.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches des séries.
 * @param {?seriesTable.SeriesTable} table La table des séries.
 * @param {number[]} lovedIds Les coups de cœur, série choisie à part.
 * @return {?function(number): number} La ressemblance, ou null si aucun coup
 *   de cœur n'est connu.
 */
function lovedSeriesLikeness(
    pack: Map<number, facettes.FilmFiche> | null,
    table: seriesTable.SeriesTable | null, lovedIds: number[],
): ((id: number) => number) | null {
  if (!pack || !table) return null;
  const hearts = lovedIds.map((id) => table.likenessTo(id, pack))
      .filter((heart): heart is (id: number) => number => heart !== null);
  if (hearts.length === 0) return null;
  return (id) => {
    const near = hearts.map((heart) => heart(id)).sort((a, b) => b - a)
        .slice(0, SERIES_LOVED_NEIGHBORS);
    return near.reduce((sum, value) => sum + value, 0) / near.length;
  };
}

/**
 * « Plus léger » ou « Plus sombre » d'après les fiches des séries : de
 * combien l'une va dans le sens demandé. Les genres de TMDB n'y tenaient la
 * promesse « plus léger » qu'une fois sur deux.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches des séries.
 * @param {PicksRequest} request La série choisie et la retouche.
 * @return {?function(number): number} L'écart, ou null si la retouche ne
 *   parle pas du ton ou si la série choisie n'a pas de fiche.
 */
function seriesToneGap(
    pack: Map<number, facettes.FilmFiche> | null, request: PicksRequest,
): ((id: number) => number) | null {
  const {anchorId, tweak} = request;
  const anchor = anchorId === null ? null : pack?.get(anchorId);
  if (!anchor || (tweak !== 'lighter' && tweak !== 'darker')) return null;
  const sign = tweak === 'darker' ? 1 : -1;
  const from = gravityOf(anchor);
  return (id) => {
    const other = pack?.get(id);
    return other ? sign * (gravityOf(other) - from) : -Infinity;
  };
}

/** Les séries fichées, vues depuis la série choisie. */
interface SeriesStory {
  /** Les plus proches, la meilleure d'abord. */
  nearest: number[];
  /** La ressemblance à la série choisie. */
  likeness: (id: number) => number;
}

/**
 * Les séries fichées les plus proches de la série choisie. Sans série de
 * départ, rien : partir des coups de cœur n'en retrouvait pas un de plus
 * (`scripts/carte/series-check.mjs`, 13 décembre 2026).
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches des séries.
 * @param {?function(number): number} likeness La ressemblance à la série
 *   choisie, ou null sans fiche.
 * @return {?SeriesStory} Les proches, ou null.
 */
function seriesStoryOf(
    pack: Map<number, facettes.FilmFiche> | null,
    likeness: ((id: number) => number) | null,
): SeriesStory | null {
  if (!pack || !likeness) return null;
  const nearest = [...pack.keys()]
      .map((id) => ({id, value: likeness(id)}))
      .sort((a, b) => b.value - a.value || a.id - b.id)
      .map((entry) => entry.id);
  return {nearest, likeness};
}

/**
 * Les candidats d'une soirée de séries : même principe que pour les films,
 * sur `/discover/tv` et les fiches `tvMeta`.
 * @param {Firestore} db Firestore, pour le cache des fiches.
 * @param {CineMatchSetup} setup La soirée.
 * @param {?fiche.Fiche} anchor La série choisie.
 * @param {?fiche.Fiche} second La seconde série, s'il y en a une.
 * @param {?fiche.StyleKey} style Le style choisi.
 * @param {boolean} relaxed Aller chercher hors durée et plateformes.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {?SeriesStory} story Les séries fichées proches de la série
 *   choisie ; null sans fiches.
 * @return {Promise<PickPool<TvMeta>>} Candidats enrichis.
 */
async function buildSeriesPickPool(
    db: Firestore,
    setup: CineMatchSetup,
    anchor: fiche.Fiche | null,
    second: fiche.Fiche | null,
    style: fiche.StyleKey | null,
    relaxed: boolean,
    ctx: TMDBContext,
    story: SeriesStory | null,
): Promise<PickPool<TvMeta>> {
  const {situation, gallery} = setup;
  const base = seriesDiscoverParams(situation, relaxed);
  const requests: {source: string; path: string;
    query: Record<string, string>}[] = [];
  if (anchor) {
    const at = `/tv/${anchor.id}`;
    requests.push({source: 'anchor', path: `${at}/recommendations`,
      query: {page: '1'}});
    requests.push({source: 'anchor', path: `${at}/similar`,
      query: {page: '1'}});
    const keywords = fiche.anchorKeywords(anchor, null);
    if (keywords.length > 0) {
      requests.push({source: 'keywords', path: '/discover/tv', query: {
        ...base, with_keywords: keywords.join('|'),
        sort_by: 'vote_count.desc', page: '1',
      }});
    }
    const genres = Array.from(new Set(
        distinctiveGenres(anchor.genres, gallery, 3)
            .map((id) => FILM_TO_TV_GENRES[id] ?? id)
            .filter((id) => TV_DISCOVER_GENRES.has(id)))).slice(0, 2);
    if (genres.length > 0) {
      requests.push({source: 'genre', path: '/discover/tv', query: {
        ...base, with_genres: genres.join(','),
        sort_by: 'vote_count.desc', page: '1',
      }});
    }
    if (second) {
      requests.push({source: 'second',
        path: `/tv/${second.id}/recommendations`, query: {page: '1'}});
    }
  } else {
    const loved = gallery.entries
        .filter((entry) => entry.film.loved)
        .sort((a, b) => (b.lovedAtMillis ?? 0) - (a.lovedAtMillis ?? 0))
        .slice(0, PICKS_TASTE_SEEDS);
    for (const entry of loved) {
      requests.push({source: 'taste',
        path: `/tv/${entry.film.id}/recommendations`, query: {page: '1'}});
    }
  }
  const styleTv = style ? tvGenresOfStyle(style) : [];
  if (styleTv.length > 0) {
    requests.push({source: 'style', path: '/discover/tv', query: {
      ...base, with_genres: styleTv.join('|'),
      sort_by: 'vote_count.desc', page: '1',
    }});
  }

  const [catalogue, settled, offered] = await Promise.all([
    fetchSeriesCatalogue(situation, relaxed, ctx),
    Promise.allSettled(requests.map((r) => tmdbGET(r.path, r.query, ctx))),
    story ? seriesOffers.loadOffered(db, ctx.region,
        relaxed ? [] : situation.platformIds.map(Number))
        .catch((error) => {
          logger.warn('loadOffered failed', {error});
          return null;
        }) : null,
  ]);
  const excluded = new Set(setup.extraExcludedIds ?? []);
  const keep = (row: DiscoverRow): boolean =>
    row.id !== anchor?.id && row.id !== second?.id &&
    !gallery.seenIds.has(row.id) &&
    !excluded.has(row.id) &&
    (row.vote_count ?? 0) >= SERIES_CINEMATCH_VOTE_FLOOR &&
    !(row.genre_ids ?? []).some((id) => TV_EXCLUDED_GENRES.includes(id));

  const rows = new Map<number, DiscoverRow>();
  const sources = new Map<number, string>();
  for (const row of catalogue) {
    if (keep(row)) takePickRow(rows, sources, row, 'catalogue');
  }
  settled.forEach((result, index) => {
    for (const raw of rowsFrom(result, 'results')) {
      const row = seriesRowFrom(raw as unknown as Record<string, unknown>);
      if (row && keep(row)) {
        takePickRow(rows, sources, row, requests[index].source);
      }
    }
  });
  for (const id of setup.watchlistIds) {
    if (gallery.seenIds.has(id) || excluded.has(id)) continue;
    if (!rows.has(id)) rows.set(id, {id, media_type: 'tv'});
    takePickRow(rows, sources, rows.get(id) as DiscoverRow, 'watchlist');
  }

  const rested = (id: number): boolean =>
    !engine.isResting(setup.exposure.get(id), setup.now);
  // Les séries qui racontent la même histoire, que TMDB les rapproche ou
  // non : sans elles, une parenté que ses recommandations ignorent n'avait
  // aucune chance d'être proposée. On passe d'abord celles qui ne sont pas
  // sur les plateformes de la personne : les trente places leur étaient
  // données, puis le filtre n'en laissait qu'une dizaine sur Netflix seul.
  // Sans relevé des offres, les 80 plus proches, comme avant.
  const told: DiscoverRow[] = [];
  const nearest = offered ?
    (story?.nearest ?? []).filter((id) => offered.has(id)) :
    (story?.nearest ?? []).slice(0, SERIES_STORY_UNSORTED);
  for (const id of nearest) {
    if (told.length >= SERIES_STORY_PLACES) break;
    if (id === anchor?.id || id === second?.id || excluded.has(id) ||
        gallery.seenIds.has(id) || !rested(id)) continue;
    told.push(rows.get(id) ?? {id, media_type: 'tv'});
    if (!rows.has(id)) sources.set(id, 'story');
  }
  const toldIds = new Set(told.map((row) => row.id));
  const shortlist = [...told, ...preselectPickRows(
      keepStyle(engine.freshFirst(
          [...rows.values()].filter((row) => !toldIds.has(row.id)),
          setup.exposure, setup.now, SERIES_PICKS_ENRICH_MAX / 2),
      (row) => row.genre_ids ?? null, anchor !== null, style),
      sources, anchor, SERIES_PICKS_ENRICH_MAX - told.length,
      story?.likeness ?? null)];
  const stored = await loadTvMeta(
      db, shortlist.map((row) => row.id), ctx, shortlist.length);
  const metas = situation.platformIds.length === 0 &&
    ctx.region === DEFAULT_REGION ? stored :
    await withCurrentOffers(stored, ctx);

  const films: engine.EngineFilm[] = [];
  const fiches = new Map<number, fiche.Fiche>();
  const enriched = new Map<number, TvMeta>();
  for (const row of shortlist) {
    const meta = metas.get(row.id);
    if (!meta || !isKeptSeries(meta) || !meta.fiche) continue;
    // Une fiche écrite ne dit ni les votes ni où voir la série : sans ce
    // contrôle, Dix pour cent menait à des séries russes jamais sorties en
    // France (13 décembre 2026).
    if (toldIds.has(row.id) &&
        (meta.voteCount < SERIES_CINEMATCH_VOTE_FLOOR ||
        meta.providerIds.length === 0)) {
      continue;
    }
    enriched.set(row.id, meta);
    fiches.set(row.id, meta.fiche);
    films.push(engineSeriesFrom(meta, setup.watchlistIds.has(row.id)));
  }
  // Une série de « À voir » arrive sans ses genres : on les connaît ici.
  return {films: keepStyle(films, (film) => film.genreIds, anchor !== null,
      style), fiches, sources, enriched};
}

/**
 * Classe et compose les cinq à partir d'un ensemble de candidats.
 * @param {PickPool} pool Les candidats.
 * @param {CineMatchSetup} setup La soirée.
 * @param {?fiche.Fiche} anchor Le film choisi.
 * @param {fiche.Fiche[]} loved Les coups de cœur.
 * @param {fiche.Fiche[]} reference La galerie, où se mesure la rareté.
 * @param {number} count Nombre de films voulus.
 * @param {fiche.RefineOptions} refine Second film et retouche.
 * @param {?function(number): number} facetBonus Ce que la facette retenue
 *   ajoute à la note d'un film, à l'échelle de la carte.
 * @param {?LikeRequest} like La demande du mode `like`, ou null.
 * @param {Array<?number>} keptSagas Les sagas des films gardés.
 * @param {?function(number): number} likeness Ce que l'histoire partagée
 *   avec les films choisis ajoute à la note d'un film.
 * @return {Object} Les films retenus et ce qui a été élargi.
 */
function rankPickPool<E>(
    pool: PickPool<E>,
    setup: CineMatchSetup,
    anchor: fiche.Fiche | null,
    loved: fiche.Fiche[],
    reference: fiche.Fiche[],
    count: number,
    refine: fiche.RefineOptions,
    facetBonus: ((id: number) => number) | null = null,
    like: LikeRequest | null = null,
    keptSagas: (number | null)[] = [],
    likeness: ((id: number) => number) | null = null,
): {
  picks: fiche.RankedPick[];
  ranked: fiche.RankedPick[];
  widened: engine.Widening | null;
} {
  const excludedIds = new Set(setup.gallery.seenIds);
  for (const id of setup.extraExcludedIds ?? []) excludedIds.add(id);
  const filtered = engine.applyFilters(pool.films, {
    situation: setup.situation,
    excludedIds,
    exposure: setup.exposure,
    now: setup.now,
    avoid: setup.avoid ?? null,
  });
  const isSeries = setup.situation.kind === 'series';
  const engagement = setup.situation.engagement ?? 'any';
  // Le remake d'un film vu n'apprend rien à personne : même histoire, autre
  // langue. On le reconnaît à l'œuvre d'origine qu'il crédite.
  const seenMakers = new Set<number>();
  for (const sheet of [...reference, ...loved]) {
    for (const id of sheet.makers) seenMakers.add(id);
  }
  const candidates: fiche.PickCandidate[] = [];
  for (const film of filtered.eligible) {
    const sheet = pool.fiches.get(film.id);
    if (!sheet || fiche.isRemakeOfSeen(sheet, seenMakers)) continue;
    // Un épisode spécial ou un court métrage n'est pas un film de soirée
    // (« Doctor Who : Douce nuit » parmi les films proches d'Interstellar).
    if (!isSeries && film.runtime !== null &&
        film.runtime < PICK_MIN_FEATURE_MINUTES) continue;
    let shift = -engine.exposurePenalty(
        setup.exposure.get(film.id), setup.now);
    if (filtered.widened && filtered.conforming.has(film.id)) {
      shift += PICK_CONFORMING_BONUS;
    }
    if (isSeries) {
      shift += engine.engagementFit(film, engagement) +
        engine.statusTerm(film, engagement);
    }
    if (facetBonus) {
      shift += facettes.DEFAULT_FACET_PARAMS.ficheScale * facetBonus(film.id);
    }
    if (likeness) {
      shift += (like ? 1 : PICK_LIKENESS_SHARE) * likeness(film.id);
    }
    candidates.push({fiche: sheet, listed: film.listed, shift});
  }
  // La rareté se mesure sur la galerie et le catalogue général, jamais sur
  // les films réunis autour du film choisi (voir `fiche.Rarity`).
  const neutral = [...pool.fiches.values()].filter((sheet) =>
    pool.sources.get(sheet.id) === 'catalogue');
  const comparer = new fiche.FicheComparer(
      fiche.buildRarity([...reference, ...neutral]));
  // Un film mal reçu ne fait pas la soirée, même s'il ressemble : on
  // l'écarte, sauf si l'écarter ne laisse plus de quoi choisir.
  const received = candidates.filter((c) =>
    fiche.receptionOf(c.fiche) >= PICK_MIN_RECEPTION);
  const usable = received.length >= count * 2 ? received : candidates;
  // « Comme Heat, mais plus récent » : chacun des cinq doit l'être, tant
  // qu'il en reste de quoi choisir. Sinon la retouche ne fait que décaler
  // la note (voir `fiche.keepsTweak`).
  const tweak = refine.tweak ?? null;
  const tweaked = anchor && tweak ? usable.filter((c) =>
    refine.toneGap ? refine.toneGap(c.fiche.id) >= TONE_MIN_GAP :
      fiche.keepsTweak(c.fiche, anchor, tweak)) : usable;
  // Trois de plus que le nombre voulu suffisent : exiger le double laissait
  // « Plus sombre » sans effet sur le Voyage de Chihiro (neuf films sombres
  // parmi soixante-dix-sept).
  const scored = fiche.rankPicks(
      tweaked.length >= count + 3 ? tweaked : usable,
      anchor, loved, comparer, {...refine, like: like !== null});
  const ranked = like ? onePerSaga(scored, keptSagas) : scored;
  return {
    picks: fiche.composePicks(ranked, comparer, count, anchor === null),
    ranked,
    widened: filtered.widened,
  };
}

/**
 * Un seul film par saga dans un classement : le mieux placé.
 * @param {fiche.RankedPick[]} ranked Le classement.
 * @param {Array<?number>} taken Les sagas déjà proposées.
 * @return {fiche.RankedPick[]} Le classement sans les autres opus.
 */
function onePerSaga(
    ranked: fiche.RankedPick[], taken: (number | null)[],
): fiche.RankedPick[] {
  const sagas = new Set(taken);
  return ranked.filter(({fiche: sheet}) => {
    if (sheet.collection === null) return true;
    if (sagas.has(sheet.collection)) return false;
    sagas.add(sheet.collection);
    return true;
  });
}

/**
 * Les cinq d'une soirée de films. Si la durée ou les plateformes laissent
 * trop peu de films, un second passage va chercher plus large.
 * @param {Firestore} db Firestore.
 * @param {CineMatchSetup} setup La soirée.
 * @param {PicksRequest} request Film choisi, style, nombre voulu.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @param {?CarteRuntime} rt La carte, si elle sert cette soirée.
 * @return {Promise<PicksResult<EnrichedCandidate>>} Les films retenus.
 */
async function runFilmPicks(
    db: Firestore,
    setup: CineMatchSetup,
    request: PicksRequest,
    ctx: TMDBContext,
    rt: CarteRuntime | null,
): Promise<PicksResult<EnrichedCandidate>> {
  const entries = setup.gallery.entries;
  const lovedIds = entries
      .filter((entry) => entry.lovedAtMillis !== null)
      .map((entry) => entry.film.id);
  // Toute la galerie : les coups de cœur pour le goût, et l'ensemble pour
  // mesurer la rareté. Les coups de cœur passent en premier quand il faut
  // payer des fiches ; les autres films comptent par leurs genres en
  // attendant la leur.
  const galleryIds = [...lovedIds, ...entries
      .map((entry) => entry.film.id)
      .filter((id) => !lovedIds.includes(id))];
  const chosenIds = [request.anchorId, request.secondId]
      .filter((id): id is number => id !== null);
  // Le vivier ne dépend que des films choisis : il se prépare pendant que
  // les fiches de la galerie se lisent.
  const [gallerySheets, {anchor, second, firstPool}] = await Promise.all([
    loadMovieFiches(db, galleryIds, ctx, PICKS_LOVED_FETCH),
    loadMovieFiches(db, chosenIds, ctx, 2).then(async (sheets) => {
      const anchor = request.anchorId ?
        sheets.get(request.anchorId) ?? null : null;
      const second = anchor && request.secondId ?
        sheets.get(request.secondId) ?? null : null;
      return {anchor, second, firstPool: await buildFilmPickPool(
          setup, anchor, second, request.style, false, ctx, rt)};
    }),
  ]);
  const refine = {second, tweak: request.tweak};
  const loved = lovedIds
      .map((id) => gallerySheets.get(id))
      .filter((sheet): sheet is fiche.Fiche =>
        sheet !== undefined && sheet.id !== anchor?.id &&
        sheet.id !== second?.id);
  const reference = entries.map((entry) =>
    gallerySheets.get(entry.film.id) ?? fiche.thinFiche({
      id: entry.film.id, genreIds: entry.film.genreIds,
      releaseDate: entry.releaseDate,
    }));

  const constrained = setup.situation.duration !== 'any' ||
    filtersPlace(setup.situation);
  let pool = firstPool;
  const facetBonus = request.facetBonus ?? null;
  const like = request.like ?? null;
  const keptSagas = like && like.keepIds.length > 0 ?
    [...(await loadMovieFiches(db, like.keepIds, ctx, like.keepIds.length))
        .values()].map((sheet) => sheet.collection) : [];
  const settle = (from: FilmPickPool) => settleFilmPicks(from, request.count,
      () => rankPickPool(from, setup, anchor, loved, reference,
          request.count, refine, facetBonus, like, keptSagas,
          request.likeness ?? null), ctx, setup.situation.includeRent);
  let ranked = await settle(pool);
  if (ranked.picks.length < Math.min(3, request.count) && constrained) {
    pool = await buildFilmPickPool(
        setup, anchor, second, request.style, true, ctx, rt);
    ranked = await settle(pool);
  }
  return {...ranked, anchor, sources: pool.sources, enriched: pool.enriched};
}

/**
 * Les cinq d'une soirée de séries.
 * @param {Firestore} db Firestore.
 * @param {CineMatchSetup} setup La soirée.
 * @param {PicksRequest} request Série choisie, style, nombre voulu.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<PicksResult<TvMeta>>} Les séries retenues.
 */
async function runSeriesPicks(
    db: Firestore,
    setup: CineMatchSetup,
    request: PicksRequest,
    ctx: TMDBContext,
): Promise<PicksResult<TvMeta>> {
  const [pack, table] = await Promise.all([
    loadSeriesFichePack(db).catch((error) => {
      logger.error('loadSeriesFichePack failed', {error});
      return null;
    }),
    loadSeriesTable(db),
  ]);
  // La ressemblance apprise, sinon celle des fiches seules. Sans paquet, ou
  // sans fiche pour la série choisie, la soirée se classe comme avant.
  const learned = seriesLikenessTo(pack, table, request);
  const alike = learned ?? ficheLikenessTo(pack, request);
  // Ce qu'on veut retrouver compte dans la ressemblance : elle choisit aussi
  // les candidates, et une série qui tient la réponse doit d'abord y entrer.
  const wanted = request.like?.facets ?? [];
  const likeness = alike && wanted.length > 0 ? (id: number): number =>
    alike(id) + (learned ? SERIES_LEARNED_WANTED_WEIGHT :
      SERIES_WANTED_WEIGHT) * Math.sqrt(wanted.length) *
      facettes.wantedShare(pack?.get(id) ?? null, wanted) : alike;
  const entries = setup.gallery.entries;
  const lovedIds = entries
      .filter((entry) => entry.film.loved)
      .map((entry) => entry.film.id);
  const sheets = await loadSeriesFiches(db, [
    ...(request.anchorId ? [request.anchorId] : []),
    ...(request.anchorId && request.secondId ? [request.secondId] : []),
    ...lovedIds,
    ...entries.map((entry) => entry.film.id)
        .filter((id) => !lovedIds.includes(id)),
  ], ctx, PICKS_LOVED_FETCH);
  const anchor = request.anchorId ?
    sheets.get(request.anchorId) ?? null : null;
  const second = anchor && request.secondId ?
    sheets.get(request.secondId) ?? null : null;
  const loved = lovedIds
      .map((id) => sheets.get(id))
      .filter((sheet): sheet is fiche.Fiche =>
        sheet !== undefined && sheet.id !== anchor?.id &&
        sheet.id !== second?.id);
  const reference = entries.map((entry) =>
    sheets.get(entry.film.id) ?? fiche.thinFiche({
      id: entry.film.id, genreIds: entry.film.genreIds,
      releaseDate: entry.releaseDate,
    }));

  const story = seriesStoryOf(pack, likeness);
  const refine: fiche.RefineOptions = {
    second, tweak: request.tweak,
    learned: learned && likeness ? {
      toAnchor: likeness,
      toLoved: lovedSeriesLikeness(pack, table, loved.map(({id}) => id)),
    } : null,
    toneGap: seriesToneGap(pack, request),
  };
  // La ressemblance apprise est déjà dans la note : elle ne la décale pas.
  const shifted = learned ? null : likeness;

  const constrained = setup.situation.duration !== 'any' ||
    filtersPlace(setup.situation);
  let pool = await buildSeriesPickPool(
      db, setup, anchor, second, request.style, false, ctx, story);
  const like = request.like ?? null;
  let ranked = rankPickPool(pool, setup, anchor, loved, reference,
      request.count, refine, null, like, [], shifted);
  if (ranked.picks.length < Math.min(3, request.count) && constrained) {
    pool = await buildSeriesPickPool(
        db, setup, anchor, second, request.style, true, ctx, story);
    ranked = rankPickPool(pool, setup, anchor, loved, reference,
        request.count, refine, null, like, [], shifted);
  }
  // Un second titre ou une retouche éloignent exprès : on n'en dit rien.
  const distant = learned && story && !request.secondId && !request.tweak &&
    !request.replaces ?
    await seriesDistance(db, setup, learned, story.nearest,
        ranked.picks.filter((pick) => pool.enriched.has(pick.fiche.id))
            .map((pick) => pick.fiche.id), wanted.length > 0 ?
          distance.SERIES_ANSWER_LIMITS : distance.SERIES_LIMITS, ctx) : null;
  return {...ranked, anchor, sources: pool.sources, enriched: pool.enriched,
    distant};
}

/**
 * Dit si les séries servies sont loin de la série choisie, et si une
 * recherche sur toutes les plateformes ferait mieux.
 * @param {Firestore} db Firestore.
 * @param {CineMatchSetup} setup La soirée.
 * @param {function(number): number} likeness La ressemblance à la série
 *   choisie, sans ce que la personne veut en retrouver.
 * @param {number[]} nearest Toutes les séries, la plus proche d'abord.
 * @param {number[]} servedIds Les séries servies.
 * @param {distance.Limits} limits Où commence la distance.
 * @param {TMDBContext} ctx Pays de la requête en cours.
 * @return {Promise<?distance.Distance>} La distance, ou null.
 */
async function seriesDistance(
    db: Firestore, setup: CineMatchSetup, likeness: (id: number) => number,
    nearest: number[], servedIds: number[], limits: distance.Limits,
    ctx: TMDBContext,
): Promise<distance.Distance | null> {
  const offered = filtersPlace(setup.situation) ?
    await seriesOffers.loadOffered(db, ctx.region, []).catch(() => null) :
    null;
  const excluded = new Set(setup.extraExcludedIds ?? []);
  return distance.distanceOf(servedIds.map(likeness),
      limits, offered && (() => nearest
          .filter((id) => offered.has(id) && !excluded.has(id) &&
            !setup.gallery.seenIds.has(id) &&
            !engine.isResting(setup.exposure.get(id), setup.now))
          .slice(0, servedIds.length).map(likeness)));
}

/**
 * La même chose pour les films de la carte.
 * @param {CarteRuntime} rt La carte.
 * @param {CineMatchSetup} setup La soirée.
 * @param {fiche.Fiche} anchor Le film choisi.
 * @param {Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {number[]} servedIds Les films servis.
 * @param {string[]} wanted Ce que la personne veut en retrouver.
 * @return {?distance.Distance} La distance, ou null.
 */
function filmDistance(
    rt: CarteRuntime, setup: CineMatchSetup, anchor: fiche.Fiche,
    pack: Map<number, facettes.FilmFiche>, servedIds: number[],
    wanted: string[],
): distance.Distance | null {
  const closeness = storyCloseness(rt, [anchor], pack);
  const likeness = wanted.length === 0 ? closeness :
    (row: number): number => closeness(row) + distance.ANSWER_CREDIT *
      facettes.wantedShare(pack.get(rt.carte.films[row].id) ?? null, wanted);
  const everywhere = (): number[] => carteCandidateRows(rt, {
    situation: {...setup.situation, platformIds: [], includeRent: false},
    excluded: new Set([...setup.gallery.seenIds, anchor.id,
      ...(setup.extraExcludedIds ?? [])]),
    exposure: setup.exposure, now: setup.now, anchor, tweak: null,
    seenMakers: carteSeenMakers(rt, setup.gallery.seenIds),
    count: servedIds.length,
  }).rows.map(likeness).sort((a, b) => b - a).slice(0, servedIds.length);
  return distance.distanceOf(
      servedIds.map((id) => rt.carte.index.get(id))
          .filter((row): row is number => row !== undefined).map(likeness),
      wanted.length > 0 ? distance.FILM_ANSWER_LIMITS : distance.FILM_LIMITS,
      filtersPlace(setup.situation) ? everywhere : null);
}

/**
 * Le bloc `films` d'une séance des cinq : rang, note, ce qui la fait, et
 * d'où vient le film. C'est ce qui permettra de régler les parts de la
 * note sur ce que les gens lancent et aiment.
 * @param {fiche.RankedPick[]} picks Films retenus, dans l'ordre.
 * @param {Map<number, string>} sources Source de chaque film.
 * @param {function(number): ?string} titleOf Titre d'un film.
 * @return {Object[]} Films, rang à partir de 1.
 */
function picksHistoryFilms(
    picks: fiche.RankedPick[],
    sources: Map<number, string>,
    titleOf: (id: number) => string | null,
): Record<string, unknown>[] {
  return picks.map((pick, index) => ({
    id: pick.fiche.id,
    title: titleOf(pick.fiche.id),
    rank: index + 1,
    score: pick.score,
    terms: pick.terms,
    source: sources.get(pick.fiche.id) ?? 'catalogue',
  }));
}

/**
 * Relit le bloc `replace` d'une demande des cinq : les films vus et les
 * films écartés, chacun à remplacer, et ceux qui restent.
 * @param {unknown} raw Bloc `replace` du corps de requête.
 * @return {CineMatchReplace | null} Le remplacement, ou `null`.
 */
function parsePicksReplace(raw: unknown): CineMatchReplace | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const seenIds = parseTmdbIdList(record.seenIds, 5);
  const refusedIds = parseTmdbIdList(record.refusedIds, 5)
      .filter((id) => !seenIds.includes(id));
  if (seenIds.length + refusedIds.length === 0) return null;
  const sessionId = typeof record.sessionId === 'string' &&
    /^[A-Za-z0-9]{1,64}$/.test(record.sessionId) ? record.sessionId : null;
  const rawReasons = typeof record.reasons === 'object' &&
    record.reasons !== null ? record.reasons as Record<string, unknown> : {};
  const reasons = new Map<number, RefusalReason>();
  for (const id of refusedIds) {
    const reason = refusalReasonOf(rawReasons[String(id)]);
    if (reason) reasons.set(id, reason);
  }
  return {
    sessionId,
    keepIds: parseTmdbIdList(record.keepIds, 5).filter((id) =>
      !seenIds.includes(id) && !refusedIds.includes(id)),
    seenIds,
    refusedIds,
    reasons,
  };
}

/**
 * Les cinq d'une soirée, à partir du film choisi (ou sans, « Peu importe »).
 *
 * L'app envoie la situation, le film choisi et le style ; elle reçoit cinq
 * films prêts à être montrés. Un remplacement (films vus ou écartés) ne
 * renvoie que les remplaçants, dans l'ordre, et complète la même séance.
 */
export const getCineMatchPicks = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60,
      ...CARTE_RUN},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const body = (req.body ?? {}) as Record<string, unknown>;
        const format = cineMatchFormatOf(body.format);
        const anchorRaw = Number(body.anchorId);
        const anchorId = Number.isInteger(anchorRaw) && anchorRaw > 0 ?
          anchorRaw : null;
        // « Un film comme Prisoners » : la ressemblance au film choisi, et
        // ce qu'on veut en retrouver (`facets`). Pas de style, de second film
        // ni de retouche : ce sont les questions que ce mode saute.
        const like = anchorId !== null && body.mode === 'like';
        const style = like ? null : fiche.styleKeyOf(body.style);
        // Le second film et la retouche n'ont de sens qu'avec un film choisi.
        const refines = anchorId !== null && !like;
        const secondRaw = Number(body.secondId);
        const secondId = refines && Number.isInteger(secondRaw) &&
          secondRaw > 0 && secondRaw !== anchorId ? secondRaw : null;
        const tweak = refines ? fiche.tweakKeyOf(body.tweak) : null;
        // La facette (« Tu veux retrouver quoi de Heat ? »), avec un film
        // choisi et sans second film : elle remplace son écran.
        // Une app d'avant janvier 2027 n'en envoie qu'une, dans `facet`.
        const several = facettes.facetKeysOf(body.facets);
        const single = facettes.facetKeyOf(body.facet);
        const guided = !refines || secondId !== null ? [] :
          several.length > 0 ? several : single !== null ? [single] : [];
        const facet = guided[0] ?? null;
        // « Un film comme… » en accepte plusieurs aussi. Une app d'avant le
        // 30 décembre 2026 n'en envoie pas.
        const facets = like ? several : guided;
        const situation = parseCineMatchSituation(body.situation);
        const replace = parsePicksReplace(body.replace);
        const request: PicksRequest = {
          anchorId,
          secondId,
          tweak,
          style,
          count: replace ?
            replace.seenIds.length + (replace.refusedIds?.length ?? 0) : 5,
          like: like ?
            {keepIds: replace?.keepIds ?? [], facets} : null,
          replaces: replace !== null,
        };
        const withReplace = (setup: CineMatchSetup): CineMatchSetup =>
          replace ? {
            ...setup,
            extraExcludedIds: [
              ...(setup.extraExcludedIds ?? []),
              ...replace.keepIds,
              ...replace.seenIds,
              ...(replace.refusedIds ?? []),
            ],
          } : setup;
        const answers = {
          situation, anchorId, secondId, tweak, style, facet, engine: 'fiche',
          ...(like ? {mode: 'like', facets} : {}),
          ...(guided.length > 1 ? {facets} : {}),
        };
        const eveningId = eveningIdOf(body.eveningId);
        const picksEvent = (
            sessionId: string, served: Record<string, unknown>[],
            widened: unknown, distant: distance.Distance | null,
            engineName = 'fiche',
        ): Record<string, unknown> & {type: string} => ({
          type: replace ? 'replace' : 'picks',
          ...answers,
          engine: engineName,
          sessionId,
          served,
          widened: widened ?? null,
          distant,
          ...(replace ? {
            seenIds: replace.seenIds, refusedIds: replace.refusedIds ?? [],
          } : {}),
        });

        const db = getAdmin().firestore();
        const ctx = tmdb(req, res);
        const userRef = db.collection('users').doc(uid);
        // Compté avant le calcul : l'écart avec `served` dit combien de
        // calculs n'ont rien rendu, y compris ceux que la mémoire a tués.
        // L'écriture se fait pendant les lectures qui précèdent le calcul.
        const counted = metrics.countActivity(userRef,
            replace ? {replaces: 1} : {picks: 1});

        if (format === 'series') {
          const [loaded] = await Promise.all([
            loadSeriesSetup(db, uid, situation, ctx), counted]);
          const setup = withReplace(loaded);
          const result = await runSeriesPicks(db, setup, request, ctx);
          const picks = result.picks
              .filter((pick) => result.enriched.has(pick.fiche.id));
          if (picks.length === 0) {
            if (replace) {
              res.status(200).json({films: [], widened: result.widened});
            } else {
              res.status(409).json({error: 'no_candidates'});
            }
            return;
          }
          const servedFilms = picksHistoryFilms(picks, result.sources,
              (id) => result.enriched.get(id)?.name ?? null);
          const sessionId = await writeFiveHistory(
              userRef.collection(cineMatchStoreFor('series').history),
              replace,
              picks.map((pick) => pick.fiche.id),
              servedFilms,
              answers,
          );
          await Promise.all([
            journalEvening(userRef, 'series', eveningId,
                picksEvent(sessionId, servedFilms, result.widened,
                    result.distant ?? null)),
            metrics.countActivity(userRef, {served: 1}),
          ]);
          res.status(200).json({
            films: picks.map((pick) => cineMatchSeriesJSON(
                result.enriched.get(pick.fiche.id) as TvMeta)),
            widened: result.widened,
            distant: result.distant ?? null,
            sessionId,
          });
          return;
        }

        // Aucune de ces lectures ne dépend d'une autre. La carte sert les
        // cinq ; une erreur de la carte laisse la fiche servir seule, et
        // `config/cinematch` peut remettre l'un ou l'autre en service.
        const enginesRead = cineMatchEngines(db);
        const [loaded, pack, engines, rt, journal] = await Promise.all([
          loadCineMatchSetup(db, uid, situation),
          loadFichePack(db).catch((error) => {
            logger.error('loadFichePack failed', {error});
            return null;
          }),
          enginesRead,
          enginesRead.then((kept) =>
            (like || kept !== 'fiche') && carteServes(situation) ?
              loadCarteRuntime(db).catch((error) => {
                logger.error('loadCarteRuntime failed', {error});
                return null;
              }) : null),
          eveningEvents(userRef, eveningId),
          counted,
        ]);
        const setup = withReplace(loaded);
        // La facette pèse dans les deux moteurs. Sans paquet de fiches, ou
        // sans fiche pour le film choisi, la soirée se classe comme avant.
        if (guided.length > 0 && anchorId !== null) {
          const anchorFiche = pack?.get(anchorId) ?? null;
          if (pack && anchorFiche) {
            request.facetBonus = (id) => facettes.chosenFacetsBonus(
                pack.get(id) ?? null, anchorFiche, guided);
          }
        }
        // Si la carte manque, le moteur fiche tient compte des réponses.
        if (like && pack && facets.length > 0) {
          request.facetBonus = (id) => facettes.DEFAULT_FACET_PARAMS.weight *
            facettes.wantedShare(pack.get(id) ?? null, facets);
        }
        // Les refus motivés de la soirée écartent un genre, une durée, un
        // ton, dans les deux moteurs. Un film gardé qui tombe sous le coup
        // d'un refus est remplacé lui aussi : « Trop long » ne laisse pas en
        // place un film plus long encore (décision du 13 novembre 2026).
        // La demande de remplacement a le dernier mot sur le journal : ses
        // raisons peuvent y arriver après elle, et un film gardé n'est plus
        // refusé, même si son retrait n'y est pas encore.
        const events = [
          ...journal,
          ...[...(replace?.reasons ?? [])].map(([id, reason]) =>
            ({type: 'pass', id, reason})),
          ...(replace?.keepIds ?? []).map((id) => ({type: 'unpass', id})),
        ] as Record<string, unknown>[];
        const hasReasons = events.some((event) => event.type === 'pass' &&
          refusalReasonOf(event.reason) !== null);
        const info = rt ?? (hasReasons ?
          await loadCarteRuntime(db).catch(() => null) : null);
        const anchorRow = anchorId !== null ?
          info?.carte.index.get(anchorId) : undefined;
        const wantedGenre = !replace && info && anchorRow !== undefined ?
          info.carte.films[anchorRow].genres[0] ?? null : null;
        setup.avoid = hasReasons ?
          eveningAvoid(events, info, pack, wantedGenre) : null;
        const dropped: number[] = [];
        if (replace && setup.avoid && info) {
          for (const id of replace.keepIds) {
            const row = info.carte.index.get(id);
            if (row !== undefined && setup.avoid(info.engineFilms[row])) {
              dropped.push(id);
            }
          }
          request.count += dropped.length;
        }
        const droppedField = replace ? {dropped} : {};
        if (request.like && anchorId !== null) {
          request.like.keepIds = request.like.keepIds
              .filter((id) => !dropped.includes(id));
          setup.extraExcludedIds = [
            ...(setup.extraExcludedIds ?? []), ...refusedTonight(events)];
        }
        request.likeness = ficheLikenessTo(pack, request);
        // En mode `like`, la carte seule : ses quatre signaux comprennent
        // déjà la fiche, et entrelacer deux classements ne mesurerait rien.
        // La fiche sert si la carte manque ou n'a rien trouvé.
        const search = async (part: CineMatchSetup): Promise<{
          result: PicksResult<EnrichedCandidate>;
          fromCarte: CartePicks | null;
        }> => {
          const fromLike = like && rt ?
            await runLikePicks(db, rt, part, request, pack, ctx)
                .catch((error) => {
                  logger.error('runLikePicks failed', {error});
                  return null;
                }) : null;
          if (fromLike) return {result: NO_FICHE_PICKS, fromCarte: fromLike};
          const carteRead = rt && !like ? runCartePicks(db, rt, uid, part,
              request, pack, replace?.refusedIds ?? [], eveningId, ctx,
          ).catch((error) => {
            logger.error('runCartePicks failed', {error});
            return null;
          }) : Promise.resolve(null);
          // La carte seule : la fiche ne tourne que s'il manque des films.
          if (engines === 'carte') {
            const fromCarte = await carteRead;
            // Une saga ne prend qu'une place parmi les cinq.
            const places = new Set((fromCarte?.ordered ?? []).map((id) => {
              const row = rt?.carte.index.get(id);
              return (row !== undefined ?
                rt?.carte.films[row].collection : null) ?? `film-${id}`;
            }));
            if (fromCarte && places.size >= request.count) {
              return {result: NO_FICHE_PICKS, fromCarte};
            }
          }
          const [result, fromCarte] = await Promise.all([
            runFilmPicks(db, part, request, ctx, rt), carteRead,
          ]);
          return {result, fromCarte};
        };
        // Des plateformes et la location : deux recherches, puis les films
        // inclus d'abord. Dans un seul classement, les films à louer, bien
        // plus nombreux, prenaient toutes les places.
        const both = situation.includeRent && situation.platformIds.length > 0;
        const [found, rented] = await Promise.all([
          search(both ? {...setup,
            situation: {...setup.situation, includeRent: false}} : setup),
          both ? search({...setup,
            situation: {...setup.situation, platformIds: []}}) : null,
        ]);
        const {result, fromCarte} = found;
        // La carte seule : ses films d'abord, la fiche ne comble que les
        // places restées vides.
        //
        // Entrelacés, le vivier de la fiche est petit : le repos y cède vite,
        // et les films déjà vus revenaient par là. Tant que la carte a de
        // quoi remplir les cinq, un film au repos n'entre pas.
        const mix = (part: typeof found): MixedPicks | null => {
          if (!rt || !part.fromCarte || part.fromCarte.ordered.length === 0) {
            return null;
          }
          const rested = (id: number): boolean =>
            !engine.isResting(setup.exposure.get(id), setup.now);
          const enough =
            part.fromCarte.ordered.filter(rested).length >= request.count;
          const ficheSide = !enough ? part.result : {
            ...part.result,
            picks: part.result.picks.filter((pick) => rested(pick.fiche.id)),
            ranked: part.result.ranked
                .filter((pick) => rested(pick.fiche.id)),
          };
          return interleavePicks(ficheSide, part.fromCarte, rt, request.count,
              engine.seededRandom(`${uid}:${eveningId ?? setup.now}:draft:` +
                `${(setup.extraExcludedIds ?? []).length}`),
              engines === 'carte');
        };
        const mixed = rented ? includedFirst(
            mix(found) ?? fichePicks(found.result),
            mix(rented) ?? fichePicks(rented.result),
            request.count, situation) : mix(found);
        const distantOf = async (
            ids: number[],
        ): Promise<distance.Distance | null> => {
          if (!rt || anchorId === null || secondId !== null || tweak ||
            replace || !pack?.has(anchorId)) return null;
          const [anchor] = await chosenFiches(db, rt, [anchorId], ctx);
          return anchor ? filmDistance(rt, setup, anchor, pack, ids,
              facets) : null;
        };
        if (mixed) {
          if (mixed.drafted.length === 0) {
            if (replace) {
              res.status(200).json({films: [], widened: mixed.widened,
                ...droppedField});
            } else {
              res.status(409).json({error: 'no_candidates'});
            }
            return;
          }
          // Le mode `like` et la carte seule ont leur nom au journal : la
          // mesure B ne compare que des soirées entrelacées.
          const engineName = !fromCarte ? 'fiche' :
            like ? 'like' : engines === 'carte' ? 'carte' : 'interleaved';
          const served = like ? mixed.served.map((film) =>
            ({...film, team: 'like'})) : mixed.served;
          const distant =
            await distantOf(mixed.drafted.map((entry) => entry.id));
          // Les raisons se lisent pendant que la soirée s'enregistre.
          const reasonsRead = fiveReasons(db,
              mixed.drafted.map((entry) => entry.id), {anchorId, facets, like,
                entries: setup.gallery.entries, language: ctx.language});
          const sessionId = await writeFiveHistory(
              userRef.collection('recommendationHistory'),
              replace,
              mixed.drafted.map((entry) => entry.id),
              served,
              {...answers, engine: engineName},
          );
          await Promise.all([
            journalEvening(userRef, 'film', eveningId,
                picksEvent(sessionId, served, mixed.widened, distant,
                    engineName)),
            metrics.countActivity(userRef, {served: 1}),
          ]);
          const debug = process.env.FUNCTIONS_EMULATOR === 'true' &&
            body.debug === true ? {
              fiche: picksHistoryFilms(result.ranked.slice(0, 25),
                  result.sources,
                  (id) => result.enriched.get(id)?.title ?? null),
              carte: (fromCarte?.ordered ?? []).map((id) => ({
                id, title: fromCarte?.enriched.get(id)?.title ?? null,
                propensity: fromCarte?.propensity.get(id) ?? null,
              })),
            } : undefined;
          const reasons = await reasonsRead;
          res.status(200).json({
            films: mixed.drafted.map((entry) => cineMatchFiveFilmWithReason(
                mixed.enrichedOf(entry.id) as EnrichedCandidate, reasons)),
            widened: mixed.widened,
            distant,
            sessionId,
            ...droppedField,
            ...(debug ? {debug} : {}),
          });
          return;
        }
        const picks = result.picks
            .filter((pick) => result.enriched.has(pick.fiche.id));
        if (picks.length === 0) {
          if (replace) {
            res.status(200).json({films: [], widened: result.widened,
              ...droppedField});
          } else {
            res.status(409).json({error: 'no_candidates'});
          }
          return;
        }
        const distant = await distantOf(picks.map((pick) => pick.fiche.id));
        const reasonsRead = fiveReasons(db,
            picks.map((pick) => pick.fiche.id), {anchorId, facets, like,
              entries: setup.gallery.entries, language: ctx.language});
        const servedFilms = picksHistoryFilms(picks, result.sources,
            (id) => result.enriched.get(id)?.title ?? null);
        const sessionId = await writeFiveHistory(
            userRef.collection('recommendationHistory'),
            replace,
            picks.map((pick) => pick.fiche.id),
            servedFilms,
            answers,
        );
        await Promise.all([
          journalEvening(userRef, 'film', eveningId,
              picksEvent(sessionId, servedFilms, result.widened, distant)),
          metrics.countActivity(userRef, {served: 1}),
        ]);
        // Sur émulateur seulement : le classement complet, pour régler.
        const debug = process.env.FUNCTIONS_EMULATOR === 'true' &&
          body.debug === true ?
          picksHistoryFilms(result.ranked.slice(0, 25), result.sources,
              (id) => result.enriched.get(id)?.title ?? null) : undefined;
        const reasons = await reasonsRead;
        res.status(200).json({
          films: picks.map((pick) => cineMatchFiveFilmWithReason(
              result.enriched.get(pick.fiche.id) as EnrichedCandidate,
              reasons)),
          widened: result.widened,
          distant,
          sessionId,
          ...droppedField,
          ...(debug ? {debug} : {}),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getCineMatchPicks failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  La carte des films, recalculée chaque semaine
 *
 *  Le calcul lui-même vit dans `carte/` ; ici, seulement le client TMDB de
 *  la tâche et son horaire. Le lundi à 4 h : la nuit la plus creuse de la
 *  semaine, loin des soirées. Quand les utilisateurs seront nombreux, elle
 *  passera chaque nuit (décision du 18 octobre 2026).
 * ===================================================================== */

/** Les fiches et les listes n'ont pas de texte : la langue n'y change rien. */
const CARTE_LANGUAGE = 'en-US';

/**
 * Le client TMDB de la tâche. Il ne passe pas par le cache des points
 * d'entrée : vingt mille réponses lues une fois chacune n'ont rien à y
 * faire, et elles en chasseraient tout le reste. Une réponse 429 ou 5xx est
 * retentée deux fois, après une et trois secondes ; une fiche absente (404)
 * rend null.
 * @param {string} token Le jeton TMDB.
 * @return {CarteSource} Le client, et les offres d'une série.
 */
function carteSource(token: string): CarteSource & {
  /** Une série, ses mots-clés, ses conseils et où elle se voit. */
  series: (id: number) => Promise<Record<string, unknown> | null>;
} {
  const get = async (
      path: string, query: Record<string, string>,
  ): Promise<Record<string, unknown> | null> => {
    const params = new URLSearchParams({language: CARTE_LANGUAGE, ...query});
    const url = `${TMDB_BASE}${path}?${params.toString()}`;
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(url, {
        headers: {Authorization: `Bearer ${token}`, Accept: 'application/json'},
        signal: AbortSignal.timeout(TMDB_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (response.ok) {
        return await response.json() as Record<string, unknown>;
      }
      const retry = response.status === 429 || response.status >= 500;
      if (!retry || attempt >= 2) {
        throw new TMDBRequestError(response.status, await response.text());
      }
      await new Promise((resolve) =>
        setTimeout(resolve, 1000 + 2000 * attempt));
    }
  };
  return {
    discover: async (query) => {
      const page = await get('/discover/movie', query);
      if (!page) throw new TMDBRequestError(404, '/discover/movie');
      return page as unknown as DiscoverPage;
    },
    providers: async () => {
      const list = await get('/watch/providers/movie', {watch_region: 'FR'});
      return Array.isArray(list?.results) ?
        list.results as {provider_id: number; provider_name: string}[] : [];
    },
    movie: (id) =>
      get(`/movie/${id}`, {append_to_response: CARTE_DETAIL_APPEND}),
    watchProviders: async (id) => {
      const offers = await get(`/movie/${id}/watch/providers`, {});
      if (!offers) throw new TMDBRequestError(404, '/watch/providers');
      return offers;
    },
    series: (id) => get(`/tv/${id}`, {
      append_to_response: 'keywords,recommendations,watch/providers'}),
  };
}

export const rebuildCarte = onSchedule(
    {
      schedule: 'every monday 04:00',
      timeZone: 'Europe/Paris',
      secrets: [tmdbApiKey],
      // La première carte lit les 17 500 fiches : une dizaine de minutes. Les
      // suivantes n'en relisent qu'une centaine.
      timeoutSeconds: 1800,
      memory: '2GiB',
      retryCount: 0,
    },
    async () => {
      const result = await carteStore.runCarteBuild(
          getAdmin().firestore(), carteSource(tmdbApiKey.value()),
          {budgetMs: 20 * 60 * 1000, concurrency: 12});
      logger.info('Carte recalculée', result);
    },
);

/**
 * Où se voit chaque série fichée, pays par pays, et la table qui les compare,
 * relevées chaque semaine dans la même lecture (voir `series-offers.ts` et
 * `cinematch/series-table.ts`). Une heure avant la carte, pour ne pas lui
 * disputer TMDB.
 */
export const refreshSeriesOffers = onSchedule(
    {
      schedule: 'every monday 03:00',
      timeZone: 'Europe/Paris',
      secrets: [tmdbApiKey],
      timeoutSeconds: 1800,
      memory: '512MiB',
      retryCount: 1,
    },
    async () => {
      const db = getAdmin().firestore();
      const pack = await loadSeriesFichePack(db);
      if (!pack) throw new Error('series fiches missing');
      const source = carteSource(tmdbApiKey.value());
      const rows: seriesTable.SeriesRow[] = [];
      const result = await seriesOffers.refreshOffers(
          db, [...pack.keys()], async (id) => {
            const detail = await source.series(id);
            if (!detail) return null;
            rows.push(seriesTable.seriesRowOf(
                detail, series.normalizeTvGenres(detail.genres)));
            return detail['watch/providers'] as Record<string, unknown>;
          }, includedOffersOf);
      // Trop de séries illisibles, et `refreshOffers` a déjà levé une erreur :
      // la table d'avant reste.
      await seriesTable.saveSeriesTable(db, rows);
      logger.info('refreshSeriesOffers done', {...result, rows: rows.length});
    },
);

/* ===================================================================== *
 *  CinéMatch sur la carte : le moteur du soir
 *
 *  Quand une carte est en service, les films de CinéMatch en viennent :
 *
 *   - l'écran « Un film proche de… » tire ses six films de la galerie dans
 *     le nuage du goût (`carte/evening.ts`) ;
 *   - l'écran « Plutôt du côté de… » tire six voisins du film choisi, et se
 *     saute quand sa réponse probable changerait moins de trois des cinq ;
 *     les retouches de « Comme Heat, mais… » suivent la même règle ;
 *   - les cinq se tirent sur tout le catalogue de la carte. Jusqu'au 1er
 *     janvier 2027, ils s'entrelaçaient avec ceux du moteur de la fiche, qui
 *     ne comble plus que les places vides (voir `cineMatchEngines`) ;
 *   - la proposition du jour vient de l'un ou de l'autre, un jour sur deux
 *     au hasard.
 *
 *  Le point du soir n'est gardé nulle part : chaque appel le recalcule
 *  depuis le journal de la soirée (`carte/session.ts`). Les séries gardent
 *  le moteur de la fiche : la carte ne connaît que les films.
 * ===================================================================== */

/** Les réglages du soir (voir `carte/evening.ts`). */
const CARTE_EVENING = carteEvening.DEFAULT_EVENING_PARAMS;
/** Les films de la galerie parmi lesquels se tirent les voisins choisis. */
const CARTE_NEAR_POOL = 40;
/** En deçà, un écran ne change pas assez les cinq pour être posé. */
const CARTE_SCREEN_MIN_CHANGE = 3;
/** Les tirages qui mesurent la probabilité d'affichage d'un film. */
const CARTE_PROPENSITY_DRAWS = 100;
/** Fiches TMDB lues, au plus, pour placer des films absents de la carte. */
const CARTE_FOLD_FETCH = 6;
/**
 * L'avance, en écarts types de la note, d'un film qui tient la soirée
 * quand il a fallu élargir la durée ou les plateformes.
 */
const CARTE_CONFORMING_BONUS = 1;
/** La même en mode `like`, dont la note s'étale environ deux fois plus. */
const LIKE_CONFORMING_BONUS = 2;
/** κ : de combien d'écarts types « Plus sombre » déplace la note. */
const CARTE_AXIS_SHIFT = 1;
/*
 * Les retouches, mesurées le 1er janvier 2027 sur des demandes jugées à
 * l'aveugle (`scripts/simulation`) : lire le ton dans les fiches et rester
 * près du départ donne 57 % de bons films contre 45 %. Exiger deux points de
 * ton au lieu d'un tient mieux la promesse, mais « plus sombre » y perd des
 * films proches.
 */
/** De combien un film doit être plus léger ou plus sombre, au moins. */
const TONE_MIN_GAP = 1;
/** « Plus léger » ne se propose pas pour un film déjà très léger… */
const LIGHTER_FROM = 1;
/** … ni « Plus sombre » pour un film déjà très sombre. */
const DARKER_UNTIL = 8;
/** L'avance d'un film nettement plus léger ou plus sombre. */
const TONE_BONUS = 1.5;
/**
 * Ce que la réponse à la question pèse sur la carte, face au moteur fiche.
 * La ressemblance au départ y a triplé le 1er janvier 2027
 * (`EveningParams.eta`) : sans ce facteur, la réponse n'était plus tenue que
 * par 65 % des films au lieu de 90. À 2, 88 %, et 63 % de bons films contre
 * 60 ; à 2,5, les films se rapprochent moins bien du départ.
 */
const CARTE_FACET_SCALE = 2;

/** La carte prête pour les soirées : ses fiches, leur réception. */
interface CarteRuntime {
  carte: carteModel.Carte;
  fiches: fiche.Fiche[];
  reception: Float64Array;
  comparer: fiche.FicheComparer;
  /** Les mêmes fiches, sans leurs lieux. */
  stories: fiche.Fiche[];
  /** Le sujet et le genre seulement : « Un film comme… ». */
  storyComparer: fiche.FicheComparer;
  /** Les mêmes, par leurs seuls mots-clés. */
  keywordComparer: fiche.FicheComparer;
  engineFilms: engine.EngineFilm[];
}

let carteRuntime: CarteRuntime | null = null;

/**
 * La carte en service, et ce qu'on en tire une fois par instance.
 * @param {Firestore} db Firestore.
 * @return {Promise<?CarteRuntime>} La carte, ou null s'il n'y en a pas.
 */
async function loadCarteRuntime(db: Firestore): Promise<CarteRuntime | null> {
  const carte = await carteStore.currentCarte(db);
  if (!carte) return null;
  if (carteRuntime?.carte === carte) return carteRuntime;
  const fiches = carte.films.map(ficheOfCarteFilm);
  const stories = fiches.map(storyFiche);
  const storyRarity = fiche.buildRarity(stories);
  carteRuntime = {
    carte,
    fiches,
    reception: Float64Array.from(fiches, (sheet) => fiche.receptionOf(sheet)),
    comparer: new fiche.FicheComparer(fiche.buildRarity(fiches)),
    stories,
    storyComparer: new fiche.FicheComparer(storyRarity, fiche.STORY_WEIGHTS),
    keywordComparer: new fiche.FicheComparer(
        storyRarity, fiche.KEYWORD_WEIGHTS),
    engineFilms: carte.films.map((film) => ({
      id: film.id,
      genreIds: film.genres,
      year: film.year,
      voteCount: film.voteCount,
      runtime: film.runtime,
      providerIds: film.providers,
      listed: false,
      certification: null,
    })),
  };
  return carteRuntime;
}

/**
 * Vrai si la carte peut servir cette soirée : ses plateformes sont celles
 * de la France.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @return {boolean} Vrai si la carte convient.
 */
function carteServes(situation: CineMatchSituationPayload): boolean {
  return situation.platformIds.length === 0 ||
    situation.watchRegion === DEFAULT_REGION;
}

/** La galerie de films, lue pour la carte. */
interface CarteGallery {
  marks: carteModel.GalleryMark[];
  /** Tous les films vus, « Pas aimé » compris : jamais proposés. */
  seen: Set<number>;
  /** Les films hors « Pas aimé », pour les écrans de départ. */
  films: StarterFilm[];
}

/**
 * Lit la galerie de films une fois pour tout ce que la carte en fait.
 * @param {DocumentReference} userRef Le compte.
 * @return {Promise<CarteGallery>} La galerie.
 */
async function loadCarteGallery(
    userRef: DocumentReference,
): Promise<CarteGallery> {
  const snap = await filmsIn(userRef.collection('gallery')).get();
  const marks: carteModel.GalleryMark[] = [];
  const seen = new Set<number>();
  const films: StarterFilm[] = [];
  for (const doc of snap.docs) {
    const id = Number(doc.get('tmdbId'));
    if (!Number.isInteger(id) || id <= 0) continue;
    seen.add(id);
    const disliked = doc.get('dislikedAt') instanceof Timestamp;
    const lovedAtMillis = millisOf(doc.get('lovedAt'));
    marks.push({id, loved: lovedAtMillis !== null, disliked});
    if (disliked) continue;
    const genreIds = doc.get('genreIds');
    const title = doc.get('title');
    const posterPath = doc.get('posterPath');
    const releaseDate = doc.get('releaseDate');
    films.push({
      id,
      title: typeof title === 'string' ? title : null,
      posterPath: typeof posterPath === 'string' ? posterPath : null,
      releaseDate: typeof releaseDate === 'string' ? releaseDate : null,
      genreIds: Array.isArray(genreIds) ?
        genreIds.filter((g): g is number => typeof g === 'number') : [],
      loved: lovedAtMillis !== null,
      lovedAtMillis,
    });
  }
  return {marks, seen, films};
}

/**
 * Les événements du journal d'une soirée de films, dans l'ordre.
 * @param {DocumentReference} userRef Le compte.
 * @param {?string} eveningId La soirée.
 * @return {Promise<Array<Object>>} Les événements.
 */
async function eveningEvents(
    userRef: DocumentReference, eveningId: string | null,
): Promise<Record<string, unknown>[]> {
  if (!eveningId) return [];
  const snap = await userRef.collection(cineMatchStoreFor('film').evenings)
      .doc(eveningId).get();
  const events = snap.get('events');
  return Array.isArray(events) ? events as Record<string, unknown>[] : [];
}

/**
 * Les positions des films d'une soirée : celles de la carte, ou déduites
 * de la fiche pour un film qu'elle ne contient pas (moins de 150 votes).
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {number[]} ids Les films.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<function(number): ?Float64Array>} La position d'un film.
 */
async function carteVectors(
    db: Firestore, rt: CarteRuntime, ids: number[], ctx: TMDBContext,
): Promise<(id: number) => Float64Array | null> {
  const {carte} = rt;
  const absent = [...new Set(ids)].filter((id) => !carte.index.has(id));
  const folded = new Map<number, Float64Array>();
  if (absent.length > 0) {
    const sheets = await loadMovieFiches(db, absent, ctx, CARTE_FOLD_FETCH);
    for (const [id, sheet] of sheets) {
      const y = carteEvening.foldIn(carte, (row) =>
        rt.comparer.similarity(sheet, rt.fiches[row]));
      if (y) folded.set(id, y);
    }
  }
  return (id) => {
    const row = carte.index.get(id);
    return row !== undefined ?
      carteEvening.vectorOf(carte, row) : folded.get(id) ?? null;
  };
}

/**
 * Les fiches des films choisis ce soir, de la carte ou du cache commun.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {number[]} ids Les films.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<fiche.Fiche[]>} Les fiches trouvées, dans l'ordre.
 */
async function chosenFiches(
    db: Firestore, rt: CarteRuntime, ids: number[], ctx: TMDBContext,
): Promise<fiche.Fiche[]> {
  const absent = ids.filter((id) => !rt.carte.index.has(id));
  const loaded = absent.length > 0 ?
    await loadMovieFiches(db, absent, ctx, absent.length) :
    new Map<number, fiche.Fiche>();
  return ids
      .map((id) => {
        const row = rt.carte.index.get(id);
        return row !== undefined ? rt.fiches[row] : loaded.get(id);
      })
      .filter((sheet): sheet is fiche.Fiche => sheet !== undefined);
}

/** Ce que les filtres du soir doivent savoir. */
interface CarteFilterInput {
  situation: CineMatchSituationPayload;
  excluded: Set<number>;
  exposure: Map<number, engine.ExposureRecord>;
  now: number;
  anchor: fiche.Fiche | null;
  tweak: fiche.TweakKey | null;
  /** Les auteurs des films vus : le remake d'un film vu ne sert à rien. */
  seenMakers: Set<number>;
  count: number;
  /** Les fiches écrites : elles disent le ton des films, pour la retouche. */
  pack?: Map<number, facettes.FilmFiche> | null;
  /** Ce que les refus motivés de la soirée écartent. */
  avoid?: ((film: engine.EngineFilm) => boolean) | null;
  /** Le style choisi : il ne filtre que sans film de départ. */
  style?: fiche.StyleKey | null;
}

/** Les films de la carte qui passent les filtres du soir. */
interface CarteFiltered {
  rows: number[];
  conforming: Set<number>;
  widened: engine.Widening | null;
}

/**
 * Les filtres du soir sur toute la carte : ceux du moteur d'aujourd'hui
 * (durée et plateformes avec leur élargissement, famille, déjà vu, repos
 * d'un film déjà proposé), puis un film encore en salle, le remake d'un film
 * vu, la réception minimale et la retouche, chacune levée si elle ne laisse
 * plus de quoi choisir.
 * @param {CarteRuntime} rt La carte.
 * @param {CarteFilterInput} input La soirée.
 * @return {CarteFiltered} Les films retenus.
 */
function carteCandidateRows(
    rt: CarteRuntime, input: CarteFilterInput,
): CarteFiltered {
  const {carte} = rt;
  const filtered = engine.applyFilters(rt.engineFilms, {
    situation: input.situation,
    excludedIds: input.excluded,
    exposure: input.exposure,
    now: input.now,
    avoid: input.avoid ?? null,
  });
  const settledBefore = new Date(input.now - SERVE_SETTLED_DAYS * 86400000)
      .toISOString().slice(0, 10);
  let rows = filtered.eligible
      .map((film) => carte.index.get(film.id) as number)
      .filter((row) => {
        const film = carte.films[row];
        // Un film récent qui n'est sur aucune plateforme est sans doute
        // encore en salle : la vérification de `servableRows` tranchera
        // pour les autres, après l'enrichissement.
        const released = (film.releaseDate ?? '') <= settledBefore ||
          film.providers.length > 0;
        if (!released) return false;
        if (input.situation.company === 'family' &&
            !engine.familyAllows(film.genres, null)) return false;
        return !fiche.isRemakeOfSeen(rt.fiches[row], input.seenMakers);
      });
  const received = rows.filter((row) =>
    rt.reception[row] >= PICK_MIN_RECEPTION);
  if (received.length >= input.count * 2) rows = received;
  rows = keepStyle(rows, (row) => carte.films[row].genres,
      input.anchor !== null, input.style ?? null);
  if (input.anchor && input.tweak) {
    const anchor = input.anchor;
    const tweak = input.tweak;
    const tone = toneTweakFor(rt, input.pack ?? null, anchor.id, tweak);
    const axis = tone ? null : axisTweakFor(rt, anchor.id, tweak);
    const tweaked = rows.filter((row) => tone ? tone(row) >= TONE_MIN_GAP :
      axis ? axis.sign * (axis.along[row] - axis.anchor) > 0 :
        fiche.keepsTweak(rt.fiches[row], anchor, tweak));
    if (tweaked.length >= input.count + 3) rows = tweaked;
  }
  return {rows, conforming: filtered.conforming, widened: filtered.widened};
}

/** « Plus léger » ou « Plus sombre » le long de l'axe appris. */
interface AxisTweak {
  /** La position de chaque film de la carte le long de l'axe. */
  along: Float64Array;
  /** Celle du film choisi. */
  anchor: number;
  /** +1 pour « Plus sombre », −1 pour « Plus léger ». */
  sign: number;
  /** L'écart type des films le long de l'axe. */
  spread: number;
}

/**
 * « Plus léger » ou « Plus sombre » d'après les fiches écrites : de combien
 * un film va dans le sens demandé. Les genres de TMDB n'y suffisaient pas :
 * « plus sombre qu'Avengers » donnait The Greatest Beer Run Ever.
 * @param {CarteRuntime} rt La carte.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {number} anchorId Le film choisi.
 * @param {?fiche.TweakKey} tweak La retouche.
 * @return {?function(number): number} L'écart d'un rang, positif dans le bon
 *   sens, ou null si la retouche ne parle pas du ton ou si le film choisi
 *   n'a pas de fiche.
 */
function toneTweakFor(
    rt: CarteRuntime, pack: Map<number, facettes.FilmFiche> | null,
    anchorId: number, tweak: fiche.TweakKey | null,
): ((row: number) => number) | null {
  if (tweak !== 'lighter' && tweak !== 'darker') return null;
  const anchor = pack?.get(anchorId);
  if (!pack || !anchor) return null;
  const sign = tweak === 'darker' ? 1 : -1;
  const from = gravityOf(anchor);
  return (row) => {
    const film = pack.get(rt.carte.films[row].id);
    return film ? sign * (gravityOf(film) - from) : -Infinity;
  };
}

const axisAlong = new WeakMap<carteModel.Carte, Float64Array>();

/**
 * La retouche « Plus léger » ou « Plus sombre » par l'axe de la carte,
 * quand il a passé ses trois contrôles. Sinon null : la retouche garde la
 * règle de la fiche (`fiche.keepsTweak`).
 * @param {CarteRuntime} rt La carte.
 * @param {number} anchorId Le film choisi.
 * @param {?fiche.TweakKey} tweak La retouche.
 * @return {?AxisTweak} La retouche par l'axe, ou null.
 */
function axisTweakFor(
    rt: CarteRuntime, anchorId: number, tweak: fiche.TweakKey | null,
): AxisTweak | null {
  if (tweak !== 'lighter' && tweak !== 'darker') return null;
  const axis = rt.carte.axes?.dark;
  const row = rt.carte.index.get(anchorId);
  if (!axis?.validated || !axis.direction || !axis.spread ||
      row === undefined) return null;
  let along = axisAlong.get(rt.carte);
  if (!along) {
    along = carteAxes.projections(rt.carte, axis.direction);
    axisAlong.set(rt.carte, along);
  }
  return {along, anchor: along[row], sign: tweak === 'darker' ? 1 : -1,
    spread: axis.spread};
}

/**
 * Les candidats prêts à noter : la réception, et ce qui ne dépend pas du
 * tirage (la ressemblance de fiche aux films choisis, l'avance d'un film
 * qui tient la soirée quand on a élargi).
 * @param {CarteRuntime} rt La carte.
 * @param {CarteFiltered} filtered Les films retenus.
 * @param {fiche.Fiche[]} chosen Le film de départ et le second, s'il y en a.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {?fiche.TweakKey} tweak La retouche : elle déplace la note vers le
 *   ton demandé.
 * @param {?function(number): number} facetBonus Ce que la facette retenue
 *   ajoute à la note d'un film, s'il y en a une.
 * @param {?Float64Array} loved La ressemblance de chaque film de la carte
 *   aux coups de cœur les plus proches (`lovedClosenessOf`).
 * @return {carteEvening.Candidates} Les candidats.
 */
function carteCandidates(
    rt: CarteRuntime, filtered: CarteFiltered, chosen: fiche.Fiche[],
    pack: Map<number, facettes.FilmFiche> | null,
    tweak: fiche.TweakKey | null = null,
    facetBonus: ((id: number) => number) | null = null,
    loved: Float64Array | null = null,
): carteEvening.Candidates {
  const {carte} = rt;
  const tone = chosen.length > 0 ?
    toneTweakFor(rt, pack, chosen[0].id, tweak) : null;
  const axis = chosen.length > 0 && !tone ?
    axisTweakFor(rt, chosen[0].id, tweak) : null;
  const conforming = (row: number) => filtered.widened &&
    filtered.conforming.has(carte.films[row].id) ? CARTE_CONFORMING_BONUS : 0;
  // « Plus sombre » déplace aussi la note : jusqu'à un écart type d'après les
  // fiches, ou le long de l'axe appris si le film choisi n'en a pas.
  const along = (row: number) => tone ?
    TONE_BONUS * Math.max(0, Math.min(1, tone(row) / fiche.TONE_FULL_GAP)) :
    axis ?
      CARTE_AXIS_SHIFT * axis.sign * (axis.along[row] - axis.anchor) /
        axis.spread : 0;
  const facet = (row: number) => facetBonus ?
    CARTE_FACET_SCALE * facetBonus(carte.films[row].id) : 0;
  const params = carteLoved.DEFAULT_LOVED_PARAMS;
  const taste = loved ? carteLoved.lovedBonus(loved, filtered.rows,
      chosen.length > 0 ? params.anchoredWeight : params.weight,
      params.clamp) : null;
  return carteEvening.prepareCandidates(carte, filtered.rows,
      (row) => rt.reception[row],
      chosen.length > 0 ? storyCloseness(rt, chosen, pack) : null,
      filtered.widened || tone || axis || facetBonus || taste ?
        (row) => conforming(row) + along(row) + (taste?.get(row) ?? 0) +
          facet(row) : null, CARTE_EVENING);
}

const ficheTables = new WeakMap<Map<number, facettes.FilmFiche>,
  {carte: carteModel.Carte; table: carteLoved.FicheTable}>();

/**
 * La ressemblance de chaque film de la carte aux coups de cœur les plus
 * proches (voir `carte/loved.ts`). Les films choisis ce soir n'y comptent
 * pas : ils ont déjà leur place dans la note.
 * @param {CarteRuntime} rt La carte.
 * @param {CarteGallery} gallery La galerie.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {number[]} chosenIds Le film de départ et le second.
 * @return {?Float64Array} Une valeur par rang, ou null sans fiches ou sans
 *   assez de coups de cœur.
 */
function lovedClosenessOf(
    rt: CarteRuntime, gallery: CarteGallery,
    pack: Map<number, facettes.FilmFiche> | null, chosenIds: number[],
): Float64Array | null {
  if (!pack) return null;
  let known = ficheTables.get(pack);
  if (known?.carte !== rt.carte) {
    known = {carte: rt.carte, table: carteLoved.buildFicheTable(
        rt.carte.films.map((film) => film.id), pack, packIndex(pack))};
    ficheTables.set(pack, known);
  }
  const rows = gallery.marks
      .filter((mark) => mark.loved && !mark.disliked &&
        !chosenIds.includes(mark.id))
      .map((mark) => rt.carte.index.get(mark.id))
      .filter((row): row is number => row !== undefined);
  return carteLoved.lovedCloseness(known.table, rows,
      carteLoved.DEFAULT_LOVED_PARAMS);
}

/**
 * La ressemblance d'un film de la carte aux films choisis, apprise sur des
 * verdicts (`carte/likeness.ts`) : les étiquettes et les mesures des fiches
 * écrites, le sujet et le genre chez TMDB, la carte. Si un film choisi
 * n'a pas de fiche écrite, toute la fiche TMDB, acteurs et auteurs compris,
 * comme avant : sans étiquettes, le sujet seul rapproche moins bien.
 * @param {CarteRuntime} rt La carte.
 * @param {fiche.Fiche[]} chosen Le film de départ et le second.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @return {function(number): number} La ressemblance d'un rang.
 */
function storyCloseness(
    rt: CarteRuntime, chosen: fiche.Fiche[],
    pack: Map<number, facettes.FilmFiche> | null,
): (row: number) => number {
  const written = chosen.map((sheet) => pack?.get(sheet.id) ?? null);
  if (!pack || written.includes(null)) {
    return (row) => chosen.reduce((sum, sheet) =>
      sum + rt.comparer.similarity(sheet, rt.fiches[row]), 0) / chosen.length;
  }
  const index = packIndex(pack);
  const stories = chosen.map(storyFiche);
  const portraits = written.map((sheet) => facettes.portraitOf(
      [{fiche: sheet as facettes.FilmFiche, weight: 1}]) as facettes.Portrait);
  const places = chosen.map((sheet) => rt.carte.index.get(sheet.id));
  return (row) => {
    const film = rt.carte.films[row];
    const written = pack.get(film.id) ?? null;
    return chosen.reduce((sum, sheet, i) => {
      const place = places[i];
      return sum + carteLikeness.learnedLikeness({
        labels: written ?
          facettes.labelLikeness(portraits[i], written, index) : null,
        gap: written ? facettes.measureGap(portraits[i], written) : null,
        carte: place === undefined ? 0 :
          carteModel.proximity(rt.carte, place, row),
        story: rt.storyComparer.similarity(stories[i], rt.stories[row]),
        keywords: rt.keywordComparer.similarity(stories[i], rt.stories[row]),
        years: [place === undefined ? sheet.decade :
          rt.carte.films[place].year, film.year],
        voteCount: film.voteCount,
        voteAverage: film.voteAverage,
      });
    }, 0) / chosen.length;
  };
}

/**
 * Ce que l'histoire partagée avec les films choisis ajoute à la note du
 * moteur fiche.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {PicksRequest} request Le film de départ et le second.
 * @return {?function(number): number} Le décalage d'un film, ou null si un
 *   film choisi n'a pas de fiche.
 */
function ficheLikenessTo(
    pack: Map<number, facettes.FilmFiche> | null, request: PicksRequest,
): ((id: number) => number) | null {
  const chosen = [request.anchorId, request.secondId]
      .filter((id): id is number => id !== null);
  if (!pack || chosen.length === 0) return null;
  const portraits: facettes.Portrait[] = [];
  for (const id of chosen) {
    const sheet = pack.get(id);
    const portrait = sheet ?
      facettes.portraitOf([{fiche: sheet, weight: 1}]) : null;
    if (!portrait) return null;
    portraits.push(portrait);
  }
  const index = packIndex(pack);
  return (id) => portraits.reduce((sum, portrait) => sum +
    facettes.ficheLikeness(portrait, pack.get(id) ?? null, index), 0) /
    portraits.length;
}

/**
 * Les auteurs des films vus (réalisation, scénario), pour reconnaître le
 * remake d'un film vu.
 * @param {CarteRuntime} rt La carte.
 * @param {Set<number>} seen Les films vus.
 * @return {Set<number>} Les auteurs.
 */
function carteSeenMakers(rt: CarteRuntime, seen: Set<number>): Set<number> {
  const out = new Set<number>();
  for (const id of seen) {
    const row = rt.carte.index.get(id);
    if (row === undefined) continue;
    for (const maker of rt.fiches[row].makers) out.add(maker);
  }
  return out;
}

/**
 * Le point du soir depuis la galerie et les touchers.
 * @param {CarteRuntime} rt La carte.
 * @param {CarteGallery} gallery La galerie.
 * @param {carteSession.Touch[]} touches Les touchers.
 * @param {function(number): ?Float64Array} vectorFor Positions.
 * @return {carteEvening.EveningPoint} Le point.
 */
function carteEveningPoint(
    rt: CarteRuntime, gallery: CarteGallery, touches: carteSession.Touch[],
    vectorFor: (id: number) => Float64Array | null,
): carteEvening.EveningPoint {
  const prior = carteEvening.eveningPrior(rt.carte, gallery.marks,
      CARTE_EVENING);
  return carteEvening.eveningFromTouches(rt.carte, prior, touches, vectorFor,
      CARTE_EVENING);
}

/**
 * Enrichit des films de la carte dans l'ordre, jusqu'à en avoir assez qui
 * puissent se servir ce soir : sortis chez soi, avec une affiche, encore sur
 * les plateformes demandées, et regardables en famille si c'est la soirée.
 *
 * La carte date du lundi. Un film qu'elle dit sur Netflix et qui n'y est
 * plus est écarté ; celui qu'elle savait déjà ailleurs n'est là que parce
 * qu'il a fallu élargir, et l'app le dit.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {number[]} ids Les films, du meilleur au moins bon.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {number} need Nombre voulu.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<Map<number, EnrichedCandidate>>} Les films retenus.
 */
async function servableCarteFilms(
    db: Firestore, rt: CarteRuntime, ids: number[],
    situation: CineMatchSituationPayload, need: number, ctx: TMDBContext,
): Promise<Map<number, EnrichedCandidate>> {
  const out = new Map<number, EnrichedCandidate>();
  const asked = new Set(situation.platformIds.map(Number));
  const onAsked = (providerIds: number[]): boolean =>
    providerIds.some((id) => asked.has(id));
  const rounds = situation.includeRent ? RENT_SETTLE_ROUNDS : 3;
  let at = 0;
  for (let round = 0; round < rounds && out.size < need && at < ids.length;
    round++) {
    const batch = ids.slice(at, at + need - out.size + 3);
    at += batch.length;
    const enriched = await enrichRows(batch.map((id) => ({id})), ctx);
    const servable = await servableRows(db, enriched, ctx);
    for (const candidate of servable) {
      if (situation.company === 'family' && !engine.familyAllows(
          candidate.genre_ids ?? [], candidate.certification ?? null)) {
        continue;
      }
      // La carte ne sait pas ce qui se loue : c'est la fiche du jour qui dit
      // si le film est bien là où on veut le voir.
      if (situation.includeRent) {
        if (!onAsked(candidate.providerIds) && !isRentable(candidate)) continue;
        out.set(candidate.id, candidate);
        continue;
      }
      const row = rt.carte.index.get(candidate.id);
      if (row !== undefined && onAsked(rt.carte.films[row].providers) &&
          !onAsked(candidate.providerIds)) continue;
      out.set(candidate.id, candidate);
    }
  }
  return out;
}

/** Les cinq de la carte pour une soirée, prêts à entrelacer. */
interface CartePicks {
  /** Les films servables, du meilleur au moins bon. */
  ordered: number[];
  enriched: Map<number, EnrichedCandidate>;
  propensity: Map<number, number>;
  widened: engine.Widening | null;
}

/**
 * Les cinq de la carte : le point du soir, les filtres, un tirage.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {string} uid Le compte, pour les tirages.
 * @param {CineMatchSetup} setup La soirée (exposition, exclusions).
 * @param {PicksRequest} request Film choisi, retouche, nombre voulu.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {number[]} refusedNow Les films écartés par cet appel.
 * @param {?string} eveningId La soirée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<CartePicks>} Les films.
 */
async function runCartePicks(
    db: Firestore, rt: CarteRuntime, uid: string, setup: CineMatchSetup,
    request: PicksRequest, pack: Map<number, facettes.FilmFiche> | null,
    refusedNow: number[], eveningId: string | null, ctx: TMDBContext,
): Promise<CartePicks> {
  const userRef = db.collection('users').doc(uid);
  const [gallery, events] = await Promise.all([
    loadCarteGallery(userRef),
    eveningEvents(userRef, eveningId),
  ]);
  const touches = carteSession.touchesFromJournal(events, {
    anchorId: request.anchorId,
    secondId: request.secondId,
    refusedIds: refusedNow,
  });
  const chosenIds = [request.anchorId, request.secondId]
      .filter((id): id is number => id !== null);
  const [vectorFor, chosen] = await Promise.all([
    carteVectors(db, rt, touches.flatMap((t) => t.shown), ctx),
    chosenFiches(db, rt, chosenIds, ctx),
  ]);
  const point = carteEveningPoint(rt, gallery, touches, vectorFor);
  const excluded = new Set([...gallery.seen, ...chosenIds,
    ...(setup.extraExcludedIds ?? [])]);
  const filtered = carteCandidateRows(rt, {
    situation: setup.situation,
    excluded,
    exposure: setup.exposure,
    now: setup.now,
    anchor: request.anchorId !== null ? chosen[0] ?? null : null,
    tweak: request.tweak,
    pack,
    seenMakers: carteSeenMakers(rt, gallery.seen),
    count: request.count,
    avoid: setup.avoid ?? null,
    style: request.anchorId === null ? request.style : null,
  });
  const candidates = carteCandidates(rt, filtered, chosen, pack, request.tweak,
      request.facetBonus ?? null,
      lovedClosenessOf(rt, gallery, pack, chosenIds));
  const random = engine.seededRandom(
      `${uid}:${eveningId ?? setup.now}:${refusedNow.join('.')}:` +
      `${(setup.extraExcludedIds ?? []).length}`);
  const slate = carteEvening.drawSlate(rt.carte, candidates, point,
      request.count, CARTE_EVENING, random, CARTE_PROPENSITY_DRAWS);
  const order = [...slate.rows,
    ...slate.ranked.filter((row) => !slate.rows.includes(row))]
      .map((row) => rt.carte.films[row].id);
  const enriched = await servableCarteFilms(db, rt, order, setup.situation,
      request.count + 4, ctx);
  const propensity = new Map<number, number>();
  for (const [row, p] of slate.propensity) {
    propensity.set(rt.carte.films[row].id, p);
  }
  return {
    ordered: order.filter((id) => enriched.has(id)),
    enriched,
    propensity,
    widened: filtered.widened,
  };
}

/**
 * La langue d'origine d'un film. Une carte d'avant le 30 décembre 2026 ne la
 * connaît pas : l'Inde se lit alors sur la fiche, le temps que la tâche du
 * lundi passe.
 * @param {carteModel.CarteFilm} film Le film.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @return {?string} La langue, ou null.
 */
function filmLanguage(
    film: carteModel.CarteFilm, pack: Map<number, facettes.FilmFiche> | null,
): string | null {
  if (film.language) {
    return INDIAN_LANGUAGES.has(film.language) ? 'hi' : film.language;
  }
  return pack?.get(film.id)?.facettes.some((facet) =>
    facet.type === 'lieu' && facet.etiquette === 'inde') ? 'hi' : null;
}

/** Les langues du cinéma indien comptent pour une seule. */
const INDIAN_LANGUAGES: ReadonlySet<string> =
  new Set(['hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu']);
/** À partir de ce nombre de films vus dans une langue, elle est proche. */
const CLOSE_LANGUAGE_FILMS = 3;

/**
 * Les langues qui ne reculent pas dans « Un film comme… » : celle du film
 * choisi, et celles dont la personne a vu au moins trois films.
 * @param {CarteRuntime} rt La carte.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {number} anchorId Le film choisi.
 * @param {Iterable<number>} seenIds Les films vus.
 * @return {Set<string>} Les langues.
 */
function closeLanguages(
    rt: CarteRuntime, pack: Map<number, facettes.FilmFiche> | null,
    anchorId: number, seenIds: Iterable<number>,
): Set<string> {
  const languageOf = (id: number): string | null => {
    const row = rt.carte.index.get(id);
    return row === undefined ? null : filmLanguage(rt.carte.films[row], pack);
  };
  const counts = new Map<string, number>();
  for (const id of seenIds) {
    const language = languageOf(id);
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  const out = new Set([...counts]
      .filter(([, count]) => count >= CLOSE_LANGUAGE_FILMS)
      .map(([language]) => language));
  const own = languageOf(anchorId);
  if (own) out.add(own);
  return out;
}

/**
 * « Tu veux retrouver quoi de Shrek ? », posée par « Un film comme… » juste
 * après le film : les étiquettes de ce film que d'autres portent parmi ceux
 * qu'on peut proposer ce soir à cette personne.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {string} uid Le compte.
 * @param {number} anchorId Le film choisi.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {TMDBContext} ctx Langue de la requête en cours.
 * @return {Promise<facettes.FacetOption[]>} Les réponses possibles, ou aucune
 *   si le film n'a pas de fiche : l'app passe la question.
 */
async function likeQuestion(
    db: Firestore, rt: CarteRuntime, uid: string, anchorId: number,
    situation: CineMatchSituationPayload, ctx: TMDBContext,
): Promise<facettes.FacetOption[]> {
  const pack = await loadFichePack(db);
  const sheet = pack?.get(anchorId);
  if (!pack || !sheet) return [];
  const setup = await loadCineMatchSetup(db, uid, situation);
  const {seenIds} = setup.gallery;
  const {rows} = carteCandidateRows(rt, {
    situation,
    excluded: new Set(
        [...seenIds, anchorId, ...(setup.extraExcludedIds ?? [])]),
    exposure: setup.exposure,
    now: setup.now,
    anchor: null,
    tweak: null,
    seenMakers: carteSeenMakers(rt, seenIds),
    count: 5,
  });
  const candidates = rows
      .map((row) => pack.get(rt.carte.films[row].id))
      .filter((film): film is facettes.FilmFiche => film !== undefined);
  return facettes.facetOptions(sheet, new facettes.FacetIndex(candidates),
      facetLanguage(ctx.language),
      {...facettes.DEFAULT_FACET_PARAMS, options: LIKE_QUESTION_OPTIONS});
}

/**
 * La même question pour « Une série comme… ». Pas de carte ici : les
 * étiquettes se comptent parmi les séries fichées qui se voient sur les
 * plateformes de la soirée, sauf celles déjà vues.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @param {number} anchorId La série choisie.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {TMDBContext} ctx Langue et pays de la requête en cours.
 * @return {Promise<facettes.FacetOption[]>} Les réponses possibles, ou aucune
 *   si la série n'a pas de fiche.
 */
async function seriesLikeQuestion(
    db: Firestore, uid: string, anchorId: number,
    situation: CineMatchSituationPayload, ctx: TMDBContext,
): Promise<facettes.FacetOption[]> {
  const pack = await loadSeriesFichePack(db);
  const sheet = pack?.get(anchorId);
  if (!pack || !sheet) return [];
  const [setup, offered] = await Promise.all([
    loadSeriesSetup(db, uid, situation, ctx),
    seriesOffers.loadOffered(db, ctx.region, situation.platformIds.map(Number))
        .catch((error) => {
          logger.warn('loadOffered failed', {error});
          return null;
        }),
  ]);
  const excluded = new Set([...setup.gallery.seenIds, anchorId,
    ...(setup.extraExcludedIds ?? [])]);
  const candidates = [...pack.values()].filter((series) =>
    !excluded.has(series.id) && (!offered || offered.has(series.id)));
  return facettes.facetOptions(sheet, new facettes.FacetIndex(candidates),
      facetLanguage(ctx.language),
      {...facettes.DEFAULT_FACET_PARAMS, options: LIKE_QUESTION_OPTIONS});
}

/** Une de plus que dans le questionnaire : on peut en choisir plusieurs. */
const LIKE_QUESTION_OPTIONS = 6;

/** Le moteur fiche n'a rien à ajouter : en mode `like`, la carte sert seule. */
const NO_FICHE_PICKS: PicksResult<EnrichedCandidate> = {
  picks: [], ranked: [], widened: null, anchor: null, sources: new Map(),
  enriched: new Map(),
};

/**
 * « Un film comme Prisoners » : les films de la carte qui lui ressemblent le
 * plus (voir `carte/like.ts`). Le film choisi peut être vu ou non, sur la
 * carte ou non. La galerie ne sert qu'à retirer les films vus.
 *
 * Redemander « un film comme » le même film donne les suivants, et non les
 * mêmes cinq : la moitié des films revenus entre le 1er et le 22 décembre
 * 2026 venaient de cette demande répétée. Les premiers reviennent après
 * leur repos (`engine.isResting`).
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {CineMatchSetup} setup La soirée (exposition, exclusions).
 * @param {PicksRequest} request Film choisi, nombre voulu.
 * @param {?Map<number, facettes.FilmFiche>} pack Les fiches écrites.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<?CartePicks>} Les films, ou null s'il n'y en a pas.
 */
async function runLikePicks(
    db: Firestore, rt: CarteRuntime, setup: CineMatchSetup,
    request: PicksRequest, pack: Map<number, facettes.FilmFiche> | null,
    ctx: TMDBContext,
): Promise<CartePicks | null> {
  const {carte} = rt;
  const anchorId = request.anchorId as number;
  const [anchor] = await chosenFiches(db, rt, [anchorId], ctx);
  if (!anchor) return null;
  const anchorRow = carte.index.get(anchorId) ?? null;
  // Un film ni sur la carte ni fiché n'a que sa fiche TMDB : elle sert
  // entière. Réduite au sujet, elle donnait des films sans rapport à
  // Compartiment tueurs, là où l'auteur et l'époque mènent à Z.
  const bare = anchorRow === null && !pack?.has(anchorId);
  const story = storyFiche(anchor);
  const similarityTo = bare ?
    (row: number) => rt.comparer.similarity(anchor, rt.fiches[row]) :
    (row: number) => rt.storyComparer.similarity(story, rt.stories[row]);
  const {seenIds} = setup.gallery;
  const filtered = carteCandidateRows(rt, {
    situation: setup.situation,
    excluded: new Set(
        [...seenIds, anchorId, ...(setup.extraExcludedIds ?? [])]),
    exposure: setup.exposure,
    now: setup.now,
    anchor,
    tweak: null,
    seenMakers: carteSeenMakers(rt, seenIds),
    count: request.count,
    avoid: setup.avoid ?? null,
  });
  // La saga d'un film gardé ne revient pas dans ses remplaçants.
  const keptSagas = new Set((request.like?.keepIds ?? []).map((id) => {
    const row = carte.index.get(id);
    return row !== undefined ? carte.films[row].collection : null;
  }));
  // Le remake du film choisi raconte la même histoire : The Upside n'apprend
  // rien à qui demande un film comme Intouchables. Un opus de la même saga
  // crédite aussi ces auteurs, lui reste.
  const makers = new Set(anchor.makers);
  const wanted = request.like?.facets ?? [];
  const close = closeLanguages(rt, pack, anchorId, seenIds);
  const {wanted: wantedWeight, origin} = carteLike.DEFAULT_LIKE_PARAMS;
  const bonusOf = (row: number): number => {
    const film = carte.films[row];
    const conforming = filtered.widened && filtered.conforming.has(film.id);
    return (conforming ? LIKE_CONFORMING_BONUS : 0) +
      wantedWeight * Math.sqrt(wanted.length) *
        facettes.wantedShare(pack?.get(film.id) ?? null, wanted) -
      origin * carteLike.originPenalty({voteCount: film.voteCount,
        language: filmLanguage(film, pack)}, close);
  };
  const slate = carteLike.likeSlate({
    carte,
    rows: filtered.rows.filter((row) => {
      const saga = carte.films[row].collection;
      if (saga !== null && keptSagas.has(saga)) return false;
      return (saga !== null && saga === anchor.collection) ||
        !fiche.isRemakeOfSeen(rt.fiches[row], makers);
    }),
    anchorRow,
    vector: anchorRow !== null ? carteEvening.vectorOf(carte, anchorRow) :
      carteEvening.foldIn(carte, similarityTo),
    similarityTo,
    keywordsTo: (row) =>
      rt.keywordComparer.similarity(story, rt.stories[row]),
    year: anchorRow !== null ? carte.films[anchorRow].year : anchor.decade,
    fiche: pack?.get(anchorId) ?? null,
    pack,
    index: pack ? packIndex(pack) : null,
    receptionOf: (row) => rt.reception[row],
    bonusOf,
    count: request.count,
  });
  const order = [...new Set([...slate.rows, ...slate.ranked])]
      .map((row) => carte.films[row].id);
  const enriched = await servableCarteFilms(db, rt, order, setup.situation,
      request.count + 4, ctx);
  const ordered = order.filter((id) => enriched.has(id));
  return ordered.length === 0 ? null :
    {ordered, enriched, propensity: new Map(), widened: filtered.widened};
}

/**
 * Les moteurs des cinq, réglés sans déploiement dans `config/cinematch`
 * (champ `engines`) : `carte` (la carte, la fiche en secours), `interleaved`
 * (les deux, entrelacés : la mesure B) ou `fiche`. Sans document, la carte.
 *
 * L'entrelacement était la règle jusqu'au 1er janvier 2027. Sur les mêmes
 * demandes simulées, la fiche tenait la réponse à la question des étiquettes
 * à 54 %, la carte à 88 %. Jugés à l'aveugle avant et après, les cinq passent
 * de 47 à 52 % de bons films (`scripts/simulation`). Décision de Pierre du
 * même jour.
 */
type CineMatchEngines = 'interleaved' | 'carte' | 'fiche';
let enginesCache: {value: CineMatchEngines; at: number} | null = null;

/**
 * Les moteurs en service, relus au plus toutes les dix minutes.
 * @param {Firestore} db Firestore.
 * @return {Promise<CineMatchEngines>} Les moteurs.
 */
async function cineMatchEngines(db: Firestore): Promise<CineMatchEngines> {
  if (enginesCache && Date.now() - enginesCache.at < 10 * 60 * 1000) {
    return enginesCache.value;
  }
  let value: CineMatchEngines = 'carte';
  try {
    const raw = (await db.doc('config/cinematch').get()).get('engines');
    if (raw === 'interleaved' || raw === 'fiche') value = raw;
  } catch (error) {
    logger.warn('cineMatchEngines failed', {error});
  }
  enginesCache = {value, at: Date.now()};
  return value;
}

/** Des films prêts à servir, avec le moteur qui a trouvé chacun. */
interface MixedPicks {
  drafted: carteSession.Drafted[];
  enrichedOf: (id: number) => EnrichedCandidate | undefined;
  /** Une ligne du journal par film, dans le même ordre. */
  served: Record<string, unknown>[];
  widened: engine.Widening | null;
}

/**
 * Les films de la fiche quand elle sert seule, sous la même forme.
 * @param {PicksResult<EnrichedCandidate>} result Le moteur de la fiche.
 * @return {MixedPicks} Les films.
 */
function fichePicks(result: PicksResult<EnrichedCandidate>): MixedPicks {
  const picks = result.picks
      .filter((pick) => result.enriched.has(pick.fiche.id));
  return {
    drafted: picks.map((pick) => ({id: pick.fiche.id, team: 'fiche'})),
    enrichedOf: (id) => result.enriched.get(id),
    served: picksHistoryFilms(picks, result.sources,
        (id) => result.enriched.get(id)?.title ?? null),
    widened: result.widened,
  };
}

/**
 * La part des places gardée aux films inclus quand la soirée accepte aussi
 * la location : trois sur cinq. Tout leur donner ferait disparaître la
 * location : une seule plateforme suffit à remplir les cinq.
 */
const INCLUDED_SHARE = 0.6;

/**
 * Les films inclus d'abord, puis ceux à louer. L'un comble ce que l'autre ne
 * remplit pas. Un film trouvé en élargissant à d'autres plateformes n'est pas
 * inclus : la location le remplace.
 * @param {MixedPicks} onPlatforms La recherche sur les plateformes.
 * @param {MixedPicks} toRent La recherche parmi les films à louer.
 * @param {number} count Nombre voulu.
 * @param {engine.Situation} situation La soirée.
 * @return {MixedPicks} Les films.
 */
function includedFirst(
    onPlatforms: MixedPicks, toRent: MixedPicks, count: number,
    situation: engine.Situation,
): MixedPicks {
  const asked = new Set(situation.platformIds.map(Number));
  const linesOf = (part: MixedPicks, wantsIncluded: boolean) =>
    part.drafted.flatMap((entry, at) => {
      const film = part.enrichedOf(entry.id);
      const isIncluded = film?.providerIds.some((id) => asked.has(id));
      return film && isIncluded === wantsIncluded ?
        [{entry, film, served: part.served[at],
          saga: film.fiche?.collection ?? null}] : [];
    });
  const included = linesOf(onPlatforms, true);
  const sagas = new Set(included.map((line) => line.saga));
  sagas.delete(null);
  const rented = linesOf(toRent, false)
      .filter((line) => !sagas.has(line.saga));
  const kept = Math.max(Math.ceil(count * INCLUDED_SHARE),
      count - rented.length);
  const first = included.slice(0, kept);
  const lines = [...first, ...rented.slice(0, count - first.length)];
  const films = new Map(lines.map((line) => [line.entry.id, line.film]));
  const duration = (first.length > 0 && onPlatforms.widened?.duration) ||
    (lines.length > first.length && toRent.widened?.duration) || false;
  return {
    drafted: lines.map((line) => line.entry),
    enrichedOf: (id) => films.get(id),
    served: lines.map((line, at) => ({...line.served, rank: at + 1})),
    widened: duration ? {duration, platforms: false} : null,
  };
}

/**
 * Entrelace les cinq de la fiche et ceux de la carte, ou sert la carte
 * d'abord et laisse la fiche combler ce qui manque.
 * @param {PicksResult<EnrichedCandidate>} fromFiche Le moteur de la fiche.
 * @param {CartePicks} fromCarte Le moteur de la carte.
 * @param {CarteRuntime} rt La carte, pour les sagas.
 * @param {number} count Nombre voulu.
 * @param {function(): number} random Tirage uniforme.
 * @param {boolean} carteFirst La carte d'abord.
 * @return {Object} Les films, leur moteur, leur fiche enrichie.
 */
function interleavePicks(
    fromFiche: PicksResult<EnrichedCandidate>, fromCarte: CartePicks,
    rt: CarteRuntime, count: number, random: () => number,
    carteFirst: boolean,
): MixedPicks {
  const ficheOrder = [...new Set([...fromFiche.picks, ...fromFiche.ranked]
      .map((pick) => pick.fiche.id)
      .filter((id) => fromFiche.enriched.has(id)))];
  const enrichedOf = (id: number) =>
    fromFiche.enriched.get(id) ?? fromCarte.enriched.get(id);
  const sagaOf = (id: number): number | null => {
    const row = rt.carte.index.get(id);
    if (row !== undefined) return rt.carte.films[row].collection;
    return enrichedOf(id)?.fiche?.collection ?? null;
  };
  const drafted = carteSession.teamDraft(carteFirst ? [] : ficheOrder,
      fromCarte.ordered, ['fiche', 'carte'], count, random, sagaOf);
  if (carteFirst && drafted.length < count) {
    const ids = new Set(drafted.map((entry) => entry.id));
    const sagas = new Set(drafted.map((entry) => sagaOf(entry.id)));
    sagas.delete(null);
    const spare = ficheOrder.filter((id) =>
      !ids.has(id) && !sagas.has(sagaOf(id)));
    drafted.push(...carteSession.teamDraft(spare, [], ['fiche', 'carte'],
        count - drafted.length, random, sagaOf));
  }
  const scores = new Map(fromFiche.ranked.map((pick) =>
    [pick.fiche.id, pick.score]));
  const served = drafted.map((entry, index) => ({
    id: entry.id,
    title: enrichedOf(entry.id)?.title ?? null,
    rank: index + 1,
    team: entry.team,
    source: entry.team === 'fiche' ?
      fromFiche.sources.get(entry.id) ?? 'catalogue' : 'carte',
    score: entry.team === 'fiche' ? scores.get(entry.id) ?? null : null,
    propensity: entry.team === 'carte' ?
      fromCarte.propensity.get(entry.id) ?? null : null,
  }));
  const teams = new Set(drafted.map((entry) => entry.team));
  const widenings = [
    teams.has('fiche') ? fromFiche.widened : null,
    teams.has('carte') ? fromCarte.widened : null,
  ].filter((w): w is engine.Widening => w !== null);
  const widened = widenings.length === 0 ? null : {
    duration: widenings.some((w) => w.duration),
    platforms: widenings.some((w) => w.platforms),
  };
  return {drafted, enrichedOf, served, widened};
}

/**
 * Une même plateforme sous ses identifiants selon les pays : Prime Video est
 * 119 en France et 9 aux États-Unis. Le compte n'en garde qu'un.
 */
const SAME_SERVICE_IDS = [['9', '119'], ['531', '2303'], ['1899', '384']];

/**
 * Les plateformes déclarées du compte : elles tiennent lieu de soirée pour
 * la règle des écrans, posée avant que l'app n'envoie la sienne.
 * @param {DocumentReference} userRef Le compte.
 * @param {string} watchRegion Le pays de la requête.
 * @return {Promise<CineMatchSituationPayload>} Une soirée par défaut.
 */
async function defaultSituation(
    userRef: DocumentReference, watchRegion: string,
): Promise<CineMatchSituationPayload> {
  const snap = await userRef.collection('preferences').doc('home').get();
  const raw = snap.get('preferredPlatformIDs');
  return parseCineMatchSituation({
    platformIds: [...new Set((Array.isArray(raw) ? raw : []).flatMap(
        (id) => SAME_SERVICE_IDS.find((ids) => ids.includes(id)) ?? [id]))],
    watchRegion,
  });
}

/**
 * L'écran « Un film proche de… » sur la carte : six films de la galerie
 * dans le style, tirés dans le nuage du soir, les films montrés ces
 * quatorze derniers jours en dernier recours. Après « Pas ceux-là », le
 * nuage s'éloigne des six refusés avant de tirer les suivants.
 * @param {CarteRuntime} rt La carte.
 * @param {string} uid Le compte.
 * @param {CarteGallery} gallery La galerie.
 * @param {StarterFilm[]} members Les films du style.
 * @param {Set<number>} shownIds Les films déjà montrés pendant la visite.
 * @param {Set<number>} recent Les films montrés ces quatorze jours.
 * @param {Array<Object>} events Le journal de la soirée.
 * @param {string} seed La graine du tirage.
 * @return {Object} Les films retenus, et si la liste a repris du début.
 */
function carteStarters(
    rt: CarteRuntime, uid: string, gallery: CarteGallery,
    members: StarterFilm[], shownIds: Set<number>, recent: Set<number>,
    events: Record<string, unknown>[], seed: string,
): {films: StarterFilm[]; restarted: boolean} {
  const {carte} = rt;
  const unseen = members.filter((film) => !shownIds.has(film.id));
  const restarted = shownIds.size > 0 && unseen.length === 0;
  const pool = restarted || shownIds.size === 0 ? members : unseen;
  // « Pas ceux-là » : la page en cours est un refus des six précédents.
  const touches = carteSession.touchesFromJournal(
      shownIds.size > 0 && !restarted ?
        [...events, {type: 'starters', served: [], afterShown: shownIds.size}] :
        events,
      {anchorId: null, secondId: null, refusedIds: []});
  const point = carteEveningPoint(rt, gallery, touches, (id) => {
    const row = carte.index.get(id);
    return row === undefined ? null : carteEvening.vectorOf(carte, row);
  });
  const random = engine.seededRandom(`${uid}:${seed}`);
  const rowsOf = (films: StarterFilm[]) => films
      .map((film) => carte.index.get(film.id))
      .filter((row): row is number => row !== undefined);
  const fresh = pool.filter((film) => !recent.has(film.id));
  const picked = carteEvening.drawScreen(carte, rowsOf(fresh), point,
      STARTERS_PER_PAGE, CARTE_EVENING, random);
  if (picked.length < STARTERS_PER_PAGE) {
    const rested = pool.filter((film) => recent.has(film.id));
    picked.push(...carteEvening.drawScreen(carte, rowsOf(rested), point,
        STARTERS_PER_PAGE - picked.length, CARTE_EVENING, random));
  }
  const byId = new Map(members.map((film) => [film.id, film]));
  const films = picked.map((row) => byId.get(carte.films[row].id))
      .filter((film): film is StarterFilm => film !== undefined);
  // Les films absents de la carte complètent, coups de cœur d'abord.
  if (films.length < STARTERS_PER_PAGE) {
    const taken = new Set(films.map((film) => film.id));
    const rest = pool
        .filter((film) => !taken.has(film.id) && !carte.index.has(film.id))
        .sort((a, b) => Number(b.loved) - Number(a.loved) || a.id - b.id);
    films.push(...rest.slice(0, STARTERS_PER_PAGE - films.length));
  }
  return {films, restarted};
}

/**
 * L'écran « Plutôt du côté de… » sur la carte : six voisins du film choisi
 * dans la galerie, tirés dans le nuage resserré. L'écran ne paraît que si
 * la réponse probable change au moins trois des cinq ; les retouches de
 * « Comme Heat, mais… » aussi.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {string} uid Le compte.
 * @param {CarteGallery} gallery La galerie.
 * @param {number} nearId Le film choisi.
 * @param {?string} eveningId La soirée.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<?Object>} `{near, films, tweaks}` et ce qu'il faut
 *   journaliser, ou null si le film choisi n'a pas de position.
 */
async function carteNear(
    db: Firestore, rt: CarteRuntime, uid: string, gallery: CarteGallery,
    nearId: number, eveningId: string | null, ctx: TMDBContext,
): Promise<{response: Record<string, unknown>;
  journal: Record<string, unknown>} | null> {
  const {carte} = rt;
  const userRef = db.collection('users').doc(uid);
  const [events, situation] = await Promise.all([
    eveningEvents(userRef, eveningId),
    defaultSituation(userRef, ctx.region),
  ]);
  // Le second film n'est pas encore choisi : l'écran le demande.
  const touches = carteSession.touchesFromJournal(events,
      {anchorId: nearId, secondId: null, refusedIds: []})
      .filter((t) => t.kind !== 'same' && t.kind !== 'second');
  const [vectorFor, chosen] = await Promise.all([
    carteVectors(db, rt, [nearId, ...touches.flatMap((t) => t.shown)], ctx),
    chosenFiches(db, rt, [nearId], ctx),
  ]);
  const anchorVector = vectorFor(nearId);
  const anchor = chosen[0];
  if (!anchorVector || !anchor) return null;
  const point = carteEveningPoint(rt, gallery, touches, vectorFor);

  const norm = Math.hypot(...anchorVector) || 1;
  const pool = gallery.films
      .filter((film) => film.id !== nearId)
      .map((film) => carte.index.get(film.id))
      .filter((row): row is number => row !== undefined)
      .map((row) => ({row, near: carteModel.proximityTo(carte, row,
          anchorVector, norm)}))
      .sort((a, b) => b.near - a.near || a.row - b.row)
      .slice(0, CARTE_NEAR_POOL)
      .map((entry) => entry.row);
  const nearRows = carteEvening.drawScreen(carte, pool, point,
      STARTERS_PER_PAGE, CARTE_EVENING,
      engine.seededRandom(`${uid}:${eveningId ?? ''}:near:${nearId}`));
  const nearIds = nearRows.map((row) => carte.films[row].id);

  const filtered = carteCandidateRows(rt, {
    situation,
    excluded: new Set([...gallery.seen, nearId]),
    exposure: new Map(),
    now: Date.now(),
    anchor,
    tweak: null,
    seenMakers: carteSeenMakers(rt, gallery.seen),
    count: 5,
  });
  const pack = await loadFichePack(db).catch((error) => {
    logger.error('loadFichePack failed', {error});
    return null;
  });
  const loved = lovedClosenessOf(rt, gallery, pack, [nearId]);
  const candidates = carteCandidates(rt, filtered, [anchor], pack, null, null,
      loved);
  const base = carteEvening.expectedSlate(carte, candidates, point, 5,
      CARTE_EVENING);

  // « Tu veux retrouver quoi de Heat ? » remplace « Plutôt du côté de… ? »
  // dès que le film a une fiche et au moins deux facettes qui départagent
  // les candidats de la soirée. Sinon, l'écran du second film reste.
  const anchorFiche = pack?.get(nearId) ?? null;
  const facetOptions = pack && anchorFiche ?
    facettes.facetOptions(anchorFiche, new facettes.FacetIndex(filtered.rows
        .map((row) => pack.get(carte.films[row].id))
        .filter((f): f is facettes.FilmFiche => f !== undefined)),
    facetLanguage(ctx.language)) : [];
  const facetsAsked = facetOptions.length >= 2;

  let change = 0;
  if (!facetsAsked && nearRows.length >= 2) {
    const shown = [...nearIds, nearId];
    const answers = shown.map((id) => {
      const touch: carteSession.Touch = id === nearId ?
        {kind: 'same', shown, chosen: nearId} :
        {kind: 'second', shown, chosen: id};
      const next = carteEveningPoint(rt, gallery, [...touches, touch],
          vectorFor);
      const row = carte.index.get(id) as number;
      const sheets = id === nearId ? [anchor] : [anchor, rt.fiches[row]];
      return carteEvening.expectedSlate(carte,
          id === nearId ? candidates :
            carteCandidates(rt, filtered, sheets, pack, null, null, loved),
          next, 5, CARTE_EVENING);
    });
    const vectors = shown.map((id) => vectorFor(id) as Float64Array);
    const probabilities = carteEvening.choiceProbabilities(point, vectors,
        CARTE_EVENING).slice(0, -1);
    change = carteEvening.expectedChange(base, answers, probabilities);
  }
  // Quatre questions fixes, annoncées (décision de Pierre du 13 novembre
  // 2026) : l'écran du second film est toujours posé quand il a de quoi
  // l'être, même si le moteur prévoit qu'il change peu les cinq. Une question
  // qui apparaît un soir sur trois, la personne ne sait pas à quoi elle sert.
  // L'effet prévu reste au journal.
  const asked = !facetsAsked && nearRows.length >= 2;

  // Une retouche n'est proposée que si elle change au moins trois films.
  const sheet = pack?.get(nearId) ?? null;
  const sensible = sensibleTweaks(anchor, sheet);
  const tweaks = sensible
      .filter((tweak) => {
        const kept = carteCandidateRows(rt, {
          situation,
          excluded: new Set([...gallery.seen, nearId]),
          exposure: new Map(),
          now: Date.now(),
          anchor,
          tweak,
          pack,
          seenMakers: carteSeenMakers(rt, gallery.seen),
          count: 5,
        });
        if (kept.rows.length === filtered.rows.length) return false;
        const slate = carteEvening.expectedSlate(carte,
            carteCandidates(rt, kept, [anchor], pack, tweak, null, loved),
            point, 5, CARTE_EVENING);
        return slate.filter((row) => !base.includes(row)).length >=
          CARTE_SCREEN_MIN_CHANGE;
      });

  const byId = new Map(gallery.films.map((film) => [film.id, film]));
  const films = asked ? nearIds
      .map((id) => byId.get(id))
      .filter((film): film is StarterFilm => film !== undefined) : [];
  return {
    response: {
      near: nearId,
      films: films.map((film) => starterFilmJSON(film)),
      facets: facetOptions.map((option) => ({
        key: option.key, label: option.label,
      })),
      tweaks,
    },
    journal: {
      type: 'near',
      anchorId: nearId,
      served: films.map((film) => film.id),
      facets: facetOptions.map((option) => ({
        key: option.key, carriers: option.carriers,
      })),
      tweaks,
      engine: 'carte',
      drawn: facetsAsked ? [] : nearIds,
      expectedChange: Math.round(change * 100) / 100,
      skipped: !asked && !facetsAsked,
    },
  };
}

/**
 * La proposition du jour par la carte : le goût durable, un tirage du jour,
 * le premier film servable.
 * @param {Firestore} db Firestore.
 * @param {CarteRuntime} rt La carte.
 * @param {string} uid Le compte.
 * @param {CineMatchSituationPayload} situation La soirée.
 * @param {string} day Le jour, à Paris.
 * @param {?number} seenId Le film du jour que la personne vient de ranger
 *   dans sa galerie, écarté même si la galerie ne le montre pas encore.
 * @param {number[]} refused Les films écartés pour toujours.
 * @param {TMDBContext} ctx Jeton et langue de la requête en cours.
 * @return {Promise<?Object>} Le film et sa probabilité d'affichage.
 */
async function carteDaily(
    db: Firestore, rt: CarteRuntime, uid: string,
    situation: CineMatchSituationPayload, day: string, seenId: number | null,
    refused: number[], ctx: TMDBContext,
): Promise<{candidate: EnrichedCandidate; propensity: number | null} | null> {
  const userRef = db.collection('users').doc(uid);
  const now = Date.now();
  const [gallery, exposure, pack] = await Promise.all([
    loadCarteGallery(userRef),
    loadExposure(userRef, 'film', now),
    loadFichePack(db).catch((error) => {
      logger.error('loadFichePack failed', {error});
      return null;
    }),
  ]);
  const point = carteEveningPoint(rt, gallery, [], () => null);
  const filtered = carteCandidateRows(rt, {
    situation,
    excluded: new Set([...gallery.seen, ...refused,
      ...(seenId === null ? [] : [seenId])]),
    exposure,
    now,
    anchor: null,
    tweak: null,
    seenMakers: carteSeenMakers(rt, gallery.seen),
    count: 5,
  });
  const slate = carteEvening.drawSlate(rt.carte,
      carteCandidates(rt, filtered, [], pack, null, null,
          lovedClosenessOf(rt, gallery, pack, [])), point, 5, CARTE_EVENING,
      engine.seededRandom(`${uid}:${day}:daily`), CARTE_PROPENSITY_DRAWS);
  const order = [...slate.rows,
    ...slate.ranked.filter((row) => !slate.rows.includes(row))]
      .map((row) => rt.carte.films[row].id);
  const enriched = await servableCarteFilms(db, rt, order, situation, 1, ctx);
  const id = order.find((candidate) => enriched.has(candidate));
  if (id === undefined) return null;
  const row = rt.carte.index.get(id) as number;
  return {
    candidate: enriched.get(id) as EnrichedCandidate,
    propensity: slate.propensity.get(row) ?? null,
  };
}

/* ===================================================================== *
 *  « Lequel est le plus sombre ? »
 *
 *  Deux films de la galerie, une fois par jour au plus, aux moments calmes
 *  seulement : l'app la pose après l'avis du lendemain, jamais pendant une
 *  soirée. Les réponses apprennent l'axe « léger ou sombre » de la carte
 *  (`carte/axes.ts`) ; la question s'arrête d'elle-même quand l'axe a passé
 *  ses trois contrôles. Elles sont rangées sans compte : une paire de films
 *  et le film désigné, rien d'autre.
 * ===================================================================== */

/** Les films de la galerie parmi lesquels se tire la paire. */
const AXIS_QUESTION_POOL = 40;
/** Les paires essayées avant d'en garder une. */
const AXIS_QUESTION_TRIES = 40;
/** Au-delà, deux films se ressemblent trop pour qu'on les compare. */
const AXIS_QUESTION_MAX_PROXIMITY = 0.9;

/**
 * La question du jour, s'il y en a une : `{question: null}` quand l'axe est
 * appris, qu'elle a déjà été posée aujourd'hui, ou que la galerie n'a pas
 * deux films de la carte avec une affiche.
 *
 * Tant que l'axe n'a pas de direction, la paire est tirée au hasard parmi
 * les films les mieux connus de la galerie (coups de cœur, puis nombre de
 * votes). Dès qu'il en a une, on garde la paire dont l'ordre est le plus
 * incertain : c'est elle qui lui apprend le plus.
 */
export const getAxisQuestion = onRequest(
    {invoker: 'public', timeoutSeconds: 30, ...CARTE_RUN},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;
        const db = getAdmin().firestore();
        const userRef = db.collection('users').doc(uid);
        const today = parisDay(new Date());
        const rt = await loadCarteRuntime(db).catch(() => null);
        const axis = rt?.carte.axes?.dark;
        if (!rt || axis?.validated) {
          res.status(200).json({question: null});
          return;
        }
        const limitRef = userRef.collection('limits').doc('axisQuestion');
        const [limit, gallery] = await Promise.all([
          limitRef.get(), loadCarteGallery(userRef),
        ]);
        if (limit.get('day') === today) {
          res.status(200).json({question: null});
          return;
        }
        const {carte} = rt;
        const pool = gallery.films
            .filter((film) => film.posterPath && carte.index.has(film.id))
            .sort((a, b) => Number(b.loved) - Number(a.loved) ||
              carte.films[carte.index.get(b.id) as number].voteCount -
              carte.films[carte.index.get(a.id) as number].voteCount)
            .slice(0, AXIS_QUESTION_POOL);
        if (pool.length < 2) {
          res.status(200).json({question: null});
          return;
        }
        const along = axis?.direction ?
          carteAxes.projections(carte, axis.direction) : null;
        const random = engine.seededRandom(`${uid}:${today}:axis`);
        let best: [StarterFilm, StarterFilm] | null = null;
        let bestValue = Infinity;
        for (let t = 0; t < AXIS_QUESTION_TRIES; t++) {
          const i = Math.floor(random() * pool.length);
          const j = Math.floor(random() * pool.length);
          if (i === j) continue;
          const ra = carte.index.get(pool[i].id) as number;
          const rb = carte.index.get(pool[j].id) as number;
          const saga = carte.films[ra].collection;
          if (saga !== null && saga === carte.films[rb].collection) continue;
          if (carteModel.proximity(carte, ra, rb) >
              AXIS_QUESTION_MAX_PROXIMITY) continue;
          const value = along ? Math.abs(along[ra] - along[rb]) : t;
          if (value < bestValue) {
            best = [pool[i], pool[j]];
            bestValue = value;
          }
        }
        if (!best) {
          res.status(200).json({question: null});
          return;
        }
        await limitRef.set({
          day: today, a: best[0].id, b: best[1].id, askedAt: Timestamp.now(),
        });
        res.status(200).json({question: {
          axis: 'dark',
          films: best.map((film) => starterFilmJSON(film)),
        }});
      } catch (error) {
        logger.error('getAxisQuestion failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * La réponse à la question du jour : `darkerId`, le film désigné, ou null
 * pour « Pareil ». Seule la paire posée aujourd'hui est acceptée, et une
 * seule fois : on ne peut pas remplir l'axe de réponses inventées.
 */
export const recordAxisAnswer = onRequest(
    {invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const a = Number(body.a);
        const b = Number(body.b);
        const darkerRaw = body.darkerId;
        const darker = darkerRaw === null ? null : Number(darkerRaw);
        if (body.axis !== 'dark' || !Number.isInteger(a) ||
            !Number.isInteger(b) ||
            (darker !== null && darker !== a && darker !== b)) {
          res.status(400).json({error: 'invalid_answer'});
          return;
        }
        const db = getAdmin().firestore();
        const limitRef = db.collection('users').doc(uid)
            .collection('limits').doc('axisQuestion');
        const limit = await limitRef.get();
        const asked = [limit.get('a'), limit.get('b')];
        if (limit.get('day') !== parisDay(new Date()) ||
            limit.get('answeredAt') !== undefined ||
            !asked.includes(a) || !asked.includes(b) || a === b) {
          res.status(409).json({error: 'no_question'});
          return;
        }
        const now = Timestamp.now();
        await Promise.all([
          db.collection(carteStore.AXIS_ANSWERS).add({
            axis: 'dark', a, b, darker, at: now,
          }),
          limitRef.set({answeredAt: now}, {merge: true}),
        ]);
        res.status(200).json({ok: true});
      } catch (error) {
        logger.error('recordAxisAnswer failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/* ===================================================================== *
 *  Les chiffres de l'app (voir `metrics.ts`)
 * ===================================================================== */

/**
 * Une visite. L'app l'envoie à l'ouverture et au retour après une absence ;
 * le serveur écarte celle qui suit la précédente de moins de 30 minutes.
 */
export const recordVisit = onRequest(
    {invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;
        const version = (req.body as Record<string, unknown> | undefined)
            ?.appVersion;
        const db = getAdmin().firestore();
        // L'app qui sait montrer le délai de la watchlist le dit à chaque
        // visite, comptée ou non. Un échec ici ne coûte pas la visite : la
        // suivante réessaie.
        if (req.body?.watchlistExpiry === true) {
          await watchlistExpiry.activate(db.collection('users').doc(uid))
              .catch((error) =>
                logger.error('watchlist activation failed', {uid, error}));
        }
        const counted = await metrics.countVisit(db,
            db.collection('users').doc(uid),
            typeof version === 'string' ? version.slice(0, 32) : null);
        res.status(200).json({ok: true, counted});
      } catch (error) {
        logger.error('recordVisit failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Les totaux de la veille, chaque matin, dans `metrics/{jour}`. */
export const computeDailyMetrics = onSchedule(
    {
      schedule: 'every day 05:00',
      timeZone: 'Europe/Paris',
      timeoutSeconds: 1800,
      memory: '512MiB',
      retryCount: 2,
    },
    async () => {
      const {firestore, auth} = getAdmin();
      const result = await metrics.runDailyMetrics(firestore(), auth());
      logger.info('computeDailyMetrics done',
          {day: result.day, accounts: result.accounts});
    },
);

/* ===================================================================== *
 *  Les 90 jours de la watchlist (voir `watchlist-expiry.ts`)
 * ===================================================================== */

/**
 * Retire les titres arrivés au bout de leurs 90 jours et annonce ceux qui
 * partent dans trois jours ou moins.
 *
 * À 18 h, à l'heure de chacun : hors de la nuit des notifications, avant le
 * choix du film du soir, et une heure avant la question du lendemain que
 * l'app programme à 19 h. La tâche passe donc toutes les heures, et ne traite
 * que les comptes dont c'est le tour.
 */
const WATCHLIST_NOTICE_HOUR = 18;
export const expireWatchlists = onSchedule(
    {
      schedule: '0 * * * *',
      timeZone: 'Europe/Paris',
      secrets: [tmdbApiKey],
      timeoutSeconds: 540,
      memory: '512MiB',
      retryCount: 2,
    },
    async (event) => {
      const db = getAdmin().firestore();
      const {accounts, clock} = await localClocks(db, event.scheduleTime);
      const isTurn = (uid: string) =>
        clock(uid).hour === WATCHLIST_NOTICE_HOUR;
      // Un compte sans appareil suit l'heure de Paris : `clock('')`.
      if (!isTurn('') && !accounts.some(isTurn)) return;
      const ctx = backgroundTMDB();
      const readSeason = async (tvId: number, season: number) =>
        series.summarizeSeason(
            (await tmdbGET(`/tv/${tvId}/season/${season}`, {}, ctx)).episodes,
            todayISO());
      // Une fois par jour, au passage de Paris. Le temps d'écran ne vaut pas
      // de priver la watchlist de son passage.
      if (isTurn('')) {
        await watchTime.settleSeasons(db, readSeason, todayISO()).then(
            (seasons) => logger.info('settleSeasons done', seasons),
            (error) => logger.error('settleSeasons failed', {error}),
        );
      }
      const result = await watchlistExpiry.sweep(db, {
        isTurn,
        season: readSeason,
        announce: (uid, {count, text}) => notify(uid, {
          type: 'watchlistExpiry',
          fromUid: null,
          text,
          data: {type: 'watchlistExpiry', route: 'watchlist',
            count: String(count)},
          threadId: 'watchlist',
          collapseId: 'watchlist-expiry',
        }),
      });
      logger.info('expireWatchlists done', result);
    },
);

/* ===================================================================== *
 *  Mon hall of fame (voir `hall-of-fame.ts`)
 * ===================================================================== */

/**
 * Durée de vie d'une filmographie. La tâche du matin relit celles des halls :
 * un jour et demi les couvre d'un passage à l'autre, même en retard.
 */
const ARTIST_TTL_MS = 36 * 3600 * 1000;
/** Filmographies lues ou rebâties de front. */
const ARTIST_CONCURRENCY = 5;
/** Un film reste « nouveau » ce nombre de jours après sa sortie. */
const HALL_FRESH_DAYS = 30;
/** Sorties détaillées par artiste, avec titre et affiche. */
const HALL_RELEASES_PER_ARTIST = 3;
/** Filmographie d'un artiste proche du hall : elle bouge peu. */
const NEAR_TTL_MS = 7 * 24 * 3600 * 1000;
/**
 * Temps accordé à un passage pour interroger TMDB. La première fois, une
 * galerie de 400 films demande un millier d'appels : 37 secondes d'attente,
 * mesurées le 17 décembre 2026. Passé ce délai, on rend ce qu'on a trouvé
 * avec `partial`, et l'app demande la suite.
 */
const HALL_PASS_MS = 4000;
/** Dont, pour les génériques : il en reste pour trouver des artistes. */
const HALL_FILMS_MS = 2000;
/** Génériques lus de front : des réponses légères. */
const HALL_FILMS_AT_ONCE = 30;
/** Personnes lues de front : des réponses lourdes, sur un processeur. */
const HALL_PEOPLE_AT_ONCE = 16;
/** Filmographies anciennes relues au plus en un passage. */
const HALL_REFRESH_PER_PASS = 8;
/** Entrées du hall dont on lit les sorties de front. */
const HALL_ENTRIES_AT_ONCE = 20;
/** Artistes « bientôt » rendus au plus. */
const HALL_NEAR_MAX = 60;
/** Les estimations se refont au bout d'un mois. */
const HALL_FAR_TTL_MS = 30 * 24 * 3600 * 1000;
/** Artistes du hall qui nourrissent la rangée de l'accueil, au plus. */
const HALL_HOME_ARTISTS = 30;
/** Artistes vérifiés ou comptés en une requête, au plus. */
const HALL_IDS_MAX = 20;

/**
 * Le hall d'un compte.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @return {CollectionReference} `users/{uid}/hallOfFame`.
 */
function hallRef(db: Firestore, uid: string): CollectionReference {
  return db.collection('users').doc(uid).collection('hallOfFame');
}

/** Une filmographie rangée, et quand elle a été lue. */
interface StoredArtist {
  artist: hallOfFame.Artist;
  readAt: number;
}

/**
 * Relit une filmographie rangée.
 * @param {DocumentSnapshot} snap `artists/{personId}`.
 * @return {StoredArtist | null} La filmographie, ou null.
 */
function readStoredArtist(snap: DocumentSnapshot): StoredArtist | null {
  const artist = snap.get('artist') as hallOfFame.Artist | undefined;
  return artist ? {artist, readAt: millisOf(snap.get('readAt')) ?? 0} : null;
}

/**
 * Des filmographies rangées, en un seul aller-retour.
 * @param {Firestore} db Firestore.
 * @param {number[]} ids Les personnes.
 * @return {Promise<Map<number, StoredArtist>>} Celles qu'on a.
 */
async function storedArtists(
    db: Firestore, ids: number[],
): Promise<Map<number, StoredArtist>> {
  const found = new Map<number, StoredArtist>();
  if (ids.length === 0) return found;
  const artists = db.collection('artists');
  const snaps = await db.getAll(...ids.map((id) => artists.doc(String(id))));
  for (const snap of snaps) {
    const stored = readStoredArtist(snap);
    if (stored) found.set(Number(snap.id), stored);
  }
  return found;
}

/**
 * Une lecture TMDB qui ne passe pas par le cache en mémoire.
 *
 * Pour les lectures de masse dont on range le résultat : un premier hall en
 * demande un millier, et le cache n'a que 300 places. Il y perdait les listes
 * de l'accueil et les fiches, que tout le monde attendait ensuite de nouveau.
 * @param {string} path Chemin TMDB.
 * @param {Record<string, string>} query Paramètres.
 * @return {Promise<Record<string, unknown>>} La réponse, en français.
 */
function tmdbOnce(
    path: string, query: Record<string, string>,
): Promise<Record<string, unknown>> {
  const params = new URLSearchParams({language: DEFAULT_LANGUAGE, ...query});
  return tmdbFetch(`${TMDB_BASE}${path}?${params}`, tmdbApiKey.value());
}

/** La filmographie et les données de la personne en une réponse. */
const PERSON_QUERY = {append_to_response: 'combined_credits'};

/**
 * Lit une filmographie chez TMDB et la range.
 * @param {Firestore} db Firestore.
 * @param {number} personId La personne.
 * @param {?hallOfFame.Artist} known La version rangée.
 * @param {Object} person Sa page TMDB en français, si on l'a déjà.
 * @return {Promise<hallOfFame.Artist>} La filmographie. Lève si TMDB échoue
 *   et que rien n'est rangé.
 */
async function buildArtist(
    db: Firestore, personId: number, known: hallOfFame.Artist | null,
    person?: Record<string, unknown>,
): Promise<hallOfFame.Artist> {
  try {
    // En français quelle que soit la personne : TMDB rend alors les dates de
    // sortie françaises, et rien de rangé ici ne s'affiche.
    const artist = await hallOfFame.readArtist(
        person ?? await tmdbGET(`/person/${personId}`, PERSON_QUERY,
            backgroundTMDB()),
        tmdbOnce, todayISO(), known);
    await db.collection('artists').doc(String(personId))
        .set({artist, readAt: Timestamp.now()});
    return artist;
  } catch (error) {
    // Une filmographie d'hier vaut mieux qu'un hall vide.
    if (!known) throw error;
    logger.warn('artist refresh failed', {personId, error});
    return known;
  }
}

/**
 * La filmographie d'une personne, rangée dans `artists/{personId}`.
 * @param {Firestore} db Firestore.
 * @param {number} personId La personne.
 * @param {number} maxAgeMs Âge au-delà duquel elle est relue chez TMDB.
 * @return {Promise<hallOfFame.Artist>} La filmographie. Lève si TMDB échoue
 *   et que rien n'est rangé.
 */
async function artistOf(
    db: Firestore, personId: number, maxAgeMs = ARTIST_TTL_MS,
): Promise<hallOfFame.Artist> {
  const stored = readStoredArtist(
      await db.collection('artists').doc(String(personId)).get());
  if (stored && Date.now() - stored.readAt < maxAgeMs) return stored.artist;
  return buildArtist(db, personId, stored?.artist ?? null);
}

/**
 * Ce que le hall tire de TMDB et garde pour tous les comptes, dans
 * `tmdbCache` : les personnes d'un film (`leads-{film}`), les titres d'une
 * personne au plus large (`rough-{personne}`). Deux comptes ont vu les mêmes
 * films connus : le second n'a presque plus rien à demander.
 *
 * Rangés dans cette collection pour sa règle d'effacement (`expireAt`) et
 * son champ sans index (`body`).
 */
type HallShared = 'leads' | 'rough';

/** Un générique ne bouge plus ; une carrière avance de quelques films. */
const HALL_SHARED_MS: Readonly<Record<HallShared, number>> = {
  leads: 90 * 24 * 3600 * 1000,
  rough: 30 * 24 * 3600 * 1000,
};

/**
 * Relit ce qui est gardé pour tous, en un seul aller-retour.
 * @param {Firestore} db Firestore.
 * @param {HallShared} kind Génériques ou titres.
 * @param {Array} ids Films ou personnes.
 * @return {Promise<Map>} Les listes gardées.
 */
async function readHallShared<T>(
    db: Firestore, kind: HallShared, ids: (string | number)[],
): Promise<Map<string, T[]>> {
  const found = new Map<string, T[]>();
  if (ids.length === 0) return found;
  const store = db.collection('tmdbCache');
  const snaps = await db.getAll(...ids.map((id) => store.doc(`${kind}-${id}`)));
  snaps.forEach((snap, index) => {
    // Firestore efface avec un jour ou deux de retard.
    const isKept = (millisOf(snap.get('expireAt')) ?? 0) > Date.now();
    if (isKept) found.set(String(ids[index]), JSON.parse(snap.get('body')));
  });
  return found;
}

/** Écritures par lot : la limite de Firestore est à 500. */
const HALL_BATCH = 400;

/**
 * Garde pour tous ce qui vient d'être lu. Un échec ne coûte qu'une relecture.
 * @param {Firestore} db Firestore.
 * @param {HallShared} kind Génériques ou titres.
 * @param {Map} read Les listes lues.
 * @return {Promise<void>} Une fois écrites.
 */
async function writeHallShared(
    db: Firestore, kind: HallShared, read: Map<string, (string | number)[]>,
): Promise<void> {
  const store = db.collection('tmdbCache');
  const expireAt = Timestamp.fromMillis(Date.now() + HALL_SHARED_MS[kind]);
  const all = [...read];
  const commits: Promise<unknown>[] = [];
  for (let start = 0; start < all.length; start += HALL_BATCH) {
    const batch = db.batch();
    for (const [id, list] of all.slice(start, start + HALL_BATCH)) {
      batch.set(store.doc(`${kind}-${id}`),
          {body: JSON.stringify(list), expireAt});
    }
    commits.push(batch.commit());
  }
  try {
    await Promise.all(commits);
  } catch (error) {
    logger.warn('hall store: write failed', {kind, error});
  }
}

/**
 * Les titres qui comptent, tels que l'app les compare à sa galerie.
 * @param {hallOfFame.Artist} artist La filmographie.
 * @return {Object[]} Type, identifiant, saisons.
 */
function countedJSON(artist: hallOfFame.Artist): Record<string, unknown>[] {
  return hallOfFame.countedTitles(artist, todayISO())
      .map(({type, id, seasons}) => ({media_type: type, id, seasons}));
}

/**
 * Les films d'un artiste sortis depuis un mois ou à venir, avec le titre et
 * l'affiche dans la langue de la requête. Les plus proches d'aujourd'hui.
 * @param {hallOfFame.Artist} artist La filmographie.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<Object[]>} Les sorties, la plus ancienne d'abord.
 */
async function artistReleases(
    artist: hallOfFame.Artist, ctx: TMDBContext,
): Promise<Record<string, unknown>[]> {
  const today = todayISO();
  const since = hallOfFame.shifted(today, -HALL_FRESH_DAYS);
  const near = artist.titles
      .filter((title) => title.type === 'movie' &&
        title.date !== null && title.date >= since)
      .sort((a, b) => (a.date as string) < (b.date as string) ? -1 : 1)
      .slice(0, HALL_RELEASES_PER_ARTIST);
  const found = await Promise.all(near.map(async (title) => {
    try {
      const film = await tmdbShared(`/movie/${title.id}`, {}, ctx);
      return {
        media_type: 'movie',
        id: title.id,
        title: film.title ?? '',
        overview: film.overview || null,
        poster_path: film.poster_path ?? null,
        vote_average: film.vote_average ?? null,
        vote_count: film.vote_count ?? null,
        genre_ids: Array.isArray(film.genres) ?
          (film.genres as {id: number}[]).map((genre) => genre.id) : [],
        release_date: title.date,
        kind: title.kind,
        is_out: (title.date as string) <= today,
      };
    } catch (error) {
      logger.warn('artist release failed', {id: title.id, error});
      return null;
    }
  }));
  return found.filter((row): row is NonNullable<typeof row> => row !== null);
}

/**
 * Dit si un compte a vu tous les films et toutes les saisons d'un artiste.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @param {hallOfFame.Artist} artist La filmographie.
 * @return {Promise<boolean>} Vrai si rien ne manque.
 */
async function hasSeenAll(
    db: Firestore, uid: string, artist: hallOfFame.Artist,
): Promise<boolean> {
  const ids = hallOfFame.countedTitles(artist, todayISO())
      .flatMap(hallOfFame.galleryIds);
  if (ids.length === 0) return false;
  const gallery = db.collection('users').doc(uid).collection('gallery');
  const snaps = await db.getAll(
      ...ids.map((id) => gallery.doc(id)), {fieldMask: ['mediaType']});
  return snaps.every((snap) => snap.exists);
}

/**
 * Un artiste et les titres qui comptent, sans ses sorties.
 * @param {hallOfFame.Artist} artist La filmographie.
 * @return {Object} La personne, telle que l'app la lit.
 */
function artistJSON(artist: hallOfFame.Artist): Record<string, unknown> {
  return {
    id: artist.personId,
    name: artist.name,
    profile_path: artist.profilePath,
    gender: artist.gender,
    role: artist.role,
    titles: countedJSON(artist),
  };
}

/**
 * Met une place du hall d'accord avec la galerie : fait entrer l'artiste dont
 * on a vu assez de films, sort celui dont on a retiré des films.
 * @param {DocumentReference} ref Sa place, `users/{uid}/hallOfFame/{id}`.
 * @param {?DocumentSnapshot} snap Ce qu'elle contient, ou null si l'on sait
 *   qu'elle est vide.
 * @param {hallOfFame.Artist} artist La filmographie.
 * @param {hallOfFame.Progress} now Où l'on en est.
 * @return {Promise<Object|null>} Ce que la place contient ensuite, ou null
 *   si l'artiste n'a pas la sienne.
 */
async function settleHallPlace(
    ref: DocumentReference, snap: DocumentSnapshot | null,
    artist: hallOfFame.Artist, now: hallOfFame.Progress,
): Promise<{isNew: boolean; hidden: boolean; complete: boolean} | null> {
  if (!snap?.exists) {
    if (!hallOfFame.belongs(now, null)) return null;
    try {
      await ref.create({
        personId: artist.personId,
        name: artist.name,
        profilePath: artist.profilePath,
        gender: artist.gender,
        role: artist.role,
        addedAt: Timestamp.now(),
        completedAt: null,
        seen: now.seen,
        // Fêté une seule fois, sur le premier appareil qui l'affiche.
        isNew: true,
      });
    } catch (error) {
      // 6 : ALREADY_EXISTS. L'autre appareil est passé avant.
      if ((error as {code?: unknown}).code !== 6) throw error;
    }
    return {isNew: true, hidden: false, complete: false};
  }
  const seen = snap.get('seen');
  const before = typeof seen === 'number' ? seen : null;
  if (!hallOfFame.belongs(now, before)) {
    await ref.delete();
    return null;
  }
  if (before !== now.seen) await ref.update({seen: now.seen});
  return {
    isNew: snap.get('isNew') === true,
    hidden: snap.get('hidden') === true,
    complete: snap.get('completedAt') instanceof Timestamp,
  };
}

/** Un artiste du hall, et ce que sa place contient. */
interface HallMember {
  artist: hallOfFame.Artist;
  isNew: boolean;
  complete: boolean;
}

/**
 * Ce qu'on garde d'un passage à l'autre, dans `limits/hallIndex` : les
 * personnes de chaque film de la galerie, celles qui vont entrer, et celles
 * qu'on sait loin du seuil, avec ce qu'il leur manquait et leur nombre de
 * films ce jour-là.
 */
interface HallIndex {
  films: Record<string, number[]>;
  near: number[];
  far: Record<string, [number, number]>;
  farSince: number;
}

/**
 * Relit l'index d'un compte.
 * @param {DocumentSnapshot} snap `limits/hallIndex`.
 * @return {HallIndex} L'index, vide s'il n'existe pas encore.
 */
function readHallIndex(snap: DocumentSnapshot): HallIndex {
  const raw = snap.get('json');
  const index: HallIndex = typeof raw === 'string' ? JSON.parse(raw) :
    {films: {}, near: [], far: {}, farSince: Date.now()};
  return Date.now() - index.farSince > HALL_FAR_TTL_MS ?
    {...index, far: {}, farSince: Date.now()} : index;
}

/**
 * Passe la galerie en revue : qui est dans le hall, qui va y entrer.
 *
 * Seuls les films ajoutés depuis la dernière fois demandent leur générique.
 * Ce qui est déjà rangé est relu d'un bloc et toujours rendu ; seules les
 * lectures chez TMDB s'arrêtent à l'heure.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @return {Promise<Object>} Les membres, les artistes proches, ceux qu'on a
 *   choisi de ne pas afficher, et s'il reste des films à lire.
 */
async function surveyHall(db: Firestore, uid: string): Promise<{
  members: HallMember[];
  near: hallOfFame.Artist[];
  hidden: number[];
  partial: boolean;
}> {
  const startedAt = Date.now();
  const userRef = db.collection('users').doc(uid);
  const indexRef = userRef.collection('limits').doc('hallIndex');
  const [gallerySnap, hallSnap, indexSnap] = await Promise.all([
    userRef.collection('gallery').select().get(),
    hallRef(db, uid).orderBy('addedAt').get(),
    indexRef.get(),
  ]);
  const library = new Set(gallerySnap.docs.map((doc) => doc.id));
  const today = todayISO();
  const index = readHallIndex(indexSnap);
  let left = 0;

  // 1. Les génériques qui manquent : ceux qu'un autre compte a déjà fait
  // lire, puis TMDB.
  const filmIds = [...library].filter((id) => id.startsWith('movie-'))
      .map((id) => id.slice('movie-'.length));
  const films: HallIndex['films'] = {};
  for (const id of filmIds) {
    if (index.films[id] !== undefined) films[id] = index.films[id];
  }
  const sharedLeads = await readHallShared<number>(
      db, 'leads', filmIds.filter((id) => films[id] === undefined));
  for (const [id, people] of sharedLeads) films[id] = people;
  const newLeads = new Map<string, number[]>();
  await mapWithConcurrency(
      filmIds.filter((id) => films[id] === undefined), HALL_FILMS_AT_ONCE,
      async (id) => {
        if (Date.now() - startedAt > HALL_FILMS_MS) {
          left++;
          return;
        }
        try {
          films[id] = hallOfFame.leads(
              await tmdbOnce(`/movie/${id}/credits`, {}));
          newLeads.set(id, films[id]);
        } catch (error) {
          // Un film que TMDB a retiré ne sera jamais lisible ; une panne,
          // elle, se rejoue au prochain passage.
          if (error instanceof TMDBRequestError && error.status === 404) {
            films[id] = [];
          }
        }
      });
  const appearances = new Map<number, number>();
  for (const people of Object.values(films)) {
    for (const id of people) {
      appearances.set(id, (appearances.get(id) ?? 0) + 1);
    }
  }

  // 2. Ceux qui peuvent entrer : une personne vue dans un seul film ne le
  // peut pas au prochain, il en faut trois. Les plus vus d'abord.
  const known = new Set(hallSnap.docs.map((doc) => Number(doc.id)));
  const candidates = [...appearances]
      .filter(([id, count]) => count >= 2 && !known.has(id) &&
        !(index.far[id] &&
          index.far[id][0] - (count - index.far[id][1]) >
            hallOfFame.NEAR_LEFT))
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id);
  const wasNear = new Set(index.near);
  const rough = await readHallShared<string>(
      db, 'rough', candidates.filter((id) => !wasNear.has(id)));
  const isFar = (id: number, titles: string[]): boolean => {
    const missing = hallOfFame.leftAtLeast(titles, library);
    if (missing <= hallOfFame.NEAR_LEFT) return false;
    index.far[id] = [missing, appearances.get(id) ?? 0];
    return true;
  };
  const close = candidates.filter((id) => {
    const titles = rough.get(String(id));
    return titles === undefined || !isFar(id, titles);
  });

  // 3. Leurs filmographies. Une ancienne sert telle quelle : on n'en relit
  // que quelques-unes par passage, les plus vieilles d'abord.
  const stored = await storedArtists(db, [...known, ...close]);
  const aged = new Set([...stored]
      .filter(([id, {readAt}]) => Date.now() - readAt >
        (known.has(id) ? ARTIST_TTL_MS : NEAR_TTL_MS))
      .sort((a, b) => a[1].readAt - b[1].readAt)
      .slice(0, HALL_REFRESH_PER_PASS).map(([id]) => id));
  const isLate = () => Date.now() - startedAt > HALL_PASS_MS;

  // 4. Ceux qui ont déjà leur place.
  const members: HallMember[] = [];
  const hidden: number[] = [];
  const near: hallOfFame.Artist[] = [];
  const settled = await mapWithConcurrency(
      hallSnap.docs, HALL_PEOPLE_AT_ONCE, async (doc) => {
        const personId = Number(doc.id);
        try {
          const kept = stored.get(personId)?.artist ?? null;
          const artist = kept && !(aged.has(personId) && !isLate()) ?
            kept : await buildArtist(db, personId, kept);
          const now = hallOfFame.progress(artist, library, today);
          const place = await settleHallPlace(doc.ref, doc, artist, now);
          return {personId, artist, now, place};
        } catch (error) {
          // Un artiste illisible garde son portrait, sans compte.
          logger.warn('hall entry failed', {id: doc.id, error});
          const artist: hallOfFame.Artist = {
            personId, name: doc.get('name'),
            profilePath: doc.get('profilePath') ?? null,
            gender: doc.get('gender') ?? 0, role: doc.get('role'), titles: [],
          };
          return {personId, artist, now: null, place: {
            isNew: false, complete: false, hidden: doc.get('hidden') === true,
          }};
        }
      });
  for (const {personId, artist, now, place} of settled) {
    if (place?.hidden) hidden.push(personId);
    else if (place) members.push({artist, ...place});
    else if (now && hallOfFame.isNear(now)) near.push(artist);
  }

  // 5. Les autres. Ceux qu'on a en entier d'abord : ils ne demandent rien à
  // TMDB, et restent donc à l'écran d'un passage à l'autre.
  const newRough = new Map<string, string[]>();
  const found = await mapWithConcurrency(
      [
        ...close.filter((id) => stored.has(id)),
        ...close.filter((id) => !stored.has(id)),
      ], HALL_PEOPLE_AT_ONCE,
      async (id) => {
        try {
          const kept = stored.get(id)?.artist ?? null;
          let artist = kept;
          if (!artist && isLate()) {
            left++;
            return null;
          }
          if (!artist) {
            const person = await tmdbOnce(`/person/${id}`, PERSON_QUERY);
            if (!rough.has(String(id))) {
              const titles = hallOfFame.roughTitles(person, today);
              newRough.set(String(id), titles);
              if (isFar(id, titles)) return null;
            }
            artist = await buildArtist(db, id, null, person);
          } else if (aged.has(id) && !isLate()) {
            artist = await buildArtist(db, id, kept);
          }
          const now = hallOfFame.progress(artist, library, today);
          const place = await settleHallPlace(
              hallRef(db, uid).doc(String(id)), null, artist, now);
          if (place || hallOfFame.isNear(now)) delete index.far[id];
          else index.far[id] = [now.need - now.seen, appearances.get(id) ?? 0];
          return {artist, now, place};
        } catch (error) {
          logger.warn('hall candidate failed', {id, error});
          return null;
        }
      });
  for (const person of found) {
    if (person?.place) members.push({artist: person.artist, ...person.place});
    else if (person && hallOfFame.isNear(person.now)) near.push(person.artist);
  }

  // Le plus près d'entrer d'abord, puis celui dont on a vu le plus de films.
  const rank = new Map(near.map((artist) =>
    [artist, hallOfFame.progress(artist, library, today)]));
  const missing = (artist: hallOfFame.Artist) => {
    const now = rank.get(artist);
    return now ? now.need - now.seen : 0;
  };
  near.sort((a, b) => missing(a) - missing(b) ||
    (rank.get(b)?.seen ?? 0) - (rank.get(a)?.seen ?? 0) ||
    a.personId - b.personId);

  const next: HallIndex = {
    films, near: near.map((artist) => artist.personId),
    far: index.far, farSince: index.farSince,
  };
  const json = JSON.stringify(next);
  await Promise.all([
    json === indexSnap.get('json') ? null : indexRef.set({json}),
    writeHallShared(db, 'leads', newLeads),
    writeHallShared(db, 'rough', newRough),
  ]);
  return {
    members, hidden, near: near.slice(0, HALL_NEAR_MAX),
    partial: left > 0,
  };
}

/**
 * La filmographie d'une personne, rôles et films réalisés dans une seule
 * liste : un titre qui est les deux garde le nom du personnage.
 * @param {Record<string, unknown>} data Réponse de `/person/{id}` et ses
 *   `combined_credits`.
 * @return {PersonCreditsJSON} La page.
 */
function artistCreditsJSON(data: Record<string, unknown>): PersonCreditsJSON {
  const combined = data.combined_credits as
    {cast?: unknown; crew?: unknown} | undefined;
  const cast = Array.isArray(combined?.cast) ? combined?.cast : [];
  const directed = Array.isArray(combined?.crew) ?
    (combined?.crew as {job?: unknown}[])
        .filter((row) => row.job === 'Director') : [];
  return personCreditsJSON({
    ...data, combined_credits: {cast: [...(cast ?? []), ...directed]},
  });
}

/**
 * La rangée « De ton hall of fame » de l'accueil : les titres sortis de ses
 * artistes, ni vus ni en watchlist, les plus connus d'abord en alternant les
 * artistes. Une série commencée n'y est plus.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @param {DeclaredProfile} declared Genres refusés.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<Object[]>} La rangée, vide si le hall l'est.
 */
async function hallHomeRow(
    db: Firestore, uid: string, declared: DeclaredProfile, ctx: TMDBContext,
): Promise<Record<string, unknown>[]> {
  const userRef = db.collection('users').doc(uid);
  const hall = (await hallRef(db, uid).orderBy('addedAt', 'desc').get()).docs
      .filter((doc) => doc.get('hidden') !== true).slice(0, HALL_HOME_ARTISTS);
  if (hall.length === 0) return [];

  const [gallery, watchlist] = await Promise.all([
    userRef.collection('gallery').select().get(),
    userRef.collection('watchlist').select().get(),
  ]);
  // Une saison range toute la série : « tv-1399-s2 » écarte « tv-1399 ».
  const shelved = new Set([...gallery.docs, ...watchlist.docs]
      .map((doc) => doc.id.replace(/-s\d+$/, '')));
  const today = todayISO();
  const found = await mapWithConcurrency(
      hall, ARTIST_CONCURRENCY, async (doc) => {
        const id = Number(doc.id);
        try {
          const [artist, person] = await Promise.all([
            artistOf(db, id),
            tmdbShared(`/person/${id}`,
                {append_to_response: 'combined_credits'}, ctx),
          ]);
          const seasons = new Map(hallOfFame.countedTitles(artist, today)
              .map((title) => [`${title.type}-${title.id}`, title.seasons]));
          const rows = artistCreditsJSON(person).credits
              .map((credit) => ({
                credit, key: `${credit.media_type}-${credit.id}`,
              }))
              .filter(({credit, key}) => seasons.has(key) &&
                !shelved.has(key) && credit.poster_path !== null &&
                !(credit.media_type === 'tv' ?
                  series.normalizeTvGenres(credit.genre_ids) :
                  credit.genre_ids)
                    .some((genre) => declared.bannedGenreIDs.has(genre)))
              .map((row) => ({...row, seasons: seasons.get(row.key) ?? 0}))
              .sort((a, b) =>
                (b.credit.vote_count ?? 0) - (a.credit.vote_count ?? 0));
          return {id, artist, rows};
        } catch (error) {
          logger.warn('hall home artist failed', {id, error});
          return {id, artist: null, rows: []};
        }
      });
  const artists = new Map(found.map(({id, artist}) => [id, artist]));
  return hallOfFame.interleave(found, (row) => row.key, HOME_ROW_SIZE)
      .map(({row: {credit, seasons}, artistId}) => ({
        id: credit.id,
        media_type: credit.media_type,
        title: credit.title,
        overview: credit.overview,
        poster_path: credit.poster_path,
        vote_average: credit.vote_average,
        vote_count: credit.vote_count,
        genre_ids: credit.genre_ids,
        release_date: credit.release_date,
        season_count: credit.media_type === 'tv' ? seasons : null,
        artist_id: artistId,
        artist_name: artists.get(artistId)?.name ?? '',
      }));
}

/** La page d'un acteur ou d'un réalisateur : sa filmographie, et le compte. */
export const getArtist = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'GET') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        if (!await passesAppCheck(req, res)) return;
        const id = positiveInt(Number(req.query.id));
        if (id === null) {
          res.status(400).json({error: 'invalid_id'});
          return;
        }

        const [artist, data] = await Promise.all([
          artistOf(getAdmin().firestore(), id),
          tmdbGET(`/person/${id}`,
              {append_to_response: 'combined_credits'}, tmdb(req, res)),
        ]);
        const page = artistCreditsJSON(data);

        const today = todayISO();
        const counts = new Map(artist.titles
            .map((title) => [`${title.type}-${title.id}`, title]));
        res.status(200).json({
          id,
          name: page.name,
          profile_path: page.profile_path,
          gender: artist.gender,
          role: artist.role,
          credits: page.credits.map((credit) => {
            const title = counts.get(`${credit.media_type}-${credit.id}`);
            const out = title !== undefined &&
              hallOfFame.isOut(title, today);
            return {
              ...credit,
              release_date: title?.date ?? credit.release_date,
              counted: out,
              upcoming: title !== undefined && !out,
              // Une date étrangère ne s'affiche pas comme la nôtre.
              has_french_date: !!title?.date,
              kind: title?.kind ?? 'theater',
              seasons: title?.seasons ?? 0,
            };
          }),
        });
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('getArtist failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/** Personnes rendues par une recherche, au plus. */
const SEARCH_ARTISTS_MAX = 15;

/**
 * Cherche des acteurs et des réalisateurs par leur nom, dans l'ordre de
 * TMDB. Les autres métiers n'ont pas de page à ouvrir.
 */
export const searchArtists = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 30},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const raw = req.body?.query;
        const query = typeof raw === 'string' ?
          raw.trim().slice(0, SEARCH_TITLES_QUERY_MAX) : '';
        if ([...query].length < 2) {
          res.status(400).json({error: 'invalid_query'});
          return;
        }

        const payload = await tmdbGET('/search/person',
            {query, include_adult: 'false', page: '1'}, tmdb(req, res));
        const people = Array.isArray(payload.results) ?
          payload.results as Record<string, unknown>[] : [];
        const results = people
            .filter((person) => positiveInt(person.id) !== null &&
              typeof person.name === 'string' && person.adult !== true &&
              (person.known_for_department === 'Acting' ||
                person.known_for_department === 'Directing'))
            .slice(0, SEARCH_ARTISTS_MAX)
            .map((person) => ({
              id: person.id,
              name: person.name,
              profile_path: typeof person.profile_path === 'string' ?
                person.profile_path : null,
              gender: typeof person.gender === 'number' ? person.gender : 0,
              role: person.known_for_department === 'Directing' ?
                'director' : 'actor',
              popularity: typeof person.popularity === 'number' ?
                person.popularity : 0,
              known_for: mediaRowsFromMulti(Array.isArray(person.known_for) ?
                person.known_for as DiscoverRow[] : [])
                  .filter((row) => !!row.title)
                  .map(homeRowToJSON),
            }));
        res.status(200).json({results});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('searchArtists failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Des identifiants de personnes reçus du client.
 * @param {unknown} raw Valeur reçue.
 * @return {number[] | null} Les identifiants, sans doublon, ou null si la
 *   liste est vide, trop longue ou mal formée.
 */
function readPersonIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > HALL_IDS_MAX) {
    return null;
  }
  const ids = raw.map((id) => positiveInt(id));
  return ids.includes(null) ? null : [...new Set(ids as number[])];
}

/**
 * Les titres qui comptent pour quelques artistes : de quoi dire, sous un
 * résultat de recherche, combien de films il manque. À part de
 * `searchArtists`, dont la réponse n'attend pas ces filmographies.
 */
export const getArtistCounts = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const ids = readPersonIds(req.body?.personIds);
        if (!ids) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }
        const db = getAdmin().firestore();
        const artists = await mapWithConcurrency(
            ids, ARTIST_CONCURRENCY, (id) =>
              artistOf(db, id, NEAR_TTL_MS).catch(() => null));
        res.status(200).json({artists: artists
            .filter((artist): artist is hallOfFame.Artist => artist !== null)
            .map(artistJSON)});
      } catch (error) {
        logger.error('getArtistCounts failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Le hall d'un compte : les artistes dont on a vu la moitié des films, leurs
 * titres et leurs sorties, et ceux à qui il manque trois films au plus.
 *
 * Personne ne s'ajoute à la main : cette lecture passe la galerie en revue et
 * fait entrer ou sortir qui de droit. L'app fait le compte elle-même entre
 * deux lectures, juste après un « Vu ».
 */
export const getHallOfFame = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 120,
      memory: '512MiB'},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const ctx = tmdb(req, res);
        const survey = await surveyHall(getAdmin().firestore(), uid);
        const entries = await mapWithConcurrency(
            survey.members, HALL_ENTRIES_AT_ONCE,
            async ({artist, isNew, complete}) => ({
              ...artistJSON(artist),
              is_new: isNew,
              is_complete: complete,
              releases: await artistReleases(artist, ctx),
            }));
        res.status(200).json({
          entries,
          near: survey.near.map(artistJSON),
          hidden: survey.hidden,
          partial: survey.partial,
        });
      } catch (error) {
        logger.error('getHallOfFame failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Vérifie la place d'un artiste contre la galerie, sans relire celle-ci en
 * entier.
 * @param {Firestore} db Firestore.
 * @param {string} uid Le compte.
 * @param {number} personId L'artiste.
 * @param {TMDBContext} ctx Jeton et langue.
 * @return {Promise<Object|null>} Son entrée, ou null s'il n'est pas affiché.
 */
async function checkHallPlace(
    db: Firestore, uid: string, personId: number, ctx: TMDBContext,
): Promise<Record<string, unknown> | null> {
  const ref = hallRef(db, uid).doc(String(personId));
  const gallery = db.collection('users').doc(uid).collection('gallery');
  const artist = await artistOf(db, personId);
  const today = todayISO();
  const ids = hallOfFame.countedTitles(artist, today)
      .flatMap(hallOfFame.galleryIds);
  const [snap, entries] = await Promise.all([
    ref.get(),
    ids.length === 0 ? [] : db.getAll(
        ...ids.map((id) => gallery.doc(id)), {fieldMask: ['mediaType']}),
  ]);
  const library = new Set(entries.filter((entry) => entry.exists)
      .map((entry) => entry.id));
  const place = await settleHallPlace(
      ref, snap, artist, hallOfFame.progress(artist, library, today));
  if (!place || place.hidden) return null;
  return {
    ...artistJSON(artist),
    is_new: place.isNew,
    is_complete: place.complete,
    releases: await artistReleases(artist, ctx),
  };
}

/**
 * Ce qui change le hall. Répéter la même demande ne change rien.
 *
 *  - `check` (`personIds`) : la galerie vient de bouger pour ces artistes ;
 *    ils entrent ou sortent selon leur compte ;
 *  - `celebrated` (`personIds`) : leur entrée a été fêtée ;
 *  - `remove` (`personId`) : ne plus l'afficher. Sa place reste notée, sans
 *    quoi le prochain film la lui rendrait ;
 *  - `add` (`personId`) : l'afficher de nouveau. Les versions de l'app
 *    d'avant le 17 décembre 2026 s'en servent pour ajouter quelqu'un : le
 *    mérite s'applique à elles aussi ;
 *  - `complete` (`personId`) : ces mêmes versions seulement, tous ses films
 *    sont vus.
 */
export const updateHallOfFame = onRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60},
    async (req: Request, res: Response) => {
      try {
        if (req.method !== 'POST') {
          res.status(405).json({error: 'method_not_allowed'});
          return;
        }
        const uid = await verifyAuth(req, res);
        if (!uid) return;

        const action = oneOf(req.body?.action, [
          'check', 'celebrated', 'add', 'remove', 'complete',
        ] as const);
        const many = action === 'check' || action === 'celebrated';
        const ids = readPersonIds(
            many ? req.body?.personIds : [req.body?.personId]);
        if (action === null || ids === null) {
          res.status(400).json({error: 'invalid_request'});
          return;
        }

        const db = getAdmin().firestore();
        const hall = hallRef(db, uid);
        if (action === 'check') {
          const ctx = tmdb(req, res);
          const entries = await mapWithConcurrency(
              ids, ARTIST_CONCURRENCY, (id) =>
                checkHallPlace(db, uid, id, ctx));
          res.status(200).json({
            entries: entries.filter((entry) => entry !== null),
            out: ids.filter((_, index) => entries[index] === null),
          });
          return;
        }
        if (action === 'celebrated' || action === 'remove') {
          await Promise.all(ids.map(async (id) => {
            try {
              await hall.doc(String(id)).update({
                isNew: false, ...(action === 'remove' ? {hidden: true} : {}),
              });
            } catch (error) {
              // 5 : NOT_FOUND. Il est déjà sorti.
              if ((error as {code?: unknown}).code !== 5) throw error;
            }
          }));
          res.status(200).json({ok: true});
          return;
        }

        const personId = ids[0];
        const ref = hall.doc(String(personId));
        if (action === 'complete') {
          const complete = await hasSeenAll(
              db, uid, await artistOf(db, personId));
          const marked = await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) return false;
            if (snap.get('completedAt') instanceof Timestamp) return true;
            if (!complete) return false;
            tx.update(ref, {completedAt: Timestamp.now()});
            return true;
          });
          res.status(marked ? 200 : 409)
              .json(marked ? {ok: true} : {error: 'not_complete'});
          return;
        }

        if ((await ref.get()).exists) {
          await ref.update({hidden: FieldValue.delete()});
        }
        const entry = await checkHallPlace(db, uid, personId, tmdb(req, res));
        res.status(entry ? 200 : 409)
            .json(entry ? {entry} : {error: 'not_earned'});
      } catch (error) {
        if (sendTMDBError(error, res)) return;
        logger.error('updateHallOfFame failed', {error});
        res.status(500).json({error: 'internal_error'});
      }
    },
);

/**
 * Les personnes qu'on pouvait ajouter à la main. On n'ajoute plus personne :
 * la liste est vide, et les versions de l'app d'avant le 17 décembre 2026
 * cachent alors leur section.
 */
export const getArtistSuggestions = onRequest(
    {invoker: 'public'},
    async (req: Request, res: Response) => {
      const uid = await verifyAuth(req, res);
      if (uid) res.status(200).json({suggestions: []});
    },
);

/** Comptes prévenus de front. */
const ACCOUNT_PUSH_CONCURRENCY = 10;

/** Un artiste attendu par un compte, et l'un de ses films du jour. */
interface AwaitedRelease {
  uid: string;
  addedAt: number;
  artist: hallOfFame.Artist;
  title: hallOfFame.ArtistTitle;
}

/**
 * Annonce une sortie à un compte, une seule fois par film, même si plusieurs
 * de ses artistes y sont ou si la tâche est rejouée.
 * @param {Firestore} db Firestore.
 * @param {AwaitedRelease} release Le film et l'artiste qui le porte.
 * @param {Record<string, unknown>} film La fiche en français.
 * @param {string} englishTitle Le titre en anglais.
 * @return {Promise<boolean>} Vrai si l'annonce est partie.
 */
async function announceRelease(
    db: Firestore, release: AwaitedRelease, film: Record<string, unknown>,
    englishTitle: string,
): Promise<boolean> {
  const {uid, artist, title} = release;
  const userRef = db.collection('users').doc(uid);
  const entryId = `movie-${title.id}`;
  // Vu en avant-première : il n'y a plus rien à annoncer.
  const seen = await userRef.collection('gallery').doc(entryId).get();
  if (seen.exists) return false;

  // Marqué avant l'envoi : une notification perdue vaut mieux que deux.
  const sentRef = userRef.collection('limits').doc('hallReleases');
  const fresh = await db.runTransaction(async (tx) => {
    const films = (await tx.get(sentRef)).get('films') ?? {};
    if (films[title.id] !== undefined) return false;
    tx.set(sentRef, {films: {[title.id]: todayISO()}}, {merge: true});
    return true;
  });
  if (!fresh) return false;

  const frenchTitle = typeof film.title === 'string' ? film.title : '';
  await notify(uid, {
    type: 'artistRelease',
    fromUid: null,
    text: hallOfFame.releaseText(
        artist.name, {fr: frenchTitle, en: englishTitle}, title.kind),
    data: {
      type: 'artistRelease',
      route: 'item',
      item: pushItemJSON({
        id: entryId, mediaType: 'movie', tmdbId: title.id, title: frenchTitle,
        posterPath: film.poster_path as string | null,
        releaseDate: title.date,
      }),
    },
    threadId: 'hall-of-fame',
    collapseId: `release-${title.id}`,
  });
  return true;
}

/**
 * Chaque matin : relit la filmographie des artistes présents dans au moins un
 * hall, et annonce les films qui sortent aujourd'hui en France.
 *
 * À 10 h, à l'heure de chacun : après la nuit des notifications et avant les
 * films de l'après-midi. La tâche passe toutes les heures et s'arrête aussitôt
 * quand ce n'est le matin de personne.
 */
const RELEASE_NOTICE_HOUR = 10;
export const announceArtistReleases = onSchedule(
    {
      schedule: '0 * * * *',
      timeZone: 'Europe/Paris',
      secrets: [tmdbApiKey],
      timeoutSeconds: 1800,
      memory: '512MiB',
      retryCount: 2,
    },
    async (event) => {
      const db = getAdmin().firestore();
      const {accounts, clock} = await localClocks(db, event.scheduleTime);
      const turn = new Set(accounts
          .filter((uid) => clock(uid).hour === RELEASE_NOTICE_HOUR));
      if (turn.size === 0) return;
      const halls = await db.collectionGroup('hallOfFame')
          .select('personId', 'addedAt', 'hidden').get();
      const fans = new Map<number, {uid: string; addedAt: number}[]>();
      for (const doc of halls.docs) {
        const uid = doc.ref.parent.parent?.id;
        const personId = positiveInt(doc.get('personId'));
        if (!uid || personId === null || doc.get('hidden') === true) continue;
        if (!turn.has(uid)) continue;
        const list = fans.get(personId) ?? [];
        list.push({uid, addedAt: millisOf(doc.get('addedAt')) ?? 0});
        fans.set(personId, list);
      }

      const awaited: AwaitedRelease[] = [];
      await mapWithConcurrency(
          [...fans.keys()], ARTIST_CONCURRENCY, async (personId) => {
            try {
              // Relue même récente : la date d'un film bouge jusqu'au bout.
              const artist = await artistOf(db, personId, 0);
              for (const title of artist.titles) {
                if (title.type !== 'movie') continue;
                for (const fan of fans.get(personId) ?? []) {
                  if (title.date !== clock(fan.uid).day) continue;
                  awaited.push({...fan, artist, title});
                }
              }
            } catch (error) {
              logger.warn('artist release check failed', {personId, error});
            }
          });

      // Un film, une annonce : au nom du réalisateur s'il est dans le hall,
      // sinon du premier acteur ajouté.
      awaited.sort((a, b) =>
        Number(b.artist.role === 'director') -
          Number(a.artist.role === 'director') || a.addedAt - b.addedAt);
      const chosen = new Map<string, AwaitedRelease>();
      for (const release of awaited) {
        const key = `${release.uid}-${release.title.id}`;
        if (!chosen.has(key)) chosen.set(key, release);
      }

      const token = tmdbApiKey.value();
      const sent = await mapWithConcurrency(
          [...chosen.values()], ACCOUNT_PUSH_CONCURRENCY, async (release) => {
            try {
              const path = `/movie/${release.title.id}`;
              const [french, english] = await Promise.all([
                tmdbGET(path, {}, {token, language: DEFAULT_LANGUAGE,
                  region: DEFAULT_REGION}),
                tmdbGET(path, {}, {token, language: 'en-US',
                  region: DEFAULT_REGION}),
              ]);
              return await announceRelease(
                  db, release, french, String(english.title ?? ''));
            } catch (error) {
              logger.warn('release announce failed',
                  {uid: release.uid, film: release.title.id, error});
              return false;
            }
          });
      logger.info('announceArtistReleases done', {
        artists: fans.size, releases: chosen.size,
        announced: sent.filter(Boolean).length,
      });
    },
);

/* ===================================================================== *
 *  Le service unique
 * ===================================================================== */

/**
 * Tout ce que l'app appelle, par son nom dans l'adresse (`/gethomerows`), sauf
 * ce qui charge la carte des films.
 *
 * Chaque fonction exportée est un serveur à elle seule, qui s'éteint quand
 * personne ne l'appelle : ouvrir l'accueil puis une fiche attendait deux
 * démarrages de deux à trois secondes. Réunies, elles se tiennent éveillées
 * l'une l'autre et partagent leur cache.
 *
 * Les petites requêtes de fond (visite, badges, appareil) y sont aussi : à
 * part, l'ouverture de l'app réveillait cinq serveurs d'un coup. Du 6 au 17
 * décembre 2026, une requête sur vingt attendait un démarrage, et ces
 * démarrages faisaient la moitié de l'attente totale.
 *
 * Ce qui charge la carte des films passe par `cinematch`, plus bas : la
 * carte remplit la mémoire, et un calcul bloquerait toutes les autres
 * requêtes. Les fonctions d'origine restent déployées pour les versions de
 * l'app déjà installées.
 *
 * Une fonction absente d'ici et de `CINEMATCH_ROUTES` répond 404.
 */
const API_ROUTES: ReadonlyMap<
  string, (req: Request, res: Response) => void | Promise<void>
> = new Map([
  ['gethomerows', getHomeRows],
  ['getpopularmovies', getPopularMovies],
  ['getmoviegenres', getMovieGenres],
  ['getmovieproviders', getMovieProviders],
  ['getmoviedetails', getMovieDetails],
  ['gettvdetails', getTvDetails],
  ['gettvseason', getTvSeason],
  ['getcollection', getCollection],
  ['getcollections', getCollections],
  ['getartist', getArtist],
  ['searchartists', searchArtists],
  ['gethalloffame', getHallOfFame],
  ['getartistsuggestions', getArtistSuggestions],
  ['getartistcounts', getArtistCounts],
  ['updatehalloffame', updateHallOfFame],
  ['settopfilms', setTopFilms],
  ['getfriendfilms', getFriendFilms],
  ['searchtitles', searchTitles],
  ['browsetitles', browseTitles],
  ['getswipefeed', getSwipeFeed],
  ['getdecksheet', getDeckSheet],
  ['getprobegrid', getProbeGrid],
  ['getdoors', getDoors],
  ['getpublicprofile', getPublicProfile],
  ['getpublicgallery', getPublicGallery],
  ['getfollowsuggestions', getFollowSuggestions],
  ['getsuggestiontargets', getSuggestionTargets],
  ['listprofiles', listProfiles],
  ['searchprofiles', searchProfiles],
  ['getblockedusers', getBlockedUsers],
  ['setmediastatus', setMediaStatus],
  ['setgallerylove', setGalleryLove],
  ['setlibraryentries', setLibraryEntries],
  ['setviewcount', setViewCount],
  ['setnextepisode', setNextEpisode],
  ['followuser', followUser],
  ['unfollowuser', unfollowUser],
  ['sendsuggestion', sendSuggestion],
  ['respondtosuggestion', respondToSuggestion],
  ['enrichseasons', enrichSeasons],
  ['setfilmverdict', setFilmVerdict],
  ['recorddeceptiongrid', recordDeceptionGrid],
  ['recordsessionoutcome', recordSessionOutcome],
  ['enrichcandidates', enrichCandidates],
  ['recordswipes', recordSwipes],
  ['deleteaccount', deleteAccount],
  ['mergeaccount', mergeAccount],
  ['issuerestorekey', issueRestoreKey],
  ['restoresession', restoreSession],
  ['resolvesharedlink', resolveSharedLink],
  ['addsharedtowatchlist', addSharedToWatchlist],
  ['evaluatebadges', evaluateBadges],
  ['setavatar', setAvatar],
  ['claimhandle', claimHandle],
  ['handleavailable', handleAvailable],
  ['setpublicname', setPublicName],
  ['dismissfollowsuggestion', dismissFollowSuggestion],
  ['blockuser', blockUser],
  ['unblockuser', unblockUser],
  ['reportuser', reportUser],
  ['registerdevice', registerDevice],
  ['unregisterdevice', unregisterDevice],
  ['recordcinematchexposure', recordCineMatchExposure],
  ['recordaxisanswer', recordAxisAnswer],
  ['recordvisit', recordVisit],
]);

// Chaque fonction compresse déjà ses réponses : pas deux fois.
export const api = onHttpsRequest(
    // La mémoire et le délai des plus gourmandes d'entre elles.
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 120,
      memory: '1GiB'},
    async (req: Request, res: Response) => {
      const route = API_ROUTES.get(req.path.replace(/^\/+|\/+$/g, ''));
      if (!route) {
        res.status(404).json({error: 'unknown_route'});
        return;
      }
      await route(req, res);
    },
);

/**
 * Ce qui charge la carte des films : l'écran de départ, les cinq, la
 * proposition du jour, la question « Lequel est le plus sombre ? » et les
 * planches de goût.
 *
 * Séparées, chacune chargeait la carte dans son propre serveur : le choix
 * des cinq attendait un démarrage une fois sur deux, 7,6 s contre 2,6 s
 * (médianes du 6 au 17 décembre 2026). Réunies, l'écran de départ réveille
 * le serveur qui calculera les cinq. Un calcul à la fois par instance,
 * comme avant (`CARTE_RUN`).
 */
const CINEMATCH_ROUTES: ReadonlyMap<
  string, (req: Request, res: Response) => void | Promise<void>
> = new Map([
  ['getcinematchstarters', getCineMatchStarters],
  ['getcinematchpicks', getCineMatchPicks],
  ['getcinematchdaily', getCineMatchDaily],
  ['getaxisquestion', getAxisQuestion],
  ['gettastegrid', getTasteGrid],
]);

// Chaque fonction compresse déjà ses réponses : pas deux fois.
export const cinematch = onHttpsRequest(
    {secrets: [tmdbApiKey], invoker: 'public', timeoutSeconds: 60,
      ...CARTE_RUN},
    async (req: Request, res: Response) => {
      const route = CINEMATCH_ROUTES.get(
          req.path.replace(/^\/+|\/+$/g, ''));
      if (!route) {
        res.status(404).json({error: 'unknown_route'});
        return;
      }
      await route(req, res);
    },
);
