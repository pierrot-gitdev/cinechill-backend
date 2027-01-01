// Le serveur réel (lib/index.js compilé du dépôt), sur une fausse base et un faux TMDB.
'use strict';
const {LIB} = require('./paths.cjs');

const Module = require('node:module');
const {readFileSync, readdirSync, existsSync} = require('node:fs');
const {join} = require('node:path');
process.env.APP_CHECK_MODE = 'off';
process.env.TMDB_API_KEY = 'sim';
process.env.GCLOUD_PROJECT = 'sim';
process.env.FUNCTIONS_EMULATOR = 'false';
process.env.FIREBASE_CONFIG = '{"projectId":"sim"}';
// --- horloge
const RealDate = Date;
let offset = 0;
global.Date = class extends RealDate {
  constructor(...a) {
    if (a.length === 0) super(RealDate.now() + offset);
    else super(...a);
  }
  static now() {
    return RealDate.now() + offset;
  }
};
exports.advance = (ms) => {
  offset += ms;
};
exports.resetClock = () => {
  offset = 0;
};
// --- Firestore en mémoire
const real = require('firebase-admin/firestore');
const {Timestamp} = real;
class FV {
  constructor(k, v) {
    this.k = k;
    this.v = v;
  }
}
const FieldValue = {
  increment: (n) => new FV('inc', n),
  arrayUnion: (...v) => {
    if (!v.length) throw new Error('arrayUnion vide');
    return new FV('union', v);
  },
  arrayRemove: (...v) => new FV('remove', v),
  delete: () => new FV('del'),
  serverTimestamp: () => new FV('now'),
};
const docs = new Map();
const cols = new Map();
const dyn = []; // dyn: [(path)=>data|undefined]
const split = (p) => {
  const i = p.lastIndexOf('/');
  return [p.slice(0, i), p.slice(i + 1)];
};
function put(path, data) {
  docs.set(path, data);
  const [c, id] = split(path);
  if (!cols.has(c)) cols.set(c, new Set());
  cols.get(c).add(id);
}
function del(path) {
  docs.delete(path);
  const [c, id] = split(path);
  cols.get(c)?.delete(id);
}
function read(path) {
  for (const f of dyn) {
    const d = f(path);
    if (d !== undefined) return d;
  }
  return docs.get(path);
}
const eq = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
function val(old, v) {
  if (v instanceof FV) {
    switch (v.k) {
      case 'inc':
        return (typeof old === 'number' ? old : 0) + v.v;
      case 'union': {
        const o = Array.isArray(old) ? [...old] : [];
        for (const x of v.v) if (!o.some((y) => eq(x, y))) o.push(x);
        return o;
      }
      case 'remove':
        return (Array.isArray(old) ? old : []).filter((x) => !v.v.some((y) => eq(x, y)));
      case 'now':
        return Timestamp.fromMillis(Date.now());
    }
  }
  return v;
}
function write(path, data, merge) {
  const old = merge ? (docs.get(path) ?? {}) : {};
  const out = {...old};
  const check = (x, at) => {
    if (x === undefined) throw new Error('undefined refusé par Firestore : ' + path + '.' + at);
    if (
      x &&
      typeof x === 'object' &&
      !(x instanceof FV) &&
      !(x instanceof Timestamp) &&
      !Buffer.isBuffer(x)
    )
      for (const k in x) check(x[k], at + '.' + k);
  };
  for (const k in data) {
    check(data[k], k);
    if (data[k] instanceof FV && data[k].k === 'del') delete out[k];
    else out[k] = val(old[k], data[k]);
  }
  put(path, out);
}
const num = (v) => (v instanceof Timestamp ? v.toMillis() : v);
class Snap {
  constructor(ref, d) {
    this.ref = ref;
    this.id = ref.id;
    this._d = d;
    this.exists = d !== undefined;
  }
  data() {
    return this._d;
  }
  get(k) {
    return this._d ? k.split('.').reduce((o, p) => o?.[p], this._d) : undefined;
  }
}
class Ref {
  constructor(p) {
    this.path = p;
    this.id = split(p)[1];
  }
  collection(n) {
    return new Col(this.path + '/' + n);
  }
  async get() {
    return new Snap(this, read(this.path));
  }
  async set(d, o) {
    write(this.path, d, o?.merge);
  }
  async update(d) {
    write(this.path, d, true);
  }
  async create(d) {
    write(this.path, d);
  }
  async delete() {
    del(this.path);
  }
}
let auto = 0;
class Q {
  constructor(p, f = [], o = null, l = Infinity) {
    this.p = p;
    this.f = f;
    this.o = o;
    this.l = l;
  }
  where(k, op, v) {
    return new Q(this.p, [...this.f, [k, op, v]], this.o, this.l);
  }
  orderBy(k, d = 'asc') {
    return new Q(this.p, this.f, [k, d], this.l);
  }
  limit(n) {
    return new Q(this.p, this.f, this.o, n);
  }
  select() {
    return this;
  }
  startAfter() {
    throw new Error('startAfter');
  }
  _run() {
    let r = [...(cols.get(this.p) ?? [])]
      .map((id) => {
        const ref = new Ref(this.p + '/' + id);
        return new Snap(ref, read(ref.path));
      })
      .filter((s) => s.exists);
    for (const [k, op, v] of this.f)
      r = r.filter((s) => {
        const x = s.get(k);
        if (x === undefined) return false;
        if (v instanceof Timestamp && !(x instanceof Timestamp)) return false;
        const a = num(x),
          b = num(v);
        switch (op) {
          case '==':
            return a === b;
          case '>=':
            return typeof a === typeof b && a >= b;
          case '>':
            return typeof a === typeof b && a > b;
          case '<':
            return typeof a === typeof b && a < b;
          case '<=':
            return typeof a === typeof b && a <= b;
          case 'in':
            return v.includes(x);
          default:
            throw new Error(op);
        }
      });
    if (this.o) {
      const [k, d] = this.o;
      const g = (s) => (k === '__name__' ? s.id : num(s.get(k)));
      r = r
        .filter((s) => k === '__name__' || s.get(k) !== undefined)
        .sort((a, b) => (g(a) < g(b) ? -1 : g(a) > g(b) ? 1 : 0) * (d === 'desc' ? -1 : 1));
    }
    return r.slice(0, this.l);
  }
  async get() {
    const d = this._run();
    return {docs: d, size: d.length, empty: d.length === 0, forEach: (f) => d.forEach(f)};
  }
  count() {
    return {get: async () => ({data: () => ({count: this._run().length})})};
  }
}
class Col extends Q {
  constructor(p) {
    super(p);
    this.path = p;
  }
  doc(id) {
    return new Ref(this.p + '/' + (id ?? 'auto' + ++auto));
  }
  async add(d) {
    const r = this.doc();
    await r.set(d);
    return r;
  }
  async listDocuments() {
    return [...(cols.get(this.p) ?? [])].map((i) => new Ref(this.p + '/' + i));
  }
}
const db = {
  collection: (p) => new Col(p),
  doc: (p) => new Ref(p),
  getAll: async (...r) => {
    r = r.filter((x) => x instanceof Ref);
    return Promise.all(r.map((x) => x.get()));
  },
  runTransaction: async (f) =>
    f({
      get: (r) => r.get(),
      getAll: (...r) => db.getAll(...r),
      set: (r, d, o) => write(r.path, d, o?.merge),
      update: (r, d) => write(r.path, d, true),
      delete: (r) => del(r.path),
    }),
  batch() {
    return {
      set: (r, d, o) => write(r.path, d, o?.merge),
      delete: (r) => del(r.path),
      commit: async () => {},
    };
  },
  bulkWriter() {
    return {
      set: async (r, d, o) => write(r.path, d, o?.merge),
      delete: async (r) => del(r.path),
      close: async () => {},
    };
  },
};
const fakeFS = {...real, getFirestore: () => db, FieldValue, Timestamp};
const load = Module._load;
const logs = {};
exports.logs = logs;
Module._load = function (n, ...a) {
  if (n === 'firebase-admin/firestore') return fakeFS;
  if (n === 'firebase-admin/auth')
    return {getAuth: () => ({verifyIdToken: async (t) => ({uid: t})})};
  if (n === 'firebase-admin/app') return {initializeApp() {}, getApps: () => [1]};
  if (n === 'firebase-functions/logger' || n === 'firebase-functions/v2/logger') {
    const mk = (l) => (m, o) => {
      const k =
        l + ': ' + m + (o?.error ? ' | ' + String(o.error?.message ?? o.error).slice(0, 160) : '');
      logs[k] = (logs[k] ?? 0) + 1;
      if (l === 'error' && logs[k] === 1)
        process.stderr.write(
          '[serveur] ' +
            k +
            '\n' +
            String(o?.error?.stack ?? '')
              .split('\n')
              .slice(0, 6)
              .join('\n') +
            '\n',
        );
    };
    return {info() {}, debug() {}, log() {}, warn: mk('warn'), error: mk('error')};
  }
  return load.call(this, n, ...a);
};
// --- données
const C = require(LIB + '/carte/catalog.js'),
  F = require(LIB + '/cinematch/fiche.js'),
  Qf = require(LIB + '/cinematch/facettes.js'),
  V = require(LIB + '/series.js');
const {raw, carte} = require('./carte.cjs').loadCarte();
exports.carte = carte;
// Paquet compact préparé par pack-data.cjs
const D = JSON.parse(readFileSync('data.json', 'utf8'));
const movies = new Map(D.movies.map((m) => [m.id, m]));
const tv = new Map(D.tv.map((t) => [t.id, t]));
exports.movies = movies;
exports.tv = tv;
const fd = join(__dirname, '../../../fiches/fiches/');
const sheets = (f) =>
  readFileSync(fd + f, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => Qf.filmFicheOf(JSON.parse(l)))
    .filter(Boolean);
const film = sheets('toutes.jsonl'),
  ser = sheets('series.jsonl');
const pack = Qf.encodePack(film),
  spack = Qf.encodePack(ser);
exports.pack = Qf.decodePack(pack);
exports.seriesPack = Qf.decodePack(spack);
// Le moteur forcé, comme `config/cinematch` en production.
if (process.env.SIM_ENGINES) put('config/cinematch', {engines: process.env.SIM_ENGINES});
put('filmFichesPack/current', {...pack, builtAt: 'x'});
put('seriesFichesPack/current', {...spack, builtAt: 'x'});
put('carte/current', {buildId: 'b'});
put('carteBuilds/b', raw.manifest);
raw.chunks.forEach((c, i) =>
  put('carteBuilds/b/chunks/' + String(i).padStart(3, '0'), {data: Buffer.from(c, 'base64')}),
);
const ids = (l) => (l ?? []).map((p) => p.provider_id);
const incl = (o) => (o ? [...new Set([...ids(o.flatrate), ...ids(o.free), ...ids(o.ads)])] : []);
exports.included = incl;
const by = {};
for (const t of tv.values()) for (const p of incl(t.fr)) (by[p] ??= []).push(t.id);
dyn.push((p) =>
  p === 'seriesOffers/FR'
    ? {updatedAt: Timestamp.fromMillis(Date.now()), byProvider: JSON.stringify(by)}
    : undefined,
);
// La table des séries, comme la tâche du lundi l'écrit. SIM_NO_TABLE l'enlève.
if (existsSync(LIB + '/cinematch/series-table.js') && !process.env.SIM_NO_TABLE) {
  const S = require(LIB + '/cinematch/series-table.js');
  const rows = [...tv.values()].map((t) =>
    S.seriesRowOf(
      {
        ...t.d,
        keywords: {results: t.d.kw.map((id) => ({id}))},
        recommendations: {results: t.rec.map((id) => ({id}))},
      },
      V.normalizeTvGenres(t.d.genres),
    ),
  );
  put('seriesTable/current', S.encodeSeriesTable(rows));
}
const sheetCache = new Map();
dyn.push((p) => {
  if (p.startsWith('filmAxes/')) {
    const id = +p.slice(9);
    const m = movies.get(id);
    if (!m) return undefined;
    if (!sheetCache.has(id)) sheetCache.set(id, F.ficheFromMovieDetail(detail(m)));
    return {
      ...docs.get(p),
      fiche: sheetCache.get(id),
      ficheV: F.FICHE_VERSION,
      ficheAt: Timestamp.fromMillis(Date.now()),
    };
  }
  if (p.startsWith('tvMeta/')) {
    const d = docs.get(p);
    return d ? {...d, updatedAt: Timestamp.fromMillis(Date.now())} : undefined;
  }
  return undefined;
});
// --- TMDB simulé
function row(m) {
  return {
    id: m.id,
    title: m.title,
    overview: m.overview,
    poster_path: m.poster,
    vote_average: m.va,
    vote_count: m.vc,
    popularity: m.pop,
    genre_ids: m.g,
    release_date: m.rd,
  };
}
function detail(m) {
  return {
    id: m.id,
    title: m.title,
    overview: m.overview,
    poster_path: m.poster,
    vote_average: m.va,
    vote_count: m.vc,
    popularity: m.pop,
    genres: m.g.map((id) => ({id})),
    release_date: m.rd,
    runtime: m.rt,
    belongs_to_collection: m.col ? {id: m.col} : null,
    keywords: {keywords: m.kw.map((id) => ({id}))},
    credits: m.cr,
    'watch/providers': {results: {FR: m.fr ?? undefined}},
    release_dates: m.rel,
    videos: {results: []},
  };
}
const tvRow = (t) =>
  t && {
    id: t.id,
    name: t.name,
    overview: t.d.overview,
    poster_path: t.d.poster_path,
    vote_average: t.d.vote_average,
    vote_count: t.d.vote_count,
    popularity: t.d.popularity,
    genre_ids: t.d.genres.map((g) => g.id),
    first_air_date: t.d.first_air_date,
    origin_country: t.d.origin_country,
  };
const mv = [...movies.values()].filter((m) => carte.index.has(m.id));
const mF = mv.map((m) => ({
  m,
  g: new Set(m.g),
  kw: new Set(m.kw),
  crew: new Set(m.cr.crew.map((c) => c.id)),
  inc: incl(m.fr),
  rent: ids(m.fr?.rent).length > 0,
}));
const tF = [...tv.values()].map((t) => ({
  t,
  g: new Set(t.d.genres.map((g) => g.id)),
  kw: new Set(t.d.kw),
  inc: incl(t.fr),
  rt: t.d.episode_run_time?.[0] ?? t.d.last_episode_to_air?.runtime ?? null,
}));
const TYPES = ['Documentary', 'News', 'Miniseries', 'Reality', 'Scripted', 'Talk Show', 'Video'];
function any(set, q) {
  return q.split(/[|]/).some((x) => set.has(+x));
}
function all(set, q) {
  return q.split(',').every((x) => set.has(+x));
}
const gset = (s, q) => (q.includes('|') ? any(s, q) : all(s, q));
const lists = new Map();
function discover(kind, q) {
  const page = +(q.page ?? 1);
  const k = kind + JSON.stringify({...q, page: 0});
  let r = lists.get(k);
  if (!r) {
    const movie = kind === 'movie';
    r = (movie ? mF : tF).filter((x) => {
      const vc = movie ? x.m.vc : x.t.d.vote_count,
        rt = movie ? x.m.rt : x.rt,
        date = movie ? x.m.rd : x.t.d.first_air_date;
      if (vc < +(q['vote_count.gte'] ?? 0) || vc > +(q['vote_count.lte'] ?? 1e9)) return false;
      if (q['with_runtime.lte'] && !(rt !== null && rt <= +q['with_runtime.lte'])) return false;
      if (q['with_runtime.gte'] && !(rt !== null && rt >= +q['with_runtime.gte'])) return false;
      const max = q['primary_release_date.lte'] ?? q['first_air_date.lte'];
      if (max && !(date && date <= max)) return false;
      if (q.with_genres && !gset(x.g, q.with_genres)) return false;
      if (q.without_genres && q.without_genres.split(/[|,]/).some((g) => x.g.has(+g))) return false;
      if (q.with_keywords && !gset(x.kw, q.with_keywords)) return false;
      if (q.with_crew && !gset(x.crew ?? new Set(), q.with_crew)) return false;
      if (q.with_type && !q.with_type.split('|').some((y) => TYPES[+y] === x.t.d.type))
        return false;
      if (q.with_watch_providers) {
        if (!q.with_watch_providers.split('|').some((p) => x.inc.includes(+p))) return false;
      } else if (q.with_watch_monetization_types) {
        if (!(x.inc.length > 0 || (q.with_watch_monetization_types.includes('rent') && x.rent)))
          return false;
      }
      return true;
    });
    const [f, dir] = (q.sort_by ?? 'popularity.desc').split('.');
    const g = (x) => {
      const d = movie ? x.m : x.t.d;
      return f === 'popularity'
        ? movie
          ? d.pop
          : d.popularity
        : f === 'vote_average'
          ? movie
            ? d.va
            : d.vote_average
          : f === 'vote_count'
            ? movie
              ? d.vc
              : d.vote_count
            : Date.parse(movie ? d.rd : d.first_air_date) || 0;
    };
    r = r
      .map((x) => ({x, v: g(x)}))
      .sort((a, b) => b.v - a.v)
      .slice(0, 60)
      .map((e) => (movie ? row(e.x.m) : tvRow(e.x.t)));
    if (lists.size > 4000) lists.clear();
    lists.set(k, r);
  }
  return {
    page,
    results: r.slice((page - 1) * 20, page * 20),
    total_results: r.length,
    total_pages: 3,
  };
}
const calls = {};
exports.calls = calls;
function serve(url) {
  const u = new URL(url);
  const p = u.pathname.replace(/^\/3/, '');
  const q = Object.fromEntries(u.searchParams);
  let m;
  const kind = p.replace(/\d+/, 'N');
  calls[kind] = (calls[kind] ?? 0) + 1;
  if (p === '/discover/movie') return discover('movie', q);
  if (p === '/discover/tv') return discover('tv', q);
  if ((m = p.match(/^\/movie\/(\d+)(\/.*)?$/))) {
    const f = movies.get(+m[1]);
    if (!f) return null;
    const s = m[2] ?? '';
    const rs = (l) => ({
      results: l
        .map((i) => movies.get(i))
        .filter(Boolean)
        .map(row),
    });
    if (s === '') return detail(f);
    if (s === '/recommendations') return q.page === '2' ? {results: []} : rs(f.rec);
    if (s === '/similar') return rs(f.sim);
    if (s === '/release_dates') return f.rel ?? {results: []};
    if (s === '/watch/providers') return {results: {FR: f.fr ?? undefined}};
  }
  if ((m = p.match(/^\/tv\/(\d+)(\/.*)?$/))) {
    const t = tv.get(+m[1]);
    if (!t) return null;
    const s = m[2] ?? '';
    const rs = (l) => ({results: l.map((i) => tvRow(tv.get(i))).filter(Boolean)});
    if (s === '')
      return {
        ...t.d,
        name: t.name,
        keywords: {results: t.d.kw.map((id) => ({id}))},
        recommendations: rs(t.rec),
        'watch/providers': {results: {FR: t.fr ?? undefined}},
        content_ratings: t.cr,
        videos: {results: []},
      };
    if (s === '/recommendations') return rs(t.rec);
    if (s === '/similar') return rs(t.sim);
    if (s === '/watch/providers') return {results: {FR: t.fr ?? undefined}};
  }
  throw new Error('TMDB non simulé : ' + p);
}
global.fetch = async (url) => {
  const j = serve(String(url));
  return j === null
    ? {ok: false, status: 404, text: async () => '404', json: async () => ({})}
    : {ok: true, status: 200, json: async () => j, text: async () => ''};
};
const srv = require(LIB + '/index.js');
function call(fn, uid, body) {
  return new Promise((resolve, reject) => {
    const h = {authorization: 'Bearer ' + uid, 'accept-language': 'fr-FR'};
    let st = 200;
    const req = {
      method: 'POST',
      body,
      headers: h,
      query: {},
      path: '/',
      url: '/',
      get: (k) => h[k.toLowerCase()],
      header: (k) => h[k.toLowerCase()],
      acceptsEncodings: () => false,
      on() {},
      rawBody: Buffer.from(''),
    };
    const res = {
      vary() {
        return res;
      },
      set() {
        return res;
      },
      setHeader() {},
      getHeader() {},
      on() {
        return res;
      },
      once() {
        return res;
      },
      emit() {},
      status(s) {
        st = s;
        return res;
      },
      json(b) {
        resolve({status: st, body: b});
        return res;
      },
      send(b) {
        resolve({status: st, body: b});
        return res;
      },
      end() {
        resolve({status: st});
      },
    };
    Promise.resolve(srv[fn](req, res)).catch(reject);
  });
}
Object.assign(exports, {
  starters: (u, b) => call('getCineMatchStarters', u, b),
  picks: (u, b) => call('getCineMatchPicks', u, b),
  outcome: (u, b) => call('recordSessionOutcome', u, b),
  exposure: (u, b) => call('recordCineMatchExposure', u, b),
  db,
  put,
  del,
  read,
  docs,
  cols,
  Timestamp,
  F,
  Q: Qf,
  V,
  C,
  incl,
});
// Une personne : galerie, coups de cœur, pas aimés, watchlist, plateformes.
exports.user = (
  uid,
  {seen = [], loved = [], disliked = [], watch = [], series = [], lovedSeries = [], platforms = []},
) => {
  const pre = 'users/' + uid + '/';
  for (const k of [...docs.keys()]) if (k.startsWith(pre)) del(k);
  const now = Date.now();
  const L = new Set(loved),
    X = new Set(disliked),
    LS = new Set(lovedSeries);
  [...new Set([...seen, ...loved, ...disliked])].forEach((id, i) => {
    const m = movies.get(id);
    if (!m) return;
    put(pre + 'gallery/m' + id, {
      tmdbId: id,
      mediaType: 'movie',
      title: m.title,
      posterPath: m.poster,
      releaseDate: m.rd,
      genreIds: m.g,
      ...(L.has(id) ? {lovedAt: Timestamp.fromMillis(now - i * 864e5)} : {}),
      ...(X.has(id) ? {dislikedAt: Timestamp.fromMillis(now - i * 864e5)} : {}),
    });
  });
  [...new Set([...series, ...lovedSeries])].forEach((id, i) => {
    const t = tv.get(id);
    if (!t) return;
    put(pre + 'gallery/t' + id, {
      tmdbId: id,
      mediaType: 'tv',
      season: 1,
      title: t.name,
      ...(LS.has(id) ? {lovedAt: Timestamp.fromMillis(now - i * 864e5)} : {}),
    });
  });
  watch.forEach((id) =>
    put(pre + 'watchlist/m' + id, {
      tmdbId: id,
      mediaType: 'movie',
      title: movies.get(id)?.title,
      posterPath: movies.get(id)?.poster,
      releaseDate: movies.get(id)?.rd,
      genreIds: movies.get(id)?.g,
    }),
  );
  put(pre + 'preferences/home', {preferredPlatformIDs: platforms.map(String)});
};
