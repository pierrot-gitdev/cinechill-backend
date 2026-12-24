// Le tableau de bord de l'app, dans le navigateur.
//
//   npm run kpi                                  les vrais chiffres
//   npm run kpi -- --demo                        des chiffres inventés
//   npm run kpi -- --exclure a@exemple.fr        écarte un compte des totaux
//
// Lit les totaux écrits chaque matin (`metrics/{jour}`) et calcule la journée
// en cours sur le moment. La page est un fichier local : rien n'est publié.
// Seule l'option `--exclure` écrit en base (`config/metrics.excludedUids`).
// Elle sert aux comptes de test et au compte de démonstration d'Apple, et ne
// vaut que pour les journées calculées ensuite.
//
// Identifiants : `gcloud auth application-default login`, une fois.

import {execFile} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const require = createRequire(import.meta.url);
const metrics = require('../lib/metrics.js');
const args = process.argv.slice(2);
const demo = args.includes('--demo');
const today = metrics.dayOf(new Date());

/** Cent jours inventés, avec un creux en semaine et une panne de la tâche. */
function demoDays() {
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const days = [];
  let accounts = 0;
  for (let i = 99; i >= 0; i--) {
    const day = metrics.shiftDay(today, -i);
    const age = 99 - i;
    const weekend = [0, 5, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());
    const created = Math.round((age < 5 ? 30 : 6) * (0.5 + random()) * (weekend ? 1.5 : 1));
    accounts += created;
    if (i === 41) continue;
    const part = i === 0 ? 0.5 : 1;
    const active = Math.round(accounts * (0.16 + 0.05 * random()) * (weekend ? 1.4 : 1) * part);
    const evenings = Math.round(active * 0.42 * (0.8 + 0.4 * random()));
    const picks = Math.round(evenings * 0.83);
    const replaces = Math.round(evenings * 0.6);
    const launches = Math.round(evenings * 0.46);
    const spread = (mean) => ({mean: Math.round(mean * 10) / 10, median: Math.round(mean * 0.7)});
    const cohort = (n, rate) => ({created: n, back: Math.round(n * rate)});
    days.push({
      day, accounts, newAccounts: created, activeDay: active,
      anonymousAccounts: Math.round(accounts * 0.62), savedAccounts: accounts - Math.round(accounts * 0.62),
      active7: Math.min(accounts, Math.round(accounts * 0.42)),
      active30: Math.min(accounts, Math.round(accounts * 0.7)),
      galleryFilms: spread(38 + 60 * (1 - Math.exp(-age / 40))),
      gallerySeasons: spread(6 + age / 25),
      watchlistFilms: spread(7 + 12 * (1 - Math.exp(-age / 50))),
      watchlistSeasons: spread(1.5 + age / 80),
      emptyGalleries: Math.round(accounts * 0.11),
      cinematchOpen: Math.round(accounts * 0.48),
      counts: {
        visits: Math.round(active * 1.7), evenings, picks, replaces,
        dailyOpens: Math.round(active * 0.3), dailyRuns: Math.round(active * 0.22),
        served: Math.round((picks + replaces) * 0.98), launches,
        dailyLaunches: Math.round(active * 0.05), nothing: Math.round(evenings * 0.09),
        abandons: Math.round(evenings * 0.35), successes: Math.round(launches * 0.4),
        swipes: active * 24,
        // Les compteurs du 24 décembre 2026 manquent aux journées d'avant.
        ...(i < 45 ? {
          laters: Math.round(evenings * 0.3), wins: Math.round(evenings * 0.6),
          shownFilms: evenings * 4, synopses: Math.round(evenings * 1.1),
          trailers: Math.round(evenings * 0.7), passes: Math.round(evenings * 0.9),
        } : {}),
      },
      retention: {
        d1: cohort(age >= 1 ? 8 : 0, 0.4), d7: cohort(age >= 7 ? 8 : 0, 0.25),
        d30: cohort(age >= 30 ? 8 : 0, 0.14),
      },
    });
  }
  return days;
}

/** Les vrais chiffres : les journées écrites, puis celles qui manquent. */
async function realDays() {
  const projectId = process.env.GCLOUD_PROJECT || 'cinechill-a762b';
  // L'annuaire des comptes refuse les identifiants personnels sans projet de
  // rattachement.
  process.env.GOOGLE_CLOUD_QUOTA_PROJECT ??= projectId;
  const {initializeApp, applicationDefault} = require('firebase-admin/app');
  const {getAuth} = require('firebase-admin/auth');
  const {FieldValue, getFirestore} = require('firebase-admin/firestore');
  initializeApp(process.env.FIRESTORE_EMULATOR_HOST ?
    {projectId} : {projectId, credential: applicationDefault()});
  const db = getFirestore();
  const auth = getAuth();

  const at = args.indexOf('--exclure');
  if (at >= 0) {
    const email = args[at + 1];
    if (!email) throw new Error('Usage : npm run kpi -- --exclure <adresse e-mail>');
    const {uid} = await auth.getUserByEmail(email);
    await db.doc('config/metrics').set(
        {excludedUids: FieldValue.arrayUnion(uid)}, {merge: true});
    console.log('Compte écarté des prochains totaux.');
  }

  const snap = await db.collection('metrics').get();
  const days = new Map(snap.docs.map((doc) => {
    const {computedAt, ...rest} = doc.data();
    return [doc.id, rest];
  }));
  let warning = null;
  try {
    // La veille n'est écrite qu'à 5 h : avant, elle se calcule ici aussi.
    const yesterday = metrics.shiftDay(today, -1);
    const accounts = await metrics.loadAccounts(db, auth, metrics.shiftDay(today, -30));
    for (const day of [yesterday, today]) {
      if (day === today || !days.has(day)) days.set(day, metrics.summarizeDay(accounts, day));
    }
  } catch (error) {
    console.error('Journée en cours non calculée :', error.message);
    warning = 'La journée en cours n\'a pas pu être calculée. Le détail est dans le terminal.';
  }
  return {days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)), warning};
}

let data;
try {
  data = demo ? {days: demoDays(), warning: null} : await realDays();
} catch (error) {
  console.error(error.message);
  console.error('Si l\'accès est refusé : gcloud auth application-default login');
  process.exit(1);
}

const page = readFileSync(new URL('./kpi.html', import.meta.url), 'utf8').replace(
    '"__DATA__"',
    () => JSON.stringify({...data, today, demo, at: new Date().toISOString()})
        .replaceAll('<', '\\u003c'));
const out = join(tmpdir(), demo ? 'cinechill-kpi-demo.html' : 'cinechill-kpi.html');
writeFileSync(out, page, {mode: 0o600});
console.log(out);
if (process.platform === 'darwin' && !args.includes('--sans-ouvrir')) execFile('open', [out]);
