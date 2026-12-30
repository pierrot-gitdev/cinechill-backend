// La file de la relecture : un appel neuf à Sonnet 5.6 par lot et par étape,
// pour que le dernier film ait la même attention que le premier.
//
//   node outils/relire.mjs [--series] [--de 1] [--a 357] [--files 6]
//
// Chaque lot est étiqueté à l'aveugle, contrôlé, puis arbitré par un second
// appel. Un lot refusé par le contrôle repart une fois avec ses erreurs. La
// file reprend où elle en était : un lot déjà rendu ne se refait pas. Elle
// s'arrête seule quand l'abonnement est à sa limite.
import {spawn, spawnSync} from 'node:child_process';
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, value) => { const at = process.argv.indexOf(name); return at > 0 ? Number(process.argv[at + 1]) : value; };
const series = process.argv.includes('--series');
const guide = readFileSync(join(root, 'consigne-relecture.md'), 'utf8') +
  (series ? `\n\n${readFileSync(join(root, 'consigne-relecture-series.md'), 'utf8')}` : '');
const vocabulary = readFileSync(join(root, 'contexte', `vocabulaire-relecture${series ? '-series' : ''}.txt`), 'utf8');
const {lots} = JSON.parse(readFileSync(join(root, 'lots', `relecture${series ? '-series' : ''}.json`), 'utf8'));
// Le même début pour tous les appels : il se lit en cache.
const system = `${guide}\n\n# Le vocabulaire\n\n${vocabulary}\n\n# Ta réponse\n\nTu n'as aucun outil : le lot est dans le message, et ta réponse est le contenu du fichier à rendre, sans une ligne de plus, sans bloc de code. Le contrôle se fait après toi.`;
const STEPS = [
  {dir: 'etiquettes', check: 'controler', input: series ? 'ser' : 'rel', role: 'PREMIER LECTEUR : étiquette ce lot'},
  {dir: 'arbitrages', check: 'controler-arbitrage', input: series ? 'arbs' : 'arb', role: 'SECOND LECTEUR : tranche ce lot'},
];
let stopped = null; const usage = {in: 0, cached: 0, out: 0}; const models = new Set();

function ask(prompt) {
  return new Promise((done) => {
    // Hors du dépôt : ni CLAUDE.md, ni réglages, ni serveurs du projet.
    const p = spawn('claude', ['-p', '--model', 'claude-sonnet-5-6', '--tools', '', '--system-prompt', system, '--setting-sources', '',
      '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json'], {cwd: tmpdir()});
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', () => {
      try { done(JSON.parse(out)); } catch { done({is_error: true, result: (out + err).slice(0, 300)}); }
    });
    p.stdin.end(prompt);
  });
}

async function step(lot, {dir, check, input, role}) {
  const file = join(root, 'relecture', dir, `${lot}.txt`);
  const control = () => spawnSync('node', [join(root, 'outils', 'relecture.mjs'), check, lot], {encoding: 'utf8'});
  if (existsSync(file) && control().status === 0) return true;
  const text = readFileSync(join(root, 'contexte', `${input}-${lot.slice(4)}.txt`), 'utf8');
  let extra = '';
  for (let attempt = 0; attempt < 3 && !stopped; attempt++) {
    const answer = await ask(`Tu es le ${role}, ${lot}.${extra}\n\n${text}`);
    if (answer.is_error) {
      // Le réseau coupé ou le service débordé ne comptent pas comme un essai :
      // une coupure avait vidé la file en quelques minutes (30 décembre 2026).
      if (/ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|network|internet|socket|overloaded|\b(500|502|503|529)\b/i.test(answer.result ?? '')) {
        attempt--;
        await new Promise((r) => setTimeout(r, 60000));
        continue;
      }
      if (/limit|quota|resets/i.test(answer.result ?? '')) stopped = answer.result;
      else console.log(`${lot} ${dir} : appel en échec, ${String(answer.result).slice(0, 200)}`);
      continue;
    }
    Object.keys(answer.modelUsage ?? {}).forEach((m) => models.add(m));
    usage.in += answer.usage?.input_tokens ?? 0; usage.out += answer.usage?.output_tokens ?? 0;
    usage.cached += (answer.usage?.cache_read_input_tokens ?? 0);
    const lines = answer.result.split('\n').map((l) => l.trim()).filter((l) => /^\d+\|/.test(l));
    writeFileSync(file, lines.join('\n') + '\n');
    const result = control();
    if (result.status === 0) { console.log(result.stdout.trim()); return true; }
    extra = `\n\nTa réponse précédente a des erreurs. Rends le fichier entier, corrigé.\n${result.stdout}\n\nTa réponse précédente :\n${lines.join('\n')}`;
    if (attempt === 2) { console.log(`${lot} ${dir} : refusé trois fois\n${result.stdout.slice(0, 600)}`); unlinkSync(file); }
  }
  return false;
}

const queue = [];
for (const {lot} of lots.slice(arg('--de', 1) - 1, arg('--a', lots.length))) queue.push(lot);
await Promise.all(Array.from({length: arg('--files', 6)}, async () => {
  while (queue.length && !stopped) {
    const lot = queue.shift();
    for (const s of STEPS) if (!await step(lot, s)) break;
  }
}));
console.log(`jetons : ${usage.in} lus, ${usage.cached} en cache, ${usage.out} écrits · ${[...models].join(', ')}`);
if (stopped) console.log(`arrêt : ${stopped}`);
