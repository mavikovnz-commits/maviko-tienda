'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  safeLogError,
  getAuthenticatedSession,
  isSessionRevoked
} = require('./_lib/security');
const {
  normalizePhone,
  isValidCouponCode
} = require('./_lib/validation');
const { callAppsScript } = require('./_lib/appsScriptClient');

function createHandler(deps = {}) {
  const callBackend = deps.callAppsScript || callAppsScript;
  const getEnv = deps.getEnv || (() => process.env);
  const getSession = deps.getAuthenticatedSession || ((req) => getAuthenticatedSession(req, getEnv().SESSION_SECRET));

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa POST.');
    }

    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'unauthorized', 'Origen no autorizado.');
    }

    const env = getEnv();
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`coupons:${ip}`, 15, 60_000, { env });
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiados intentos de validación de cupón.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, 'validation_error', err.message);
    }

    const codigo = String(body?.codigo || '').trim().toUpperCase();
    if (!isValidCouponCode(codigo)) {
      return sendJson(res, 400, 'validation_error', 'El formato del cupón no es válido.');
    }

    const session = getSession(req);
    if (session && (await isSessionRevoked(session, { env }))) {
      return sendJson(res, 401, 'unauthorized', 'Tu sesión fue cerrada. Inicia sesión nuevamente.');
    }

    const telInput = normalizePhone(body?.telefono);
    const telefonoNorm = session?.sub || telInput;

    if (!telefonoNorm) {
      return sendJson(
        res,
        400,
        'validation_error',
        'Ingresa tu número de WhatsApp (o inicia sesión en Mi Cuenta) para validar tu cupón.'
      );
    }

    if (session && telInput && session.sub !== telInput) {
      return sendJson(res, 403, 'unauthorized', 'No puedes validar cupones pertenecientes a otro número.');
    }

    const subtotalUSD = Number(body?.subtotal_usd || 0);
    if (Number.isNaN(subtotalUSD) || subtotalUSD < 0) {
      return sendJson(res, 400, 'validation_error', 'Subtotal inválido.');
    }

    try {
      // Validación puramente comercial (nunca reenvía request_id para evitar atajos de idempotencia)
      const backendRes = await callBackend('validate_coupon', {
        codigo,
        telefono_normalizado: telefonoNorm,
        subtotal_usd: subtotalUSD
      });

      if (backendRes.status !== 'success' || !backendRes.data?.valid) {
        return sendJson(
          res,
          400,
          'validation_error',
          backendRes.message || 'Cupón inválido, vencido o no disponible para tu número.'
        );
      }

      return sendJson(res, 200, 'success', 'Cupón verificado en servidor.', {
        codigo: backendRes.data.codigo,
        descuentoUSD: Number(backendRes.data.descuentoUSD || 0),
        minCompraUSD: Number(backendRes.data.minCompraUSD || 0),
        vence: backendRes.data.vence || null
      });
    } catch (err) {
      safeLogError('api/coupons', err);
      return sendJson(res, 502, 'server_error', 'No se pudo verificar el cupón en este momento.');
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
