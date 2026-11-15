# Consigne de la seconde passe (version 1, s'ajoute à la consigne version 3)

Ces films, tu ne les connaissais pas assez de mémoire. Cette fois, on te donne ce que TMDB en dit : le fichier `contexte/res-NNNN.json`, un objet par film, dans l'ordre du lot (résumé en français, slogan, genres, mots-clés en anglais, réalisation, acteurs principaux, pays, durée, date de sortie).

Applique la consigne version 3 en entier (`consigne.md`), avec les changements suivants. Ils l'emportent sur elle là où ils la contredisent.

## Ce sur quoi tu t'appuies
- Le contexte TMDB d'abord, ta mémoire ensuite. Si tu connais le film, ta mémoire peut compléter ; si elle contredit le résumé, suis le résumé.
- Le contexte sert à identifier le film sans erreur : la réalisation, les acteurs et l'année tranchent entre homonymes.
- N'invente rien qui ne se déduise pas du contexte ou de ce que tu sais vraiment. Un détail précis que rien ne soutient n'a pas sa place dans une formule.

## `connu`
Le sens change :
- `2` : le contexte (avec ta mémoire s'il y a lieu) suffit pour remplir toute la fiche avec assurance : l'histoire, le lieu, l'époque, les personnages, et l'ambiance se lisent dans le résumé, le slogan, les genres et les mots-clés.
- `1` : l'histoire est claire, mais l'ambiance ou les mesures restent en partie devinées (résumé très court, ton ambigu).
- `0` : le contexte est vide ou trop pauvre pour dire de quoi parle le film.

## Les mesures et l'ambiance
Elles se lisent dans le ton du résumé, les genres, les mots-clés et le slogan. Une comédie romantique de Noël n'a ni violence ni noirceur ; un film d'horreur a de la tension. Quand le contexte ne permet pas de trancher, reste au milieu de l'échelle (1 ou 2) plutôt que d'aller aux extrêmes.

## `source`
Ajoute à chaque fiche le champ `"source": "tmdb"`.

## Le reste
Même vocabulaire, mêmes nombres de facettes par type, mêmes formules (2 à 8 mots, en français, sans nom de personne, sans divulguer la fin, sans tiret long), même champ `manque` facultatif.
