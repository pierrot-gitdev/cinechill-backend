/* ===================================================================== *
 *  Les réponses compressées
 *
 *  Cloud Run envoie ce qu'on lui donne : sans ce module, la liste des
 *  plateformes partait en 53 Ko au lieu de 18 (17 décembre 2026). L'app n'a
 *  rien à faire, `URLSession` demande le gzip et le défait toute seule.
 * ===================================================================== */

import {gzipSync} from 'zlib';
import {Request} from 'firebase-functions/v2/https';
import {Response} from 'express';

/** En dessous, la réponse tient déjà dans un paquet réseau. */
const MIN_BYTES = 1400;

/**
 * Fait passer par gzip les réponses JSON de cette requête, quand le client
 * l'accepte et qu'elles en valent la peine.
 *
 * La compression est faite d'un trait (une à deux millisecondes pour les
 * plus grosses) : la réponse est donc partie quand `json` rend la main, comme
 * avec Express, et un `catch` qui répond 500 ne peut pas la doubler.
 * @param {Request} req La requête.
 * @param {Response} res Sa réponse.
 */
export function compressJSON(req: Request, res: Response): void {
  const plain = res.json.bind(res);
  res.json = (body?: unknown): Response => {
    const text = JSON.stringify(body);
    if (typeof text !== 'string' || Buffer.byteLength(text) < MIN_BYTES) {
      return plain(body);
    }
    // La même adresse rend deux corps différents : un cache doit le savoir.
    res.vary('Accept-Encoding');
    if (!req.acceptsEncodings('gzip')) return plain(body);
    res.set('Content-Encoding', 'gzip');
    res.set('Content-Type', 'application/json; charset=utf-8');
    return res.send(gzipSync(text));
  };
}
