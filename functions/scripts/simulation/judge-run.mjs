import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {readdirSync, readFileSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';

const require = createRequire(import.meta.url);
require('./paths.cjs');
const system = `Tu es un cinéphile et sériephile exigeant. On te montre des demandes de conseil : un titre de départ que la personne aime, parfois ce qu'elle veut y retrouver, et une liste de propositions venues de sources différentes, mélangées. Juge chaque proposition d'après ta connaissance réelle des œuvres (histoire, ton, sujet, public), jamais d'après l'ordre.
Note de 0 à 3 : 3 = excellent conseil, tu le donnerais toi-même ; 2 = bon conseil, le lien avec la demande est clair ; 1 = lien faible, la personne serait tiède ; 0 = hors sujet ou à contresens. Écris ? si tu ne connais pas l'œuvre. Quand la personne dit ce qu'elle veut retrouver, la note tient compte du titre de départ ET de cette envie. N'abaisse pas la note parce que le titre est moins connu ou moins bon que celui de départ.
Puis, seulement si une envie est donnée, une lettre par envie, dans l'ordre : o = l'œuvre la porte vraiment, n = non, ? = tu ne sais pas.
Réponse : une ligne par proposition, rien d'autre, au format numéro|lettre|note|envies. Exemple : 3|b|2|on`;
const tag = process.argv[2];
const q = readdirSync('judge').filter(
  (f) =>
    f.startsWith(tag) && f.endsWith('.json') && !existsSync('judge/' + f.replace('.json', '.txt')),
);
let cost = 0;
const models = new Set();
const ask = (p) =>
  new Promise((d) => {
    const c = spawn(
      'claude',
      [
        '-p',
        '--model',
        'claude-opus-5-6',
        '--tools',
        '',
        '--system-prompt',
        system,
        '--setting-sources',
        '',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-session-persistence',
        '--output-format',
        'json',
      ],
      {cwd: tmpdir()},
    );
    let o = '';
    c.stdout.on('data', (x) => (o += x));
    c.stderr.on('data', (x) => (o += x));
    c.on('close', () => {
      try {
        d(JSON.parse(o));
      } catch {
        d({is_error: true, result: o.slice(0, 300)});
      }
    });
    c.stdin.end(p);
  });
await Promise.all(
  Array.from({length: 8}, async () => {
    while (q.length) {
      const f = q.shift();
      const j = JSON.parse(readFileSync('judge/' + f, 'utf8'));
      const want = j.part.reduce((n, e) => n + e.items.length, 0);
      for (let a = 0; a < 2; a++) {
        const r = await ask(j.txt);
        if (r.is_error) {
          console.log(f, String(r.result).slice(0, 200));
          continue;
        }
        Object.keys(r.modelUsage ?? {}).forEach((m) => models.add(m));
        const L = r.result
          .split('\n')
          .map((x) => x.trim())
          .filter((x) => /^\d+\|[a-p]\|[0-3?]/.test(x));
        if (L.length >= want * 0.98) {
          writeFileSync('judge/' + f.replace('.json', '.txt'), L.join('\n'));
          break;
        }
        console.log(f, 'incomplet', L.length, want);
      }
    }
  }),
);
console.log('jugé', [...models].join());
