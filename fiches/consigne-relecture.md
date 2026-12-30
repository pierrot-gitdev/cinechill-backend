# Consigne de relecture des étiquettes (version 3)

Chaque film d'une application française de recommandation porte une dizaine d'étiquettes. Quand quelqu'un demande « un film comme Shrek », l'application lui montre les étiquettes de Shrek, demande ce qu'il veut en retrouver, puis cherche les films qui portent les mêmes. Une étiquette fausse envoie vers de mauvais films, et une étiquette qui manque fait oublier ce que le film a de mieux.

La relecture se fait à deux. Un premier lecteur étiquette le film sans voir la fiche actuelle. Un second reçoit les étiquettes sur lesquelles la fiche et le premier lecteur ne sont pas d'accord, et tranche. Ton message te dit lequel tu es.

## Les deux textes communs
- `contexte/vocabulaire-relecture.txt` : toutes les étiquettes permises, par type, avec leur définition. Quand l'application affiche un autre texte que le nom, il est entre « ». Lis-le en entier avant de commencer.
- Les lettres : S situation, P personnages, L lieu, E époque où se passe l'histoire, A ambiance, F forme, T thème.
- Combien par type : S 1 ou 2, P 1 ou 2, L 1 ou 2, E exactement 1, A 1 ou 2, F 0 à 2, T 1 ou 2.

## Ce qui fait une bonne étiquette
1. **Vraie** : sa définition dit vrai de ce film, pour l'essentiel du film. Appuie-toi sur le résumé et sur ce que tu sais vraiment du film ; n'invente rien.
2. **Importante** : quelqu'un qui aime ce film la citerait. Une chose vraie pendant deux scènes, un personnage secondaire ou un décor de passage n'en valent pas une.
3. **La plus juste** : aucune étiquette voisine du même type ne dit mieux ce film. La plus précise l'emporte.

Cas à connaître :
- L'époque d'un film contemporain à sa sortie est celle de sa sortie : « années 1990 » pour un film de 1995, « aujourd'hui » à partir de 2000.
- Le sujet même du film passe avant tout le reste : la sexualité pour un film sur un sexologue, la musique pour un film où l'on chante. Ne l'écarte jamais au profit d'une nuance.
- Une étiquette vraie qui en dit long sur la fin (« retournement final », « sacrifice », « trahison ») reste vraie : l'application se charge de ne pas gâcher le film.
- « Effets numériques », « grand spectacle », « gravité » vont à des centaines de films : ne les mets que s'ils font l'attrait du film.

Une seconde étiquette d'un type ne se met que si le film perdrait quelque chose d'important sans elle.

## Premier lecteur : étiqueter
Tu lis `contexte/rel-NNNN.txt` (50 films : titre, année, réalisation, acteurs, pays, genres, mots-clés, résumé) et tu écris `relecture/etiquettes/rel-NNNN.txt`, une ligne par film, dans l'ordre :

`id|S étiquette=formule|S …|P …|L …|E …|A …|F …|T …`

La formule dit la même idée pour ce film précis : 2 à 8 mots, en français, sans nom de personne, sans révéler la fin, sans tiret long. Exemple, pour Heat :

`949|S braquage=Un braquage préparé au millimètre|S traque=Une équipe traquée par la police|P flic et criminel=Un flic face à un voleur|L los angeles=Los Angeles et ses autoroutes|E années 1990=Le milieu des années 1990|A tension froide=Une tension froide et mélancolique|F action réaliste=Des fusillades sèches et réalistes|T passion du métier=Des vies sacrifiées au métier`

Commence chaque film par ce qui se passe dans l'histoire (S), puis le ton (A) : ce sont les deux types que l'application montre d'abord. Contrôle : `node outils/relecture.mjs controler rel-NNNN`.

## Second lecteur : trancher
Tu lis `contexte/arb-NNNN.txt`. Pour chaque film : le contexte, `ACQUIS` (les étiquettes sur lesquelles les deux lectures s'accordent, tu n'y touches pas), puis `DISCUTÉ`, des étiquettes numérotées qu'une seule des deux lectures a mises, mélangées, avec pour chacune la formule de son auteur.

Classe **chaque** étiquette discutée :
- `+` essentielle : vraie, et quelqu'un qui aime ce film la citerait parmi ses premières raisons. Dans l'ordre, la plus importante d'abord.
- `~` vraie : la définition convient, mais elle est secondaire, ou une étiquette acquise dit déjà presque la même chose.
- `x` fausse : la définition ne convient pas à ce film, ou le résumé la contredit.

Sois exigeant pour `+` : une étiquette de plus n'est essentielle que si la fiche serait incomplète sans elle, le plus souvent aucune, une ou deux par film. Sois exigeant aussi pour `x` : une étiquette vraie mais peu importante est `~`. Entre deux étiquettes voisines, une seule peut être `+`. Ne t'occupe pas du nombre par type, il se règle après toi.

Tu écris `relecture/arbitrages/rel-NNNN.txt`, une ligne par film du fichier, dans l'ordre : `id|+ numéros|~ numéros|x numéros|raison en dix mots au plus`. Un groupe vide s'écrit sans numéro. Exemple : `808|+ 2|~ 1 4 5|x 3|le conte détourné est le cœur du film`. Contrôle : `node outils/relecture.mjs controler-arbitrage rel-NNNN`.

## Dans les deux cas
- Écris le fichier du lot avec un heredoc entre guillemets simples (`<<'FIN'`) et lance le contrôle dans la même commande. S'il signale des erreurs, corrige les seules lignes fautives.
- Relis toi-même chaque film : aucun script, aucune règle automatique pour décider à ta place.
- N'ouvre aucun autre fichier du dépôt, ne modifie rien d'autre, ne lance pas d'autre agent.
- Le dernier film du dernier lot mérite la même attention que le premier. N'écris aucun commentaire entre les lots.
