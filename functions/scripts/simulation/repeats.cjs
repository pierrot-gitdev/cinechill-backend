'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const S = {};
const st = new Map();
for (const o of A.rows('weeks')) {
  const k = `${o.fmt} ${o.gap}j`;
  const z = st.get(o.p) ?? {};
  st.set(o.p, z);
  const t = (S[k] ??= {n: 0, ex: 0, nex: 0, pl: {}});
  if (!o.rep) {
    for (const id of o.s) {
      t.n++;
      const h = z[id];
      if (h) h.exp ? t.ex++ : t.nex++;
      const pk = o.pl.join('+');
      const y = (t.pl[pk] ??= [0, 0]);
      y[1]++;
      if (h?.exp) y[0]++;
    }
  }
  for (const id of o.s) z[id] = {exp: z[id]?.exp || !o.rep};
}
for (const k in S) {
  const t = S[k];
  console.log(
    k,
    'déjà déclarés vus',
    ((100 * t.ex) / t.n).toFixed(1) + ' %',
    '| jamais déclarés (remplaçants)',
    ((100 * t.nex) / t.n).toFixed(1) + ' %',
    '|',
    Object.entries(t.pl)
      .filter((x) => x[1][1] > 300)
      .sort((a, b) => b[1][0] / b[1][1] - a[1][0] / a[1][1])
      .slice(0, 8)
      .map((x) => x[0] + ' ' + ((100 * x[1][0]) / x[1][1]).toFixed(0) + '%')
      .join(' · '),
  );
}
process.exit(0);
