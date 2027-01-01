// Sert une liste fixe de demandes guidées, pour comparer deux versions du serveur.
//   SIM_LIB=/chemin/lib node serve.cjs <nom> [demandes] [reponse|retouche]   → out/served-<nom>.json
'use strict';
require('./paths.cjs');
const {W, P, I, Q, idx, dark, gap, mean, fs} = require('./ana.cjs');
const Persons = require('./personas.cjs');

const [, , name, limit = '400', kind = 'reponse'] = process.argv;
const PLATFORMS = [['8'], ['8'], [], ['8', '119', '337'], ['119'], ['337'], ['381'], ['1899']];

const TWEAKS = ['lighter', 'darker', 'recent', 'lesser'];
/** Une retouche qui a un sens pour ce film, quelle que soit la version mesurée. */
const sensible = (tweak, id) => {
  const film = I('film', id);
  const tone = dark(P('film').get(id));
  return tweak === 'lighter'
    ? tone >= 4
    : tweak === 'darker'
      ? tone <= 7
      : tweak === 'recent'
        ? film.y <= 2011
        : film.vc >= 1500;
};
/** La retouche est-elle tenue, d'après la fiche, l'année ou les votes ? */
const kept = (e, id) => {
  const [film, from] = [I('film', id), I('film', e.anchorId)];
  const sheets = [id, e.anchorId].map((x) => P('film').get(x));
  if (e.tweak === 'recent') return film.y > from.y;
  if (e.tweak === 'lesser') return film.vc < from.vc;
  const gap = sheets[0] ? dark(sheets[0]) - dark(sheets[1]) : 0;
  return e.tweak === 'darker' ? gap > 0 : gap < 0;
};

(async () => {
  const served = [];
  const pack = P('film');
  for (let p = 0; served.length < Number(limit) && p < 5000; p++) {
    const random = Persons.rng(p * 101 + 9);
    const person = Persons.build(W, p * 3 + 1);
    const mine = person.loved.filter((id) => pack.has(id));
    if (mine.length < 2) continue;
    const anchorId = Persons.pick(random, mine.slice(0, 60));
    const uid = `s${p}`;
    W.resetClock();
    W.user(uid, person);
    let facets = [];
    let tweak = null;
    if (kind === 'retouche') {
      tweak = TWEAKS[served.length % TWEAKS.length];
      if (!sensible(tweak, anchorId)) continue;
    } else {
      const near = await W.starters(uid, {format: 'film', nearId: anchorId, eveningId: uid});
      const options = (near.body.facets ?? []).map((facet) => facet.key);
      if (options.length === 0) continue;
      facets = Persons.shuffle(random, options).slice(0, p % 3 === 0 ? 2 : 1);
    }
    const platformIds = PLATFORMS[p % PLATFORMS.length];
    const reply = await W.picks(uid, {
      format: 'film',
      anchorId,
      facets,
      ...(tweak ? {tweak} : {}),
      eveningId: uid,
      situation: {company: 'alone', duration: 'any', platformIds, watchRegion: 'FR'},
    });
    served.push({
      p,
      anchorId,
      facets,
      tweak,
      platformIds,
      widened: reply.body.widened ?? null,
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
      ? Q.labelLikeness(Q.portraitOf([{fiche: sheet(e.anchorId), weight: 1}]), sheet(id), idx.film)
      : 0;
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
        : [
            `1 réponse ${percent(exact(1))}`,
            `2 réponses ${percent(exact(2))}`,
            `aucun porteur ${percent(
              mean(
                served.map((e) => +e.ids.every((id) => Q.wantedShare(sheet(id), e.facets) === 0)),
              ),
            )}`,
          ]),
      `étiquettes ${per(likeness).toFixed(3)}`,
      `mesures ${per((id, e) => gap(sheet(id), sheet(e.anchorId)) ?? 0).toFixed(3)}`,
      `genre ${percent(
        per((id, e) => +I('film', id).g.some((g) => I('film', e.anchorId).g.includes(g))),
      )}`,
      `note ${per((id) => I('film', id).va).toFixed(2)}`,
      `moins de 5 : ${served.filter((e) => e.ids.length < 5).length}`,
      `titres ${new Set(served.flatMap((e) => e.ids)).size}`,
    ].join(' | '),
  );
  process.exit(0);
})();
