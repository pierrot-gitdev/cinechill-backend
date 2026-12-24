// Le rapport du journal des soirées CinéMatch (lot 3, 16 novembre 2026).
//
// L'indicateur de tête, décidé le 13 novembre : les soirées réussies par
// personne et par mois. Une soirée réussie, c'est un film (ou une série)
// lancé, puis aimé le lendemain (« Je l'ai adoré » ou « Il m'a plu »).
// Autour de lui, ce qui l'explique :
//
//  - l'entonnoir : soirées commencées, arrivées aux cinq, lancées, réussies ;
//  - les sorties : « Rien ne me tente », et les abandons, écran par écran ;
//  - les refus et leurs raisons ;
//  - la question des facettes : posée combien de fois, et la part des
//    soirées lancées selon qu'on a choisi une facette ou « Un peu de tout » ;
//  - le rang du film lancé parmi les cinq ;
//  - l'entrelacement des deux moteurs (comme `measure-b.mjs`) ;
//  - par moteur, ce que devient chaque titre vu : synopsis, bande-annonce,
//    gardé, lancé, écarté. Ces signes arrivent bien avant 300 lancements.
//
// Les signaux de réglage ne se lisent qu'à partir de 300 soirées lancées :
// en dessous, le rapport le dit et ne recommande rien.
//
// Depuis `functions/` :
//   node scripts/carte/journal-report.mjs export.json
// `export.json` vient de `export-galleries.mjs` (lecture de la prod, à lancer
// par Pierre).

import {readFileSync} from 'node:fs';

const path = process.argv[2];
if (!path) {
  console.error('Usage : node scripts/carte/journal-report.mjs <export.json>');
  process.exit(2);
}
const exported = JSON.parse(readFileSync(path, 'utf8'));
const MIN_LAUNCHED = 300;
const SUCCESS = new Set(['loved', 'liked']);

const pct = (a, b) => (b > 0 ? `${Math.round((100 * a) / b)} %` : '-');
const monthOf = (millis) => {
  const d = new Date(millis);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
};

/** P(X ≥ k) pour X ~ Binomiale(n, 1/2), bilatéral. */
function signTest(wins, losses) {
  const n = wins + losses;
  if (n === 0) return 1;
  const k = Math.max(wins, losses);
  let tail = 0;
  let c = 1;
  for (let i = 0; i <= n; i++) {
    if (i >= k) tail += c;
    c = c * (n - i) / (i + 1);
  }
  return Math.min(1, 2 * tail / 2 ** n);
}

const months = new Map();
const month = (key) => {
  if (!months.has(key)) {
    months.set(key, {people: new Set(), activePeople: new Set(), started: 0,
      five: 0, launched: 0, success: 0, nothing: 0, abandons: 0});
  }
  return months.get(key);
};
const abandonSteps = new Map();
const reasons = new Map();
const ranks = new Map();
let facetAsked = 0;
let facetChosen = 0;
let facetChosenLaunched = 0;
let facetSkipped = 0;
let facetSkippedLaunched = 0;
let wins = {fiche: 0, carte: 0};
const signals = {fiche: new Map(), carte: new Map()};
let totalLaunched = 0;
let totalSuccess = 0;
let verdicts = 0;

for (const user of exported.users) {
  for (const evening of user.evenings) {
    const events = evening.events ?? [];
    if (events.length === 0) continue;
    const first = events.map((e) => e.at).filter((t) => typeof t === 'number')
        .sort((a, b) => a - b)[0] ?? evening.updatedAt;
    if (typeof first !== 'number') continue;
    const m = month(monthOf(first));
    m.people.add(user.u);
    m.started++;
    const picks = events.filter((e) => e.type === 'picks');
    if (picks.length > 0) m.five++;
    const launched = (evening.launchedIds ?? []).map(Number);
    if (launched.length > 0) {
      m.launched++;
      m.activePeople.add(user.u);
      totalLaunched++;
    }
    const verdictValues = Object.entries(evening.verdicts ?? {})
        .filter(([id]) => launched.includes(Number(id))).map(([, v]) => v);
    verdicts += verdictValues.length;
    if (verdictValues.some((v) => SUCCESS.has(v))) {
      m.success++;
      totalSuccess++;
    }
    if (events.some((e) => e.type === 'nothing')) m.nothing++;
    for (const e of events) {
      if (e.type === 'abandon') {
        m.abandons++;
        abandonSteps.set(e.step ?? '?', (abandonSteps.get(e.step ?? '?') ?? 0) + 1);
      }
      if (e.type === 'pass') {
        const r = e.reason ?? 'sans raison';
        reasons.set(r, (reasons.get(r) ?? 0) + 1);
      }
      if (e.type === 'near' && Array.isArray(e.facets) && e.facets.length >= 2) {
        facetAsked++;
      }
    }
    // La facette retenue est notée dans la demande des cinq.
    const lastPick = picks[picks.length - 1];
    const askedHere = events.some((e) => e.type === 'near' &&
      Array.isArray(e.facets) && e.facets.length >= 2);
    if (askedHere && lastPick) {
      if (lastPick.facet) {
        facetChosen++;
        if (launched.length > 0) facetChosenLaunched++;
      } else {
        facetSkipped++;
        if (launched.length > 0) facetSkippedLaunched++;
      }
    }
    // Ce que devient chaque titre vu, une fois par titre et par signe.
    const teams = new Map(events.filter((e) => e.type === 'picks' || e.type === 'replace')
        .flatMap((e) => (e.served ?? []).map((s) => [Number(s?.id), s?.team])));
    const seenHere = new Set(events.filter((e) => e.type === 'shown' && e.kind === 'five')
        .flatMap((e) => (e.ids ?? []).map(Number)));
    const told = new Set();
    const tell = (id, sign) => {
      const table = signals[teams.get(id)];
      if (!table || !seenHere.has(id) || told.has(`${id}:${sign}`)) return;
      told.add(`${id}:${sign}`);
      table.set(sign, (table.get(sign) ?? 0) + 1);
    };
    for (const id of seenHere) tell(id, 'shown');
    for (const e of events) {
      if (['synopsis', 'trailer', 'later', 'launch', 'pass'].includes(e.type)) tell(Number(e.id), e.type);
    }
    // Le rang et le moteur du film lancé, d'après les cinq servis.
    for (const id of launched) {
      for (const e of [...picks, ...events.filter((x) => x.type === 'replace')].reverse()) {
        const served = (e.served ?? []).find((s) => Number(s?.id) === id);
        if (served) {
          ranks.set(served.rank, (ranks.get(served.rank) ?? 0) + 1);
          if (served.team === 'fiche' || served.team === 'carte') wins[served.team]++;
          break;
        }
      }
    }
  }
}

console.log('# Le journal des soirées CinéMatch\n');
console.log('## Indicateur de tête : soirées réussies par personne et par mois\n');
console.log('mois     personnes  soirées  aux cinq  lancées  réussies  par personne  rien ne me tente  abandons');
for (const [key, m] of [...months.entries()].sort()) {
  const perPerson = m.people.size > 0 ? (m.success / m.people.size).toFixed(2) : '-';
  console.log(`${key}  ${String(m.people.size).padStart(9)}  ${String(m.started).padStart(7)}  ` +
    `${pct(m.five, m.started).padStart(8)}  ${pct(m.launched, m.started).padStart(7)}  ` +
    `${pct(m.success, m.started).padStart(8)}  ${perPerson.padStart(12)}  ` +
    `${pct(m.nothing, m.started).padStart(16)}  ${pct(m.abandons, m.started).padStart(8)}`);
}
console.log(`\nAvis rendus sur les soirées lancées : ${pct(verdicts, totalLaunched)} ` +
  `(${totalSuccess} réussies sur ${totalLaunched} lancées).`);

console.log('\n## Où les soirées s\'arrêtent\n');
for (const [step, n] of [...abandonSteps.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${step.padEnd(12)} ${n}`);
}

console.log('\n## Les refus et leurs raisons\n');
const totalReasons = [...reasons.values()].reduce((a, b) => a + b, 0);
for (const [reason, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${reason.padEnd(12)} ${String(n).padStart(5)}  ${pct(n, totalReasons)}`);
}

console.log('\n## La question des facettes\n');
console.log(`  posée ${facetAsked} fois`);
console.log(`  facette choisie : ${facetChosen} soirées, ${pct(facetChosenLaunched, facetChosen)} lancées`);
console.log(`  « Un peu de tout » : ${facetSkipped} soirées, ${pct(facetSkippedLaunched, facetSkipped)} lancées`);

console.log('\n## Le rang du film lancé parmi les cinq\n');
const totalRanks = [...ranks.values()].reduce((a, b) => a + b, 0);
for (const [rank, n] of [...ranks.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${rank}  ${String(n).padStart(5)}  ${pct(n, totalRanks)}`);
}

console.log('\n## L\'entrelacement des deux moteurs\n');
const p = signTest(wins.carte, wins.fiche);
console.log(`  films lancés venus de la carte : ${wins.carte}, de la fiche : ${wins.fiche} ` +
  `(test du signe : p = ${p.toFixed(3)})`);

console.log('\n## Ce que devient chaque titre vu, par moteur\n');
console.log('moteur   vus  synopsis  bande-annonce  gardé  lancé  écarté');
for (const [team, table] of Object.entries(signals)) {
  const seen = table.get('shown') ?? 0;
  const part = (sign, width) => pct(table.get(sign) ?? 0, seen).padStart(width);
  console.log(`${team.padEnd(6)} ${String(seen).padStart(5)}  ${part('synopsis', 8)}  ${part('trailer', 13)}  ` +
    `${part('later', 5)}  ${part('launch', 5)}  ${part('pass', 6)}`);
}

console.log('\n## Signaux de réglage\n');
if (totalLaunched < MIN_LAUNCHED) {
  console.log(`  ${totalLaunched} soirées lancées sur les ${MIN_LAUNCHED} qu'il faut : rien à recommander encore.`);
} else {
  if (p < 0.05) {
    const winner = wins.carte > wins.fiche ? 'carte' : 'fiche';
    console.log(`  Entrelacement : le moteur « ${winner} » gagne. Passer \`config/cinematch.engines\` ` +
      `à « ${winner} » dans Firestore met fin à l'entrelacement, sans déploiement.`);
  } else {
    console.log('  Entrelacement : aucun moteur ne se détache encore ; le garder.');
  }
  const rank1 = (ranks.get(1) ?? 0) / Math.max(1, totalRanks);
  if (rank1 > 0.6) {
    console.log(`  Le premier film fait ${pct(ranks.get(1) ?? 0, totalRanks)} des lancements : ` +
      'les quatre autres servent peu, la variété (δ) peut monter.');
  } else if (rank1 < 0.25) {
    console.log('  Le premier film fait moins d\'un lancement sur quatre : le classement ' +
      'se trompe en tête ; revoir la part du film choisi (w) et le poids de la réception (β).');
  }
  const chosenRate = facetChosenLaunched / Math.max(1, facetChosen);
  const skippedRate = facetSkippedLaunched / Math.max(1, facetSkipped);
  if (facetChosen >= 50 && facetSkipped >= 50) {
    console.log(`  Facettes : ${pct(facetChosenLaunched, facetChosen)} de soirées lancées avec une facette, ` +
      `${pct(facetSkippedLaunched, facetSkipped)} sans. ` +
      (chosenRate > skippedRate + 0.05 ? 'La question aide : garder son poids, ou le monter.' :
        chosenRate + 0.05 < skippedRate ? 'La question n\'aide pas : baisser son poids (facettes.ts).' :
          'Écart trop faible pour conclure.'));
  }
  const taste = (reasons.get('taste') ?? 0) / Math.max(1, totalReasons);
  if (taste > 0.4) {
    console.log(`  « Il ne me dit rien » fait ${pct(reasons.get('taste') ?? 0, totalReasons)} des refus : ` +
      'les cinq tombent à côté du goût ; regarder la part du goût durable.');
  }
}
