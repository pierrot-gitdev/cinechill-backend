/* ===================================================================== *
 *  Les fiches de films et de séries : les relire dans Firestore
 *
 *  `filmFichesPack/current` : le paquet des moteurs (étiquettes et mesures
 *  de chaque film fiché), relu une fois par instance puis regardé toutes les
 *  dix minutes. `filmFiches/{id}` : la fiche entière d'un film, formules
 *  comprises, lue pour le film de départ seulement.
 *
 *  Les séries ont les leurs, `seriesFichesPack/current` et
 *  `seriesFiches/{id}`, sous la même forme. Jamais ensemble : un film et une
 *  série peuvent porter le même identifiant TMDB.
 *
 *  Tous sont écrits par `scripts/fiches-import.mjs`, depuis le dépôt
 *  (`fiches/`). Aucune donnée personnelle n'y entre ; les règles Firestore
 *  n'y donnent accès qu'au serveur.
 * ===================================================================== */

import {Firestore} from 'firebase-admin/firestore';
import {FilmFiche, decodePack, filmFicheOf} from './facettes';

const PACK = 'filmFichesPack/current';
const SERIES_PACK = 'seriesFichesPack/current';
const FICHES = 'filmFiches';
/** Le temps entre deux coups d'œil à un paquet, dans une instance. */
const RECHECK_MS = 10 * 60 * 1000;

/**
 * Un paquet gardé en mémoire d'instance. Sans paquet (pas encore importé, ou
 * d'un autre format), la lecture rend null : la question des facettes n'est
 * pas posée et les moteurs classent comme avant.
 * @param {string} path Le document du paquet.
 * @return {Function} La lecture.
 */
function packReader(
    path: string,
): (db: Firestore) => Promise<Map<number, FilmFiche> | null> {
  let cached: {fiches: Map<number, FilmFiche>; builtAt: unknown} | null = null;
  let checkedAt = 0;
  let loading: Promise<Map<number, FilmFiche> | null> | null = null;
  return async (db) => {
    if (cached && Date.now() - checkedAt < RECHECK_MS) return cached.fiches;
    if (loading) return loading;
    loading = (async () => {
      try {
        const snap = await db.doc(path).get();
        checkedAt = Date.now();
        if (!snap.exists) {
          cached = null;
          return null;
        }
        const builtAt = snap.get('builtAt') ?? null;
        if (cached && cached.builtAt === builtAt) return cached.fiches;
        const fiches = decodePack(snap.data());
        cached = fiches ? {fiches, builtAt} : null;
        return fiches;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };
}

/** Le paquet des films. */
export const loadFichePack = packReader(PACK);
/** Le paquet des séries. */
export const loadSeriesFichePack = packReader(SERIES_PACK);

/**
 * La fiche entière d'un film, formules comprises.
 * @param {Firestore} db Firestore.
 * @param {number} id Le film.
 * @return {Promise<?FilmFiche>} La fiche, ou null s'il n'en a pas.
 */
export async function readFilmFiche(
    db: Firestore, id: number,
): Promise<FilmFiche | null> {
  const snap = await db.collection(FICHES).doc(String(id)).get();
  return snap.exists ? filmFicheOf(snap.data()) : null;
}
