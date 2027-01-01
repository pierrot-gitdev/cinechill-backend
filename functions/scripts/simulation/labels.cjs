// Par étiquette : tient-on la réponse ? et par popularité, plateforme
'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, Q, P, I, rows, facetText, idx, mean} = A;
const {c, f} = {c: process.argv[2], f: process.argv[3]};
const by = new Map(),
  ty = {},
  rk = {},
  pl = {},
  fam = {};
const add = (o, k, v) => {
  const z = (o[k] ??= [0, 0]);
  z[0] += v;
  z[1]++;
};
for (const o of rows(c)) {
  if (o.f.length !== 1 || !o.s.length) continue;
  const h = mean(o.s.map((id) => (Q.wantedShare(P(f).get(id) ?? null, o.f) === 1 ? 1 : 0)));
  const k = o.f[0];
  const z = by.get(k) ?? [0, 0, new Set()];
  z[0] += h;
  z[1]++;
  z[2].add(o.a);
  by.set(k, z);
  add(ty, k.split('|')[0], h);
  const b = o.rk < 500 ? '0-500' : o.rk < 2000 ? '500-2000' : o.rk < 5000 ? '2000-5000' : '5000+';
  add(rk, b, h);
  add(pl, o.pl.join('+') || 'toutes', h);
}
const pr = (o) =>
  Object.entries(o)
    .map(([k, v]) => `${k} ${((100 * v[0]) / v[1]).toFixed(0)}% (${v[1]})`)
    .join(' · ');
console.log('type :', pr(ty));
console.log('rang :', pr(rk));
console.log('plateforme :', pr(pl));
const L = [...by]
  .filter(([k, v]) => v[1] >= 8)
  .map(([k, v]) => ({k, h: v[0] / v[1], n: v[1], p: idx[f].count(k)}));
L.sort((a, b) => a.h - b.h);
console.log(
  L.length,
  'étiquettes ; sous 50 % :',
  L.filter((x) => x.h < 0.5).length,
  '; à 90 % et plus :',
  L.filter((x) => x.h >= 0.9).length,
);
console.log(
  'pires :',
  L.slice(0, 25)
    .map((x) => `${facetText(x.k)?.fr} ${(100 * x.h).toFixed(0)}% [${x.p} porteurs, ${x.n}]`)
    .join('\n  '),
);
process.exit(0);
