// La relecture des étiquettes des films (`consigne-relecture.md`).
//
//   node outils/relecture.mjs vocabulaire [--series]      le vocabulaire et les textes affichés
//   node outils/relecture.mjs controler rel-0001          contrôle le premier lecteur, puis
//                                                         écrit les désaccords à trancher
//   node outils/relecture.mjs controler-arbitrage rel-0001
//   node outils/relecture.mjs bilan [--series] [--lots]   où on en est, ce qui a changé
//
// Un lot `rel-NNNN` porte des films, un lot `ser-NNNN` des séries, avec leur
// propre vocabulaire et une étiquette de forme de plus.
//
// Un premier lecteur étiquette sans voir la fiche (`relecture/etiquettes/`),
// un second tranche les désaccords sans savoir d'où vient chaque proposition
// (`relecture/arbitrages/`). Montrer la fiche au lecteur et lui demander de la
// corriger ne marchait pas : 6 films corrigés sur 150, en trente secondes par
// lot de 50 (30 décembre 2026).
//
// Les fiches d'origine restent telles quelles : `bilan.mjs --assembler`
// applique le résultat par-dessus (`applyReviews`).
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readText = (...path) => readFileSync(join(root, ...path), 'utf8');
const readJson = (...path) => JSON.parse(readText(...path));
const linesOf = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);
const TYPES = {S: 'situation', P: 'personnages', L: 'lieu', E: 'epoque', A: 'ambiance', F: 'forme', T: 'theme'};
const LETTER = Object.fromEntries(Object.entries(TYPES).map(([l, t]) => [t, l]));
const KINDS = {
  films: {lots: 'relecture.json', origin: 'relecture-origine.jsonl', vocabulary: 'vocabulaire-relecture.txt', dispute: 'arb', forme: 2},
  series: {lots: 'relecture-series.json', origin: 'relecture-series-origine.jsonl', vocabulary: 'vocabulaire-relecture-series.txt', dispute: 'arbs', forme: 3},
};
const COUNTS = {situation: [1, 2], personnages: [1, 2], lieu: [1, 2], epoque: [1, 1], ambiance: [1, 2], forme: [0, 2], theme: [1, 2]};
let kind = KINDS.films;
/** Films ou séries, pour tout ce qui suit. */
function use(next) {
  kind = next;
  COUNTS.forme[1] = kind.forme;
}
const ORDER = Object.values(TYPES);
const keyOf = (x) => `${x.type}|${x.etiquette}`;
const blindFile = (lot) => join(root, 'relecture', 'etiquettes', `${lot}.txt`);
const judgeFile = (lot) => join(root, 'relecture', 'arbitrages', `${lot}.txt`);

/** Le vocabulaire par type ; les séries ont quelques étiquettes de plus. */
function vocabularyTypes() {
  const {types} = readJson('vocabulaire.json');
  if (kind === KINDS.series) for (const [t, list] of Object.entries(readJson('vocabulaire-series.json').types)) types[t].push(...list);
  return types;
}
const vocabulary = () => Object.fromEntries(Object.entries(vocabularyTypes()).map(([t, list]) => [t, new Set(list.map((e) => e.nom))]));

/** Le nombre d'étiquettes de chaque type tient dans les bornes. */
function countErrors(facettes) {
  return Object.entries(COUNTS).flatMap(([t, [min, max]]) => {
    const c = facettes.filter((x) => x.type === t).length;
    return c < min || c > max ? [`${c} étiquette(s) ${t}, attendu ${min === max ? min : `${min} à ${max}`}`] : [];
  });
}

/** Le lot du premier lecteur : `{sheets: Map(id → facettes), errors}`. */
function readBlind(lot, allowed) {
  const sheets = new Map(); const errors = [];
  for (const line of linesOf(readFileSync(blindFile(lot.lot), 'utf8'))) {
    const [id, ...parts] = line.split('|').map((p) => p.trim());
    const facettes = []; const err = (m) => errors.push(`${id} : ${m}`);
    for (const p of parts) {
      const at = p.indexOf('='); const type = TYPES[p[0]];
      if (!type || p[1] !== ' ' || at < 0) { err(`morceau illisible « ${p} »`); continue; }
      const x = {type, etiquette: p.slice(2, at).trim(), formule: p.slice(at + 1).trim()};
      if (!allowed[type].has(x.etiquette)) {
        const other = ORDER.find((t) => allowed[t].has(x.etiquette));
        err(`« ${x.etiquette} » absente de la liste ${type}${other ? ` (elle est dans ${LETTER[other]})` : ''}`);
      }
      if (facettes.some((y) => keyOf(y) === keyOf(x))) err(`« ${x.etiquette} » en double`);
      const words = x.formule.split(/\s+/).filter(Boolean).length;
      if (words < 2 || words > 8) err(`formule de ${words} mots pour « ${x.etiquette} »`);
      if (/[—–]/.test(x.formule)) err(`tiret long dans « ${x.formule} »`);
      facettes.push(x);
    }
    countErrors(facettes).forEach(err);
    if (sheets.has(Number(id))) err('film en double');
    sheets.set(Number(id), facettes);
  }
  for (const id of lot.films) if (!sheets.has(id)) errors.push(`${id} : ligne absente`);
  for (const id of sheets.keys()) if (!lot.films.includes(id)) errors.push(`${id} n'est pas dans ce lot`);
  return {sheets, errors};
}

/**
 * Ce qui est acquis, et ce qui se discute, dans un ordre qui ne dit pas d'où
 * vient chaque étiquette (il ne dépend que du film et de l'étiquette).
 */
function dispute(fiche, blind) {
  const mine = new Set(fiche.facettes.map(keyOf)); const theirs = new Set(blind.map(keyOf));
  const settled = fiche.facettes.filter((x) => theirs.has(keyOf(x)));
  const hash = (text) => { let h = 7; for (const c of text) h = (h * 31 + c.codePointAt(0)) % 1000003; return h; };
  const open = [...fiche.facettes.filter((x) => !theirs.has(keyOf(x))), ...blind.filter((x) => !mine.has(keyOf(x)))]
      .sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || hash(fiche.id + keyOf(a)) - hash(fiche.id + keyOf(b)));
  return {settled, open};
}

/** Les désaccords d'un lot, à donner au second lecteur. */
function writeDispute(lot, originals, sheets) {
  const contexts = new Map(readText('contexte', `${lot.lot}.txt`).split('\n\n').map((b) => [Number(b.match(/^\s*#(\d+)/)?.[1]), b.trim()]));
  const name = (x) => `${LETTER[x.type]} ${x.etiquette}`;
  const blocks = lot.films.flatMap((id) => {
    const {settled, open} = dispute(originals.get(id), sheets.get(id));
    if (open.length === 0) return [];
    return [[contexts.get(id), `ACQUIS ${settled.map(name).join(' | ') || 'rien'}`,
      `DISCUTÉ ${open.map((x, i) => `${i + 1}. ${name(x)} (${x.formule})`).join(' | ')}`].join('\n')];
  });
  writeFileSync(join(root, 'contexte', `${kind.dispute}-${lot.lot.slice(4)}.txt`), blocks.join('\n\n') + '\n');
  return blocks.length;
}

/**
 * Un feuilleton sentimental court « sur de très nombreux épisodes », et les
 * relecteurs l'avaient mis à des mini-séries (The Buccaneers) : Downton Abbey
 * menait à Good Doctor. Il ne s'ajoute qu'à partir de 60 épisodes.
 */
let episodes = null;
function tooShort(id, x) {
  if (kind !== KINDS.series || x.etiquette !== 'feuilleton sentimental') return false;
  episodes ??= readJson('lots', kind.lots).episodes;
  return (episodes[id] ?? 0) < 60;
}

/**
 * La fiche après arbitrage. Une étiquette d'origine ne part que si elle est
 * fausse ; une nouvelle n'entre que si elle est essentielle et s'il reste de
 * la place. Plus libre, l'arbitre échangeait des étiquettes vraies contre des
 * voisines (Taken perdait « justice personnelle », Mad Max 2 « fin du
 * monde »), sans gain au banc (2 000 films, 30 décembre 2026).
 */
function settle(fiche, blind, {plus, wrong}) {
  const {settled, open} = dispute(fiche, blind);
  const mine = new Set(fiche.facettes.map(keyOf)); const isMine = (x) => mine.has(keyOf(x));
  const essential = plus.map((n) => open[n - 1]).filter((x) => isMine(x) || !tooShort(fiche.id, x)); const mistaken = new Set(wrong.map((n) => open[n - 1]));
  // Les fausses ne servent qu'à ne pas laisser un type vide.
  const kept = fiche.facettes.filter((x) => open.includes(x) && !essential.includes(x));
  return ORDER.flatMap((t) => {
    const of = (list) => list.filter((x) => x.type === t);
    const out = [...of(settled), ...of(essential).filter(isMine), ...of(kept).filter((x) => !mistaken.has(x)),
      ...of(essential).filter((x) => !isMine(x))].slice(0, COUNTS[t][1]);
    if (out.length >= COUNTS[t][0]) return out;
    // Rien de juste : une proposition vraie du premier lecteur, sinon l'ancienne.
    return [...of(open).filter((x) => !isMine(x) && !mistaken.has(x)), ...of(kept)].slice(0, COUNTS[t][0]);
  });
}

/** Les fiches d'un lot après arbitrage : `{sheets: Map(id → {facettes, reason}), errors}`. */
function readJudged(lot, originals, blind) {
  const errors = [];
  const verdicts = new Map(linesOf(readFileSync(judgeFile(lot.lot), 'utf8')).map((line) => {
    const [id, ...parts] = line.split('|').map((p) => p.trim()); const groups = {}; let reason = '';
    for (const p of parts) {
      const m = p.match(/^([+~x])((?:[\s,]+\d+)*)$/);
      if (m) groups[m[1]] = m[2].split(/[\s,]+/).filter(Boolean).map(Number); else reason = p;
    }
    return [Number(id), {plus: groups['+'] ?? [], fine: groups['~'] ?? [], wrong: groups.x ?? [], reason}];
  }));
  const sheets = new Map();
  for (const id of lot.films) {
    const fiche = originals.get(id); const {settled, open} = dispute(fiche, blind.get(id));
    if (open.length === 0) { sheets.set(id, {facettes: settled, reason: null}); verdicts.delete(id); continue; }
    const verdict = verdicts.get(id);
    if (!verdict) { errors.push(`${id} : ligne absente`); continue; }
    verdicts.delete(id);
    const all = [...verdict.plus, ...verdict.fine, ...verdict.wrong].sort((a, b) => a - b);
    if (all.join(' ') !== open.map((_, i) => i + 1).join(' ')) errors.push(`${id} : chaque numéro de 1 à ${open.length} doit être classé une fois, reçu « ${all.join(' ')} »`);
    else {
      const facettes = settle(fiche, blind.get(id), verdict);
      for (const e of countErrors(facettes)) errors.push(`${id} : ${e}`);
      sheets.set(id, {facettes, reason: verdict.reason});
    }
  }
  for (const id of verdicts.keys()) errors.push(`${id} n'est pas à trancher dans ce lot`);
  return {sheets, errors};
}

/** Un lot relu en entier et sans erreur, ou ce qui lui manque. */
function readLot(lot, originals, allowed) {
  if (!existsSync(blindFile(lot.lot))) return {state: 'à étiqueter'};
  const blind = readBlind(lot, allowed);
  if (blind.errors.length) return {state: 'en erreur', errors: blind.errors};
  if (!existsSync(judgeFile(lot.lot))) return {state: 'à trancher', blind: blind.sheets};
  const judged = readJudged(lot, originals, blind.sheets);
  return judged.errors.length ? {state: 'en erreur', errors: judged.errors} : {state: 'relu', blind: blind.sheets, sheets: judged.sheets};
}

/** Ce qu'un film perd et gagne. */
function changesOf(before, after) {
  const a = new Set(before.map(keyOf)); const b = new Set(after.map(keyOf));
  return {removed: [...a].filter((k) => !b.has(k)), added: [...b].filter((k) => !a.has(k))};
}

/** Applique toutes les relectures finies à une carte `id → fiche`, de films ou de séries. */
export function applyReviews(latest, name = 'films') {
  use(KINDS[name]);
  if (!existsSync(join(root, 'lots', kind.lots))) return {reviewed: 0, changed: 0};
  const allowed = vocabulary(); let reviewed = 0; let changed = 0;
  for (const lot of readJson('lots', kind.lots).lots) {
    // Un film refiché après la relecture garde sa nouvelle fiche.
    const {state, sheets, errors} = readLot(lot, latest, allowed);
    if (state === 'en erreur') console.log(`${lot.lot} écarté : ${errors.length} erreur(s), ${errors[0]}`);
    if (state !== 'relu') continue;
    for (const [id, {facettes}] of sheets) {
      const fiche = latest.get(id); const {removed, added} = changesOf(fiche.facettes, facettes);
      reviewed++;
      if (removed.length + added.length > 0) changed++;
      // La place d'une étiquette compte à l'écran (la principale d'abord) :
      // celles de la fiche gardent la leur, les nouvelles suivent.
      const rank = new Map(fiche.facettes.map((x, i) => [keyOf(x), i]));
      latest.set(id, {...fiche,
        facettes: [...facettes].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type) || (rank.get(keyOf(a)) ?? 99) - (rank.get(keyOf(b)) ?? 99)),
        _: {...fiche._, relecture: {lot: lot.lot, modele: 'claude-sonnet-5-6', corrigee: removed.length + added.length > 0}}});
    }
  }
  return {reviewed, changed};
}

/** Les fiches telles qu'elles étaient avant la relecture. */
function originalsOf() {
  return new Map(linesOf(readText('contexte', kind.origin)).map((l) => { const f = JSON.parse(l); return [f.id, f]; }));
}

function report(name, errors) {
  if (errors.length === 0) return;
  console.log(`${name} : ${errors.length} erreur(s)\n  ${errors.slice(0, 60).join('\n  ')}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [, , command, name] = process.argv;
  use(name?.startsWith('ser-') || process.argv.includes('--series') ? KINDS.series : KINDS.films);
  const lots = existsSync(join(root, 'lots', kind.lots)) ? readJson('lots', kind.lots).lots : [];
  const lot = lots.find((l) => l.lot === name);
  if (command === 'vocabulaire') {
    const {facetText} = await import(join(root, '..', 'functions', 'lib', 'cinematch', 'facet-labels.js'));
    const types = vocabularyTypes();
    writeFileSync(join(root, 'contexte', kind.vocabulary), Object.entries(TYPES).map(([letter, type]) =>
      `## ${letter} (${type})\n` + types[type].map((e) => {
        const shown = facetText(`${type}|${e.nom}`)?.fr;
        return `${e.nom} : ${e.definition}${shown && shown.toLowerCase() !== e.nom ? ` « ${shown} »` : ''}`;
      }).join('\n')).join('\n\n') + '\n');
  } else if (command === 'controler' && lot && existsSync(blindFile(name))) {
    const {sheets, errors} = readBlind(lot, vocabulary());
    report(name, errors);
    console.log(`${name} validé : ${sheets.size} films, ${writeDispute(lot, originalsOf(), sheets)} à trancher`);
  } else if (command === 'controler-arbitrage' && lot && existsSync(judgeFile(name))) {
    const originals = originalsOf(); const read = readLot(lot, originals, vocabulary());
    report(name, read.errors ?? []);
    const changed = [...read.sheets].filter(([id, s]) => { const c = changesOf(originals.get(id).facettes, s.facettes); return c.added.length + c.removed.length > 0; });
    console.log(`${name} arbitré : ${read.sheets.size} films, ${changed.length} corrigés`);
  } else if (command === 'bilan') {
    const originals = originalsOf(); const allowed = vocabulary();
    const states = {}; const out = {}; const into = {}; let films = 0; let touched = 0; let removed = 0; let added = 0; let shared = 0; let total = 0; let unknown = 0;
    for (const l of lots) {
      const read = readLot(l, originals, allowed);
      (states[read.state] ??= []).push(l.lot);
      if (read.state !== 'relu') continue;
      let here = 0;
      for (const [id, {facettes}] of read.sheets) {
        const before = originals.get(id).facettes; const c = changesOf(before, facettes); const blind = new Set(read.blind.get(id).map(keyOf));
        films++; total += before.length; shared += before.filter((x) => blind.has(keyOf(x))).length;
        if (c.removed.length + c.added.length > 0) { touched++; here++; }
        removed += c.removed.length; added += c.added.length; unknown += Number(originals.get(id).connu === 1);
        for (const k of c.removed) out[k] = (out[k] ?? 0) + 1;
        for (const k of c.added) into[k] = (into[k] ?? 0) + 1;
      }
      if (process.argv.includes('--lots')) console.log(`${l.lot} ${here}/${read.sheets.size}`);
    }
    for (const [state, list] of Object.entries(states)) console.log(`${state} : ${list.length} lots (${list.slice(0, 40).map((n) => n.slice(4)).join(' ')}${list.length > 40 ? ' …' : ''})`);
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, n]) => `${k} ${n}`).join(', ');
    console.log(`${films} films relus, ${touched} corrigés · ${(100 * shared / (total || 1)).toFixed(0)} % des étiquettes retrouvées à l'aveugle · ${removed} retirées, ${added} ajoutées sur ${total}`);
    console.log(`retirées : ${top(out)}\najoutées : ${top(into)}`);
  } else {
    console.error('Usage : node outils/relecture.mjs vocabulaire | controler rel-0001 | controler-arbitrage rel-0001 | bilan [--lots] (lot ou fichier introuvable ?)');
    process.exit(2);
  }
}
