'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  safeLogError,
  hashCanonicalPayload,
  getAuthenticatedSession,
  isSessionRevoked
} = require('./_lib/security');
const {
  validateOrderRequest,
  validateReportPaymentRequest,
  generateOrderCode,
  sanitizeForSheet,
  formatCaracasTimestamp,
  formatCaracasDisplayDate
} = require('./_lib/validation');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate,
  priceAndValidateOrder
} = require('./_lib/catalog');
const { callAppsScript } = require('./_lib/appsScriptClient');

function buildOrderPayloadHash(orderInput) {
  return hashCanonicalPayload({
    cliente: orderInput.cliente,
    telefono_normalizado: orderInput.telefono_normalizado,
    metodo_pago: orderInput.metodo_pago,
    referencia: orderInput.referencia || '',
    agencia_envio: orderInput.agencia_envio,
    direccion: orderInput.direccion,
    fecha_encargo: orderInput.fecha_encargo || '',
    plan_encargo: orderInput.plan_encargo || '',
    cupon: orderInput.cupon || '',
    items: (orderInput.items || []).map((i) => ({
      id: i.id,
      talla: i.talla || '',
      cantidad: i.cantidad,
      modalidad: i.modalidad
    }))
  });
}

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;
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
    const rl = await checkRateLimit(`orders:${ip}`, 12, 60_000, { env });
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas solicitudes de pedido. Espera un momento.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return sendJson(res, status, 'validation_error', err.message);
    }

    const action = String(body?.action || 'create').trim().toLowerCase();

    // ---- ACCIÓN: REPORTAR PAGO DE UN PEDIDO EXISTENTE ----
    if (action === 'report_payment') {
      const check = validateReportPaymentRequest(body);
      if (!check.valid) {
        return sendJson(res, 400, 'validation_error', check.errors.join(' '));
      }
      const session = getSession(req);
      if (session) {
        if (await isSessionRevoked(session, { env })) {
          return sendJson(res, 401, 'unauthorized', 'Tu sesión fue cerrada. Inicia sesión nuevamente.');
        }
        if (session.sub !== check.value.telefono_normalizado) {
          return sendJson(res, 403, 'unauthorized', 'No puedes reportar pagos de otro número telefónico.');
        }
      }

      try {
        const backendRes = await callBackend('report_payment', {
          codigo_pedido: check.value.codigo_pedido,
          telefono_normalizado: check.value.telefono_normalizado,
          referencia: sanitizeForSheet(check.value.referencia, 40),
          metodo_pago: check.value.metodo_pago,
          fecha_reporte_iso: formatCaracasTimestamp()
        });

        if (backendRes.status !== 'success') {
          const httpCode = backendRes.status === 'not_found' ? 404 : backendRes.status === 'unauthorized' ? 403 : 400;
          return sendJson(res, httpCode, backendRes.status, backendRes.message || 'No se pudo reportar el pago.');
        }

        return sendJson(res, 200, 'success', 'Pago reportado correctamente. Queda pendiente de verificación administrativa.', {
          codigo_pedido: backendRes.data?.codigo_pedido || check.value.codigo_pedido,
          estado: backendRes.data?.estado || 'Pago reportado'
        });
      } catch (err) {
        safeLogError('api/orders:report_payment', err);
        return sendJson(res, 502, 'server_error', 'No se pudo registrar el reporte de pago en este momento.');
      }
    }

    // ---- ACCIÓN: CREAR SOLICITUD DE PEDIDO (NUNCA CONFIRMA PAGO) ----
    if (action !== 'create') {
      return sendJson(res, 400, 'validation_error', 'Acción no reconocida.');
    }

    const validation = validateOrderRequest(body);
    if (!validation.valid) {
      return sendJson(res, 400, 'validation_error', validation.errors.join(' '));
    }
    const orderInput = validation.value;

    // Rate limit adicional por número telefónico normalizado
    const rlPhone = await checkRateLimit(`orders-phone:${orderInput.telefono_normalizado}`, 6, 5 * 60_000, { env });
    if (!rlPhone.allowed) {
      return sendJson(
        res,
        429,
        'rate_limited',
        'Has enviado varias solicitudes seguidas. Espera unos minutos antes de crear otro pedido.',
        null,
        { 'Retry-After': String(rlPhone.retryAfterSec) }
      );
    }

    const payloadHash = buildOrderPayloadHash(orderInput);

    try {
      // 1. Verificar idempotencia estricta (separada de la validación comercial de cupones)
      let recoveryOrderCode = '';
      const idemRes = await callBackend('check_idempotency', {
        request_id: orderInput.request_id,
        payload_hash: payloadHash,
        telefono_normalizado: orderInput.telefono_normalizado,
        cupon: orderInput.cupon || ''
      });

      if (idemRes.status === 'conflict') {
        return sendJson(
          res,
          409,
          'validation_error',
          idemRes.message || 'Este identificador de solicitud ya fue utilizado con datos diferentes.'
        );
      }

      if (idemRes.status === 'success' && idemRes.data?.idempotentReplay) {
        return sendJson(res, 200, 'success', 'Tu solicitud ya había sido registrada anteriormente.', {
          codigo_pedido: idemRes.data.codigo_pedido,
          estado: idemRes.data.estado,
          idempotentReplay: true,
          whatsappNumber: env.WHATSAPP_BUSINESS_NUMBER || '584127701750'
        });
      }

      if (idemRes.status === 'success' && idemRes.data?.recoverable && idemRes.data?.codigo_pedido) {
        recoveryOrderCode = String(idemRes.data.codigo_pedido);
      }

      // 2. Obtener catálogo oficial fresco (sin caché vieja) y tasa BCV oficial en servidor
      const [catalogRes, bcvRes] = await Promise.all([
        getCatalog({ forceRefresh: true }),
        getBcv().catch(() => ({ rate: 0 }))
      ]);

      if (!catalogRes || !Array.isArray(catalogRes.products) || catalogRes.products.length === 0) {
        return sendJson(
          res,
          503,
          'server_error',
          'No pudimos validar los precios vigentes del catálogo en este momento. Intenta nuevamente.'
        );
      }

      // 3. Validar cupón comercialmente en servidor (nunca usa Idempotency_Log como atajo)
      let couponValidated = null;
      if (orderInput.cupon) {
        const couponCheck = await callBackend('validate_coupon', {
          codigo: orderInput.cupon,
          telefono_normalizado: orderInput.telefono_normalizado,
          codigo_pedido_recuperacion: recoveryOrderCode
        });
        if (couponCheck.status !== 'success' || !couponCheck.data?.valid) {
          return sendJson(
            res,
            400,
            'validation_error',
            couponCheck.message || 'El cupón ingresado no es válido, está vencido o ya fue utilizado.'
          );
        }
        couponValidated = {
          codigo: couponCheck.data.codigo,
          descuentoUSD: Number(couponCheck.data.descuentoUSD || 0),
          minCompraUSD: Number(couponCheck.data.minCompraUSD || 0)
        };
      }

      // 4. Recalcular precios, stock, descuentos, envío y Bs en servidor
      const pricing = priceAndValidateOrder({
        items: orderInput.items,
        catalogProducts: catalogRes.products,
        agenciaEnvio: orderInput.agencia_envio,
        planEncargo: orderInput.plan_encargo,
        coupon: couponValidated,
        bcvRate: bcvRes.rate || 0
      });

      if (!pricing.valid) {
        return sendJson(res, 400, 'validation_error', pricing.errors.join(' '));
      }

      // 5. Reutilizar código en recuperación o generar código único nuevo (NUNCA "Pago confirmado")
      const codigoPedido = recoveryOrderCode || generateOrderCode();
      const estadoInicial = orderInput.referencia ? 'Pago reportado' : 'Pendiente de pago';
      const nowIso = formatCaracasTimestamp();
      const nowDisplay = formatCaracasDisplayDate();

      const formatItemLabel = (i) =>
        `${i.nombre}${i.talla ? ` (${i.talla})` : ''}${i.esExterno ? ' [Por cotizar]' : ''} [x${i.cantidad}]`;

      const productosInmTexto = pricing.itemsInmediatos.map(formatItemLabel).join(' | ');
      const productosEncTexto = pricing.itemsEncargo.map(formatItemLabel).join(' | ');
      const itemsInmediataReserva = pricing.itemsInmediatos.map((i) => ({
        id: i.id,
        nombre: sanitizeForSheet(i.nombre, 120),
        talla: i.talla || '',
        cantidad: i.cantidad
      }));

      // 6. Persistir en Google Sheets vía Apps Script con HMAC + LockService + Reserva Atómica de Stock/Cupón + Recuperación
      const backendRes = await callBackend('create_order', {
        request_id: orderInput.request_id,
        payload_hash: payloadHash,
        codigo_pedido: codigoPedido,
        estado_inicial: estadoInicial,
        fecha_iso: nowIso,
        fecha_display: nowDisplay,
        cliente: sanitizeForSheet(orderInput.cliente, 100),
        telefono_normalizado: orderInput.telefono_normalizado,
        telefono_display: sanitizeForSheet(orderInput.telefono_display, 25),
        email: sanitizeForSheet(orderInput.email, 150),
        metodo_pago: orderInput.metodo_pago,
        referencia: sanitizeForSheet(orderInput.referencia, 40),
        agencia_envio: orderInput.agencia_envio,
        direccion: sanitizeForSheet(orderInput.direccion, 220),
        plan_encargo: orderInput.plan_encargo,
        fecha_encargo: orderInput.fecha_encargo || 'Sin fecha definida',
        cupon: pricing.totals.cuponCodigo,
        descuento_usd: pricing.totals.descuentoUSD,
        envio_usd: pricing.totals.envioUSD,
        subtotal_usd: pricing.totals.subtotalUSD,
        total_usd: pricing.totals.totalUSD,
        total_inmediata_usd: pricing.totals.totalInmediataUSD,
        total_encargo_usd: pricing.totals.totalEncargoUSD,
        abono_encargo_usd: pricing.totals.abonoEncargoUSD,
        saldo_encargo_usd: pricing.totals.saldoEncargoUSD,
        tasa_bcv: pricing.totals.tasaBCV,
        total_bs: pricing.totals.totalBS,
        tiene_inmediata: pricing.itemsInmediatos.length > 0,
        tiene_encargo: pricing.itemsEncargo.length > 0,
        items_inmediata: itemsInmediataReserva,
        productos_inmediata: sanitizeForSheet(productosInmTexto, 1000),
        productos_encargo: sanitizeForSheet(productosEncTexto, 1000),
        vendedor: 'WEB_VERIFICADA'
      });

      if (backendRes.status !== 'success' || !backendRes.data?.confirmed) {
        const httpCode =
          backendRes.status === 'conflict'
            ? 409
            : backendRes.status === 'validation_error'
              ? 400
              : backendRes.status === 'rate_limited'
                ? 429
                : 502;
        return sendJson(
          res,
          httpCode,
          backendRes.status === 'conflict' ? 'validation_error' : backendRes.status || 'server_error',
          backendRes.message || 'No se pudo confirmar el registro del pedido. Intenta nuevamente.'
        );
      }

      return sendJson(
        res,
        200,
        'success',
        backendRes.data.idempotentReplay
          ? 'Tu solicitud ya había sido registrada anteriormente.'
          : 'Solicitud de pedido registrada correctamente.',
        {
          codigo_pedido: backendRes.data.codigo_pedido || codigoPedido,
          estado: backendRes.data.estado || estadoInicial,
          idempotentReplay: Boolean(backendRes.data.idempotentReplay),
          fecha: nowDisplay,
          totals: pricing.totals,
          items: pricing.pricedItems,
          whatsappNumber: env.WHATSAPP_BUSINESS_NUMBER || '584127701750'
        }
      );
    } catch (err) {
      safeLogError('api/orders:create', err, { requestId: orderInput.request_id });
      const msg =
        err.code === 'CONFIG_MISSING'
          ? 'El backend de pedidos aún no está configurado en el servidor.'
          : 'Ocurrió un error al registrar tu pedido. Tu bolsa se mantiene intacta para que puedas reintentar.';
      return sendJson(res, 502, 'server_error', msg);
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
