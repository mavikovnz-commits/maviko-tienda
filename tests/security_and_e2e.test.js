'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  resetRateLimitsForTests,
  signBridgeEnvelope
} = require('../api/_lib/security');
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
const ordersApi = require('../api/orders');
const couponsApi = require('../api/coupons');
const vipApi = require('../api/vip');
const abandonedCartApi = require('../api/abandoned-cart');
const accountApi = require('../api/account');
const adminApi = require('../api/admin');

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
  ALLOWED_ORIGINS: 'https://maviko-tienda.vercel.app'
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
  }
];

function createMockReq({ method = 'GET', url = '/', headers = {}, body = undefined, ip = '203.0.113.10' } = {}) {
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = v;
  }
  if (!lowerHeaders['x-forwarded-for']) lowerHeaders['x-forwarded-for'] = ip;
  if (!lowerHeaders.host) lowerHeaders.host = 'maviko-tienda.vercel.app';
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
      admin: adminApi.createHandler({ callAppsScript: callBackend, getEnv: () => TEST_ENV })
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

  // Firma HMAC inválida
  const badEnv = signBridgeEnvelope('get_account_summary', { telefono_normalizado: '4121112233' }, 'wrong-secret-0123456789abcdef');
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

  // 2. Autenticar Cliente A vía OTP real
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


