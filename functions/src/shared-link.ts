/**
 * Le partage d'une vidéo vers Cinechill : de quel film parle-t-elle ?
 *
 * Le bouton Partager de TikTok n'envoie qu'un lien. Ce module
 * en tire la légende publique de la vidéo, puis, de la légende, les morceaux
 * de texte qui ont une chance d'être un titre. La recherche TMDB elle-même
 * reste dans `index.ts`, avec le reste des appels à TMDB.
 *
 * Aucune IA : la légende est lue telle quelle. Quand le titre n'est écrit que
 * sur l'image ou dit à l'oral, ce module ne le trouvera pas, et c'est à
 * l'écran de partage de proposer la recherche à la main. Décision de Pierre,
 * 10 décembre 2026.
 */

/**
 * Les sources qu'on sait lire. Toute autre adresse est refusée.
 *
 * TikTok seulement depuis le 10 décembre 2026 (décision de Pierre) : sa page
 * publique porte la transcription et le texte posé sur la vidéo. Instagram
 * ne donne rien sans compte connecté, et YouTube n'a jamais été visé.
 */
export type SharedPlatform = 'tiktok';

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
 * applications ajoutent au partage (`_t`, `_r`, `is_from_webapp`…).
 * @param {URL} url Adresse après redirections.
 * @return {string} Adresse propre.
 */
export function canonicalURL(url: URL): string {
  const clean = new URL(url.toString());
  for (const key of [...clean.searchParams.keys()]) {
    clean.searchParams.delete(key);
  }
  clean.hash = '';
  return clean.toString();
}

/** La légende et l'auteur lus sur une page. */
interface PageFacts {
  caption: string | null;
  author: string | null;
  /** Le texte posé sur la vidéo avec l'outil texte de la plateforme. */
  screenText?: string | null;
  /** L'adresse de la transcription de ce qui est dit, quand il y en a une. */
  subtitleURL?: string | null;
}

/** Ce qu'une plateforme dit publiquement d'une vidéo. */
export interface VideoFacts {
  platform: SharedPlatform;
  url: string;
  caption: string | null;
  author: string | null;
  /** Le texte posé sur la vidéo (TikTok seulement). */
  screenText: string | null;
  /** Ce qui est dit, d'après la transcription de la plateforme (TikTok). */
  speech: string | null;
}

/** Longueur gardée d'une transcription. */
export const TRANSCRIPT_MAX = 4000;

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
 * Lit une réponse oEmbed de TikTok : `title` est la légende de la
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
    const video = item.video as Record<string, unknown> | undefined;
    return {
      caption: cleanText(item.desc),
      author: cleanText(author?.uniqueId)?.slice(0, 80) ?? null,
      screenText: tiktokStickerText(item.stickersOnItem),
      subtitleURL: tiktokSubtitleURL(video),
    };
  }
  return {caption: null, author: null};
}

/**
 * Le texte posé sur une vidéo TikTok avec l'outil texte de l'application.
 * TikTok le range à part (`stickersOnItem`), ce qui évite de le lire sur
 * l'image. Le texte incrusté au montage, hors de TikTok, n'y est pas.
 * @param {unknown} raw `stickersOnItem`.
 * @return {string | null} Une ligne par texte.
 */
export function tiktokStickerText(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const lines = raw.flatMap((sticker) => {
    const texts = (sticker as {stickerText?: unknown})?.stickerText;
    return Array.isArray(texts) ?
      texts.filter((t): t is string => typeof t === 'string') : [];
  });
  return cleanText(lines.join('\n'), TRANSCRIPT_MAX);
}

/** Les hôtes d'où une transcription TikTok peut être lue. */
const SUBTITLE_HOST_SUFFIXES = [
  '.tiktokcdn.com', '.tiktokcdn-eu.com', '.tiktokcdn-us.com', '.tiktok.com',
];

/**
 * L'adresse de la transcription d'une vidéo TikTok.
 *
 * TikTok sous-titre automatiquement les vidéos parlées (`subtitleInfos`).
 * On prend celle de la langue d'origine, au format JSON des sous-titres du
 * créateur si possible, en WebVTT sinon. L'adresse vient de la page, elle
 * est donc revérifiée : https, et hôte de TikTok seulement.
 * @param {Record<string, unknown> | undefined} video `itemStruct.video`.
 * @return {string | null} L'adresse, ou null.
 */
export function tiktokSubtitleURL(
    video: Record<string, unknown> | undefined,
): string | null {
  const infos = Array.isArray(video?.subtitleInfos) ?
    video?.subtitleInfos as Record<string, unknown>[] : [];
  const original = ((video?.claInfo as Record<string, unknown> | undefined)
      ?.originalLanguageInfo as Record<string, unknown> | undefined)
      ?.languageCode;
  const usable = infos.filter((info) => {
    if (typeof info?.Url !== 'string') return false;
    try {
      const url = new URL(info.Url);
      return url.protocol === 'https:' &&
        SUBTITLE_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
    } catch {
      return false;
    }
  });
  const score = (info: Record<string, unknown>) =>
    (typeof original === 'string' &&
      String(info.LanguageCodeName ?? '').startsWith(original) ? 2 : 0) +
    (info.Format === 'creator_caption' ? 1 : 0);
  const best = usable.sort((a, b) => score(b) - score(a))[0];
  return best ? String(best.Url) : null;
}

/**
 * Le texte d'une transcription TikTok, qu'elle soit en JSON (`utterances`)
 * ou en WebVTT. Une ligne par phrase prononcée.
 * @param {string} body Contenu du fichier.
 * @return {string | null} La transcription.
 */
export function transcriptText(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed.startsWith('{')) {
    try {
      const data = JSON.parse(trimmed) as {utterances?: {text?: unknown}[]};
      const lines = (data.utterances ?? [])
          .map((u) => u?.text)
          .filter((t): t is string => typeof t === 'string');
      return cleanText(lines.join('\n'), TRANSCRIPT_MAX);
    } catch {
      return null;
    }
  }
  const lines = trimmed.split(/\r?\n/).filter((line) => {
    const l = line.trim();
    return l.length > 0 && l !== 'WEBVTT' && !l.includes('-->') &&
      !/^\d+$/.test(l) && !/^(NOTE|STYLE|REGION)\b/.test(l);
  });
  return cleanText(lines.join('\n'), TRANSCRIPT_MAX);
}

/**
 * Télécharge et lit une transcription.
 * @param {string} url Adresse déjà vérifiée par `tiktokSubtitleURL`.
 * @return {Promise<string | null>} La transcription.
 */
async function readTranscript(url: string): Promise<string | null> {
  try {
    const response = await fetchBounded(url, '*/*');
    if (!response.ok) return null;
    return transcriptText((await response.text()).slice(0, 500_000));
  } catch {
    return null;
  }
}

/**
 * Va chercher ce que la plateforme dit publiquement de la vidéo.
 * @param {URL} received Adresse reçue, déjà acceptée par `parseSharedURL`.
 * @return {Promise<VideoFacts>} Légende et auteur, quand on les a.
 */
export async function fetchVideoFacts(received: URL): Promise<VideoFacts> {
  const url = await resolveRedirects(received);
  const platform: SharedPlatform = 'tiktok';
  const kept = canonicalURL(url);
  // La page d'abord : elle seule porte la transcription et le texte posé sur
  // la vidéo. L'oEmbed reste un recours pour la légende.
  let facts = await readTikTokPage(kept);
  if (!facts.caption) {
    const embedded = await readOEmbed(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(kept)}`);
    facts = {...facts, ...embedded, author: facts.author ?? embedded.author};
  }
  const speech = facts.subtitleURL ?
    await readTranscript(facts.subtitleURL) : null;
  return {
    platform,
    url: kept,
    caption: facts.caption,
    author: facts.author,
    screenText: facts.screenText ?? null,
    speech,
  };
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
 * @param {boolean} spoken Texte parlé : chaque phrase est coupée autour des
 *   mots qui encadrent un titre, même courte (« next one is Dune »).
 * @return {string[]} Recherches à lancer, sans doublon.
 */
export function captionQueries(
    caption: string, limit = QUERIES_MAX, spoken = false,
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

  if (spoken) {
    for (const query of spokenQueries(text)) push(query);
    return out.slice(0, limit);
  }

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

  // 5. Les phrases trop longues pour être un titre :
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
 * Les mots après lesquels, à l'oral, vient un titre : « I'm gonna mention
 * the stranger », « next one is Society of the Snow », « il faut regarder
 * The Bear ». La phrase n'est pas ponctuée par la transcription : on prend ce
 * qui suit le mot repère, jusqu'au prochain mot qui encadre un titre.
 */
const SPOKEN_TRIGGERS = new RegExp(
    '(?:^|\\s)(?:' + [
      'mention', 'mentionner', 'called', 'named', 'titled', 's\'appelle',
      'appelle', 'intitulé', 'is', 'c\'est', 'cest', 'regarder', 'regardez',
      'regarde', 'watch', 'because', 'recommend', 'recommande', 'conseille',
      'voir', 'découvrir', 'film', 'série', 'movie', 'series', 'show',
    ].join('|') + ')\\s+',
    'giu');

/**
 * Les titres probables d'une transcription : ce qui suit chaque mot repère,
 * coupé au mot suivant qui encadre un titre, puis aux énumérations.
 * @param {string} text Transcription, une phrase par ligne.
 * @return {string[]} Morceaux à chercher, dans l'ordre où ils sont dits.
 */
function spokenQueries(text: string): string[] {
  const strong: string[] = [];
  const weak: string[] = [];
  for (const line of text.split(/[\n.!?]+/)) {
    for (const match of line.matchAll(SPOKEN_TRIGGERS)) {
      const trigger = normalizeForMatch(match[0]);
      const target = STRONG_TRIGGERS.has(trigger) ? strong : weak;
      const rest = line.slice((match.index ?? 0) + match[0].length);
      // « mention is Society of the Snow » : un mot repère peut en suivre un
      // autre, on saute les morceaux vides.
      const piece = (' ' + rest).split(BOUNDARY_WORDS)
          .find((p) => p.trim().length > 0) ?? '';
      for (const part of [
        piece, ...piece.split(/,|\s+(?:et|and|ou|or|&)\s+/i),
      ]) {
        const first = normalizeForMatch(part).split(' ')[0];
        if (!first || NOT_A_TITLE_START.has(first)) continue;
        target.push(part);
      }
    }
  }
  return [...strong, ...weak];
}

/** Les repères après lesquels le titre suit presque à coup sûr. */
const STRONG_TRIGGERS = new Set([
  'mention', 'mentionner', 'called', 'named', 'titled', 's appelle',
  'appelle', 'intitule', 'regarder', 'regardez', 'regarde', 'watch',
  'recommend', 'recommande', 'conseille', 'decouvrir',
]);

/**
 * Les mots par lesquels un morceau de phrase parlée commence quand ce n'est
 * pas un titre : « a true story », « one of the best », « that everyone ».
 * Un vrai titre qui commence ainsi (« A Quiet Place ») reste trouvable par
 * la légende, le texte écrit ou la recherche à la main.
 */
const NOT_A_TITLE_START = new Set([
  'a', 'an', 'and', 'any', 'some', 'that', 'this', 'these', 'those', 'one',
  'over', 'so', 'very', 'such', 'really', 'just', 'also', 'probably', 'if',
  'you', 'your', 'i', 'it', 'its', 'my', 'amazing', 'pretty', 'in', 'on',
  'of', 'everyone', 'everybody', 'tout', 'tous', 'toutes',
  'un', 'une', 'des', 'du', 'de', 'que', 'qui', 'tres', 'trop', 'vraiment',
  'comme', 'pas', 'plus', 'tu', 'je', 'on', 'il', 'elle', 'ce', 'ca', 'si',
  'quand', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'franchement', 'genre',
]);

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
      'mention', 'mentionner', 'gonna', 'is', 'was', 'one', 'next',
      'recommend', 'recommande', 'conseille', 'about', 'starring', 'avec',
      'it\'s', 'this', 'that', 'ça', 'là', 'aussi', 'enfin', 'ensuite',
      'premier', 'première', 'deuxième', 'dernier', 'dernière',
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
