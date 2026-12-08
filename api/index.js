'use strict';
// Vercel serverless function. vercel.json rewrites every /api/* request here with ?__path=<rest>.
const { handleApi } = require('../server/app');

module.exports = (req, res) => handleApi(req, res);
