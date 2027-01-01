// Où vivent les données du banc, et quel serveur on mesure.
'use strict';
const {mkdirSync} = require('node:fs');
const {homedir} = require('node:os');
const {join, resolve} = require('node:path');

/** Le code mesuré : celui du dépôt, ou une autre version compilée. */
exports.LIB = resolve(process.env.SIM_LIB ?? join(__dirname, '../../lib'));
/** La carte, les fiches TMDB et les résultats : trop lourds pour le dépôt. */
exports.DATA = process.env.SIM_DATA ?? join(homedir(), '.cache/cinechill-simulation');
for (const dir of ['out', 'judge', 'extra/movie', 'extra/tv']) {
  mkdirSync(join(exports.DATA, dir), {recursive: true});
}
// Les scripts lisent et écrivent `out/` et `judge/` en chemins relatifs.
process.chdir(exports.DATA);
