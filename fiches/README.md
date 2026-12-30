# Les fiches de films : plan de travail

Chaque film du catalogue reçoit une fiche écrite par Claude Fable 5.2 : ce qu'on
peut vouloir en retrouver (des étiquettes choisies dans une liste fermée, et une
formule propre au film), et la soirée qu'il fait passer (dix mesures, la fin).
Les fiches servent à poser la question « Tu veux retrouver quoi de Heat ? » et à
trouver les films qui portent la même chose.

Le travail se fait une seule fois. Tout ce qui suit sert à cela.

## Ce qui est figé

| Fichier | Rôle | Règle |
|---|---|---|
| `vocabulaire.json` | La liste fermée : 388 étiquettes en 7 types | On n'y retire et on n'y renomme jamais rien une fois des fiches écrites. On peut seulement ajouter, en montant la version. |
| `consigne.md` | Ce qu'on demande au modèle (version 3) | Toute modification monte la version. Les fiches gardent la version qui les a produites. |
| `lots/` | 354 lots de 50 films, du plus voté au moins voté (17 655 films, catalogue du 13 novembre 2026) | Jamais modifiés. `lots/index.json` donne les votes de chaque lot. |
| `fiches/` | Un fichier de fiches par lot | Écrit par l'agent, jamais retouché à la main. |
| `etat.json` | L'état de chaque lot | Tenu par `outils/valider.mjs`, jamais à la main. |

## Les étapes

On avance étape par étape. Chaque étape se termine par un point avec Pierre, et
la suivante ne part qu'avec son accord.

**Étape 0, le terrain.** Fait le 13 novembre 2026 : vocabulaire, consigne, lots,
validateur, bilan.

**Étape 1, le pilote : le lot 0001** (les 50 films les plus votés). Pierre relit
les fiches. C'est le seul moment où la consigne et la forme de la fiche peuvent
encore changer sans rien refaire d'autre que ce lot.

**Étape 2, les 500 premiers films : lots 0001 à 0010.** On lit le bilan : quelles
étiquettes servent, lesquelles ne servent jamais, lesquelles le modèle réclame
(champ `manque`). On ajoute au vocabulaire ce qui manque vraiment, puis on le
gèle. Si une étiquette est ajoutée, on refait ces dix lots : c'est le dernier
moment où refaire coûte peu.

**Étape 3, le catalogue, par tranches de 20 lots** (1 000 films). À chaque
tranche : validation de chaque lot, bilan, contrôle croisé (voir plus bas), un
commit. On s'arrête entre deux tranches.

**Étape 4, le rangement.** `node outils/bilan.mjs --assembler` écrit
`fiches/toutes.jsonl`. Un script d'import, à écrire à cette étape, pose chaque
fiche dans Firestore, collection `filmFiches`, un document par film. Il ne se
lance qu'avec l'accord de Pierre. Le dépôt reste la source : Firestore se
reconstruit depuis lui.

**Étape 5, le branchement.** La carte lit les étiquettes comme des traits, et
CinéMatch pose la question des facettes. C'est le lot 2 de la refonte.

## Un lot, pas à pas

1. Lire le prochain lot à faire : `node outils/bilan.mjs`.
2. Lancer un agent Fable par lot, avec exactement cette consigne (remplacer le
   numéro) :

   > Dossier de travail : `/Users/pierre/cinechill-backend/fiches/`. Lis
   > `consigne.md` en entier, puis `vocabulaire.json` en entier, puis le lot
   > `lots/lot-0001.json`. N'ouvre aucun autre fichier, ne fais aucune recherche
   > web. Applique la consigne à tous les films du lot, de mémoire. Écris le
   > tableau JSON obtenu dans `fiches/lot-0001.json`. Puis lance
   > `node outils/valider.mjs lot-0001`. S'il signale des erreurs, corrige ton
   > fichier et relance le contrôle, jusqu'à ce qu'il affiche « validé ». Ne
   > modifie aucun autre fichier. Réponds en une ligne : la dernière ligne du
   > contrôle, et le nombre de corrections.

3. Vérifier soi-même : `node outils/valider.mjs lot-0001`. Un lot n'est fait que
   s'il affiche « validé ».
4. Jamais deux agents sur le même lot. Vingt lots au plus en même temps.
5. Quand tous les agents ont rendu, repasser `valider.mjs` sur chaque lot, l'un
   après l'autre : des contrôles lancés en même temps peuvent s'écraser dans
   `etat.json`.

## Ce que le validateur contrôle

- Autant de fiches que de films, mêmes identifiants, même ordre.
- `connu` vaut 0, 1 ou 2 ; un film inconnu a une fiche vide.
- Dix mesures entières de 0 à 4, une fin parmi quatre.
- Chaque étiquette existe dans la liste de son type, sans doublon.
- Le bon nombre de facettes par type : une époque exactement, une ou deux pour
  la situation, les personnages, le lieu, l'ambiance et le thème, zéro à deux
  pour la forme.
- Des formules de 2 à 8 mots, sans tiret long. La consigne en demande six ou moins de préférence ; la limite stricte à six coûtait une repasse de correction par lot pour un gain nul.

Il ne contrôle pas la justesse. C'est le rôle du contrôle croisé.

## Le contrôle croisé

À chaque tranche, 20 films tirés au hasard dans la tranche sont fichés une
seconde fois par un autre agent, sans voir la première fiche. On compare : part
des mesures à un point près, part des étiquettes communes. Les deux essais du
13 novembre donnent le repère : 99 % des mesures à un point près entre deux
modèles. Une tranche nettement en dessous se relit avant de continuer.

## Les films que le modèle ne connaît pas

Fable connaît bien 87 films sur 100 tirés dans tout le catalogue, et aucun ne lui
est inconnu ; il en situe 13 vaguement. En bas du classement, la part des
« vaguement » monte.

- `connu: 2` : la fiche sert en entier.
- `connu: 1` : les mesures et les étiquettes servent, les formules ne s'affichent
  pas.
- `connu: 0` : pas de fiche. Le film garde ses labels TMDB.

Les films `0` et `1` forment la file de la seconde passe, où Fable lit le résumé TMDB.

## Les nouveaux films

Un film entre au catalogue quand il a 150 votes, dure 70 minutes ou plus, et
qu'il est sorti. La carte se recalcule chaque lundi à 4 h (`rebuildCarte`) et
connaît donc la liste.

La méthode :

1. **La file.** À chaque recalcul, la tâche compare le catalogue aux fiches et
   écrit dans `filmFichesQueue/current` la liste des films vraiment inclus
   sur une plateforme de l'app (offres relues film par film) et sans fiche
   utilisable, du plus voté au moins voté. Un film encore au cinéma n'est sur
   aucune plateforme : il attend. En place depuis le 15 novembre 2026.
2. **Le fichage.** Sur demande de Pierre, un agent Fable prend la file, par lots
   de 50, avec le même vocabulaire et le même validateur.
3. **Le rangement.** Les fiches validées rejoignent `filmFiches`, estampillées
   comme les autres.

**Le point dur : un film récent est inconnu du modèle.** Fable a été entraîné
avant sa sortie. De mémoire, il rendra une fiche vide. Pour ces films, il faut
lui donner de quoi lire : le résumé, les mots-clés et l'équipe que TMDB fournit.
La fiche porte alors `source: "tmdb"` au lieu de `"memoire"`, et elle est moins
sûre sur l'ambiance et les mesures. Elle se refait de mémoire quand un modèle
plus récent connaît le film : une repasse par an sur les fiches `source: "tmdb"`.

## Décidé par Pierre le 13 novembre 2026

1. **Le pilote est accepté.** La consigne version 3 et la forme de la fiche ne
   changent plus.
2. **Fable lit le résumé TMDB** quand il ne connaît pas un film de mémoire : les
   nouveaux films, et la seconde passe des films `connu: 0` ou `1`. Ces fiches
   portent `source: "tmdb"`. La consigne de cette seconde passe reste à écrire
   (étape 3 bis), sur le même vocabulaire et le même validateur.
3. **Le fichage des nouveaux films se lance à la main**, sur demande de Pierre.
   Aucune tâche planifiée. La file des films à ficher reste produite chaque
   lundi par le recalcul de la carte.

## À décider

- **Le catalogue entier sur l'abonnement ou par l'API.** 354 lots, environ
  4 minutes 40 chacun. Par l'API en différé : de l'ordre de 90 $.

## Les essais qui ont mené ici

Dans `functions/scripts/carte/fiches-essai/` : la passe libre de Sonnet sur
1 000 films, le vocabulaire brut qui en sort, la comparaison de Fable sur 100
films, et la première version de la liste fermée avec les regroupements.

## Journal

**13 novembre 2026, tranche 1 (lots 0001 à 0020, les 1 000 films les plus votés).**
20 lots validés. Fable connaît bien 994 films, en situe 5, en ignore 1
(Spider-Man: Brand New Day, sorti après son entraînement). Contrôle croisé sur
20 films refichés à l'aveugle : mesures identiques à 90 %, à un point près à
100 % ; fin identique 17 fois sur 20 ; 76 % d'étiquettes communes ; au moins une
étiquette commune dans chaque type pour presque tous les films. Aucune étiquette
du vocabulaire n'est restée sans emploi. Les étiquettes réclamées (champ
`manque`) sont presque toutes isolées ; reviennent deux fois ou plus : la Grèce
(lieu) et la chasse aux fantômes (situation). Vocabulaire laissé en version 1.
Limite des formules portée de 6 à 8 mots en cours de tranche. Les agents lancés
à neuf en même temps ont heurté la limite d'usage de l'abonnement : on travaille
par vagues de cinq lots.

**14 novembre 2026, tranche 2 (lots 0021 à 0040, films de 5 351 à 2 950 votes).**
20 lots validés, 2 000 films fichés au total : 1 980 bien connus, 16 situés
vaguement, 4 inconnus (tous sortis en 2026). Contrôle croisé sur 20 films :
mesures identiques à 87 %, à un point près à 100 % ; fin identique 18 fois sur
20 ; 74 % d'étiquettes communes. Toutes les étiquettes du vocabulaire ont servi.
141 étiquettes réclamées, dont peu reviennent : Washington (7 films) et la Grèce
(6) pour le lieu, les fêtes de Noël (4) et la chasse aux fantômes (3) pour la
situation, l'aéroport et l'Asie centrale (3). Candidates à une version 1.1 du
vocabulaire, à ajouter en fin de chantier aux films qui les réclamaient. Une
fenêtre d'usage de l'abonnement tient environ treize lots.

**14 novembre 2026, tranche 3 (lots 0041 à 0060, films de 2 942 à 2 000 votes environ).**
20 lots validés, 3 000 films fichés au total. Les films inconnus sont tous des
sorties de 2026. Contrôle croisé : voir la sortie de `node outils/controle.mjs 03`.

**14 novembre 2026, tranche 4 (lots 0061 à 0080, films de 1 888 à 1 500 votes environ).**
20 lots validés, 4 000 films fichés au total. Contrôle croisé : voir la sortie de
`node outils/controle.mjs 04`.

**15 novembre 2026, tranche 5 (lots 0081 à 0100, films de 1 347 à 1 001 votes).**
20 lots validés, 5 000 films fichés au total : 4 849 bien connus, 119 situés
vaguement, 32 inconnus. La part des films bien connus baisse lentement d'une
tranche à l'autre : 994, 986, 964, 959, 946 sur 1 000. Contrôle croisé sur 19
films : mesures identiques à 86 %, à un point près à 100 % ; fin identique 18
fois sur 19 ; 76 % d'étiquettes communes. Étiquettes réclamées qui reviennent :
documentaire (23, écartée : c'est un genre), Washington (20), les fêtes de Noël
(12), la Grèce (10). Pause décidée par Pierre après le lot 0100, pour juger si
la suite du catalogue vaut le travail. Mesure faite pour ce point sur la carte
locale et des galeries simulées : les 5 000 premiers films font 43 % des films
proposables (sur une plateforme française, accueil de 5,8 ou plus) et 80 à 89 %
des cinq films proposés à une galerie grand public ou cinéphile, 60 % pour une
galerie pointue.

**15 novembre 2026, la série des plateformes.** Après le lot 0100, Pierre a
décidé de ne plus ficher tout le catalogue, seulement les films qu'on peut
proposer : ceux qui sont vraiment inclus sur une plateforme de l'app (offres
relues film par film, Pathé Home retiré des plateformes). 3 640 films, découpés
par `outils/preparer-plateformes.mjs` en 73 lots `plat-0001` à `plat-0073`
(`lots/plateformes.json`), du plus voté au moins voté. Même consigne, même
vocabulaire, même validateur.

**15 novembre 2026, plateformes, tranche 1 (plat-0001 à plat-0020).** 20 lots
validés, 1 000 films : 886 bien connus, 98 situés vaguement, 16 inconnus. Les
films sont moins connus que dans le catalogue (39 à 48 bien connus par lot).
Contrôle croisé sur 20 films : mesures identiques à 85 %, à un point près à
100 % ; fin identique 20 fois sur 20 ; 79 % d'étiquettes communes. Cas à revoir
avec le résumé TMDB : homonymes de la même année laissés inconnus (Alone 2020,
Swan Song 2021), Good Boy fiché comme le film d'horreur vu par un chien.

**15 novembre 2026, plateformes, tranche 2 (plat-0021 à plat-0040).** 20 lots
validés, 1 000 films : 830 bien connus, 161 situés vaguement, 9 inconnus. La
part des films situés vaguement double par rapport à la tranche 1 (16 % contre
10 %), jusqu'à un tiers dans certains lots : ces films ont moins de votes.
Contrôle croisé sur 20 films : mesures identiques à 87 %, à un point près à
100 % ; fin identique 18 fois sur 20 ; 82 % d'étiquettes communes.

**15 novembre 2026, plateformes, lots plat-0041 à plat-0059.** 19 lots validés,
7 950 films fichés au total. Fable ne connaît plus bien qu'un film sur trois à
quatre sur cinq dans ces lots (29 à 41 bien connus sur 50) : la file de la
seconde passe avec le résumé TMDB grossit d'autant. Pause demandée par Pierre
après plat-0059 ; restent plat-0060 à plat-0073. Contrôle croisé de la tranche
à faire à la reprise. Deux contrôles simultanés avaient laissé une accolade en
trop dans `etat.json` : réparé, et le validateur écrit désormais l'état d'un
seul coup (fichier temporaire puis renommage).

**16 novembre 2026, plateformes, tranche 3 (plat-0041 à plat-0060).** 1 000
films : 717 bien connus, 262 situés vaguement, 21 inconnus. Contrôle croisé sur
20 films : mesures identiques à 87 %, à un point près à 100 % ; fin identique
18 fois sur 20 ; 72 % d'étiquettes communes (les écarts portent sur les films
que la seconde fiche ne situe que vaguement).

**16 novembre 2026, plateformes, tranche 4 (plat-0061 à plat-0073) : série
terminée.** 640 films : 372 bien connus, 244 situés vaguement, 24 inconnus ;
jusqu'à deux films sur trois situés vaguement dans un lot (téléfilms, petits
films de genre, sorties récentes). Contrôle croisé sur 19 films : mesures
identiques à 88 %, à un point près à 100 % ; fin identique 19 fois sur 19 ; 73 %
d'étiquettes communes. Série entière : 3 640 films, 2 805 bien connus, 765
situés vaguement, 70 inconnus. Avec le catalogue, 8 640 films fichés. Les 835
films situés vaguement ou inconnus de la série forment l'essentiel de la file
de la seconde passe avec le résumé TMDB.

## La seconde passe (résumé TMDB)

Décidée par Pierre le 13 novembre 2026, lancée le 16. Les films à `connu` 0 ou 1
des séries `lot` et `plat` (986 films) sont refichés avec ce que TMDB dit d'eux.

- `outils/preparer-resumes.mjs` écrit les lots `lots/res-0001…0020.json` (figés)
  et leur contexte `contexte/res-NNNN.json` : résumé français, slogan, genres,
  mots-clés, réalisation, acteurs, pays, durée. Le contexte n'est pas versionné
  (TMDB n'en permet la conservation que six mois) ; `--contexte` le régénère.
- `consigne-resume.md` (version 1) s'ajoute à la consigne version 3 : le contexte
  d'abord, la mémoire ensuite ; `connu` dit si le contexte suffit ; `"source":
  "tmdb"` sur chaque fiche.
- Même vocabulaire, même validateur (`node outils/valider.mjs res-0001`).
- À l'assemblage, la fiche de la seconde passe remplace l'ancienne.
- Témoin : 20 films bien connus de mémoire, refichés avec leur résumé
  (`controle/tranche-r00-*`), pour mesurer ce que le résumé change.

Le même circuit sert aux nouveaux films de la liste du lundi
(`filmFichesQueue/current`), presque tous trop récents pour la mémoire du modèle.

**16 novembre 2026, seconde passe terminée.** 20 lots `res-0001` à `res-0020`,
986 films refichés avec le résumé TMDB : 873 remplis avec assurance, 113 en
partie devinés, aucun inconnu. Témoin (20 films bien connus refichés avec leur
résumé) : mesures identiques à 84 %, à un point près à 100 % ; fin identique 20
fois sur 20 ; 79 % d'étiquettes communes, autant qu'entre deux passes de
mémoire : la fiche faite d'après le résumé vaut la fiche faite de mémoire. Bilan
de tout le chantier : 8 640 films, 8 527 bien remplis, 113 en partie devinés,
aucun sans fiche.

## Les films restants, par Opus 5.5

**13 décembre 2026.** Le premier chantier s'arrêtait à mille votes : 9 176 films
de la carte n'avaient pas de fiche, dont 775 films français (Novembre, par
exemple). Ils se fichent avec Opus 5.5, d'après le résumé TMDB, en 185 lots
`opus-0001…0185` (`lots/restants.json`), les films français d'abord.

- `outils/preparer-restants.mjs` découpe les lots et écrit leur contexte (non
  versionné) ; `outils/lot-opus.mjs` lit et range un brouillon au format court ;
  `consigne-opus.md` s'ajoute aux deux autres consignes.
- Contrôles croisés avec Fable (`controle/tranche-o01…o03`) : mesures identiques
  à 63 %, puis 81 % et 73 % une fois les mesures nommées et des films repères
  donnés, toujours à un point près ; 58 à 63 % d'étiquettes communes.
- **Terminé** le 13 décembre 2026 : 185 lots validés, 17 816 films fichés, soit
  toute la carte. Paquet des moteurs : 813 Kio sur 900 au plus, la place
  d'environ 1 900 films de plus.
- Banc `story-check.mjs`, 13 565 fiches puis 17 816 : films attendus parmi les
  cinq servis 1,98 puis 1,91 ; « Un film comme… » 2,14 puis 2,09 ; rang médian
  des coups de cœur cachés inchangé (437). 22 films sur 370 changent, presque
  tous pour un film aussi défendable.

## Les séries, par Opus 5.5

**13 décembre 2026.** 4 189 séries en 85 lots `serie-0001…0085`
(`lots/series.json`) : celles que CinéMatch peut proposer (fiction, 100 votes
ou plus), et les séries françaises dès 20 votes, en tête. Elles ne se mélangent
jamais aux films : leurs identifiants TMDB se recoupent.

- `outils/preparer-series.mjs` découpe les lots et écrit leur contexte ;
  `consigne-serie.md` s'ajoute aux consignes `consigne.md` et
  `consigne-resume.md` ; `vocabulaire-series.json` ajoute quelques étiquettes
  qu'aucun film ne porte (« une affaire par épisode », « sitcom »…).
- `node outils/lot-opus.mjs ranger serie-0001`, puis `node outils/bilan.mjs
  --assembler` écrit `fiches/series.jsonl` ; `node
  scripts/fiches-import.mjs --series --write`, depuis `functions/`, pose
  `seriesFiches` et `seriesFichesPack/current`.
- **Terminé** : 3 926 séries bien connues, 259 en partie devinées, 4 sans fiche.
  Paquet de 204 Kio sur 900.
- Contrôles à l'aveugle : séries très connues (`s01`), 91 % de mesures
  identiques et 72 % d'étiquettes communes ; peu connues (`s02`), 81 % et 61 %.
  Toujours à un point près.
- Banc `functions/scripts/carte/series-check.mjs` (28 séries de départ, listes
  écrites avant les fiches) : séries attendues parmi les cinq servies 1,43 sans
  fiches, 2,13 avec ; « Une série comme… » 1,57 puis 2,04. Note TMDB moyenne
  8,13 puis 7,93. Sans série de départ, les fiches n'apportaient rien : elles
  n'y entrent pas.
- Les nouvelles séries n'ont pas de file automatique, contrairement aux films.

## La relecture des étiquettes, par Sonnet 5.6 (30 et 31 décembre 2026)

Demande de Pierre : revoir le choix des étiquettes de chaque film, puis de
chaque série. Les fiches d'origine n'ont pas bougé ; `bilan.mjs --assembler`
applique la relecture par-dessus.

- **Deux lectures** (`consigne-relecture.md`, `consigne-relecture-series.md`).
  Un premier appel étiquette sans voir la fiche (`relecture/etiquettes/`), un
  second classe chaque désaccord en essentielle, vraie ou fausse, sans savoir
  d'où il vient (`relecture/arbitrages/`).
- **La règle** (`outils/relecture.mjs`, `settle`) : une étiquette d'origine ne
  part que si elle est fausse, une nouvelle n'entre que si elle est essentielle
  et s'il reste de la place.
- **Résultat** : 17 816 films, 7 550 corrigés, 1 443 étiquettes retirées, 8 836
  ajoutées ; 4 185 séries, 1 883 corrigées, 400 retirées, 2 149 ajoutées. 79 %
  et 77 % des étiquettes d'origine retrouvées à l'aveugle.
- **Bancs**, avant puis après. « Un film comme… » : 3,22 → 3,26, 2,12 → 2,12,
  1,41 → 1,51 et 1,67 → 1,67 film attendu selon la liste ; questionnaire 1,91 →
  1,88. Séries : 2,13 → 2,04, « Une série comme… » 2,04 → 2,00. Les étiquettes
  sont plus justes, les propositions ne changent pas de niveau.
- **Écarté** : montrer la fiche au relecteur (6 films corrigés sur 150, il
  validait en bloc) ; laisser l'arbitre choisir librement (il échangeait des
  étiquettes vraies contre des voisines).
- **Relancer** : `node outils/relire.mjs [--series]`, dix appels à la fois ; la
  file reprend où elle en était. `node outils/relecture.mjs bilan [--series]`.
