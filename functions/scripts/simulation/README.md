# Banc d'essai de CinéMatch

Fait passer des milliers de soirées dans le vrai code du serveur (`lib/`, compilé), avec une fausse base en mémoire et un faux TMDB. Aucune donnée d'utilisateur, aucune écriture en production.

Première mesure : 1er janvier 2027, 279 000 propositions. Ses résultats sont gardés dans `~/.cache/cinechill-simulation/reference-2027-01-01`.

## Préparer les données

Elles vivent dans `~/.cache/cinechill-simulation` (`SIM_DATA` pour changer). À refaire quand le catalogue a vieilli. Le cache TMDB `~/.cache/cinechill-carte` et la clé `~/.cinechill_tmdb_key` doivent exister.

```bash
npx tsc                      # depuis functions/
cd scripts/simulation
node build-carte.mjs         # la carte, sans aucune galerie réelle
node fetch-extra.mjs         # complète les fiches TMDB, environ 8 minutes
node pack-data.cjs
```

## Lancer une campagne

```bash
./pool.sh questFilm 6 1000   # 6 parts, 1 000 propositions chacune
node report.cjs questFilm    # erreurs, filtres, réponses tenues, hasard
```

| Campagne | Ce qu'elle parcourt |
|---|---|
| `likeFilm`, `likeSerie` | « Un film comme… », « Une série comme… » |
| `questFilm`, `questSerie` | « Trouver mon film », écran par écran |
| `combos` | durée × compagnie × plateformes × location |
| `weeks` | vingt soirées de suite pour une même personne |

Autres lectures : `slices.cjs <campagne> <film\|series>` (par galerie, style, plateforme), `labels.cjs` (par étiquette), `dup.cjs` (remakes, franchises), `combos.cjs`, `weeks.cjs`, `repeats.cjs`, `lists.cjs` (titres attendus). `edge.cjs` passe les cas limites ; les deux lignes « Arte + court » rendent trois titres, faute de catalogue.

## Comparer avant et après

- `SIM_ENGINES=interleaved` force un moteur, comme `config/cinematch` en production.
- `SIM_LIB=/chemin/lib` mesure une autre version compilée.
- `duel.cjs` sert la même demande avec l'ancien et le nouveau réglage, puis un juge note le tout sans savoir d'où vient chaque titre :

```bash
node duel.cjs film essai
node judge-run.mjs essai     # une quinzaine d'appels à Claude
python3 duel-read.py essai
```

Pour départager plus de deux réglages, `serve.cjs` sert une liste fixe de demandes avec réponse, une fois par version, et `compare.cjs` les mélange :

```bash
node serve.cjs actuel
SIM_LIB=/chemin/lib node serve.cjs essai
node compare.cjs poids 170 actuel essai
node judge-run.mjs poids
python3 compare-read.py poids
```

Le troisième argument de `serve.cjs` choisit les demandes : `reponse`, `retouche`, `nu` (sans l'un ni l'autre, deux personnes par film), `comme` et `comme-reponse`. Un réglage choisi sur un tirage se confirme sur un autre, avec `SIM_SEED` : sur deux favoris d'un premier tour, un seul a tenu.

`SIM_FORMAT=series` fait porter `serve.cjs`, `compare.cjs`, `judge-run.mjs` et `learn.cjs` sur les séries.

`learn.cjs <tags>` apprend les poids de `src/carte/likeness.ts`, ou de `src/cinematch/series-table.ts` pour les séries, sur ces verdicts et écrit les films de départ utilisés. `SIM_SKIP=out/learned-anchors.json` les écarte des mesures suivantes.

`judge-make.cjs <campagne> <tag>` et `judge-read.py <tag>` font la même chose pour une campagne seule.

## Limites

Les goûts sont simulés. Le juge est un modèle proche de ceux qui ont écrit les étiquettes. Le banc compare des réglages entre eux et ne dit rien de la satisfaction réelle.
