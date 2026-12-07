'use strict';

const crypto = require('crypto');
const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  sha256Hex,
  createSessionToken,
  getAuthenticatedSession,
  buildSessionCookieHeader,
  buildClearSessionCookieHeader,
  isRequestSecure,
  safeLogError
} = require('../lib/security');
const {
  normalizePhone,
  formatPhoneForDisplay,
  isValidEmail,
  formatCaracasTimestamp
} = require('../lib/validation');
const { callAppsScript } = require('../lib/appsScriptClient');

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos
const OTP_MAX_ATTEMPTS = 5;

async function sendOtpViaWhatsAppCloud(phoneNormalized, otpCode, env, fetchImpl = fetch) {
  const token = env.WHATSAPP_CLOUD_TOKEN;
  const phoneId = env.WHATSAPP_CLOUD_PHONE_NUMBER_ID;
  const template = env.WHATSAPP_OTP_TEMPLATE_NAME;

  if (!token || !phoneId || !template) {
    const err = new Error('WhatsApp Cloud API no está configurada.');
    err.code = 'OTP_CHANNEL_NOT_CONFIGURED';
    throw err;
  }

  const toNumber = phoneNormalized.length === 10 && phoneNormalized.startsWith('4')
    ? `58${phoneNormalized}`
    : phoneNormalized;

  const resp = await fetchImpl(`https://graph.facebook.com/v20.0/${encodeURIComponent(phoneId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toNumber,
      type: 'template',
      template: {
        name: template,
        language: { code: 'es' },
        components: [
          {
            type: 'body',
            parameters: [{ type: 'text', text: otpCode }]
          }
        ]
      }
    })
  });

  if (!resp.ok) {
    throw new Error(`WhatsApp Cloud HTTP ${resp.status}`);
  }
}

function createHandler(deps = {}) {
  const callBackend = deps.callAppsScript || callAppsScript;
  const getEnv = deps.getEnv || (() => process.env);
  const fetchImpl = deps.fetchImpl || fetch;
  const getSession = deps.getAuthenticatedSession || ((req) => getAuthenticatedSession(req, getEnv().SESSION_SECRET));

  return async function handler(req, res) {
    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'unauthorized', 'Origen no autorizado.');
    }

    const env = getEnv();
    const ip = getClientIp(req);

    // ---- GET /api/account: requiere sesión HttpOnly verificada en servidor ----
    if (req.method === 'GET') {
      const rl = checkRateLimit(`account-me:${ip}`, 30, 60_000);
      if (!rl.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Demasiadas consultas.', null, {
          'Retry-After': String(rl.retryAfterSec)
        });
      }

      const session = getSession(req);
      if (!session || !session.sub) {
        return sendJson(
          res,
          401,
          'unauthorized',
          'Debes verificar tu identidad mediante código de verificación para consultar tus pedidos y puntos.'
        );
      }

      // Nunca permitir consultar el teléfono de otro cliente vía query string
      const urlObj = new URL(req.url || '/api/account', 'http://localhost');
      const queryTel = urlObj.searchParams.get('telefono');
      if (queryTel && normalizePhone(queryTel) !== session.sub) {
        return sendJson(res, 403, 'unauthorized', 'No tienes permiso para consultar información de otro número.');
      }

      try {
        const backendRes = await callBackend('get_account_summary', {
          telefono_normalizado: session.sub
        });

        if (backendRes.status !== 'success') {
          return sendJson(res, 502, 'server_error', backendRes.message || 'No se pudo consultar tu cuenta.');
        }

        return sendJson(res, 200, 'success', 'Cuenta sincronizada.', {
          authenticated: true,
          telefono: formatPhoneForDisplay(session.sub),
          puntosTotales: Number(backendRes.data?.puntosTotales || 0),
          cupones: Array.isArray(backendRes.data?.cupones) ? backendRes.data.cupones : [],
          pedidos: Array.isArray(backendRes.data?.pedidos) ? backendRes.data.pedidos : []
        });
      } catch (err) {
        safeLogError('api/account:get', err);
        return sendJson(res, 502, 'server_error', 'No pudimos sincronizar tu cuenta en este momento.');
      }
    }

    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido.');
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, 'validation_error', err.message);
    }

    const action = String(body?.action || '').trim().toLowerCase();

    // ---- POST action=logout ----
    if (action === 'logout') {
      const clearCookie = buildClearSessionCookieHeader(isRequestSecure(req));
      return sendJson(res, 200, 'success', 'Sesión cerrada correctamente.', null, {
        'Set-Cookie': clearCookie
      });
    }

    // ---- POST action=request_otp ----
    if (action === 'request_otp') {
      const rlIp = checkRateLimit(`otp-req-ip:${ip}`, 6, 15 * 60_000);
      if (!rlIp.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Demasiadas solicitudes de código. Espera unos minutos.', null, {
          'Retry-After': String(rlIp.retryAfterSec)
        });
      }

      const telefonoNorm = normalizePhone(body?.telefono);
      if (!telefonoNorm) {
        return sendJson(res, 400, 'validation_error', 'Ingresa un número de WhatsApp válido (Ej: 04121234567).');
      }

      const rlPhone = checkRateLimit(`otp-req-phone:${telefonoNorm}`, 3, 15 * 60_000);
      if (!rlPhone.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Ya enviamos códigos recientes a este número. Espera antes de solicitar otro.', null, {
          'Retry-After': String(rlPhone.retryAfterSec)
        });
      }

      const emailInput = body?.email ? String(body.email).trim().toLowerCase() : '';
      if (emailInput && !isValidEmail(emailInput)) {
        return sendJson(res, 400, 'validation_error', 'El correo electrónico ingresado no es válido.');
      }

      const channel = (env.OTP_CHANNEL || 'email').trim().toLowerCase();
      if (channel === 'email' && !emailInput) {
        return sendJson(
          res,
          400,
          'validation_error',
          'Ingresa tu correo electrónico asociado para enviarte el código de verificación de 6 dígitos.'
        );
      }

      const otpCode = String(crypto.randomInt(100000, 1000000));
      const otpSalt = crypto.randomBytes(16).toString('hex');
      const otpHash = sha256Hex(`${otpSalt}:${otpCode}`);
      const expiresAtIso = new Date(Date.now() + OTP_TTL_MS).toISOString();

      try {
        if (channel === 'whatsapp_cloud') {
          await sendOtpViaWhatsAppCloud(telefonoNorm, otpCode, env, fetchImpl);
        }

        const backendRes = await callBackend('create_otp', {
          telefono_normalizado: telefonoNorm,
          email: emailInput,
          otp_hash: otpHash,
          otp_salt: otpSalt,
          expires_at_iso: expiresAtIso,
          max_attempts: OTP_MAX_ATTEMPTS,
          channel,
          // Solo pasar el código a Apps Script cuando Apps Script realiza el envío por MailApp
          otp_delivery_code: channel === 'email' || channel === 'assisted' ? otpCode : '',
          created_at_iso: formatCaracasTimestamp()
        });

        if (backendRes.status !== 'success') {
          const httpCode = backendRes.status === 'validation_error' ? 400 : 502;
          return sendJson(
            res,
            httpCode,
            backendRes.status,
            backendRes.message || 'No se pudo generar el código de verificación.'
          );
        }

        return sendJson(res, 200, 'success', 'Código de verificación enviado. Expira en 10 minutos.', {
          channel,
          expiresInSeconds: Math.floor(OTP_TTL_MS / 1000)
        });
      } catch (err) {
        safeLogError('api/account:request_otp', err);
        const msg =
          err.code === 'OTP_CHANNEL_NOT_CONFIGURED'
            ? 'El canal de envío OTP no está configurado todavía en el servidor.'
            : 'No pudimos enviar el código de verificación en este momento.';
        return sendJson(res, 502, 'server_error', msg);
      }
    }

    // ---- POST action=verify_otp ----
    if (action === 'verify_otp') {
      const rlIp = checkRateLimit(`otp-ver-ip:${ip}`, 12, 15 * 60_000);
      if (!rlIp.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Demasiados intentos fallidos. Espera 15 minutos.', null, {
          'Retry-After': String(rlIp.retryAfterSec)
        });
      }

      const telefonoNorm = normalizePhone(body?.telefono);
      const code = String(body?.codigo || '').replace(/\D/g, '');
      if (!telefonoNorm || code.length !== 6) {
        return sendJson(res, 400, 'validation_error', 'Ingresa tu WhatsApp y el código numérico de 6 dígitos.');
      }

      if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 16) {
        return sendJson(res, 500, 'server_error', 'Configuración de sesiones pendiente en el servidor.');
      }

      try {
        const backendRes = await callBackend('verify_otp', {
          telefono_normalizado: telefonoNorm,
          codigo: code,
          verified_at_iso: new Date().toISOString()
        });

        if (backendRes.status !== 'success' || !backendRes.data?.verified) {
          const codeStatus = backendRes.status === 'rate_limited' ? 'rate_limited' : 'unauthorized';
          const httpStatus = codeStatus === 'rate_limited' ? 429 : 401;
          return sendJson(
            res,
            httpStatus,
            codeStatus,
            backendRes.message || 'Código incorrecto, vencido o agotado.'
          );
        }

        const token = createSessionToken(telefonoNorm, env.SESSION_SECRET);
        const setCookie = buildSessionCookieHeader(token, undefined, isRequestSecure(req));

        return sendJson(
          res,
          200,
          'success',
          'Identidad verificada correctamente.',
          {
            authenticated: true,
            telefono: formatPhoneForDisplay(telefonoNorm)
          },
          { 'Set-Cookie': setCookie }
        );
      } catch (err) {
        safeLogError('api/account:verify_otp', err);
        return sendJson(res, 502, 'server_error', 'No se pudo verificar el código en este momento.');
      }
    }

    return sendJson(res, 400, 'validation_error', 'Acción de cuenta no reconocida.');
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
