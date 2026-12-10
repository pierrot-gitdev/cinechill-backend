/**
 * Le partage d'une vidéo vers Cinechill : de quel film parle-t-elle ?
 *
 * Le bouton Partager de TikTok ou d'Instagram n'envoie qu'un lien. Ce module
 * en tire la légende publique de la vidéo, puis, de la légende, les morceaux
 * de texte qui ont une chance d'être un titre. La recherche TMDB elle-même
 * reste dans `index.ts`, avec le reste des appels à TMDB.
 *
 * Aucune IA : la légende est lue telle quelle. Quand le titre n'est écrit que
 * sur l'image ou dit à l'oral, ce module ne le trouvera pas, et c'est à
 * l'écran de partage de proposer la recherche à la main. Décision de Pierre,
 * 10 décembre 2026.
 */

/** Les sources qu'on sait lire. Toute autre adresse est refusée. */
export type SharedPlatform = 'tiktok' | 'instagram' | 'youtube';

/**
 * Les hôtes qu'on accepte de joindre, et seulement ceux-là.
 *
 * Le serveur va chercher une page à l'adresse que le téléphone lui donne :
 * sans liste fermée, n'importe qui pourrait lui faire appeler n'importe quoi,
 * y compris des adresses internes de Google Cloud. Les redirections sont
 * suivies à la main et revérifiées à chaque saut pour la même raison.
 */
const HOSTS: Record<string, SharedPlatform> = {
  'tiktok.com': 'tiktok',
  'www.tiktok.com': 'tiktok',
  'm.tiktok.com': 'tiktok',
  'vm.tiktok.com': 'tiktok',
  'vt.tiktok.com': 'tiktok',
  'instagram.com': 'instagram',
  'www.instagram.com': 'instagram',
  'youtube.com': 'youtube',
  'www.youtube.com': 'youtube',
  'm.youtube.com': 'youtube',
  'youtu.be': 'youtube',
};

/** Longueur maximale d'une adresse reçue. */
const URL_MAX = 500;
/** Longueur maximale d'une légende conservée. */
export const CAPTION_MAX = 2200;
/** Délai d'un appel à une plateforme. */
const FETCH_TIMEOUT_MS = 5000;
/** Sauts de redirection suivis au plus (liens courts de TikTok). */
const REDIRECTS_MAX = 4;
/** Recherches TMDB lancées au plus pour une légende. */
export const QUERIES_MAX = 8;

/**
 * La plateforme d'une adresse, ou null si elle n'est pas dans la liste.
 * @param {URL} url Adresse déjà analysée.
 * @return {SharedPlatform | null} La plateforme reconnue.
 */
export function platformOf(url: URL): SharedPlatform | null {
  if (url.protocol !== 'https:') return null;
  return HOSTS[url.hostname.toLowerCase()] ?? null;
}

/**
 * Analyse une adresse reçue du téléphone. Seules les adresses https des
 * hôtes connus passent.
 * @param {unknown} raw Valeur reçue.
 * @return {{url: URL, platform: SharedPlatform} | null} L'adresse acceptée.
 */
export function parseSharedURL(
    raw: unknown,
): {url: URL; platform: SharedPlatform} | null {
  if (typeof raw !== 'string' || raw.length > URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const platform = platformOf(url);
  return platform ? {url, platform} : null;
}

/**
 * L'adresse qu'on garde sur la fiche : sans les paramètres de suivi que les
 * applications ajoutent au partage (`igsh`, `_t`, `is_from_webapp`…). Pour
 * YouTube, l'identifiant de la vidéo est dans `v` et doit rester.
 * @param {URL} url Adresse après redirections.
 * @return {string} Adresse propre.
 */
export function canonicalURL(url: URL): string {
  const clean = new URL(url.toString());
  const keep = platformOf(url) === 'youtube' ? ['v'] : [];
  for (const key of [...clean.searchParams.keys()]) {
    if (!keep.includes(key)) clean.searchParams.delete(key);
  }
  clean.hash = '';
  return clean.toString();
}

/** La légende et l'auteur lus sur une page. */
interface PageFacts {
  caption: string | null;
  author: string | null;
}

/** Ce qu'une plateforme dit publiquement d'une vidéo. */
export interface VideoFacts {
  platform: SharedPlatform;
  url: string;
  caption: string | null;
  author: string | null;
}

/**
 * Un appel à une plateforme, borné dans le temps.
 * @param {string} url Adresse à joindre, déjà vérifiée.
 * @param {string} accept En-tête Accept.
 * @return {Promise<Response>} La réponse, redirections non suivies.
 */
function fetchBounded(url: string, accept: string): Promise<Response> {
  return fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      'Accept': accept,
      'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
      'User-Agent': 'Mozilla/5.0 (compatible; Cinechill/1.0)',
    },
  });
}

/**
 * Suit les redirections d'un lien court (`vm.tiktok.com/…`) jusqu'à
 * l'adresse de la vidéo, sans jamais quitter les hôtes connus.
 * @param {URL} start Adresse reçue.
 * @return {Promise<URL>} Adresse finale, ou celle de départ en cas d'échec.
 */
export async function resolveRedirects(start: URL): Promise<URL> {
  let current = start;
  for (let hop = 0; hop < REDIRECTS_MAX; hop++) {
    let response: Response;
    try {
      response = await fetchBounded(current.toString(), 'text/html');
    } catch {
      return current;
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return current;
    }
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      return current;
    }
    if (!platformOf(next)) return current;
    current = next;
  }
  return current;
}

/**
 * Lit une réponse oEmbed (TikTok, YouTube) : `title` est la légende de la
 * vidéo, `author_name` son auteur.
 * @param {string} endpoint Adresse oEmbed complète.
 * @return {Promise<PageFacts>} Légende et auteur.
 */
async function readOEmbed(
    endpoint: string,
): Promise<PageFacts> {
  try {
    const response = await fetchBounded(endpoint, 'application/json');
    if (!response.ok) return {caption: null, author: null};
    const body = await response.json() as Record<string, unknown>;
    return {
      caption: cleanText(body.title),
      author: cleanText(body.author_name)?.slice(0, 80) ?? null,
    };
  } catch {
    return {caption: null, author: null};
  }
}

/**
 * Lit les balises Open Graph d'une page Instagram.
 *
 * Instagram n'a pas d'oEmbed ouvert : il demande une application Meta
 * validée. La page publique d'un réel porte souvent la légende dans
 * `og:description`, sous la forme `123 likes, 4 comments - pseudo on June 1,
 * 2026: "la légende"`. Souvent, mais pas toujours : Instagram sert parfois
 * une page de connexion sans rien. Dans ce cas la légende reste vide et
 * l'écran de partage passe à la recherche à la main.
 * @param {string} url Adresse du réel.
 * @return {Promise<PageFacts>} Légende et auteur.
 */
async function readInstagram(
    url: string,
): Promise<PageFacts> {
  try {
    const response = await fetchBounded(url, 'text/html');
    if (!response.ok) return {caption: null, author: null};
    const html = (await response.text()).slice(0, 600_000);
    return instagramFacts(
        metaContent(html, 'og:description'), metaContent(html, 'og:title'),
    );
  } catch {
    return {caption: null, author: null};
  }
}

/**
 * Le contenu d'une balise `<meta property="…">`, entités décodées.
 * @param {string} html Page.
 * @param {string} property Nom de la propriété.
 * @return {string | null} Contenu.
 */
export function metaContent(html: string, property: string): string | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(
        `<meta[^>]+property=["']${escaped}["'][^>]+content=["']([^"']*)["']`,
        'i'),
    new RegExp(
        `<meta[^>]+content=["']([^"']*)["'][^>]+property=["']${escaped}["']`,
        'i'),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match) return decodeEntities(match[1]);
  }
  return null;
}

/**
 * Sépare la légende et l'auteur dans les balises d'un réel.
 * @param {string | null} description `og:description`.
 * @param {string | null} title `og:title`.
 * @return {PageFacts} Légende et auteur.
 */
export function instagramFacts(
    description: string | null, title: string | null,
): PageFacts {
  // « … - pseudo on June 1, 2026: "légende" » ou « … - pseudo le 1 juin
  // 2026 : "légende" ».
  const quoted = description ?
    /[-–]\s*([^\s]+)\s+(?:on|le)\s+[^:]+:\s*["“]([\s\S]*)["”]\s*\.?\s*$/
        .exec(description) :
    null;
  if (quoted) {
    return {caption: cleanText(quoted[2]), author: cleanText(quoted[1])};
  }
  // Sinon, `og:title` vaut souvent « Pseudo on Instagram: "légende" ».
  const titled = title ?
    /^(.+?)\s+(?:on|sur)\s+Instagram\s*:\s*["“]([\s\S]*)["”]\s*$/.exec(title) :
    null;
  if (titled) {
    return {caption: cleanText(titled[2]), author: cleanText(titled[1])};
  }
  return {caption: null, author: null};
}

/**
 * Lit la légende dans la page d'une vidéo TikTok.
 *
 * L'oEmbed de TikTok ne rend plus ni légende ni auteur pour beaucoup de
 * vidéos (constaté le 10 décembre 2026). La page, elle, embarque ses données
 * dans un JSON `__UNIVERSAL_DATA_FOR_REHYDRATION__`. La clé qui les porte
 * change selon la version servie (`webapp.video-detail` sur ordinateur,
 * `webapp.reflow.video.detail` sur mobile) : on cherche donc la forme
 * `itemInfo.itemStruct`, pas un nom de clé.
 * @param {string} url Adresse de la vidéo.
 * @return {Promise<PageFacts>} Légende et auteur.
 */
async function readTikTokPage(url: string): Promise<PageFacts> {
  try {
    const response = await fetchBounded(url, 'text/html');
    if (!response.ok) return {caption: null, author: null};
    return tiktokPageFacts((await response.text()).slice(0, 2_000_000));
  } catch {
    return {caption: null, author: null};
  }
}

/**
 * Extrait légende et auteur du JSON embarqué d'une page TikTok.
 * @param {string} html Page.
 * @return {PageFacts} Légende et auteur.
 */
export function tiktokPageFacts(html: string): PageFacts {
  // eslint-disable-next-line max-len
  const script = /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
      .exec(html);
  if (!script) return {caption: null, author: null};
  let data: unknown;
  try {
    data = JSON.parse(script[1]);
  } catch {
    return {caption: null, author: null};
  }
  const scope = (data as Record<string, unknown>)?.['__DEFAULT_SCOPE__'];
  if (!scope || typeof scope !== 'object') return {caption: null, author: null};
  for (const value of Object.values(scope as Record<string, unknown>)) {
    const item = (value as {itemInfo?: {itemStruct?: Record<string, unknown>}})
        ?.itemInfo?.itemStruct;
    if (!item) continue;
    const author = item.author as Record<string, unknown> | undefined;
    return {
      caption: cleanText(item.desc),
      author: cleanText(author?.uniqueId)?.slice(0, 80) ?? null,
    };
  }
  return {caption: null, author: null};
}

/**
 * Va chercher ce que la plateforme dit publiquement de la vidéo.
 * @param {URL} received Adresse reçue, déjà acceptée par `parseSharedURL`.
 * @return {Promise<VideoFacts>} Légende et auteur, quand on les a.
 */
export async function fetchVideoFacts(received: URL): Promise<VideoFacts> {
  const url = await resolveRedirects(received);
  const platform = platformOf(url) ?? 'tiktok';
  const kept = canonicalURL(url);
  let facts: PageFacts;
  switch (platform) {
    case 'tiktok':
      facts = await readOEmbed(
          `https://www.tiktok.com/oembed?url=${encodeURIComponent(kept)}`);
      if (!facts.caption) facts = await readTikTokPage(kept);
      break;
    case 'youtube':
      facts = await readOEmbed(
          'https://www.youtube.com/oembed?format=json&url=' +
        encodeURIComponent(kept));
      break;
    case 'instagram':
      facts = await readInstagram(kept);
      break;
  }
  return {platform, url: kept, ...facts};
}

/* ===================================================================== *
 *  De la légende aux recherches
 * ===================================================================== */

/**
 * Les mots-dièse qui ne sont jamais un titre : ceux de la plateforme, des
 * genres, des services. Comparés normalisés (sans accents ni casse).
 */
const GENERIC_TAGS = new Set([
  'fyp', 'foryou', 'foryoupage', 'fy', 'pourtoi', 'pourtoii', 'viral',
  'trend', 'trending', 'explore', 'tiktok', 'reels', 'reel', 'instagram',
  'instareels', 'shorts', 'film', 'films', 'movie', 'movies', 'serie',
  'series', 'tvshow', 'tvshows', 'show', 'cinema', 'cine', 'filmtok',
  'movietok', 'serietok', 'cinephile', 'cinephiles', 'netflix',
  'netflixfrance', 'primevideo', 'amazonprime', 'disneyplus', 'disney',
  'canalplus', 'canal', 'hbo', 'hbomax', 'max', 'appletv', 'appletvplus',
  'paramount', 'paramountplus', 'crunchyroll', 'recommandation',
  'recommandations', 'recommendation', 'recommendations', 'reco', 'recos',
  'avoir', 'avoirabsolument', 'mustwatch', 'watchlist', 'filmrecommendation',
  'filmrecommandation', 'thriller', 'horreur', 'horror', 'comedie', 'comedy',
  'drame', 'drama', 'action', 'scifi', 'sciencefiction', 'animation',
  'anime', 'romance', 'documentaire', 'documentary', 'france', 'paris',
  'pourtoipage', 'learnontiktok', 'apprendresurtiktok', 'humour', 'funny',
  'fypage', 'xyzbca', 'capcut', 'edit', 'edits', 'filmfrancais',
  'filmsfrancais', 'cinemafrancais', 'seriefrancaise', 'seriesfrancaises',
  'frenchmovie', 'binge', 'bingewatch', 'pov',
]);

/**
 * Les mots qui, seuls, ne font pas un titre. Un fragment de légende qui n'est
 * fait que de ces mots ne mérite pas une recherche.
 */
const FILLER_WORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'de', 'du', 'a', 'au', 'aux', 'et',
  'ou', 'en', 'sur', 'pour', 'avec', 'dans', 'ce', 'cette', 'ces', 'ca',
  'cest', 'est', 'il', 'elle', 'on', 'tu', 'te', 'ton', 'ta', 'tes', 'je',
  'j', 'me', 'mon', 'ma', 'mes', 'vous', 'nous', 'film', 'films', 'serie',
  'series', 'voir', 'regarder', 'absolument', 'faut', 'doit', 'meilleur',
  'meilleurs', 'meilleure', 'top', 'trop', 'tres', 'bien', 'bon', 'bonne',
  'vraiment', 'jamais', 'toujours', 'netflix', 'prime', 'video', 'disney',
  'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'for', 'with',
  'this', 'that', 'is', 'you', 'your', 'my', 'movie', 'movies', 'show',
  'watch', 'must', 'best', 'ever', 'part', 'partie', 'pt', 'episode',
  'saison', 'season', 'qui', 'que', 'quoi', 'pas', 'plus', 'si', 'mais',
  'pov', 'tiktok', 'instagram', 'youtube', 'reels', 'reel', 'shorts',
  'week', 'end', 'weekend', 'soir', 'soiree', 'hiver', 'ete', 'noel',
  'franchement', 'incroyable', 'salut', 'aujourd', 'hui', 'genre',
]);

/**
 * Normalise un texte pour comparer : minuscules, sans accents, ponctuation
 * remplacée par des espaces.
 * @param {string} raw Texte.
 * @return {string} Texte comparable.
 */
export function normalizeForMatch(raw: string): string {
  return raw
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/&/g, ' et ')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
}

/**
 * Un texte reçu d'une plateforme : chaîne non vide, espaces resserrés,
 * longueur bornée.
 * @param {unknown} raw Valeur reçue.
 * @param {number} max Longueur gardée au plus.
 * @return {string | null} Texte propre.
 */
export function cleanText(
    raw: unknown, max = CAPTION_MAX,
): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[ \t]+/g, ' ').trim().slice(0, max);
  return text.length > 0 ? text : null;
}

/**
 * Décode les entités HTML courantes des balises meta.
 * @param {string} raw Texte encodé.
 * @return {string} Texte décodé.
 */
function decodeEntities(raw: string): string {
  return raw
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
        String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
      .replace(/&quot;/g, '"')
      .replace(/&#039;|&apos;/g, '\'')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
}

/**
 * Découpe un mot-dièse collé en mots : `#LaHaine` donne « La Haine »,
 * `#breakingbad` reste « breakingbad » (TMDB le trouve quand même souvent).
 * @param {string} tag Mot-dièse sans le #.
 * @return {string} Mots séparés.
 */
export function splitHashtag(tag: string): string {
  return tag
      .replace(/_/g, ' ')
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .replace(/(\p{L})(\p{N})/gu, '$1 $2')
      .trim();
}

/**
 * Le fragment vaut-il une recherche ? Au moins un mot qui n'est pas du
 * remplissage, et pas trop long : TMDB ne trouve rien avec une phrase.
 * @param {string} fragment Morceau de légende.
 * @return {boolean} Vrai s'il peut être un titre.
 */
function looksLikeTitle(fragment: string): boolean {
  const words = normalizeForMatch(fragment).split(' ').filter(Boolean);
  if (words.length === 0 || words.length > 7) return false;
  const meaningful = words.filter((w) => !FILLER_WORDS.has(w));
  return meaningful.length > 0 && meaningful.join('').length >= 3;
}

/**
 * Les morceaux de la légende qui ont une chance d'être un titre, du plus sûr
 * au moins sûr : ce qui est entre guillemets, puis les mots-dièse, puis les
 * lignes et bouts de phrase courts.
 * @param {string} caption Légende de la vidéo, ou texte lu ou entendu.
 * @param {number} limit Recherches rendues au plus.
 * @return {string[]} Recherches à lancer, sans doublon.
 */
export function captionQueries(
    caption: string, limit = QUERIES_MAX,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const query = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
    const key = normalizeForMatch(query);
    if (!key || seen.has(key) || !looksLikeTitle(query)) return;
    seen.add(key);
    out.push(query);
  };

  const text = caption
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/@[\p{L}\p{N}._]+/gu, ' ');

  // 1. Entre guillemets : « Dune », "Dune", “Dune”.
  for (const match of text.matchAll(/[«“"]\s*([^«»“”"]{2,80}?)\s*[»”"]/g)) {
    push(match[1]);
  }

  // 2. Les mots-dièse qui ne sont pas génériques.
  for (const match of text.matchAll(/#([\p{L}\p{N}_]{3,60})/gu)) {
    if (GENERIC_TAGS.has(normalizeForMatch(match[1]).replace(/ /g, ''))) {
      continue;
    }
    push(splitHashtag(match[1]));
  }

  // 3. Les lignes et bouts de phrase courts, mots-dièse et émojis retirés.
  const plain = text
      .replace(/#[\p{L}\p{N}_]+/gu, ' ')
      .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '\n');
  const fragments = plain.split(/[\n.!?|•·:;()[\]]+|\s[-–—]\s/);
  for (const fragment of fragments) {
    push(fragment);
  }

  // 4. Les énumérations : « The Bear, Severance et Shogun » cherche chacun
  // des trois. Le fragment entier passe d'abord, pour les titres qui
  // contiennent eux-mêmes une virgule ou un « et ».
  for (const fragment of fragments) {
    const parts = fragment.split(/,|\s+(?:et|and|ou|or|&)\s+/i);
    if (parts.length < 2) continue;
    for (const part of parts) push(part);
  }

  // 5. Les phrases trop longues pour être un titre, surtout à l'oral :
  // « il faut absolument regarder The Bear sur Disney » se coupe autour des
  // mots qui encadrent un titre, et « The Bear » ressort seul.
  for (const fragment of fragments) {
    if (normalizeForMatch(fragment).split(' ').length <= 7) continue;
    for (const part of fragment.split(BOUNDARY_WORDS)) {
      push(part);
      for (const piece of part.split(/,|\s+(?:et|and|ou|or|&)\s+/i)) {
        push(piece);
      }
    }
  }

  return out.slice(0, limit);
}

/**
 * Les mots qui encadrent un titre dans une phrase, à l'écrit comme à l'oral.
 * Ils ne servent qu'à couper les phrases de plus de sept mots : un titre
 * court qui en contient un (« Sur la route de Madison ») passe par les
 * étapes précédentes.
 */
const BOUNDARY_WORDS = new RegExp(
    '\\s(?:' + [
      'regarder', 'regarde', 'regardez', 'voir', 'vu', 'vue', 'revoir',
      'film', 'films', 'série', 'séries', 'serie', 'series', 'c\'est',
      'cest', 'sur', 'parce', 'qui', 'que', 'avec', 'dans', 'absolument',
      'faut', 'appelle', 's\'appelle', 'intitulé', 'watch', 'movie',
      'show', 'called', 'titled', 'netflix', 'prime', 'disney', 'canal',
    ].join('|') + ')(?=\\s|$)',
    'iu');

/** Un résultat TMDB, réduit à ce que le classement regarde. */
export interface ScoredInput {
  key: string;
  title: string;
  originalTitle: string | null;
  voteCount: number;
  /** Rang dans chaque recherche qui l'a rendu, 0 en tête. */
  ranks: {query: string; rank: number}[];
}

/** Le classement d'un candidat. */
export interface Scored {
  key: string;
  score: number;
  /** Le titre est écrit tel quel dans la légende. */
  inCaption: boolean;
}

/**
 * Le titre apparaît-il dans la légende, mot pour mot, entre deux limites de
 * mot ? Les titres trop courts (« Up », « It ») ne comptent pas : ils
 * apparaissent dans n'importe quelle phrase.
 * @param {string} title Titre normalisé.
 * @param {string} caption Légende normalisée, entourée d'espaces.
 * @return {boolean} Vrai si le titre est écrit dans la légende.
 */
function titleInCaption(title: string, caption: string): boolean {
  if (!title) return false;
  const words = title.split(' ');
  const meaningful = words.filter((w) => !FILLER_WORDS.has(w));
  if (meaningful.join('').length < 4) return false;
  return caption.includes(` ${title} `);
}

/**
 * Classe les films rendus par les recherches.
 *
 * Le signal le plus fort est un titre écrit tel quel dans la légende. Vient
 * ensuite un titre égal à l'une des recherches (le contenu d'un mot-dièse,
 * par exemple), puis le rang dans TMDB, puis la notoriété, pour départager
 * deux films du même nom.
 * @param {ScoredInput[]} inputs Films rendus, sans doublon.
 * @param {string} caption Légende brute.
 * @param {string[]} queries Recherches lancées.
 * @return {Scored[]} Du plus probable au moins probable.
 */
export function rankCandidates(
    inputs: ScoredInput[], caption: string, queries: string[],
): Scored[] {
  const normalizedCaption = ` ${normalizeForMatch(
      caption.replace(/#([\p{L}\p{N}_]+)/gu, (_, tag) => splitHashtag(tag)),
  )} `;
  const normalizedQueries = new Set(queries.map(normalizeForMatch));
  return inputs
      .map((input) => {
        const titles = [input.title, input.originalTitle ?? '']
            .map(normalizeForMatch);
        const inCaption = titles.some((t) =>
          titleInCaption(t, normalizedCaption));
        const exact = titles.some((t) => t && normalizedQueries.has(t));
        const bestRank = Math.min(...input.ranks.map((r) => r.rank), 20);
        const fame = Math.min(20, Math.log10(input.voteCount + 1) * 5);
        const score = (inCaption ? 100 : 0) + (exact ? 60 : 0) +
          Math.max(0, 10 - bestRank * 2) + fame +
          (input.ranks.length - 1) * 5;
        return {key: input.key, score, inCaption: inCaption || exact};
      })
      .sort((a, b) => b.score - a.score);
}
