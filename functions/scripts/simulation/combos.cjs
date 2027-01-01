'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {I, rows, mean} = A;
const S = {};
let n = 0;
const add = (k, o) => {
  const z = (S[k] ??= [0, 0, 0, 0]);
  z[0]++;
  z[1] += o.s.length === 5;
  z[2] += !!o.w;
  z[3] += o.s.length === 0;
};
const E = {fam: 0, famn: 0, pl: 0, pln: 0, c: {}};
for (const o of rows('combos')) {
  n++;
  const f = o.fmt + ' ' + o.mode;
  add(f, o);
  add(f + ' d=' + o.d, o);
  add(f + ' c=' + o.c, o);
  add(o.fmt + ' pl=' + (o.pl.join('+') || 'toutes'), o);
  if (o.rent) add(f + ' location', o);
  if (o.s.length < 5)
    E.c[[o.fmt, o.mode, o.pl.join('+'), o.d, o.c].join(' ')] =
      (E.c[[o.fmt, o.mode, o.pl.join('+'), o.d, o.c].join(' ')] || 0) + 1;
  const pl = new Set(o.pl.map(Number));
  for (const id of o.s) {
    const i = I(o.fmt, id);
    if (o.c === 'family') {
      E.famn++;
      const c = (i.cert ?? '').replace(/\D/g, '');
      if (i.g.includes(27) || c === '16' || c === '18') E.fam++;
    }
    if (pl.size && !o.w?.platforms) {
      E.pln++;
      if (!i.prov.some((p) => pl.has(p)) && !(o.rent && i.rent)) E.pl++;
    }
  }
}
console.log(n, 'famille fautes', E.fam + '/' + E.famn, 'plateforme fautes', E.pl + '/' + E.pln);
for (const k of Object.keys(S).sort()) {
  const z = S[k];
  console.log(
    k.padEnd(46),
    z[0],
    'cinq',
    ((100 * z[1]) / z[0]).toFixed(1) + '%',
    'élargi',
    ((100 * z[2]) / z[0]).toFixed(1) + '%',
    'vide',
    z[3],
  );
}
console.log(
  Object.entries(E.c)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map((x) => x.join(' '))
    .join('\n'),
);
process.exit(0);
