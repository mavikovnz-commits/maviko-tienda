'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resetRateLimitsForTests,
  signBridgeEnvelope,
  createSessionToken,
  verifyAdminAuthorization,
  MIN_SECRET_LENGTH
} = require('../api/_lib/security');
const {
  createMemoryBackedStore,
  setDistributedStoreForTests
} = require('../api/_lib/rateLimitStore');
const {
  normalizePhone,
  sanitizeForSheet,
  validateSafeMediaUrl
} = require('../api/_lib/validation');
const {
  parseCatalogFromGviz,
  priceAndValidateOrder,
  resetCatalogCacheForTests
} = require('../api/_lib/catalog');
const { callAppsScript } = require('../api/_lib/appsScriptClient');

const catalogApi = require('../api/catalog');
const paymentMethodsApi = require('../api/payment-methods');
const staffApi = require('../api/staff');
const ordersApi = require('../api/orders');
const couponsApi = require('../api/coupons');
const vipApi = require('../api/vip');
const abandonedCartApi = require('../api/abandoned-cart');
const accountApi = require('../api/account');
const adminApi = require('../api/admin');
const productShareApi = require('../api/product-share');
const assistantApi = require('../api/assistant');
const metaWebhookApi = require('../api/meta-webhook');

const { createMockAppsScriptRuntime } = require('./mockAppsScriptEnv');

const TEST_ENV = {
  APPS_SCRIPT_WEBHOOK_URL: 'https://script.google.com/macros/s/TEST_STAGING_ONLY/exec',
  APPS_SCRIPT_BRIDGE_SECRET: 'test-bridge-secret-0123456789abcdef0123456789abcdef',
  SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789abcdef',
  ADMIN_API_SECRET: 'test-admin-secret-0123456789abcdef0123456789abcdef',
  OTP_CHANNEL: 'email',
  PAGO_MOVIL_BANCO: 'Banco de Venezuela (0102)',
  PAGO_MOVIL_CODIGO_BANCO: '0102',
  PAGO_MOVIL_CEDULA: 'V-12.345.678',
  PAGO_MOVIL_TELEFONO: '0412-0000000',
  ZELLE_EMAIL: 'prueba@ejemplo.com',
  ZELLE_TITULAR: 'Maviko Test',
  ALLOWED_ORIGINS: 'https://somosmaviko.com,https://www.somosmaviko.com'
};

const FICTITIOUS_CATALOG = [
  {
    id: 'NK-AF1-01',
    nombre: 'Nike Air Force 1 Test',
    categoria: 'calzado',
    marca: 'Nike',
    precioUSD: 85,
    precioAnteriorUSD: 95,
    mapaTallas: { '40': 2, '41': 0 },
    tieneTallas: true,
    stockTotal: 2,
    imagen: 'https://cdn.example.com/af1.jpg',
    galeriaFotos: ['https://cdn.example.com/af1.jpg'],
    videoURL: null,
    descripcion: 'Calzado de prueba',
    fichaTecnica: ['100% original']
  },
  {
    id: 'CV-LOT-02',
    nombre: 'CeraVe Loción Hidratante Test',
    categoria: 'skincare',
    marca: 'CeraVe',
    precioUSD: 22.5,
    precioAnteriorUSD: 0,
    mapaTallas: {},
    tieneTallas: false,
    stockTotal: 5,
    imagen: 'https://cdn.example.com/cerave.jpg',
    galeriaFotos: ['https://cdn.example.com/cerave.jpg'],
    videoURL: null,
    descripcion: 'Skincare de prueba',
    fichaTecnica: []
  },
  {
    id: 'LAST-UNIT-01',
    nombre: 'Bolso Edición Única Test',
    categoria: 'bolsos',
    marca: 'Maviko',
    precioUSD: 60,
    precioAnteriorUSD: 0,
    mapaTallas: { 'ÚNICA': 1 },
    tieneTallas: true,
    stockTotal: 1,
    imagen: 'https://cdn.example.com/bolso.jpg',
    galeriaFotos: ['https://cdn.example.com/bolso.jpg'],
    videoURL: null,
    descripcion: 'Última unidad de prueba',
    fichaTecnica: []
  }
];

function createMockReq({ method = 'GET', url = '/', headers = {}, body = undefined, ip = '203.0.113.10' } = {}) {
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  if (!lowerHeaders['x-forwarded-for']) lowerHeaders['x-forwarded-for'] = ip;
  if (!lowerHeaders.host) lowerHeaders.host = 'somosmaviko.com';
  return {
    method,
    url,
    headers: lowerHeaders,
    body,
    socket: { remoteAddress: ip }
  };
}

function createMockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    rawBody: '',
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(txt) {
      this.rawBody = txt || '';
    },
    json() {
      return JSON.parse(this.rawBody);
    }
  };
}

function buildTestSuite() {
  resetRateLimitsForTests();
  resetCatalogCacheForTests();
  const runtime = createMockAppsScriptRuntime({
    BRIDGE_SECRET: TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET,
    ADMIN_SECRET: TEST_ENV.ADMIN_API_SECRET
  });

  const callBackend = (action, payload, opts = {}) =>
    callAppsScript(action, payload, {
      webhookUrl: TEST_ENV.APPS_SCRIPT_WEBHOOK_URL,
      bridgeSecret: TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET,
      adminSecret: opts.adminSecret || null,
      fetchImpl: runtime.mockFetch
    });

  const fetchCatalog = async () => ({
    products: FICTITIOUS_CATALOG,
    syncedAt: new Date().toISOString(),
    fromCache: false,
    stale: false
  });

  const fetchBcv = async () => ({
    rate: 50.0,
    source: 'mock-bcv',
    updatedAt: new Date().toISOString(),
    stale: false
  });

  return {
    runtime,
    callBackend,
    handlers: {
      catalog: catalogApi.createHandler({ fetchCatalog, fetchAuthoritativeBCVRate: fetchBcv }),
      paymentMethods: paymentMethodsApi.createHandler({ getEnv: () => TEST_ENV }),
      orders: ordersApi.createHandler({ fetchCatalog, fetchAuthoritativeBCVRate: fetchBcv, callAppsScript: callBackend }),
      coupons: couponsApi.createHandler({ callAppsScript: callBackend }),
      vip: vipApi.createHandler({ callAppsScript: callBackend }),
      abandonedCart: abandonedCartApi.createHandler({
        callAppsScript: callBackend,
        fetchCatalog,
        fetchAuthoritativeBCVRate: fetchBcv
      }),
      account: accountApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV }),
      admin: adminApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV }),
      staff: staffApi.createHandler({
        callAppsScript: callBackend,
        fetchAuthoritativeBCVRate: fetchBcv,
        getEnv: () => TEST_ENV
      })
    }
  };
}

// ======================== 1. PRUEBAS DE SEGURIDAD CRÍTICA ========================

test('Seguridad: doGet() en Apps Script NO expone datos de clientes por ?telefono=', () => {
  const { runtime } = buildTestSuite();
  const res = JSON.parse(runtime.sandbox.doGet({ parameter: { telefono: '4121234567' } }).getContent());
  assert.equal(res.status, 'success');
  assert.equal(res.pedidos, undefined);
  assert.equal(res.puntosTotales, undefined);
  assert.equal(res.cupones, undefined);
});

test('Seguridad: doPost() en Apps Script rechaza firma faltante, firma inválida, replay nonce y acción admin sin adminSig', () => {
  const { runtime } = buildTestSuite();

  // Sin firma
  const r1 = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify({ action: 'create_order', payload: {} }) } }).getContent());
  assert.equal(r1.status, 'unauthorized');

  // Firma HMAC inválida (secreto válido >=32 chars pero distinto al configurado)
  const badEnv = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, 'wrong-secret-0123456789abcdef0123456789');
  const r2 = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(badEnv) } }).getContent());
  assert.equal(r2.status, 'unauthorized');

  // Replay de nonce
  const validEnv = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  const r3a = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(validEnv) } }).getContent());
  assert.equal(r3a.status, 'success');
  const r3b = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(validEnv) } }).getContent());
  assert.equal(r3b.status, 'unauthorized');
  assert.match(r3b.message, /replay_detected/);

  // Acción administrativa firmada solo con bridgeSecret (sin adminSig)
  const fakeAdminEnv = signBridgeEnvelope('admin_confirm_payment', { codigo_pedido: 'MVK-VEN-2026-12345678' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  const r4 = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(fakeAdminEnv) } }).getContent());
  assert.equal(r4.status, 'unauthorized');
});

test('Seguridad: consultar cuenta sin autenticación es rechazado con 401 y nunca permite consultar otro cliente', async () => {
  const { handlers, runtime } = buildTestSuite();

  // 1. Sin cookie -> 401
  const resNoAuth = createMockRes();
  await handlers.account(createMockReq({ method: 'GET', url: '/api/account?telefono=04129998877' }), resNoAuth);
  assert.equal(resNoAuth.statusCode, 401);
  assert.equal(resNoAuth.json().status, 'unauthorized');

  // 2. Autenticar Cliente A vía OTP real (requiere correo verificado vinculado)
  runtime.seedVerifiedEmail('4121112233', 'clienteA@ejemplo.com');
  const resReqOtp = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      url: '/api/account',
      body: { action: 'request_otp', telefono: '0412-1112233', email: 'clienteA@ejemplo.com' }
    }),
    resReqOtp
  );
  assert.equal(resReqOtp.statusCode, 200);
  assert.equal(runtime.sentEmails.length, 1);

  // Verificar que el OTP NO se guardó en texto plano en OTP_Sessions
  const otpMatch = runtime.sentEmails[0].body.match(/\b(\d{6})\b/);
  assert.ok(otpMatch, 'Debe haberse enviado un código de 6 dígitos por correo');
  const otpCode = otpMatch[1];
  const otpRows = runtime.sheets.get('OTP_Sessions')._rows;
  assert.ok(!JSON.stringify(otpRows).includes(otpCode), 'OTP jamás debe guardarse en texto plano en Sheets');

  // 3. Intentar código incorrecto -> 401
  const resBadOtp = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '04121112233', codigo: otpCode === '000000' ? '111111' : '000000' }
    }),
    resBadOtp
  );
  assert.equal(resBadOtp.statusCode, 401);

  // 4. Código correcto -> 200 + Cookie HttpOnly
  const resOkOtp = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '+58 412 111 2233', codigo: otpCode }
    }),
    resOkOtp
  );
  assert.equal(resOkOtp.statusCode, 200);
  const setCookie = resOkOtp.headers['set-cookie'];
  assert.ok(setCookie && setCookie.includes('HttpOnly') && setCookie.includes('maviko_session='));

  // 5. Intentar reutilizar el mismo OTP -> 401 (un solo uso)
  const resReuseOtp = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '04121112233', codigo: otpCode }
    }),
    resReuseOtp
  );
  assert.equal(resReuseOtp.statusCode, 401);

  // 6. Intentar consultar pedidos de Cliente B usando sesión de Cliente A -> 403
  const cookieHeader = setCookie.split(';')[0];
  const resOtherPhone = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'GET',
      url: '/api/account?telefono=04149998877',
      headers: { cookie: cookieHeader }
    }),
    resOtherPhone
  );
  assert.equal(resOtherPhone.statusCode, 403);
  assert.equal(resOtherPhone.json().status, 'unauthorized');
});

test('Seguridad: OTP bloquea tras 5 intentos fallidos y rechaza códigos expirados', async () => {
  const { handlers, runtime } = buildTestSuite();
  runtime.seedVerifiedEmail('4141234567', 'test2@ejemplo.com');

  const resReq = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'request_otp', telefono: '04141234567', email: 'test2@ejemplo.com' }
    }),
    resReq
  );
  assert.equal(resReq.statusCode, 200);

  // 5 intentos fallidos
  for (let i = 0; i < 5; i++) {
    const r = createMockRes();
    await handlers.account(
      createMockReq({
        method: 'POST',
        body: { action: 'verify_otp', telefono: '04141234567', codigo: '999999' },
        ip: `198.51.100.${i + 1}`
      }),
      r
    );
    assert.equal(r.statusCode, 401);
  }

  // El 6to intento (incluso con el código real) ya debe fallar porque fue invalidado
  const realOtp = runtime.sentEmails[0].body.match(/\b(\d{6})\b/)[1];
  const rAfterMax = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '04141234567', codigo: realOtp },
      ip: '198.51.100.50'
    }),
    rAfterMax
  );
  assert.equal(rAfterMax.statusCode, 401);
});

test('Seguridad: operaciones administrativas rechazadas desde navegador sin secreto, origen malicioso, inyección de fórmulas y XSS', async () => {
  const { handlers } = buildTestSuite();

  // Admin sin autorización -> 401
  const resAdminNoAuth = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      body: { action: 'confirm_payment', codigo_pedido: 'MVK-VEN-2026-12345678' }
    }),
    resAdminNoAuth
  );
  assert.equal(resAdminNoAuth.statusCode, 401);

  // Intentar enviar tipo=venta_confirmada al endpoint público de pedidos -> 400
  const resFakeTipo = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        tipo: 'venta_confirmada',
        request_id: 'req_123456789012',
        cliente: 'Atacante',
        telefono: '04121234567',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    resFakeTipo
  );
  assert.equal(resFakeTipo.statusCode, 400);

  // Origen externo no autorizado -> 403
  const resBadOrigin = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      headers: { origin: 'https://sitio-malicioso.example' },
      body: {}
    }),
    resBadOrigin
  );
  assert.equal(resBadOrigin.statusCode, 403);

  // Sanitización contra inyección de fórmulas en Google Sheets y XSS
  assert.equal(sanitizeForSheet('=HYPERLINK("http://evil.com","Click")'), '\'=HYPERLINK("http://evil.com","Click")');
  assert.equal(sanitizeForSheet('+CMD|\' /C calc\'!A0'), '\'+CMD|\' /C calc\'!A0');
  assert.equal(sanitizeForSheet('-2+3'), '\'-2+3');
  assert.equal(sanitizeForSheet('@SUM(A1:A5)'), '\'@SUM(A1:A5)');
  assert.equal(sanitizeForSheet('0412-7701750'), '0412-7701750'); // Teléfono legítimo intacto
  assert.equal(sanitizeForSheet('<script>alert(1)</script>Hola'), 'scriptalert(1)/scriptHola');
  assert.equal(validateSafeMediaUrl('javascript:alert(1)'), '');
  assert.equal(validateSafeMediaUrl('https://cdn.example.com/foto.webp'), 'https://cdn.example.com/foto.webp');

  // Datos bancarios enmascarados en vista general y completos solo en checkout
  const resPayInfo = createMockRes();
  await handlers.paymentMethods(createMockReq({ method: 'GET', url: '/api/payment-methods?context=info' }), resPayInfo);
  assert.equal(resPayInfo.statusCode, 200);
  assert.ok(!resPayInfo.rawBody.includes('12.345.678'), 'No debe exponer cédula completa en vista info');
  assert.equal(resPayInfo.json().data.pagoMovil.cedulaEnmascarada, true);

  const resPayCheckout = createMockRes();
  await handlers.paymentMethods(createMockReq({ method: 'GET', url: '/api/payment-methods?context=checkout' }), resPayCheckout);
  assert.equal(resPayCheckout.statusCode, 200);
  assert.equal(resPayCheckout.json().data.pagoMovil.cedula, 'V-12.345.678');
});

// ======================== 2. CICLO COMPLETO DE COMPRAS, IDEMPOTENCIA, PUNTOS Y CUPONES ========================

test('Compras & Puntos: recálculo en servidor, idempotencia, confirmación única, cancelación/reembolso con reverso y cupones atómicos', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // 1. Crear un cupón válido y uno vencido mediante endpoint administrativo
  const resCupOk = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKTEST10',
        telefono: '0412-5556677',
        descuento_usd: 10,
        min_compra_usd: 50,
        vence: '2099-12-31'
      }
    }),
    resCupOk
  );
  assert.equal(resCupOk.statusCode, 200);

  const resCupExp = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKOLD05',
        telefono: '0412-5556677',
        descuento_usd: 5,
        min_compra_usd: 20,
        vence: '2020-01-01'
      }
    }),
    resCupExp
  );
  assert.equal(resCupExp.statusCode, 200);

  // 2. Intentar usar cupón vencido -> rechazado 400
  const resTryExp = createMockRes();
  await handlers.coupons(
    createMockReq({
      method: 'POST',
      body: { codigo: 'MVKOLD05', telefono: '04125556677', subtotal_usd: 100 }
    }),
    resTryExp
  );
  assert.equal(resTryExp.statusCode, 400);

  // 3. Crear pedido intentando falsificar precio ($0.01) y total ($0.01), con cupón válido MVKTEST10
  const orderBody = {
    action: 'create',
    request_id: 'req_idempotencia_0001',
    cliente: '=Cliente Prueba',
    telefono: '+58 412 555 6677',
    metodo_pago: 'Pago Móvil',
    agencia_envio: 'Delivery Local', // +$3
    direccion: 'Caracas, Chacao',
    cupon: 'MVKTEST10',
    total_usd: 0.01, // Debe ignorarse por completo
    items: [
      { id: 'NK-AF1-01', tallaSeleccionada: '40', cantidad: 1, modalidad: 'Inmediata', precioUSD: 0.01 }
    ]
  };

  const resOrder1 = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: orderBody }), resOrder1);
  assert.equal(resOrder1.statusCode, 200);
  const d1 = resOrder1.json().data;
  assert.match(d1.codigo_pedido, /^MVK-VEN-\d{4}-[A-F0-9-]{36}$/);
  assert.equal(d1.estado, 'Pendiente de pago'); // NUNCA Pago confirmado
  // $85 - $10 cupón + $3 delivery = $78 USD * 50 BCV = 3900 Bs
  assert.equal(d1.totals.totalUSD, 78);
  assert.equal(d1.totals.totalBS, 3900);
  assert.equal(runtime.sheets.get('Registro_Ventas').getLastRow(), 2);

  // Verificar sanitización contra fórmula en el nombre escrito en la hoja
  const nombreGuardado = runtime.sheets.get('Registro_Ventas')._rows[1][2];
  assert.equal(nombreGuardado, "'=Cliente Prueba");

  // Verificar que nunca se llamó getRange('A:A')
  assert.equal(runtime.getFullColumnAReadCount(), 0);

  // 4. Reintentar EXACTAMENTE la misma solicitud (doble clic / reintento red) -> idempotente, sin duplicado
  const resOrderRetry = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: orderBody }), resOrderRetry);
  assert.equal(resOrderRetry.statusCode, 200);
  assert.equal(resOrderRetry.json().data.idempotentReplay, true);
  assert.equal(resOrderRetry.json().data.codigo_pedido, d1.codigo_pedido);
  assert.equal(runtime.sheets.get('Registro_Ventas').getLastRow(), 2, 'No debe duplicar filas en Sheets');

  // 5. Intentar reutilizar el mismo cupón MVKTEST10 en una segunda compra -> rechazado (ya Reservado)
  const resReuseCoupon = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: { ...orderBody, request_id: 'req_segundo_intento_cupon' }
    }),
    resReuseCoupon
  );
  assert.equal(resReuseCoupon.statusCode, 400);

  // 6. Reportar pago por cliente -> estado pasa a "Pago reportado" (puntos siguen en 0)
  const resReport = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'report_payment',
        codigo_pedido: d1.codigo_pedido,
        telefono: '04125556677',
        referencia: '99887766'
      }
    }),
    resReport
  );
  assert.equal(resReport.statusCode, 200);
  assert.equal(resReport.json().data.estado, 'Pago reportado');

  // 7. Confirmar pago desde administración -> estado "Pago confirmado" y acredita 78 puntos UNA sola vez
  const resConfirm1 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'confirm_payment', codigo_pedido: d1.codigo_pedido, operador: 'admin@maviko' }
    }),
    resConfirm1
  );
  assert.equal(resConfirm1.statusCode, 200);
  assert.equal(resConfirm1.json().data.puntosAcreditados, 78);

  // Confirmar por segunda vez -> NO debe acreditar puntos de nuevo
  const resConfirm2 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'confirm_payment', codigo_pedido: d1.codigo_pedido, operador: 'admin@maviko' }
    }),
    resConfirm2
  );
  assert.equal(resConfirm2.statusCode, 200);
  assert.equal(resConfirm2.json().data.puntosAcreditados, 0);
  assert.equal(resConfirm2.json().data.yaEstabaAcreditado, true);

  // Verificar que el cupón quedó en estado "Utilizado" (Col H = índice 7 en producción)
  const cuponRow = runtime.sheets.get('Cupones_VIP')._rows[1];
  assert.equal(cuponRow[7], 'Utilizado');

  // 8. Actualizar estado a Enviado con guía
  const resShip = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'update_status', codigo_pedido: d1.codigo_pedido, estado: 'Enviado', guia: 'MRW-994411' }
    }),
    resShip
  );
  assert.equal(resShip.statusCode, 200);

  // 9. Reembolsar pedido -> revierte exactamente los 78 puntos en Points_Ledger
  const resRefund = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'refund_order', codigo_pedido: d1.codigo_pedido, motivo: 'Devolución de prueba' }
    }),
    resRefund
  );
  assert.equal(resRefund.statusCode, 200);
  assert.equal(resRefund.json().data.estado, 'Reembolsado');
  assert.equal(resRefund.json().data.puntosRevertidos, 78);

  // Saldo confirmado debe volver a 0
  const balance = runtime.sandbox.getConfirmedPointsBalance(
    runtime.sandbox.getSpreadsheet(),
    normalizePhone('04125556677')
  );
  assert.equal(balance, 0);
});

// ======================== 3. SUSCRIPCIÓN VIP, CARRITO ABANDONADO, CATÁLOGO E INVENTARIO ========================

test('VIP & Carrito Abandonado: exige consentimiento explícito y evita duplicación de bono de bienvenida', async () => {
  const { handlers } = buildTestSuite();

  // VIP sin consentimiento -> 400
  const rNoCons = createMockRes();
  await handlers.vip(
    createMockReq({
      method: 'POST',
      body: { nombre: 'Ana', telefono: '04241112233', interes: 'Calzado', consentimiento_marketing: false }
    }),
    rNoCons
  );
  assert.equal(rNoCons.statusCode, 400);

  // VIP primera vez -> +10 pts
  const rFirst = createMockRes();
  await handlers.vip(
    createMockReq({
      method: 'POST',
      body: { nombre: 'Ana', telefono: '0424-1112233', interes: 'Calzado', consentimiento_marketing: true }
    }),
    rFirst
  );
  assert.equal(rFirst.statusCode, 200);
  assert.equal(rFirst.json().data.welcomePointsGranted, 10);

  // VIP duplicado con formato distinto (+58) -> 0 pts extra
  const rDup = createMockRes();
  await handlers.vip(
    createMockReq({
      method: 'POST',
      body: { nombre: 'Ana', telefono: '+58 424 111 2233', interes: 'Calzado', consentimiento_marketing: true }
    }),
    rDup
  );
  assert.equal(rDup.statusCode, 200);
  assert.equal(rDup.json().data.alreadySubscribed, true);
  assert.equal(rDup.json().data.welcomePointsGranted, 0);

  // Carrito abandonado sin consentimiento -> 400
  const rAbNo = createMockRes();
  await handlers.abandonedCart(
    createMockReq({
      method: 'POST',
      body: { telefono: '04241112233', consentimiento_recordatorio: false, items: [{ id: 'CV-LOT-02', nombre: 'CeraVe', cantidad: 1 }] }
    }),
    rAbNo
  );
  assert.equal(rAbNo.statusCode, 400);

  // Carrito abandonado con consentimiento -> 200
  const rAbOk = createMockRes();
  await handlers.abandonedCart(
    createMockReq({
      method: 'POST',
      body: { telefono: '04241112233', consentimiento_recordatorio: true, items: [{ id: 'CV-LOT-02', nombre: 'CeraVe', cantidad: 1 }] }
    }),
    rAbOk
  );
  assert.equal(rAbOk.statusCode, 200);
});

test('Catálogo e Inventario: filtra productos $0.00/inactivos/URLs inseguras y bloquea compra inmediata sin stock', () => {
  const gvizMock = {
    table: {
      cols: [
        { label: 'ID' },
        { label: 'Nombre' },
        { label: 'Categoria' },
        { label: 'PrecioUSD' },
        { label: 'Stock_Tallas' },
        { label: 'Foto_1' },
        { label: 'Activo' }
      ],
      rows: [
        { c: [{ v: 'OK-1' }, { v: 'Producto Valido' }, { v: 'Calzado' }, { v: '45.50' }, { v: '40:1,41:0' }, { v: 'https://img.example.com/1.jpg' }, { v: 'TRUE' }] },
        { c: [{ v: 'ZERO-1' }, { v: 'Precio Cero' }, { v: 'Calzado' }, { v: '0' }, { v: '5' }, { v: 'https://img.example.com/2.jpg' }, { v: 'TRUE' }] },
        { c: [{ v: 'INACT-1' }, { v: 'Inactivo' }, { v: 'Calzado' }, { v: '30' }, { v: '5' }, { v: 'https://img.example.com/3.jpg' }, { v: 'FALSE' }] },
        { c: [{ v: 'XSS-URL' }, { v: 'Con URL Mala' }, { v: 'Skincare' }, { v: '15' }, { v: '2' }, { v: 'javascript:alert(1)' }, { v: 'TRUE' }] }
      ]
    }
  };

  const parsed = parseCatalogFromGviz(gvizMock);
  assert.equal(parsed.length, 2, 'Solo deben pasar productos activos con precio > 0');
  assert.equal(parsed[0].id, 'OK-1');
  assert.equal(parsed[1].id, 'XSS-URL');
  assert.equal(parsed[1].imagen, './maviko-monogram.svg', 'URL javascript: debe sustituirse por respaldo');

  // Intentar comprar talla 41 (stock 0) como Entrega Inmediata -> rechazado
  const pricingOutOfStock = priceAndValidateOrder({
    items: [{ id: 'OK-1', talla: '41', cantidad: 1, modalidad: 'Inmediata', esExterno: false }],
    catalogProducts: parsed,
    agenciaEnvio: 'MRW (Cobro en Destino)',
    planEncargo: '2 Partes (50% Abono / 50% Entrega)',
    bcvRate: 50
  });
  assert.equal(pricingOutOfStock.valid, false);

  // Solicitar la misma talla 41 como Encargo -> permitido
  const pricingEncargo = priceAndValidateOrder({
    items: [{ id: 'OK-1', talla: '41', cantidad: 1, modalidad: 'Encargo', esExterno: false }],
    catalogProducts: parsed,
    agenciaEnvio: 'MRW (Cobro en Destino)',
    planEncargo: '2 Partes (50% Abono / 50% Entrega)',
    bcvRate: 50
  });
  assert.equal(pricingEncargo.valid, true);
  assert.equal(pricingEncargo.totals.abonoEncargoUSD, 22.75);
});

test('Manejo de errores: hoja faltante en Google Sheets nunca devuelve falso éxito', async () => {
  const { handlers, runtime } = buildTestSuite();
  runtime.sheets.delete('Registro_Ventas');

  const res = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_missing_sheet_01',
        cliente: 'Carlos Prueba',
        telefono: '04161234567',
        metodo_pago: 'Efectivo / Divisas',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    res
  );
  assert.equal(res.statusCode, 502);
  assert.equal(res.json().ok, false);
  assert.equal(res.json().status, 'server_error');
});

test('Seguridad adicional: montos/cantidades negativas, payload sobredimensionado, rate limiting y cancelación con liberación de cupón', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // Cantidad negativa -> 400
  const rNeg = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_negativo_0001',
        cliente: 'Prueba',
        telefono: '04121234567',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: -3, modalidad: 'Inmediata' }]
      }
    }),
    rNeg
  );
  assert.equal(rNeg.statusCode, 400);

  // Payload > 32 KB -> 413
  const rBig = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: { action: 'create', basura: 'A'.repeat(40000) }
    }),
    rBig
  );
  assert.equal(rBig.statusCode, 413);

  // Crear cupón, reservarlo con pedido y cancelar pedido -> cupón vuelve a Disponible
  const rCup = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKREL05',
        telefono: '04169990001',
        descuento_usd: 5,
        min_compra_usd: 20,
        vence: '2099-12-31'
      }
    }),
    rCup
  );
  assert.equal(rCup.statusCode, 200);

  const rOrd = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_cancel_coupon_01',
        cliente: 'Lucia Prueba',
        telefono: '04169990001',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        cupon: 'MVKREL05',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rOrd
  );
  assert.equal(rOrd.statusCode, 200);
  const codeCancel = rOrd.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Cupones_VIP')._rows[1][7], 'Reservado');

  const rCancel = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'cancel_order', codigo_pedido: codeCancel, motivo: 'Cliente desistió' }
    }),
    rCancel
  );
  assert.equal(rCancel.statusCode, 200);
  assert.equal(rCancel.json().data.estado, 'Cancelado');
  assert.equal(runtime.sheets.get('Cupones_VIP')._rows[1][7], 'Disponible');

  // Rate limiting en OTP (máx 3 por teléfono en 15 min)
  runtime.seedVerifiedEmail('4128887766', 'rl@ejemplo.com');
  for (let i = 0; i < 3; i++) {
    const rOtp = createMockRes();
    await handlers.account(
      createMockReq({
        method: 'POST',
        ip: `198.51.100.${80 + i}`,
        body: { action: 'request_otp', telefono: '04128887766', email: 'rl@ejemplo.com' }
      }),
      rOtp
    );
    assert.equal(rOtp.statusCode, 200);
  }
  const rOtpBlocked = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.99',
      body: { action: 'request_otp', telefono: '04128887766', email: 'rl@ejemplo.com' }
    }),
    rOtpBlocked
  );
  assert.equal(rOtpBlocked.statusCode, 429);
  assert.equal(rOtpBlocked.json().status, 'rate_limited');
});

test('Catálogo: recuperación y respaldo stale ante caída temporal de Google Sheets', async () => {
  resetCatalogCacheForTests();
  const { fetchCatalog } = require('../api/_lib/catalog');

  const okGvizPayload = `/*O_o*/\ngoogle.visualization.Query.setResponse(${JSON.stringify({
    table: {
      cols: [
        { label: 'ID' },
        { label: 'Nombre' },
        { label: 'Categoria' },
        { label: 'PrecioUSD' },
        { label: 'Stock_Tallas' },
        { label: 'Foto_1' },
        { label: 'Activo' }
      ],
      rows: [
        { c: [{ v: 'RES-1' }, { v: 'Bolso Resiliencia' }, { v: 'Bolsos' }, { v: '60' }, { v: '3' }, { v: 'https://img.example.com/b.jpg' }, { v: 'TRUE' }] }
      ]
    }
  })});`;

  // 1. Carga exitosa inicial
  const res1 = await fetchCatalog({
    forceRefresh: true,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => okGvizPayload })
  });
  assert.equal(res1.products.length, 1);
  assert.equal(res1.stale, false);

  // 2. Caída temporal de Google Sheets -> devuelve copia marcada como stale=true (no falla silenciosamente)
  const res2 = await fetchCatalog({
    forceRefresh: true,
    fetchImpl: async () => { throw new Error('Network down'); }
  });
  assert.equal(res2.products.length, 1);
  assert.equal(res2.stale, true);

  // 3. Recuperación de Google Sheets -> stale vuelve a false
  const res3 = await fetchCatalog({
    forceRefresh: true,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => okGvizPayload })
  });
  assert.equal(res3.stale, false);
});

test('Compatibilidad producción: Cupones con formato "$3"/"DISPONIBLE", coincidencia exacta (sin includes), Carritos_Abandonados y migración histórica de puntos', async () => {
  const { handlers, runtime } = buildTestSuite();

  // 1. Insertar cupón heredado con "$3", "$25" y "DISPONIBLE" en mayúsculas (formato real de producción)
  runtime.sheets.get('Cupones_VIP')._rows.push([
    '2026-01-10',
    'MAVIKO3-9988',
    "'0412-5559988",
    'Club VIP',
    '$3',
    '$25',
    '2099-12-31',
    'DISPONIBLE'
  ]);

  // Validar cupón heredado -> parsea "$3" y "$25" correctamente
  const rLegacyCup = createMockRes();
  await handlers.coupons(
    createMockReq({
      method: 'POST',
      body: { codigo: 'MAVIKO3-9988', telefono: '+58 412 555 9988', subtotal_usd: 40 }
    }),
    rLegacyCup
  );
  assert.equal(rLegacyCup.statusCode, 200);
  assert.equal(rLegacyCup.json().data.descuentoUSD, 3);
  assert.equal(rLegacyCup.json().data.minCompraUSD, 25);

  // 2. Coincidencia EXACTA de teléfono (un número parcial como "412" jamás coincide con "4125559988")
  const envPartial = signBridgeEnvelope(
    'get_account_summary',
    { telefono_normalizado: '412' },
    TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET
  );
  const resPartial = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(envPartial) } }).getContent());
  assert.equal(resPartial.status, 'validation_error');

  // 3. Carrito abandonado guarda Total_USD (Col D) y Total_BS (Col E) recalculados en servidor
  const rAb = createMockRes();
  await handlers.abandonedCart(
    createMockReq({
      method: 'POST',
      body: {
        nombre: 'Elena Test',
        telefono: '04125559988',
        consentimiento_recordatorio: true,
        items: [{ id: 'CV-LOT-02', nombre: 'CeraVe', cantidad: 2 }]
      }
    }),
    rAb
  );
  assert.equal(rAb.statusCode, 200);
  const abRow = runtime.sheets.get('Carritos_Abandonados')._rows[1];
  assert.equal(abRow[3], 45); // 2 * 22.5
  assert.equal(abRow[4], 2250); // 45 * 50 BCV
  assert.equal(abRow[6], 'Pendiente de Contacto');

  // 4. Migración idempotente de puntos históricos confirmados (ignora pendientes y no duplica al re-ejecutar)
  runtime.sheets.get('Registro_Ventas')._rows.push([
    'MVK-VEN-4321', '01/05/2026', 'Cliente Viejo', "'0412-5559988", 'Pago Móvil', '1234',
    'MRW', 'Caracas', 60, 3000, 50, 'Nike Test [x1]', 'Pago confirmado / En preparación', '', 60, 'WEB_DIRECTA', ''
  ]);
  runtime.sheets.get('Registro_Ventas')._rows.push([
    'MVK-VEN-9999', '02/05/2026', 'Cliente Viejo', "'0412-5559988", 'Pago Móvil', '',
    'MRW', 'Caracas', 40, 2000, 50, 'Bolso [x1]', 'Pendiente de pago', '', 40, 'WEB_VERIFICADA', ''
  ]);
  runtime.sheets.get('Suscriptores')._rows.push([
    '2026-01-05', 'Cliente Viejo', "'0412-5559988", 'Calzado', 10, 'VIP Bienvenida', 'OK'
  ]);

  const count1 = runtime.sandbox.migrarPuntosHistoricosAPointsLedger();
  const count2 = runtime.sandbox.migrarPuntosHistoricosAPointsLedger();
  assert.equal(count1, 2, 'Solo importa 1 venta confirmada + 1 suscriptor (ignora Pendiente de pago)');
  assert.equal(count2, 0, 'Segunda ejecución es 100% idempotente');

  const bal = runtime.sandbox.getConfirmedPointsBalance(runtime.sandbox.getSpreadsheet(), '4125559988');
  assert.equal(bal, 70); // 60 venta confirmada + 10 bienvenida

  // 5. Sin variables de Zelle configuradas, /api/payment-methods NO expone ningún correo ficticio
  const emptyBankHandler = paymentMethodsApi.createHandler({ getEnv: () => ({}) });
  const rEmptyPay = createMockRes();
  await emptyBankHandler(createMockReq({ method: 'GET', url: '/api/payment-methods?context=checkout' }), rEmptyPay);
  assert.equal(rEmptyPay.statusCode, 200);
  assert.equal(rEmptyPay.json().data.zelle.disponible, false);
  assert.equal(rEmptyPay.json().data.pagoMovil.disponible, false);
});



// ======================================================================================
// ======================== SEGUNDA AUDITORÍA TÉCNICA — PRUEBAS =========================
// ======================================================================================

// ======================== CORRECCIÓN 1: SEGURIDAD OTP Y SESIONES ======================

test('Corrección 1 (OTP): atacante NO puede acceder a teléfono de víctima usando su propio correo ni un correo no verificado', async () => {
  const { handlers, runtime } = buildTestSuite();

  // Sembrar víctima con correo verificado real
  runtime.seedVerifiedEmail('4127770001', 'victima.real@ejemplo.com');

  // 1. Atacante intenta solicitar OTP para teléfono de víctima enviando correo del atacante -> 403
  const rAttack = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'request_otp', telefono: '0412-7770001', email: 'atacante@evil.example' }
    }),
    rAttack
  );
  assert.equal(rAttack.statusCode, 403);
  assert.equal(rAttack.json().status, 'unauthorized');
  assert.equal(runtime.sentEmails.length, 0, 'No debe enviarse ningún OTP al correo del atacante');

  // 2. Cuenta sin correo verificado (incluso si existe un correo sin verificar en Suscriptores) -> 403
  runtime.sheets.get('Suscriptores')._rows.push([
    '2026-06-01', 'Usuario Sin Verificar', '0412-7770002', 'Calzado', 10, 'VIP Bienvenida', 'OK', 'noverificado@ejemplo.com', 'SI'
  ]);
  const rUnverif = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'request_otp', telefono: '0412-7770002', email: 'noverificado@ejemplo.com' }
    }),
    rUnverif
  );
  assert.equal(rUnverif.statusCode, 403);
  assert.equal(runtime.sentEmails.length, 0, 'Correo no verificado jamás debe recibir OTP');

  // 3. Víctima legítima solicita OTP sin especificar correo o con su correo verificado -> se envía SOLO al correo verificado
  const rLegit = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.11',
      body: { action: 'request_otp', telefono: '0412-7770001' }
    }),
    rLegit
  );
  assert.equal(rLegit.statusCode, 200);
  assert.equal(runtime.sentEmails.length, 1);
  assert.equal(runtime.sentEmails[0].to, 'victima.real@ejemplo.com');

  // Verificar que ninguna respuesta HTTP revela el código OTP generado
  const otp1 = runtime.sentEmails[0].body.match(/\b(\d{6})\b/)[1];
  assert.ok(!rLegit.rawBody.includes(otp1), 'La respuesta pública jamás debe revelar el código OTP');
  assert.ok(!rLegit.rawBody.includes('victima.real@ejemplo.com'), 'No debe exponer el correo completo en respuesta pública');

  // 4. Solicitar un nuevo OTP invalida inmediatamente el código anterior
  const rSecond = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.12',
      body: { action: 'request_otp', telefono: '0412-7770001', email: 'victima.real@ejemplo.com' }
    }),
    rSecond
  );
  assert.equal(rSecond.statusCode, 200);
  assert.equal(runtime.sentEmails.length, 2);
  const otp2 = runtime.sentEmails[1].body.match(/\b(\d{6})\b/)[1];

  const rTryOld = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '0412-7770001', codigo: otp1 }
    }),
    rTryOld
  );
  assert.equal(rTryOld.statusCode, 401, 'El OTP anterior debe quedar invalidado al emitir uno nuevo');

  // 5. OTP expirado NO genera sesión
  const otpSheet = runtime.sheets.get('OTP_Sessions');
  const lastOtpRowIdx = otpSheet._rows.length - 1;
  otpSheet._rows[lastOtpRowIdx][3] = new Date(Date.now() - 60_000).toISOString(); // Vencido hace 1 min
  const rExpired = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '0412-7770001', codigo: otp2 }
    }),
    rExpired
  );
  assert.equal(rExpired.statusCode, 401);
  assert.equal(rExpired.headers['set-cookie'], undefined);
});

test('Corrección 1 (OTP): canal WhatsApp Cloud verifica el teléfono directo, Apps Script valida parámetros y logout revoca sesión', async () => {
  const { runtime, callBackend } = buildTestSuite();
  const whatsappCalls = [];

  const waEnv = {
    ...TEST_ENV,
    OTP_CHANNEL: 'whatsapp_cloud',
    WHATSAPP_CLOUD_TOKEN: 'test-wa-token-secret',
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: '1234567890',
    WHATSAPP_OTP_TEMPLATE_NAME: 'maviko_otp_es'
  };

  const waAccountHandler = accountApi.createHandler({
    callAppsScript: callBackend,
    getEnv: () => waEnv,
    fetchImpl: async (url, opts) => {
      whatsappCalls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.1' }] }) };
    }
  });

  // 1. Solicitar OTP vía WhatsApp Cloud (sin correo)
  const rWaReq = createMockRes();
  await waAccountHandler(
    createMockReq({
      method: 'POST',
      body: { action: 'request_otp', telefono: '0412-8881122' }
    }),
    rWaReq
  );
  assert.equal(rWaReq.statusCode, 200);
  assert.equal(whatsappCalls.length, 1);
  assert.equal(whatsappCalls[0].body.to, '584128881122', 'Debe enviar directo al teléfono destinatario');
  const waOtp = whatsappCalls[0].body.template.components[0].parameters[0].text;
  assert.match(waOtp, /^\d{6}$/);
  assert.ok(!rWaReq.rawBody.includes(waOtp));

  // 2. Verificar OTP y obtener cookie de sesión
  const rWaVer = createMockRes();
  await waAccountHandler(
    createMockReq({
      method: 'POST',
      body: { action: 'verify_otp', telefono: '0412-8881122', codigo: waOtp }
    }),
    rWaVer
  );
  assert.equal(rWaVer.statusCode, 200);
  const cookieHeader = rWaVer.headers['set-cookie'].split(';')[0];

  // 3. Sesión válida funciona
  const rMe1 = createMockRes();
  await waAccountHandler(createMockReq({ method: 'GET', headers: { cookie: cookieHeader } }), rMe1);
  assert.equal(rMe1.statusCode, 200);

  // 4. Logout revoca jti -> reutilizar cookie anterior DEBE fallar con 401
  const rLogout = createMockRes();
  await waAccountHandler(
    createMockReq({ method: 'POST', headers: { cookie: cookieHeader }, body: { action: 'logout' } }),
    rLogout
  );
  assert.equal(rLogout.statusCode, 200);
  assert.ok(runtime.sheets.get('Revoked_Sessions').getLastRow() >= 2);

  const rMeAfterLogout = createMockRes();
  await waAccountHandler(createMockReq({ method: 'GET', headers: { cookie: cookieHeader } }), rMeAfterLogout);
  assert.equal(rMeAfterLogout.statusCode, 401, 'Reutilizar una cookie tras logout debe ser rechazado');

  // 5. Apps Script valida parámetros OTP independientemente de Vercel (duración >10min, intentos >5, canal inválido)
  const badTtl = await callBackend('create_otp', {
    telefono_normalizado: '4128881122',
    otp_hash: 'a'.repeat(64),
    otp_salt: 'b'.repeat(32),
    expires_at_iso: new Date(Date.now() + 60 * 60_000).toISOString(), // 1 hora -> debe rechazarse
    max_attempts: 5,
    channel: 'whatsapp_cloud'
  });
  assert.equal(badTtl.status, 'validation_error');

  const badAttempts = await callBackend('create_otp', {
    telefono_normalizado: '4128881122',
    otp_hash: 'a'.repeat(64),
    otp_salt: 'b'.repeat(32),
    expires_at_iso: new Date(Date.now() + 5 * 60_000).toISOString(),
    max_attempts: 20, // >5 -> debe rechazarse
    channel: 'whatsapp_cloud'
  });
  assert.equal(badAttempts.status, 'validation_error');

  const badChannel = await callBackend('create_otp', {
    telefono_normalizado: '4128881122',
    otp_hash: 'a'.repeat(64),
    otp_salt: 'b'.repeat(32),
    expires_at_iso: new Date(Date.now() + 5 * 60_000).toISOString(),
    max_attempts: 5,
    channel: 'sms_invalido'
  });
  assert.equal(badChannel.status, 'validation_error');
});

// ======================== CORRECCIÓN 2: CUPONES E IDEMPOTENCIA ========================

test('Corrección 2 (Cupones): separa idempotencia de validación comercial y rechaza request_id reutilizado con datos distintos', async () => {
  const { handlers, callBackend } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // Crear cupón para Cliente A
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKC2A10',
        telefono: '0412-6661111',
        descuento_usd: 10,
        min_compra_usd: 20,
        vence: '2099-12-31'
      }
    }),
    createMockRes()
  );

  // Crear pedido original con request_id = req_corr2_fixed
  const baseOrder = {
    action: 'create',
    request_id: 'req_corr2_fixed_001',
    cliente: 'Cliente A',
    telefono: '0412-6661111',
    metodo_pago: 'Pago Móvil',
    agencia_envio: 'Retiro en Tienda',
    cupon: 'MVKC2A10',
    items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
  };
  const r1 = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: baseOrder }), r1);
  assert.equal(r1.statusCode, 200);
  const originalOrderCode = r1.json().data.codigo_pedido;

  // 1. Llamar directamente a handleValidateCoupon con el request_id anterior y un cupón INVÁLIDO -> NUNCA debe devolver valid:true
  const directCheck = await callBackend('validate_coupon', {
    request_id: 'req_corr2_fixed_001',
    codigo: 'CUPONFALSO99',
    telefono_normalizado: '4126661111',
    subtotal_usd: 50
  });
  assert.equal(directCheck.status, 'validation_error');
  assert.equal(directCheck.data?.valid, false);

  // 2. Intentar usar cupón de Cliente A con teléfono de Cliente B -> rechazado
  const rWrongPhone = createMockRes();
  await handlers.coupons(
    createMockReq({
      method: 'POST',
      body: { codigo: 'MVKC2A10', telefono: '0414-9998888', subtotal_usd: 50 }
    }),
    rWrongPhone
  );
  assert.equal(rWrongPhone.statusCode, 400);

  // 3. Reutilizar mismo request_id con OTRO cupón -> conflicto 409
  const rDiffCoupon = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: { ...baseOrder, cupon: 'OTROCUPON' }
    }),
    rDiffCoupon
  );
  assert.equal(rDiffCoupon.statusCode, 409);

  // 4. Reutilizar mismo request_id con OTRO teléfono -> conflicto 409
  const rDiffPhone = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: { ...baseOrder, telefono: '0414-9998888' }
    }),
    rDiffPhone
  );
  assert.equal(rDiffPhone.statusCode, 409);

  // 5. Repetir EXACTAMENTE la misma solicitud -> replay idempotente con el mismo código
  const rExact = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: baseOrder }), rExact);
  assert.equal(rExact.statusCode, 200);
  assert.equal(rExact.json().data.idempotentReplay, true);
  assert.equal(rExact.json().data.codigo_pedido, originalOrderCode);

  // 6. Reservar simultáneamente un mismo cupón disponible para dos pedidos distintos -> solo 1 gana
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKRACE05',
        telefono: '0412-6662222',
        descuento_usd: 5,
        min_compra_usd: 20,
        vence: '2099-12-31'
      }
    }),
    createMockRes()
  );

  const race1 = createMockRes();
  const race2 = createMockRes();
  await Promise.all([
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.31',
        body: {
          action: 'create',
          request_id: 'req_coupon_race_1',
          cliente: 'Race 1',
          telefono: '0412-6662222',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          cupon: 'MVKRACE05',
          items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      race1
    ),
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.32',
        body: {
          action: 'create',
          request_id: 'req_coupon_race_2',
          cliente: 'Race 2',
          telefono: '0412-6662222',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          cupon: 'MVKRACE05',
          items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      race2
    )
  ]);

  const statuses = [race1.statusCode, race2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 400], 'Exactamente uno de los dos pedidos simultáneos debe reservar el cupón');
});

// ======================== CORRECCIÓN 3: BLOQUEOS ANIDADOS =============================

test('Corrección 3 (LockService): update_status -> Pago confirmado/Cancelado/Reembolsado sin bloqueos anidados, busy lock y liberación en error', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // Crear 2 pedidos
  const rOrd1 = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_lock_order_1',
        cliente: 'Lock Test 1',
        telefono: '0412-3334455',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rOrd1
  );
  const code1 = rOrd1.json().data.codigo_pedido;

  const rOrd2 = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_lock_order_2',
        cliente: 'Lock Test 2',
        telefono: '0412-3334456',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rOrd2
  );
  const code2 = rOrd2.json().data.codigo_pedido;

  // 1. Confirmar pago desde update_status -> debe pasar con emulador NO reentrante (0 nestedAttempts)
  const rConfViaUpdate = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'update_status', codigo_pedido: code1, estado: 'Pago confirmado', operador: 'admin' }
    }),
    rConfViaUpdate
  );
  assert.equal(rConfViaUpdate.statusCode, 200);
  assert.equal(rConfViaUpdate.json().data.estado, 'Pago confirmado');
  assert.equal(runtime.getLockStats().nestedAttempts, 0, 'Nunca debe ocurrir un intento de bloqueo anidado');
  assert.equal(runtime.isLockHeld(), false);

  // 2. Reembolsar desde update_status -> sin bloqueos anidados
  const rRefViaUpdate = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'update_status', codigo_pedido: code1, estado: 'Reembolsado', motivo: 'Devolución' }
    }),
    rRefViaUpdate
  );
  assert.equal(rRefViaUpdate.statusCode, 200);
  assert.equal(rRefViaUpdate.json().data.estado, 'Reembolsado');
  assert.equal(runtime.getLockStats().nestedAttempts, 0);
  assert.equal(runtime.isLockHeld(), false);

  // 3. Cancelar desde update_status -> sin bloqueos anidados
  const rCanViaUpdate = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'update_status', codigo_pedido: code2, estado: 'Cancelado', motivo: 'Cancelado por cliente' }
    }),
    rCanViaUpdate
  );
  assert.equal(rCanViaUpdate.statusCode, 200);
  assert.equal(rCanViaUpdate.json().data.estado, 'Cancelado');
  assert.equal(runtime.getLockStats().nestedAttempts, 0);
  assert.equal(runtime.isLockHeld(), false);

  // 4. Simular bloqueo ocupado -> respuesta controlada 429 rate_limited
  runtime.setLockBusy(true);
  const rBusy = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'confirm_payment', codigo_pedido: code1 }
    }),
    rBusy
  );
  runtime.setLockBusy(false);
  assert.equal(rBusy.statusCode, 429);
  assert.equal(rBusy.json().status, 'rate_limited');
  assert.equal(runtime.isLockHeld(), false);

  // 5. Simular error dentro de una operación con bloqueo -> el bloqueo DEBE quedar liberado en finally
  runtime.injectSheetWriteFailure('Registro_Ventas', new Error('Fallo simulado de disco Sheets'));
  const rErr = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_lock_error_release',
        cliente: 'Error Lock',
        telefono: '0412-3334457',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rErr
  );
  runtime.clearSheetWriteFailures();
  assert.equal(rErr.statusCode, 502);
  assert.equal(runtime.isLockHeld(), false, 'El bloqueo SIEMPRE debe liberarse en finally tras un error');
});

// ======================== CORRECCIÓN 4: ESCRITURAS PARCIALES Y RECUPERACIÓN ===========

test('Corrección 4 (Recuperación): fallos intermedios en Registro_Ventas, Encargos_Web e Idempotency_Log se compensan y recuperan sin duplicados', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // Crear cupón para pedido mixto
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'manage_coupon',
        operacion: 'create',
        codigo: 'MVKPART10',
        telefono: '0412-4445566',
        descuento_usd: 10,
        min_compra_usd: 50,
        vence: '2099-12-31'
      }
    }),
    createMockRes()
  );

  // --- ESCENARIO A: Pedido mixto con fallo simulado al escribir en Encargos_Web (Registro_Ventas ya se escribió) ---
  const mixedBody = {
    action: 'create',
    request_id: 'req_mixed_recovery_01',
    cliente: 'Cliente Mixto',
    telefono: '0412-4445566',
    metodo_pago: 'Pago Móvil',
    agencia_envio: 'Retiro en Tienda',
    cupon: 'MVKPART10',
    plan_encargo: '2 Partes (50% Abono / 50% Entrega)',
    items: [
      { id: 'NK-AF1-01', tallaSeleccionada: '40', cantidad: 1, modalidad: 'Inmediata' },
      { id: 'NK-AF1-01', tallaSeleccionada: '41', cantidad: 1, modalidad: 'Encargo' }
    ]
  };

  runtime.injectSheetWriteFailure('Encargos_Web', new Error('Fallo temporal escribiendo Encargos_Web'));
  const rFailMixed = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: mixedBody }), rFailMixed);
  runtime.clearSheetWriteFailures();

  assert.equal(rFailMixed.statusCode, 502, 'Nunca debe devolver éxito si falla Encargos_Web');
  assert.equal(runtime.sheets.get('Cupones_VIP')._rows[1][7], 'Disponible', 'Cupón debe compensarse y NO quedar reservado indefinidamente');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:2, 41:0', 'Stock debe restaurarse tras compensación');
  assert.equal(runtime.sheets.get('Registro_Ventas').getLastRow(), 2);
  const partialOrderCode = runtime.sheets.get('Registro_Ventas')._rows[1][0];

  // Reintentar la operación interrumpida -> conserva el MISMO código, NO duplica Registro_Ventas y completa Encargos_Web
  const rRecoverMixed = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: mixedBody }), rRecoverMixed);
  assert.equal(rRecoverMixed.statusCode, 200);
  assert.equal(rRecoverMixed.json().data.codigo_pedido, partialOrderCode, 'Debe conservar el mismo identificador de pedido');
  assert.equal(runtime.sheets.get('Registro_Ventas').getLastRow(), 2, 'NO debe duplicar la fila en Registro_Ventas');
  assert.equal(runtime.sheets.get('Encargos_Web').getLastRow(), 2, 'Debe completar exactamente 1 fila en Encargos_Web');
  assert.equal(runtime.sheets.get('Encargos_Web')._rows[1][12], partialOrderCode);
  assert.equal(runtime.sheets.get('Cupones_VIP')._rows[1][7], 'Reservado');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0', 'Stock debe descontarse exactamente 1 vez');

  // --- ESCENARIO B: Fallo al finalizar Idempotency_Log (2da escritura = COMPLETED) y posterior recuperación ---
  const encargoOnlyBody = {
    action: 'create',
    request_id: 'req_idem_fail_02',
    cliente: 'Cliente Encargo',
    telefono: '0412-4445577',
    metodo_pago: 'Zelle',
    agencia_envio: 'Retiro en Tienda',
    plan_encargo: 'Pago Único (100%)',
    items: [{ id: 'NK-AF1-01', tallaSeleccionada: '41', cantidad: 1, modalidad: 'Encargo' }]
  };

  let idemAttempt = 0;
  runtime.injectSheetWriteFailure('Idempotency_Log', () => {
    idemAttempt += 1;
    // Permitir la 1ra escritura (PROCESSING), fallar en la 2da (COMPLETED)
    if (idemAttempt === 2) {
      throw new Error('Timeout actualizando Idempotency_Log a COMPLETED');
    }
  });
  const rIdemFail = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: encargoOnlyBody }), rIdemFail);
  runtime.clearSheetWriteFailures();

  assert.equal(rIdemFail.statusCode, 502);
  assert.equal(runtime.sheets.get('Encargos_Web').getLastRow(), 3);
  const encCode = runtime.sheets.get('Encargos_Web')._rows[2][12];

  // Reintento recupera sin duplicar Encargos_Web y conserva encCode
  const rIdemRecover = createMockRes();
  await handlers.orders(createMockReq({ method: 'POST', body: encargoOnlyBody }), rIdemRecover);
  assert.equal(rIdemRecover.statusCode, 200);
  assert.equal(rIdemRecover.json().data.codigo_pedido, encCode);
  assert.equal(runtime.sheets.get('Encargos_Web').getLastRow(), 3, 'NO debe duplicar fila en Encargos_Web al recuperar');
});

// ======================== CORRECCIÓN 5: MATRIZ DE TRANSICIONES ========================

test('Corrección 5 (Estados): aplica matriz estricta de transiciones, excepción auditada y auditoría completa', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  const rCreate = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_state_matrix_01',
        cliente: 'Cliente Estados',
        telefono: '0412-2223344',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'CV-LOT-02', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rCreate
  );
  const code = rCreate.json().data.codigo_pedido;

  const update = async (extra) => {
    const res = createMockRes();
    await handlers.admin(
      createMockReq({ method: 'POST', headers: adminAuth, body: { codigo_pedido: code, operador: 'ops@maviko', ...extra } }),
      res
    );
    return res;
  };

  // 1. Pendiente de pago -> Entregado DEBE rechazarse
  assert.equal((await update({ action: 'update_status', estado: 'Entregado' })).statusCode, 400);
  // 2. Pendiente de pago -> Reembolsado DEBE rechazarse (nunca fue pagado)
  assert.equal((await update({ action: 'refund_order', motivo: 'Sin pago' })).statusCode, 400);

  // 3. Flujo válido: Pendiente -> Pago en revisión -> Pago confirmado -> En preparación -> Enviado
  assert.equal((await update({ action: 'update_status', estado: 'Pago en revisión' })).statusCode, 200);
  const rConf1 = await update({ action: 'confirm_payment' });
  assert.equal(rConf1.statusCode, 200);
  assert.equal(rConf1.json().data.puntosAcreditados, 22);

  // Confirmación repetida sobre Pago confirmado -> idempotente (0 puntos extra)
  const rConfDup = await update({ action: 'confirm_payment' });
  assert.equal(rConfDup.statusCode, 200);
  assert.equal(rConfDup.json().data.puntosAcreditados, 0);

  assert.equal((await update({ action: 'update_status', estado: 'En preparación' })).statusCode, 200);
  assert.equal((await update({ action: 'update_status', estado: 'Enviado', guia: 'ZOOM-123' })).statusCode, 200);

  // 4. Enviado -> Pago confirmado DEBE rechazarse
  assert.equal((await update({ action: 'confirm_payment' })).statusCode, 400);
  // 5. Enviado -> Cancelado DEBE rechazarse (corresponde Reembolsado)
  assert.equal((await update({ action: 'cancel_order', motivo: 'Intento cancelar enviado' })).statusCode, 400);
  // 6. Enviado -> En preparación SIN exceptional_override DEBE rechazarse
  assert.equal((await update({ action: 'update_status', estado: 'En preparación' })).statusCode, 400);
  // 7. Enviado -> En preparación CON exceptional_override + motivo -> permitido y auditado
  const rExc = await update({
    action: 'update_status',
    estado: 'En preparación',
    exceptional_override: true,
    motivo: 'Paquete devuelto por agencia antes de salir'
  });
  assert.equal(rExc.statusCode, 200);
  assert.equal(rExc.json().data.exceptional, true);

  // Avanzar a Enviado -> Entregado
  assert.equal((await update({ action: 'update_status', estado: 'Enviado' })).statusCode, 200);
  assert.equal((await update({ action: 'update_status', estado: 'Entregado' })).statusCode, 200);

  // 8. Entregado -> Pago confirmado DEBE rechazarse
  assert.equal((await update({ action: 'confirm_payment' })).statusCode, 400);
  // 9. Entregado -> Reembolsado permitido
  assert.equal((await update({ action: 'refund_order', motivo: 'Garantía aprobada' })).statusCode, 200);
  // 10. Reembolsado -> Pago confirmado DEBE rechazarse
  assert.equal((await update({ action: 'confirm_payment' })).statusCode, 400);

  // Verificar Audit_Log contiene registro de transiciones con estado anterior -> nuevo, operador y motivo
  const logs = runtime.getAuditLogs();
  assert.ok(logs.some((l) => l.accion === 'ADMIN_EXCEPTIONAL_STATUS_OVERRIDE' && l.detalle.includes('Enviado -> En preparación')));
  assert.ok(logs.some((l) => l.accion === 'ADMIN_REEMBOLSADO' && l.detalle.includes('Entregado -> Reembolsado') && l.operador === 'ops@maviko'));
});

// ======================== CORRECCIÓN 6: RATE LIMITING DISTRIBUIDO =====================

test('Corrección 6 (Rate Limit): compartido entre 2 instancias independientes, por teléfono multi-IP, reinicio de ventana y fail-closed en caída', async () => {
  const { runtime, callBackend } = buildTestSuite();
  runtime.seedVerifiedEmail('4125006000', 'dist@ejemplo.com');

  // Store compartido simulado (como Upstash Redis compartido entre múltiples lambdas)
  const sharedStore = createMemoryBackedStore();
  setDistributedStoreForTests(sharedStore);

  try {
    // Instancia A e Instancia B independientes de Vercel
    const instanceA = accountApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV });
    const instanceB = accountApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV });

    // Límite por teléfono es 3 en 15 min: enviamos 2 por Instancia A (IP 1, IP 2) y 1 por Instancia B (IP 3)
    for (let i = 0; i < 3; i++) {
      const targetHandler = i % 2 === 0 ? instanceA : instanceB;
      const r = createMockRes();
      await targetHandler(
        createMockReq({
          method: 'POST',
          ip: `198.51.100.${10 + i}`,
          body: { action: 'request_otp', telefono: '0412-5006000' }
        }),
        r
      );
      assert.equal(r.statusCode, 200);
    }

    // 4ta solicitud desde Instancia B con IP 4 nueva -> bloqueada 429 con Retry-After porque el store es compartido
    const rBlocked = createMockRes();
    await instanceB(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.99',
        body: { action: 'request_otp', telefono: '0412-5006000' }
      }),
      rBlocked
    );
    assert.equal(rBlocked.statusCode, 429);
    assert.ok(Number(rBlocked.headers['retry-after']) >= 1);

    // Simular reinicio de ventana (reset del store compartido) -> vuelve a permitir
    sharedStore.reset();
    const rAfterReset = createMockRes();
    await instanceA(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.100',
        body: { action: 'request_otp', telefono: '0412-5006000' }
      }),
      rAfterReset
    );
    assert.equal(rAfterReset.statusCode, 200);

    // Simular caída del store distribuido -> OTP y Admin deben aplicar fail-closed (503)
    setDistributedStoreForTests({
      async increment() {
        throw new Error('Redis connection refused');
      }
    });

    const rOtpFailClosed = createMockRes();
    await instanceA(
      createMockReq({
        method: 'POST',
        body: { action: 'request_otp', telefono: '0412-5006000' }
      }),
      rOtpFailClosed
    );
    assert.equal(rOtpFailClosed.statusCode, 503, 'OTP debe ser fail-closed (503) cuando cae el store distribuido');

    const adminHandler = adminApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV });
    const rAdminFailClosed = createMockRes();
    await adminHandler(
      createMockReq({
        method: 'POST',
        headers: { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` },
        body: { action: 'confirm_payment', codigo_pedido: 'MVK-VEN-2026-12345678' }
      }),
      rAdminFailClosed
    );
    assert.equal(rAdminFailClosed.statusCode, 503, 'Admin debe ser fail-closed (503) cuando cae el store distribuido');
  } finally {
    resetRateLimitsForTests();
  }
});

// ======================== CORRECCIÓN 7: NONCE HMAC ATÓMICO ============================

test('Corrección 7 (HMAC Nonce): bloquea timestamp vencido, payload alterado, replay simultáneo y audita sin fugas de firmas/secretos', async () => {
  const { runtime } = buildTestSuite();

  // 1. Solicitud válida -> pasa
  const envOk = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  const resOk = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(envOk) } }).getContent());
  assert.equal(resOk.status, 'success');

  // 2. Payload modificado tras firmar -> invalid_signature
  const envTampered = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  envTampered.payload.telefono_normalizado = '4129999999';
  const resTampered = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(envTampered) } }).getContent());
  assert.equal(resTampered.status, 'unauthorized');
  assert.match(resTampered.message, /invalid_signature/);

  // 3. Timestamp expirado (> 5 min) -> timestamp_expired
  const envOld = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  envOld.auth.ts = Date.now() - 10 * 60_000;
  const resOld = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(envOld) } }).getContent());
  assert.equal(resOld.status, 'unauthorized');
  assert.match(resOld.message, /timestamp_expired/);

  // 4. Dos solicitudes simultáneas con el MISMO nonce -> solo 1 pasa, la otra bloqueada por replay_detected
  const envRace = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET);
  const [raceA, raceB] = await Promise.all([
    runtime.mockFetch('https://mock', { method: 'POST', body: JSON.stringify(envRace) }).then((r) => r.json()),
    runtime.mockFetch('https://mock', { method: 'POST', body: JSON.stringify(envRace) }).then((r) => r.json())
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, ['success', 'unauthorized']);

  // 5. Verificar Audit_Log registró los rechazos SIN exponer firmas ni secretos
  const auditJson = JSON.stringify(runtime.getAuditLogs());
  assert.ok(auditJson.includes('BRIDGE_REPLAY_BLOCKED'));
  assert.ok(auditJson.includes('BRIDGE_AUTH_REJECTED'));
  assert.ok(!auditJson.includes(TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET), 'Audit_Log jamás debe contener el secreto');
  assert.ok(!auditJson.includes(envTampered.auth.sig), 'Audit_Log jamás debe contener firmas HMAC');
});

// ======================== CORRECCIÓN 8: LONGITUD MÍNIMA 32 CARACTERES =================

test('Corrección 8 (Secretos 32 chars): rechaza secretos de 31 chars en Vercel y Apps Script, acepta >= 32 chars', async () => {
  assert.equal(MIN_SECRET_LENGTH, 32);
  const secret31 = 'a'.repeat(31);
  const secret32 = 'b'.repeat(32);

  // 1. Vercel: 31 chars rechazados
  assert.throws(() => signBridgeEnvelope('get_account_summary', {}, secret31), /32 caracteres/);
  assert.throws(() => createSessionToken('4121234567', secret31), /32 caracteres/);
  assert.equal(verifyAdminAuthorization({ headers: { authorization: `Bearer ${secret31}` } }, secret31), false);

  // 2. Vercel: 32 chars aceptados
  const env32 = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121234567' }, secret32);
  assert.ok(env32.auth.sig);
  assert.ok(createSessionToken('4121234567', secret32));
  assert.equal(verifyAdminAuthorization({ headers: { authorization: `Bearer ${secret32}` } }, secret32), true);

  // 3. Apps Script: BRIDGE_SECRET de 31 chars rechazado; 32 chars aceptado
  const shortRuntime = createMockAppsScriptRuntime({ BRIDGE_SECRET: secret31, ADMIN_SECRET: secret31 });
  const rShort = JSON.parse(shortRuntime.sandbox.doPost({ postData: { contents: JSON.stringify(env32) } }).getContent());
  assert.equal(rShort.status, 'server_error');
  assert.match(rShort.message, /32/);

  const exact32Runtime = createMockAppsScriptRuntime({ BRIDGE_SECRET: secret32, ADMIN_SECRET: secret32 });
  const rExact = JSON.parse(exact32Runtime.sandbox.doPost({ postData: { contents: JSON.stringify(env32) } }).getContent());
  assert.equal(rExact.status, 'success');

  // 4. Apps Script: ADMIN_SECRET faltante/corto rechazado en acción administrativa
  const badAdminRuntime = createMockAppsScriptRuntime({ BRIDGE_SECRET: secret32, ADMIN_SECRET: secret31 });
  const envAdmin = signBridgeEnvelope('admin_confirm_payment', { codigo_pedido: 'MVK-VEN-2026-12345678' }, secret32, secret32);
  const rBadAdmin = JSON.parse(badAdminRuntime.sandbox.doPost({ postData: { contents: JSON.stringify(envAdmin) } }).getContent());
  assert.equal(rBadAdmin.status, 'server_error');
  assert.match(rBadAdmin.message, /32/);
});

// ======================== SECCIÓN 4 & 8.B/C: INVENTARIO ATÓMICO Y CONCURRENCIA ========

test('Sección 4 (Inventario atómico): dos compras simultáneas por la última unidad solo permiten 1 ganadora y cancelar restaura stock', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // 1. Validar rechazo de cantidad decimal (1.5), producto inexistente y cantidad superior al stock
  const rDec = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_inv_decimal_01',
        cliente: 'Test',
        telefono: '0412-9001111',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1.5, modalidad: 'Inmediata' }]
      }
    }),
    rDec
  );
  assert.equal(rDec.statusCode, 400);

  const rMissingProd = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      body: {
        action: 'create',
        request_id: 'req_inv_missing_01',
        cliente: 'Test',
        telefono: '0412-9001111',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'PRODUCTO-NO-EXISTE', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    rMissingProd
  );
  assert.equal(rMissingProd.statusCode, 400);

  // 2. Dos compras SIMULTÁNEAS por LAST-UNIT-01 (stock vivo = Única:1) -> solo 1 tiene éxito
  const buy1 = createMockRes();
  const buy2 = createMockRes();
  await Promise.all([
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.201',
        body: {
          action: 'create',
          request_id: 'req_last_unit_buyer_1',
          cliente: 'Compradora 1',
          telefono: '0412-9001111',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      buy1
    ),
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.202',
        body: {
          action: 'create',
          request_id: 'req_last_unit_buyer_2',
          cliente: 'Compradora 2',
          telefono: '0412-9002222',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      buy2
    )
  ]);

  const resultCodes = [buy1.statusCode, buy2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(resultCodes, [200, 400], 'Solo una compra debe ganar la última unidad disponible');

  // Verificar que Catalogo_Web quedó en Única:0 (nunca negativo)
  const catRows = runtime.sheets.get('Catalogo_Web')._rows;
  const lastUnitRow = catRows.find((r) => r[0] === 'LAST-UNIT-01');
  assert.equal(lastUnitRow[5], 'Única:0');

  // 3. Cancelar el pedido ganador -> stock vuelve exactamente a Única:1
  const winnerRes = buy1.statusCode === 200 ? buy1 : buy2;
  const winnerCode = winnerRes.json().data.codigo_pedido;

  const rCancel = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'cancel_order', codigo_pedido: winnerCode, motivo: 'Cliente canceló' }
    }),
    rCancel
  );
  assert.equal(rCancel.statusCode, 200);
  assert.equal(rCancel.json().data.stockRestaurado, 1);
  assert.equal(lastUnitRow[5], 'Única:1', 'Al cancelar el pedido debe restaurarse el stock reservado');

  // 4. Confirmar que el stock ahora vuelve a permitir una compra legítima
  const buy3 = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.203',
      body: {
        action: 'create',
        request_id: 'req_last_unit_buyer_3',
        cliente: 'Compradora 3',
        telefono: '0412-9003333',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    buy3
  );
  assert.equal(buy3.statusCode, 200);
  assert.equal(lastUnitRow[5], 'Única:0');
});

// ======================== PARCHE v2.2.1: FÓRMULAS EN CATALOGO_WEB =====================

test('Parche v2.2.1 (Fórmulas en Catalogo_Web): reserva atómica por última unidad SIN sobrescribir fórmulas y libera al cancelar', async () => {
  const { handlers, runtime } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // Simular que la celda Stock_Tallas (col 6, fila 4 -> LAST-UNIT-01) proviene de una fórmula vinculada a Inventario_Stock
  const catSheet = runtime.sheets.get('Catalogo_Web');
  const lastUnitRowIdx = catSheet._rows.findIndex((r) => r[0] === 'LAST-UNIT-01');
  const rowNum = lastUnitRowIdx + 1; // 1-indexed
  const originalFormula = '=BUSCARV(A4,Inventario_Stock!A:C,3,FALSO)';
  catSheet._formulas.set(`${rowNum}:6`, originalFormula);

  // 1. Dos compras simultáneas por la última unidad -> solo 1 gana
  const buy1 = createMockRes();
  const buy2 = createMockRes();
  await Promise.all([
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.211',
        body: {
          action: 'create',
          request_id: 'req_formula_race_buyer_1',
          cliente: 'Formula Buyer 1',
          telefono: '0412-9101111',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      buy1
    ),
    handlers.orders(
      createMockReq({
        method: 'POST',
        ip: '198.51.100.212',
        body: {
          action: 'create',
          request_id: 'req_formula_race_buyer_2',
          cliente: 'Formula Buyer 2',
          telefono: '0412-9102222',
          metodo_pago: 'Pago Móvil',
          agencia_envio: 'Retiro en Tienda',
          items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
        }
      }),
      buy2
    )
  ]);

  const codes = [buy1.statusCode, buy2.statusCode].sort((a, b) => a - b);
  assert.deepEqual(codes, [200, 400], 'Exactamente una compra debe ganar incluso cuando Stock_Tallas es fórmula');

  // 2. Verificar que la fórmula en Catalogo_Web quedó 100% intacta (jamás sobrescrita)
  assert.equal(
    catSheet._formulas.get(`${rowNum}:6`),
    originalFormula,
    'La fórmula de Catalogo_Web NUNCA debe sobrescribirse al reservar inventario'
  );

  // 3. Cancelar el pedido ganador -> libera la reserva en Inventory_Reservations manteniendo intacta la fórmula
  const winnerCode = (buy1.statusCode === 200 ? buy1 : buy2).json().data.codigo_pedido;
  const rCancel = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'cancel_order', codigo_pedido: winnerCode, motivo: 'Cancelación prueba fórmula' }
    }),
    rCancel
  );
  assert.equal(rCancel.statusCode, 200);
  assert.equal(rCancel.json().data.stockRestaurado, 1);
  assert.equal(catSheet._formulas.get(`${rowNum}:6`), originalFormula, 'La fórmula sigue intacta tras cancelar');

  // 4. Nueva compra posterior vuelve a pasar limpiamente
  const buy3 = createMockRes();
  await handlers.orders(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.213',
      body: {
        action: 'create',
        request_id: 'req_formula_race_buyer_3',
        cliente: 'Formula Buyer 3',
        telefono: '0412-9103333',
        metodo_pago: 'Pago Móvil',
        agencia_envio: 'Retiro en Tienda',
        items: [{ id: 'LAST-UNIT-01', tallaSeleccionada: 'Única', cantidad: 1, modalidad: 'Inmediata' }]
      }
    }),
    buy3
  );
  assert.equal(buy3.statusCode, 200);
  assert.equal(catSheet._formulas.get(`${rowNum}:6`), originalFormula);
});

// ======================== OPTIMIZACIÓN AUTOMÁTICA DE IMÁGENES CDN =====================

test('Rendimiento (Imágenes): optimizeExternalImageUrl reduce width=5000/1125, 1920x0 y w=1200 a 800px sin alterar otros hosts', () => {
  const { optimizeExternalImageUrl } = require('../api/_lib/catalog');

  assert.equal(
    optimizeExternalImageUrl('https://multimarcasperfumes.cl/cdn/shop/files/a.webp?v=1&width=5000'),
    'https://multimarcasperfumes.cl/cdn/shop/files/a.webp?v=1&width=800'
  );
  assert.equal(
    optimizeExternalImageUrl('https://silkperfumes.cl/cdn/shop/files/b.png?v=2&width=1125'),
    'https://silkperfumes.cl/cdn/shop/files/b.png?v=2&width=800'
  );
  assert.equal(
    optimizeExternalImageUrl('https://cl-cenco-pim-resizer.ecomm.cencosud.com/unsafe/adaptive-fit-in/1920x0/prd-cl/img.jpg'),
    'https://cl-cenco-pim-resizer.ecomm.cencosud.com/unsafe/adaptive-fit-in/800x0/prd-cl/img.jpg'
  );
  assert.equal(
    optimizeExternalImageUrl('https://media.falabella.com/falabellaCL/80059606_1/w=1200,h=1200,fit=pad'),
    'https://media.falabella.com/falabellaCL/80059606_1/w=800,h=800,fit=pad'
  );
  // Otros hosts y rutas locales quedan intactos
  assert.equal(
    optimizeExternalImageUrl('https://o2sports.cl/cdn/800/uploads/products/lg/prod.webp'),
    'https://o2sports.cl/cdn/800/uploads/products/lg/prod.webp'
  );
  assert.equal(optimizeExternalImageUrl('./maviko-monogram.svg'), './maviko-monogram.svg');
});

// ======================== VENTAS DIRECTAS Y ABONOS (v2.3) =============================

test('Ventas Directas & Abonos (v2.3): flujo completo multiprenda, reserva stock, protección de confirmación parcial, abonos en Bs/USD, liquidación automática con puntos y visibilidad en Mi Cuenta', async () => {
  const { runtime, handlers } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };
  const clientPhone = '0412-8801122';
  const clientNorm = '4128801122';

  // 1. Crear venta directa con 2 artículos (1 de catálogo con stock + 1 artículo manual) y abono inicial de $30 sobre total $125
  const rSale = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Valentina Directa',
        telefono: clientPhone,
        metodo_pago: 'Pago Móvil',
        referencia: 'REF-AB1',
        tasa_bcv: 55,
        abono_inicial_usd: 30,
        fecha_limite: '2026-12-30',
        vendedor: 'TIENDA_MARIA',
        nota: 'Apartado 15 días',
        items: [
          { id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true },
          { id: '', nombre: 'Cartera Especial Manual', talla: 'Única', cantidad: 1, precio_usd: 40, descontar_stock: false }
        ]
      }
    }),
    rSale
  );

  assert.equal(rSale.statusCode, 200);
  const saleData = rSale.json().data;
  assert.match(saleData.codigo_pedido, /^MVK-DIR-\d{4}-[A-F0-9]{6}$/);
  assert.equal(saleData.totalUSD, 125);
  assert.equal(saleData.abonadoUSD, 30);
  assert.equal(saleData.saldoPendienteUSD, 95);
  assert.equal(saleData.estado, 'Pago parcial');
  assert.equal(saleData.puntosAcreditados, 0, 'No debe acreditar puntos mientras haya saldo pendiente');
  assert.equal(saleData.stockReservado, 1, 'Debe reservar el stock del producto de catálogo');

  // Verificar que el stock de NK-AF1-01 talla 40 bajó de 2 a 1 en Catalogo_Web
  const catRows = runtime.sheets.get('Catalogo_Web')._rows;
  assert.equal(catRows[1][5], '40:1, 41:0');

  // Verificar que se creó Abonos_Pagos con el 1er abono y Registro_Ventas conservó columnas A..Q + agregó R..T
  const abonosRows = runtime.sheets.get('Abonos_Pagos')._rows;
  assert.equal(abonosRows.length, 2);
  assert.equal(abonosRows[1][1], saleData.codigo_pedido);
  assert.equal(abonosRows[1][6], 30);

  // 2. Protección: intentar confirmar pago manualmente mientras sigue en Pago parcial con saldo > 0 debe bloquearse
  const rPremature = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'confirm_payment', codigo_pedido: saleData.codigo_pedido }
    }),
    rPremature
  );
  assert.equal(rPremature.statusCode, 400);
  assert.match(rPremature.json().message, /saldo pendiente/i);

  // 3. El cliente consulta Mi Cuenta (sesión autenticada) y ve el progreso de abonos y saldo pendiente
  const sessionToken = createSessionToken(clientNorm, TEST_ENV.SESSION_SECRET);
  const rAcc1 = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'GET',
      headers: { cookie: `maviko_session=${sessionToken}` }
    }),
    rAcc1
  );
  assert.equal(rAcc1.statusCode, 200);
  const acc1 = rAcc1.json().data;
  assert.equal(acc1.puntosTotales, 0);
  assert.equal(acc1.pedidos.length, 1);
  assert.equal(acc1.pedidos[0].codigo, saleData.codigo_pedido);
  assert.equal(acc1.pedidos[0].tipo, 'Venta Directa');
  assert.equal(acc1.pedidos[0].tieneAbonos, true);
  assert.equal(acc1.pedidos[0].abonadoUSD, '30.00');
  assert.equal(acc1.pedidos[0].saldoPendienteUSD, '95.00');
  assert.equal(acc1.pedidos[0].fechaLimite, '2026-12-30');
  assert.equal(acc1.pedidos[0].abonos.length, 1);

  // 4. Rechazar sobrepago (intentar abonar $100 cuando solo debe $95)
  const rOverpay = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'register_installment',
        codigo_pedido: saleData.codigo_pedido,
        monto_usd: 100,
        metodo_pago: 'Zelle'
      }
    }),
    rOverpay
  );
  assert.equal(rOverpay.statusCode, 400);
  assert.match(rOverpay.json().message, /supera el saldo pendiente/i);

  // 5. Registrar 2do abono en Bolívares con tasa BCV diferente (2750 Bs / 55 = $50 USD)
  const rAb2 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'register_installment',
        codigo_pedido: saleData.codigo_pedido,
        monto_bs: 2750,
        tasa_bcv: 55,
        metodo_pago: 'Pago Móvil',
        referencia: 'REF-AB2',
        nota: '2do abono en Bs'
      }
    }),
    rAb2
  );
  assert.equal(rAb2.statusCode, 200);
  const ab2 = rAb2.json().data;
  assert.equal(ab2.montoUSD, 50);
  assert.equal(ab2.abonadoUSD, 80);
  assert.equal(ab2.saldoPendienteUSD, 45);
  assert.equal(ab2.estado, 'Pago parcial');
  assert.equal(ab2.pagadoCompleto, false);

  // 6. Registrar 3er y último abono ($45) -> liquida al 100%, pasa a Pago confirmado y acredita 125 puntos VIP
  const rAb3 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'register_installment',
        codigo_pedido: saleData.codigo_pedido,
        monto_usd: 45,
        metodo_pago: 'Efectivo / Divisas',
        referencia: 'EFECTIVO',
        nota: 'Saldo final'
      }
    }),
    rAb3
  );
  assert.equal(rAb3.statusCode, 200);
  const ab3 = rAb3.json().data;
  assert.equal(ab3.abonadoUSD, 125);
  assert.equal(ab3.saldoPendienteUSD, 0);
  assert.equal(ab3.estado, 'Pago confirmado');
  assert.equal(ab3.pagadoCompleto, true);
  assert.equal(ab3.puntosAcreditados, 125);

  // Verificar en Mi Cuenta que ahora tiene 125 puntos y saldo $0.00 con 3 abonos registrados
  const rAcc2 = createMockRes();
  await handlers.account(
    createMockReq({
      method: 'GET',
      headers: { cookie: `maviko_session=${sessionToken}` }
    }),
    rAcc2
  );
  assert.equal(rAcc2.statusCode, 200);
  const acc2 = rAcc2.json().data;
  assert.equal(acc2.puntosTotales, 125);
  assert.equal(acc2.pedidos[0].estado, 'Pago confirmado');
  assert.equal(acc2.pedidos[0].saldoPendienteUSD, '0.00');
  assert.equal(acc2.pedidos[0].abonos.length, 3);

  // 7. Cancelar una venta directa en Pago parcial restaura el stock automáticamente
  const rSaleCancel = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Cliente Cancelado',
        telefono: '0412-8809999',
        metodo_pago: 'Efectivo / Divisas',
        abono_inicial_usd: 20,
        items: [{ id: 'LAST-UNIT-01', talla: 'Única', cantidad: 1, precio_usd: 60, descontar_stock: true }]
      }
    }),
    rSaleCancel
  );
  assert.equal(rSaleCancel.statusCode, 200);
  const cancelCode = rSaleCancel.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:0');

  const rDoCancel = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'cancel_order', codigo_pedido: cancelCode, motivo: 'Cliente desistió del apartado' }
    }),
    rDoCancel
  );
  assert.equal(rDoCancel.statusCode, 200);
  assert.equal(rDoCancel.json().data.stockRestaurado, 1);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:1');
  assert.equal(runtime.isLockHeld(), false, 'El bloqueo nunca debe quedar retenido tras operaciones de ventas directas/abonos');
});

test('Ventas Directas (v2.3): unificar nuevos productos a una venta abierta recalcula total/saldo, reserva stock adicional, acredita puntos totales y restaura todo al cancelar', async () => {
  const { runtime, handlers } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // 1. Venta inicial: 1x NK-AF1-01 ($85) con abono inicial $30 -> Saldo $55
  const rOpen = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Sofía Cuenta Abierta',
        telefono: '0414-7771234',
        metodo_pago: 'Pago Móvil',
        abono_inicial_usd: 30,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true }]
      }
    }),
    rOpen
  );
  assert.equal(rOpen.statusCode, 200);
  const codigo = rOpen.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[2][5], '5');

  // 2. Días después, la cliente agrega 1x CV-LOT-02 ($22.50) + 1x Accesorio Manual ($40) y da $20 extra hoy
  const rAdd = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'add_items_to_order',
        codigo_pedido: codigo,
        abono_adicional_usd: 20,
        metodo_pago: 'Zelle',
        referencia: 'ZELLE-ADD',
        items: [
          { id: 'CV-LOT-02', talla: 'Única', cantidad: 1, precio_usd: 22.5, descontar_stock: true },
          { id: '', nombre: 'Accesorio Manual', talla: 'Única', cantidad: 1, precio_usd: 40, descontar_stock: false }
        ]
      }
    }),
    rAdd
  );
  assert.equal(rAdd.statusCode, 200);
  const addData = rAdd.json().data;
  assert.equal(addData.totalAnteriorUSD, 85);
  assert.equal(addData.adicionalUSD, 62.5);
  assert.equal(addData.nuevoTotalUSD, 147.5);
  assert.equal(addData.abonadoUSD, 50);
  assert.equal(addData.saldoPendienteUSD, 97.5);
  assert.equal(addData.stockReservado, 1);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[2][5], '4', 'Debe descontar el stock del producto agregado');

  // 3. Liquidar el saldo unificado ($97.50) -> Pago confirmado y 147 puntos VIP totales
  const rPay = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'register_installment',
        codigo_pedido: codigo,
        monto_usd: 97.5,
        metodo_pago: 'Efectivo / Divisas'
      }
    }),
    rPay
  );
  assert.equal(rPay.statusCode, 200);
  assert.equal(rPay.json().data.estado, 'Pago confirmado');
  assert.equal(rPay.json().data.puntosAcreditados, 147);

  // 4. Intentar sumar productos a una venta ya confirmada/cerrada debe rechazarse
  const rClosed = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'add_items_to_order',
        codigo_pedido: codigo,
        items: [{ id: '', nombre: 'Extra Cerrado', cantidad: 1, precio_usd: 15, descontar_stock: false }]
      }
    }),
    rClosed
  );
  assert.equal(rClosed.statusCode, 400);

  // 5. Venta abierta con producto sumado y luego cancelada -> debe restaurar el stock de AMBOS productos
  const rOpen2 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Cliente Cancel Multiprenda',
        telefono: '0414-7779999',
        abono_inicial_usd: 10,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true }]
      }
    }),
    rOpen2
  );
  const cod2 = rOpen2.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:0, 41:0');

  const rAdd2 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'add_items_to_order',
        codigo_pedido: cod2,
        items: [{ id: 'LAST-UNIT-01', talla: 'Única', cantidad: 1, precio_usd: 60, descontar_stock: true }]
      }
    }),
    rAdd2
  );
  assert.equal(rAdd2.statusCode, 200);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:0');

  const rCancel2 = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: { action: 'cancel_order', codigo_pedido: cod2, motivo: 'Cancelación cuenta unificada' }
    }),
    rCancel2
  );
  assert.equal(rCancel2.statusCode, 200);
  assert.equal(rCancel2.json().data.stockRestaurado, 2);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:1');
  assert.equal(runtime.isLockHeld(), false);
});

test('Comprobante PDF (v2.3): al liquidar el 100% archiva automáticamente el PDF en MAVIKO_Recibos, guarda el link en Registro_Ventas (Col U) y soporta recibo manual en abonos parciales', async () => {
  const { runtime, handlers } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };

  // 1. Crear venta directa con abono parcial ($25 de $85) -> aún NO archiva PDF automático
  const rSale = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Camila Recibo',
        telefono: '0424-1112233',
        metodo_pago: 'Pago Móvil',
        referencia: 'REF-REC1',
        abono_inicial_usd: 25,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true }]
      }
    }),
    rSale
  );
  assert.equal(rSale.statusCode, 200);
  const codigo = rSale.json().data.codigo_pedido;
  assert.equal(runtime.driveFiles.length, 0, 'No debe archivar PDF final automáticamente mientras haya saldo pendiente');

  // 2. Emitir recibo manual mientras está en Pago parcial -> contiene estado parcial y saldo pendiente
  const partialRes = JSON.parse(
    runtime.sandbox.handleAdminGenerateReceipt({ codigo_pedido: codigo, operador: 'TEST_ADMIN', save_to_drive: true }).getContent()
  );
  assert.equal(partialRes.status, 'success');
  assert.equal(runtime.driveFiles.length, 1);
  assert.equal(runtime.driveFiles[0].folder, 'MAVIKO_Recibos');
  assert.match(runtime.driveFiles[0].sourceHtml, /PAGO PARCIAL/);
  assert.match(runtime.driveFiles[0].sourceHtml, /\$60\.00 USD/);

  // 3. Liquidar los $60 restantes -> archiva automáticamente el PDF final PAGADO 100% y actualiza Col U (Recibo_PDF)
  const rFinal = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'register_installment',
        codigo_pedido: codigo,
        monto_usd: 60,
        metodo_pago: 'Zelle',
        referencia: 'ZELLE-FINAL'
      }
    }),
    rFinal
  );
  assert.equal(rFinal.statusCode, 200);
  const finalData = rFinal.json().data;
  assert.equal(finalData.pagadoCompleto, true);
  assert.equal(finalData.puntosAcreditados, 85);
  assert.match(finalData.reciboPdfUrl, /^https:\/\/drive\.google\.com\/file\/d\/mock_pdf_2\/view$/);

  assert.equal(runtime.driveFiles.length, 2);
  const finalPdf = runtime.driveFiles[1];
  assert.equal(finalPdf.folder, 'MAVIKO_Recibos');
  assert.match(finalPdf.name, /^MAVIKO_Recibo_MVK-DIR-/);
  assert.match(finalPdf.sourceHtml, /PAGADO 100%/);
  assert.match(finalPdf.sourceHtml, /Camila Recibo/);
  assert.match(finalPdf.sourceHtml, /REF-REC1/);
  assert.match(finalPdf.sourceHtml, /ZELLE-FINAL/);
  assert.match(finalPdf.sourceHtml, /\+85 puntos acreditados/);

  // Verificar que el link quedó guardado en Recibo_PDF (Col U = índice 20) sin mover A..Q
  const ventasRows = runtime.sheets.get('Registro_Ventas')._rows;
  assert.equal(ventasRows[0][20], 'Recibo_PDF');
  assert.equal(ventasRows[1][20], finalData.reciboPdfUrl);
  assert.equal(runtime.isLockHeld(), false);
});

test('Plantilla Sheets (v2.3.1): escribirEnPrimeraFilaVacia inserta en fila 3 aunque filas 3..50 tengan celdas pre-formateadas vacías, y formatea fechas Date como dd/MM/yyyy HH:mm', async () => {
  const { runtime, handlers } = buildTestSuite();
  const adminAuth = { authorization: `Bearer ${TEST_ENV.ADMIN_API_SECRET}` };
  const sheetV = runtime.sheets.get('Registro_Ventas');

  // Fila 2 ocupada + filas 3..50 con columna A vacía y columna Q con valor "" (como plantilla real con fórmulas)
  sheetV._rows.push(['MVK-VEN-7483', '22/11/2026', 'Genesis', '0412-0000000', 'Pago Móvil', '', '', '', 20, 0, 0, 'Lonchera', 'Pago confirmado', '', 20, 'WEB_DIRECTA', '']);
  for (let r = 3; r <= 50; r++) {
    const emptyTemplateRow = new Array(17).fill('');
    emptyTemplateRow[16] = 0; // Simula fórmula en col Q (comision_usd) que inflaba getLastRow() a 50
    sheetV._rows.push(emptyTemplateRow);
  }
  assert.equal(sheetV.getLastRow(), 50);

  // Nueva venta directa debe escribirse en la fila 3 (índice 2), NO en la fila 51
  const rSale = createMockRes();
  await handlers.admin(
    createMockReq({
      method: 'POST',
      headers: adminAuth,
      body: {
        action: 'create_direct_sale',
        cliente: 'Cliente Fila Visible',
        metodo_pago: 'Pago Móvil',
        abono_inicial_usd: 1,
        items: [{ id: '', nombre: 'Prueba Fila 3', cantidad: 1, precio_usd: 2, descontar_stock: false }]
      }
    }),
    rSale
  );
  assert.equal(rSale.statusCode, 200);
  const codigo = rSale.json().data.codigo_pedido;
  assert.equal(sheetV._rows[2][0], codigo, 'La nueva venta debe quedar en fila 3 (visible inmediatamente), nunca en fila 51');

  // Verificar formato corto de fecha cuando Sheets almacena un objeto Date en Abonos_Pagos
  const abSheet = runtime.sheets.get('Abonos_Pagos');
  abSheet._rows[1][2] = new Date('2026-12-10T21:41:00-04:00');
  const abInfo = runtime.sandbox.getAbonosForOrder(runtime.sandbox.getSpreadsheet(), codigo);
  assert.equal(abInfo.historial[0].fecha, '10/12/2026 21:41');
});

// ======================== PANEL PRIVADO /admin + RBAC (v2.4) ==========================

test('Panel /admin & RBAC (v2.4): aislamiento de cookies, hash de contraseñas, permisos ADMIN vs VENDEDOR, anti-suplantación de vendedor y revocación de sesión al salir', async () => {
  const { runtime, handlers } = buildTestSuite();

  // 1. Acceso sin sesión a GET /api/staff -> 401
  const rNoAuth = createMockRes();
  await handlers.staff(createMockReq({ method: 'GET' }), rNoAuth);
  assert.equal(rNoAuth.statusCode, 401);

  // 2. Cookie de cliente (maviko_session) NO puede acceder a /api/staff -> 401
  const customerToken = createSessionToken('4121234567', TEST_ENV.SESSION_SECRET);
  const rCustCookie = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'GET', headers: { cookie: `maviko_session=${customerToken}; maviko_staff_session=${customerToken}` } }),
    rCustCookie
  );
  assert.equal(rCustCookie.statusCode, 401, 'Una cookie de cliente jamás debe autenticarse como staff');

  // 3. Crear usuario ADMIN (genesis) y usuario VENDEDOR (maria) en Staff_Users (contraseñas hasheadas con salt)
  const createAdminRes = JSON.parse(
    runtime.sandbox.handleAdminStaffManage({
      operacion: 'upsert',
      username: 'genesis',
      nombre: 'Genesis Contreras',
      vendedor_id: 'ADMIN_GENESIS',
      role: 'ADMIN',
      password: 'ClaveSeguraAdmin2026!',
      operador: 'SHEETS_ADMIN'
    }).getContent()
  );
  assert.equal(createAdminRes.status, 'success');

  const createSellerRes = JSON.parse(
    runtime.sandbox.handleAdminStaffManage({
      operacion: 'upsert',
      username: 'maria',
      nombre: 'María López',
      vendedor_id: 'VEND_MARIA',
      role: 'VENDEDOR',
      password: 'ClaveVendedora123',
      operador: 'SHEETS_ADMIN'
    }).getContent()
  );
  assert.equal(createSellerRes.status, 'success');

  // Verificar que Staff_Users NUNCA guarda contraseñas en texto plano
  const staffRows = runtime.sheets.get('Staff_Users')._rows;
  assert.equal(staffRows.length, 3);
  assert.notEqual(staffRows[1][4], 'ClaveSeguraAdmin2026!');
  assert.equal(staffRows[1][4].length, 64, 'Password_Hash debe ser SHA-256 hex');
  assert.equal(staffRows[1][5].length, 32, 'Password_Salt debe tener 32 hex chars');

  // 4. Login de VENDEDOR (maria) -> cookie HttpOnly maviko_staff_session
  const rLoginSeller = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.70',
      body: { action: 'login', username: 'maria', password: 'ClaveVendedora123' }
    }),
    rLoginSeller
  );
  assert.equal(rLoginSeller.statusCode, 200);
  const sellerCookieHdr = rLoginSeller.headers['set-cookie'];
  assert.match(sellerCookieHdr, /maviko_staff_session=/);
  assert.match(sellerCookieHdr, /HttpOnly/);
  const sellerCookie = sellerCookieHdr.split(';')[0];

  // 5. VENDEDOR crea venta directa intentando suplantar otro vendedor -> el servidor FORZA VEND_MARIA
  const rSellerSale = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.70',
      headers: { cookie: sellerCookie },
      body: {
        action: 'create_direct_sale',
        cliente: 'Clienta POS Móvil',
        telefono: '0412-6667788',
        vendedor: 'OTRO_VENDEDOR_FALSO',
        metodo_pago: 'Pago Móvil',
        abono_inicial_usd: 20,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true }]
      }
    }),
    rSellerSale
  );
  assert.equal(rSellerSale.statusCode, 200);
  const posCode = rSellerSale.json().data.codigo_pedido;
  const ventasRows = runtime.sheets.get('Registro_Ventas')._rows;
  assert.equal(ventasRows[1][15], 'VEND_MARIA', 'Un VENDEDOR no puede suplantar el vendedor_id de otro');

  // 6. VENDEDOR intenta acciones exclusivas de ADMIN (cancelar, confirmar pago, gestionar equipo) -> 403
  for (const forbidden of [
    { action: 'cancel_order', codigo_pedido: posCode },
    { action: 'confirm_payment', codigo_pedido: posCode },
    { action: 'refund_order', codigo_pedido: posCode },
    { action: 'manage_staff', operacion: 'list' }
  ]) {
    const rForb = createMockRes();
    await handlers.staff(
      createMockReq({ method: 'POST', ip: '198.51.100.70', headers: { cookie: sellerCookie }, body: forbidden }),
      rForb
    );
    assert.equal(rForb.statusCode, 403, `VENDEDOR no debe poder ejecutar ${forbidden.action}`);
  }

  // 7. VENDEDOR SÍ puede registrar abono y liquidar + generar PDF
  const rSellerAb = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.70',
      headers: { cookie: sellerCookie },
      body: { action: 'register_installment', codigo_pedido: posCode, monto_usd: 65, metodo_pago: 'Zelle', referencia: 'Z-POS' }
    }),
    rSellerAb
  );
  assert.equal(rSellerAb.statusCode, 200);
  assert.equal(rSellerAb.json().data.estado, 'Pago confirmado');
  assert.match(rSellerAb.json().data.reciboPdfUrl, /^https:\/\/drive\.google\.com/);

  // 8. Login de ADMIN (genesis) -> puede listar pedidos, ver equipo y desactivar a maria
  const rLoginAdmin = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.71',
      body: { action: 'login', username: 'genesis', password: 'ClaveSeguraAdmin2026!' }
    }),
    rLoginAdmin
  );
  assert.equal(rLoginAdmin.statusCode, 200);
  const adminCookie = rLoginAdmin.headers['set-cookie'].split(';')[0];

  const rList = createMockRes();
  await handlers.staff(createMockReq({ method: 'GET', headers: { cookie: adminCookie } }), rList);
  assert.equal(rList.statusCode, 200);
  assert.equal(rList.json().data.orders.length, 1);
  assert.ok(rList.json().data.catalog.length >= 3);

  const rDisable = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.71',
      headers: { cookie: adminCookie },
      body: { action: 'manage_staff', operacion: 'toggle', username: 'maria', activo: false }
    }),
    rDisable
  );
  assert.equal(rDisable.statusCode, 200);

  // María desactivada ya no puede iniciar sesión
  const rBlockedLogin = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.72',
      body: { action: 'login', username: 'maria', password: 'ClaveVendedora123' }
    }),
    rBlockedLogin
  );
  assert.equal(rBlockedLogin.statusCode, 401);

  // 9. Logout revoca la sesión de ADMIN inmediatamente (reusar cookie -> 401)
  const rLogout = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'POST', headers: { cookie: adminCookie }, body: { action: 'logout' } }),
    rLogout
  );
  assert.equal(rLogout.statusCode, 200);

  const rAfterLogout = createMockRes();
  await handlers.staff(createMockReq({ method: 'GET', headers: { cookie: adminCookie } }), rAfterLogout);
  assert.equal(rAfterLogout.statusCode, 401, 'Una sesión de equipo cerrada jamás debe seguir funcionando');
});

test('Auditoría v2.4.1: idempotencia en create_direct_sale evita duplicados, auto-tasa BCV en servidor, protección de comision_usd, estado alias "Pendiente por verificar pago" y limpieza de reservas huérfanas', async () => {
  const { runtime, handlers } = buildTestSuite();
  const ventasSheet = runtime.sheets.get('Registro_Ventas');
  // Simular encabezado real de producción en Col Q = comision_usd
  ventasSheet._rows[0][16] = 'comision_usd';

  // Crear ADMIN y hacer login
  runtime.sandbox.handleAdminStaffManage({
    operacion: 'upsert',
    username: 'genesis',
    nombre: 'Genesis',
    vendedor_id: 'ADMIN_GENESIS',
    role: 'ADMIN',
    password: 'ClaveAudit2026!',
    operador: 'SHEETS_ADMIN'
  });
  const rLogin = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'POST', ip: '198.51.100.80', body: { action: 'login', username: 'genesis', password: 'ClaveAudit2026!' } }),
    rLogin
  );
  const cookie = rLogin.headers['set-cookie'].split(';')[0];

  // 1. Enviar misma venta 2 veces con el mismo request_id y tasa_bcv=0 -> servidor inyecta BCV (50) y NO duplica la venta ni el stock
  const saleBody = {
    action: 'create_direct_sale',
    request_id: 'pos_retry_idempotency_test_01',
    cliente: 'Noris Audit',
    telefono: '0416-2359105',
    metodo_pago: 'Pago Móvil',
    descuento_usd: 10,
    abono_inicial_usd: 0,
    items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 85, descontar_stock: true }]
  };

  const r1 = createMockRes();
  await handlers.staff(createMockReq({ method: 'POST', ip: '198.51.100.80', headers: { cookie }, body: saleBody }), r1);
  assert.equal(r1.statusCode, 200);
  const code1 = r1.json().data.codigo_pedido;

  const r2 = createMockRes();
  await handlers.staff(createMockReq({ method: 'POST', ip: '198.51.100.80', headers: { cookie }, body: saleBody }), r2);
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().data.codigo_pedido, code1, 'Reintento con mismo request_id debe devolver la misma venta sin duplicar');
  assert.equal(r2.json().data.idempotentReplay, true);
  assert.equal(ventasSheet._rows.length, 2, 'Solo debe existir 1 fila en Registro_Ventas');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0', 'No debe descontar doble stock');

  // Verificar auto-tasa BCV (50) -> Total_USD=75, Total_BS=3750, Tasa_BCV=50, y Col Q (comision_usd) intacta sin texto
  assert.equal(ventasSheet._rows[1][8], 75);
  assert.equal(ventasSheet._rows[1][9], 3750);
  assert.equal(ventasSheet._rows[1][10], 50);
  assert.equal(ventasSheet._rows[1][16], '', 'Nunca escribir texto de descuento/notas dentro de comision_usd');
  assert.equal(ventasSheet._rows[0][21], 'Notas_Venta');
  assert.match(String(ventasSheet._rows[1][21]), /Desc: -\$10\.00/);

  // 2. Compatibilidad con estado heredado "Pendiente por verificar pago"
  ventasSheet._rows[1][12] = 'Pendiente por verificar pago';
  const rAb = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.80',
      headers: { cookie },
      body: { action: 'register_installment', codigo_pedido: code1, monto_usd: 25, metodo_pago: 'Pago Móvil' }
    }),
    rAb
  );
  assert.equal(rAb.statusCode, 200, 'Debe aceptar abonos sobre filas en "Pendiente por verificar pago"');
  assert.equal(rAb.json().data.saldoPendienteUSD, 50);

  // 3. Limpieza de reservas huérfanas: crear 2da venta, borrarla "a mano" de Registro_Ventas y correr limpieza -> restaura stock sin tocar la 1ra venta
  const rOrphan = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.80',
      headers: { cookie },
      body: {
        action: 'create_direct_sale',
        cliente: 'Borrado Manual',
        abono_inicial_usd: 0,
        items: [{ id: 'LAST-UNIT-01', talla: 'Única', cantidad: 1, precio_usd: 60, descontar_stock: true }]
      }
    }),
    rOrphan
  );
  assert.equal(rOrphan.statusCode, 200);
  const orphanCode = rOrphan.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:0');

  // Simular borrado manual de la fila 3 de Registro_Ventas
  ventasSheet._rows.splice(2, 1);

  const clean = runtime.sandbox._cleanupOrphanReservationsUnlocked(runtime.sandbox.getSpreadsheet(), 'AUDIT_TEST');
  assert.deepEqual(Array.from(clean.orphanOrders), [orphanCode]);
  assert.equal(clean.restoredUnits, 1);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:1', 'Debe restaurar el stock de la fila borrada a mano');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0', 'NO debe tocar la reserva válida de la venta vigente');
});

test('PDF WhatsApp v2.4.2: genera PDF descargable (base64) desde apartado $0 con sello APARTADO · PENDIENTE DE PAGO y equivalente en Bs (tasa BCV)', async () => {
  const { runtime, handlers } = buildTestSuite();
  runtime.sandbox.handleAdminStaffManage({
    operacion: 'upsert',
    username: 'genesis',
    nombre: 'Genesis',
    vendedor_id: 'ADMIN_GENESIS',
    role: 'ADMIN',
    password: 'ClavePdf2026!',
    operador: 'SHEETS_ADMIN'
  });
  const rLogin = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'POST', ip: '198.51.100.85', body: { action: 'login', username: 'genesis', password: 'ClavePdf2026!' } }),
    rLogin
  );
  const cookie = rLogin.headers['set-cookie'].split(';')[0];

  // Crear apartado sin abono ($0 sobre $60)
  const rSale = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.85',
      headers: { cookie },
      body: {
        action: 'create_direct_sale',
        cliente: 'Clienta Apartado',
        telefono: '0414-5550011',
        abono_inicial_usd: 0,
        items: [{ id: 'LAST-UNIT-01', talla: 'Única', cantidad: 1, precio_usd: 60, descontar_stock: true }]
      }
    }),
    rSale
  );
  assert.equal(rSale.statusCode, 200);
  const code = rSale.json().data.codigo_pedido;

  // Pedir PDF descargable (include_base64: true) aunque el abono sea $0
  const rPdf = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.85',
      headers: { cookie },
      body: { action: 'generate_receipt', codigo_pedido: code, include_base64: true }
    }),
    rPdf
  );
  assert.equal(rPdf.statusCode, 200);
  const d = rPdf.json().data;
  assert.ok(d.pdfBase64 && d.pdfBase64.length > 50, 'Debe retornar pdfBase64 para descarga directa');
  assert.match(d.pdfUrl, /^https:\/\/drive\.google\.com/);
  const decoded = Buffer.from(d.pdfBase64, 'base64').toString('utf8');
  assert.match(decoded, /APARTADO · PENDIENTE DE PAGO/);
  assert.match(decoded, /Nota de Apartado/);
  assert.match(decoded, /Bs\. 3000\.00/);
  assert.match(decoded, /Tasa BCV: 50\.00/);
  assert.match(decoded, /data:image\/png;base64,/);
  assert.match(decoded, /Georgia/);
  assert.match(decoded, /border-bottom:2px solid #B8532A/);

  // Regresión v2.4.5: manage_staff upsert sin campo `activo` (como envía admin.js) NO debe romper HMAC (invalid_signature)
  const rUpsert = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.85',
      headers: { cookie },
      body: {
        action: 'manage_staff',
        operacion: 'upsert',
        username: 'vendedora_ana',
        nombre: 'Ana Ventas',
        vendedor_id: 'VEND_ANA',
        role: 'VENDEDOR',
        password: 'ClaveAna2026!'
      }
    }),
    rUpsert
  );
  assert.equal(rUpsert.statusCode, 200, 'Crear vendedor sin campo activo debe pasar firma HMAC');
  assert.equal(rUpsert.json().status, 'success');

  // También verifica que canonicalStringify ignore propiedades undefined al firmar
  const envUndef = signBridgeEnvelope(
    'admin_staff_manage',
    { operacion: 'list', campo_opcional: undefined },
    TEST_ENV.APPS_SCRIPT_BRIDGE_SECRET,
    TEST_ENV.ADMIN_API_SECRET
  );
  const wireRes = JSON.parse(runtime.sandbox.doPost({ postData: { contents: JSON.stringify(envUndef) } }).getContent());
  assert.equal(wireRes.status, 'success', 'Un payload con claves undefined debe conservar firma válida tras JSON.stringify');
});

test('Edición de ventas v2.5: RBAC VENDEDOR vs ADMIN, reemplazo atómico de tallas con rollback, protección de abonos y notas en Col V', async () => {
  const { runtime, handlers } = buildTestSuite();
  const ventasSheet = runtime.sheets.get('Registro_Ventas');
  ventasSheet._rows[0][16] = 'comision_usd';

  // Crear ADMIN y VENDEDOR
  runtime.sandbox.handleAdminStaffManage({
    operacion: 'upsert',
    username: 'genesis',
    nombre: 'Genesis',
    vendedor_id: 'ADMIN_GENESIS',
    role: 'ADMIN',
    password: 'ClaveEdit2026!',
    operador: 'SHEETS_ADMIN'
  });
  runtime.sandbox.handleAdminStaffManage({
    operacion: 'upsert',
    username: 'maria',
    nombre: 'Maria',
    vendedor_id: 'VEND_MARIA',
    role: 'VENDEDOR',
    password: 'ClaveMaria2026!',
    operador: 'SHEETS_ADMIN'
  });

  const loginAs = async (username, password, ip) => {
    const r = createMockRes();
    await handlers.staff(createMockReq({ method: 'POST', ip, body: { action: 'login', username, password } }), r);
    assert.equal(r.statusCode, 200);
    return r.headers['set-cookie'].split(';')[0];
  };

  const adminCookie = await loginAs('genesis', 'ClaveEdit2026!', '198.51.100.91');
  const sellerCookie = await loginAs('maria', 'ClaveMaria2026!', '198.51.100.92');

  // Crear venta directa con talla 40 (stock inicial: 40:2, 41:0) y abono inicial de $30 sobre $90
  const rCreate = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: {
        action: 'create_direct_sale',
        cliente: 'Cliente Original',
        telefono: '0414-1112233',
        abono_inicial_usd: 30,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 90, descontar_stock: true }]
      }
    }),
    rCreate
  );
  assert.equal(rCreate.statusCode, 200);
  const code = rCreate.json().data.codigo_pedido;
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0');

  // 1. VENDEDOR puede editar cliente/dirección/nota (y Col Q sigue limpia), pero NO vendedor ni productos
  const rSellOk = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.92',
      headers: { cookie: sellerCookie },
      body: {
        action: 'edit_order',
        codigo_pedido: code,
        cliente: 'Cliente Corregido',
        direccion: 'Chacao, Caracas',
        nota: 'Entregar el viernes'
      }
    }),
    rSellOk
  );
  assert.equal(rSellOk.statusCode, 200);
  assert.equal(rSellOk.json().data.cliente, 'Cliente Corregido');

  const rSellBlocked = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.92',
      headers: { cookie: sellerCookie },
      body: {
        action: 'edit_order',
        codigo_pedido: code,
        replace_items: true,
        items: [{ id: 'NK-AF1-01', talla: '40', cantidad: 1, precio_usd: 90, descontar_stock: true }]
      }
    }),
    rSellBlocked
  );
  assert.equal(rSellBlocked.statusCode, 403, 'VENDEDOR no puede modificar productos ni montos');

  // 2. ADMIN NO puede bajar el total por debajo de lo ya abonado ($30)
  const rBelowPaid = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: {
        action: 'edit_order',
        codigo_pedido: code,
        replace_items: true,
        items: [{ id: '', nombre: 'Ajuste barato', talla: '', cantidad: 1, precio_usd: 20, descontar_stock: false }]
      }
    }),
    rBelowPaid
  );
  assert.equal(rBelowPaid.statusCode, 400);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0', 'Error de validación no altera stock');

  // 3. Rollback atómico: si ADMIN intenta cambiar a talla sin stock (41), devuelve 400 y conserva reserva previa en 40
  const rNoStock = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: {
        action: 'edit_order',
        codigo_pedido: code,
        replace_items: true,
        items: [{ id: 'NK-AF1-01', talla: '41', cantidad: 1, precio_usd: 90, descontar_stock: true }]
      }
    }),
    rNoStock
  );
  assert.equal(rNoStock.statusCode, 400);
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:1, 41:0', 'Rollback debe restaurar reserva previa de talla 40');

  // 4. ADMIN cambia de NK-AF1-01 (talla 40) -> LAST-UNIT-01 (Única, $60) con descuento $10 -> libera NK-AF1-01 (40:2), reserva LAST-UNIT-01 (0) y recalcula total ($50) y saldo ($20)
  const rSwap = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: {
        action: 'edit_order',
        codigo_pedido: code,
        vendedor: 'VEND_MARIA',
        replace_items: true,
        descuento_usd: 10,
        items: [{ id: 'LAST-UNIT-01', talla: 'Única', cantidad: 1, precio_usd: 60, descontar_stock: true }]
      }
    }),
    rSwap
  );
  assert.equal(rSwap.statusCode, 200);
  assert.equal(rSwap.json().data.totalUSD, 50);
  assert.equal(rSwap.json().data.saldoPendienteUSD, 20);
  assert.equal(rSwap.json().data.vendedor, 'VEND_MARIA');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[1][5], '40:2, 41:0', 'Debe devolver stock de NK-AF1-01 talla 40');
  assert.equal(runtime.sheets.get('Catalogo_Web')._rows[3][5], 'Única:0', 'Debe descontar stock de LAST-UNIT-01');

  // 5. GET /api/staff incluye `nota` y `reservedItems` actualizados para el modal Editar
  const rList = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'GET', url: '/api/staff?filter=open&catalog=0', ip: '198.51.100.91', headers: { cookie: adminCookie } }),
    rList
  );
  assert.equal(rList.statusCode, 200);
  const listed = rList.json().data.orders.find((o) => o.codigo === code);
  assert.ok(listed);
  assert.equal(listed.nota, 'Entregar el viernes');
  assert.equal(ventasSheet._rows[1][16], '', 'Col Q (comision_usd) jamás debe recibir texto de nota al editar');
  assert.equal(listed.reservedItems.length, 1);
  assert.equal(listed.reservedItems[0].id, 'LAST-UNIT-01');

  // 6. Compatibilidad estado heredado "Pago confirmado / En preparación": aparece pagado (saldo 0) y permite pasar a Entregado sin error de matriz
  ventasSheet._rows[1][12] = 'Pago confirmado / En preparación';
  const rListLegacy = createMockRes();
  await handlers.staff(
    createMockReq({ method: 'GET', url: '/api/staff?filter=all&catalog=0', ip: '198.51.100.91', headers: { cookie: adminCookie } }),
    rListLegacy
  );
  const legacyOrder = rListLegacy.json().data.orders.find((o) => o.codigo === code);
  assert.equal(legacyOrder.esCerrado, true, 'Estado heredado Pago confirmado / En preparación debe figurar pagado');
  assert.equal(legacyOrder.saldoPendienteUSD, 0);

  const rEntregado = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: { action: 'update_status', codigo_pedido: code, estado: 'Entregado' }
    }),
    rEntregado
  );
  assert.equal(rEntregado.statusCode, 200);

  // 7. El PDF refleja Subtotal Productos ($60.00) y Descuento aplicado (-$10.00) antes del Total Compra ($50.00)
  const rPdfDesc = createMockRes();
  await handlers.staff(
    createMockReq({
      method: 'POST',
      ip: '198.51.100.91',
      headers: { cookie: adminCookie },
      body: { action: 'generate_receipt', codigo_pedido: code, include_base64: true }
    }),
    rPdfDesc
  );
  assert.equal(rPdfDesc.statusCode, 200);
  const pdfDecoded = Buffer.from(rPdfDesc.json().data.pdfBase64, 'base64').toString('utf8');
  assert.match(pdfDecoded, /Subtotal Productos:/);
  assert.match(pdfDecoded, /\$60\.00 USD/);
  assert.match(pdfDecoded, /Descuento aplicado:/);
  assert.match(pdfDecoded, /-\$10\.00 USD/);
  assert.match(pdfDecoded, /\$50\.00 USD/);
});

test('Vista previa dinámica /p/:id (v2.6): genera Open Graph con foto, precio USD/Bs, JSON-LD, protección XSS y fallback 404', async () => {
  resetRateLimitsForTests();
  const extraProducts = [
    ...FICTITIOUS_CATALOG,
    {
      id: 'XSS-SVG-01',
      nombre: 'Bolso <script>alert(1)</script> & "Edición"',
      categoria: 'bolsos',
      marca: 'Maviko',
      precioUSD: 45,
      precioAnteriorUSD: 0,
      mapaTallas: {},
      tieneTallas: false,
      stockTotal: 0,
      imagen: 'https://cdn.example.com/vector.svg',
      galeriaFotos: ['https://cdn.example.com/vector.svg'],
      videoURL: null,
      descripcion: 'Descripción con </script><img src=x onerror=alert(1)>',
      fichaTecnica: []
    }
  ];

  const shareHandler = productShareApi.createHandler({
    fetchCatalog: async () => ({
      products: extraProducts,
      syncedAt: '2026-12-19T12:00:00Z',
      fromCache: true,
      stale: false
    }),
    fetchAuthoritativeBCVRate: async () => ({
      rate: 950,
      source: 'test_bcv'
    })
  });

  // 1. Producto válido con oferta y foto real -> 200 HTML con OG, Twitter, Product JSON-LD y redirección a /?id=
  const rOk = createMockRes();
  await shareHandler(
    createMockReq({ method: 'GET', url: '/api/product-share?id=nk-af1-01', ip: '198.51.100.99' }),
    rOk
  );
  assert.equal(rOk.statusCode, 200);
  assert.match(rOk.headers['content-type'], /text\/html/i);
  assert.match(rOk.rawBody, /property="og:type" content="product"/);
  assert.match(rOk.rawBody, /property="og:url" content="https:\/\/somosmaviko\.com\/p\/NK-AF1-01"/);
  assert.match(rOk.rawBody, /property="og:title" content="Nike Air Force 1 Test — \$85\.00 USD \(Antes \$95\.00\) \| MAVIKO"/);
  assert.match(rOk.rawBody, /property="og:image" content="https:\/\/cdn\.example\.com\/af1\.jpg"/);
  assert.match(rOk.rawBody, /property="product:price:amount" content="85\.00"/);
  assert.match(rOk.rawBody, /Entrega Inmediata/);
  assert.match(rOk.rawBody, /Bs\./);
  assert.match(rOk.rawBody, /"@type":"Product"/);
  assert.match(rOk.rawBody, /window\.location\.replace\("\/\?id=NK-AF1-01"\)/);

  // 2. Producto con SVG + intento de XSS -> fallback og-maviko.jpg, Por Encargo 50/50 y escape estricto sin <script> crudo
  const rXss = createMockRes();
  await shareHandler(
    createMockReq({ method: 'GET', url: '/p/XSS-SVG-01', ip: '198.51.100.99' }),
    rXss
  );
  assert.equal(rXss.statusCode, 200);
  assert.match(rXss.rawBody, /property="og:image" content="https:\/\/somosmaviko\.com\/og-maviko\.jpg"/);
  assert.match(rXss.rawBody, /Por Encargo · Plan 50\/50/);
  assert.ok(!rXss.rawBody.includes('<script>alert(1)</script>'), 'Nunca debe inyectar HTML crudo');
  assert.ok(!rXss.rawBody.includes('<img src=x onerror=alert(1)>'), 'Nunca debe inyectar atributos XSS crudos');

  // 3. Producto inexistente -> 404 con fallback de tienda y no-store
  const r404 = createMockRes();
  await shareHandler(
    createMockReq({ method: 'GET', url: '/api/product-share?id=NO-EXISTE-999', ip: '198.51.100.99' }),
    r404
  );
  assert.equal(r404.statusCode, 404);
  assert.equal(r404.headers['cache-control'], 'no-store');
  assert.match(r404.rawBody, /property="og:image" content="https:\/\/somosmaviko\.com\/og-maviko\.jpg"/);

  // 4. HEAD devuelve 200 sin cuerpo y POST devuelve 405
  const rHead = createMockRes();
  await shareHandler(
    createMockReq({ method: 'HEAD', url: '/api/product-share?id=CV-LOT-02', ip: '198.51.100.99' }),
    rHead
  );
  assert.equal(rHead.statusCode, 200);
  assert.equal(rHead.rawBody, '');

  const rPost = createMockRes();
  await shareHandler(
    createMockReq({ method: 'POST', url: '/api/product-share?id=CV-LOT-02', ip: '198.51.100.99' }),
    rPost
  );
  assert.equal(rPost.statusCode, 405);
});

test('Asistente Concierge /api/assistant (v2.7): grounding real en catálogo/tallas/BCV, FAQ controladas, escalamiento humano, Gemini opcional y seguridad', async () => {
  resetRateLimitsForTests();
  const baseDeps = {
    fetchCatalog: async () => ({
      products: FICTITIOUS_CATALOG,
      syncedAt: '2026-12-20T14:00:00Z',
      fromCache: true,
      stale: false
    }),
    fetchAuthoritativeBCVRate: async () => ({ rate: 950, source: 'test_bcv' }),
    env: { ...TEST_ENV, GEMINI_API_KEY: '' }
  };
  const handler = assistantApi.createHandler(baseDeps);

  // 1. Método GET rechazado con 405 y origen malicioso rechazado con 403
  const rGet = createMockRes();
  await handler(createMockReq({ method: 'GET', url: '/api/assistant', ip: '198.51.100.77' }), rGet);
  assert.equal(rGet.statusCode, 405);

  const rBadOrigin = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.77',
      headers: { origin: 'https://atacante.example' },
      body: { message: 'hola' }
    }),
    rBadOrigin
  );
  assert.equal(rBadOrigin.statusCode, 403);

  // 2. Búsqueda determinista por marca + talla + entrega inmediata -> devuelve SOLO el producto real con stock en talla 40
  const rSearch = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.77',
      body: { message: 'Tienen Nike talla 40 entrega inmediata?' }
    }),
    rSearch
  );
  assert.equal(rSearch.statusCode, 200);
  const dSearch = rSearch.json().data;
  assert.equal(dSearch.mode, 'concierge');
  assert.equal(dSearch.escalateWhatsApp, false);
  assert.equal(dSearch.products.length, 1);
  assert.equal(dSearch.products[0].id, 'NK-AF1-01');
  assert.equal(dSearch.products[0].shareUrl, '/p/NK-AF1-01');
  assert.match(dSearch.products[0].precioBS, /Bs\./);

  // 3. Filtro de presupuesto ("menos de $30") -> devuelve solo CeraVe ($22.50) y excluye los de $60 y $85
  const rBudget = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.77',
      body: { message: 'Busco algo de menos de $30' }
    }),
    rBudget
  );
  assert.equal(rBudget.statusCode, 200);
  assert.deepEqual(rBudget.json().data.products.map((p) => p.id), ['CV-LOT-02']);

  // 4. Escalamiento controlado (reclamo / descuento extra) -> NO inventa respuestas ni devuelve catálogo, activa botón WhatsApp
  const rEsc = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.77',
      body: { message: 'Quiero un descuento adicional al mayor y hablar con un asesor' }
    }),
    rEsc
  );
  assert.equal(rEsc.statusCode, 200);
  assert.equal(rEsc.json().data.escalateWhatsApp, true);
  assert.equal(rEsc.json().data.products.length, 0);
  assert.match(rEsc.json().data.whatsappUrl, /^https:\/\/wa\.me\/584127701750\?text=/);

  // 5. FAQ controlada (Plan 50/50 + envíos)
  const rFaq = createMockRes();
  await handler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.77',
      body: { message: '¿Cómo funciona el Plan 50/50 y los envíos por MRW?' }
    }),
    rFaq
  );
  assert.equal(rFaq.statusCode, 200);
  assert.match(rFaq.json().data.reply, /50%/);
  assert.match(rFaq.json().data.reply, /MRW/);

  // 6. Integración Gemini Flash con grounding real y fallback automático ante error
  let geminiPayloadSeen = null;
  const aiHandler = assistantApi.createHandler({
    ...baseDeps,
    env: { ...TEST_ENV, GEMINI_API_KEY: 'test-gemini-key-1234567890' },
    fetchImpl: async (_url, init) => {
      geminiPayloadSeen = JSON.parse(init.body);
      return {
        ok: true,
        async json() {
          return {
            candidates: [
              { content: { parts: [{ text: 'Tenemos el Nike Air Force 1 Test en talla 40 listo para entrega inmediata por $85.00 USD.' }] } }
            ]
          };
        }
      };
    }
  });
  const rAi = createMockRes();
  await aiHandler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.78',
      body: { message: 'Busco Nike talla 40' }
    }),
    rAi
  );
  assert.equal(rAi.statusCode, 200);
  assert.equal(rAi.json().data.mode, 'ai');
  assert.match(rAi.json().data.reply, /Nike Air Force 1 Test/);
  assert.ok(JSON.stringify(geminiPayloadSeen).includes('NK-AF1-01'), 'Gemini debe recibir SOLO el catálogo real verificado');

  // Fallback si Gemini falla (500) -> nunca rompe la experiencia del cliente
  const fallbackHandler = assistantApi.createHandler({
    ...baseDeps,
    env: { ...TEST_ENV, GEMINI_API_KEY: 'test-gemini-key-1234567890' },
    fetchImpl: async () => ({ ok: false, status: 500 })
  });
  const rFallback = createMockRes();
  await fallbackHandler(
    createMockReq({
      method: 'POST',
      url: '/api/assistant',
      ip: '198.51.100.79',
      body: { message: 'Busco Nike talla 40' }
    }),
    rFallback
  );
  assert.equal(rFallback.statusCode, 200);
  assert.equal(rFallback.json().data.mode, 'concierge');
  assert.equal(rFallback.json().data.products[0].id, 'NK-AF1-01');
});

test('Webhook Omnicanal Meta /api/meta-webhook (v2.8): GET challenge, HMAC-SHA256, Instagram DM/comentarios, deduplicación, pausa Human-in-the-Loop y WhatsApp', async () => {
  const crypto = require('crypto');
  resetRateLimitsForTests();

  const APP_SECRET = 'meta_app_secret_test_0123456789abcdef';
  const VERIFY_TOKEN = 'mvk_verify_token_test_2026';
  const sentCalls = [];
  let botMsgSeq = 1;

  const mockFetch = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : {};
    sentCalls.push({ url: String(url), headers: init?.headers || {}, body: parsedBody });
    const id = `bot_mid_${botMsgSeq++}`;
    return {
      ok: true,
      status: 200,
      async json() {
        return String(url).includes('/ig_page_maviko_1/messages') || String(url).includes('/me/messages')
          ? { message_id: id }
          : { messages: [{ id }] };
      }
    };
  };

  const webhookEnv = {
    ...TEST_ENV,
    META_APP_SECRET: APP_SECRET,
    META_WEBHOOK_VERIFY_TOKEN: VERIFY_TOKEN,
    META_INSTAGRAM_ACCESS_TOKEN: 'ig_token_test_123',
    META_INSTAGRAM_ACCOUNT_ID: 'ig_page_maviko_1',
    META_HUMAN_PAUSE_MINUTES: '30',
    WHATSAPP_CLOUD_TOKEN: 'wa_token_test_123',
    WHATSAPP_CLOUD_PHONE_NUMBER_ID: '9988776655',
    WHATSAPP_AI_AUTO_REPLY: 'true',
    GEMINI_API_KEY: ''
  };

  const webhookHandler = metaWebhookApi.createHandler({
    fetchCatalog: async () => ({
      products: FICTITIOUS_CATALOG,
      syncedAt: '2026-12-20T16:00:00Z',
      fromCache: true,
      stale: false
    }),
    fetchAuthoritativeBCVRate: async () => ({ rate: 950, source: 'test_bcv' }),
    fetchImpl: mockFetch,
    env: webhookEnv
  });

  const signBody = (obj) => {
    const raw = JSON.stringify(obj);
    const sig = `sha256=${crypto.createHmac('sha256', APP_SECRET).update(raw, 'utf8').digest('hex')}`;
    return { raw, sig };
  };

  // 1. GET hub.challenge válido -> 200 challenge; token incorrecto -> 403
  const rChalOk = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'GET',
      url: `/api/meta-webhook?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=CHAL_9988`
    }),
    rChalOk
  );
  assert.equal(rChalOk.statusCode, 200);
  assert.equal(rChalOk.rawBody, 'CHAL_9988');

  const rChalBad = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'GET',
      url: '/api/meta-webhook?hub.mode=subscribe&hub.verify_token=incorrecto&hub.challenge=CHAL_9988'
    }),
    rChalBad
  );
  assert.equal(rChalBad.statusCode, 403);

  // 2. POST sin firma HMAC válida -> 401; sin META_APP_SECRET -> 503
  const rNoSig = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': 'sha256=0000' },
      body: JSON.stringify({ object: 'instagram', entry: [] })
    }),
    rNoSig
  );
  assert.equal(rNoSig.statusCode, 401);

  const unconfiguredHandler = metaWebhookApi.createHandler({ env: { ...TEST_ENV } });
  const rNoSecret = createMockRes();
  await unconfiguredHandler(
    createMockReq({ method: 'POST', url: '/api/meta-webhook', body: '{}' }),
    rNoSecret
  );
  assert.equal(rNoSecret.statusCode, 503);

  // 3. Instagram DM válido -> responde con producto real Nike talla 40 + link /p/NK-AF1-01
  const igDmPayload = {
    object: 'instagram',
    entry: [
      {
        id: 'ig_page_maviko_1',
        messaging: [
          {
            sender: { id: 'ig_user_77' },
            recipient: { id: 'ig_page_maviko_1' },
            message: { mid: 'mid_ig_001', text: 'Tienen Nike talla 40 entrega inmediata?' }
          }
        ]
      }
    ]
  };
  const s1 = signBody(igDmPayload);
  const rIg1 = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': s1.sig },
      body: s1.raw
    }),
    rIg1
  );
  assert.equal(rIg1.statusCode, 200);
  assert.equal(rIg1.json().summary.sent, 1);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].body.recipient.id, 'ig_user_77');
  assert.match(sentCalls[0].body.message.text, /Nike Air Force 1 Test/);
  assert.match(sentCalls[0].body.message.text, /https:\/\/somosmaviko\.com\/p\/NK-AF1-01/);

  // 4. Deduplicación: reintento con mismo mid_ig_001 NO vuelve a enviar respuesta
  const rIgDup = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': s1.sig },
      body: s1.raw
    }),
    rIgDup
  );
  assert.equal(rIgDup.json().summary.deduplicated, 1);
  assert.equal(sentCalls.length, 1);

  // 5. Eco propio del bot (bot_mid_1) NO pausa la IA; eco humano (human_mid_99) SÍ pausa la IA 30 min
  const botEchoPayload = {
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'ig_page_maviko_1' },
            recipient: { id: 'ig_user_77' },
            message: { mid: 'bot_mid_1', is_echo: true, text: 'respuesta del bot' }
          }
        ]
      }
    ]
  };
  const sBotEcho = signBody(botEchoPayload);
  const rBotEcho = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': sBotEcho.sig },
      body: sBotEcho.raw
    }),
    rBotEcho
  );
  assert.equal(rBotEcho.json().summary.humanPauses, 0);

  const humanEchoPayload = {
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'ig_page_maviko_1' },
            recipient: { id: 'ig_user_77' },
            message: { mid: 'human_mid_99', is_echo: true, text: 'Hola, te atiende Génesis personalmente' }
          }
        ]
      }
    ]
  };
  const sHumEcho = signBody(humanEchoPayload);
  const rHumEcho = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': sHumEcho.sig },
      body: sHumEcho.raw
    }),
    rHumEcho
  );
  assert.equal(rHumEcho.json().summary.humanPauses, 1);

  // Mensaje posterior del mismo cliente mientras está pausado -> IA NO interrumpe al humano
  const igAfterPause = {
    object: 'instagram',
    entry: [
      {
        messaging: [
          {
            sender: { id: 'ig_user_77' },
            recipient: { id: 'ig_page_maviko_1' },
            message: { mid: 'mid_ig_002', text: 'Gracias, ¿tienen en blanco?' }
          }
        ]
      }
    ]
  };
  const sAfterPause = signBody(igAfterPause);
  const rAfterPause = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': sAfterPause.sig },
      body: sAfterPause.raw
    }),
    rAfterPause
  );
  assert.equal(rAfterPause.json().summary.skippedHumanPaused, 1);
  assert.equal(sentCalls.length, 1);

  // 6. Comentario en Instagram con palabra clave ("PRECIO") -> respuesta privada al DM usando comment_id
  const igCommentPayload = {
    object: 'instagram',
    entry: [
      {
        changes: [
          {
            field: 'comments',
            value: { id: 'comment_555', text: 'PRECIO de los Nike talla 40 porfa', from: { id: 'ig_user_88' } }
          }
        ]
      }
    ]
  };
  const sComment = signBody(igCommentPayload);
  const rComment = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': sComment.sig },
      body: sComment.raw
    }),
    rComment
  );
  assert.equal(rComment.json().summary.sent, 1);
  assert.equal(sentCalls[1].body.recipient.comment_id, 'comment_555');

  // 7. WhatsApp Cloud API -> responde con preview_url: true y link /p/CV-LOT-02
  const waPayload = {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messages: [
                {
                  id: 'wamid_001',
                  from: '584141112233',
                  type: 'text',
                  text: { body: 'Busco CeraVe menos de $30' }
                }
              ]
            }
          }
        ]
      }
    ]
  };
  const sWa = signBody(waPayload);
  const rWa = createMockRes();
  await webhookHandler(
    createMockReq({
      method: 'POST',
      url: '/api/meta-webhook',
      headers: { 'x-hub-signature-256': sWa.sig },
      body: sWa.raw
    }),
    rWa
  );
  assert.equal(rWa.statusCode, 200);
  assert.equal(rWa.json().summary.sent, 1);
  assert.equal(sentCalls[2].body.to, '584141112233');
  assert.equal(sentCalls[2].body.text.preview_url, true);
  assert.match(sentCalls[2].body.text.body, /https:\/\/somosmaviko\.com\/p\/CV-LOT-02/);
});
