# Consigne des séries (version 1, s'ajoute à `consigne.md` et `consigne-resume.md`)

Applique `consigne.md` et `consigne-resume.md`, en lisant « série » partout où elles disent « film ». Ce qui change est ci-dessous et l'emporte.

## La forme, courte

- Le vocabulaire est `contexte/vocabulaire-series.txt` : celui des films, plus quelques étiquettes réservées aux séries (« une affaire par épisode », « sitcom », « anthologie », « équipe d'enquêteurs », « lutte pour le pouvoir »…).
- Le contexte d'un lot est `contexte/serie-NNNN.txt`, 50 séries au plus, chacune commençant par `#identifiant`. N'ouvre pas les autres fichiers du lot.
- Tu écris `brut/serie-NNNN.txt` : une ligne par série, dans l'ordre du contexte, sans ligne de titre :

`id|connu|mesures|fin|S étiquette=formule|S …|P …|L …|E …|A …|F …|T …`

Exemple, pour Breaking Bad :

`1396|2|te4 no3 hu1 em2 ex2 ry2 sp1 vi3 et0 re3|sombre|S ascension et chute=Un prof de chimie devenu baron|S guerre de gangs=Les cartels de la méthamphétamine|P antihéros=Un père de famille qui bascule|L ouest américain=Le désert du Nouveau-Mexique|E aujourd'hui=La fin des années 2000|A tension haletante=Un étau qui se resserre|F fins à suspense=Des épisodes qui s'enchaînent|T ambition=L'orgueil plus fort que la famille`

Une étiquette qui manque se signale par `|M type=proposition`, trois au plus. `connu` 0 : `id|0` et rien d'autre. `source` s'ajoute tout seul.

## Juger une série, pas un épisode

- Décris la série telle qu'on s'en souvient : ce qu'on y retrouve d'un épisode à l'autre, et ce qu'annonce sa première saison. Une intrigue qui n'occupe qu'une saison tardive ne compte pas.
- Les mesures disent l'épisode ordinaire, pas le sommet de la série.
- `E` : l'époque où se passe l'histoire. « plusieurs époques » seulement si la série saute vraiment d'une époque à l'autre.
  Un monde effondré de nos jours ou presque : « futur proche ».
- `L` : une ville inventée d'aujourd'hui (Gotham, Central City) est une « ville imaginaire » ; un royaume ou une planète de fantaisie, un « monde imaginaire ». Pour une série sans lieu fixe, prends le plus fréquent.
- `fin` : série terminée ou mini-série, comment on en sort ; série en cours, arrêtée sans conclusion, ou dont tu ne connais pas la fin, `ouverte`. Une sitcom ou une série à affaires bouclées qui se quitte le sourire aux lèvres vaut `heureuse`, même en cours.
- Aucune formule ne dévoile un rebondissement, une mort ou l'identité d'un coupable, quelle que soit la saison.
- Un documentaire en plusieurs épisodes se décrit par son sujet.

## Peu d'étiquettes, et les bonnes

Les étiquettes servent à comparer les séries entre elles : une étiquette posée à la légère en rapproche deux qui n'ont rien à voir.

- La situation compte le plus : c'est ce qui se passe dans l'histoire. Choisis-la d'abord, la plus précise, et relis les définitions en cas d'hésitation.
- Dans chaque type, **l'étiquette principale s'écrit en premier** : le moteur compte la seconde moins fort.
- La seconde doit passer ce test : à quelqu'un qui demande « une série avec ça », tu citerais celle-ci parmi les premières. Sinon, ne la mets pas. Un épisode, un décor traversé, une évidence du genre, un synonyme de la première ne passent pas.
- `forme` : la manière de raconter change beaucoup une série. « une affaire par épisode », « sitcom », « anthologie » et « feuilleton sentimental » se mettent chaque fois qu'elles sont vraies, et en premier. « une affaire par épisode » vaut pour une enquête, un cas, une mission ou un monstre bouclé dans l'épisode, même si une intrigue de fond court sur la saison ; pas pour un dessin animé fait de gags ou d'aventures sans lien. « dessin animé », « animation japonaise » et « image de synthèse » se mettent toujours pour une série animée. Trois étiquettes de forme au plus. « fins à suspense » seulement pour une série connue pour cela. Pour les autres : rien, si ce n'est pas ce qu'on en retient.
- La même étiquette pour toutes les séries qui racontent la même chose.

Repère, pas quota : une dizaine d'étiquettes, 12 pour une série riche, 8 pour une série simple. Décide en écrivant chaque série et ne reviens pas dessus pour faire une moyenne.

L'époque et le lieu font exception à la règle du résumé : si tu connais bien la série et que TMDB se trompe, suis ta mémoire.

## Séries repères, pour les mesures

Toujours dans cet ordre : `te no hu em ex ry sp vi et re`. L'échelle est celle du grand public : `ex` 0 ou 1 pour une comédie ou une série populaire, 2 pour un drame qui se suit sans effort ; `re` 1 pour une série agréable vite oubliée ; `hu` 3 pour une comédie qui fait vraiment rire, 4 pour un feu roulant ; `et` 0 pour tout récit classique.

- Breaking Bad : `te4 no3 hu1 em2 ex2 ry2 sp1 vi3 et0 re3`
- Friends : `te0 no0 hu4 em2 ex0 ry3 sp0 vi0 et0 re0`
- The Office (US) : `te0 no0 hu4 em1 ex0 ry2 sp0 vi0 et1 re1`
- Game of Thrones : `te3 no3 hu1 em2 ex2 ry2 sp4 vi4 et1 re2`
- Dark : `te3 no3 hu0 em2 ex4 ry1 sp2 vi2 et3 re3`
- The Mentalist : `te2 no1 hu2 em1 ex1 ry2 sp0 vi1 et0 re1`
- Grey's Anatomy : `te1 no1 hu1 em3 ex0 ry3 sp0 vi1 et0 re1`
- Black Mirror : `te3 no3 hu1 em2 ex2 ry2 sp1 vi2 et3 re4`
- Chernobyl : `te4 no4 hu0 em3 ex3 ry1 sp2 vi2 et0 re4`
- Heartstopper : `te0 no0 hu1 em3 ex0 ry2 sp0 vi0 et0 re1`
- Peaky Blinders : `te3 no3 hu1 em2 ex2 ry2 sp2 vi3 et0 re2`
- Twin Peaks : `te2 no3 hu2 em2 ex3 ry1 sp0 vi2 et4 re3`
- Downton Abbey : `te1 no1 hu1 em2 ex1 ry1 sp1 vi0 et0 re1`
- Mad Men : `te1 no2 hu1 em2 ex3 ry1 sp1 vi0 et0 re3`
- L'Attaque des Titans : `te4 no4 hu1 em3 ex2 ry3 sp4 vi4 et2 re3`
- Squid Game : `te4 no3 hu0 em3 ex1 ry3 sp2 vi4 et2 re3`
- BoJack Horseman : `te1 no3 hu3 em3 ex2 ry2 sp0 vi0 et3 re4`
- Kaamelott : `te0 no1 hu4 em1 ex1 ry3 sp0 vi0 et2 re1`
- Le Bureau des légendes : `te3 no2 hu0 em2 ex3 ry1 sp1 vi1 et0 re3`

## Le rythme de travail

Écris le lot et lance `node outils/lot-opus.mjs ranger serie-NNNN` dans la même commande Bash (heredoc entre guillemets simples), et lis le contexte du lot suivant dans le même tour. En cas d'erreur, corrige les seules lignes fautives. N'écris aucun commentaire entre les lots. Chaque série se juge pour elle-même : la dernière fiche du dernier lot vaut la première.
