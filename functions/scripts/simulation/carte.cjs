'use strict';
const {LIB} = require('./paths.cjs');
const {readFileSync} = require('node:fs');
const M = require(LIB + '/carte/model.js');
exports.loadCarte = () => {
  const raw = JSON.parse(readFileSync('carte.json', 'utf8'));
  return {
    raw,
    carte: M.decodeCarte({
      manifest: raw.manifest,
      chunks: raw.chunks.map((c) => Buffer.from(c, 'base64')),
    }),
  };
};
