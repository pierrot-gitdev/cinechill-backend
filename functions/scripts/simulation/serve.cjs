// Sert une liste fixe de demandes guidées avec réponse, pour comparer deux versions du serveur.
//   SIM_LIB=/chemin/lib node serve.cjs <nom> [demandes]   → out/served-<nom>.json
'use strict';
require('./paths.cjs');
const {W, P, I, Q, idx, gap, mean, fs} = require('./ana.cjs');
const Persons = require('./personas.cjs');

const [, , name, limit = '400'] = process.argv;
const PLATFORMS = [['8'], ['8'], [], ['8', '119', '337'], ['119'], ['337'], ['381'], ['1899']];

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
    const near = await W.starters(uid, {format: 'film', nearId: anchorId, eveningId: uid});
    const options = (near.body.facets ?? []).map((facet) => facet.key);
    if (options.length === 0) continue;
    const facets = Persons.shuffle(random, options).slice(0, p % 3 === 0 ? 2 : 1);
    const platformIds = PLATFORMS[p % PLATFORMS.length];
    const reply = await W.picks(uid, {
      format: 'film',
      anchorId,
      facets,
      eveningId: uid,
      situation: {company: 'alone', duration: 'any', platformIds, watchRegion: 'FR'},
    });
    served.push({
      p,
      anchorId,
      facets,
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
      `1 réponse ${percent(exact(1))}`,
      `2 réponses ${percent(exact(2))}`,
      `aucun porteur ${percent(
        mean(served.map((e) => +e.ids.every((id) => Q.wantedShare(sheet(id), e.facets) === 0))),
      )}`,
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
