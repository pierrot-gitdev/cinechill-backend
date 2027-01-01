// Tranches du questionnaire : cosinus d'étiquettes, réponses tenues, retouches
'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, I, P, rows, dark, mean, Q, idx, F} = A;
const fmt = process.argv[3];
const S = {};
const add = (k, m, v) => {
  if (v === null || Number.isNaN(v)) return;
  const z = ((S[k] ??= {})[m] ??= [0, 0]);
  z[0] += +v;
  z[1]++;
};
const pc = new Map();
const por = (id) => {
  if (!pc.has(id)) {
    const s = P(fmt).get(id);
    pc.set(id, s ? Q.portraitOf([{fiche: s, weight: 1}]) : null);
  }
  return pc.get(id);
};
let n = 0;
for (const o of rows(process.argv[2])) {
  if (!o.d) continue;
  n++;
  const ks = [
    'galerie ' +
      (o.sz === 0
        ? '0'
        : o.sz < 20
          ? '1-19'
          : o.sz < 100
            ? '20-99'
            : o.sz < 400
              ? '100-399'
              : '400+'),
    'style ' + o.st,
    'plateformes ' +
      (o.pl.length === 0 ? 'toutes' : o.pl.length === 1 ? o.pl[0] : o.pl.length + ' ensemble'),
    'duree ' + o.d,
    'compagnie ' + o.c,
    'reponses ' + o.f.length,
    'retouche ' + (o.tw ?? 'non'),
  ];
  const a = o.a ? por(o.a) : null;
  const c = a
    ? mean(
        o.s.map((i) => {
          const s = P(fmt).get(i);
          return s ? Q.labelLikeness(a, s, idx[fmt]) : 0;
        }),
      )
    : null;
  const as = P(fmt).get(o.a);
  for (const k of ks) {
    add(k, 'cinq', o.s.length === 5);
    add(k, 'elargi', !!o.w);
    add(k, 'cos', c);
    add(k, 'note', mean(o.s.map((i) => I(fmt, i).va)));
    if (o.st) add(k, 'style', mean(o.s.map((i) => +F.inStyle(I(fmt, i).g, o.st))));
    if (o.f.length) {
      const t = o.s.map((i) => {
        const s = P(fmt).get(i);
        return s ? Math.max(...o.f.map((f) => Q.wantedShare(s, [f])), 0) : 0;
      });
      add(k, 'tenue', mean(t.map((x) => +(x >= 0.5))));
    }
    if (as && (o.tw === 'darker' || o.tw === 'lighter'))
      add(
        k,
        'sens',
        mean(
          o.s.map((i) => {
            const s = P(fmt).get(i);
            return s ? +(o.tw === 'darker' ? dark(s) > dark(as) : dark(s) < dark(as)) : 0;
          }),
        ),
      );
  }
}
console.log(process.argv[2], n);
for (const k of Object.keys(S).sort())
  console.log(
    k.padEnd(26),
    String(Object.values(S[k])[0][1]).padStart(6),
    Object.entries(S[k])
      .map(([m, v]) => m + '=' + (v[0] / v[1]).toFixed(3))
      .join(' '),
  );
process.exit(0);
