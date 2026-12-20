'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  safeLogError
} = require('./_lib/security');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate
} = require('./_lib/catalog');
const {
  parseUserQuery,
  searchVerifiedCatalog,
  runConciergeQuery
} = require('./_lib/conciergeEngine');
const { cleanText } = require('./_lib/validation');

const MAX_ASSISTANT_BODY_BYTES = 8 * 1024;

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;
  const fetchImpl = deps.fetchImpl || global.fetch;
  const env = deps.env || process.env;

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa POST.');
    }

    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'forbidden', 'Origen no permitido.');
    }

    const ip = getClientIp(req);
    const rl = await checkRateLimit(`assistant:${ip}`, 20, 60_000, { env });
    if (!rl.allowed) {
      return sendJson(
        res,
        429,
        'rate_limited',
        'Has hecho varias consultas seguidas. Espera unos segundos o escríbenos por WhatsApp.',
        null,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_ASSISTANT_BODY_BYTES);
    } catch (err) {
      if (err && err.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, 'validation_error', err.message);
      }
      return sendJson(res, 400, 'validation_error', 'Cuerpo JSON inválido.');
    }

    const rawMessage = typeof body?.message === 'string' ? body.message.trim() : '';
    const message = cleanText(rawMessage, 320);
    if (!message) {
      return sendJson(res, 400, 'validation_error', 'Escribe tu consulta para poder ayudarte.');
    }

    try {
      const result = await runConciergeQuery({
        message,
        history: body?.history,
        channel: 'web',
        getCatalog,
        getBcv,
        fetchImpl,
        env
      });

      return sendJson(res, 200, 'success', 'Respuesta del Asistente MAVIKO.', {
        reply: result.reply,
        mode: result.mode,
        escalateWhatsApp: result.escalateWhatsApp,
        whatsappUrl: result.whatsappUrl,
        bcvRate: result.bcvRate,
        products: result.products,
        suggestedChips: result.suggestedChips
      });
    } catch (err) {
      safeLogError('api/assistant', err);
      return sendJson(
        res,
        500,
        'server_error',
        'El asistente está temporalmente ocupado. Puedes escribirnos directo por WhatsApp.'
      );
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
handler.parseUserQuery = parseUserQuery;
handler.searchVerifiedCatalog = searchVerifiedCatalog;
module.exports = handler;
