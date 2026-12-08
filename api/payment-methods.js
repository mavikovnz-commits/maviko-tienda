'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  sendJson
} = require('./_lib/security');

function maskCedula(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const digits = str.replace(/\D/g, '');
  if (digits.length < 4) return 'Consulte al confirmar pedido';
  const prefix = str.match(/^[VEJPGvejpg]-?/)?.[0]?.toUpperCase() || '';
  return `${prefix}***.***${digits.slice(-3)}`;
}

function createHandler(deps = {}) {
  const getEnv = deps.getEnv || (() => process.env);

  return async function handler(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa GET.');
    }

    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'unauthorized', 'Origen no autorizado.');
    }

    const env = getEnv();
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`payment-methods:${ip}`, 40, 60_000, { env });
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas consultas. Intenta en unos segundos.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    const urlObj = new URL(req.url || '/api/payment-methods', 'http://localhost');
    const context = urlObj.searchParams.get('context') === 'checkout' ? 'checkout' : 'info';

    const banco = (env.PAGO_MOVIL_BANCO || '').trim();
    const codigoBanco = (env.PAGO_MOVIL_CODIGO_BANCO || '').trim();
    const cedulaRaw = (env.PAGO_MOVIL_CEDULA || '').trim();
    const telefono = (env.PAGO_MOVIL_TELEFONO || '').trim();
    const zelleEmail = (env.ZELLE_EMAIL || '').trim();
    const zelleTitular = (env.ZELLE_TITULAR || '').trim();

    const pagoMovilConfigurado = Boolean(banco && cedulaRaw && telefono);
    const zelleConfigurado = Boolean(zelleEmail && zelleTitular);

    const data = {
      context,
      nota: 'Mostrar estos datos es solo informativo. Tu pago se confirma únicamente tras verificación bancaria del equipo MAVIKO.',
      pagoMovil: pagoMovilConfigurado
        ? {
            disponible: true,
            banco,
            codigoBanco,
            // En vista general no se expone la cédula completa; solo durante el paso de checkout
            cedula: context === 'checkout' ? cedulaRaw : maskCedula(cedulaRaw),
            cedulaEnmascarada: context !== 'checkout',
            telefono
          }
        : {
            disponible: false,
            mensaje: 'Solicita los datos de Pago Móvil por WhatsApp al enviar tu pedido.'
          },
      zelle: zelleConfigurado
        ? {
            disponible: true,
            correo: context === 'checkout' ? zelleEmail : 'Disponible al finalizar compra',
            titular: zelleTitular
          }
        : {
            disponible: false,
            mensaje: 'Solicita los datos de Zelle por WhatsApp al enviar tu pedido.'
          },
      efectivo: {
        disponible: true,
        descripcion: 'Pagas en divisas/efectivo al momento de la entrega acordada.'
      }
    };

    return sendJson(res, 200, 'success', 'Instrucciones de pago cargadas.', data);
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
