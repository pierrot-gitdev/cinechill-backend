'use strict';
require('./paths.cjs');
const A = require('./ana.cjs');
const {W, Q, P, I, dark, gap, idx, rows, F} = A;
const camps = process.argv[2].split(',');
const byArg = process.argv[3] ?? 'base';
class Acc {
  constructor() {
    this.s = {};
    this.c = {};
  }
  a(k, v) {
    if (v === null || v === undefined || Number.isNaN(v)) return;
    this.s[k] = (this.s[k] ?? 0) + +v;
    this.c[k] = (this.c[k] ?? 0) + 1;
  }
  m(k) {
    return this.c[k] ? this.s[k] / this.c[k] : null;
  }
}
const G = new Map();
const g = (k) => {
  if (!G.has(k)) G.set(k, new Acc());
  return G.get(k);
};
const {rng} = require('./personas.cjs');
const r = rng(5);
const base = {
  film: [...W.carte.films]
    .sort((a, b) => b.voteCount - a.voteCount)
    .slice(0, 5000)
    .map((f) => f.id),
  series: [...W.tv.values()]
    .sort((a, b) => b.d.vote_count - a.d.vote_count)
    .slice(0, 2000)
    .map((t) => t.id),
};
const portraits = {film: new Map(), series: new Map()};
const por = (f, id) => {
  const m = portraits[f];
  if (!m.has(id)) {
    const s = P(f).get(id);
    m.set(id, s ? Q.portraitOf([{fiche: s, weight: 1}]) : null);
  }
  return m.get(id);
};
const near = new Map(); // langues
const cov = {film: new Map(), series: new Map()};
const dur = (i, d, f) =>
  d === 'any'
    ? true
    : i.rt === null
      ? false
      : f === 'series'
        ? d === 'short'
          ? i.rt <= 35
          : d === 'long'
            ? i.rt >= 55
            : i.rt >= 30 && i.rt <= 60
        : d === 'short'
          ? i.rt < 90
          : d === 'long'
            ? i.rt > 120
            : i.rt >= 90 && i.rt <= 120;
function grade(o, ids, acc, pre = '') {
  const f = o.fmt,
    pack = P(f);
  const a = o.a ? pack.get(o.a) : null,
    ai = o.a ? I(f, o.a) : null;
  let all5 = 0;
  for (const id of ids) {
    const s = pack.get(id),
      i = I(f, id);
    if (!i) continue;
    acc.a(pre + 'note', i.va);
    acc.a(pre + 'votes_log', Math.log10(Math.max(1, i.vc)));
    acc.a(pre + 'mal_note(<6)', i.va < 6);
    acc.a(pre + 'peu_connu(<1000v)', i.vc < (f === 'film' ? 1000 : 300));
    acc.a(pre + 'hors_fr_en', !['fr', 'en', ai?.lang].includes(i.lang));
    acc.a(pre + 'sans_fiche', !s);
    if (o.f.length) {
      const h = o.f.map((k) => Q.wantedShare(s ?? null, [k]));
      acc.a(pre + 'rep_exacte', h.filter((x) => x === 1).length / h.length);
      acc.a(
        pre + 'rep_au_moins_une',
        h.some((x) => x === 1),
      );
      acc.a(
        pre + 'rep_aucune_ni_voisine',
        h.every((x) => x === 0),
      );
    }
    if (a && s) {
      acc.a(pre + 'etiquettes_cos', Q.labelLikeness(por(f, o.a), s, idx[f]));
      acc.a(pre + 'ecart_mesures', gap(a, s));
      const d = Math.abs(a.mesures.humour - s.mesures.humour);
      acc.a(pre + 'contresens_humour', d >= 3);
      acc.a(pre + 'contresens_ton', d >= 3 || Math.abs(dark(a) - dark(s)) >= 6);
    }
    if (ai) {
      acc.a(
        pre + 'genre_commun',
        ai.g.some((x) => i.g.includes(x)),
      );
    }
  }
}
let n = 0;
for (const c of camps)
  for (const o of rows(c)) {
    n++;
    if (o.empty) {
      g(o.fmt + ' vide').a('depart_vide', 1);
      continue;
    }
    const f = o.fmt;
    const ks =
      byArg === 'base'
        ? [
            `${f} | ${o.k}${o.mode ? ' ' + o.mode : ''} | ${o.k === 'quest' && !o.a ? 'style seul' : o.f.length + ' rép.'}`,
          ]
        : [new Function('o', 'I', 'P', 'W', 'return ' + byArg)(o, I, P, W)].flat();
    if (ks[0] === null) continue;
    for (const k of ks) {
      const acc = g(k);
      acc.a('soirees', 1);
      acc.a('remplies_5', o.s.length >= 5);
      acc.a('vides', o.s.length === 0);
      acc.a('elargi', !!o.w);
      acc.a('ms', o.ms);
      acc.a('raison', [...(o.why ?? '')].filter((x) => x !== '-').length / Math.max(1, o.s.length));
      grade(o, o.s, acc);
      const pl = new Set(o.pl.map(Number));
      const w = o.w ?? {};
      for (const id of o.s) {
        const i = I(f, id);
        if (!i) continue;
        const pf = pl.size || o.rent;
        if (pf && !w.platforms)
          acc.a('ERR_plateforme', !(i.prov.some((p) => pl.has(p)) || (o.rent && i.rent)));
        if (o.d !== 'any' && !w.duration) acc.a('ERR_duree', !dur(i, o.d, f));
        if (o.c === 'family') {
          const ct = (i.cert ?? '').replace(/\D/g, '');
          acc.a('ERR_famille', i.g.includes(27) || ct === '16' || ct === '18');
        }
        acc.a('ERR_depart_reservi', id === o.a);
      }
      const cs = o.s.map((id) => I(f, id)?.col).filter(Boolean);
      acc.a('ERR_doublon_saga', new Set(cs).size < cs.length);
      acc.a('ERR_doublon', new Set(o.s).size < o.s.length);
      if (o.st && !o.a) {
        for (const id of o.s) acc.a('style_tenu', F.inStyle(I(f, id).g, o.st));
      }
      if (o.tw && o.a) {
        const ai = I(f, o.a),
          as = P(f).get(o.a);
        for (const id of o.s) {
          const i = I(f, id),
            s = P(f).get(id);
          acc.a(
            'retouche_' + o.tw,
            o.tw === 'recent'
              ? i.y > ai.y
              : o.tw === 'lesser'
                ? i.vc < ai.vc
                : as && s
                  ? o.tw === 'darker'
                    ? dark(s) > dark(as)
                    : dark(s) < dark(as)
                  : null,
          );
        }
      }
      if (n % 7 === 0) {
        const rd = [];
        const pool = base[f];
        let t = 0;
        while (rd.length < 5 && t++ < 3000) {
          const id = pool[Math.floor(r() * pool.length)];
          if (pl.size && !I(f, id).prov.some((p) => pl.has(p))) continue;
          rd.push(id);
        }
        grade(o, rd, acc, 'hasard_');
      }
    }
    for (const id of o.s) cov[f].set(id, (cov[f].get(id) ?? 0) + 1);
  }
const keys = new Set();
for (const a of G.values()) Object.keys(a.s).forEach((k) => keys.add(k));
const cols = [...G.keys()].sort();
console.log(n, 'propositions');
const only = process.argv[4] ? new RegExp(process.argv[4]) : null;
for (const c of cols) {
  const a = G.get(c);
  console.log('\n## ' + c + '  n=' + a.s.soirees);
  console.log(
    [...keys]
      .filter((k) => k !== 'soirees' && a.c[k] && (!only || only.test(k)))
      .map((k) => `${k}=${k.startsWith('ERR') ? a.s[k] + '/' + a.c[k] : a.m(k).toFixed(3)}`)
      .join('  '),
  );
}
if (!only)
  for (const f of ['film', 'series']) {
    const v = [...cov[f].values()].sort((a, b) => b - a);
    const t = v.reduce((a, b) => a + b, 0);
    if (t)
      console.log(
        `\ncouverture ${f}: ${v.length} titres différents, top1% = ${((100 * v.slice(0, Math.ceil(v.length / 100)).reduce((a, b) => a + b, 0)) / t).toFixed(1)} %, plus servis: ` +
          [...cov[f]]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([i, c]) => I(f, i).t + ' ' + ((100 * c) / n).toFixed(1) + '%')
            .join(' · '),
      );
  }
process.exit(0);
