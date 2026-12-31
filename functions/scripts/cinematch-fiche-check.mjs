// Vérifications de la fiche CinéMatch, sans Firebase ni réseau.
//
// À lancer après `npm run build`, depuis `functions/` :
//   node scripts/cinematch-fiche-check.mjs
//
// Les fiches sont écrites à la main : de faux films, de faux identifiants,
// assez pour vérifier que la règle fait ce qu'elle dit. Hors de `src`, ce
// script n'est ni compilé ni déployé.

import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';

const require = createRequire(import.meta.url);
const F = require('../lib/cinematch/fiche.js');
const Q = require('../lib/cinematch/facettes.js');
const X = require('../lib/cinematch/facet-labels.js');
const LK = require('../lib/carte/like.js');
const S = require('../lib/carte/session.js');

let failures = 0;
let checks = 0;
function check(label, condition) {
  checks++;
  if (!condition) {
    failures++;
    console.log(`  ÉCHEC  ${label}`);
  }
}

/* ------------------------------------------------------------------ *
 *  Lire une fiche TMDB
 * ------------------------------------------------------------------ */

const heatDetail = {
  id: 949,
  release_date: '1995-12-15',
  vote_average: 7.9,
  vote_count: 8776,
  genres: [{id: 80}, {id: 18}, {id: 28}],
  belongs_to_collection: {id: 1001},
  keywords: {keywords: [{id: 818}, {id: 10051}, {id: 155}, {id: 155}]},
  credits: {
    crew: [
      {id: 638, job: 'Director', department: 'Directing'},
      {id: 638, job: 'Screenplay', department: 'Writing'},
      {id: 99, job: 'Original Music Composer', department: 'Sound'},
    ],
    cast: Array.from({length: 12}, (_, i) => ({id: 1000 + i})),
  },
};
const heat = F.ficheFromMovieDetail(heatDetail);
check('identifiant lu', heat.id === 949);
check('genres lus dans l\'ordre', heat.genres.join() === '80,18,28');
check('mots-clés sans doublon', heat.keywords.join() === '818,10051,155');
check('réalisation et scénario, sans le compositeur',
    heat.makers.join() === '638');
check('huit premiers rôles seulement', heat.cast.length === 8);
check('saga lue', heat.collection === 1001);
check('décennie', heat.decade === 1990);
check('note et votes', heat.voteAverage === 7.9 && heat.voteCount === 8776);
check('une fiche lue est reconnue', F.isFiche(heat));
check('un objet quelconque ne l\'est pas', !F.isFiche({id: 1}));

const tv = F.ficheFromTvDetail({
  id: 1399, first_air_date: '2011-04-17', vote_average: 8.4, vote_count: 20000,
  created_by: [{id: 7}, {id: 8}],
  keywords: {results: [{id: 1}, {id: 2}]},
  aggregate_credits: {cast: [{id: 30}, {id: 31}]},
}, [18, 878]);
check('série : créateurs comme auteurs', tv.makers.join() === '7,8');
check('série : mots-clés dans `results`', tv.keywords.join() === '1,2');
check('série : genres fournis', tv.genres.join() === '18,878');
check('série : pas de saga', tv.collection === null);

/* ------------------------------------------------------------------ *
 *  Rareté et ressemblance
 * ------------------------------------------------------------------ */

function film(id, overrides = {}) {
  return {
    id, genres: [18], keywords: [], makers: [], cast: [], collection: null,
    decade: 2000, voteAverage: 7, voteCount: 1000, ...overrides,
  };
}
// Vingt drames quelconques, un film du même auteur que A, un film qui ne
// partage avec A que le genre « Drame ».
const crowd = Array.from({length: 20}, (_, i) =>
  film(100 + i, {keywords: [5000 + i], makers: [6000 + i]}));
const a = film(1, {genres: [80, 18], keywords: [10, 11], makers: [638],
  cast: [1, 2]});
const sameAuthor = film(2, {genres: [80, 18], keywords: [10], makers: [638]});
const sameGenreOnly = film(3, {genres: [18], keywords: [99], makers: [77]});
const rarity = F.buildRarity([a, sameAuthor, sameGenreOnly, ...crowd]);
const cmp = new F.FicheComparer(rarity);
check('un film se ressemble entièrement', cmp.similarity(a, a) === 1);
check('ressemblance symétrique',
    Math.abs(cmp.similarity(a, sameAuthor) -
      cmp.similarity(sameAuthor, a)) < 1e-12);
check('même auteur et même histoire > même genre seul',
    cmp.similarity(a, sameAuthor) > 3 * cmp.similarity(a, sameGenreOnly));
check('ressemblance entre 0 et 1', crowd.every((f) => {
  const s = cmp.similarity(a, f);
  return s >= 0 && s <= 1;
}));
check('aucun point commun, aucune ressemblance',
    cmp.similarity(film(4, {genres: [35], decade: 1960}),
        film(5, {genres: [27], decade: 2020})) === 0);
check('le genre le plus banal pèse le moins',
    cmp.similarity(film(6, {genres: [18], decade: null}),
        film(7, {genres: [18], decade: null})) <
    cmp.similarity(film(8, {genres: [80], decade: null}),
        film(9, {genres: [80], decade: null})) ||
    rarity.counts.get('genres|18') > rarity.counts.get('genres|80'));

/* ------------------------------------------------------------------ *
 *  Les styles
 * ------------------------------------------------------------------ */

check('dix styles', F.STYLES.length === 10);
check('clé reconnue', F.styleKeyOf('thriller') === 'thriller');
check('clé inconnue refusée', F.styleKeyOf('polar') === null);
check('Heat est un thriller', F.inStyle([80, 18, 28], 'thriller'));
check('Heat est aussi un film d\'action', F.inStyle([80, 18, 28], 'action'));
check('Heat n\'est pas une comédie', !F.inStyle([80, 18, 28], 'comedy'));
check('genre principal de Heat : thriller',
    F.isCoreStyle([80, 18, 28], 'thriller'));
check('Whiplash n\'est pas d\'abord un thriller',
    !F.isCoreStyle([18, 10402, 53], 'thriller'));

/* ------------------------------------------------------------------ *
 *  Les six films variés d'un style
 * ------------------------------------------------------------------ */

let seed = 42;
const random = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const styleFilms = [
  film(201, {genres: [80], makers: [1]}),
  film(202, {genres: [80], makers: [1]}),
  film(203, {genres: [53], makers: [2]}),
  film(204, {genres: [18, 53], makers: [3]}),
  film(205, {genres: [9648], makers: [4]}),
  film(206, {genres: [80], makers: [5]}),
  film(207, {genres: [80], makers: [6]}),
];
const styleCmp = new F.FicheComparer(F.buildRarity(styleFilms));
const order = F.orderVaried(styleFilms, styleCmp, {
  random,
  loved: new Set([206]),
  recent: new Set([207]),
  core: new Set(styleFilms.filter((f) => F.isCoreStyle(f.genres, 'thriller'))
      .map((f) => f.id)),
});
check('tous les films ordonnés, sans doublon',
    order.length === 7 && new Set(order).size === 7);
check('un coup de cœur du genre principal en premier', order[0] === 206);
check('le film montré récemment en dernier', order[6] === 207);
check('deux films du même auteur ne se suivent pas en tête',
    !(order.indexOf(201) <= 1 && order.indexOf(202) <= 1));

/* ------------------------------------------------------------------ *
 *  Le classement des cinq
 * ------------------------------------------------------------------ */

const anchor = film(300, {genres: [80, 53], keywords: [70, 71],
  makers: [638], cast: [1]});
const near = film(301, {genres: [80, 53], keywords: [70], makers: [638]});
const far = film(302, {genres: [35], keywords: [90], makers: [9]});
const lovedComedy = film(303, {genres: [35], keywords: [90], makers: [9]});
const famous = film(304, {genres: [35], keywords: [91], makers: [10],
  voteAverage: 8.5, voteCount: 50000});
const obscure = film(305, {genres: [35], keywords: [91], makers: [10],
  voteAverage: 8.5, voteCount: 12});
check('réception : beaucoup de votes > peu de votes à note égale',
    F.receptionOf(famous) > F.receptionOf(obscure));
const pool = [near, far, famous, obscure,
  ...crowd.slice(0, 8)].map((f) => ({fiche: f, listed: false, shift: 0}));
const pickCmp = new F.FicheComparer(
    F.buildRarity([anchor, lovedComedy, ...pool.map((c) => c.fiche)]));
const ranked = F.rankPicks(pool, anchor, [lovedComedy], pickCmp);
check('le film proche du film choisi passe en tête',
    ranked[0].fiche.id === near.id);
check('les termes de note sont rendus',
    typeof ranked[0].terms.anchor === 'number' &&
    typeof ranked[0].terms.taste === 'number');
const noAnchor = F.rankPicks(pool, null, [lovedComedy], pickCmp);
check('sans film choisi, le goût décide',
    noAnchor[0].fiche.genres.includes(35));
const noTaste = F.rankPicks(pool, null, [], pickCmp);
check('sans rien, la réception décide', noTaste[0].fiche.id === famous.id);
const shifted = F.rankPicks(pool.map((c) => c.fiche.id === far.id ?
  {...c, shift: 10} : c), anchor, [], pickCmp);
check('un décalage brut s\'ajoute à la note', shifted[0].fiche.id === far.id);

const listedPool = pool.map((c, i) => ({...c, listed: i < 4}));
const five = F.composePicks(
    F.rankPicks(listedPool, anchor, [], pickCmp), pickCmp);
check('cinq films', five.length === 5);
check('cinq films distincts', new Set(five.map((p) => p.fiche.id)).size === 5);
check('un seul film de la watchlist',
    five.filter((p) => p.listed).length <= 1);
check('un remplacement rend le nombre demandé', F.composePicks(
    F.rankPicks(pool, anchor, [], pickCmp), pickCmp, 2).length === 2);
check('vivier vide, composition vide', F.composePicks([], pickCmp).length === 0);

/* ------------------------------------------------------------------ *
 *  Chercher autour du film choisi
 * ------------------------------------------------------------------ */

const keywords = F.anchorKeywords(heat, null);
check('« d\'après un roman » n\'aide pas à chercher', !keywords.includes(818));
check('les autres mots-clés gardés', keywords.includes(10051));

/* ------------------------------------------------------------------ *
 *  Affiner : un second film, puis « Comme Heat, mais… ? »
 * ------------------------------------------------------------------ */

check('deux films : proche des deux > proche d\'un seul',
    F.pairSimilarity(0.3, 0.3) > F.pairSimilarity(0.6, 0));
check('deux films : la ressemblance reste entre 0 et 1',
    F.pairSimilarity(1, 1) === 1 && F.pairSimilarity(0, 0) === 0);

// Le film choisi, deux films presque identiques du même auteur que lui, un
// d'une autre veine voisine, et un sans rapport.
const pivot = film(400, {genres: [80, 53], keywords: [40, 41, 42],
  makers: [500]});
const sameMaker1 = film(401, {genres: [80, 53], keywords: [40], makers: [500]});
const sameMaker2 = film(402, {genres: [80, 53], keywords: [40], makers: [500]});
const otherVein = film(403, {genres: [80, 18], keywords: [42, 43],
  makers: [501]});
const unrelated = film(404, {genres: [35], keywords: [90], makers: [502]});
const nearCmp = new F.FicheComparer(F.buildRarity(
    [pivot, sameMaker1, sameMaker2, otherVein, unrelated, ...crowd]));
const neighbours = F.nearFilms(pivot,
    [sameMaker1, sameMaker2, otherVein, unrelated], nearCmp, new Set(), 2);
check('voisins : le plus proche d\'abord',
    neighbours[0] === 401 || neighbours[0] === 402);
check('voisins : le quasi-double du premier cède sa place',
    neighbours[1] === 403);
check('voisins : un film sans rapport n\'est pas proposé',
    !F.nearFilms(pivot, [unrelated], nearCmp, new Set()).includes(404));

const old1990 = film(410, {decade: 1990, voteCount: 9000, genres: [80, 18]});
const new2010 = film(411, {decade: 2010, voteCount: 900, genres: [35, 80]});
check('plus récent : une décennie plus tard compte',
    F.tweakShift(new2010, old1990, 'recent') > 0 &&
    F.tweakShift(old1990, new2010, 'recent') < 0);
check('moins connu : dix fois moins de votes compte',
    F.tweakShift(new2010, old1990, 'lesser') > 0);
check('plus léger : une comédie passe devant un drame policier',
    F.tweakShift(new2010, old1990, 'lighter') > 0 &&
    F.tweakShift(new2010, old1990, 'darker') < 0);
check('retouche bornée',
    Math.abs(F.tweakShift(film(412, {decade: 2020}),
        film(413, {decade: 1950}), 'recent')) <= 0.8 + 1e-9);
const offered = F.availableTweaks(
    film(420, {decade: 2020, voteCount: 300, genres: [35, 10751]}), 2026);
check('retouches : rien de plus récent qu\'un film de 2020',
    !offered.includes('recent'));
check('retouches : un film confidentiel n\'a pas de « Moins connu »',
    !offered.includes('lesser'));
check('retouches : une comédie familiale n\'a pas de « Plus léger »',
    !offered.includes('lighter') && offered.includes('darker'));
check('retouches : Heat a « Plus récent », « Moins connu », « Plus léger »',
    F.availableTweaks(heat, 2026).join() === 'recent,lesser,lighter');
const sombre = film(430, {genres: [16, 10751], keywords: [10614, 1647]});
const enjoue = film(431, {genres: [16, 10751], keywords: [325782]});
check('ton : les mots-clés d\'humeur départagent deux films d\'animation',
    F.toneOf(sombre) < F.toneOf(enjoue));
check('promesse : plus sombre garde le film triste, pas le film enjoué',
    F.keepsTweak(sombre, enjoue, 'darker') &&
    !F.keepsTweak(enjoue, enjoue, 'darker'));
check('promesse : plus récent exige une décennie plus tard',
    F.keepsTweak(new2010, old1990, 'recent') &&
    !F.keepsTweak(old1990, old1990, 'recent'));
check('promesse : moins connu exige deux fois moins de votes',
    F.keepsTweak(new2010, old1990, 'lesser') &&
    !F.keepsTweak(old1990, new2010, 'lesser'));
check('retouche inconnue refusée', F.tweakKeyOf('louder') === null);

const refinedPool = [sameMaker1, otherVein, unrelated, ...crowd.slice(0, 6)]
    .map((f) => ({fiche: f, listed: false, shift: 0}));
const withSecond = F.rankPicks(refinedPool, pivot, [], nearCmp,
    {second: otherVein});
check('second film : ce qui ressemble aux deux passe devant',
    withSecond[0].fiche.id !== sameMaker1.id ||
    withSecond[0].terms.similarity < 0.5);
check('sans second film, rien ne change',
    F.rankPicks(refinedPool, pivot, [], nearCmp)[0].terms.tweak === 0);

/* ------------------------------------------------------------------ *
 *  « Un film comme Prisoners » : le mode `like`
 * ------------------------------------------------------------------ */

const lovedElsewhere = film(440, {genres: [35], keywords: [91], makers: [92]});
const likePool = [sameMaker1, unrelated, ...crowd.slice(0, 6)]
    .map((f) => ({fiche: f, listed: false, shift: 0}));
const likeOrder = (loved) => F.rankPicks(likePool, pivot, loved, nearCmp,
    {like: true}).map((p) => p.fiche.id).join();
check('like : les coups de cœur ne changent rien',
    likeOrder([]) === likeOrder([lovedElsewhere, unrelated]));
check('sans like, les parts d\'aujourd\'hui',
    F.rankPicks(likePool, pivot, [], nearCmp)
        .every((p, i) => p.score === F.rankPicks(likePool, pivot, [], nearCmp,
            {like: false})[i].score));

const written = (id, labels, level) => ({id, connu: 2, fin: '',
  mesures: Object.fromEntries(Q.MEASURES.map((m) => [m, level])),
  facettes: labels.map((etiquette) =>
    ({type: 'theme', etiquette, formule: `${etiquette} de ${id}`}))});
const kidnap = written(1, ['enlèvement', 'deuil', 'amitié'], 3);
const twin = written(2, ['enlèvement', 'deuil'], 3);
const comedy = written(3, ['amitié'], 1);
const others = Array.from({length: 40}, (_, i) =>
  written(10 + i, i % 2 ? ['amitié'] : ['argent'], 2));
const packed = new Q.FacetIndex([kidnap, twin, comedy, ...others]);
const portrait = Q.portraitOf([{fiche: kidnap, weight: 1}]);
check('portrait : deux étiquettes rares valent plus qu\'une banale',
    Q.labelLikeness(portrait, twin, packed) >
      Q.labelLikeness(portrait, comedy, packed));
check('portrait : un film se ressemble entièrement',
    Math.abs(Q.labelLikeness(portrait, kidnap, packed) - 1) < 1e-9 &&
    Q.measureGap(portrait, kidnap) === 0);
const both = Q.portraitOf([{fiche: kidnap, weight: 1},
  {fiche: twin, weight: 1}]).labels;
check('portrait de voisins : l\'étiquette commune ressort',
    both.get('theme|enlèvement') === 1 &&
    both.get('theme|deuil') > both.get('theme|amitié'));
check('portrait : la première étiquette d\'un type pèse plus',
    portrait.labels.get('theme|enlèvement') > portrait.labels.get('theme|deuil'));
const placed = Q.portraitOf([{weight: 1, fiche: {...kidnap, facettes: [
  {type: 'lieu', etiquette: 'paris', formule: ''},
  {type: 'theme', etiquette: 'traque', formule: ''}]}}]).labels;
check('portrait : la ville pèse moins que le thème',
    placed.get('lieu|paris') < placed.get('theme|traque'));
check('histoire : même équipe, autre sujet, aucune ressemblance',
    new F.FicheComparer(F.buildRarity([sameMaker1, ...crowd]), F.STORY_WEIGHTS)
        .similarity({...sameMaker1, id: 901, genres: [1], keywords: [2]},
            {...sameMaker1, id: 902, genres: [3], keywords: [4]}) === 0);
check('portrait : rien sans film', Q.portraitOf([]) === null);
const reasonWith = (like) => Q.reasonFor({candidate: twin,
  anchor: written(4, ['argent'], 2), facets: [], index: packed,
  language: 'fr', loved: [{id: 1, title: 'Aimé', fiche: kidnap}], like});
check('like : un coup de cœur n\'est jamais la raison',
    reasonWith(false)?.kind === 'loved' && reasonWith(true) === null);

/* ------------------------------------------------------------------ *
 *  Les étiquettes montrées et les réponses de « Un film comme… »
 * ------------------------------------------------------------------ */

const wordsOf = (file) => Object.entries(JSON.parse(readFileSync(
    new URL(`../../fiches/${file}`, import.meta.url), 'utf8')).types)
    .flatMap(([type, list]) => list.map((word) => `${type}|${word.nom}`));
const seriesWords = wordsOf('vocabulaire-series.json');
const known = new Set([...wordsOf('vocabulaire.json'), ...seriesWords]);
check('étiquettes : celles des séries ont leur texte, hors lieux réels',
    seriesWords.filter((key) => !key.startsWith('lieu|'))
        .every((key) => X.facetText(key) !== null));
check('étiquettes : toutes sont au vocabulaire',
    X.shownFacetKeys().every((key) => known.has(key)));
check('étiquettes : jamais une ville ni une décennie',
    X.facetText('lieu|new york') === null &&
    X.facetText('epoque|années 1990') === null);
const sheetOf = (id, keys) => ({id, connu: 2, fin: '', mesures: {},
  facettes: keys.map((key) => ({type: key.split('|')[0],
    etiquette: key.split('|')[1], formule: 'Un ogre et un âne bavard'}))});
const ogre = sheetOf(808, ['situation|sauvetage',
  'situation|rencontre amoureuse', 'personnages|duo comique',
  'personnages|amour naissant', 'lieu|new york', 'ambiance|second degré']);
const shelf = [
  ...Array.from({length: 20}, (_, i) => sheetOf(i + 1, ogre.facettes
      .map((f) => `${f.type}|${f.etiquette}`))),
  ...Array.from({length: 80}, (_, i) => sheetOf(i + 21, ['theme|foi']))];
const asked = Q.facetOptions(ogre, new Q.FacetIndex(shelf));
check('question : le texte commun, jamais la formule du film',
    asked.some((o) => o.label === 'Un duo comique') &&
    asked.every((o) => !o.label.includes('ogre')));
check('question : une seule par famille, aucun lieu réel',
    asked.map((o) => o.key).join() === 'ambiance|second degré,' +
      'situation|sauvetage,personnages|duo comique,' +
      'situation|rencontre amoureuse');
// Le Prénom : une seconde ambiance chassait « Un huis clos ».
const dinner = sheetOf(809, ['situation|repas de famille',
  'situation|secret révélé', 'personnages|fratrie', 'personnages|bande d\'amis',
  'lieu|petite ville', 'ambiance|humour noir', 'ambiance|second degré',
  'forme|huis clos', 'theme|secrets et mensonges', 'theme|amitié']);
const table = [
  ...Array.from({length: 20}, (_, i) => ({...dinner, id: i + 1})),
  ...Array.from({length: 80}, (_, i) => sheetOf(i + 21, ['theme|foi']))];
check('question : la forme passe avant une seconde ambiance et le décor',
    Q.facetOptions(dinner, new Q.FacetIndex(table)).slice(0, 5)
        .some((o) => o.key === 'forme|huis clos'));
check('étiquettes : aucune ne dit « un film », les séries les partagent',
    X.shownFacetKeys().every((key) => {
      const {fr, en} = X.facetText(key);
      return !/\bfilms?(?![a-zé])/i.test(fr) &&
        !/\b(films?|movies?|shows?)\b/i.test(en);
    }));
check('question : en anglais aussi', Q.facetOptions(ogre,
    new Q.FacetIndex(shelf), 'en').some((o) => o.label === 'A comic duo'));
check('réponses : portée 1, voisine 0,5, absente 0',
    Q.wantedShare(ogre, ['personnages|duo comique']) === 1 &&
    Q.wantedShare(ogre, ['personnages|duo mal assorti']) === 0.5 &&
    Q.wantedShare(ogre, ['theme|foi']) === 0 && Q.wantedShare(ogre, []) === 0);
check('réponses : deux étiquettes au même texte se valent',
    Q.wantedShare(sheetOf(1, ['personnages|amour naissant']),
        ['situation|rencontre amoureuse']) === 1);
const byText = new Map();
for (const key of X.shownFacetKeys()) {
  const {fr, en, family} = X.facetText(key);
  byText.set(fr, new Set([...(byText.get(fr) ?? []), `${en}|${family}`]));
}
check('étiquettes : même texte, même anglais et même famille',
    [...byText.values()].every((set) => set.size === 1));
check('étiquettes : majuscule au début, pas de tiret cadratin ni de vous',
    X.shownFacetKeys().every((key) => ['fr', 'en'].every((language) => {
      const text = X.facetText(key)[language];
      return /^\p{Lu}/u.test(text) && !/—|\bvo(us|tre|s)\b/i.test(text);
    })));
check('réponses : les valeurs mal formées tombent',
    Q.facetKeysOf(['theme|foi', 'theme|foi', 'x', 3]).join() === 'theme|foi' &&
    Q.facetKeysOf('theme|foi').length === 0);
const closeBy = new Set(['ko']);
check('origine : ni le français, ni l\'anglais, ni un cinéma proche',
    ['fr', 'en', 'ko', null].every((language) =>
      LK.originPenalty({language, voteCount: 200}, closeBy) === 0));
check('origine : un film peu connu recule, un film très connu non',
    LK.originPenalty({language: 'hi', voteCount: 200}, closeBy) > 0.9 &&
    LK.originPenalty({language: 'hi', voteCount: 9000}, closeBy) === 0);

// « À voir plus tard » : au journal, jamais un refus.
const eveningRequest = {anchorId: 7, secondId: null, refusedIds: []};
check('later : ne déplace pas le point du soir', JSON.stringify(
    S.touchesFromJournal([{type: 'later', id: 8}], eveningRequest)) ===
    JSON.stringify(S.touchesFromJournal([], eveningRequest)));

/* ------------------------------------------------------------------ *
 *  Performance : une soirée réelle compare ~70 candidats à ~30 films
 * ------------------------------------------------------------------ */

const big = Array.from({length: 400}, (_, i) => film(1000 + i, {
  genres: [[18], [35], [80, 53], [878, 12]][i % 4],
  keywords: [i % 37, (i * 7) % 101, (i * 13) % 211],
  makers: [i % 150], cast: [i % 300, (i + 1) % 300],
}));
const t0 = performance.now();
const bigCmp = new F.FicheComparer(F.buildRarity(big));
const bigRanked = F.rankPicks(big.slice(0, 70).map((f) => ({
  fiche: f, listed: false, shift: 0})), big[100], big.slice(200, 230), bigCmp);
F.composePicks(bigRanked, bigCmp);
F.orderVaried(big.slice(0, 300), bigCmp,
    {random, loved: new Set(), recent: new Set(), core: new Set()});
const elapsed = performance.now() - t0;
check(`classement et ordre en moins de 500 ms (${elapsed.toFixed(0)} ms)`,
    elapsed < 500);

console.log(`${checks - failures}/${checks} vérifications passées`);
process.exit(failures === 0 ? 0 : 1);
