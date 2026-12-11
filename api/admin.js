'use strict';

const {
  getClientIp,
  checkRateLimit,
  readJsonBody,
  sendJson,
  verifyAdminAuthorization,
  safeLogError
} = require('./_lib/security');
const {
  ORDER_STATES,
  COUPON_STATES,
  normalizePhone,
  cleanText,
  sanitizeForSheet,
  isValidEmail,
  isValidOrderCode,
  isValidCouponCode,
  formatCaracasTimestamp
} = require('./_lib/validation');
const { callAppsScript } = require('./_lib/appsScriptClient');

const ALLOWED_ADMIN_ACTIONS = new Set([
  'confirm_payment',
  'update_status',
  'cancel_order',
  'refund_order',
  'adjust_points',
  'manage_coupon',
  'verify_account_email',
  'create_direct_sale',
  'register_installment',
  'add_items_to_order'
]);

function createHandler(deps = {}) {
  const callBackend = deps.callAppsScript || callAppsScript;
  const getEnv = deps.getEnv || (() => process.env);

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa POST.');
    }

    const env = getEnv();
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`admin:${ip}`, 30, 60_000, {
      env,
      failClosed: true
    });
    if (rl.storeUnavailable) {
      return sendJson(
        res,
        503,
        'server_error',
        'Servicio de control de tasa administrativo temporalmente no disponible.',
        null,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas solicitudes administrativas.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    if (!verifyAdminAuthorization(req, env.ADMIN_API_SECRET)) {
      return sendJson(res, 401, 'unauthorized', 'Operación administrativa no autorizada.');
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      return sendJson(res, err.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, 'validation_error', err.message);
    }

    const action = String(body?.action || '').trim().toLowerCase();
    if (!ALLOWED_ADMIN_ACTIONS.has(action)) {
      return sendJson(res, 400, 'validation_error', 'Operación administrativa desconocida.');
    }

    const operador = sanitizeForSheet(body?.operador || 'ADMIN_API', 80);
    const motivo = sanitizeForSheet(body?.motivo || '', 250);
    const nowIso = formatCaracasTimestamp();

    let payload = { operador, motivo, fecha_iso: nowIso };

    if (['confirm_payment', 'update_status', 'cancel_order', 'refund_order'].includes(action)) {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      payload.codigo_pedido = codigoPedido;

      if (action === 'update_status') {
        const nuevoEstado = cleanText(body?.estado, 40);
        if (!ORDER_STATES.includes(nuevoEstado)) {
          return sendJson(res, 400, 'validation_error', `Estado inválido. Permitidos: ${ORDER_STATES.join(', ')}.`);
        }
        payload.estado = nuevoEstado;
        payload.guia = sanitizeForSheet(body?.guia || '', 80);
        payload.exceptional_override = Boolean(body?.exceptional_override);
        if (payload.exceptional_override && !motivo) {
          return sendJson(res, 400, 'validation_error', 'Una transición excepcional requiere indicar un motivo auditable.');
        }
      }

      if (action === 'confirm_payment') {
        payload.referencia_verificada = sanitizeForSheet(body?.referencia_verificada || '', 60);
      }
    } else if (action === 'adjust_points') {
      const telefonoNorm = normalizePhone(body?.telefono);
      const delta = Number(body?.puntos_delta);
      if (!telefonoNorm) {
        return sendJson(res, 400, 'validation_error', 'Teléfono del cliente inválido.');
      }
      if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 10000) {
        return sendJson(res, 400, 'validation_error', 'Los puntos de ajuste deben ser un entero no cero razonable.');
      }
      if (!motivo) {
        return sendJson(res, 400, 'validation_error', 'Debes indicar el motivo del ajuste de puntos.');
      }
      payload.telefono_normalizado = telefonoNorm;
      payload.puntos_delta = delta;
      payload.codigo_pedido = body?.codigo_pedido ? cleanText(body.codigo_pedido, 64).toUpperCase() : '';
    } else if (action === 'manage_coupon') {
      const op = String(body?.operacion || 'create').trim().toLowerCase();
      if (!['create', 'update_status'].includes(op)) {
        return sendJson(res, 400, 'validation_error', 'Operación de cupón inválida (create | update_status).');
      }
      const codigo = cleanText(body?.codigo, 32).toUpperCase();
      if (!isValidCouponCode(codigo)) {
        return sendJson(res, 400, 'validation_error', 'Código de cupón inválido.');
      }
      payload.operacion = op;
      payload.codigo = codigo;

      if (op === 'create') {
        const telefonoNorm = normalizePhone(body?.telefono);
        const descuentoUSD = Number(body?.descuento_usd);
        const minCompraUSD = Number(body?.min_compra_usd || 0);
        const vence = cleanText(body?.vence || '', 20);
        if (!telefonoNorm) return sendJson(res, 400, 'validation_error', 'Teléfono del cliente inválido.');
        if (!Number.isFinite(descuentoUSD) || descuentoUSD <= 0 || descuentoUSD > 500) {
          return sendJson(res, 400, 'validation_error', 'Monto de descuento inválido.');
        }
        if (!Number.isFinite(minCompraUSD) || minCompraUSD < 0) {
          return sendJson(res, 400, 'validation_error', 'Compra mínima inválida.');
        }
        if (vence && !/^\d{4}-\d{2}-\d{2}$/.test(vence)) {
          return sendJson(res, 400, 'validation_error', 'La fecha de vencimiento debe ser AAAA-MM-DD.');
        }
        payload.telefono_normalizado = telefonoNorm;
        payload.descuento_usd = Math.round(descuentoUSD * 100) / 100;
        payload.min_compra_usd = Math.round(minCompraUSD * 100) / 100;
        payload.vence = vence;
        payload.restricciones = sanitizeForSheet(body?.restricciones || '', 200);
      } else {
        const estado = cleanText(body?.estado, 24);
        if (!COUPON_STATES.includes(estado)) {
          return sendJson(res, 400, 'validation_error', `Estado de cupón inválido. Permitidos: ${COUPON_STATES.join(', ')}.`);
        }
        payload.estado = estado;
      }
    } else if (action === 'verify_account_email') {
      const telefonoNorm = normalizePhone(body?.telefono);
      const email = String(body?.email || '').trim().toLowerCase();
      if (!telefonoNorm) {
        return sendJson(res, 400, 'validation_error', 'Teléfono del cliente inválido.');
      }
      if (!isValidEmail(email)) {
        return sendJson(res, 400, 'validation_error', 'Correo electrónico inválido.');
      }
      payload.telefono_normalizado = telefonoNorm;
      payload.email = sanitizeForSheet(email, 150);
      payload.verified = body?.verified !== false;
    } else if (action === 'create_direct_sale') {
      const cliente = sanitizeForSheet(body?.cliente || '', 100);
      if (cliente.length < 2) {
        return sendJson(res, 400, 'validation_error', 'Ingresa el nombre del cliente (mínimo 2 caracteres).');
      }
      const rawTel = String(body?.telefono || '').trim();
      const telNorm = rawTel ? normalizePhone(rawTel) : '';
      if (rawTel && !telNorm) {
        return sendJson(res, 400, 'validation_error', 'Teléfono del cliente inválido.');
      }
      if (!Array.isArray(body?.items) || body.items.length === 0 || body.items.length > 30) {
        return sendJson(res, 400, 'validation_error', 'La venta directa debe incluir entre 1 y 30 artículos.');
      }
      payload.cliente = cliente;
      payload.telefono = telNorm;
      payload.items = body.items.map((it) => ({
        id: cleanText(it?.id || '', 60),
        nombre: sanitizeForSheet(it?.nombre || '', 120),
        talla: sanitizeForSheet(it?.talla || '', 40),
        cantidad: Number(it?.cantidad || 0),
        precio_usd: Number(it?.precio_usd || 0),
        descontar_stock: it?.descontar_stock !== false
      }));
      payload.descuento_usd = Number(body?.descuento_usd || 0);
      payload.envio_usd = Number(body?.envio_usd || 0);
      payload.tasa_bcv = Number(body?.tasa_bcv || 0);
      payload.monto_bs = Number(body?.monto_bs || 0);
      payload.abono_inicial_usd = Number(body?.abono_inicial_usd || 0);
      payload.metodo_pago = sanitizeForSheet(body?.metodo_pago || 'Efectivo / Divisas', 50);
      payload.referencia = sanitizeForSheet(body?.referencia || '', 60);
      payload.agencia_envio = sanitizeForSheet(body?.agencia_envio || 'Retiro en Tienda', 60);
      payload.direccion = sanitizeForSheet(body?.direccion || 'Retiro en Tienda', 220);
      payload.vendedor = sanitizeForSheet(body?.vendedor || 'VENTA_DIRECTA', 60);
      payload.fecha_limite = cleanText(body?.fecha_limite || '', 20);
      payload.nota = sanitizeForSheet(body?.nota || '', 200);
    } else if (action === 'register_installment') {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      const montoUSD = Number(body?.monto_usd || 0);
      const montoBS = Number(body?.monto_bs || 0);
      const tasaBCV = Number(body?.tasa_bcv || 0);
      if (!(montoUSD > 0) && !(montoBS > 0 && tasaBCV > 0)) {
        return sendJson(res, 400, 'validation_error', 'Indica un monto de abono válido en USD (o Bs + tasa BCV).');
      }
      payload.codigo_pedido = codigoPedido;
      payload.monto_usd = montoUSD;
      payload.monto_bs = montoBS;
      payload.tasa_bcv = tasaBCV;
      payload.metodo_pago = sanitizeForSheet(body?.metodo_pago || 'Pago Móvil', 50);
      payload.referencia = sanitizeForSheet(body?.referencia || '', 60);
      payload.nota = sanitizeForSheet(body?.nota || '', 200);
    } else if (action === 'add_items_to_order') {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      if (!Array.isArray(body?.items) || body.items.length === 0 || body.items.length > 30) {
        return sendJson(res, 400, 'validation_error', 'Debes incluir entre 1 y 30 artículos adicionales.');
      }
      payload.codigo_pedido = codigoPedido;
      payload.items = body.items.map((it) => ({
        id: cleanText(it?.id || '', 60),
        nombre: sanitizeForSheet(it?.nombre || '', 120),
        talla: sanitizeForSheet(it?.talla || '', 40),
        cantidad: Number(it?.cantidad || 0),
        precio_usd: Number(it?.precio_usd || 0),
        descontar_stock: it?.descontar_stock !== false
      }));
      payload.descuento_usd = Number(body?.descuento_usd || 0);
      payload.abono_adicional_usd = Number(body?.abono_adicional_usd || 0);
      payload.monto_bs = Number(body?.monto_bs || 0);
      payload.tasa_bcv = Number(body?.tasa_bcv || 0);
      payload.metodo_pago = sanitizeForSheet(body?.metodo_pago || 'Pago Móvil', 50);
      payload.referencia = sanitizeForSheet(body?.referencia || '', 60);
      payload.nota = sanitizeForSheet(body?.nota || '', 200);
    }

    try {
      const backendRes = await callBackend(`admin_${action}`, payload, {
        adminSecret: env.ADMIN_API_SECRET
      });

      if (backendRes.status !== 'success') {
        const httpCode =
          backendRes.status === 'not_found'
            ? 404
            : backendRes.status === 'unauthorized'
              ? 403
              : backendRes.status === 'conflict'
                ? 409
                : backendRes.status === 'rate_limited'
                  ? 429
                  : backendRes.status === 'validation_error'
                    ? 400
                    : 502;
        return sendJson(res, httpCode, backendRes.status, backendRes.message || 'Operación administrativa rechazada.');
      }

      return sendJson(res, 200, 'success', backendRes.message || 'Operación administrativa ejecutada.', backendRes.data || null);
    } catch (err) {
      safeLogError(`api/admin:${action}`, err);
      return sendJson(res, 502, 'server_error', 'Error ejecutando la operación administrativa.');
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
