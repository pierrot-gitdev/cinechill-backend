'use strict';
require('./paths.cjs');
const fs = require('fs');
const [, , camp, shardS, ofS, limS] = process.argv;
const shard = +shardS,
  of = +ofS,
  lim = +(limS ?? 1e9);
const W = require('./world.cjs');
const P = require('./personas.cjs');
const {rng, pick, shuffle, PLATFORMS} = P;
const out = fs.openSync(`out/${camp}-${shard}.jsonl`, 'w');
let buf = '';
let n = 0;
const err = {};
const put = (o) => {
  buf += JSON.stringify(o) + '\n';
  n++;
  if (buf.length > 1e6) {
    fs.writeSync(out, buf);
    buf = '';
  }
};
const sit = (pl, d = 'any', c = 'alone', x = {}) => ({
  company: c,
  duration: d,
  platformIds: pl.map(String),
  watchRegion: 'FR',
  ...x,
});
const bad = (r, ctx) => {
  if (r.status !== 200) {
    const k = r.status + ' ' + (r.body?.error ?? '');
    (err[k] ??= []).length < 5 && err[k].push(ctx);
    err[k].n = (err[k].n ?? 0) + 1;
  }
};
const ms = () => Number(process.hrtime.bigint()) / 1e6;
async function five(u, b, meta) {
  const t = ms();
  const r = await W.picks(u, b);
  const d = ms() - t;
  bad(r, b);
  const f = r.body?.films ?? [];
  put({
    ...meta,
    a: b.anchorId ?? null,
    f: b.facets ?? [],
    pl: b.situation.platformIds,
    d: b.situation.duration,
    c: b.situation.company,
    st: b.style ?? null,
    tw: b.tweak ?? null,
    x2: b.secondId ?? null,
    rent: b.situation.includeRent || undefined,
    eng: b.situation.engagement,
    s: f.map((x) => x.id),
    why: f.map((x) => x.reason?.kind?.[0] ?? '-').join(''),
    w: r.body?.widened ?? null,
    ms: +d.toFixed(1),
    code: r.status,
  });
  return r;
}
const fresh = (u) => {
  for (const k of [...W.docs.keys()])
    if (k.startsWith('users/' + u + '/') && !/\/(gallery|watchlist|preferences)\//.test(k))
      W.del(k);
};
const C = {
  // « Un film comme… » : tous les films de la carte comme départ
  async likeFilm() {
    const l = [...W.carte.films].sort((a, b) => b.voteCount - a.voteCount);
    W.user('u', {});
    for (let i = shard; i < l.length && n < lim; i += i < 4000 ? of : 3 * of) {
      const id = l[i].id;
      const r = rng(id);
      const pl = i < 4000 ? [[8], []][(i / of) & 1] : PLATFORMS[Math.floor(r() * PLATFORMS.length)];
      const s = sit(pl);
      fresh('u');
      const q = await W.starters('u', {format: 'film', nearId: id, mode: 'like', situation: s});
      bad(q, id);
      const k = (q.body.facets ?? []).map((x) => x.key);
      const m = {k: 'like', fmt: 'film', rk: i, o: k};
      const go = async (f) => {
        fresh('u');
        await five('u', {format: 'film', mode: 'like', anchorId: id, facets: f, situation: s}, m);
      };
      await go([]);
      if (i < 4000) {
        for (const x of k) await go([x]);
        if (k.length > 2) await go(k);
      } else for (const x of shuffle(r, k).slice(0, 2)) await go([x]);
      if (i < 1500)
        for (let a = 0; a < k.length; a++)
          for (let b = a + 1; b < k.length; b++) await go([k[a], k[b]]);
      else if (k.length > 1) await go(shuffle(r, k).slice(0, 2));
    }
  },
  async likeSerie() {
    const l = [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count);
    W.user('u', {});
    for (let i = shard; i < l.length && n < lim; i += of) {
      const id = l[i].id;
      const r = rng(id);
      for (const pl of i < 1500 ? [[8], []] : [PLATFORMS[Math.floor(r() * PLATFORMS.length)]]) {
        const s = sit(pl);
        fresh('u');
        const q = await W.starters('u', {format: 'series', nearId: id, mode: 'like', situation: s});
        bad(q, id);
        const k = (q.body.facets ?? []).map((x) => x.key);
        const m = {k: 'like', fmt: 'series', rk: i, o: k};
        const go = async (f) => {
          fresh('u');
          await five(
            'u',
            {format: 'series', mode: 'like', anchorId: id, facets: f, situation: s},
            m,
          );
        };
        await go([]);
        for (const x of k) await go([x]);
        if (k.length > 2) await go(k);
        if (i < 1000)
          for (let a = 0; a < k.length; a++)
            for (let b = a + 1; b < k.length; b++) await go([k[a], k[b]]);
      }
    }
  },
  // « Trouver mon film » : le parcours complet, écran par écran
  async quest(fmt) {
    const STY = W.F.STYLES.map((s) => s.key);
    for (let p = shard; p < 100000 && n < lim; p += of) {
      const u = 'p' + p;
      const pe = P.build(W, p);
      W.user(u, pe);
      const r = rng(p * 31 + (fmt === 'film' ? 1 : 2));
      for (let e = 0; e < 12 && n < lim; e++) {
        fresh(u);
        const ev = `e${p}x${e}`;
        const du = e < 4 ? 'any' : pick(r, ['short', 'medium', 'long', 'any']);
        const co = pick(r, ['alone', 'alone', 'duo', 'family']);
        const pl = e % 3 === 0 ? pe.platforms : pick(r, PLATFORMS);
        const eng =
          fmt === 'series' ? pick(r, ['any', 'any', 'mini', 'season', 'long']) : undefined;
        const s = sit(pl, du, co, eng ? {engagement: eng} : {});
        const ty = await W.starters(u, {format: fmt, eveningId: ev});
        bad(ty, ev);
        const avail = (ty.body.styles ?? []).slice(0, 6).map((x) => x.key);
        const style = r() < 0.8 && avail.length ? pick(r, avail) : pick(r, STY);
        let sr = await W.starters(u, {format: fmt, style, page: 0, eveningId: ev});
        bad(sr, ev);
        const shown = sr.body.films ?? [];
        if (r() < 0.2 && shown.length) {
          sr = await W.starters(u, {
            format: fmt,
            style,
            page: 1,
            shownIds: shown.map((x) => x.id),
            eveningId: ev,
          });
          bad(sr, ev);
        }
        const films = sr.body.films ?? [];
        const meta = {
          k: 'quest',
          fmt,
          p,
          sz: fmt === 'film' ? pe.seen.length : pe.series.length,
          lv: fmt === 'film' ? pe.loved.length : pe.lovedSeries.length,
        };
        if (!films.length) {
          put({...meta, empty: 'starters', st: style, s: []});
          continue;
        }
        if (r() < 0.08) {
          await five(u, {format: fmt, style, situation: s, eveningId: ev}, meta);
          continue;
        }
        const an = pick(r, films).id;
        const nr = await W.starters(u, {format: fmt, nearId: an, eveningId: ev});
        bad(nr, an);
        const o = (nr.body.facets ?? []).map((x) => x.key),
          near = (nr.body.films ?? []).map((x) => x.id),
          tws = nr.body.tweaks ?? [];
        meta.o = o;
        meta.nn = near.length;
        meta.tws = tws;
        const base = {format: fmt, style, anchorId: an, situation: s, eveningId: ev};
        const ans = o.length ? (r() < 0.15 ? [] : shuffle(r, o).slice(0, r() < 0.7 ? 1 : 2)) : [];
        const sec = !o.length && near.length && r() < 0.7 ? pick(r, near) : undefined;
        await five(u, {...base, facets: ans, ...(sec ? {secondId: sec} : {})}, meta);
        if (tws.length && e % 2 === 0) {
          await W.exposure;
          for (const k of [...W.docs.keys()])
            if (k.includes(u + '/recommendationHistory') || k.includes(u + '/seriesHistory'))
              W.del(k);
          await five(
            u,
            {...base, facets: ans, ...(sec ? {secondId: sec} : {}), tweak: pick(r, tws)},
            meta,
          );
        }
      }
      for (const k of [...W.docs.keys()]) if (k.startsWith('users/' + u + '/')) W.del(k);
    }
  },
  async questFilm() {
    return C.quest('film');
  },
  async questSerie() {
    return C.quest('series');
  },
  // Durée × compagnie × plateformes × location, sur les deux fonctions
  async combos() {
    const dur = ['short', 'medium', 'long', 'any'],
      co = ['alone', 'duo', 'family'];
    const fl = [...W.carte.films].sort((a, b) => b.voteCount - a.voteCount),
      tl = [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count);
    let j = 0;
    W.user('u', P.build(W, 7));
    for (let a = 0; a < 40; a++)
      for (const fmt of ['film', 'series'])
        for (const mode of ['like', 'guided'])
          for (const d of dur)
            for (const c of co)
              for (const pl of PLATFORMS)
                for (const rent of fmt === 'film' ? [false, true] : [false]) {
                  if (j++ % of !== shard) continue;
                  if (n >= lim) return;
                  fresh('u');
                  const id = fmt === 'film' ? fl[a * 37].id : tl[a * 19].id;
                  await five(
                    'u',
                    {
                      format: fmt,
                      anchorId: id,
                      ...(mode === 'like' ? {mode: 'like'} : {}),
                      situation: sit(pl, d, c, rent ? {includeRent: true} : {}),
                    },
                    {k: 'combo', fmt, mode},
                  );
                }
  },
  // Vingt soirées de suite pour une même personne, avec refus, déjà vus et lancements
  async weeks() {
    const fl = [...W.carte.films].sort((a, b) => b.voteCount - a.voteCount),
      tl = [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count);
    for (let p = shard; p < 100000 && n < lim; p += of) {
      const r = rng(p * 17 + 5);
      const c = Math.floor(p / of);
      const fmt = c & 1 ? 'series' : 'film';
      const mode = c & 2 ? 'like' : 'quest';
      let pe,
        t = 0;
      do pe = P.build(W, p * 40 + t);
      while (++t < 40 && (fmt === 'film' ? pe.loved : pe.lovedSeries).length < 4);
      const u = 'w' + p;
      W.resetClock();
      W.user(u, pe);
      const pl = pe.platforms.length ? pe.platforms : [8];
      const gap = [1, 7][(c >> 2) & 1];
      const same = (c >> 3) % 4 === 0;
      const pool = fmt === 'film' ? pe.loved : pe.lovedSeries;
      if (!pool.length) continue;
      const fixed = pick(r, pool);
      for (let e = 0; e < 20; e++) {
        const ev = 's' + p + 'x' + e;
        const an = same
          ? fixed
          : mode === 'like'
            ? fmt === 'film'
              ? fl[Math.floor(r() * 800)].id
              : tl[Math.floor(r() * 300)].id
            : pick(r, pool);
        const s = sit(pl);
        const b = {
          format: fmt,
          anchorId: an,
          situation: s,
          eveningId: ev,
          ...(mode === 'like' ? {mode: 'like'} : {}),
        };
        const m = {k: 'weeks', fmt, mode, p, e, gap, same};
        const q = await five(u, b, m);
        const f = q.body?.films ?? [];
        if (f.length) {
          await W.exposure(u, {
            kind: 'five',
            tmdbIds: f.map((x) => x.id),
            format: fmt,
            eveningId: ev,
          });
          if (r() < 0.5) {
            const reason = pick(r, ['genre', 'lighter', 'darker', 'shorter', 'taste', null]);
            const v = f[0];
            const pr = await W.outcome(u, {
              kind: 'pass',
              tmdbId: v.id,
              format: fmt,
              eveningId: ev,
              ...(reason ? {reason} : {}),
            });
            bad(pr, 'pass');
            await five(
              u,
              {
                ...b,
                replace: {
                  sessionId: q.body.sessionId,
                  keepIds: f.slice(1).map((x) => x.id),
                  seenIds: [],
                  refusedIds: [v.id],
                  reasons: reason ? {[v.id]: reason} : {},
                },
              },
              {...m, rep: reason ?? 'sans', ref: v.id, keep: f.slice(1).map((x) => x.id)},
            );
          } else if (r() < 0.3) {
            await five(
              u,
              {
                ...b,
                replace: {
                  sessionId: q.body.sessionId,
                  keepIds: f.slice(2).map((x) => x.id),
                  seenIds: f.slice(0, 2).map((x) => x.id),
                  refusedIds: [],
                },
              },
              {...m, rep: 'vus', keep: f.slice(2).map((x) => x.id)},
            );
          } else if (r() < 0.4)
            bad(
              await W.outcome(u, {kind: 'launch', tmdbId: f[0].id, format: fmt, eveningId: ev}),
              'launch',
            );
        }
        W.advance(gap * 864e5);
      }
      for (const k of [...W.docs.keys()]) if (k.startsWith('users/' + u + '/')) W.del(k);
    }
  },
};
(async () => {
  const t = ms();
  await C[camp]();
  fs.writeSync(out, buf);
  fs.closeSync(out);
  const e = Object.fromEntries(
    Object.entries(err).map(([k, v]) => [k, {n: v.n, ex: v.slice(0, 2)}]),
  );
  fs.writeFileSync(
    `out/${camp}-${shard}.log`,
    JSON.stringify({n, s: (ms() - t) / 1e3, err: e, logs: W.logs}),
  );
  console.log(
    camp,
    shard,
    n,
    ((ms() - t) / 1e3).toFixed(0) + 's',
    JSON.stringify(e).slice(0, 500),
    JSON.stringify(W.logs).slice(0, 400),
  );
  process.exit(0);
})();
