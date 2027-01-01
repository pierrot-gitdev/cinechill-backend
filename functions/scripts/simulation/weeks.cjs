'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, P, I, rows, dark, mean} = A;
const S = {};
const add = (k, m, v) => {
  const z = ((S[k] ??= {})[m] ??= [0, 0]);
  z[0] += +v;
  z[1]++;
};
const st = new Map();
for (const o of rows('weeks')) {
  const k = `${o.fmt} ${o.mode} ${o.gap === 1 ? 'tous les soirs' : 'chaque semaine'}${o.same ? ' même départ' : ''}`;
  const key = o.p;
  const z = st.get(key) ?? {seen: new Set(), last: null, vus: new Set()};
  st.set(key, z);
  if (!o.rep) {
    add(k, 'cinq', o.s.length === 5);
    for (const id of o.s) {
      add(k, 'deja_montre', z.seen.has(id));
      if (o.e >= 10) add(k, 'deja_montre_2e_moitie', z.seen.has(id));
      if (z.taste?.has(id)) add(k, 'ERR_refus_definitif_revenu', 1);
    }
    add(k, 'note', mean(o.s.map((i) => I(o.fmt, i).va)));
    if (o.a && P(o.fmt).get(o.a)) {
      const t = P(o.fmt).get(o.a);
      add(
        k,
        o.e < 5 ? 'cos_debut' : o.e >= 15 ? 'cos_fin' : 'cos_mil',
        mean(
          o.s.map((i) => {
            const s = P(o.fmt).get(i);
            return s
              ? A.Q.labelLikeness(A.Q.portraitOf([{fiche: t, weight: 1}]), s, A.idx[o.fmt])
              : 0;
          }),
        ),
      );
    }
    o.s.forEach((i) => z.seen.add(i));
    z.last = o;
  } else {
    const g = 'REMPL ' + o.fmt + ' ' + o.rep;
    const want = o.rep === 'vus' ? 2 : 1;
    add(g, 'rempli', o.s.length >= want);
    add(
      g,
      'revient',
      o.s.some((i) => o.keep.includes(i) || i === o.ref),
    );
    const ri = I(o.fmt, o.ref),
      rs = P(o.fmt).get(o.ref);
    for (const i of o.s) {
      const x = I(o.fmt, i),
        s = P(o.fmt).get(i);
      if (o.rep === 'genre') add(g, 'tenu', x.g[0] !== ri.g[0]);
      if (o.rep === 'shorter') add(g, 'tenu', x.rt < ri.rt);
      if (o.rep === 'lighter') add(g, 'tenu', s && dark(s) < dark(rs));
      if (o.rep === 'darker') add(g, 'tenu', s && dark(s) > dark(rs));
      z.seen.add(i);
    }
    if (o.rep === 'taste') (z.taste ??= new Set()).add(o.ref);
  }
}
for (const k of Object.keys(S).sort())
  console.log(
    k.padEnd(52),
    Object.entries(S[k])
      .map(([m, v]) => m + '=' + (v[0] / v[1]).toFixed(3) + '(' + v[1] + ')')
      .join('  '),
  );
process.exit(0);
