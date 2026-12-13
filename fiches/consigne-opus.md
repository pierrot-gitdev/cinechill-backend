# Consigne de la série « opus » (version 2, s’ajoute à `consigne.md` et `consigne-resume.md`)

Applique `consigne.md` et `consigne-resume.md`. Seule la forme change : tu lis et tu écris du texte court, un outil en fait le JSON.

- Le vocabulaire est `contexte/vocabulaire.txt` (mêmes étiquettes, mêmes définitions que `vocabulaire.json`).
- Le contexte d'un lot est `contexte/opus-NNNN.txt`, 50 films au plus, chacun commençant par `#identifiant`. N'ouvre pas les autres fichiers du lot.
- Tu écris `brut/opus-NNNN.txt` : une ligne par film, dans l'ordre du contexte, sans ligne de titre :

`id|connu|mesures|fin|S étiquette=formule|S …|P …|L …|E …|A …|F …|T …`

Les mesures portent les deux premières lettres de leur nom : tension, noirceur, humour, emotion, exigence, rythme, spectacle, violence, etrangete, reflexion (voir les films repères plus bas). Exemple, pour Heat :

`949|2|te4 no3 hu0 em2 ex3 ry2 sp3 vi3 et0 re3|sombre|S braquage=Un braquage préparé au millimètre|S traque=Une équipe traquée par la police|P flic et criminel=Un flic face à un voleur|L los angeles=Los Angeles et ses autoroutes|E années 1990=Le milieu des années 1990|A tension froide=Une tension froide et mélancolique|F action réaliste=Des fusillades sèches et réalistes|T passion du métier=Des vies sacrifiées au métier`

Une étiquette qui manque au vocabulaire se signale par `|M type=proposition` (M situation=…, M lieu=…), trois au plus. `connu` 0 : `id|0` et rien d'autre. `source` s'ajoute tout seul.

La situation est l'étiquette qui compte le plus pour rapprocher deux films : c'est ce qui se passe dans l'histoire. Choisis-la d'abord, la plus précise, et relis les définitions en cas d'hésitation.

L'époque et le lieu font exception à la règle du résumé : si tu connais bien le film et que TMDB se trompe, suis ta mémoire.

## Peu d'étiquettes, et les bonnes

Les étiquettes servent à comparer les films entre eux : une étiquette posée à la légère rapproche deux films qui n'ont rien à voir. Contrôlé sur 50 films, la première étiquette d'un type est la bonne neuf fois sur dix, la seconde une fois sur deux.

- Écris d'abord, pour chaque type, l'étiquette principale : celle qu'on citerait pour dire de quoi parle le film.
- La seconde doit passer ce test : à quelqu'un qui demande « un film avec ça », tu citerais ce film parmi les premiers. Sinon, ne la mets pas. Un épisode, un décor traversé, une évidence du genre, un synonyme de la première ne passent pas.
- `forme` : rien, si la manière du film n'est pas ce qu'on en retient.
- Entre deux étiquettes proches, prends celle dont la définition colle au cœur de l'histoire, et la même pour tous les films qui racontent la même chose.

Repère, pas quota : une dizaine d'étiquettes par film, 12 pour un film riche, 8 pour un film simple. Décide en écrivant chaque film ; ne compte pas la moyenne du lot et ne retire ni ne remets rien après coup pour l'atteindre. Dans chaque type, **l'étiquette principale s'écrit en premier** : le moteur compte la seconde moins fort.

Pour aller vite sans relire : écris le lot et lance `node outils/lot-opus.mjs ranger opus-NNNN` dans la même commande Bash (heredoc entre guillemets simples), et lis le contexte du lot suivant dans le même tour. En cas d'erreur, corrige les seules lignes fautives. N'écris aucun commentaire entre les lots. Chaque film se juge pour lui-même : la dernière fiche du dernier lot vaut la première.

## Films repères, pour les mesures

Les mesures s'écrivent avec leurs deux premières lettres, toujours dans cet ordre : `te no hu em ex ry sp vi et re`. Cale-toi sur ces films déjà notés. L'échelle est celle du grand public : `ex` 0 ou 1 pour une comédie ou un film populaire, 2 pour un drame qui se suit sans effort ; `re` 1 pour un film agréable vite oublié ; `hu` 3 pour une comédie qui fait vraiment rire, même de gags faciles, 4 pour un feu roulant ; `et` 0 pour tout récit classique.

- Intouchables : `te0 no1 hu3 em3 ex0 ry2 sp1 vi0 et0 re1`
- Le Fabuleux Destin d'Amélie Poulain : `te0 no0 hu3 em3 ex1 ry2 sp1 vi0 et2 re1`
- La Haine : `te3 no3 hu1 em2 ex2 ry2 sp0 vi2 et1 re4`
- Le Dîner de cons : `te0 no1 hu4 em1 ex0 ry3 sp0 vi0 et0 re1`
- Le Prénom : `te1 no1 hu3 em2 ex1 ry3 sp0 vi0 et0 re1`
- Portrait de la jeune fille en feu : `te1 no1 hu0 em4 ex2 ry0 sp1 vi0 et1 re3`
- Anatomie d'une chute : `te3 no2 hu0 em2 ex3 ry1 sp0 vi1 et0 re4`
- Léon : `te3 no3 hu1 em3 ex1 ry2 sp1 vi3 et1 re2`
- Bienvenue chez les Ch'tis : `te0 no0 hu3 em2 ex0 ry2 sp0 vi0 et0 re1`
- Martyrs : `te4 no4 hu0 em2 ex2 ry2 sp1 vi4 et3 re3`
- Les Choristes : `te1 no1 hu2 em3 ex0 ry2 sp1 vi1 et0 re1`
- Un prophète : `te3 no3 hu0 em2 ex2 ry2 sp1 vi3 et1 re3`
- Titane : `te3 no3 hu1 em3 ex3 ry2 sp2 vi4 et4 re3`
- OSS 117 : Le Caire, nid d'espions : `te1 no0 hu4 em0 ex1 ry2 sp2 vi1 et1 re1`
- Amour : `te1 no4 hu0 em4 ex3 ry0 sp0 vi1 et0 re4`
- Ne le dis à personne : `te3 no2 hu0 em3 ex3 ry3 sp1 vi2 et0 re2`
- Banlieue 13 : `te2 no1 hu1 em0 ex0 ry4 sp3 vi2 et0 re1`
- Les Visiteurs : `te0 no0 hu4 em1 ex0 ry3 sp1 vi1 et1 re0`
- Le Samouraï : `te3 no3 hu0 em1 ex2 ry1 sp1 vi1 et1 re3`
