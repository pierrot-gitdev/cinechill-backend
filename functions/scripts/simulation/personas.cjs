// Personnes simulées : 1 à 3 goûts de départ, étendus par les voisinages TMDB et le genre, plus des succès que tout le monde a vus.
'use strict';
require('./paths.cjs');

exports.rng = (s) => {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = (r, l) => l[Math.floor(r() * l.length)];
exports.pick = pick;
exports.shuffle = (r, l) => {
  l = [...l];
  for (let i = l.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [l[i], l[j]] = [l[j], l[i]];
  }
  return l;
};
const SIZES = [0, 6, 20, 50, 50, 80, 120, 120, 200, 350, 600, 1200];
exports.PLATFORMS = [
  [],
  [8],
  [119],
  [337],
  [381],
  [8, 119],
  [8, 119, 337],
  [8, 119, 337, 381, 350, 1899, 531],
  [350],
  [234, 1754],
  [1899],
  [531],
];
exports.build = (W, n) => {
  const r = exports.rng(7919 * n + 13);
  const films = (exports._f ??= [...W.movies.values()]
    .filter((m) => W.carte.index.has(m.id))
    .sort((a, b) => b.vc - a.vc));
  const tvs = (exports._t ??= [...W.tv.values()].sort((a, b) => b.d.vote_count - a.d.vote_count));
  const size = SIZES[n % SIZES.length];
  const grow = (list, get, recs, genres, target, top) => {
    const out = new Set();
    const loved = new Set();
    const seeds = Array.from(
      {length: 1 + Math.floor(r() * 3)},
      () => list[Math.floor(Math.pow(r(), 1.5) * top)],
    );
    if (target === 0) return {out: [], loved: []};
    const G = seeds.map((s) => new Set(genres(s)));
    const front = [...seeds.map((s) => s.id)];
    let guard = 0;
    while (out.size < target * 0.65 && guard++ < target * 60) {
      const id = front.length
        ? front.splice(Math.floor(r() * Math.min(front.length, 12)), 1)[0]
        : list[Math.floor(Math.pow(r(), 2) * top)].id;
      const m = get(id);
      if (!m || out.has(id)) continue;
      const ok = G.some((g) => genres(m).filter((x) => g.has(x)).length >= Math.min(2, g.size));
      if (!ok && r() > 0.15) continue;
      out.add(id);
      if (ok && loved.size < Math.max(4, target * 0.15) && r() < 0.35) loved.add(id);
      front.push(...recs(m).slice(0, 10));
    }
    while (out.size < target && guard++ < target * 80)
      out.add(list[Math.floor(Math.pow(r(), 2) * Math.max(target * 2, 300))].id);
    return {out: [...out], loved: [...loved]};
  };
  const a = grow(
    films,
    (i) => W.movies.get(i),
    (m) => m.rec,
    (m) => m.g,
    size,
    1500,
  );
  const b = grow(
    tvs,
    (i) => W.tv.get(i),
    (t) => t.rec,
    (t) => t.d.genres.map((g) => g.id),
    Math.round([0, 3, 8, 10, 15, 20, 30, 12, 40, 60, 80, 150][n % 12]),
    400,
  );
  const rest = a.out.filter((i) => !a.loved.includes(i));
  const nd = Math.floor(size * 0.06);
  return {
    n,
    size,
    seen: a.out,
    loved: a.loved,
    disliked: exports.shuffle(r, rest).slice(0, nd),
    watch: exports
      .shuffle(r, films.slice(0, 3000))
      .filter((m) => !a.out.includes(m.id))
      .slice(0, (n % 3) * 6)
      .map((m) => m.id),
    series: b.out,
    lovedSeries: b.loved,
    platforms: exports.PLATFORMS[(n * 5) % exports.PLATFORMS.length],
    r,
  };
};
