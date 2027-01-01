// Même œuvre ou même franchise plusieurs fois parmi les cinq
'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, I, rows} = A;
const nz = (t) =>
  String(t ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/^(the|le|la|les|l)\b['’ ]*/, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const root = (f, id) => {
  const e = f === 'film' ? W.movies.get(id).ot : W.tv.get(id).en;
  return nz(String(e).split(/[:–—-] |: /)[0]);
};
for (const c of process.argv[2].split(',')) {
  const R = {};
  const ex = new Map();
  for (const o of rows(c)) {
    if (!o.a || !o.s.length) continue;
    const k = o.fmt + ' ' + o.k;
    const z = (R[k] ??= {n: 0, titre: 0, fr: 0, depart2: 0});
    z.n++;
    const r = o.s.map((i) => root(o.fmt, i));
    const ar = root(o.fmt, o.a);
    const cnt = {};
    r.forEach((x) => (cnt[x] = (cnt[x] ?? 0) + 1));
    const t = o.s.map((i) => nz(I(o.fmt, i).t));
    if (new Set(t).size < t.length) z.titre++;
    const m = Object.entries(cnt).filter(([x, n]) => n > 1 && x.length > 2 && x !== ar);
    if (m.length) {
      z.fr++;
      const e = m[0][0];
      ex.set(e, (ex.get(e) ?? 0) + 1);
    }
    const d = r.filter((x) => x === ar || (ar.length > 5 && x.startsWith(ar + ' '))).length;
    if (d >= 2) z.depart2++;
  }
  for (const k in R)
    console.log(
      k,
      R[k].n,
      'même titre deux fois',
      ((100 * R[k].titre) / R[k].n).toFixed(2) + '%',
      '| même franchise deux fois',
      ((100 * R[k].fr) / R[k].n).toFixed(2) + '%',
      '| ≥2 dérivés du départ',
      ((100 * R[k].depart2) / R[k].n).toFixed(2) + '%',
    );
  console.log(
    [...ex]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map((x) => x.join(' '))
      .join(' · '),
  );
}
process.exit(0);
