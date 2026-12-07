/**
 * ============================================================================
 * MAVIKO TIENDA — BACKEND GOOGLE APPS SCRIPT v2.0 (ENDURECIDO)
 * ============================================================================
 * Arquitectura: Cliente -> API Vercel (/api/*) -> Google Apps Script -> Sheets
 *
 * Script Properties requeridas (Configuración del Proyecto -> Propiedades):
 *   - BRIDGE_SECRET      : Secreto HMAC compartido con Vercel (min 32 chars)
 *   - ADMIN_SECRET       : Secreto adicional para operaciones administrativas
 *   - SPREADSHEET_ID     : (Opcional) ID de la hoja si el script es standalone
 *   - ADMIN_NOTIFY_EMAIL : (Opcional) Correo interno para alertas / OTP asistido
 *
 * REGLAS DE SEGURIDAD IMPLEMENTADAS:
 *   1. doGet(e) NO devuelve datos de clientes ni historial de pedidos.
 *   2. doPost(e) exige firma HMAC-SHA256 + timestamp (5 min) + nonce anti-replay.
 *   3. Separación estricta entre acciones públicas y acciones administrativas.
 *   4. LockService + getLastRow() en todas las escrituras (sin getRange('A:A')).
 *   5. Sanitización contra inyección de fórmulas (=, +, -, @) en Google Sheets.
 *   6. Coincidencia EXACTA de teléfonos normalizados (nunca .includes()).
 *   7. Idempotencia de pedidos, máquina de 9 estados, libro contable de puntos
 *      (Points_Ledger) con reversos, cupones con reserva atómica y Audit_Log.
 *   8. Zona horaria uniforme: America/Caracas (GMT-4).
 * ============================================================================
 */

var MAVIKO_TZ = 'America/Caracas';
var MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
var LOCK_WAIT_MS = 15000;

var SHEETS = {
  VENTAS: 'Registro_Ventas',
  ENCARGOS: 'Encargos_Web',
  SUSCRIPTORES: 'Suscriptores',
  ABANDONADOS: 'Carritos_Abandonados',
  CUPONES: 'Cupones_VIP',
  OTP: 'OTP_Sessions',
  IDEMPOTENCY: 'Idempotency_Log',
  POINTS_LEDGER: 'Points_Ledger',
  AUDIT: 'Audit_Log'
};

var ORDER_STATES = [
  'Pendiente de pago',
  'Pago reportado',
  'Pago en revisión',
  'Pago confirmado',
  'En preparación',
  'Enviado',
  'Entregado',
  'Cancelado',
  'Reembolsado'
];

var COUPON_STATES = ['Disponible', 'Reservado', 'Utilizado', 'Vencido', 'Cancelado'];

var PUBLIC_ACTIONS = {
  create_order: true,
  report_payment: true,
  validate_coupon: true,
  subscribe_vip: true,
  abandoned_cart: true,
  create_otp: true,
  verify_otp: true,
  get_account_summary: true
};

var ADMIN_ACTIONS = {
  admin_confirm_payment: true,
  admin_update_status: true,
  admin_cancel_order: true,
  admin_refund_order: true,
  admin_adjust_points: true,
  admin_manage_coupon: true
};

// ======================== ENDPOINTS HTTP ========================

/**
 * doGet(e): Ya NO expone consultas por ?telefono=.
 * Solo devuelve un healthcheck mínimo sin datos sensibles.
 */
function doGet() {
  return jsonOut('success', 'MAVIKO Backend activo. Consultas privadas requieren sesión verificada vía API.', {
    service: 'maviko-backend',
    version: '2.0.0',
    timezone: MAVIKO_TZ
  });
}

/**
 * doPost(e): Punto único autenticado mediante firma HMAC-SHA256 desde Vercel.
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonOut('validation_error', 'Cuerpo de solicitud vacío.');
    }

    var envelope;
    try {
      envelope = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonOut('validation_error', 'JSON malformado.');
    }

    var props = PropertiesService.getScriptProperties();
    var bridgeSecret = props.getProperty('BRIDGE_SECRET') || '';
    var adminSecret = props.getProperty('ADMIN_SECRET') || '';

    if (!bridgeSecret || bridgeSecret.length < 16) {
      return jsonOut('server_error', 'Configuración BRIDGE_SECRET faltante en Apps Script.');
    }

    // 1. Verificar firma HMAC del puente Vercel <-> Apps Script
    var authCheck = verifyBridgeAuth(envelope, bridgeSecret);
    if (!authCheck.valid) {
      return jsonOut('unauthorized', 'Solicitud no autorizada (' + authCheck.reason + ').');
    }

    var action = String(envelope.action || '');
    var payload = envelope.payload || {};

    // 2. Separar permisos públicos vs administrativos
    var isPublic = Boolean(PUBLIC_ACTIONS[action]);
    var isAdmin = Boolean(ADMIN_ACTIONS[action]);

    if (!isPublic && !isAdmin) {
      return jsonOut('validation_error', 'Tipo de operación desconocido.');
    }

    if (isAdmin) {
      if (!adminSecret || adminSecret.length < 16) {
        return jsonOut('server_error', 'Configuración ADMIN_SECRET faltante en Apps Script.');
      }
      var adminCheck = verifyAdminSignature(envelope, adminSecret);
      if (!adminCheck) {
        return jsonOut('unauthorized', 'Firma administrativa inválida.');
      }
    }

    // 3. Despachar acción
    switch (action) {
      case 'create_order':
        return handleCreateOrder(payload);
      case 'report_payment':
        return handleReportPayment(payload);
      case 'validate_coupon':
        return handleValidateCoupon(payload);
      case 'subscribe_vip':
        return handleSubscribeVip(payload);
      case 'abandoned_cart':
        return handleAbandonedCart(payload);
      case 'create_otp':
        return handleCreateOtp(payload);
      case 'verify_otp':
        return handleVerifyOtp(payload);
      case 'get_account_summary':
        return handleGetAccountSummary(payload);
      case 'admin_confirm_payment':
        return handleAdminConfirmPayment(payload);
      case 'admin_update_status':
        return handleAdminUpdateStatus(payload);
      case 'admin_cancel_order':
        return handleAdminCancelOrRefund(payload, 'Cancelado');
      case 'admin_refund_order':
        return handleAdminCancelOrRefund(payload, 'Reembolsado');
      case 'admin_adjust_points':
        return handleAdminAdjustPoints(payload);
      case 'admin_manage_coupon':
        return handleAdminManageCoupon(payload);
      default:
        return jsonOut('validation_error', 'Operación no soportada.');
    }
  } catch (err) {
    Logger.log('MAVIKO doPost error: ' + err.message);
    return jsonOut('server_error', 'Error interno procesando la operación.');
  }
}

// ======================== UTILIDADES CRIPTOGRÁFICAS Y DE FORMATO ========================

function jsonOut(status, message, data) {
  var out = {
    status: status,
    ok: status === 'success',
    message: message || ''
  };
  if (data !== undefined && data !== null) {
    out.data = data;
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalStringify).join(',') + ']';
  }
  var keys = Object.keys(value).sort();
  return (
    '{' +
    keys
      .map(function (k) {
        return JSON.stringify(k) + ':' + canonicalStringify(value[k]);
      })
      .join(',') +
    '}'
  );
}

function bytesToHex(bytes) {
  return bytes
    .map(function (b) {
      var v = b < 0 ? b + 256 : b;
      return (v < 16 ? '0' : '') + v.toString(16);
    })
    .join('');
}

function hmacSha256Hex(secret, message) {
  var sigBytes = Utilities.computeHmacSha256Signature(
    String(message),
    String(secret),
    Utilities.Charset.UTF_8
  );
  return bytesToHex(sigBytes);
}

function sha256Hex(message) {
  var hashBytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(message),
    Utilities.Charset.UTF_8
  );
  return bytesToHex(hashBytes);
}

function constantTimeEquals(a, b) {
  var sa = String(a || '');
  var sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function verifyBridgeAuth(envelope, bridgeSecret) {
  if (!envelope || typeof envelope !== 'object' || !envelope.auth || !envelope.action) {
    return { valid: false, reason: 'missing_envelope' };
  }
  var ts = Number(envelope.auth.ts);
  var nonce = String(envelope.auth.nonce || '');
  var sig = String(envelope.auth.sig || '');

  if (!ts || !nonce || !sig) {
    return { valid: false, reason: 'missing_auth_fields' };
  }
  if (Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
    return { valid: false, reason: 'timestamp_expired' };
  }

  // Anti-replay: rechazar nonce reutilizado
  var cache = CacheService.getScriptCache();
  var nonceKey = 'mvk_nonce_' + nonce;
  if (cache.get(nonceKey)) {
    return { valid: false, reason: 'replay_detected' };
  }

  var signingInput = ts + '.' + nonce + '.' + envelope.action + '.' + canonicalStringify(envelope.payload || {});
  var expected = hmacSha256Hex(bridgeSecret, signingInput);
  if (!constantTimeEquals(sig, expected)) {
    return { valid: false, reason: 'invalid_signature' };
  }

  cache.put(nonceKey, '1', 360);
  return { valid: true };
}

function verifyAdminSignature(envelope, adminSecret) {
  var adminSig = String((envelope.auth && envelope.auth.adminSig) || '');
  if (!adminSig) return false;
  var signingInput =
    envelope.auth.ts +
    '.' +
    envelope.auth.nonce +
    '.' +
    envelope.action +
    '.' +
    canonicalStringify(envelope.payload || {}) +
    '.ADMIN';
  var expected = hmacSha256Hex(adminSecret, signingInput);
  return constantTimeEquals(adminSig, expected);
}

function normalizePhone(raw) {
  var digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.indexOf('58') === 0 && digits.length >= 12 && digits.length <= 13) {
    digits = digits.slice(2);
  }
  digits = digits.replace(/^0+/, '');
  if (digits.length < 10 || digits.length > 15) return '';
  return digits;
}

function sanitizeCell(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  var str = String(val)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
  if (!str) return '';
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function nowCaracasIso() {
  return Utilities.formatDate(new Date(), MAVIKO_TZ, "yyyy-MM-dd'T'HH:mm:ss'-04:00'");
}

function nowCaracasDisplay() {
  return Utilities.formatDate(new Date(), MAVIKO_TZ, 'dd/MM/yyyy HH:mm');
}

function todayCaracasYmd() {
  return Utilities.formatDate(new Date(), MAVIKO_TZ, 'yyyy-MM-dd');
}

// ======================== UTILIDADES DE HOJAS (OPTIMIZADAS CON getLastRow + LockService) ========================

function getSpreadsheet() {
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (id) {
    return SpreadsheetApp.openById(id);
  }
  return SpreadsheetApp.getActiveSpreadsheet();
}

function getSheetStrict(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    throw new Error('Hoja requerida no encontrada: ' + name);
  }
  return sheet;
}

function getOrCreateAuxSheet(ss, name, defaultHeaders) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, defaultHeaders.length).setValues([defaultHeaders]);
    sheet.setFrozenRows(1);
    SpreadsheetApp.flush();
  }
  return sheet;
}

function normalizeHeader(h) {
  return String(h || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function getHeaderMap(sheet) {
  var lastCol = Math.max(1, sheet.getLastColumn());
  var rawHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var map = {};
  for (var i = 0; i < rawHeaders.length; i++) {
    var key = normalizeHeader(rawHeaders[i]);
    if (key && map[key] === undefined) {
      map[key] = i; // índice 0-based
    }
  }
  return { headers: rawHeaders, map: map, count: rawHeaders.length };
}

function findColIndex(headerMap, aliases) {
  for (var i = 0; i < aliases.length; i++) {
    var key = normalizeHeader(aliases[i]);
    if (headerMap.map[key] !== undefined) {
      return headerMap.map[key];
    }
  }
  return -1;
}

/**
 * Reemplazo optimizado de escribirEnPrimeraFilaVacia():
 * - NO lee toda la columna A con getRange("A:A").getValues()
 * - Usa getLastRow() + 1 protegido por LockService
 * - Sanitiza cada celda contra inyección de fórmulas
 * - Confirma que la escritura se realizó antes de devolver el número de fila
 */
function escribirEnPrimeraFilaVacia(sheet, rowValues) {
  if (!sheet) {
    throw new Error('Hoja destino inválida.');
  }
  var cleanRow = rowValues.map(sanitizeCell);
  var targetRow = Math.max(2, sheet.getLastRow() + 1);
  var range = sheet.getRange(targetRow, 1, 1, cleanRow.length);
  range.setValues([cleanRow]);
  SpreadsheetApp.flush();

  if (sheet.getLastRow() < targetRow) {
    throw new Error('No se pudo confirmar la escritura en la hoja ' + sheet.getName());
  }
  return targetRow;
}

/**
 * Construye una fila respetando el orden existente de encabezados de la hoja
 * (nunca reordena ni elimina columnas existentes).
 */
function buildRowByHeaders(sheet, fieldAliasesToValues, fallbackOrderedValues) {
  var hm = getHeaderMap(sheet);
  if (hm.count <= 1 && !hm.headers[0]) {
    return fallbackOrderedValues;
  }
  var row = [];
  for (var c = 0; c < hm.count; c++) {
    row.push('');
  }
  var matchedAny = false;
  for (var i = 0; i < fieldAliasesToValues.length; i++) {
    var item = fieldAliasesToValues[i];
    var colIdx = findColIndex(hm, item.aliases);
    if (colIdx !== -1) {
      row[colIdx] = item.value;
      matchedAny = true;
    }
  }
  return matchedAny ? row : fallbackOrderedValues;
}

function withScriptLock(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return jsonOut('rate_limited', 'El sistema está procesando otra operación simultánea. Reintenta en unos segundos.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function recordAudit(ss, action, entityId, actor, details) {
  try {
    var auditSheet = getOrCreateAuxSheet(ss, SHEETS.AUDIT, [
      'Fecha_ISO',
      'Accion',
      'Entidad_ID',
      'Operador',
      'Detalle'
    ]);
    escribirEnPrimeraFilaVacia(auditSheet, [
      nowCaracasIso(),
      String(action || ''),
      String(entityId || ''),
      String(actor || 'SYSTEM'),
      String(details || '')
    ]);
  } catch (e) {
    Logger.log('Audit log error: ' + e.message);
  }
}

// ======================== OPERACIONES PÚBLICAS (VÍA VERCEL) ========================

function handleCreateOrder(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var requestId = String(p.request_id || '').trim();
    var codigoPedido = String(p.codigo_pedido || '').trim().toUpperCase();
    var telNorm = normalizePhone(p.telefono_normalizado || p.telefono_display);

    if (!requestId || !codigoPedido || !telNorm) {
      return jsonOut('validation_error', 'Datos obligatorios incompletos para registrar el pedido.');
    }

    // 1. Control de idempotencia: evitar pedidos duplicados por reintentos
    var idemSheet = getOrCreateAuxSheet(ss, SHEETS.IDEMPOTENCY, [
      'Request_ID',
      'Codigo_Pedido',
      'Estado',
      'Fecha_ISO'
    ]);
    var idemLast = idemSheet.getLastRow();
    if (idemLast >= 2) {
      var idemRows = idemSheet.getRange(2, 1, idemLast - 1, 4).getValues();
      for (var i = 0; i < idemRows.length; i++) {
        if (String(idemRows[i][0]).trim() === requestId) {
          return jsonOut('success', 'Solicitud ya procesada anteriormente.', {
            confirmed: true,
            idempotentReplay: true,
            codigo_pedido: String(idemRows[i][1]),
            estado: String(idemRows[i][2])
          });
        }
      }
    }

    // 2. Verificar que las hojas requeridas existen ANTES de escribir nada
    var sheetVentas = p.tiene_inmediata ? getSheetStrict(ss, SHEETS.VENTAS) : null;
    var sheetEncargos = p.tiene_encargo ? getSheetStrict(ss, SHEETS.ENCARGOS) : null;

    // 3. Reservar cupón atómicamente si aplica (bajo el mismo LockService)
    var cuponCodigo = String(p.cupon || '').trim().toUpperCase();
    if (cuponCodigo) {
      var reserveRes = reserveCouponAtomically(ss, cuponCodigo, telNorm, Number(p.subtotal_usd || 0), codigoPedido);
      if (!reserveRes.ok) {
        return jsonOut('validation_error', reserveRes.message);
      }
    }

    // 4. Forzar estado inicial seguro (NUNCA "Pago confirmado")
    var estadoInicial = p.referencia ? 'Pago reportado' : 'Pendiente de pago';
    var fechaDisplay = p.fecha_display || nowCaracasDisplay();
    var fechaIso = p.fecha_iso || nowCaracasIso();

    // 5. Escribir en Registro_Ventas (puntos = 0 hasta confirmación administrativa del pago)
    if (sheetVentas) {
      var rowVentas = buildRowByHeaders(
        sheetVentas,
        [
          { aliases: ['id_venta', 'codigo_pedido', 'codigo', 'id'], value: codigoPedido },
          { aliases: ['fecha', 'fecha_hora', 'fecha_iso'], value: fechaDisplay },
          { aliases: ['cliente', 'nombre', 'nombre_cliente'], value: p.cliente || '' },
          { aliases: ['telefono', 'whatsapp', 'tel'], value: p.telefono_display || telNorm },
          { aliases: ['productos', 'producto', 'detalle'], value: p.productos_inmediata || '' },
          { aliases: ['metodo_pago', 'metodo', 'pago'], value: p.metodo_pago || '' },
          { aliases: ['referencia', 'ref', 'referencia_pago'], value: p.referencia || '' },
          { aliases: ['agencia_envio', 'agencia', 'envio'], value: p.agencia_envio || '' },
          { aliases: ['direccion', 'destino'], value: p.direccion || '' },
          { aliases: ['cupon', 'codigo_cupon'], value: cuponCodigo },
          { aliases: ['descuento_usd', 'descuento'], value: Number(p.descuento_usd || 0) },
          { aliases: ['total_usd', 'total', 'monto_usd'], value: Number(p.total_inmediata_usd || p.total_usd || 0) },
          { aliases: ['tasa_bcv', 'tasa'], value: Number(p.tasa_bcv || 0) },
          { aliases: ['total_bs', 'monto_bs'], value: Number(p.total_bs || 0) },
          { aliases: ['puntos', 'puntos_ganados'], value: 0 },
          { aliases: ['estado', 'estatus', 'status'], value: estadoInicial },
          { aliases: ['guia', 'numero_guia', 'tracking'], value: 'Pendiente' },
          { aliases: ['vendedor', 'canal'], value: p.vendedor || 'WEB_VERIFICADA' }
        ],
        [
          codigoPedido,
          fechaDisplay,
          p.cliente || '',
          p.telefono_display || telNorm,
          p.productos_inmediata || '',
          p.metodo_pago || '',
          p.referencia || '',
          p.agencia_envio || '',
          p.direccion || '',
          cuponCodigo,
          Number(p.descuento_usd || 0),
          Number(p.total_inmediata_usd || p.total_usd || 0),
          Number(p.tasa_bcv || 0),
          Number(p.total_bs || 0),
          0,
          estadoInicial,
          'Pendiente',
          p.vendedor || 'WEB_VERIFICADA'
        ]
      );
      escribirEnPrimeraFilaVacia(sheetVentas, rowVentas);
    }

    // 6. Escribir en Encargos_Web si contiene artículos por encargo
    if (sheetEncargos) {
      var rowEnc = buildRowByHeaders(
        sheetEncargos,
        [
          { aliases: ['codigo_pedido', 'id_encargo', 'codigo', 'id'], value: codigoPedido },
          { aliases: ['fecha', 'fecha_hora', 'fecha_iso'], value: fechaDisplay },
          { aliases: ['cliente', 'nombre'], value: p.cliente || '' },
          { aliases: ['telefono', 'whatsapp'], value: p.telefono_display || telNorm },
          { aliases: ['producto', 'productos', 'detalle'], value: p.productos_encargo || '' },
          { aliases: ['fecha_tentativa', 'fechatentativa'], value: p.fecha_encargo || 'Sin fecha definida' },
          { aliases: ['plan_pago', 'planpago'], value: p.plan_encargo || '' },
          { aliases: ['total_encargo_usd', 'total_usd', 'total'], value: Number(p.total_encargo_usd || 0) },
          { aliases: ['abono_inicial_usd', 'abono'], value: Number(p.abono_encargo_usd || 0) },
          { aliases: ['saldo_pendiente', 'saldo'], value: Number(p.saldo_encargo_usd || 0) },
          { aliases: ['metodo_pago', 'metodo'], value: p.metodo_pago || '' },
          { aliases: ['referencia', 'ref'], value: p.referencia || '' },
          { aliases: ['agencia_envio', 'agencia'], value: p.agencia_envio || '' },
          { aliases: ['direccion', 'destino'], value: p.direccion || '' },
          { aliases: ['estado', 'estatus', 'status'], value: estadoInicial },
          { aliases: ['guia', 'tracking'], value: 'Pendiente' }
        ],
        [
          codigoPedido,
          fechaDisplay,
          p.cliente || '',
          p.telefono_display || telNorm,
          p.productos_encargo || '',
          p.fecha_encargo || 'Sin fecha definida',
          p.plan_encargo || '',
          Number(p.total_encargo_usd || 0),
          Number(p.abono_encargo_usd || 0),
          Number(p.saldo_encargo_usd || 0),
          p.metodo_pago || '',
          p.referencia || '',
          p.agencia_envio || '',
          p.direccion || '',
          estadoInicial,
          'Pendiente'
        ]
      );
      escribirEnPrimeraFilaVacia(sheetEncargos, rowEnc);
    }

    // 7. Registrar llave de idempotencia
    escribirEnPrimeraFilaVacia(idemSheet, [requestId, codigoPedido, estadoInicial, fechaIso]);
    recordAudit(ss, 'ORDER_CREATED', codigoPedido, 'WEB_PUBLIC', 'Estado inicial: ' + estadoInicial);

    return jsonOut('success', 'Pedido registrado.', {
      confirmed: true,
      idempotentReplay: false,
      codigo_pedido: codigoPedido,
      estado: estadoInicial
    });
  });
}

function handleReportPayment(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
    var telNorm = normalizePhone(p.telefono_normalizado);
    var ref = String(p.referencia || '').trim();

    if (!codigo || !telNorm || !ref) {
      return jsonOut('validation_error', 'Faltan datos para reportar el pago.');
    }

    var found = findOrderAcrossSheets(ss, codigo);
    if (!found) {
      return jsonOut('not_found', 'No encontramos un pedido con ese código.');
    }
    if (normalizePhone(found.telefono) !== telNorm) {
      return jsonOut('unauthorized', 'El pedido no pertenece al número indicado.');
    }

    var estadoActual = String(found.estado || '');
    if (
      estadoActual === 'Pago confirmado' ||
      estadoActual === 'En preparación' ||
      estadoActual === 'Enviado' ||
      estadoActual === 'Entregado' ||
      estadoActual === 'Cancelado' ||
      estadoActual === 'Reembolsado'
    ) {
      return jsonOut('validation_error', 'Este pedido ya no admite reporte de pago (estado actual: ' + estadoActual + ').');
    }

    if (found.colRef !== -1) {
      found.sheet.getRange(found.rowNumber, found.colRef + 1).setValue(sanitizeCell(ref));
    }
    if (p.metodo_pago && found.colMetodo !== -1) {
      found.sheet.getRange(found.rowNumber, found.colMetodo + 1).setValue(sanitizeCell(p.metodo_pago));
    }
    if (found.colEstado !== -1) {
      found.sheet.getRange(found.rowNumber, found.colEstado + 1).setValue('Pago reportado');
    }
    SpreadsheetApp.flush();

    recordAudit(ss, 'PAYMENT_REPORTED', codigo, 'CUSTOMER', 'Pago reportado (pendiente verificación)');
    return jsonOut('success', 'Pago reportado. Queda en revisión por administración.', {
      codigo_pedido: codigo,
      estado: 'Pago reportado'
    });
  });
}

function handleValidateCoupon(p) {
  var ss = getSpreadsheet();
  var requestId = String(p.request_id || '').trim();
  if (requestId) {
    var idemSheet = ss.getSheetByName(SHEETS.IDEMPOTENCY);
    if (idemSheet && idemSheet.getLastRow() >= 2) {
      var idemRows = idemSheet.getRange(2, 1, idemSheet.getLastRow() - 1, 4).getValues();
      for (var k = 0; k < idemRows.length; k++) {
        if (String(idemRows[k][0]).trim() === requestId) {
          return jsonOut('success', 'Solicitud ya procesada anteriormente.', {
            valid: true,
            idempotentReplay: true,
            codigo_pedido: String(idemRows[k][1]),
            estado: String(idemRows[k][2])
          });
        }
      }
    }
  }

  var codigo = String(p.codigo || '').trim().toUpperCase();
  var telNorm = normalizePhone(p.telefono_normalizado);
  var subtotal = Number(p.subtotal_usd || 0);

  if (!codigo || !telNorm) {
    return jsonOut('validation_error', 'Código y teléfono requeridos.');
  }

  var check = inspectCoupon(ss, codigo, telNorm, subtotal);
  if (!check.ok) {
    return jsonOut('validation_error', check.message, { valid: false });
  }

  return jsonOut('success', 'Cupón válido.', {
    valid: true,
    codigo: check.coupon.codigo,
    descuentoUSD: check.coupon.descuentoUSD,
    minCompraUSD: check.coupon.minCompraUSD,
    vence: check.coupon.vence
  });
}

function handleSubscribeVip(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var sheet = getSheetStrict(ss, SHEETS.SUSCRIPTORES);
    var telNorm = normalizePhone(p.telefono_normalizado || p.telefono_display);
    if (!telNorm) {
      return jsonOut('validation_error', 'Teléfono inválido.');
    }
    if (p.consentimiento_marketing !== true) {
      return jsonOut('validation_error', 'Consentimiento comercial obligatorio.');
    }

    var hm = getHeaderMap(sheet);
    var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel']);
    if (colTel === -1) colTel = 2;

    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var rows = sheet.getRange(2, 1, lastRow - 1, Math.max(hm.count, 4)).getValues();
      for (var i = 0; i < rows.length; i++) {
        if (normalizePhone(rows[i][colTel]) === telNorm) {
          return jsonOut('success', 'Ya estás suscrito a MAVIKO Club.', {
            alreadySubscribed: true,
            welcomePointsGranted: 0
          });
        }
      }
    }

    var fechaIso = p.fecha_aceptacion_iso || nowCaracasIso();
    var row = buildRowByHeaders(
      sheet,
      [
        { aliases: ['fecha', 'fecha_aceptacion', 'fecha_registro'], value: fechaIso },
        { aliases: ['nombre', 'cliente'], value: p.nombre || '' },
        { aliases: ['telefono', 'whatsapp', 'tel'], value: p.telefono_display || telNorm },
        { aliases: ['email', 'correo'], value: p.email || '' },
        { aliases: ['interes', 'categoria'], value: p.interes || 'Todo el Catálogo' },
        { aliases: ['consentimiento', 'consentimiento_marketing'], value: 'SI' },
        { aliases: ['bono_bienvenida', 'bienvenida_entregada'], value: 'SI' }
      ],
      [fechaIso, p.nombre || '', p.telefono_display || telNorm, p.interes || 'Todo el Catálogo', 'SI', p.email || '', 'SI']
    );
    escribirEnPrimeraFilaVacia(sheet, row);

    // Acreditar 10 puntos de bienvenida UNA SOLA VEZ en Points_Ledger
    var granted = grantPointsLedgerEntry(
      ss,
      'WELCOME-' + telNorm,
      telNorm,
      '',
      'BIENVENIDA_VIP',
      10,
      'SYSTEM_VIP',
      'Bono único de bienvenida MAVIKO Club'
    );

    recordAudit(ss, 'VIP_SUBSCRIBED', telNorm.slice(-4), 'WEB_PUBLIC', 'Bono otorgado: ' + (granted ? 10 : 0));
    return jsonOut('success', 'Suscripción VIP completada.', {
      alreadySubscribed: false,
      welcomePointsGranted: granted ? 10 : 0
    });
  });
}

function handleAbandonedCart(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var sheet = getSheetStrict(ss, SHEETS.ABANDONADOS);
    if (p.consentimiento_recordatorio !== true) {
      return jsonOut('validation_error', 'Consentimiento requerido para registrar carrito abandonado.');
    }
    var telNorm = normalizePhone(p.telefono_normalizado || p.telefono_display);
    if (!telNorm) {
      return jsonOut('validation_error', 'Teléfono inválido.');
    }
    var fechaDisplay = p.fecha_display || nowCaracasDisplay();
    var row = buildRowByHeaders(
      sheet,
      [
        { aliases: ['fecha', 'fecha_hora'], value: fechaDisplay },
        { aliases: ['nombre', 'cliente'], value: p.nombre || 'Cliente Web' },
        { aliases: ['telefono', 'whatsapp'], value: p.telefono_display || telNorm },
        { aliases: ['productos', 'detalle'], value: p.productos || '' },
        { aliases: ['consentimiento'], value: 'SI' }
      ],
      [fechaDisplay, p.nombre || 'Cliente Web', p.telefono_display || telNorm, p.productos || '', 'SI']
    );
    escribirEnPrimeraFilaVacia(sheet, row);
    return jsonOut('success', 'Carrito abandonado registrado.');
  });
}

// ======================== OTP Y CONSULTA AUTENTICADA DE CUENTA ========================

function handleCreateOtp(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var telNorm = normalizePhone(p.telefono_normalizado);
    var otpHash = String(p.otp_hash || '');
    var otpSalt = String(p.otp_salt || '');
    var expiresAtIso = String(p.expires_at_iso || '');
    var maxAttempts = Number(p.max_attempts || 5);
    var channel = String(p.channel || 'email').toLowerCase();
    var email = String(p.email || '').trim().toLowerCase();
    var deliveryCode = String(p.otp_delivery_code || '');

    if (!telNorm || !otpHash || !otpSalt || !expiresAtIso) {
      return jsonOut('validation_error', 'Parámetros OTP incompletos.');
    }

    var otpSheet = getOrCreateAuxSheet(ss, SHEETS.OTP, [
      'Telefono_Norm',
      'OTP_Hash',
      'OTP_Salt',
      'Expires_At_ISO',
      'Attempts',
      'Max_Attempts',
      'Used',
      'Created_At_ISO'
    ]);

    // Invalidar códigos previos activos del mismo teléfono
    var lastRow = otpSheet.getLastRow();
    if (lastRow >= 2) {
      var rows = otpSheet.getRange(2, 1, lastRow - 1, 8).getValues();
      for (var i = 0; i < rows.length; i++) {
        if (normalizePhone(rows[i][0]) === telNorm && String(rows[i][6]).toUpperCase() !== 'TRUE') {
          otpSheet.getRange(i + 2, 7).setValue('TRUE');
        }
      }
    }

    // NUNCA almacenar el código OTP en texto plano en Google Sheets
    escribirEnPrimeraFilaVacia(otpSheet, [
      telNorm,
      otpHash,
      otpSalt,
      expiresAtIso,
      0,
      maxAttempts,
      'FALSE',
      p.created_at_iso || nowCaracasIso()
    ]);

    // Entrega del OTP según canal configurado (si aplica vía Apps Script)
    if (channel === 'email' && deliveryCode) {
      if (!email) {
        return jsonOut('validation_error', 'Correo requerido para envío de OTP.');
      }
      MailApp.sendEmail({
        to: email,
        subject: 'MAVIKO — Tu código de verificación (' + deliveryCode + ')',
        body:
          'Hola,\n\nTu código de verificación de un solo uso para acceder a Mi Cuenta MAVIKO es:\n\n' +
          deliveryCode +
          '\n\nEste código vence en 10 minutos y solo puede utilizarse una vez.\nSi no solicitaste este acceso, ignora este mensaje.\n\nMAVIKO Tienda Oficial'
      });
    } else if (channel === 'assisted' && deliveryCode) {
      var adminEmail = PropertiesService.getScriptProperties().getProperty('ADMIN_NOTIFY_EMAIL') || '';
      if (adminEmail) {
        MailApp.sendEmail({
          to: adminEmail,
          subject: 'MAVIKO — Solicitud de OTP asistido (***' + telNorm.slice(-4) + ')',
          body:
            'Un cliente solicitó acceso a Mi Cuenta.\nTeléfono terminación: ***' +
            telNorm.slice(-4) +
            '\nCódigo de un solo uso (válido 10 min): ' +
            deliveryCode
        });
      }
    }

    return jsonOut('success', 'OTP creado.', { channel: channel });
  });
}

function handleVerifyOtp(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var telNorm = normalizePhone(p.telefono_normalizado);
    var codigo = String(p.codigo || '').replace(/\D/g, '');

    if (!telNorm || codigo.length !== 6) {
      return jsonOut('validation_error', 'Teléfono y código de 6 dígitos requeridos.');
    }

    var otpSheet = ss.getSheetByName(SHEETS.OTP);
    if (!otpSheet || otpSheet.getLastRow() < 2) {
      return jsonOut('unauthorized', 'No hay un código activo. Solicita uno nuevo.');
    }

    var lastRow = otpSheet.getLastRow();
    var rows = otpSheet.getRange(2, 1, lastRow - 1, 8).getValues();

    // Buscar el OTP más reciente sin usar para el teléfono exacto
    var targetIdx = -1;
    for (var i = rows.length - 1; i >= 0; i--) {
      if (normalizePhone(rows[i][0]) === telNorm && String(rows[i][6]).toUpperCase() !== 'TRUE') {
        targetIdx = i;
        break;
      }
    }

    if (targetIdx === -1) {
      return jsonOut('unauthorized', 'Código inválido o ya utilizado. Solicita uno nuevo.');
    }

    var rowNum = targetIdx + 2;
    var row = rows[targetIdx];
    var storedHash = String(row[1] || '');
    var storedSalt = String(row[2] || '');
    var expiresAtMs = new Date(String(row[3] || '')).getTime();
    var attempts = Number(row[4] || 0);
    var maxAttempts = Number(row[5] || 5);

    if (Number.isNaN(expiresAtMs) || Date.now() > expiresAtMs) {
      otpSheet.getRange(rowNum, 7).setValue('TRUE');
      SpreadsheetApp.flush();
      return jsonOut('unauthorized', 'El código ha expirado. Solicita uno nuevo.');
    }

    if (attempts >= maxAttempts) {
      otpSheet.getRange(rowNum, 7).setValue('TRUE');
      SpreadsheetApp.flush();
      return jsonOut('rate_limited', 'Superaste el máximo de intentos permitidos. Solicita un nuevo código.');
    }

    var candidateHash = sha256Hex(storedSalt + ':' + codigo);
    if (!constantTimeEquals(candidateHash, storedHash)) {
      var nextAttempts = attempts + 1;
      otpSheet.getRange(rowNum, 5).setValue(nextAttempts);
      if (nextAttempts >= maxAttempts) {
        otpSheet.getRange(rowNum, 7).setValue('TRUE');
      }
      SpreadsheetApp.flush();
      return jsonOut('unauthorized', 'Código incorrecto.');
    }

    // Consumir OTP atómicamente para impedir reutilización
    otpSheet.getRange(rowNum, 5).setValue(attempts + 1);
    otpSheet.getRange(rowNum, 7).setValue('TRUE');
    SpreadsheetApp.flush();

    return jsonOut('success', 'OTP verificado.', { verified: true });
  });
}

function handleGetAccountSummary(p) {
  var ss = getSpreadsheet();
  var telNorm = normalizePhone(p.telefono_normalizado);
  if (!telNorm) {
    return jsonOut('validation_error', 'Teléfono normalizado inválido.');
  }

  var pedidos = [];
  collectOrdersForPhone(ss, SHEETS.VENTAS, telNorm, 'Compra', pedidos);
  collectOrdersForPhone(ss, SHEETS.ENCARGOS, telNorm, 'Encargo', pedidos);

  // Ordenar más recientes primero
  pedidos.reverse();

  var puntosTotales = getConfirmedPointsBalance(ss, telNorm);
  var cupones = getActiveCouponsForPhone(ss, telNorm);

  return jsonOut('success', 'Resumen de cuenta consultado.', {
    puntosTotales: puntosTotales,
    cupones: cupones,
    pedidos: pedidos
  });
}

function collectOrdersForPhone(ss, sheetName, telNorm, tipoLabel, targetArray) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return;

  var hm = getHeaderMap(sheet);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();

  var colCodigo = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id']);
  var colFecha = findColIndex(hm, ['fecha', 'fecha_hora']);
  var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel']);
  var colProd = findColIndex(hm, ['productos', 'producto', 'detalle']);
  var colTotal = findColIndex(hm, ['total_usd', 'total_encargo_usd', 'total', 'monto_usd']);
  var colAgencia = findColIndex(hm, ['agencia_envio', 'agencia', 'envio']);
  var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo', 'pago']);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status']);
  var colGuia = findColIndex(hm, ['guia', 'numero_guia', 'tracking']);
  var colPuntos = findColIndex(hm, ['puntos', 'puntos_ganados']);

  if (colTel === -1) return;

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    // Coincidencia EXACTA de teléfono normalizado (nunca includes())
    if (normalizePhone(r[colTel]) !== telNorm) continue;

    var estado = colEstado !== -1 ? String(r[colEstado] || 'Pendiente de pago') : 'Pendiente de pago';
    var puntosMostrar = estado === 'Pago confirmado' || estado === 'En preparación' || estado === 'Enviado' || estado === 'Entregado'
      ? Number(colPuntos !== -1 ? r[colPuntos] || 0 : 0)
      : 0;

    targetArray.push({
      tipo: tipoLabel,
      codigo: colCodigo !== -1 ? String(r[colCodigo] || '') : '',
      fecha: colFecha !== -1 ? String(r[colFecha] || '') : '',
      productos: colProd !== -1 ? String(r[colProd] || '') : '',
      totalUSD: colTotal !== -1 ? Number(r[colTotal] || 0).toFixed(2) : '0.00',
      agencia: colAgencia !== -1 ? String(r[colAgencia] || '') : '',
      metodoPago: colMetodo !== -1 ? String(r[colMetodo] || '') : '',
      estado: estado,
      guia: colGuia !== -1 ? String(r[colGuia] || 'Pendiente') : 'Pendiente',
      puntos: puntosMostrar
    });
  }
}

// ======================== PUNTOS (POINTS_LEDGER) Y CUPONES (CUPONES_VIP) ========================

function grantPointsLedgerEntry(ss, txId, telNorm, codigoPedido, tipo, puntosDelta, operador, nota) {
  var ledger = getOrCreateAuxSheet(ss, SHEETS.POINTS_LEDGER, [
    'Tx_ID',
    'Fecha_ISO',
    'Telefono_Norm',
    'Codigo_Pedido',
    'Tipo',
    'Puntos',
    'Operador',
    'Nota'
  ]);

  var lastRow = ledger.getLastRow();
  if (lastRow >= 2) {
    var existing = ledger.getRange(2, 1, lastRow - 1, 1).getValues();
    for (var i = 0; i < existing.length; i++) {
      if (String(existing[i][0]).trim() === txId) {
        return false; // Transacción ya acreditada/revertida (previene doble abono)
      }
    }
  }

  escribirEnPrimeraFilaVacia(ledger, [
    txId,
    nowCaracasIso(),
    telNorm,
    codigoPedido || '',
    tipo,
    Number(puntosDelta),
    operador || 'SYSTEM',
    nota || ''
  ]);
  return true;
}

function getConfirmedPointsBalance(ss, telNorm) {
  var ledger = ss.getSheetByName(SHEETS.POINTS_LEDGER);
  if (!ledger || ledger.getLastRow() < 2) return 0;

  var rows = ledger.getRange(2, 1, ledger.getLastRow() - 1, 6).getValues();
  var total = 0;
  for (var i = 0; i < rows.length; i++) {
    if (normalizePhone(rows[i][2]) === telNorm) {
      total += Number(rows[i][5] || 0);
    }
  }
  return Math.max(0, Math.floor(total));
}

function inspectCoupon(ss, codigo, telNorm, subtotalUSD) {
  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  if (!sheet || sheet.getLastRow() < 2) {
    return { ok: false, message: 'Cupón no encontrado.' };
  }

  var hm = getHeaderMap(sheet);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();

  var colCod = findColIndex(hm, ['codigo', 'codigo_cupon', 'cupon']);
  var colTel = findColIndex(hm, ['telefono', 'cliente_telefono', 'whatsapp', 'telefono_norm']);
  var colDesc = findColIndex(hm, ['descuento_usd', 'descuento', 'monto_descuento']);
  var colMin = findColIndex(hm, ['compra_minima', 'min_compra_usd', 'minimo']);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status']);
  var colVence = findColIndex(hm, ['fecha_vencimiento', 'vence', 'expira']);

  if (colCod === -1 || colEstado === -1) {
    return { ok: false, message: 'Estructura de Cupones_VIP incompleta.' };
  }

  var hoy = todayCaracasYmd();
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r[colCod] || '').trim().toUpperCase() !== codigo) continue;

    // Validar dueño si el cupón está asociado a un teléfono
    if (colTel !== -1 && String(r[colTel] || '').trim() !== '') {
      if (normalizePhone(r[colTel]) !== telNorm) {
        return { ok: false, message: 'Este cupón pertenece a otro cliente.' };
      }
    }

    var estado = String(r[colEstado] || '').trim();
    if (estado !== 'Disponible') {
      return { ok: false, message: 'Este cupón ya fue ' + estado.toLowerCase() + ' o no está disponible.' };
    }

    var vence = colVence !== -1 ? formatYmdMaybe(r[colVence]) : '';
    if (vence && vence < hoy) {
      sheet.getRange(i + 2, colEstado + 1).setValue('Vencido');
      SpreadsheetApp.flush();
      return { ok: false, message: 'Este cupón ha vencido.' };
    }

    var desc = colDesc !== -1 ? Number(r[colDesc] || 0) : 0;
    var minCompra = colMin !== -1 ? Number(r[colMin] || 0) : 0;
    if (subtotalUSD > 0 && subtotalUSD < minCompra) {
      return {
        ok: false,
        message: 'Este cupón requiere una compra mínima de $' + minCompra.toFixed(2) + ' USD.'
      };
    }

    return {
      ok: true,
      rowNumber: i + 2,
      colEstado: colEstado,
      colPedido: findColIndex(hm, ['codigo_pedido', 'pedido_redencion', 'pedido']),
      colFechaRed: findColIndex(hm, ['fecha_redencion', 'redimido_en']),
      coupon: {
        codigo: codigo,
        descuentoUSD: desc,
        minCompraUSD: minCompra,
        vence: vence || null
      }
    };
  }

  return { ok: false, message: 'Cupón inválido o inexistente.' };
}

function reserveCouponAtomically(ss, codigo, telNorm, subtotalUSD, codigoPedido) {
  var check = inspectCoupon(ss, codigo, telNorm, subtotalUSD);
  if (!check.ok) return check;

  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  sheet.getRange(check.rowNumber, check.colEstado + 1).setValue('Reservado');
  if (check.colPedido !== -1) {
    sheet.getRange(check.rowNumber, check.colPedido + 1).setValue(codigoPedido);
  }
  SpreadsheetApp.flush();
  return { ok: true, coupon: check.coupon };
}

function finalizeCouponForOrder(ss, codigoPedido, newState) {
  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  if (!sheet || sheet.getLastRow() < 2) return;
  var hm = getHeaderMap(sheet);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status']);
  var colPedido = findColIndex(hm, ['codigo_pedido', 'pedido_redencion', 'pedido']);
  var colFechaRed = findColIndex(hm, ['fecha_redencion', 'redimido_en']);
  if (colEstado === -1 || colPedido === -1) return;

  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][colPedido] || '').trim().toUpperCase() === codigoPedido) {
      sheet.getRange(i + 2, colEstado + 1).setValue(newState);
      if (newState === 'Utilizado' && colFechaRed !== -1) {
        sheet.getRange(i + 2, colFechaRed + 1).setValue(nowCaracasIso());
      }
      if (newState === 'Disponible') {
        sheet.getRange(i + 2, colPedido + 1).setValue('');
      }
      SpreadsheetApp.flush();
      return;
    }
  }
}

function getActiveCouponsForPhone(ss, telNorm) {
  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var hm = getHeaderMap(sheet);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();

  var colCod = findColIndex(hm, ['codigo', 'codigo_cupon', 'cupon']);
  var colTel = findColIndex(hm, ['telefono', 'cliente_telefono', 'whatsapp', 'telefono_norm']);
  var colDesc = findColIndex(hm, ['descuento_usd', 'descuento', 'monto_descuento']);
  var colMin = findColIndex(hm, ['compra_minima', 'min_compra_usd', 'minimo']);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status']);
  var colVence = findColIndex(hm, ['fecha_vencimiento', 'vence', 'expira']);
  if (colCod === -1 || colTel === -1 || colEstado === -1) return [];

  var hoy = todayCaracasYmd();
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[colTel]) !== telNorm) continue;
    if (String(r[colEstado] || '').trim() !== 'Disponible') continue;
    var vence = colVence !== -1 ? formatYmdMaybe(r[colVence]) : '';
    if (vence && vence < hoy) continue;

    out.push({
      codigo: String(r[colCod] || '').trim().toUpperCase(),
      descuentoUSD: colDesc !== -1 ? Number(r[colDesc] || 0) : 0,
      minCompraUSD: colMin !== -1 ? Number(r[colMin] || 0) : 0,
      vence: vence || null
    });
  }
  return out;
}

function formatYmdMaybe(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, MAVIKO_TZ, 'yyyy-MM-dd');
  }
  var s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return '';
}

// ======================== OPERACIONES ADMINISTRATIVAS PROTEGIDAS ========================

function findOrderAcrossSheets(ss, codigoPedido) {
  var names = [SHEETS.VENTAS, SHEETS.ENCARGOS];
  for (var s = 0; s < names.length; s++) {
    var sheet = ss.getSheetByName(names[s]);
    if (!sheet || sheet.getLastRow() < 2) continue;
    var hm = getHeaderMap(sheet);
    var colCodigo = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id']);
    if (colCodigo === -1) continue;

    var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i][colCodigo] || '').trim().toUpperCase() === codigoPedido) {
        var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel']);
        var colTotal = findColIndex(hm, ['total_usd', 'total_encargo_usd', 'total', 'monto_usd']);
        var colEstado = findColIndex(hm, ['estado', 'estatus', 'status']);
        var colRef = findColIndex(hm, ['referencia', 'ref', 'referencia_pago']);
        var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo', 'pago']);
        var colGuia = findColIndex(hm, ['guia', 'numero_guia', 'tracking']);
        var colPuntos = findColIndex(hm, ['puntos', 'puntos_ganados']);
        return {
          sheet: sheet,
          sheetName: names[s],
          rowNumber: i + 2,
          telefono: colTel !== -1 ? String(rows[i][colTel] || '') : '',
          totalUSD: colTotal !== -1 ? Number(rows[i][colTotal] || 0) : 0,
          estado: colEstado !== -1 ? String(rows[i][colEstado] || '') : '',
          colEstado: colEstado,
          colRef: colRef,
          colMetodo: colMetodo,
          colGuia: colGuia,
          colPuntos: colPuntos
        };
      }
    }
  }
  return null;
}

function handleAdminConfirmPayment(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
    var operador = String(p.operador || 'ADMIN');
    var found = findOrderAcrossSheets(ss, codigo);
    if (!found) {
      return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
    }
    if (found.estado === 'Cancelado' || found.estado === 'Reembolsado') {
      return jsonOut('validation_error', 'No se puede confirmar pago de un pedido ' + found.estado + '.');
    }

    if (found.colEstado !== -1) {
      found.sheet.getRange(found.rowNumber, found.colEstado + 1).setValue('Pago confirmado');
    }
    if (p.referencia_verificada && found.colRef !== -1) {
      found.sheet.getRange(found.rowNumber, found.colRef + 1).setValue(sanitizeCell(p.referencia_verificada));
    }

    var telNorm = normalizePhone(found.telefono);
    var puntosCalculados = Math.max(0, Math.floor(Number(found.totalUSD || 0)));
    var credited = false;

    if (telNorm && puntosCalculados > 0) {
      credited = grantPointsLedgerEntry(
        ss,
        'ORDER-CREDIT-' + codigo,
        telNorm,
        codigo,
        'COMPRA_CONFIRMADA',
        puntosCalculados,
        operador,
        'Acreditación por pago confirmado'
      );
    }

    if (found.colPuntos !== -1) {
      found.sheet.getRange(found.rowNumber, found.colPuntos + 1).setValue(puntosCalculados);
    }

    // Marcar cupón reservado como Utilizado
    finalizeCouponForOrder(ss, codigo, 'Utilizado');
    SpreadsheetApp.flush();

    recordAudit(ss, 'ADMIN_CONFIRM_PAYMENT', codigo, operador, 'Puntos acreditados: ' + (credited ? puntosCalculados : 0));
    return jsonOut('success', 'Pago confirmado correctamente.', {
      codigo_pedido: codigo,
      estado: 'Pago confirmado',
      puntosAcreditados: credited ? puntosCalculados : 0,
      yaEstabaAcreditado: !credited && puntosCalculados > 0
    });
  });
}

function handleAdminUpdateStatus(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
    var nuevoEstado = String(p.estado || '').trim();
    var operador = String(p.operador || 'ADMIN');

    if (ORDER_STATES.indexOf(nuevoEstado) === -1) {
      return jsonOut('validation_error', 'Estado inválido: ' + nuevoEstado);
    }
    if (nuevoEstado === 'Pago confirmado') {
      return handleAdminConfirmPayment(p);
    }
    if (nuevoEstado === 'Cancelado' || nuevoEstado === 'Reembolsado') {
      return handleAdminCancelOrRefund(p, nuevoEstado);
    }

    var found = findOrderAcrossSheets(ss, codigo);
    if (!found) {
      return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
    }

    if (found.colEstado !== -1) {
      found.sheet.getRange(found.rowNumber, found.colEstado + 1).setValue(nuevoEstado);
    }
    if (p.guia && found.colGuia !== -1) {
      found.sheet.getRange(found.rowNumber, found.colGuia + 1).setValue(sanitizeCell(p.guia));
    }
    SpreadsheetApp.flush();

    recordAudit(ss, 'ADMIN_UPDATE_STATUS', codigo, operador, 'Nuevo estado: ' + nuevoEstado);
    return jsonOut('success', 'Estado actualizado.', {
      codigo_pedido: codigo,
      estado: nuevoEstado,
      guia: p.guia || null
    });
  });
}

function handleAdminCancelOrRefund(p, targetState) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
    var operador = String(p.operador || 'ADMIN');
    var found = findOrderAcrossSheets(ss, codigo);
    if (!found) {
      return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
    }

    if (found.colEstado !== -1) {
      found.sheet.getRange(found.rowNumber, found.colEstado + 1).setValue(targetState);
    }

    // Si este pedido había acreditado puntos previamente, revertirlos una sola vez
    var telNorm = normalizePhone(found.telefono);
    var puntosRevertidos = 0;
    var ledger = ss.getSheetByName(SHEETS.POINTS_LEDGER);
    if (telNorm && ledger && ledger.getLastRow() >= 2) {
      var rows = ledger.getRange(2, 1, ledger.getLastRow() - 1, 6).getValues();
      var creditTxId = 'ORDER-CREDIT-' + codigo;
      var creditedPts = 0;
      for (var i = 0; i < rows.length; i++) {
        if (String(rows[i][0]).trim() === creditTxId) {
          creditedPts = Number(rows[i][5] || 0);
          break;
        }
      }
      if (creditedPts > 0) {
        var reversed = grantPointsLedgerEntry(
          ss,
          'ORDER-REVERSE-' + codigo,
          telNorm,
          codigo,
          targetState === 'Reembolsado' ? 'REVERSO_REEMBOLSO' : 'REVERSO_CANCELACION',
          -creditedPts,
          operador,
          p.motivo || 'Reverso automático por ' + targetState
        );
        if (reversed) puntosRevertidos = creditedPts;
      }
    }

    if (found.colPuntos !== -1) {
      found.sheet.getRange(found.rowNumber, found.colPuntos + 1).setValue(0);
    }

    // Liberar cupón si estaba Reservado
    finalizeCouponForOrder(ss, codigo, 'Disponible');
    SpreadsheetApp.flush();

    recordAudit(ss, 'ADMIN_' + targetState.toUpperCase(), codigo, operador, 'Puntos revertidos: ' + puntosRevertidos);
    return jsonOut('success', 'Pedido marcado como ' + targetState + '.', {
      codigo_pedido: codigo,
      estado: targetState,
      puntosRevertidos: puntosRevertidos
    });
  });
}

function handleAdminAdjustPoints(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var telNorm = normalizePhone(p.telefono_normalizado);
    var delta = Number(p.puntos_delta || 0);
    var operador = String(p.operador || 'ADMIN');
    if (!telNorm || !delta) {
      return jsonOut('validation_error', 'Datos de ajuste inválidos.');
    }

    var txId = 'ADJ-' + Date.now() + '-' + Math.floor(Math.random() * 100000);
    grantPointsLedgerEntry(
      ss,
      txId,
      telNorm,
      p.codigo_pedido || '',
      'AJUSTE_ADMIN',
      delta,
      operador,
      p.motivo || 'Ajuste manual'
    );
    var nuevoSaldo = getConfirmedPointsBalance(ss, telNorm);
    recordAudit(ss, 'ADMIN_ADJUST_POINTS', txId, operador, 'Delta: ' + delta);

    return jsonOut('success', 'Puntos ajustados.', {
      tx_id: txId,
      puntos_delta: delta,
      saldo_actual: nuevoSaldo
    });
  });
}

function handleAdminManageCoupon(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var sheet = getSheetStrict(ss, SHEETS.CUPONES);
    var op = String(p.operacion || 'create');
    var codigo = String(p.codigo || '').trim().toUpperCase();
    var operador = String(p.operador || 'ADMIN');
    var hm = getHeaderMap(sheet);

    if (op === 'create') {
      var colCod = findColIndex(hm, ['codigo', 'codigo_cupon', 'cupon']);
      if (colCod !== -1 && sheet.getLastRow() >= 2) {
        var existing = sheet.getRange(2, colCod + 1, sheet.getLastRow() - 1, 1).getValues();
        for (var i = 0; i < existing.length; i++) {
          if (String(existing[i][0] || '').trim().toUpperCase() === codigo) {
            return jsonOut('validation_error', 'Ya existe un cupón con el código ' + codigo + '.');
          }
        }
      }

      var row = buildRowByHeaders(
        sheet,
        [
          { aliases: ['codigo', 'codigo_cupon', 'cupon'], value: codigo },
          { aliases: ['telefono', 'cliente_telefono', 'whatsapp', 'telefono_norm'], value: p.telefono_normalizado || '' },
          { aliases: ['fecha_creacion', 'creado_en'], value: nowCaracasIso() },
          { aliases: ['fecha_vencimiento', 'vence', 'expira'], value: p.vence || '' },
          { aliases: ['estado', 'estatus', 'status'], value: 'Disponible' },
          { aliases: ['descuento_usd', 'descuento', 'monto_descuento'], value: Number(p.descuento_usd || 0) },
          { aliases: ['compra_minima', 'min_compra_usd', 'minimo'], value: Number(p.min_compra_usd || 0) },
          { aliases: ['restricciones'], value: p.restricciones || '' },
          { aliases: ['codigo_pedido', 'pedido_redencion', 'pedido'], value: '' },
          { aliases: ['fecha_redencion', 'redimido_en'], value: '' }
        ],
        [
          codigo,
          p.telefono_normalizado || '',
          nowCaracasIso(),
          p.vence || '',
          'Disponible',
          Number(p.descuento_usd || 0),
          Number(p.min_compra_usd || 0),
          p.restricciones || '',
          '',
          ''
        ]
      );
      escribirEnPrimeraFilaVacia(sheet, row);
      recordAudit(ss, 'ADMIN_CREATE_COUPON', codigo, operador, 'Descuento USD: ' + p.descuento_usd);
      return jsonOut('success', 'Cupón creado.', { codigo: codigo, estado: 'Disponible' });
    }

    // update_status
    var nuevoEstado = String(p.estado || '').trim();
    if (COUPON_STATES.indexOf(nuevoEstado) === -1) {
      return jsonOut('validation_error', 'Estado de cupón inválido.');
    }
    var colC = findColIndex(hm, ['codigo', 'codigo_cupon', 'cupon']);
    var colE = findColIndex(hm, ['estado', 'estatus', 'status']);
    if (colC === -1 || colE === -1 || sheet.getLastRow() < 2) {
      return jsonOut('not_found', 'Cupón no encontrado.');
    }
    var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, hm.count).getValues();
    for (var r = 0; r < rows.length; r++) {
      if (String(rows[r][colC] || '').trim().toUpperCase() === codigo) {
        sheet.getRange(r + 2, colE + 1).setValue(nuevoEstado);
        SpreadsheetApp.flush();
        recordAudit(ss, 'ADMIN_UPDATE_COUPON', codigo, operador, 'Estado: ' + nuevoEstado);
        return jsonOut('success', 'Estado del cupón actualizado.', { codigo: codigo, estado: nuevoEstado });
      }
    }
    return jsonOut('not_found', 'Cupón no encontrado.');
  });
}

// ======================== MENÚ ADMINISTRATIVO EN GOOGLE SHEETS ========================

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('MAVIKO Admin')
      .addItem('Inicializar hojas auxiliares de seguridad', 'mavikoInicializarHojasAuxiliares')
      .addSeparator()
      .addItem('Confirmar pago de fila seleccionada (+Puntos)', 'mavikoConfirmarPagoFilaSeleccionada')
      .addItem('Cancelar pedido de fila seleccionada (-Puntos)', 'mavikoCancelarFilaSeleccionada')
      .addItem('Reembolsar pedido de fila seleccionada (-Puntos)', 'mavikoReembolsarFilaSeleccionada')
      .addToUi();
  } catch (e) {}
}

function mavikoInicializarHojasAuxiliares() {
  var ss = getSpreadsheet();
  getOrCreateAuxSheet(ss, SHEETS.OTP, [
    'Telefono_Norm', 'OTP_Hash', 'OTP_Salt', 'Expires_At_ISO', 'Attempts', 'Max_Attempts', 'Used', 'Created_At_ISO'
  ]);
  getOrCreateAuxSheet(ss, SHEETS.IDEMPOTENCY, ['Request_ID', 'Codigo_Pedido', 'Estado', 'Fecha_ISO']);
  getOrCreateAuxSheet(ss, SHEETS.POINTS_LEDGER, [
    'Tx_ID', 'Fecha_ISO', 'Telefono_Norm', 'Codigo_Pedido', 'Tipo', 'Puntos', 'Operador', 'Nota'
  ]);
  getOrCreateAuxSheet(ss, SHEETS.AUDIT, ['Fecha_ISO', 'Accion', 'Entidad_ID', 'Operador', 'Detalle']);
  SpreadsheetApp.getUi().alert('Hojas auxiliares verificadas/creadas sin alterar tus hojas actuales.');
}

function mavikoConfirmarPagoFilaSeleccionada() {
  var ui = SpreadsheetApp.getUi();
  var sheet = SpreadsheetApp.getActiveSheet();
  var row = sheet.getActiveRange().getRow();
  if (row < 2) {
    ui.alert('Selecciona una fila de pedido válida (fila 2 o superior).');
    return;
  }
  var hm = getHeaderMap(sheet);
  var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id']);
  if (colCod === -1) {
    ui.alert('No se encontró la columna de Código de Pedido en esta hoja.');
    return;
  }
  var codigo = String(sheet.getRange(row, colCod + 1).getValue() || '').trim();
  if (!codigo) {
    ui.alert('La fila seleccionada no tiene código de pedido.');
    return;
  }
  var userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  var res = handleAdminConfirmPayment({ codigo_pedido: codigo, operador: userEmail });
  ui.alert(JSON.parse(res.getContent()).message);
}

function mavikoCancelarFilaSeleccionada() {
  mavikoCambiarEstadoFilaSeleccionada('Cancelado');
}

function mavikoReembolsarFilaSeleccionada() {
  mavikoCambiarEstadoFilaSeleccionada('Reembolsado');
}

function mavikoCambiarEstadoFilaSeleccionada(estadoDestino) {
  var ui = SpreadsheetApp.getUi();
  var sheet = SpreadsheetApp.getActiveSheet();
  var row = sheet.getActiveRange().getRow();
  if (row < 2) {
    ui.alert('Selecciona una fila de pedido válida.');
    return;
  }
  var hm = getHeaderMap(sheet);
  var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id']);
  var codigo = colCod !== -1 ? String(sheet.getRange(row, colCod + 1).getValue() || '').trim() : '';
  if (!codigo) {
    ui.alert('La fila seleccionada no tiene código de pedido.');
    return;
  }
  var userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  var res = handleAdminCancelOrRefund({ codigo_pedido: codigo, operador: userEmail, motivo: 'Desde Sheets UI' }, estadoDestino);
  ui.alert(JSON.parse(res.getContent()).message);
}
