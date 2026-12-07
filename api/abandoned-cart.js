'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  safeLogError
} = require('../lib/security');
const {
  validateAbandonedCartRequest,
  sanitizeForSheet,
  formatCaracasTimestamp,
  formatCaracasDisplayDate
} = require('../lib/validation');
const { callAppsScript } = require('../lib/appsScriptClient');

function createHandler(deps = {}) {
  const callBackend = deps.callAppsScript || callAppsScript;

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa POST.');
    }

    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'unauthorized', 'Origen no autorizado.');
    }

    const ip = getClientIp(req);
    const rl = checkRateLimit(`abandoned:${ip}`, 10, 5 * 60_000);
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Límite de solicitudes alcanzado.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, 'validation_error', err.message);
    }

    const check = validateAbandonedCartRequest(body);
    if (!check.valid) {
      return sendJson(res, 400, 'validation_error', check.errors.join(' '));
    }

    const input = check.value;
    const productosResumen = input.items.map((i) => `${i.nombre} x${i.cantidad}`).join(', ');

    try {
      const backendRes = await callBackend('abandoned_cart', {
        nombre: sanitizeForSheet(input.nombre, 100),
        telefono_normalizado: input.telefono_normalizado,
        telefono_display: sanitizeForSheet(input.telefono_display, 25),
        productos: sanitizeForSheet(productosResumen, 800),
        consentimiento_recordatorio: true,
        fecha_iso: formatCaracasTimestamp(),
        fecha_display: formatCaracasDisplayDate()
      });

      if (backendRes.status !== 'success') {
        return sendJson(res, 502, 'server_error', 'No se pudo registrar el recordatorio.');
      }

      return sendJson(res, 200, 'success', 'Recordatorio de carrito registrado con consentimiento.');
    } catch (err) {
      safeLogError('api/abandoned-cart', err);
      return sendJson(res, 502, 'server_error', 'Servicio temporalmente no disponible.');
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
