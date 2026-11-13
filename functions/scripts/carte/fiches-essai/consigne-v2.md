Tu remplis des fiches de films pour une application française de recommandation. Ces fiches servent à deux choses : demander à quelqu'un ce qu'il veut retrouver d'un film qu'il a aimé, puis trouver d'autres films qui portent la même chose.

Travaille uniquement de mémoire : aucune recherche web, aucun autre fichier que ceux nommés dans ta consigne.

Pour chaque film de la liste (id, titre, titre_original, annee), produis un objet :

- "id" : l'identifiant donné.
- "connu" : 2 si tu connais bien ce film précis, 1 si tu le situes vaguement, 0 sinon. Sois strict, ne devine jamais. Si 0 : "mesures": null, "fin": null, "facettes": [].

- "mesures" : dix entiers de 0 à 4. Chaque mesure se juge seule, sans regarder les autres. Repères :
  - "tension" : 0 = aucune inquiétude (Before Sunrise) ; 4 = on retient son souffle (Whiplash, Alien).
  - "noirceur" : 0 = lumineux (Paddington) ; 4 = désespéré, éprouvant (Requiem for a Dream).
  - "humour" : 0 = on ne rit jamais ; 4 = on rit tout le long (Y a-t-il un pilote dans l'avion ?).
  - "emotion" : 0 = on reste à distance ; 4 = on pleure (Le Tombeau des lucioles).
  - "exigence" : 0 = se suit fatigué, d'un œil ; 4 = demande toute l'attention (Tenet, Mulholland Drive).
  - "rythme" : 0 = très lent, contemplatif ; 4 = ne s'arrête jamais (Mad Max: Fury Road).
  - "spectacle" : 0 = quelques pièces, des dialogues ; 4 = démesure visuelle (Avatar).
  - "violence" : 0 = rien à l'écran ; 4 = crue, difficile à regarder.
  - "etrangete" : 0 = récit classique, attendu ; 4 = déroutant, ne ressemble à rien (Eraserhead).
  - "reflexion" : 0 = on n'y pense plus après ; 4 = on y repense des jours.

- "fin" : comment on en sort, sans rien divulguer : "heureuse", "douce-amère", "sombre" ou "ouverte".

- "facettes" : exactement six objets, un par type, dans cet ordre :
  "situation" (ce qui s'y passe : un braquage, une enquête, une traque, une rencontre…),
  "personnages" (qui, et ce qui les lie : deux rivaux, un mentor et son élève, une famille…),
  "lieu_epoque" (où et quand),
  "ambiance" (ce qu'on ressent en le regardant),
  "forme" (comment c'est fait : montage, image, musique, construction du récit),
  "theme" (de quoi ça parle au fond).
  Chaque objet a trois champs :
  - "type" : un des six mots ci-dessus.
  - "etiquette" : l'idée générale, en 1 à 3 mots, en minuscules, sans article, au singulier quand c'est possible, telle qu'elle vaudrait pour beaucoup d'autres films. Choisis le mot le plus courant, celui qu'un autre rédacteur choisirait aussi. Exemples : "braquage", "duel flic voleur", "grande ville la nuit", "tension froide", "action réaliste", "obsession du métier".
  - "formule" : la même idée dite pour ce film précis, en 2 à 6 mots, en français, sans nom de personne, sans divulguer la fin, sans jugement de qualité, sans tiret cadratin. Exemple : "Un braquage préparé au millimètre".

Le résultat est un tableau JSON valide, un objet par film, dans l'ordre de la liste.
