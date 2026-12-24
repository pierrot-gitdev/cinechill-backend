// Envoie les relevés quotidiens au tableau de bord claude.ai de Pierre :
// https://claude.ai/artifact/HL1a4rKsfktEJmdJzWUYc3
//
//   npm run kpi:matin                            installe l'envoi de chaque matin
//   npm run kpi:matin -- --retirer               le retire
//   node scripts/kpi-tableau.mjs                 envoie tout de suite
//   node scripts/kpi-tableau.mjs --tout          renvoie aussi les jours déjà envoyés
//
// macOS lance ce script toutes les heures. Il ne fait rien avant 6 h, ni quand
// la veille est déjà envoyée. Si le Mac était éteint, les jours manquants
// partent au réveil suivant.
//
// Il lit seulement `metrics/{jour}` : des totaux, aucune donnée d'une personne.
// L'écriture passe par Claude Code, seul à avoir accès au tableau. Un jour est
// noté comme envoyé si la ligne écrite est exactement celle préparée ici.
//
// Identifiants : `gcloud auth application-default login`, une fois.

import {execFileSync, spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

const PAGE = 'https://claude.ai/artifact/HL1a4rKsfktEJmdJzWUYc3';
const SLUG = '8439b397-a519-416e-92b7-22e4061b1334';
const ROWS = process.env.KPI_ROWS || 'data/team/days';
const LABEL = 'com.cinechill.kpi';
const FIRST_HOUR = 6;
const BATCH = 15;
const TOOLS = ['mcp__claude-artifacts__db_write', 'ArtifactData'];

const script = fileURLToPath(import.meta.url);
// Claude Code s'ouvre dans le dépôt de l'app, où Pierre l'a déjà autorisé.
const APP = join(homedir(), 'Cinechill_iOS');
const home = process.env.KPI_HOME || join(homedir(), '.config', 'cinechill-kpi');
const sentFile = join(home, 'envoyes.json');
const alertFile = join(home, 'alerte.txt');
const args = process.argv.slice(2);

/** Le jour et l'heure à Paris. */
function parisNow() {
  const now = new Date();
  const day = now.toLocaleDateString('en-CA', {timeZone: 'Europe/Paris'});
  const hour = Number(now.toLocaleString('en-GB',
      {timeZone: 'Europe/Paris', hour: '2-digit', hour12: false}));
  const before = new Date(`${day}T12:00:00Z`);
  before.setUTCDate(before.getUTCDate() - 1);
  return {day, hour, yesterday: before.toISOString().slice(0, 10)};
}

function agent(remove) {
  const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const domain = `gui/${process.getuid()}`;
  spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`]);
  if (remove) {
    rmSync(plist, {force: true});
    console.log('Envoi du matin retiré.');
    return;
  }
  const log = join(home, 'journal.log');
  const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(process.execPath)}</string><string>${xml(script)}</string><string>--auto</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>3600</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`);
  execFileSync('launchctl', ['bootstrap', domain, plist], {stdio: 'inherit'});
  console.log(`Envoi du matin installé. Journal : ${log}`);
}

/** Une journée de `metrics`, à plat, comme le tableau la lit. */
function rowOf(m) {
  const c = m.counts;
  return {
    accounts: m.accounts, new_accounts: m.newAccounts,
    active_day: m.activeDay, active_7: m.active7, active_30: m.active30,
    gallery_mean: m.galleryFilms.mean, gallery_median: m.galleryFilms.median,
    gallery_seasons_mean: m.gallerySeasons.mean,
    watchlist_mean: m.watchlistFilms.mean, watchlist_median: m.watchlistFilms.median,
    watchlist_seasons_mean: m.watchlistSeasons.mean,
    empty_galleries: m.emptyGalleries, cinematch_open: m.cinematchOpen,
    visits: c.visits, evenings: c.evenings, daily_opens: c.dailyOpens,
    picks: c.picks, replaces: c.replaces, daily_runs: c.dailyRuns, served: c.served,
    launches: c.launches, daily_launches: c.dailyLaunches,
    nothing: c.nothing, abandons: c.abandons, successes: c.successes, swipes: c.swipes,
    // Null, et non zéro : une journée d'avant ces compteurs ne sait rien.
    laters: c.laters ?? null, wins: c.wins ?? null, shown_films: c.shownFilms ?? null,
    synopses: c.synopses ?? null, trailers: c.trailers ?? null, passes: c.passes ?? null,
    d1_created: m.retention.d1.created, d1_back: m.retention.d1.back,
    d7_created: m.retention.d7.created, d7_back: m.retention.d7.back,
    d30_created: m.retention.d30.created, d30_back: m.retention.d30.back,
  };
}

async function readMetrics() {
  const require = createRequire(import.meta.url);
  const {initializeApp, applicationDefault} = require('firebase-admin/app');
  const {getFirestore} = require('firebase-admin/firestore');
  const projectId = process.env.GCLOUD_PROJECT || 'cinechill-a762b';
  initializeApp(process.env.FIRESTORE_EMULATOR_HOST ?
    {projectId} : {projectId, credential: applicationDefault()});
  const snap = await getFirestore().collection('metrics').get();
  return snap.docs.map((doc) => ({day: doc.id, row: rowOf(doc.data())}))
      .sort((a, b) => a.day.localeCompare(b.day));
}

/** Les écritures réussies d'une session Claude, d'après son journal. */
function writesOf(session) {
  const projects = join(homedir(), '.claude', 'projects');
  const file = readdirSync(projects).map((dir) => join(projects, dir, `${session}.jsonl`))
      .find((path) => existsSync(path));
  const calls = new Map();
  const writes = [];
  for (const line of file ? readFileSync(file, 'utf8').split('\n') : []) {
    let content;
    try {
      content = JSON.parse(line).message?.content;
    } catch {
      continue;
    }
    for (const part of Array.isArray(content) ? content : []) {
      if (part.type === 'tool_use' && TOOLS.includes(part.name)) calls.set(part.id, part.input);
      if (part.type !== 'tool_result' || part.is_error || !calls.has(part.tool_use_id)) continue;
      // Les deux outils nomment différemment la même liste et le même chemin.
      const input = calls.get(part.tool_use_id);
      const list = input.ops ?? input.writes ?? [];
      for (const op of typeof list === 'string' ? JSON.parse(list) : list) {
        writes.push({path: op.path ?? `${op.collection}/${op.doc_id}`, data: op.data});
      }
    }
  }
  return writes;
}

/**
 * Fait écrire les lignes par Claude, et rend les jours vraiment écrits.
 *
 * Sans fenêtre (`claude -p`), Claude Code n'a pas les outils des artifacts.
 * L'envoi ouvre donc le Terminal, comme pour le tableau Footbar, et ferme la
 * session Claude dès que les lignes sont écrites.
 */
async function send(batch) {
  const ops = batch.map(({day, row}) => ({op: 'set', path: `${ROWS}/${day}`, data: row}));
  const session = randomUUID();
  const promptFile = join(home, 'consigne.md');
  const command = join(home, 'envoi.command');
  writeFileSync(promptFile, `Copie des lignes dans la base de l'artifact claude.ai ${PAGE} (slug ${SLUG}). Ne fais rien d'autre.

1. Écris exactement ces documents, en un seul appel et sans changer un seul nombre, avec ${TOOLS[0]} (champ ops), ou avec ArtifactData (action batch) si c'est l'outil présent :
${JSON.stringify(ops)}
2. Si l'appel est refusé parce que des documents existent déjà, lis chacun des documents de la liste, puis renvoie les mêmes écritures avec la version de ceux qui existent.
3. Réponds « fait », ou l'erreur en une ligne.
`);
  const quote = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
  const local = join(homedir(), '.local', 'bin', 'claude');
  writeFileSync(command, `#!/bin/zsh
# Écrit par kpi-tableau.mjs à chaque envoi.
cd ${quote(APP)}
exec ${quote(existsSync(local) ? local : 'claude')} --model opus --session-id ${session} \\
  --allowedTools ${quote([...TOOLS, 'mcp__claude-artifacts__db_get'].join(','))} \\
  -- "$(cat ${quote(promptFile)})"
`);
  chmodSync(command, 0o755);
  execFileSync('open', ['-g', '-a', 'Terminal', command]);

  let written = [];
  for (let waited = 0; waited < 300 && written.length < batch.length; waited += 3) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const writes = writesOf(session);
    written = batch.filter(({day, row}) => writes.some((w) =>
      w.path === `${ROWS}/${day}` && isDeepStrictEqual(w.data, row))).map(({day}) => day);
  }
  // Le numéro de session est unique : seule la fenêtre ouverte ici est visée.
  if (written.length === batch.length) spawnSync('pkill', ['-f', `session-id ${session}`]);
  else console.error(`Claude a écrit ${written.length} jour(s) sur ${batch.length}. Session ${session}.`);
  return written;
}

async function main(now) {
  const sent = new Set(existsSync(sentFile) ? JSON.parse(readFileSync(sentFile, 'utf8')) : []);
  if (args.includes('--auto') && (now.hour < FIRST_HOUR || sent.has(now.yesterday))) return;
  const todo = (await readMetrics()).filter(({day}) => args.includes('--tout') || !sent.has(day));
  if (todo.length === 0) {
    console.log(`${now.day} ${now.hour} h : aucun nouveau relevé.`);
    return;
  }
  for (let i = 0; i < todo.length; i += BATCH) {
    const batch = todo.slice(i, i + BATCH);
    const written = await send(batch);
    written.forEach((day) => sent.add(day));
    writeFileSync(sentFile, JSON.stringify([...sent].sort()));
    if (written.length < batch.length) throw new Error('Envoi incomplet, nouvel essai dans une heure.');
    console.log(`Envoyé : ${written.sort().join(', ')}`);
  }
}

mkdirSync(home, {recursive: true});
if (args.includes('--installer') || args.includes('--retirer')) {
  agent(args.includes('--retirer'));
} else {
  const now = parisNow();
  try {
    await main(now);
  } catch (error) {
    console.error(`${now.day} ${now.hour} h :`, error.message);
    process.exitCode = 1;
    // Une seule notification par jour, même si chaque heure échoue.
    const told = existsSync(alertFile) && readFileSync(alertFile, 'utf8') === now.day;
    if (args.includes('--auto') && !told) {
      writeFileSync(alertFile, now.day);
      spawnSync('osascript', ['-e', 'display notification ' +
        '"Les chiffres du matin ne sont pas partis. Nouvel essai dans une heure." with title "Cinechill"']);
    }
  }
}
