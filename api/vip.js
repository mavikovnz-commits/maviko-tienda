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
  validateVipSubscriptionRequest,
  sanitizeForSheet,
  formatCaracasTimestamp,
  formatCaracasDisplayDate
} = require('./_lib/validation');
const { callAppsScript } = require('./_lib/appsScriptClient');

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
    const rl = await checkRateLimit(`vip:${ip}`, 8, 60_000);
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas solicitudes. Intenta más tarde.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, 'validation_error', err.message);
    }

    const check = validateVipSubscriptionRequest(body);
    if (!check.valid) {
      return sendJson(res, 400, 'validation_error', check.errors.join(' '));
    }

    const input = check.value;
    try {
      const backendRes = await callBackend('subscribe_vip', {
        nombre: sanitizeForSheet(input.nombre, 100),
        telefono_normalizado: input.telefono_normalizado,
        telefono_display: sanitizeForSheet(input.telefono_display, 25),
        email: sanitizeForSheet(input.email, 150),
        interes: input.interes,
        consentimiento_marketing: true,
        fecha_aceptacion_iso: formatCaracasTimestamp(),
        fecha_display: formatCaracasDisplayDate()
      });

      if (backendRes.status !== 'success') {
        const httpCode = backendRes.status === 'validation_error' ? 400 : 502;
        return sendJson(res, httpCode, backendRes.status, backendRes.message || 'No se pudo completar el registro VIP.');
      }

      const yaRegistrado = Boolean(backendRes.data?.alreadySubscribed);
      const puntosOtorgados = Number(backendRes.data?.welcomePointsGranted || 0);

      return sendJson(
        res,
        200,
        'success',
        yaRegistrado
          ? 'Tu número ya está registrado en MAVIKO Club. El bono de bienvenida se entrega una sola vez.'
          : `¡Bienvenido a MAVIKO Club! Sumaste +${puntosOtorgados} puntos de bienvenida.`,
        {
          alreadySubscribed: yaRegistrado,
          welcomePointsGranted: puntosOtorgados
        }
      );
    } catch (err) {
      safeLogError('api/vip', err);
      return sendJson(res, 502, 'server_error', 'No se pudo registrar tu suscripción VIP en este momento.');
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
