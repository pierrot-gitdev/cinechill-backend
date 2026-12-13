// Les mots-clés de TMDB qui disent un pays, une région ou une ville.
//
// Ils ne rapprochent pas deux histoires : la carte et « Un film comme… » les
// ignorent. La liste des noms est écrite à la main ; un mot-clé de la forme
// « ville, pays » en est aussi. On relève leurs identifiants dans les fiches
// TMDB du cache de `build-local.mjs`, et on les écrit dans
// `src/carte/places.ts`.
//
// Depuis `functions/`, après `build-local.mjs` :
//   node scripts/carte/places.mjs [--names]

import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const PLACES = new Set(`
usa, united states, france, england, uk, united kingdom, great britain,
britain, scotland, ireland, northern ireland, wales, italy, spain, germany,
west germany, east germany, east berlin, japan, china, hong kong, taiwan,
korea, south korea, north korea, india, pakistan, bangladesh, afghanistan,
iran, iraq, israel, palestine, lebanon, syria, turkey, egypt, morocco,
algeria, tunisia, libya, senegal, nigeria, kenya, south africa, africa,
rwanda, congo, ethiopia, somalia, uganda, australia, new zealand, canada,
quebec, mexico, cuba, brazil, argentina, chile, colombia, peru, bolivia,
venezuela, uruguay, puerto rico, haiti, jamaica, russia, soviet union,
ukraine, poland, czech republic, czechoslovakia, slovakia, hungary, romania,
bulgaria, serbia, yugoslavia, croatia, bosnia, kosovo, albania, greece,
austria, switzerland, belgium, netherlands, holland, denmark, sweden,
norway, finland, iceland, portugal, thailand, vietnam, cambodia, laos,
philippines, indonesia, malaysia, singapore, nepal, tibet, mongolia, europe,
eastern europe, asia, south america, latin america, central america, middle
east, scandinavia, california, texas, florida, new jersey, alabama,
louisiana, mississippi, georgia, virginia, west virginia, kentucky,
tennessee, ohio, michigan, minnesota, wisconsin, iowa, nebraska, kansas,
oklahoma, arkansas, missouri, montana, wyoming, colorado, utah, nevada,
arizona, new mexico, idaho, oregon, washington d.c., alaska, hawaii, maine,
vermont, new hampshire, massachusetts, connecticut, rhode island, maryland,
delaware, pennsylvania, illinois, indiana, north carolina, south carolina,
north dakota, south dakota, new york city, new york state, new york, los
angeles, london, paris, rome, berlin, tokyo, brooklyn, manhattan, chicago,
san francisco, las vegas, boston, hollywood, beverly hills, marseille,
provence, brittany, normandy, corsica, lyon, bordeaux, french riviera,
sicily, venice, naples, tuscany, florence, milan, madrid, barcelona, lisbon,
amsterdam, brussels, vienna, prague, budapest, warsaw, moscow, st.
petersburg, istanbul, athens, cairo, jerusalem, tel aviv, beirut, baghdad,
mumbai (bombay), delhi, calcutta, shanghai, beijing, seoul, busan, bangkok,
saigon, sydney, melbourne, toronto, montreal, vancouver, miami, detroit,
philadelphia, seattle, dallas, houston, new orleans, bronx, harlem, queens
`.trim().split(/,\s+/));

/** « lyon, france », mais pas « based on a novel, play or song ». */
const isCityAndCountry = (name) => /^[^,]{3,30}, [^,]{3,30}$/.test(name) &&
  !/^based on|\bor\b|\band\b/.test(name);

const cache = join(homedir(), '.cache', 'cinechill-carte', 'movie');
const found = new Map();
for (const file of readdirSync(cache)) {
  const detail = JSON.parse(readFileSync(join(cache, file), 'utf8'));
  for (const {id, name} of detail.keywords?.keywords ?? []) {
    const lower = name.toLowerCase();
    if (PLACES.has(lower) || isCityAndCountry(lower)) found.set(id, lower);
  }
}
const ids = [...found.keys()].sort((a, b) => a - b);
if (process.argv.includes('--names')) {
  console.log(ids.map((id) => `${id} ${found.get(id)}`).join('\n'));
}
const lines = [];
for (const id of ids) {
  const last = lines[lines.length - 1];
  if (last !== undefined && last.length + String(id).length + 2 < 78) {
    lines[lines.length - 1] = `${last} ${id},`;
  } else {
    lines.push(`  ${id},`);
  }
}
writeFileSync(new URL('../../src/carte/places.ts', import.meta.url), `/**
 * Les mots-clés de TMDB qui disent un pays, une région ou une ville : deux
 * films ne se ressemblent pas parce qu'ils se passent au même endroit. Écrit
 * par \`scripts/carte/places.mjs\`, jamais à la main.
 */
export const PLACE_KEYWORDS: ReadonlySet<number> = new Set([
${lines.join('\n')}
]);
`);
console.log(`${ids.length} mots-clés de lieu`);
