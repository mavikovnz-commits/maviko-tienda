'use strict';

const {
  isValidSecret,
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  timingSafeEqualStr,
  createStaffSessionToken,
  getAuthenticatedStaffSession,
  revokeStaffSessionFromRequest,
  isSessionRevoked,
  buildStaffSessionCookieHeader,
  buildClearStaffSessionCookieHeader,
  isRequestSecure,
  safeLogError
} = require('./_lib/security');
const {
  ORDER_STATES,
  normalizePhone,
  cleanText,
  sanitizeForSheet,
  isValidOrderCode,
  isValidRequestId,
  formatCaracasTimestamp
} = require('./_lib/validation');
const { fetchAuthoritativeBCVRate } = require('./_lib/catalog');
const { callAppsScript } = require('./_lib/appsScriptClient');

const SELLER_ALLOWED_ACTIONS = new Set([
  'create_direct_sale',
  'add_items_to_order',
  'edit_order',
  'register_installment',
  'generate_receipt'
]);

const ADMIN_ONLY_ACTIONS = new Set([
  'confirm_payment',
  'update_status',
  'cancel_order',
  'refund_order',
  'manage_staff'
]);

function normalizeUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40);
}

function mapBackendHttpStatus(status) {
  if (status === 'not_found') return 404;
  if (status === 'unauthorized') return 403;
  if (status === 'conflict') return 409;
  if (status === 'rate_limited') return 429;
  if (status === 'validation_error') return 400;
  return 502;
}

function createHandler(deps = {}) {
  const callBackend = deps.callAppsScript || callAppsScript;
  const getBcvRate = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;
  const getEnv = deps.getEnv || (() => process.env);
  const fetchImpl = deps.fetchImpl || fetch;

  return async function handler(req, res) {
    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'unauthorized', 'Origen no autorizado.');
    }

    const env = getEnv();
    const ip = getClientIp(req);

    // ---- GET /api/staff: sesión verificada + resumen operativo + ventas + catálogo ----
    if (req.method === 'GET') {
      const rl = await checkRateLimit(`staff-get:${ip}`, 40, 60_000, { env, fetchImpl });
      if (!rl.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Demasiadas consultas.', null, {
          'Retry-After': String(rl.retryAfterSec)
        });
      }

      const session = getAuthenticatedStaffSession(req, env.SESSION_SECRET);
      if (!session || !session.sub) {
        return sendJson(res, 401, 'unauthorized', 'Inicia sesión con tu usuario de equipo MAVIKO.');
      }

      if (await isSessionRevoked(session, { env, fetchImpl })) {
        const clearCookie = buildClearStaffSessionCookieHeader(isRequestSecure(req));
        return sendJson(res, 401, 'unauthorized', 'Tu sesión fue cerrada. Inicia sesión nuevamente.', null, {
          'Set-Cookie': clearCookie
        });
      }

      const urlObj = new URL(req.url || '/api/staff', 'http://localhost');
      const filter = cleanText(urlObj.searchParams.get('filter') || 'all', 20).toLowerCase();
      const q = cleanText(urlObj.searchParams.get('q') || '', 80);
      const includeCatalog = urlObj.searchParams.get('catalog') !== '0';

      try {
        const backendRes = await callBackend(
          'admin_list_orders',
          {
            filter: ['all', 'open', 'web_pending'].includes(filter) ? filter : 'all',
            q,
            limit: 120,
            include_catalog: includeCatalog,
            session_jti: session.jti || ''
          },
          { adminSecret: env.ADMIN_API_SECRET }
        );

        if (backendRes.status === 'unauthorized') {
          const clearCookie = buildClearStaffSessionCookieHeader(isRequestSecure(req));
          return sendJson(res, 401, 'unauthorized', backendRes.message || 'Sesión revocada.', null, {
            'Set-Cookie': clearCookie
          });
        }

        if (backendRes.status !== 'success') {
          return sendJson(res, 502, 'server_error', backendRes.message || 'No se pudo consultar el panel.');
        }

        return sendJson(res, 200, 'success', 'Panel sincronizado.', {
          authenticated: true,
          user: {
            username: session.sub,
            nombre: session.name,
            vendedorId: session.vendedorId,
            role: session.role
          },
          summary: backendRes.data?.summary || {},
          orders: Array.isArray(backendRes.data?.orders) ? backendRes.data.orders : [],
          catalog: Array.isArray(backendRes.data?.catalog) ? backendRes.data.catalog : []
        });
      } catch (err) {
        safeLogError('api/staff:get', err);
        return sendJson(res, 502, 'server_error', 'No pudimos sincronizar el panel de equipo.');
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
      const revoked = await revokeStaffSessionFromRequest(req, env.SESSION_SECRET, { env, fetchImpl });
      if (revoked?.jti) {
        try {
          await callBackend('revoke_session', {
            jti: revoked.jti,
            telefono_normalizado: `staff:${revoked.sub}`,
            expires_at_iso: new Date(revoked.exp * 1000).toISOString(),
            revoked_at_iso: formatCaracasTimestamp()
          });
        } catch (err) {
          safeLogError('api/staff:logout_revoke', err);
        }
      }
      const clearCookie = buildClearStaffSessionCookieHeader(isRequestSecure(req));
      return sendJson(res, 200, 'success', 'Sesión de equipo cerrada correctamente.', null, {
        'Set-Cookie': clearCookie
      });
    }

    // ---- POST action=login ----
    if (action === 'login') {
      const rlIp = await checkRateLimit(`staff-login-ip:${ip}`, 8, 15 * 60_000, {
        env,
        fetchImpl,
        failClosed: true
      });
      if (rlIp.storeUnavailable) {
        return sendJson(res, 503, 'server_error', 'Control de acceso temporalmente restringido.', null, {
          'Retry-After': String(rlIp.retryAfterSec)
        });
      }
      if (!rlIp.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Demasiados intentos de inicio de sesión. Espera 15 minutos.', null, {
          'Retry-After': String(rlIp.retryAfterSec)
        });
      }

      const username = normalizeUsername(body?.username);
      const password = String(body?.password || '');
      if (!username || password.length < 4 || password.length > 128) {
        return sendJson(res, 400, 'validation_error', 'Ingresa tu usuario y contraseña.');
      }

      const rlUser = await checkRateLimit(`staff-login-u:${username}`, 6, 15 * 60_000, {
        env,
        fetchImpl,
        failClosed: true
      });
      if (rlUser.storeUnavailable) {
        return sendJson(res, 503, 'server_error', 'Control de acceso temporalmente restringido.', null, {
          'Retry-After': String(rlUser.retryAfterSec)
        });
      }
      if (!rlUser.allowed) {
        return sendJson(res, 429, 'rate_limited', 'Cuenta bloqueada temporalmente por intentos fallidos. Espera 15 minutos.', null, {
          'Retry-After': String(rlUser.retryAfterSec)
        });
      }

      if (!isValidSecret(env.SESSION_SECRET)) {
        return sendJson(res, 500, 'server_error', 'Configuración de sesiones pendiente en el servidor.');
      }

      // 1. Verificar opcionalmente cuenta bootstrap de emergencia vía env (ADMIN_PANEL_PASSWORD)
      const envAdminUser = normalizeUsername(env.ADMIN_PANEL_USER || 'admin');
      const envAdminPass = String(env.ADMIN_PANEL_PASSWORD || '');
      if (envAdminPass.length >= 8 && username === envAdminUser && timingSafeEqualStr(password, envAdminPass)) {
        const staffUser = {
          username: envAdminUser,
          nombre: 'Administradora MAVIKO',
          vendedorId: 'ADMIN_MAVIKO',
          role: 'ADMIN'
        };
        const token = createStaffSessionToken(staffUser, env.SESSION_SECRET);
        const setCookie = buildStaffSessionCookieHeader(token, undefined, isRequestSecure(req));
        return sendJson(res, 200, 'success', 'Bienvenida al panel MAVIKO.', { authenticated: true, user: staffUser }, {
          'Set-Cookie': setCookie
        });
      }

      // 2. Verificar credenciales contra hoja Staff_Users (hash SHA-256 con salt en Apps Script)
      try {
        const backendRes = await callBackend(
          'admin_staff_login',
          { username, password },
          { adminSecret: env.ADMIN_API_SECRET }
        );

        if (backendRes.status !== 'success' || !backendRes.data?.username) {
          return sendJson(res, 401, 'unauthorized', backendRes.message || 'Usuario o contraseña incorrectos.');
        }

        const staffUser = {
          username: normalizeUsername(backendRes.data.username),
          nombre: cleanText(backendRes.data.nombre || backendRes.data.username, 80),
          vendedorId: cleanText(backendRes.data.vendedorId || backendRes.data.username, 60),
          role: String(backendRes.data.role || 'VENDEDOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR'
        };

        const token = createStaffSessionToken(staffUser, env.SESSION_SECRET);
        const setCookie = buildStaffSessionCookieHeader(token, undefined, isRequestSecure(req));
        return sendJson(res, 200, 'success', 'Acceso autorizado.', { authenticated: true, user: staffUser }, {
          'Set-Cookie': setCookie
        });
      } catch (err) {
        safeLogError('api/staff:login', err);
        return sendJson(res, 502, 'server_error', 'No pudimos verificar tus credenciales en este momento.');
      }
    }

    // ---- Todas las demás acciones POST requieren sesión de equipo verificada + RBAC ----
    const rlOp = await checkRateLimit(`staff-op:${ip}`, 40, 60_000, { env, fetchImpl, failClosed: true });
    if (rlOp.storeUnavailable) {
      return sendJson(res, 503, 'server_error', 'Servicio de control de tasa temporalmente no disponible.', null, {
        'Retry-After': String(rlOp.retryAfterSec)
      });
    }
    if (!rlOp.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas operaciones. Espera un momento.', null, {
        'Retry-After': String(rlOp.retryAfterSec)
      });
    }

    const session = getAuthenticatedStaffSession(req, env.SESSION_SECRET);
    if (!session || !session.sub) {
      return sendJson(res, 401, 'unauthorized', 'Tu sesión expiró. Inicia sesión nuevamente.');
    }
    if (await isSessionRevoked(session, { env, fetchImpl })) {
      const clearCookie = buildClearStaffSessionCookieHeader(isRequestSecure(req));
      return sendJson(res, 401, 'unauthorized', 'Tu sesión fue cerrada. Inicia sesión nuevamente.', null, {
        'Set-Cookie': clearCookie
      });
    }

    const isSellerAction = SELLER_ALLOWED_ACTIONS.has(action);
    const isAdminOnlyAction = ADMIN_ONLY_ACTIONS.has(action);
    if (!isSellerAction && !isAdminOnlyAction) {
      return sendJson(res, 400, 'validation_error', 'Acción de equipo desconocida.');
    }

    if (isAdminOnlyAction && session.role !== 'ADMIN') {
      return sendJson(res, 403, 'unauthorized', 'Esta acción solo está permitida para el rol ADMIN.');
    }

    const operador = sanitizeForSheet(`${session.sub} (${session.role})`, 80);
    const nowIso = formatCaracasTimestamp();
    let backendAction = `admin_${action}`;
    let payload = { operador, fecha_iso: nowIso };

    if (action === 'create_direct_sale') {
      const cliente = sanitizeForSheet(body?.cliente || '', 100);
      if (cliente.length < 2) {
        return sendJson(res, 400, 'validation_error', 'Ingresa el nombre del cliente (mínimo 2 caracteres).');
      }
      const rawTel = String(body?.telefono || '').trim();
      const telNorm = rawTel ? normalizePhone(rawTel) : '';
      if (rawTel && !telNorm) {
        return sendJson(res, 400, 'validation_error', 'WhatsApp del cliente inválido.');
      }
      if (!Array.isArray(body?.items) || body.items.length === 0 || body.items.length > 30) {
        return sendJson(res, 400, 'validation_error', 'Agrega entre 1 y 30 artículos.');
      }
      // Regla RBAC: un VENDEDOR siempre atribuye la venta a su propio vendedorId (no puede falsificar comisiones)
      const vendedorFinal =
        session.role === 'ADMIN'
          ? sanitizeForSheet(body?.vendedor || session.vendedorId || 'VENTA_DIRECTA', 60)
          : sanitizeForSheet(session.vendedorId || session.sub, 60);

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
      let tasaBcvVal = Number(body?.tasa_bcv || 0);
      if (!(tasaBcvVal > 0)) {
        try {
          const bcvRes = await getBcvRate();
          if (bcvRes && Number(bcvRes.rate) > 0) {
            tasaBcvVal = Math.round(Number(bcvRes.rate) * 100) / 100;
          }
        } catch {}
      }
      payload.tasa_bcv = tasaBcvVal;
      payload.monto_bs = Number(body?.monto_bs || 0);
      payload.abono_inicial_usd = Number(body?.abono_inicial_usd || 0);
      if (body?.request_id && isValidRequestId(cleanText(body.request_id, 64))) {
        payload.request_id = cleanText(body.request_id, 64);
      }
      payload.metodo_pago = sanitizeForSheet(body?.metodo_pago || 'Efectivo / Divisas', 50);
      payload.referencia = sanitizeForSheet(body?.referencia || '', 60);
      payload.agencia_envio = sanitizeForSheet(body?.agencia_envio || 'Retiro en Tienda', 60);
      payload.direccion = sanitizeForSheet(body?.direccion || 'Retiro en Tienda', 220);
      payload.vendedor = vendedorFinal;
      payload.fecha_limite = cleanText(body?.fecha_limite || '', 20);
      payload.nota = sanitizeForSheet(body?.nota || '', 200);
    } else if (action === 'add_items_to_order') {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      if (!Array.isArray(body?.items) || body.items.length === 0 || body.items.length > 30) {
        return sendJson(res, 400, 'validation_error', 'Incluye entre 1 y 30 artículos adicionales.');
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
    } else if (action === 'edit_order') {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      const isAdmin = session.role === 'ADMIN';
      const replaceItems = body?.replace_items === true;
      if (!isAdmin && (replaceItems || body?.vendedor !== undefined)) {
        return sendJson(res, 403, 'unauthorized', 'Solo el rol ADMIN puede editar productos, montos o vendedor.');
      }
      payload.codigo_pedido = codigoPedido;
      payload.allow_admin_fields = isAdmin;

      if (body?.cliente !== undefined) {
        const cliente = sanitizeForSheet(body.cliente, 100);
        if (cliente.length < 2) {
          return sendJson(res, 400, 'validation_error', 'Ingresa el nombre del cliente (mínimo 2 caracteres).');
        }
        payload.cliente = cliente;
      }
      if (body?.telefono !== undefined) {
        const rawTel = String(body.telefono || '').trim();
        const telNorm = rawTel ? normalizePhone(rawTel) : '';
        if (rawTel && !telNorm) {
          return sendJson(res, 400, 'validation_error', 'WhatsApp del cliente inválido.');
        }
        payload.telefono = telNorm;
      }
      if (body?.agencia_envio !== undefined) {
        payload.agencia_envio = sanitizeForSheet(body.agencia_envio || 'Retiro en Tienda', 60);
      }
      if (body?.direccion !== undefined) {
        payload.direccion = sanitizeForSheet(body.direccion || 'Retiro en Tienda', 220);
      }
      if (body?.fecha_limite !== undefined) {
        payload.fecha_limite = cleanText(body.fecha_limite || '', 20);
      }
      if (body?.nota !== undefined) {
        payload.nota = sanitizeForSheet(body.nota || '', 200);
      }
      if (isAdmin && body?.vendedor !== undefined) {
        payload.vendedor = sanitizeForSheet(body.vendedor || '', 60);
      }
      if (isAdmin && replaceItems) {
        if (!Array.isArray(body?.items) || body.items.length === 0 || body.items.length > 30) {
          return sendJson(res, 400, 'validation_error', 'Incluye entre 1 y 30 artículos válidos.');
        }
        payload.replace_items = true;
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
      }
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
    } else if (action === 'generate_receipt') {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      let tasaBcvFallback = Number(body?.tasa_bcv || 0);
      if (!(tasaBcvFallback > 0)) {
        try {
          const bcvRes = await getBcvRate();
          if (bcvRes && Number(bcvRes.rate) > 0) {
            tasaBcvFallback = Math.round(Number(bcvRes.rate) * 100) / 100;
          }
        } catch {}
      }
      payload.codigo_pedido = codigoPedido;
      payload.save_to_drive = true;
      payload.include_base64 = body?.include_base64 === true;
      payload.tasa_bcv = tasaBcvFallback;
    } else if (['confirm_payment', 'update_status', 'cancel_order', 'refund_order'].includes(action)) {
      const codigoPedido = cleanText(body?.codigo_pedido, 64).toUpperCase();
      if (!isValidOrderCode(codigoPedido)) {
        return sendJson(res, 400, 'validation_error', 'Código de pedido inválido.');
      }
      payload.codigo_pedido = codigoPedido;
      payload.motivo = sanitizeForSheet(body?.motivo || `Desde panel /admin por ${session.sub}`, 250);
      if (action === 'confirm_payment') {
        payload.referencia_verificada = sanitizeForSheet(body?.referencia_verificada || '', 60);
      } else if (action === 'update_status') {
        const nuevoEstado = cleanText(body?.estado, 40);
        if (!ORDER_STATES.includes(nuevoEstado)) {
          return sendJson(res, 400, 'validation_error', `Estado inválido. Permitidos: ${ORDER_STATES.join(', ')}.`);
        }
        payload.estado = nuevoEstado;
        payload.guia = sanitizeForSheet(body?.guia || '', 80);
      }
    } else if (action === 'manage_staff') {
      backendAction = 'admin_staff_manage';
      const op = String(body?.operacion || 'list').trim().toLowerCase();
      if (!['list', 'upsert', 'toggle'].includes(op)) {
        return sendJson(res, 400, 'validation_error', 'Operación de equipo inválida.');
      }
      payload.operacion = op;
      if (op !== 'list') {
        payload.username = normalizeUsername(body?.username);
        payload.nombre = sanitizeForSheet(body?.nombre || '', 80);
        payload.vendedor_id = sanitizeForSheet(body?.vendedor_id || '', 60);
        payload.role = String(body?.role || 'VENDEDOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR';
        payload.password = String(body?.password || '');
        if (body?.activo !== undefined) {
          payload.activo = Boolean(body.activo);
        }
      }
    }

    try {
      const backendRes = await callBackend(backendAction, payload, {
        adminSecret: env.ADMIN_API_SECRET
      });

      if (backendRes.status !== 'success') {
        return sendJson(
          res,
          mapBackendHttpStatus(backendRes.status),
          backendRes.status,
          backendRes.message || 'Operación rechazada.'
        );
      }

      return sendJson(res, 200, 'success', backendRes.message || 'Operación completada.', backendRes.data || null);
    } catch (err) {
      safeLogError(`api/staff:${action}`, err);
      const isTimeout = err?.name === 'AbortError';
      return sendJson(
        res,
        isTimeout ? 504 : 502,
        'server_error',
        isTimeout
          ? 'Google Sheets tardó más de lo esperado. Revisa "Ventas y Abonos" antes de reintentar (si reintentas, la protección contra duplicados evitará crear dos ventas).'
          : 'Error ejecutando la operación en el servidor.'
      );
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
