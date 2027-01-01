// Sert une liste fixe de demandes guidées, pour comparer deux versions du serveur.
//   SIM_FORMAT=series sert des séries.
//   SIM_SEED=7 change de demandes, pour confirmer un réglage sur un tirage neuf.
//   SIM_SKIP=ids.json écarte des films de départ (ceux d'un apprentissage).
//   SIM_WIDE=1 pose les mêmes demandes sans plateforme (« Chercher partout »).
//   SIM_LIB=/chemin/lib node serve.cjs <nom> [demandes] [reponse|retouche|nu|comme|comme-reponse]   → out/served-<nom>.json
'use strict';
require('./paths.cjs');
const {W, P, I, Q, idx, dark, gap, mean, fs} = require('./ana.cjs');
const Persons = require('./personas.cjs');

const [, , name, limit = '400', kind = 'reponse'] = process.argv;
const FORMAT = process.env.SIM_FORMAT === 'series' ? 'series' : 'film';
const isFilm = FORMAT === 'film';
/** Les coups de cœur d'une personne dans le format servi. */
const lovedOf = (person) => (isFilm ? person.loved : person.lovedSeries);
const KNOWN_VOTES = isFilm ? 1500 : 600;
const SEED = Number(process.env.SIM_SEED ?? 0);
const SKIP = new Set(
  process.env.SIM_SKIP ? JSON.parse(fs.readFileSync(process.env.SIM_SKIP, 'utf8')) : [],
);
const PLATFORMS = [['8'], ['8'], [], ['8', '119', '337'], ['119'], ['337'], ['381'], ['1899']];

const platformsOf = (p) => (process.env.SIM_WIDE ? [] : PLATFORMS[p % PLATFORMS.length]);

const TWEAKS = ['lighter', 'darker', 'recent', 'lesser'];
/** Une retouche qui a un sens pour ce film, quelle que soit la version mesurée. */
const sensible = (tweak, id) => {
  const film = I(FORMAT, id);
  const tone = dark(P(FORMAT).get(id));
  return tweak === 'lighter'
    ? tone >= 4
    : tweak === 'darker'
      ? tone <= 7
      : tweak === 'recent'
        ? film.y <= 2011
        : film.vc >= KNOWN_VOTES;
};
/** La retouche est-elle tenue, d'après la fiche, l'année ou les votes ? */
const kept = (e, id) => {
  const [film, from] = [I(FORMAT, id), I(FORMAT, e.anchorId)];
  const sheets = [id, e.anchorId].map((x) => P(FORMAT).get(x));
  if (e.tweak === 'recent') return film.y > from.y;
  if (e.tweak === 'lesser') return film.vc < from.vc;
  const gap = sheets[0] ? dark(sheets[0]) - dark(sheets[1]) : 0;
  return e.tweak === 'darker' ? gap > 0 : gap < 0;
};

/**
 * Demandes sans réponse ni retouche, par paires : un même film de départ pour
 * deux personnes aux goûts différents. Ce qui distingue leurs cinq films dit
 * combien la personne compte.
 */
async function plainPairs(served) {
  const fans = [];
  for (let n = SEED * 400; fans.length < 160; n++) {
    const person = Persons.build(W, n);
    if (lovedOf(person).filter((id) => P(FORMAT).has(id)).length >= 8) fans.push(person);
  }
  for (let p = 0; served.length < Number(limit); p++) {
    const random = Persons.rng(p * 211 + 3 + SEED * 100003);
    const first = fans[p % fans.length];
    const second = Persons.pick(
      random,
      fans.filter((fan) => fan !== first),
    );
    const anchorId = Persons.pick(
      random,
      lovedOf(first).filter((id) => P(FORMAT).has(id)),
    );
    if (SKIP.has(anchorId)) continue;
    const platformIds = platformsOf(p);
    for (const [side, person] of [first, second].entries()) {
      const uid = `n${p}-${side}`;
      W.resetClock();
      W.user(uid, {
        ...person,
        [isFilm ? 'loved' : 'lovedSeries']: [...new Set([anchorId, ...lovedOf(person)])],
        disliked: person.disliked.filter((id) => id !== anchorId),
      });
      const reply = await W.picks(uid, {
        format: FORMAT,
        anchorId,
        eveningId: uid,
        situation: {
          company: 'alone',
          duration: 'any',
          platformIds,
          watchRegion: 'FR',
        },
      });
      served.push({
        p: p * 2 + side,
        anchorId,
        facets: [],
        tweak: null,
        platformIds,
        loved: lovedOf(person).filter((id) => id !== anchorId),
        widened: reply.body.widened ?? null,
        distant: reply.body.distant ?? null,
        ids: (reply.body.films ?? []).map((film) => film.id),
      });
    }
  }
}

/** « Un film comme… », avec ou sans réponse : un film connu sur deux, un plus rare sur deux. */
async function likes(served, answered) {
  const known = isFilm
    ? W.carte.films.map((film) => film.id)
    : [...W.tv.keys()].filter((id) => I(FORMAT, id).prov.length > 0);
  const titles = known
    .filter((id) => P(FORMAT).has(id) && !SKIP.has(id))
    .sort((a, b) => I(FORMAT, b).vc - I(FORMAT, a).vc);
  const half = isFilm ? 1200 : 500;
  for (let p = 0; served.length < Number(limit); p++) {
    const random = Persons.rng(p * 307 + 11 + SEED * 100003);
    const anchorId = Persons.pick(
      random,
      p % 2 === 0 ? titles.slice(0, half) : titles.slice(half, 5 * half),
    );
    const platformIds = platformsOf(p);
    const uid = `l${p}`;
    W.resetClock();
    W.user(uid, {});
    const situation = {company: 'alone', duration: 'any', platformIds, watchRegion: 'FR'};
    let facets = [];
    if (answered) {
      const near = await W.starters(uid, {
        format: FORMAT,
        nearId: anchorId,
        mode: 'like',
        situation,
      });
      const options = (near.body.facets ?? []).map((facet) => facet.key);
      if (options.length === 0) continue;
      facets = Persons.shuffle(random, options).slice(0, p % 3 === 0 ? 2 : 1);
    }
    const reply = await W.picks(uid, {
      format: FORMAT,
      mode: 'like',
      anchorId,
      facets,
      eveningId: uid,
      situation: {
        company: 'alone',
        duration: 'any',
        platformIds,
        watchRegion: 'FR',
      },
    });
    served.push({
      p,
      anchorId,
      facets,
      tweak: null,
      platformIds,
      widened: reply.body.widened ?? null,
      distant: reply.body.distant ?? null,
      ids: (reply.body.films ?? []).map((film) => film.id),
    });
  }
}

(async () => {
  const served = [];
  const pack = P(FORMAT);
  if (kind === 'nu') await plainPairs(served);
  if (kind === 'comme') await likes(served, false);
  if (kind === 'comme-reponse') await likes(served, true);
  for (let p = 0; served.length < Number(limit) && p < 5000; p++) {
    const random = Persons.rng(p * 101 + 9 + SEED * 100003);
    const person = Persons.build(W, p * 3 + 1 + SEED * 20000);
    const mine = lovedOf(person).filter((id) => pack.has(id));
    if (mine.length < 2) continue;
    const anchorId = Persons.pick(random, mine.slice(0, 60));
    if (SKIP.has(anchorId)) continue;
    const uid = `s${p}`;
    W.resetClock();
    W.user(uid, person);
    let facets = [];
    let tweak = null;
    if (kind === 'retouche') {
      tweak = TWEAKS[served.length % TWEAKS.length];
      if (!sensible(tweak, anchorId)) continue;
    } else {
      const near = await W.starters(uid, {
        format: FORMAT,
        nearId: anchorId,
        eveningId: uid,
      });
      const options = (near.body.facets ?? []).map((facet) => facet.key);
      if (options.length === 0) continue;
      facets = Persons.shuffle(random, options).slice(0, p % 3 === 0 ? 2 : 1);
    }
    const platformIds = platformsOf(p);
    const reply = await W.picks(uid, {
      format: FORMAT,
      anchorId,
      facets,
      ...(tweak ? {tweak} : {}),
      eveningId: uid,
      situation: {
        company: 'alone',
        duration: 'any',
        platformIds,
        watchRegion: 'FR',
      },
    });
    served.push({
      p,
      anchorId,
      facets,
      tweak,
      platformIds,
      widened: reply.body.widened ?? null,
      distant: reply.body.distant ?? null,
      ids: (reply.body.films ?? []).map((film) => film.id),
    });
  }
  fs.writeFileSync(`out/served-${name}.json`, JSON.stringify(served));

  const per = (measure) => mean(served.map((e) => mean(e.ids.map((id) => measure(id, e)))));
  const sheet = (id) => pack.get(id) ?? null;
  const exact = (n) =>
    mean(
      served
        .filter((e) => e.facets.length === n)
        .map((e) =>
          mean(
            e.ids.map((id) => mean(e.facets.map((f) => +(Q.wantedShare(sheet(id), [f]) === 1)))),
          ),
        ),
    );
  const likeness = (id, e) =>
    sheet(id)
      ? Q.labelLikeness(
          Q.portraitOf([{fiche: sheet(e.anchorId), weight: 1}]),
          sheet(id),
          idx[FORMAT],
        )
      : 0;
  // Ce que deux personnes reçoivent en commun pour le même film, sur cinq.
  const shared = () =>
    mean(
      served
        .filter((e) => e.p % 2 === 0)
        .map((e) => {
          const twin = served.find((x) => x.p === e.p + 1);
          return twin ? e.ids.filter((id) => twin.ids.includes(id)).length : NaN;
        })
        .filter((x) => !Number.isNaN(x)),
    );
  // La ressemblance aux trois coups de cœur les plus proches, film de départ à part.
  const taste = (id, e) => {
    if (!sheet(id)) return 0;
    const near = e.loved
      .filter((x) => sheet(x))
      .map((x) =>
        Q.labelLikeness(Q.portraitOf([{fiche: sheet(x), weight: 1}]), sheet(id), idx[FORMAT]),
      );
    return mean(near.sort((a, b) => b - a).slice(0, 3));
  };
  const percent = (x) => `${(100 * x).toFixed(0)} %`;
  console.log(
    [
      name.padEnd(12),
      `n=${served.length}`,
      ...(kind === 'retouche'
        ? TWEAKS.map(
            (tweak) =>
              `${tweak} ${percent(
                mean(
                  served
                    .filter((e) => e.tweak === tweak)
                    .map((e) => mean(e.ids.map((id) => +kept(e, id)))),
                ),
              )}`,
          )
        : kind === 'nu'
          ? [
              `en commun entre deux personnes ${shared().toFixed(2)}`,
              `goûts ${per(taste).toFixed(3)}`,
            ]
          : kind === 'comme'
            ? []
            : [
                `1 réponse ${percent(exact(1))}`,
                `2 réponses ${percent(exact(2))}`,
                `aucun porteur ${percent(
                  mean(
                    served.map(
                      (e) => +e.ids.every((id) => Q.wantedShare(sheet(id), e.facets) === 0),
                    ),
                  ),
                )}`,
              ]),
      `étiquettes ${per(likeness).toFixed(3)}`,
      `mesures ${per((id, e) => gap(sheet(id), sheet(e.anchorId)) ?? 0).toFixed(3)}`,
      `genre ${percent(
        per((id, e) => +I(FORMAT, id).g.some((g) => I(FORMAT, e.anchorId).g.includes(g))),
      )}`,
      `note ${per((id) => I(FORMAT, id).va).toFixed(2)}`,
      `moins de 5 : ${served.filter((e) => e.ids.length < 5).length}`,
      `titres ${new Set(served.flatMap((e) => e.ids)).size}`,
    ].join(' | '),
  );
  process.exit(0);
})();
