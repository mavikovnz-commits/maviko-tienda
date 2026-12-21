/**
 * ============================================================================
 * MAVIKO TIENDA — BACKEND GOOGLE APPS SCRIPT v2.2 (SEGUNDA AUDITORÍA TÉCNICA)
 * ============================================================================
 * Arquitectura: Cliente -> API Vercel (/api/*) -> Google Apps Script -> Sheets
 *
 * Compatible 100% con el orden EXACTO de columnas de las hojas actuales:
 *   - Registro_Ventas      (A..Q, 17 cols; opcional R en adelante)
 *   - Encargos_Web         (A..L, 12 cols; opcional M..R para codigo/pago/guia)
 *   - Suscriptores         (A..G, 7 cols; opcional H..J para email/consentimiento)
 *   - Carritos_Abandonados (A..G, 7 cols; opcional H para consentimiento)
 *   - Cupones_VIP          (A..H, 8 cols; opcional I..J para pedido/fecha redencion)
 *   - Catalogo_Web         (ID, Nombre, Categoria, PrecioUSD, Stock_Tallas, Activo...)
 *
 * Hojas auxiliares de seguridad e integridad (creadas automáticamente):
 *   - OTP_Sessions
 *   - Account_Bindings
 *   - Revoked_Sessions
 *   - Idempotency_Log
 *   - Inventory_Reservations
 *   - Points_Ledger
 *   - Audit_Log
 *
 * Script Properties requeridas (Configuración del Proyecto -> Propiedades):
 *   - BRIDGE_SECRET      : Secreto HMAC compartido con Vercel (min 32 chars)
 *   - ADMIN_SECRET       : Secreto adicional para operaciones admin (min 32 chars)
 *   - SPREADSHEET_ID     : (Opcional) ID de la hoja si el script es standalone
 *   - ADMIN_NOTIFY_EMAIL : (Opcional) Correo interno para alertas / OTP asistido
 * ============================================================================
 */

var MAVIKO_TZ = 'America/Caracas';
var MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
var LOCK_WAIT_MS = 15000;
var NONCE_LOCK_WAIT_MS = 5000;
var MIN_SECRET_LENGTH = 32; // Corrección 8: mínimo unificado de 32 caracteres
var MAX_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos máximo
var MAX_OTP_ATTEMPTS = 5;

var SHEETS = {
  CATALOGO: 'Catalogo_Web',
  VENTAS: 'Registro_Ventas',
  ENCARGOS: 'Encargos_Web',
  ABONOS: 'Abonos_Pagos',
  STAFF_USERS: 'Staff_Users',
  SUSCRIPTORES: 'Suscriptores',
  ABANDONADOS: 'Carritos_Abandonados',
  CUPONES: 'Cupones_VIP',
  OTP: 'OTP_Sessions',
  ACCOUNT_BINDINGS: 'Account_Bindings',
  REVOKED_SESSIONS: 'Revoked_Sessions',
  IDEMPOTENCY: 'Idempotency_Log',
  INVENTORY_RESERVATIONS: 'Inventory_Reservations',
  POINTS_LEDGER: 'Points_Ledger',
  AUDIT: 'Audit_Log'
};

var STAFF_USERS_HEADERS = [
  'Username',
  'Nombre',
  'Vendedor_ID',
  'Rol',
  'Password_Hash',
  'Password_Salt',
  'Activo',
  'Creado_ISO',
  'Actualizado_ISO'
];

var ABONOS_PAGOS_HEADERS = [
  'ID_Abono',
  'ID_Venta',
  'Fecha',
  'Cliente',
  'Telefono',
  'Metodo_Pago',
  'Monto_USD',
  'Monto_BS',
  'Tasa_BCV',
  'Referencia',
  'Recibido_Por',
  'Nota'
];

var ORDER_STATES = [
  'Pendiente de pago',
  'Pago reportado',
  'Pago en revisión',
  'Pago parcial',
  'Pago confirmado',
  'En preparación',
  'Enviado',
  'Entregado',
  'Cancelado',
  'Reembolsado'
];

// Corrección 5: Matriz estricta de transiciones de estado válidas
var ALLOWED_STATE_TRANSITIONS = {
  'Pendiente de pago': ['Pago reportado', 'Pago en revisión', 'Pago parcial', 'Pago confirmado', 'Cancelado'],
  'Pendiente por verificar pago': ['Pago reportado', 'Pago en revisión', 'Pago parcial', 'Pago confirmado', 'Cancelado'],
  'Pago reportado': ['Pago en revisión', 'Pago parcial', 'Pago confirmado', 'Cancelado'],
  'Pago en revisión': ['Pago parcial', 'Pago confirmado', 'Cancelado'],
  'Pago parcial': ['Pago parcial', 'Pago confirmado', 'Cancelado', 'Reembolsado'],
  'Pago confirmado': ['En preparación', 'Enviado', 'Entregado', 'Cancelado', 'Reembolsado'],
  'Pago confirmado / En preparación': ['Pago confirmado', 'En preparación', 'Enviado', 'Entregado', 'Cancelado', 'Reembolsado'],
  'En preparación': ['Enviado', 'Entregado', 'Cancelado', 'Reembolsado'],
  'Enviado': ['Entregado', 'Reembolsado'],
  'Entregado': ['Reembolsado'],
  'Cancelado': [],
  'Reembolsado': []
};

var COUPON_STATES = ['Disponible', 'Reservado', 'Utilizado', 'Vencido', 'Cancelado'];

var ALLOWED_OTP_CHANNELS = {
  email: true,
  whatsapp_cloud: true,
  assisted: true
};

var PUBLIC_ACTIONS = {
  check_idempotency: true,
  create_order: true,
  report_payment: true,
  validate_coupon: true,
  subscribe_vip: true,
  abandoned_cart: true,
  create_otp: true,
  verify_otp: true,
  revoke_session: true,
  get_account_summary: true
};

var ADMIN_ACTIONS = {
  admin_confirm_payment: true,
  admin_update_status: true,
  admin_cancel_order: true,
  admin_refund_order: true,
  admin_adjust_points: true,
  admin_manage_coupon: true,
  admin_verify_account_email: true,
  admin_create_direct_sale: true,
  admin_register_installment: true,
  admin_add_items_to_order: true,
  admin_edit_order: true,
  admin_generate_receipt: true,
  admin_list_orders: true,
  admin_staff_login: true,
  admin_staff_manage: true
};

// ======================== ENDPOINTS HTTP ========================

/**
 * doGet(e): Eliminada la consulta pública por ?telefono= y las coincidencias .includes().
 * Solo devuelve estado del servicio sin datos privados.
 */
function doGet() {
  return jsonOut('success', 'MAVIKO Backend activo. Consultas privadas requieren sesión verificada vía API.', {
    service: 'maviko-backend',
    version: '2.2.1',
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
    var bridgeSecret = String(props.getProperty('BRIDGE_SECRET') || '').trim();
    var adminSecret = String(props.getProperty('ADMIN_SECRET') || '').trim();

    if (!bridgeSecret || bridgeSecret.length < MIN_SECRET_LENGTH) {
      return jsonOut(
        'server_error',
        'Configuración BRIDGE_SECRET faltante o insegura en Apps Script (mínimo ' + MIN_SECRET_LENGTH + ' caracteres).'
      );
    }

    var authCheck = verifyBridgeAuth(envelope, bridgeSecret);
    if (!authCheck.valid) {
      var rejectStatus = authCheck.reason === 'lock_busy' ? 'rate_limited' : 'unauthorized';
      return jsonOut(rejectStatus, 'Solicitud no autorizada (' + authCheck.reason + ').');
    }

    var action = String(envelope.action || '');
    var payload = envelope.payload || {};

    var isPublic = Boolean(PUBLIC_ACTIONS[action]);
    var isAdmin = Boolean(ADMIN_ACTIONS[action]);

    if (!isPublic && !isAdmin) {
      return jsonOut('validation_error', 'Tipo de operación desconocido.');
    }

    if (isAdmin) {
      if (!adminSecret || adminSecret.length < MIN_SECRET_LENGTH) {
        return jsonOut(
          'server_error',
          'Configuración ADMIN_SECRET faltante o insegura en Apps Script (mínimo ' + MIN_SECRET_LENGTH + ' caracteres).'
        );
      }
      if (!verifyAdminSignature(envelope, adminSecret)) {
        safeAuditAuthFailure('ADMIN_AUTH_REJECTED', action, 'invalid_admin_signature');
        return jsonOut('unauthorized', 'Firma administrativa inválida.');
      }
    }

    switch (action) {
      case 'check_idempotency':
        return handleCheckIdempotency(payload);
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
      case 'revoke_session':
        return handleRevokeSession(payload);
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
      case 'admin_verify_account_email':
        return handleAdminVerifyAccountEmail(payload);
      case 'admin_create_direct_sale':
        return handleAdminCreateDirectSale(payload);
      case 'admin_register_installment':
        return handleAdminRegisterInstallment(payload);
      case 'admin_add_items_to_order':
        return handleAdminAddItemsToOrder(payload);
      case 'admin_edit_order':
        return handleAdminEditOrder(payload);
      case 'admin_generate_receipt':
        return handleAdminGenerateReceipt(payload);
      case 'admin_list_orders':
        return handleAdminListOrders(payload);
      case 'admin_staff_login':
        return handleAdminStaffLogin(payload);
      case 'admin_staff_manage':
        return handleAdminStaffManage(payload);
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

/**
 * Registra rechazos de autenticación/replay en Audit_Log sin exponer secretos ni firmas.
 */
function safeAuditAuthFailure(eventType, action, reason) {
  try {
    var ss = getSpreadsheet();
    if (!ss) return;
    recordAudit(ss, eventType, String(action || 'unknown'), 'BRIDGE_AUTH', 'Motivo: ' + String(reason || 'rejected'));
  } catch (e) {
    Logger.log('Auth audit error: ' + e.message);
  }
}

/**
 * Corrección 7: Validación HMAC + reserva atómica de nonce bajo LockService.
 * El bloqueo se libera antes de invocar al controlador del negocio (sin bloqueos anidados).
 */
function verifyBridgeAuth(envelope, bridgeSecret) {
  if (!envelope || typeof envelope !== 'object' || !envelope.auth || !envelope.action) {
    return { valid: false, reason: 'missing_envelope' };
  }
  var action = String(envelope.action || '');
  var ts = Number(envelope.auth.ts);
  var nonce = String(envelope.auth.nonce || '');
  var sig = String(envelope.auth.sig || '');

  if (!ts || !nonce || !sig) {
    safeAuditAuthFailure('BRIDGE_AUTH_REJECTED', action, 'missing_auth_fields');
    return { valid: false, reason: 'missing_auth_fields' };
  }
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(nonce)) {
    safeAuditAuthFailure('BRIDGE_AUTH_REJECTED', action, 'invalid_nonce_format');
    return { valid: false, reason: 'invalid_nonce_format' };
  }
  if (Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS) {
    safeAuditAuthFailure('BRIDGE_AUTH_REJECTED', action, 'timestamp_expired');
    return { valid: false, reason: 'timestamp_expired' };
  }

  // Verificar firma HMAC antes de adquirir el bloqueo del nonce
  var signingInput = ts + '.' + nonce + '.' + action + '.' + canonicalStringify(envelope.payload || {});
  var expected = hmacSha256Hex(bridgeSecret, signingInput);
  if (!constantTimeEquals(sig, expected)) {
    safeAuditAuthFailure('BRIDGE_AUTH_REJECTED', action, 'invalid_signature');
    return { valid: false, reason: 'invalid_signature' };
  }

  // Sección crítica atómica para verificación + registro del nonce (evita race condition)
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(NONCE_LOCK_WAIT_MS)) {
    return { valid: false, reason: 'lock_busy' };
  }
  try {
    var cache = CacheService.getScriptCache();
    var nonceKey = 'mvk_nonce_' + nonce;
    if (cache.get(nonceKey)) {
      safeAuditAuthFailure('BRIDGE_REPLAY_BLOCKED', action, 'replay_detected');
      return { valid: false, reason: 'replay_detected' };
    }
    cache.put(nonceKey, '1', 360);
    return { valid: true };
  } finally {
    lock.releaseLock();
  }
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

function isValidEmailFormat(email) {
  var s = String(email || '').trim().toLowerCase();
  if (!s || s.length > 150) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
}

function maskEmailAddress(email) {
  var s = String(email || '').trim().toLowerCase();
  var parts = s.split('@');
  if (parts.length !== 2) return '***';
  var local = parts[0];
  var domain = parts[1];
  var visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return visible + '***@' + domain;
}

function parseMoney(val) {
  if (typeof val === 'number' && !isNaN(val)) return val;
  var cleaned = String(val || '')
    .replace(/[^0-9.,-]/g, '')
    .replace(',', '.');
  var num = parseFloat(cleaned);
  return isNaN(num) ? 0 : num;
}

function roundMoney2(val) {
  var n = Number(val);
  if (!isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function formatPhoneForSheet(normalized) {
  if (!normalized) return '';
  if (normalized.length === 10 && /^4\d{9}$/.test(normalized)) {
    return '0' + normalized.slice(0, 3) + '-' + normalized.slice(3);
  }
  return normalized;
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

function formatDateDisplayMaybe(val) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, MAVIKO_TZ, 'dd/MM/yyyy HH:mm');
  }
  return String(val).trim();
}

function todayCaracasYmd() {
  return Utilities.formatDate(new Date(), MAVIKO_TZ, 'yyyy-MM-dd');
}

// ======================== UTILIDADES DE HOJAS (getLastRow + LockService) ========================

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
      map[key] = i;
    }
  }
  return { headers: rawHeaders, map: map, count: rawHeaders.length };
}

function findColIndex(headerMap, aliases, fallbackIdx) {
  for (var i = 0; i < aliases.length; i++) {
    var key = normalizeHeader(aliases[i]);
    if (headerMap.map[key] !== undefined) {
      return headerMap.map[key];
    }
  }
  return fallbackIdx !== undefined ? fallbackIdx : -1;
}

function escribirEnPrimeraFilaVacia(sheet, rowValues, opts) {
  if (!sheet) {
    throw new Error('Hoja destino inválida.');
  }
  var cleanRow = rowValues.map(sanitizeCell);
  var lastRow = sheet.getLastRow();
  var targetRow = 2;

  if (lastRow >= 2) {
    // Buscar la primera fila con columna A vacía (evita saltar a la fila 51 si la plantilla tiene fórmulas vacías en filas 3..50)
    var colA = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    targetRow = lastRow + 1;
    for (var i = 0; i < colA.length; i++) {
      if (String(colA[i][0] || '').trim() === '') {
        targetRow = i + 2;
        break;
      }
    }
  }

  sheet.getRange(targetRow, 1, 1, cleanRow.length).setValues([cleanRow]);
  if (!(opts && opts.skipFlush)) {
    SpreadsheetApp.flush();
    if (sheet.getLastRow() < targetRow) {
      throw new Error('No se pudo confirmar la escritura en la hoja ' + sheet.getName());
    }
  }
  return targetRow;
}

/**
 * Corrección 3: Estrategia única de adquisición de bloqueo.
 * Solo los controladores de entrada invocan withScriptLock(); las funciones
 * internas *_Unlocked asumen que el bloqueo ya está adquirido y nunca re-adquieren.
 */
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

// ======================== IDEMPOTENCIA ESTRICTA Y RECUPERACIÓN (CORR 2 & 4) ========================

var IDEMPOTENCY_HEADERS = [
  'Request_ID',
  'Payload_Hash',
  'Codigo_Pedido',
  'Order_State',
  'Process_Status',
  'Stages_JSON',
  'Telefono_Norm',
  'Fecha_ISO'
];

function getIdempotencySheet(ss) {
  var sheet = getOrCreateAuxSheet(ss, SHEETS.IDEMPOTENCY, IDEMPOTENCY_HEADERS);
  // Asegurar encabezados extendidos si la hoja provenía de v2.1 (4 columnas)
  var hm = getHeaderMap(sheet);
  if (hm.count < IDEMPOTENCY_HEADERS.length && hm.map['payload_hash'] === undefined) {
    // No reordenar columnas de hojas existentes con datos v2.1; detectar esquema dinámicamente en lectura/escritura
    return { sheet: sheet, legacyLayout: true, hm: hm };
  }
  return { sheet: sheet, legacyLayout: false, hm: hm };
}

function findIdempotencyRecord(ss, requestId) {
  var info = getIdempotencySheet(ss);
  var sheet = info.sheet;
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  var colsToRead = Math.max(sheet.getLastColumn(), info.legacyLayout ? 4 : IDEMPOTENCY_HEADERS.length);
  var rows = sheet.getRange(2, 1, lastRow - 1, colsToRead).getValues();

  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() !== requestId) continue;
    if (info.legacyLayout) {
      // v2.1: [0]Request_ID, [1]Codigo_Pedido, [2]Estado, [3]Fecha_ISO, opcional [4]Payload_Hash, [5]Process_Status, [6]Stages_JSON, [7]Telefono_Norm
      return {
        rowNumber: i + 2,
        legacyLayout: true,
        requestId: String(rows[i][0] || '').trim(),
        codigoPedido: String(rows[i][1] || '').trim().toUpperCase(),
        orderState: String(rows[i][2] || '').trim(),
        fechaIso: String(rows[i][3] || '').trim(),
        payloadHash: rows[i].length > 4 ? String(rows[i][4] || '').trim() : '',
        processStatus: rows[i].length > 5 && rows[i][5] ? String(rows[i][5]).trim() : 'COMPLETED',
        stagesJson: rows[i].length > 6 ? String(rows[i][6] || '') : '{}',
        telefonoNorm: rows[i].length > 7 ? normalizePhone(rows[i][7]) : ''
      };
    }
    return {
      rowNumber: i + 2,
      legacyLayout: false,
      requestId: String(rows[i][0] || '').trim(),
      payloadHash: String(rows[i][1] || '').trim(),
      codigoPedido: String(rows[i][2] || '').trim().toUpperCase(),
      orderState: String(rows[i][3] || '').trim(),
      processStatus: String(rows[i][4] || 'COMPLETED').trim(),
      stagesJson: String(rows[i][5] || '{}'),
      telefonoNorm: normalizePhone(rows[i][6]),
      fechaIso: String(rows[i][7] || '').trim()
    };
  }
  return null;
}

function upsertIdempotencyRecord(ss, existingRowNumber, legacyLayout, rec) {
  var info = getIdempotencySheet(ss);
  var sheet = info.sheet;
  var useLegacy = existingRowNumber ? legacyLayout : info.legacyLayout;

  var rowValues = useLegacy
    ? [
        rec.requestId,
        rec.codigoPedido,
        rec.orderState,
        rec.fechaIso,
        rec.payloadHash,
        rec.processStatus,
        rec.stagesJson,
        rec.telefonoNorm
      ]
    : [
        rec.requestId,
        rec.payloadHash,
        rec.codigoPedido,
        rec.orderState,
        rec.processStatus,
        rec.stagesJson,
        rec.telefonoNorm,
        rec.fechaIso
      ];

  var cleanRow = rowValues.map(sanitizeCell);
  if (existingRowNumber && existingRowNumber >= 2) {
    sheet.getRange(existingRowNumber, 1, 1, cleanRow.length).setValues([cleanRow]);
    SpreadsheetApp.flush();
    return existingRowNumber;
  }
  return escribirEnPrimeraFilaVacia(sheet, cleanRow);
}

function computeFallbackOrderHash(p) {
  return sha256Hex(
    canonicalStringify({
      telefono_normalizado: normalizePhone(p.telefono_normalizado || p.telefono_display),
      cupon: String(p.cupon || '').trim().toUpperCase(),
      total_usd: Number(p.total_usd || 0),
      productos_inmediata: String(p.productos_inmediata || ''),
      productos_encargo: String(p.productos_encargo || '')
    })
  );
}

function handleCheckIdempotency(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var requestId = String(p.request_id || '').trim();
    var payloadHash = String(p.payload_hash || '').trim();
    var telNorm = normalizePhone(p.telefono_normalizado);

    if (!requestId) {
      return jsonOut('validation_error', 'request_id requerido.');
    }

    var rec = findIdempotencyRecord(ss, requestId);
    if (!rec) {
      return jsonOut('success', 'Solicitud nueva.', {
        idempotentReplay: false,
        recoverable: false
      });
    }

    // Rechazar reutilización del mismo request_id con datos diferentes (payload o teléfono)
    if (rec.payloadHash && payloadHash && !constantTimeEquals(rec.payloadHash, payloadHash)) {
      return jsonOut('conflict', 'El identificador de solicitud ya fue utilizado con datos diferentes.');
    }
    if (rec.telefonoNorm && telNorm && rec.telefonoNorm !== telNorm) {
      return jsonOut('conflict', 'El identificador de solicitud pertenece a otro teléfono.');
    }

    if (rec.processStatus === 'COMPLETED') {
      return jsonOut('success', 'Solicitud ya procesada anteriormente.', {
        idempotentReplay: true,
        recoverable: false,
        codigo_pedido: rec.codigoPedido,
        estado: rec.orderState
      });
    }

    return jsonOut('success', 'Operación previa interrumpida recuperable.', {
      idempotentReplay: false,
      recoverable: true,
      codigo_pedido: rec.codigoPedido,
      process_status: rec.processStatus
    });
  });
}

// ======================== INVENTARIO ATÓMICO EN VIVO (SECCIÓN 4) ========================

var INVENTORY_RESERVATION_HEADERS = [
  'Codigo_Pedido',
  'Producto_ID',
  'Nombre',
  'Talla',
  'Cantidad',
  'Estado',
  'Fecha_ISO',
  'Fecha_Actualizacion_ISO'
];

function parseStockTallasCell(raw) {
  var str = String(raw === null || raw === undefined ? '' : raw).trim();
  if (!str) {
    return { mode: 'integer', total: 0, entries: [] };
  }
  if (/^\d+$/.test(str)) {
    return { mode: 'integer', total: parseInt(str, 10), entries: [] };
  }
  var parts = str.split(',');
  var entries = [];
  for (var i = 0; i < parts.length; i++) {
    var seg = parts[i].trim();
    if (!seg) continue;
    var sepIdx = seg.indexOf(':');
    if (sepIdx !== -1) {
      var talla = seg.slice(0, sepIdx).trim();
      var qty = parseInt(seg.slice(sepIdx + 1).trim(), 10);
      entries.push({ talla: talla, qty: isNaN(qty) ? 0 : Math.max(0, qty) });
    } else {
      entries.push({ talla: seg, qty: 1 });
    }
  }
  if (entries.length === 0) {
    return { mode: 'integer', total: 0, entries: [] };
  }
  return { mode: 'sized', total: 0, entries: entries };
}

function formatStockTallasCell(parsed) {
  if (parsed.mode === 'integer') {
    return String(Math.max(0, Math.floor(parsed.total)));
  }
  return parsed.entries
    .map(function (e) {
      return e.talla + ':' + Math.max(0, Math.floor(e.qty));
    })
    .join(', ');
}

function hasActiveInventoryReservation(ss, codigoPedido) {
  var sheet = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (!sheet || sheet.getLastRow() < 2) return false;
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
  for (var i = 0; i < rows.length; i++) {
    var cod = String(rows[i][0] || '').trim().toUpperCase();
    var st = String(rows[i][5] || '').trim().toUpperCase();
    if (cod === codigoPedido && (st === 'RESERVADO' || st === 'CONFIRMADO')) {
      return true;
    }
  }
  return false;
}

function _getActiveReservedInventoryMap(ss) {
  var out = {};
  var sheet = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (!sheet || sheet.getLastRow() < 2) return out;
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
  for (var i = 0; i < rows.length; i++) {
    var st = String(rows[i][5] || '').trim().toUpperCase();
    if (st !== 'RESERVADO') continue;
    var pid = String(rows[i][1] || '').trim().toLowerCase();
    var talla = String(rows[i][3] || '').trim().toLowerCase();
    var qty = Math.max(0, parseInt(rows[i][4], 10) || 0);
    if (!pid || qty <= 0) continue;
    var exactKey = pid + '||' + talla;
    var wildKey = pid + '||*';
    out[exactKey] = (out[exactKey] || 0) + qty;
    out[wildKey] = (out[wildKey] || 0) + qty;
  }
  return out;
}

/**
 * Reserva stock de forma atómica bajo el bloqueo activo de handleCreateOrder.
 * Valida TODOS los artículos contra Catalogo_Web antes de descontar una sola unidad.
 * v2.2.1: Si la celda Stock_Tallas contiene una fórmula (=...), NO la sobrescribe;
 * descuenta contra reservas activas en Inventory_Reservations para impedir sobreventa
 * preservando intactas las fórmulas vinculadas a Inventario_Stock.
 */
function _reserveInventoryUnlocked(ss, codigoPedido, itemsInmediata, opts) {
  if (!Array.isArray(itemsInmediata) || itemsInmediata.length === 0) {
    return { ok: true, reservedCount: 0 };
  }

  // Si es un reintento de recuperación y ya existe reserva activa para este pedido, no descontar doble
  // (salvo cuando se agregan nuevos productos a una venta abierta mediante opts.allowAppend)
  if (!(opts && opts.allowAppend) && hasActiveInventoryReservation(ss, codigoPedido)) {
    return { ok: true, reservedCount: itemsInmediata.length, alreadyReserved: true };
  }

  var catalogSheet = ss.getSheetByName(SHEETS.CATALOGO);
  if (!catalogSheet || catalogSheet.getLastRow() < 2) {
    return { ok: false, message: 'Hoja Catalogo_Web no disponible para validar inventario en vivo.' };
  }

  var hm = getHeaderMap(catalogSheet);
  var colId = findColIndex(hm, ['id', 'sku', 'codigo'], 0);
  var colNombre = findColIndex(hm, ['nombre', 'producto', 'titulo'], 1);
  var colStock = findColIndex(hm, ['stock_tallas', 'stock', 'disponibilidad'], 5);
  var colActivo = findColIndex(hm, ['activo', 'disponible_web', 'publicado'], -1);

  var numCols = Math.max(hm.count, colStock + 1, colActivo + 1, 6);
  var numDataRows = catalogSheet.getLastRow() - 1;
  var rows = catalogSheet.getRange(2, 1, numDataRows, numCols).getValues();
  var stockRange = catalogSheet.getRange(2, colStock + 1, numDataRows, 1);
  var stockFormulas = typeof stockRange.getFormulas === 'function' ? stockRange.getFormulas() : [];
  var activeReservedMap = _getActiveReservedInventoryMap(ss);

  // Agrupar cantidades solicitadas por (productoId, talla) para evitar bypass dividiendo en varias líneas
  var grouped = {};
  var orderKeys = [];
  for (var i = 0; i < itemsInmediata.length; i++) {
    var it = itemsInmediata[i];
    var pid = String(it.id || '').trim();
    var talla = String(it.talla || '').trim();
    var qty = parseInt(it.cantidad, 10);
    if (!pid || !qty || qty <= 0) {
      return { ok: false, message: 'Artículo de entrega inmediata con cantidad o identificador inválido.' };
    }
    var gKey = pid.toLowerCase() + '||' + talla.toLowerCase();
    if (!grouped[gKey]) {
      grouped[gKey] = { id: pid, nombre: String(it.nombre || pid), talla: talla, cantidad: 0 };
      orderKeys.push(gKey);
    }
    grouped[gKey].cantidad += qty;
  }

  // Índice de filas de catálogo por ID (en memoria durante la operación bloqueada)
  var rowStateByPid = {};
  for (var r = 0; r < rows.length; r++) {
    var rowId = String(rows[r][colId] || '').trim();
    if (!rowId) continue;
    var activeVal = colActivo !== -1 ? String(rows[r][colActivo] || '').trim().toUpperCase() : 'SI';
    var isInactive = activeVal === 'NO' || activeVal === 'FALSE' || activeVal === '0' || activeVal === 'INACTIVO';
    var rawFormula = stockFormulas[r] && stockFormulas[r][0] ? String(stockFormulas[r][0]).trim() : '';
    var hasFormula = rawFormula.indexOf('=') === 0;
    var parsedStock = parseStockTallasCell(rows[r][colStock]);

    // Si Stock_Tallas proviene de una fórmula, restar reservas activas sin modificar la celda de fórmula
    if (hasFormula) {
      var pidLow = rowId.toLowerCase();
      if (parsedStock.mode === 'integer') {
        parsedStock.total = Math.max(0, parsedStock.total - (activeReservedMap[pidLow + '||*'] || 0));
      } else {
        for (var e = 0; e < parsedStock.entries.length; e++) {
          var tLow = String(parsedStock.entries[e].talla || '').trim().toLowerCase();
          parsedStock.entries[e].qty = Math.max(0, parsedStock.entries[e].qty - (activeReservedMap[pidLow + '||' + tLow] || 0));
        }
      }
    }

    rowStateByPid[rowId.toLowerCase()] = {
      rowNumber: r + 2,
      id: rowId,
      nombre: String(rows[r][colNombre] || rowId),
      inactive: isInactive,
      hasFormula: hasFormula,
      parsedStock: parsedStock,
      originalCellValue: rows[r][colStock],
      modified: false
    };
  }

  // Fase 1: Validar TODOS los artículos y calcular nuevos estados en memoria (sin tocar Sheets aún)
  var reservationEntries = [];
  for (var k = 0; k < orderKeys.length; k++) {
    var reqItem = grouped[orderKeys[k]];
    var catRow = rowStateByPid[reqItem.id.toLowerCase()];
    if (!catRow) {
      return { ok: false, message: 'El producto "' + reqItem.nombre + '" no existe en el inventario vigente.' };
    }
    if (catRow.inactive) {
      return { ok: false, message: 'El producto "' + catRow.nombre + '" no está activo actualmente.' };
    }

    var parsed = catRow.parsedStock;
    if (parsed.mode === 'integer') {
      if (parsed.total < reqItem.cantidad) {
        return {
          ok: false,
          message:
            'Stock insuficiente para "' +
            catRow.nombre +
            '" (disponibles: ' +
            parsed.total +
            ', solicitados: ' +
            reqItem.cantidad +
            ').'
        };
      }
      parsed.total -= reqItem.cantidad;
      catRow.modified = true;
      reservationEntries.push({
        id: catRow.id,
        nombre: catRow.nombre,
        talla: reqItem.talla,
        cantidad: reqItem.cantidad
      });
    } else {
      var matchedEntry = null;
      var targetTallaUp = reqItem.talla.toUpperCase();
      for (var t = 0; t < parsed.entries.length; t++) {
        if (String(parsed.entries[t].talla).trim().toUpperCase() === targetTallaUp) {
          matchedEntry = parsed.entries[t];
          break;
        }
      }
      if (!matchedEntry && parsed.entries.length === 1 && (!reqItem.talla || targetTallaUp === 'ÚNICA' || targetTallaUp === 'UNICA')) {
        matchedEntry = parsed.entries[0];
      }
      if (!matchedEntry) {
        return {
          ok: false,
          message: 'La talla "' + reqItem.talla + '" no está disponible para "' + catRow.nombre + '".'
        };
      }
      if (matchedEntry.qty < reqItem.cantidad) {
        return {
          ok: false,
          message:
            'Stock insuficiente para "' +
            catRow.nombre +
            '" (talla ' +
            matchedEntry.talla +
            ', disponibles: ' +
            matchedEntry.qty +
            ', solicitados: ' +
            reqItem.cantidad +
            ').'
        };
      }
      matchedEntry.qty -= reqItem.cantidad;
      catRow.modified = true;
      reservationEntries.push({
        id: catRow.id,
        nombre: catRow.nombre,
        talla: matchedEntry.talla,
        cantidad: reqItem.cantidad
      });
    }
  }

  // Fase 2: Aplicar descuentos en Catalogo_Web (solo en celdas sin fórmula) y registrar en Inventory_Reservations
  var resSheet = getOrCreateAuxSheet(ss, SHEETS.INVENTORY_RESERVATIONS, INVENTORY_RESERVATION_HEADERS);
  var writtenCatalogRows = [];
  var nowIso = nowCaracasIso();

  try {
    var pidKeys = Object.keys(rowStateByPid);
    for (var pIdx = 0; pIdx < pidKeys.length; pIdx++) {
      var st = rowStateByPid[pidKeys[pIdx]];
      if (!st.modified || st.hasFormula) continue;
      var nextVal = formatStockTallasCell(st.parsedStock);
      catalogSheet.getRange(st.rowNumber, colStock + 1).setValue(nextVal);
      writtenCatalogRows.push({ rowNumber: st.rowNumber, originalCellValue: st.originalCellValue });
    }
    if (writtenCatalogRows.length > 0) {
      SpreadsheetApp.flush();
    }

    if (reservationEntries.length > 0) {
      var resMatrix = [];
      for (var eIdx = 0; eIdx < reservationEntries.length; eIdx++) {
        var entry = reservationEntries[eIdx];
        resMatrix.push([
          sanitizeCell(codigoPedido),
          sanitizeCell(entry.id),
          sanitizeCell(entry.nombre),
          sanitizeCell(entry.talla),
          entry.cantidad,
          'RESERVADO',
          nowIso,
          nowIso
        ]);
      }
      var resStartRow = Math.max(2, resSheet.getLastRow() + 1);
      resSheet.getRange(resStartRow, 1, resMatrix.length, resMatrix[0].length).setValues(resMatrix);
    }
    return { ok: true, reservedCount: reservationEntries.length };
  } catch (err) {
    // Revertir celdas modificadas en Catalogo_Web si falló la reserva
    for (var rb = 0; rb < writtenCatalogRows.length; rb++) {
      try {
        catalogSheet
          .getRange(writtenCatalogRows[rb].rowNumber, colStock + 1)
          .setValue(writtenCatalogRows[rb].originalCellValue);
      } catch (rbErr) {
        Logger.log('Rollback stock error: ' + rbErr.message);
      }
    }
    try {
      SpreadsheetApp.flush();
    } catch (fErr) {}
    throw err;
  }
}

function _confirmInventoryReservationUnlocked(ss, codigoPedido) {
  var resSheet = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (!resSheet || resSheet.getLastRow() < 2) return 0;

  var rows = resSheet.getRange(2, 1, resSheet.getLastRow() - 1, 8).getValues();
  var nowIso = nowCaracasIso();
  var updated = 0;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim().toUpperCase() !== codigoPedido) continue;
    if (String(rows[i][5] || '').trim().toUpperCase() === 'RESERVADO') {
      resSheet.getRange(i + 2, 6).setValue('CONFIRMADO');
      resSheet.getRange(i + 2, 8).setValue(nowIso);
      updated++;
    }
  }
  if (updated > 0) SpreadsheetApp.flush();
  return updated;
}

/**
 * Libera stock reservado/confirmado de forma idempotente (nunca restaura dos veces el mismo pedido).
 */
function _releaseInventoryUnlocked(ss, codigoPedido) {
  var resSheet = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (!resSheet || resSheet.getLastRow() < 2) return 0;

  var rows = resSheet.getRange(2, 1, resSheet.getLastRow() - 1, 8).getValues();
  var toRestore = [];
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim().toUpperCase() !== codigoPedido) continue;
    var st = String(rows[i][5] || '').trim().toUpperCase();
    if (st === 'RESERVADO' || st === 'CONFIRMADO') {
      toRestore.push({
        resRowNumber: i + 2,
        id: String(rows[i][1] || '').trim(),
        talla: String(rows[i][3] || '').trim(),
        cantidad: Math.max(0, parseInt(rows[i][4], 10) || 0)
      });
    }
  }
  if (toRestore.length === 0) return 0;

  var catalogSheet = ss.getSheetByName(SHEETS.CATALOGO);
  var nowIso = nowCaracasIso();
  var restoredUnits = 0;

  if (catalogSheet && catalogSheet.getLastRow() >= 2) {
    var hm = getHeaderMap(catalogSheet);
    var colId = findColIndex(hm, ['id', 'sku', 'codigo'], 0);
    var colStock = findColIndex(hm, ['stock_tallas', 'stock', 'disponibilidad'], 5);
    var numCols = Math.max(hm.count, colStock + 1, 6);
    var numCatRows = catalogSheet.getLastRow() - 1;
    var catRows = catalogSheet.getRange(2, 1, numCatRows, numCols).getValues();
    var stockRelRange = catalogSheet.getRange(2, colStock + 1, numCatRows, 1);
    var stockRelFormulas = typeof stockRelRange.getFormulas === 'function' ? stockRelRange.getFormulas() : [];

    var catIndex = {};
    for (var r = 0; r < catRows.length; r++) {
      var rid = String(catRows[r][colId] || '').trim().toLowerCase();
      if (rid) {
        var relFormula = stockRelFormulas[r] && stockRelFormulas[r][0] ? String(stockRelFormulas[r][0]).trim() : '';
        catIndex[rid] = {
          rowNumber: r + 2,
          hasFormula: relFormula.indexOf('=') === 0,
          parsed: parseStockTallasCell(catRows[r][colStock]),
          dirty: false
        };
      }
    }

    for (var j = 0; j < toRestore.length; j++) {
      var item = toRestore[j];
      if (item.cantidad <= 0) continue;
      var target = catIndex[item.id.toLowerCase()];
      if (target) {
        if (!target.hasFormula) {
          if (target.parsed.mode === 'integer') {
            target.parsed.total += item.cantidad;
            target.dirty = true;
          } else {
            var foundTalla = false;
            for (var t = 0; t < target.parsed.entries.length; t++) {
              if (String(target.parsed.entries[t].talla).trim().toUpperCase() === item.talla.toUpperCase()) {
                target.parsed.entries[t].qty += item.cantidad;
                foundTalla = true;
                break;
              }
            }
            if (!foundTalla && item.talla) {
              target.parsed.entries.push({ talla: item.talla, qty: item.cantidad });
            }
            target.dirty = true;
          }
        }
        restoredUnits += item.cantidad;
      }
      resSheet.getRange(item.resRowNumber, 6).setValue('LIBERADO');
      resSheet.getRange(item.resRowNumber, 8).setValue(nowIso);
    }

    var keys = Object.keys(catIndex);
    for (var k = 0; k < keys.length; k++) {
      if (catIndex[keys[k]].dirty && !catIndex[keys[k]].hasFormula) {
        catalogSheet
          .getRange(catIndex[keys[k]].rowNumber, colStock + 1)
          .setValue(formatStockTallasCell(catIndex[keys[k]].parsed));
      }
    }
    SpreadsheetApp.flush();
  } else {
    for (var m = 0; m < toRestore.length; m++) {
      resSheet.getRange(toRestore[m].resRowNumber, 6).setValue('LIBERADO');
      resSheet.getRange(toRestore[m].resRowNumber, 8).setValue(nowIso);
    }
    SpreadsheetApp.flush();
  }

  return restoredUnits;
}

// ======================== OPERACIONES PÚBLICAS (VÍA VERCEL) ========================

function orderRowExistsInSheet(sheet, colIdx, codigoPedido) {
  if (!sheet || sheet.getLastRow() < 2 || colIdx < 0) return false;
  var colNum = colIdx + 1;
  if (colNum > sheet.getLastColumn()) return false;
  var vals = sheet.getRange(2, colNum, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0] || '').trim().toUpperCase() === codigoPedido) {
      return true;
    }
  }
  return false;
}

/**
 * Corrección 4 + Sección 4: Creación recuperable y compensable de pedidos
 * con reserva atómica de cupón e inventario en vivo.
 */
function handleCreateOrder(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var requestId = String(p.request_id || '').trim();
    var codigoPedido = String(p.codigo_pedido || '').trim().toUpperCase();
    var telNorm = normalizePhone(p.telefono_normalizado || p.telefono_display);
    var payloadHash = String(p.payload_hash || '').trim() || computeFallbackOrderHash(p);
    var tieneInmediata = Boolean(p.tiene_inmediata);
    var tieneEncargo = Boolean(p.tiene_encargo);

    // 1. Validar todos los datos ANTES de realizar escrituras
    if (!requestId || !codigoPedido || !telNorm) {
      return jsonOut('validation_error', 'Datos obligatorios incompletos para registrar el pedido.');
    }
    if (!tieneInmediata && !tieneEncargo) {
      return jsonOut('validation_error', 'El pedido debe incluir al menos un artículo inmediato o por encargo.');
    }

    // 2. Verificar previamente las hojas necesarias
    var sheetVentas = tieneInmediata ? getSheetStrict(ss, SHEETS.VENTAS) : null;
    var sheetEncargos = tieneEncargo ? getSheetStrict(ss, SHEETS.ENCARGOS) : null;
    var itemsInmediata = Array.isArray(p.items_inmediata) ? p.items_inmediata : [];
    if (tieneInmediata && itemsInmediata.length > 0) {
      getSheetStrict(ss, SHEETS.CATALOGO);
    }

    // 3. Control estricto de idempotencia y detección de recuperación
    var existingRec = findIdempotencyRecord(ss, requestId);
    var idemRowNumber = null;
    var idemLegacyLayout = false;
    var stages = { coupon: false, stock: false, ventas: false, encargos: false };

    if (existingRec) {
      if (existingRec.payloadHash && !constantTimeEquals(existingRec.payloadHash, payloadHash)) {
        return jsonOut('conflict', 'El identificador de solicitud ya fue utilizado con datos diferentes.');
      }
      if (existingRec.telefonoNorm && existingRec.telefonoNorm !== telNorm) {
        return jsonOut('conflict', 'El identificador de solicitud pertenece a otro teléfono.');
      }
      if (existingRec.processStatus === 'COMPLETED') {
        return jsonOut('success', 'Solicitud ya procesada anteriormente.', {
          confirmed: true,
          idempotentReplay: true,
          codigo_pedido: existingRec.codigoPedido,
          estado: existingRec.orderState
        });
      }
      // Recuperación: conservar el mismo código de pedido y reconstruir etapas
      codigoPedido = existingRec.codigoPedido || codigoPedido;
      idemRowNumber = existingRec.rowNumber;
      idemLegacyLayout = existingRec.legacyLayout;
      try {
        stages = JSON.parse(existingRec.stagesJson || '{}') || stages;
      } catch (e) {
        stages = { coupon: false, stock: false, ventas: false, encargos: false };
      }
    }

    var estadoInicial = p.referencia ? 'Pago reportado' : 'Pendiente de pago';
    var fechaDisplay = p.fecha_display || nowCaracasDisplay();
    var fechaIso = p.fecha_iso || nowCaracasIso();
    var telDisplay = p.telefono_display || telNorm;
    var cuponCodigo = String(p.cupon || '').trim().toUpperCase();

    // 4. Registrar inicio de la operación en estado PROCESSING ANTES de escribir hojas de negocio
    try {
      idemRowNumber = upsertIdempotencyRecord(ss, idemRowNumber, idemLegacyLayout, {
        requestId: requestId,
        payloadHash: payloadHash,
        codigoPedido: codigoPedido,
        orderState: estadoInicial,
        processStatus: 'PROCESSING',
        stagesJson: JSON.stringify(stages),
        telefonoNorm: telNorm,
        fechaIso: fechaIso
      });
    } catch (initIdemErr) {
      Logger.log('Idempotency init error: ' + initIdemErr.message);
      return jsonOut('server_error', 'No se pudo inicializar el registro seguro de la solicitud.');
    }

    // 5. Ejecutar etapas recuperables con compensación automática ante cualquier fallo
    try {
      // 5.1 Reservar cupón atómicamente (si aplica y no está ya reservado para este mismo pedido)
      if (cuponCodigo) {
        var reserveRes = reserveCouponAtomically(
          ss,
          cuponCodigo,
          telNorm,
          Number(p.subtotal_usd || 0),
          codigoPedido
        );
        if (!reserveRes.ok) {
          try {
            upsertIdempotencyRecord(ss, idemRowNumber, idemLegacyLayout, {
              requestId: requestId,
              payloadHash: payloadHash,
              codigoPedido: codigoPedido,
              orderState: 'FALLIDO',
              processStatus: 'FAILED',
              stagesJson: JSON.stringify(stages),
              telefonoNorm: telNorm,
              fechaIso: fechaIso
            });
          } catch (e1) {}
          return jsonOut('validation_error', reserveRes.message);
        }
        stages.coupon = true;
      }

      // 5.2 Reservar stock atómicamente en Catalogo_Web para entrega inmediata
      if (tieneInmediata && itemsInmediata.length > 0) {
        var stockRes = _reserveInventoryUnlocked(ss, codigoPedido, itemsInmediata);
        if (!stockRes.ok) {
          // Compensar cupón si ya había sido reservado
          if (cuponCodigo) {
            finalizeCouponForOrder(ss, codigoPedido, 'Disponible');
          }
          try {
            upsertIdempotencyRecord(ss, idemRowNumber, idemLegacyLayout, {
              requestId: requestId,
              payloadHash: payloadHash,
              codigoPedido: codigoPedido,
              orderState: 'FALLIDO',
              processStatus: 'FAILED',
              stagesJson: JSON.stringify({ coupon: false, stock: false, ventas: false, encargos: false }),
              telefonoNorm: telNorm,
              fechaIso: fechaIso
            });
          } catch (e2) {}
          return jsonOut('validation_error', stockRes.message);
        }
        stages.stock = true;
      }

      // 5.3 Escribir Registro_Ventas (verificando primero que no exista fila previa para codigoPedido)
      if (sheetVentas) {
        var hmV = getHeaderMap(sheetVentas);
        var colCodV = findColIndex(hmV, ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
        if (!orderRowExistsInSheet(sheetVentas, colCodV, codigoPedido)) {
          var notaCupon = cuponCodigo ? cuponCodigo + ' (-$' + Number(p.descuento_usd || 0).toFixed(2) + ')' : '';
          var rowVentas = [
            codigoPedido,
            fechaDisplay,
            p.cliente || '',
            telDisplay,
            p.metodo_pago || '',
            p.referencia || '',
            p.agencia_envio || '',
            p.direccion || '',
            Number(p.total_inmediata_usd || p.total_usd || 0),
            Number(p.total_bs || 0),
            Number(p.tasa_bcv || 0),
            p.productos_inmediata || '',
            estadoInicial,
            '',
            0, // Puntos en 0 hasta que administración confirme el pago
            p.vendedor || 'WEB_VERIFICADA',
            notaCupon
          ];
          escribirEnPrimeraFilaVacia(sheetVentas, rowVentas);
        }
        stages.ventas = true;
      }

      // 5.4 Escribir Encargos_Web (verificando primero que no exista fila previa para codigoPedido)
      if (sheetEncargos) {
        var hmE = getHeaderMap(sheetEncargos);
        var colCodE = findColIndex(hmE, ['codigo_pedido', 'id_encargo', 'codigo'], 12);
        if (!orderRowExistsInSheet(sheetEncargos, colCodE, codigoPedido)) {
          var rowEnc = [
            fechaDisplay,
            p.cliente || '',
            telDisplay,
            p.productos_encargo || '',
            p.fecha_encargo || 'Sin fecha definida',
            p.plan_encargo || '',
            Number(p.total_encargo_usd || 0),
            Number(p.abono_encargo_usd || 0),
            Number(p.saldo_encargo_usd || 0),
            estadoInicial,
            'Confirmar al Cliente',
            p.vendedor || 'WEB_VERIFICADA',
            codigoPedido,
            p.metodo_pago || '',
            p.referencia || '',
            p.agencia_envio || '',
            p.direccion || '',
            ''
          ];
          escribirEnPrimeraFilaVacia(sheetEncargos, rowEnc);
        }
        stages.encargos = true;
      }

      // 5.5 Marcar operación como COMPLETED en Idempotency_Log (solo si todo lo anterior fue verificado)
      upsertIdempotencyRecord(ss, idemRowNumber, idemLegacyLayout, {
        requestId: requestId,
        payloadHash: payloadHash,
        codigoPedido: codigoPedido,
        orderState: estadoInicial,
        processStatus: 'COMPLETED',
        stagesJson: JSON.stringify(stages),
        telefonoNorm: telNorm,
        fechaIso: fechaIso
      });

      recordAudit(
        ss,
        existingRec ? 'ORDER_RECOVERED' : 'ORDER_CREATED',
        codigoPedido,
        'WEB_PUBLIC',
        'Estado inicial: ' + estadoInicial + ' | Etapas: ' + JSON.stringify(stages)
      );

      return jsonOut('success', 'Pedido registrado.', {
        confirmed: true,
        idempotentReplay: false,
        recovered: Boolean(existingRec),
        codigo_pedido: codigoPedido,
        estado: estadoInicial
      });
    } catch (writeErr) {
      Logger.log('MAVIKO handleCreateOrder partial write error: ' + writeErr.message);

      // Compensación automática: nunca dejar cupón ni inventario bloqueados indefinidamente
      if (cuponCodigo) {
        try {
          finalizeCouponForOrder(ss, codigoPedido, 'Disponible');
          stages.coupon = false;
        } catch (cErr) {
          Logger.log('Coupon compensation error: ' + cErr.message);
        }
      }
      if (stages.stock) {
        try {
          _releaseInventoryUnlocked(ss, codigoPedido);
          stages.stock = false;
        } catch (sErr) {
          Logger.log('Stock compensation error: ' + sErr.message);
        }
      }

      try {
        upsertIdempotencyRecord(ss, idemRowNumber, idemLegacyLayout, {
          requestId: requestId,
          payloadHash: payloadHash,
          codigoPedido: codigoPedido,
          orderState: 'INTERRUMPIDO',
          processStatus: 'FAILED',
          stagesJson: JSON.stringify(stages),
          telefonoNorm: telNorm,
          fechaIso: fechaIso
        });
      } catch (idemFailErr) {
        Logger.log('Idempotency FAILED update error: ' + idemFailErr.message);
      }

      recordAudit(
        ss,
        'ORDER_WRITE_FAILED_COMPENSATED',
        codigoPedido,
        'SYSTEM',
        'Error: ' + writeErr.message + ' | Etapas: ' + JSON.stringify(stages)
      );

      return jsonOut(
        'server_error',
        'No se pudo completar el registro del pedido. Las reservas fueron liberadas; puedes reintentar de forma segura.'
      );
    }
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

    var matches = findAllOrderRowsAcrossSheets(ss, codigo);
    if (matches.length === 0) {
      return jsonOut('not_found', 'No encontramos un pedido con ese código.');
    }
    var primary = matches[0];
    if (normalizePhone(primary.telefono) !== telNorm) {
      return jsonOut('unauthorized', 'El pedido no pertenece al número indicado.');
    }

    var estadoActual = String(primary.estado || 'Pendiente de pago').trim();
    if (estadoActual !== 'Pendiente de pago' && estadoActual !== 'Pago reportado') {
      return jsonOut(
        'validation_error',
        'Este pedido ya no admite reporte de pago (estado actual: ' + estadoActual + ').'
      );
    }

    for (var i = 0; i < matches.length; i++) {
      var m = matches[i];
      if (m.colRef !== -1) {
        m.sheet.getRange(m.rowNumber, m.colRef + 1).setValue(sanitizeCell(ref));
      }
      if (p.metodo_pago && m.colMetodo !== -1) {
        m.sheet.getRange(m.rowNumber, m.colMetodo + 1).setValue(sanitizeCell(p.metodo_pago));
      }
      if (m.colEstado !== -1) {
        m.sheet.getRange(m.rowNumber, m.colEstado + 1).setValue('Pago reportado');
      }
    }
    SpreadsheetApp.flush();

    recordAudit(ss, 'PAYMENT_REPORTED', codigo, 'CUSTOMER', estadoActual + ' -> Pago reportado');
    return jsonOut('success', 'Pago reportado. Queda en revisión por administración.', {
      codigo_pedido: codigo,
      estado: 'Pago reportado'
    });
  });
}

/**
 * Corrección 2: Validación puramente comercial de cupones.
 * NUNCA consulta Idempotency_Log ni devuelve valid:true por existir un request_id.
 */
function handleValidateCoupon(p) {
  var ss = getSpreadsheet();
  var codigo = String(p.codigo || '').trim().toUpperCase();
  var telNorm = normalizePhone(p.telefono_normalizado);
  var subtotal = Number(p.subtotal_usd || 0);
  var recoveryOrderCode = String(p.codigo_pedido_recuperacion || '').trim().toUpperCase();

  if (!codigo || !telNorm) {
    return jsonOut('validation_error', 'Código y teléfono requeridos.');
  }

  var check = inspectCoupon(ss, codigo, telNorm, subtotal, recoveryOrderCode);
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
    var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 2);

    var lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      var rows = sheet.getRange(2, 1, lastRow - 1, Math.max(hm.count, 3)).getValues();
      for (var i = 0; i < rows.length; i++) {
        if (normalizePhone(rows[i][colTel]) === telNorm) {
          return jsonOut('success', 'Ya estás suscrito a MAVIKO Club.', {
            alreadySubscribed: true,
            welcomePointsGranted: 0
          });
        }
      }
    }

    var fechaYmd = todayCaracasYmd();
    var fechaIso = p.fecha_aceptacion_iso || nowCaracasIso();
    var row = [
      fechaYmd,
      p.nombre || '',
      p.telefono_display || telNorm,
      p.interes || 'Todo el Catálogo',
      10,
      'VIP Bienvenida',
      'Suscripción Verificada',
      p.email || '',
      'SI',
      fechaIso
    ];
    escribirEnPrimeraFilaVacia(sheet, row);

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
    var row = [
      fechaDisplay,
      p.nombre || 'Cliente Web',
      p.telefono_display || telNorm,
      Number(p.total_usd || 0),
      Number(p.total_bs || 0),
      p.productos || '',
      'Pendiente de Contacto',
      'SI'
    ];
    escribirEnPrimeraFilaVacia(sheet, row);
    return jsonOut('success', 'Carrito abandonado registrado.');
  });
}

// ======================== OTP SEGURO, VINCULACIÓN Y REVOCACIÓN (CORR 1) ========================

var ACCOUNT_BINDINGS_HEADERS = [
  'Telefono_Norm',
  'Email',
  'Verificado',
  'Verificado_Por',
  'Fecha_Verificacion_ISO',
  'Motivo'
];

var REVOKED_SESSIONS_HEADERS = [
  'JTI',
  'Telefono_Norm',
  'Expires_At_ISO',
  'Revoked_At_ISO'
];

/**
 * Busca ÚNICAMENTE un correo previamente registrado y VERIFICADO para el teléfono.
 * Nunca confía en correos introducidos libremente por el cliente.
 */
function resolveVerifiedEmailForPhone(ss, telNorm) {
  // 1. Fuente primaria confiable: Account_Bindings
  var bindings = ss.getSheetByName(SHEETS.ACCOUNT_BINDINGS);
  if (bindings && bindings.getLastRow() >= 2) {
    var rows = bindings.getRange(2, 1, bindings.getLastRow() - 1, 6).getValues();
    for (var i = rows.length - 1; i >= 0; i--) {
      if (normalizePhone(rows[i][0]) !== telNorm) continue;
      var email = String(rows[i][1] || '').trim().toLowerCase();
      var verificado = String(rows[i][2] || '').trim().toUpperCase();
      if (verificado === 'SI' && isValidEmailFormat(email)) {
        return email;
      }
      // Si el registro más reciente fue revocado/desverificado explícitamente, no hacer fallback
      if (verificado === 'NO' || verificado === 'REVOCADO') {
        return '';
      }
    }
  }

  // 2. Fuente secundaria opcional: Suscriptores SOLO si tiene columna explícita Email_Verificado = SI
  var susc = ss.getSheetByName(SHEETS.SUSCRIPTORES);
  if (susc && susc.getLastRow() >= 2) {
    var hm = getHeaderMap(susc);
    var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 2);
    var colEmail = findColIndex(hm, ['email', 'correo', 'correo_electronico'], -1);
    var colVerif = findColIndex(hm, ['email_verificado', 'correo_verificado'], -1);
    if (colEmail !== -1 && colVerif !== -1) {
      var numCols = Math.max(hm.count, colEmail + 1, colVerif + 1);
      var sRows = susc.getRange(2, 1, susc.getLastRow() - 1, numCols).getValues();
      for (var j = sRows.length - 1; j >= 0; j--) {
        if (normalizePhone(sRows[j][colTel]) !== telNorm) continue;
        var sEmail = String(sRows[j][colEmail] || '').trim().toLowerCase();
        var sVerif = String(sRows[j][colVerif] || '').trim().toUpperCase();
        if (sVerif === 'SI' && isValidEmailFormat(sEmail)) {
          return sEmail;
        }
      }
    }
  }

  return '';
}

function handleCreateOtp(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var telNorm = normalizePhone(p.telefono_normalizado);
    var otpHash = String(p.otp_hash || '').trim();
    var otpSalt = String(p.otp_salt || '').trim();
    var expiresAtIso = String(p.expires_at_iso || '').trim();
    var maxAttempts = Number(p.max_attempts);
    var channel = String(p.channel || '').trim().toLowerCase();
    var emailHint = String(p.email_hint || p.email || '').trim().toLowerCase();
    var deliveryCode = String(p.otp_delivery_code || '').trim();

    // Validación estricta en Apps Script (no confiar exclusivamente en Vercel)
    if (!telNorm) {
      return jsonOut('validation_error', 'Teléfono normalizado inválido para OTP.');
    }
    if (!/^[a-f0-9]{64}$/i.test(otpHash)) {
      return jsonOut('validation_error', 'Hash OTP inválido.');
    }
    if (!/^[a-f0-9]{32,128}$/i.test(otpSalt)) {
      return jsonOut('validation_error', 'Sal criptográfica OTP inválida.');
    }
    if (!ALLOWED_OTP_CHANNELS[channel]) {
      return jsonOut('validation_error', 'Canal OTP no permitido: ' + channel);
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_OTP_ATTEMPTS) {
      return jsonOut('validation_error', 'Número máximo de intentos OTP fuera de rango (1-' + MAX_OTP_ATTEMPTS + ').');
    }

    var expiresAtMs = new Date(expiresAtIso).getTime();
    var nowMs = Date.now();
    if (isNaN(expiresAtMs) || expiresAtMs <= nowMs || expiresAtMs - nowMs > MAX_OTP_TTL_MS + 30000) {
      return jsonOut('validation_error', 'Duración de vencimiento OTP inválida (máximo 10 minutos).');
    }

    var targetEmail = '';
    var maskedDestination = '***' + telNorm.slice(-4);

    if (channel === 'email') {
      if (!/^\d{6}$/.test(deliveryCode)) {
        return jsonOut('validation_error', 'Código OTP de envío inválido.');
      }
      // Corrección 1: NUNCA usar el correo libre del cliente como destino; exigir vinculación verificada
      var verifiedEmail = resolveVerifiedEmailForPhone(ss, telNorm);
      if (!verifiedEmail) {
        recordAudit(ss, 'OTP_BLOCKED_UNVERIFIED_EMAIL', '***' + telNorm.slice(-4), 'OTP_GUARD', 'Sin correo verificado vinculado');
        return jsonOut(
          'unauthorized',
          'Esta cuenta no tiene un correo verificado vinculado. Verifica tu correo con MAVIKO o utiliza el canal WhatsApp.'
        );
      }
      if (emailHint && emailHint !== verifiedEmail) {
        recordAudit(ss, 'OTP_BLOCKED_EMAIL_MISMATCH', '***' + telNorm.slice(-4), 'OTP_GUARD', 'Correo ingresado no coincide con el verificado');
        return jsonOut(
          'unauthorized',
          'El correo proporcionado no coincide con el correo verificado registrado para este número.'
        );
      }
      targetEmail = verifiedEmail;
      maskedDestination = maskEmailAddress(verifiedEmail);
    } else if (channel === 'assisted') {
      if (!/^\d{6}$/.test(deliveryCode)) {
        return jsonOut('validation_error', 'Código OTP de envío inválido.');
      }
      var adminEmail = String(PropertiesService.getScriptProperties().getProperty('ADMIN_NOTIFY_EMAIL') || '').trim();
      if (!isValidEmailFormat(adminEmail)) {
        return jsonOut('server_error', 'Canal asistido no configurado (ADMIN_NOTIFY_EMAIL).');
      }
      targetEmail = adminEmail;
      maskedDestination = 'Asistencia MAVIKO';
    } else if (channel === 'whatsapp_cloud') {
      // Canal WhatsApp verifica directamente posesión del teléfono destinatario
      maskedDestination = 'WhatsApp ***' + telNorm.slice(-4);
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

    // Invalidar todos los códigos anteriores activos de este teléfono
    var lastRow = otpSheet.getLastRow();
    if (lastRow >= 2) {
      var rows = otpSheet.getRange(2, 1, lastRow - 1, 8).getValues();
      for (var i = 0; i < rows.length; i++) {
        if (normalizePhone(rows[i][0]) === telNorm && String(rows[i][6]).toUpperCase() !== 'TRUE') {
          otpSheet.getRange(i + 2, 7).setValue('TRUE');
        }
      }
    }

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

    if (channel === 'email') {
      MailApp.sendEmail({
        to: targetEmail,
        subject: 'MAVIKO — Tu código de verificación (' + deliveryCode + ')',
        body:
          'Hola,\n\nTu código de verificación de un solo uso para acceder a Mi Cuenta MAVIKO es:\n\n' +
          deliveryCode +
          '\n\nEste código vence en 10 minutos y solo puede utilizarse una vez.\nSi no solicitaste este acceso, ignora este mensaje.\n\nMAVIKO Tienda Oficial'
      });
    } else if (channel === 'assisted') {
      MailApp.sendEmail({
        to: targetEmail,
        subject: 'MAVIKO — Solicitud de OTP asistido (***' + telNorm.slice(-4) + ')',
        body:
          'Un cliente solicitó acceso a Mi Cuenta.\nTeléfono terminación: ***' +
          telNorm.slice(-4) +
          '\nCódigo de un solo uso (válido 10 min): ' +
          deliveryCode
      });
    }

    // Nunca revelar el código OTP en respuestas ni registros
    return jsonOut('success', 'OTP creado.', {
      channel: channel,
      maskedDestination: maskedDestination
    });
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
    var maxAttempts = Math.min(MAX_OTP_ATTEMPTS, Math.max(1, Number(row[5] || MAX_OTP_ATTEMPTS)));

    if (isNaN(expiresAtMs) || Date.now() > expiresAtMs) {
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

    otpSheet.getRange(rowNum, 5).setValue(attempts + 1);
    otpSheet.getRange(rowNum, 7).setValue('TRUE');
    SpreadsheetApp.flush();

    return jsonOut('success', 'OTP verificado.', { verified: true });
  });
}

function handleRevokeSession(p) {
  return withScriptLock(function () {
    var ss = getSpreadsheet();
    var jti = String(p.jti || '').trim();
    var telNorm = normalizePhone(p.telefono_normalizado);
    if (!jti) {
      return jsonOut('validation_error', 'JTI requerido.');
    }

    var sheet = getOrCreateAuxSheet(ss, SHEETS.REVOKED_SESSIONS, REVOKED_SESSIONS_HEADERS);
    if (sheet.getLastRow() >= 2) {
      var existing = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
      for (var i = 0; i < existing.length; i++) {
        if (String(existing[i][0] || '').trim() === jti) {
          return jsonOut('success', 'Sesión ya revocada.', { revoked: true });
        }
      }
    }

    escribirEnPrimeraFilaVacia(sheet, [
      jti,
      telNorm || '',
      String(p.expires_at_iso || ''),
      String(p.revoked_at_iso || nowCaracasIso())
    ]);
    return jsonOut('success', 'Sesión revocada.', { revoked: true });
  });
}

function isSessionJtiRevoked(ss, jti) {
  if (!jti) return false;
  var sheet = ss.getSheetByName(SHEETS.REVOKED_SESSIONS);
  if (!sheet || sheet.getLastRow() < 2) return false;
  var vals = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0] || '').trim() === jti) {
      return true;
    }
  }
  return false;
}

function handleGetAccountSummary(p) {
  var ss = getSpreadsheet();
  var telNorm = normalizePhone(p.telefono_normalizado);
  if (!telNorm) {
    return jsonOut('validation_error', 'Teléfono normalizado inválido.');
  }

  var jti = String(p.session_jti || '').trim();
  if (jti && isSessionJtiRevoked(ss, jti)) {
    return jsonOut('unauthorized', 'Tu sesión fue cerrada o revocada. Inicia sesión nuevamente.');
  }

  var abonosMap = getAbonosSummaryMapByOrder(ss);
  var pedidos = [];
  collectVentasForPhone(ss, telNorm, pedidos, abonosMap);
  collectEncargosForPhone(ss, telNorm, pedidos, abonosMap);
  pedidos.reverse();

  var puntosTotales = getConfirmedPointsBalance(ss, telNorm);
  var cupones = getActiveCouponsForPhone(ss, telNorm);

  return jsonOut('success', 'Resumen de cuenta consultado.', {
    puntosTotales: puntosTotales,
    cupones: cupones,
    pedidos: pedidos
  });
}

function collectVentasForPhone(ss, telNorm, targetArray, abonosMap) {
  var sheet = ss.getSheetByName(SHEETS.VENTAS);
  if (!sheet || sheet.getLastRow() < 2) return;

  var hm = getHeaderMap(sheet);
  var numCols = Math.max(hm.count, 16);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();

  var colCodigo = findColIndex(hm, ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
  var colFecha = findColIndex(hm, ['fecha', 'fecha_hora'], 1);
  var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 3);
  var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo', 'pago'], 4);
  var colAgencia = findColIndex(hm, ['agencia_envio', 'agencia', 'envio'], 6);
  var colTotal = findColIndex(hm, ['total_usd', 'total', 'monto_usd'], 8);
  var colProd = findColIndex(hm, ['productos', 'producto', 'detalle'], 11);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status'], 12);
  var colGuia = findColIndex(hm, ['guia', 'numero_guia', 'tracking'], 13);
  var colPuntos = findColIndex(hm, ['puntos', 'puntos_ganados'], 14);
  var colVendedor = findColIndex(hm, ['vendedor', 'canal', 'origen'], 15);
  var colAbonado = findColIndex(hm, ['abonado_usd', 'total_abonado_usd', 'abonado'], -1);
  var colSaldo = findColIndex(hm, ['saldo_pendiente_usd', 'saldo_pendiente', 'saldo'], -1);
  var colFechaLim = findColIndex(hm, ['fecha_limite', 'fecha_vencimiento_pago', 'limite_pago'], -1);

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[colTel]) !== telNorm) continue;

    var codigo = String(r[colCodigo] || '').trim();
    var codigoUp = codigo.toUpperCase();
    var estado = String(r[colEstado] || 'Pendiente de pago');
    var totalNum = roundMoney2(parseMoney(r[colTotal]));
    var esConfirmado =
      estado === 'Pago confirmado' ||
      estado === 'En preparación' ||
      estado === 'Enviado' ||
      estado === 'Entregado' ||
      estado.indexOf('Pago confirmado') === 0;

    var abInfo = abonosMap && codigoUp ? abonosMap[codigoUp] : null;
    var abonadoSheet = colAbonado !== -1 && r[colAbonado] !== '' && r[colAbonado] !== null ? roundMoney2(parseMoney(r[colAbonado])) : null;
    var saldoSheet = colSaldo !== -1 && r[colSaldo] !== '' && r[colSaldo] !== null ? roundMoney2(parseMoney(r[colSaldo])) : null;
    var fechaLimite = colFechaLim !== -1 ? formatYmdMaybe(r[colFechaLim]) : '';

    var tieneAbonos = Boolean(
      (abInfo && abInfo.count > 0) ||
        estado === 'Pago parcial' ||
        (abonadoSheet !== null && abonadoSheet > 0) ||
        (saldoSheet !== null && saldoSheet > 0)
    );

    var abonadoNum = 0;
    var saldoNum = 0;
    if (tieneAbonos) {
      var ledgerSum = abInfo ? roundMoney2(abInfo.totalAbonadoUSD) : 0;
      abonadoNum = abonadoSheet !== null ? Math.max(ledgerSum, abonadoSheet) : ledgerSum;
      if (esConfirmado && abonadoNum < totalNum) {
        abonadoNum = totalNum;
      }
      saldoNum = esConfirmado
        ? 0
        : roundMoney2(Math.max(0, totalNum - abonadoNum));
    }

    var abonosPublicos = [];
    if (abInfo && abInfo.historial && abInfo.historial.length > 0) {
      for (var k = 0; k < abInfo.historial.length; k++) {
        var ab = abInfo.historial[k];
        abonosPublicos.push({
          fecha: ab.fecha,
          metodoPago: ab.metodoPago,
          montoUSD: roundMoney2(ab.montoUSD).toFixed(2)
        });
      }
    }

    var vendedorTxt = colVendedor < r.length ? String(r[colVendedor] || '').trim() : '';
    var item = {
      tipo: vendedorTxt && vendedorTxt.toUpperCase() !== 'WEB_VERIFICADA' ? 'Venta Directa' : 'Compra',
      codigo: codigo,
      fecha: formatDateDisplayMaybe(r[colFecha]),
      productos: String(r[colProd] || ''),
      totalUSD: totalNum.toFixed(2),
      agencia: String(r[colAgencia] || ''),
      metodoPago: String(r[colMetodo] || ''),
      estado: estado,
      guia: String(r[colGuia] || 'Pendiente') || 'Pendiente',
      puntos: esConfirmado ? Math.max(0, parseInt(r[colPuntos] || 0, 10) || 0) : 0
    };

    if (tieneAbonos) {
      item.tieneAbonos = true;
      item.abonadoUSD = abonadoNum.toFixed(2);
      item.saldoPendienteUSD = saldoNum.toFixed(2);
      if (fechaLimite) item.fechaLimite = fechaLimite;
      if (abonosPublicos.length > 0) item.abonos = abonosPublicos;
    }

    targetArray.push(item);
  }
}

function collectEncargosForPhone(ss, telNorm, targetArray, abonosMap) {
  var sheet = ss.getSheetByName(SHEETS.ENCARGOS);
  if (!sheet || sheet.getLastRow() < 2) return;

  var hm = getHeaderMap(sheet);
  var numCols = Math.max(hm.count, 12);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();

  var colFecha = findColIndex(hm, ['fecha', 'fecha_hora'], 0);
  var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 2);
  var colProd = findColIndex(hm, ['producto', 'productos', 'articulos', 'detalle'], 3);
  var colTotal = findColIndex(hm, ['total_encargo_usd', 'total_usd', 'total'], 6);
  var colAbonoIni = findColIndex(hm, ['abono_inicial_usd', 'abono_usd', 'abonado_usd'], 7);
  var colSaldo = findColIndex(hm, ['saldo_pendiente', 'saldo_pendiente_usd', 'saldo'], 8);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status'], 9);
  var colCodigo = findColIndex(hm, ['codigo_pedido', 'id_encargo', 'codigo'], 12);
  var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo'], 13);
  var colAgencia = findColIndex(hm, ['agencia_envio', 'agencia'], 15);
  var colGuia = findColIndex(hm, ['guia', 'numero_guia', 'tracking'], 17);

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[colTel]) !== telNorm) continue;

    var codigo = colCodigo < r.length ? String(r[colCodigo] || '').trim() : '';
    var codigoUp = codigo.toUpperCase();
    var estado = String(r[colEstado] || 'Pendiente de pago');
    var totalNum = roundMoney2(parseMoney(r[colTotal]));
    var abInfo = abonosMap && codigoUp ? abonosMap[codigoUp] : null;
    var esConfirmado =
      estado === 'Pago confirmado' ||
      estado === 'En preparación' ||
      estado === 'Enviado' ||
      estado === 'Entregado' ||
      estado.indexOf('Pago confirmado') === 0;

    var item = {
      tipo: 'Encargo',
      codigo: codigo,
      fecha: String(r[colFecha] || ''),
      productos: String(r[colProd] || ''),
      totalUSD: totalNum.toFixed(2),
      agencia: colAgencia < r.length ? String(r[colAgencia] || '') : '',
      metodoPago: colMetodo < r.length ? String(r[colMetodo] || '') : '',
      estado: estado,
      guia: colGuia < r.length && r[colGuia] ? String(r[colGuia]) : 'Pendiente',
      puntos: 0
    };

    var saldoSheet = colSaldo < r.length ? roundMoney2(parseMoney(r[colSaldo])) : 0;
    var abonoSheet = colAbonoIni < r.length ? roundMoney2(parseMoney(r[colAbonoIni])) : 0;
    var tieneAbonosEnc = Boolean((abInfo && abInfo.count > 0) || estado === 'Pago parcial' || (saldoSheet > 0 && totalNum > 0));
    if (tieneAbonosEnc) {
      var ledgerSum = abInfo ? roundMoney2(abInfo.totalAbonadoUSD) : 0;
      var abonadoNum = esConfirmado ? totalNum : Math.max(ledgerSum, estado === 'Pago parcial' ? abonoSheet : ledgerSum);
      var saldoNum = esConfirmado ? 0 : roundMoney2(Math.max(0, totalNum - abonadoNum));
      item.tieneAbonos = true;
      item.abonadoUSD = abonadoNum.toFixed(2);
      item.saldoPendienteUSD = saldoNum.toFixed(2);
      if (abInfo && abInfo.historial && abInfo.historial.length > 0) {
        item.abonos = abInfo.historial.map(function (ab) {
          return {
            fecha: ab.fecha,
            metodoPago: ab.metodoPago,
            montoUSD: roundMoney2(ab.montoUSD).toFixed(2)
          };
        });
      }
    }

    targetArray.push(item);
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
        return false;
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

function getCouponColumns(sheet) {
  var hm = getHeaderMap(sheet);
  return {
    hm: hm,
    colCod: findColIndex(hm, ['codigo', 'codigo_cupon', 'cupon'], 1),
    colTel: findColIndex(hm, ['telefono', 'cliente_telefono', 'whatsapp', 'telefono_norm'], 2),
    colDesc: findColIndex(hm, ['descuento_usd', 'descuento', 'monto_descuento'], 4),
    colMin: findColIndex(hm, ['compra_minima', 'min_compra_usd', 'minimo'], 5),
    colVence: findColIndex(hm, ['fecha_vencimiento', 'vence', 'expira'], 6),
    colEstado: findColIndex(hm, ['estado', 'estatus', 'status'], 7),
    colPedido: findColIndex(hm, ['codigo_pedido', 'pedido_redencion', 'pedido'], 8),
    colFechaRed: findColIndex(hm, ['fecha_redencion', 'redimido_en'], 9)
  };
}

function inspectCoupon(ss, codigo, telNorm, subtotalUSD, recoveryOrderCode) {
  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  if (!sheet || sheet.getLastRow() < 2) {
    return { ok: false, message: 'Cupón no encontrado.' };
  }

  var cols = getCouponColumns(sheet);
  var numCols = Math.max(cols.hm.count, cols.colPedido + 1, 8);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();
  var hoy = todayCaracasYmd();

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r[cols.colCod] || '').trim().toUpperCase() !== codigo) continue;

    if (String(r[cols.colTel] || '').trim() !== '') {
      if (normalizePhone(r[cols.colTel]) !== telNorm) {
        return { ok: false, message: 'Este cupón pertenece a otro cliente.' };
      }
    }

    var estadoRaw = String(r[cols.colEstado] || '').trim();
    var estadoUp = estadoRaw.toUpperCase();
    var reservedForOrder =
      cols.colPedido !== -1 && cols.colPedido < r.length
        ? String(r[cols.colPedido] || '').trim().toUpperCase()
        : '';

    var isSameRecoveryReservation =
      estadoUp === 'RESERVADO' && Boolean(recoveryOrderCode) && reservedForOrder === recoveryOrderCode;

    if (estadoUp !== 'DISPONIBLE' && !isSameRecoveryReservation) {
      return { ok: false, message: 'Este cupón ya fue ' + estadoRaw.toLowerCase() + ' o no está disponible.' };
    }

    var vence = formatYmdMaybe(r[cols.colVence]);
    if (vence && vence < hoy) {
      sheet.getRange(i + 2, cols.colEstado + 1).setValue('Vencido');
      SpreadsheetApp.flush();
      return { ok: false, message: 'Este cupón ha vencido.' };
    }

    var desc = parseMoney(r[cols.colDesc]);
    var minCompra = parseMoney(r[cols.colMin]);
    if (subtotalUSD > 0 && subtotalUSD < minCompra) {
      return {
        ok: false,
        message: 'Este cupón requiere una compra mínima de $' + minCompra.toFixed(2) + ' USD.'
      };
    }

    return {
      ok: true,
      alreadyReservedForOrder: isSameRecoveryReservation,
      rowNumber: i + 2,
      colEstado: cols.colEstado,
      colPedido: cols.colPedido,
      colFechaRed: cols.colFechaRed,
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
  var check = inspectCoupon(ss, codigo, telNorm, subtotalUSD, codigoPedido);
  if (!check.ok) return check;
  if (check.alreadyReservedForOrder) {
    return { ok: true, coupon: check.coupon, alreadyReservedForOrder: true };
  }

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
  var cols = getCouponColumns(sheet);
  var numCols = Math.max(cols.hm.count, cols.colPedido + 1);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();

  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][cols.colPedido] || '').trim().toUpperCase() === codigoPedido) {
      sheet.getRange(i + 2, cols.colEstado + 1).setValue(newState);
      if (newState === 'Utilizado' && cols.colFechaRed !== -1) {
        sheet.getRange(i + 2, cols.colFechaRed + 1).setValue(nowCaracasIso());
      }
      if (newState === 'Disponible') {
        sheet.getRange(i + 2, cols.colPedido + 1).setValue('');
      }
      SpreadsheetApp.flush();
      return;
    }
  }
}

function getActiveCouponsForPhone(ss, telNorm) {
  var sheet = ss.getSheetByName(SHEETS.CUPONES);
  if (!sheet || sheet.getLastRow() < 2) return [];
  var cols = getCouponColumns(sheet);
  var numCols = Math.max(cols.hm.count, 8);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();
  var hoy = todayCaracasYmd();
  var out = [];

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[cols.colTel]) !== telNorm) continue;
    if (String(r[cols.colEstado] || '').trim().toUpperCase() !== 'DISPONIBLE') continue;
    var vence = formatYmdMaybe(r[cols.colVence]);
    if (vence && vence < hoy) continue;

    out.push({
      codigo: String(r[cols.colCod] || '').trim().toUpperCase(),
      descuentoUSD: parseMoney(r[cols.colDesc]),
      minCompraUSD: parseMoney(r[cols.colMin]),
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

// ======================== VENTAS DIRECTAS Y ABONOS (ABONOS_PAGOS) ========================

var MAVIKO_RECEIPTS_FOLDER_NAME = 'MAVIKO_Recibos';
var MAVIKO_LOGO_DATA_URI =
  'data:image/png;base64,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';

function ensureRegistroVentasAbonoColumns(sheetVentas) {
  var hm = getHeaderMap(sheetVentas);
  var colAbonado = findColIndex(hm, ['abonado_usd', 'total_abonado_usd', 'abonado'], -1);
  var colSaldo = findColIndex(hm, ['saldo_pendiente_usd', 'saldo_pendiente', 'saldo'], -1);
  var colFechaLim = findColIndex(hm, ['fecha_limite', 'fecha_vencimiento_pago', 'limite_pago'], -1);
  var colReciboPdf = findColIndex(hm, ['recibo_pdf', 'comprobante_pdf', 'factura_pdf', 'pdf_url'], -1);
  var colNotas = findColIndex(hm, ['notas_venta', 'notas_directa', 'observaciones_venta'], -1);
  var colQHeader = hm.headers && hm.headers.length > 16 ? normalizeHeader(hm.headers[16]) : '';
  var colQIsComision = colQHeader === 'comision_usd' || colQHeader === 'comision';

  var nextCol = Math.max(17, sheetVentas.getLastColumn());
  if (colAbonado === -1) {
    sheetVentas.getRange(1, nextCol + 1).setValue('Abonado_USD');
    colAbonado = nextCol;
    nextCol++;
  }
  if (colSaldo === -1) {
    sheetVentas.getRange(1, nextCol + 1).setValue('Saldo_Pendiente_USD');
    colSaldo = nextCol;
    nextCol++;
  }
  if (colFechaLim === -1) {
    sheetVentas.getRange(1, nextCol + 1).setValue('Fecha_Limite');
    colFechaLim = nextCol;
    nextCol++;
  }
  if (colReciboPdf === -1) {
    sheetVentas.getRange(1, nextCol + 1).setValue('Recibo_PDF');
    colReciboPdf = nextCol;
    nextCol++;
  }
  if (colQIsComision && colNotas === -1) {
    sheetVentas.getRange(1, nextCol + 1).setValue('Notas_Venta');
    colNotas = nextCol;
    nextCol++;
  }
  return {
    colAbonado: colAbonado,
    colSaldo: colSaldo,
    colFechaLimite: colFechaLim,
    colReciboPdf: colReciboPdf,
    colNotas: colNotas,
    colQIsComision: colQIsComision
  };
}

function getAbonosSummaryMapByOrder(ss) {
  var map = {};
  var sheet = ss.getSheetByName(SHEETS.ABONOS);
  if (!sheet || sheet.getLastRow() < 2) return map;

  var hm = getHeaderMap(sheet);
  var numCols = Math.max(hm.count, 12);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();

  var colId = findColIndex(hm, ['id_abono', 'id'], 0);
  var colVenta = findColIndex(hm, ['id_venta', 'codigo_pedido', 'codigo'], 1);
  var colFecha = findColIndex(hm, ['fecha', 'fecha_hora'], 2);
  var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo'], 5);
  var colMontoUsd = findColIndex(hm, ['monto_usd', 'abono_usd', 'monto'], 6);
  var colMontoBs = findColIndex(hm, ['monto_bs', 'bs'], 7);
  var colTasa = findColIndex(hm, ['tasa_bcv', 'tasa'], 8);
  var colRef = findColIndex(hm, ['referencia', 'ref'], 9);
  var colRecibido = findColIndex(hm, ['recibido_por', 'operador'], 10);
  var colNota = findColIndex(hm, ['nota', 'notas', 'observacion'], 11);

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var cod = String(r[colVenta] || '').trim().toUpperCase();
    if (!cod) continue;
    var monto = roundMoney2(parseMoney(r[colMontoUsd]));
    if (!map[cod]) {
      map[cod] = { totalAbonadoUSD: 0, count: 0, historial: [] };
    }
    map[cod].totalAbonadoUSD = roundMoney2(map[cod].totalAbonadoUSD + monto);
    map[cod].count += 1;
    map[cod].historial.push({
      idAbono: String(r[colId] || '').trim(),
      fecha: formatDateDisplayMaybe(r[colFecha]),
      metodoPago: String(r[colMetodo] || '').trim(),
      montoUSD: monto,
      montoBS: roundMoney2(parseMoney(r[colMontoBs])),
      tasaBCV: roundMoney2(parseMoney(r[colTasa])),
      referencia: String(r[colRef] || '').trim(),
      recibidoPor: String(r[colRecibido] || '').trim(),
      nota: String(r[colNota] || '').trim()
    });
  }
  return map;
}

function getAbonosForOrder(ss, codigoPedido) {
  var codUp = String(codigoPedido || '').trim().toUpperCase();
  var map = getAbonosSummaryMapByOrder(ss);
  return map[codUp] || { totalAbonadoUSD: 0, count: 0, historial: [] };
}

function generateShortHexToken(seed) {
  var raw = String(seed || '') + ':' + Date.now() + ':' + Math.random();
  return sha256Hex(raw).slice(0, 6).toUpperCase();
}

function generateDirectSaleCode(ss) {
  var year = todayCaracasYmd().slice(0, 4) || '2026';
  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  var colCodV = 0;
  if (sheetV && sheetV.getLastRow() >= 1) {
    colCodV = findColIndex(getHeaderMap(sheetV), ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
  }
  for (var attempt = 0; attempt < 10; attempt++) {
    var code = 'MVK-DIR-' + year + '-' + generateShortHexToken('DIR-' + attempt);
    if (!sheetV || !orderRowExistsInSheet(sheetV, colCodV, code)) {
      return code;
    }
  }
  return 'MVK-DIR-' + year + '-' + String(Date.now()).slice(-8);
}

function generateAbonoCode(ss) {
  var year = todayCaracasYmd().slice(0, 4) || '2026';
  return 'ABN-' + year + '-' + generateShortHexToken('ABN');
}

function _computeOrderPaidAndBalance(ss, codigoPedido, matches) {
  var totalUSD = 0;
  var sheetAbonadoMax = 0;
  for (var i = 0; i < matches.length; i++) {
    totalUSD = roundMoney2(totalUSD + Number(matches[i].totalUSD || 0));
    if (matches[i].abonadoUSD !== null && matches[i].abonadoUSD !== undefined) {
      sheetAbonadoMax = roundMoney2(sheetAbonadoMax + Number(matches[i].abonadoUSD || 0));
    }
  }
  var abInfo = getAbonosForOrder(ss, codigoPedido);
  var abonadoUSD = roundMoney2(Math.max(abInfo.totalAbonadoUSD, sheetAbonadoMax));
  var saldoPendienteUSD = roundMoney2(Math.max(0, totalUSD - abonadoUSD));
  return {
    totalUSD: totalUSD,
    abonadoUSD: abonadoUSD,
    saldoPendienteUSD: saldoPendienteUSD,
    abInfo: abInfo
  };
}

// ======================== MATRIZ DE TRANSICIONES Y OPERACIONES ADMIN (CORR 3 & 5) ========================

function findAllOrderRowsAcrossSheets(ss, codigoPedido) {
  var results = [];

  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  if (sheetV && sheetV.getLastRow() >= 2) {
    var hmV = getHeaderMap(sheetV);
    var numColsV = Math.max(hmV.count, 16);
    var colCodV = findColIndex(hmV, ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
    var colFechaV = findColIndex(hmV, ['fecha', 'fecha_hora'], 1);
    var colCliV = findColIndex(hmV, ['cliente', 'nombre'], 2);
    var colTelV = findColIndex(hmV, ['telefono', 'whatsapp', 'tel'], 3);
    var colMetV = findColIndex(hmV, ['metodo_pago', 'metodo', 'pago'], 4);
    var colRefV = findColIndex(hmV, ['referencia', 'ref', 'referencia_pago'], 5);
    var colAgV = findColIndex(hmV, ['agencia_envio', 'agencia', 'envio'], 6);
    var colDirV = findColIndex(hmV, ['direccion', 'destino'], 7);
    var colTotV = findColIndex(hmV, ['total_usd', 'total', 'monto_usd'], 8);
    var colTotBsV = findColIndex(hmV, ['total_bs', 'monto_bs', 'bs'], 9);
    var colTasaV = findColIndex(hmV, ['tasa_bcv', 'tasa'], 10);
    var colProdV = findColIndex(hmV, ['productos', 'producto', 'detalle'], 11);
    var colEstV = findColIndex(hmV, ['estado', 'estatus', 'status'], 12);
    var colGuiV = findColIndex(hmV, ['guia', 'numero_guia', 'tracking'], 13);
    var colPtsV = findColIndex(hmV, ['puntos', 'puntos_ganados'], 14);
    var colVendV = findColIndex(hmV, ['vendedor', 'vendedor_id', 'canal'], 15);
    var colAbonV = findColIndex(hmV, ['abonado_usd', 'total_abonado_usd', 'abonado'], -1);
    var colSaldV = findColIndex(hmV, ['saldo_pendiente_usd', 'saldo_pendiente', 'saldo'], -1);
    var colLimV = findColIndex(hmV, ['fecha_limite', 'fecha_vencimiento_pago', 'limite_pago'], -1);
    var colPdfV = findColIndex(hmV, ['recibo_pdf', 'comprobante_pdf', 'factura_pdf', 'pdf_url'], -1);
    var colNotaV = findColIndex(hmV, ['notas_venta', 'notas_directa', 'observaciones_venta', 'nota_venta'], -1);
    if (colNotaV === -1) {
      var qHdrV = hmV.headers && hmV.headers.length > 16 ? normalizeHeader(hmV.headers[16]) : '';
      if (qHdrV !== 'comision_usd' && qHdrV !== 'comision') {
        colNotaV = findColIndex(hmV, ['cupon_notas', 'notas', 'nota'], -1);
      }
    }

    var rowsV = sheetV.getRange(2, 1, sheetV.getLastRow() - 1, numColsV).getValues();
    for (var i = 0; i < rowsV.length; i++) {
      if (String(rowsV[i][colCodV] || '').trim().toUpperCase() === codigoPedido) {
        var rawAbon = colAbonV !== -1 && colAbonV < rowsV[i].length ? rowsV[i][colAbonV] : '';
        var rawSald = colSaldV !== -1 && colSaldV < rowsV[i].length ? rowsV[i][colSaldV] : '';
        results.push({
          sheet: sheetV,
          sheetName: SHEETS.VENTAS,
          rowNumber: i + 2,
          fecha: formatDateDisplayMaybe(rowsV[i][colFechaV]),
          cliente: String(rowsV[i][colCliV] || ''),
          telefono: String(rowsV[i][colTelV] || ''),
          metodoPago: String(rowsV[i][colMetV] || ''),
          agencia: String(rowsV[i][colAgV] || ''),
          direccion: String(rowsV[i][colDirV] || ''),
          vendedor: colVendV < rowsV[i].length ? String(rowsV[i][colVendV] || '') : '',
          nota: colNotaV !== -1 && colNotaV < rowsV[i].length ? String(rowsV[i][colNotaV] || '').trim() : '',
          productos: String(rowsV[i][colProdV] || ''),
          referencia: String(rowsV[i][colRefV] || ''),
          totalUSD: parseMoney(rowsV[i][colTotV]),
          totalBS: roundMoney2(parseMoney(rowsV[i][colTotBsV])),
          tasaBCV: roundMoney2(parseMoney(rowsV[i][colTasaV])),
          puntos: Math.max(0, parseInt(rowsV[i][colPtsV] || 0, 10) || 0),
          abonadoUSD: rawAbon !== '' && rawAbon !== null ? roundMoney2(parseMoney(rawAbon)) : null,
          saldoPendienteUSD: rawSald !== '' && rawSald !== null ? roundMoney2(parseMoney(rawSald)) : null,
          fechaLimite: colLimV !== -1 && colLimV < rowsV[i].length ? formatYmdMaybe(rowsV[i][colLimV]) : '',
          reciboPdfUrl: colPdfV !== -1 && colPdfV < rowsV[i].length ? String(rowsV[i][colPdfV] || '').trim() : '',
          estado: String(rowsV[i][colEstV] || 'Pendiente de pago').trim(),
          colCliente: colCliV,
          colTelefono: colTelV,
          colAgencia: colAgV,
          colDireccion: colDirV,
          colVendedor: colVendV,
          colNota: colNotaV,
          colTotal: colTotV,
          colTotalBS: colTotBsV,
          colTasa: colTasaV,
          colProductos: colProdV,
          colEstado: colEstV,
          colRef: colRefV,
          colMetodo: colMetV,
          colGuia: colGuiV,
          colPuntos: colPtsV,
          colAbonado: colAbonV,
          colSaldo: colSaldV,
          colFechaLimite: colLimV,
          colReciboPdf: colPdfV
        });
      }
    }
  }

  var sheetE = ss.getSheetByName(SHEETS.ENCARGOS);
  if (sheetE && sheetE.getLastRow() >= 2) {
    var hmE = getHeaderMap(sheetE);
    var numColsE = Math.max(hmE.count, 18);
    var colCliE = findColIndex(hmE, ['cliente', 'nombre'], 1);
    var colTelE = findColIndex(hmE, ['telefono', 'whatsapp', 'tel'], 2);
    var colProdE = findColIndex(hmE, ['producto', 'productos', 'articulos', 'detalle'], 3);
    var colTotE = findColIndex(hmE, ['total_encargo_usd', 'total_usd', 'total'], 6);
    var colAbonE = findColIndex(hmE, ['abono_inicial_usd', 'abono_usd', 'abonado_usd'], 7);
    var colSaldE = findColIndex(hmE, ['saldo_pendiente', 'saldo_pendiente_usd', 'saldo'], 8);
    var colEstE = findColIndex(hmE, ['estado', 'estatus', 'status'], 9);
    var colCodE = findColIndex(hmE, ['codigo_pedido', 'id_encargo', 'codigo'], 12);
    var colMetE = findColIndex(hmE, ['metodo_pago', 'metodo'], 13);
    var colRefE = findColIndex(hmE, ['referencia', 'ref'], 14);
    var colGuiE = findColIndex(hmE, ['guia', 'numero_guia', 'tracking'], 17);

    var rowsE = sheetE.getRange(2, 1, sheetE.getLastRow() - 1, numColsE).getValues();
    for (var j = 0; j < rowsE.length; j++) {
      if (String(rowsE[j][colCodE] || '').trim().toUpperCase() === codigoPedido) {
        var estE = String(rowsE[j][colEstE] || 'Pendiente de pago').trim();
        var abonValE = estE === 'Pago parcial' || estE === 'Pago confirmado' ? roundMoney2(parseMoney(rowsE[j][colAbonE])) : null;
        results.push({
          sheet: sheetE,
          sheetName: SHEETS.ENCARGOS,
          rowNumber: j + 2,
          cliente: String(rowsE[j][colCliE] || ''),
          telefono: String(rowsE[j][colTelE] || ''),
          productos: String(rowsE[j][colProdE] || ''),
          referencia: colRefE < rowsE[j].length ? String(rowsE[j][colRefE] || '') : '',
          totalUSD: parseMoney(rowsE[j][colTotE]),
          abonadoUSD: abonValE,
          saldoPendienteUSD: roundMoney2(parseMoney(rowsE[j][colSaldE])),
          fechaLimite: '',
          estado: estE,
          colEstado: colEstE,
          colRef: colRefE,
          colMetodo: colMetE,
          colGuia: colGuiE,
          colPuntos: -1,
          colAbonado: colAbonE,
          colSaldo: colSaldE,
          colFechaLimite: -1
        });
      }
    }
  }

  return results;
}

function findOrderAcrossSheets(ss, codigoPedido) {
  var all = findAllOrderRowsAcrossSheets(ss, codigoPedido);
  return all.length > 0 ? all[0] : null;
}

/**
 * Corrección 5: Evalúa si una transición de estado está permitida por la matriz oficial.
 */
function validateStateTransition(currentState, targetState, opts) {
  var current = String(currentState || '').trim();
  var target = String(targetState || '').trim();
  var options = opts || {};

  if (ORDER_STATES.indexOf(target) === -1) {
    return { allowed: false, message: 'Estado destino inválido: ' + target };
  }

  if (current === target) {
    if (options.allowIdempotentSame) {
      return { allowed: true, idempotent: true };
    }
    return { allowed: false, message: 'El pedido ya se encuentra en estado "' + current + '".' };
  }

  // Excepción auditada: Enviado -> En preparación solo con exceptional_override y motivo
  if (current === 'Enviado' && target === 'En preparación') {
    if (options.exceptionalOverride && String(options.motivo || '').trim()) {
      return { allowed: true, exceptional: true };
    }
    return {
      allowed: false,
      message: 'Un pedido "Enviado" no puede regresar a "En preparación" sin autorización excepcional y motivo.'
    };
  }

  var allowedList = ALLOWED_STATE_TRANSITIONS[current];
  if (!allowedList) {
    // Estados heredados desconocidos: solo permitir transición si es a Cancelado o Pago en revisión
    return {
      allowed: false,
      message: 'Estado actual no reconocido en la matriz de transiciones: "' + current + '".'
    };
  }

  if (allowedList.indexOf(target) === -1) {
    return {
      allowed: false,
      message: 'Transición de estado no permitida: "' + current + '" -> "' + target + '".'
    };
  }

  return { allowed: true };
}

// --- Controladores públicos con bloqueo ÚNICO (Corrección 3) ---

function handleAdminConfirmPayment(p) {
  return withScriptLock(function () {
    return _confirmPaymentUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminUpdateStatus(p) {
  return withScriptLock(function () {
    return _updateStatusUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminCancelOrRefund(p, targetState) {
  return withScriptLock(function () {
    return _cancelOrRefundUnlocked(getSpreadsheet(), p, targetState);
  });
}

function handleAdminAdjustPoints(p) {
  return withScriptLock(function () {
    return _adjustPointsUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminManageCoupon(p) {
  return withScriptLock(function () {
    return _manageCouponUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminVerifyAccountEmail(p) {
  return withScriptLock(function () {
    return _verifyAccountEmailUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminCreateDirectSale(p) {
  return withScriptLock(function () {
    return _createDirectSaleUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminRegisterInstallment(p) {
  return withScriptLock(function () {
    return _registerInstallmentUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminAddItemsToOrder(p) {
  return withScriptLock(function () {
    return _addItemsToOpenOrderUnlocked(getSpreadsheet(), p);
  });
}

function handleAdminEditOrder(p) {
  return withScriptLock(function () {
    return _editOrderUnlocked(getSpreadsheet(), p);
  });
}

// --- Funciones internas de negocio SIN bloqueo anidado ---

function _confirmPaymentUnlocked(ss, p) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  var operador = String(p.operador || 'ADMIN');
  var motivo = String(p.motivo || '').trim();

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) {
    return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
  }
  var primary = matches[0];
  var estadoAnterior = primary.estado;

  // Corrección 5: Solo permite confirmar desde Pendiente/Reportado/En revisión/Pago parcial (o idempotente si ya está en Pago confirmado)
  var check = validateStateTransition(estadoAnterior, 'Pago confirmado', {
    allowIdempotentSame: true
  });
  if (!check.allowed) {
    return jsonOut('validation_error', check.message);
  }

  // Protección de abonos: no confirmar manualmente un pedido en "Pago parcial" si aún tiene saldo pendiente
  if (estadoAnterior === 'Pago parcial' && !p._fromInstallmentCompletion) {
    var balCheck = _computeOrderPaidAndBalance(ss, codigo, matches);
    if (balCheck.saldoPendienteUSD > 0.01) {
      return jsonOut(
        'validation_error',
        'El pedido ' +
          codigo +
          ' está en Pago parcial con saldo pendiente de $' +
          balCheck.saldoPendienteUSD.toFixed(2) +
          ' USD. Usa "MAVIKO Admin -> Registrar abono" para liquidar el saldo restante antes de confirmar el pago.'
      );
    }
  }

  var totalCombinadoUSD = 0;
  for (var i = 0; i < matches.length; i++) {
    var m = matches[i];
    totalCombinadoUSD += Number(m.totalUSD || 0);
    if (m.colEstado !== -1) {
      m.sheet.getRange(m.rowNumber, m.colEstado + 1).setValue('Pago confirmado');
    }
    if (p.referencia_verificada && m.colRef !== -1) {
      m.sheet.getRange(m.rowNumber, m.colRef + 1).setValue(sanitizeCell(p.referencia_verificada));
    }
    // Si la fila ya lleva seguimiento de saldo pendiente, cerrarlo en 0 al confirmar pago total
    if (m.colSaldo !== -1 && m.saldoPendienteUSD !== null && m.saldoPendienteUSD > 0) {
      m.sheet.getRange(m.rowNumber, m.colSaldo + 1).setValue(0);
      if (m.colAbonado !== -1) {
        m.sheet.getRange(m.rowNumber, m.colAbonado + 1).setValue(roundMoney2(m.totalUSD));
      }
    }
  }

  var telNorm = normalizePhone(primary.telefono);
  var puntosCalculados = Math.max(0, Math.floor(totalCombinadoUSD));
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

  for (var j = 0; j < matches.length; j++) {
    if (matches[j].colPuntos !== -1) {
      matches[j].sheet.getRange(matches[j].rowNumber, matches[j].colPuntos + 1).setValue(puntosCalculados);
    }
  }

  finalizeCouponForOrder(ss, codigo, 'Utilizado');
  _confirmInventoryReservationUnlocked(ss, codigo);
  SpreadsheetApp.flush();

  // Generar y archivar automáticamente el Recibo / Nota de Entrega en PDF en Google Drive (sin bloquear la confirmación si Drive no está disponible)
  var reciboPdfUrl = '';
  try {
    var pdfRes = _generateAndSaveReceiptPdfUnlocked(ss, codigo, { operador: operador, saveToDrive: true });
    if (pdfRes && pdfRes.ok && pdfRes.pdfUrl) {
      reciboPdfUrl = pdfRes.pdfUrl;
    }
  } catch (pdfErr) {
    Logger.log('Auto-receipt PDF warning for ' + codigo + ': ' + pdfErr.message);
  }

  recordAudit(
    ss,
    'ADMIN_CONFIRM_PAYMENT',
    codigo,
    operador,
    estadoAnterior +
      ' -> Pago confirmado | Puntos acreditados: ' +
      (credited ? puntosCalculados : 0) +
      (reciboPdfUrl ? ' | Recibo PDF archivado' : '') +
      (motivo ? ' | Motivo: ' + motivo : '')
  );

  return jsonOut('success', 'Pago confirmado correctamente.', {
    codigo_pedido: codigo,
    estado_anterior: estadoAnterior,
    estado: 'Pago confirmado',
    puntosAcreditados: credited ? puntosCalculados : 0,
    yaEstabaAcreditado: !credited && puntosCalculados > 0,
    reciboPdfUrl: reciboPdfUrl
  });
}

function _createDirectSaleUnlocked(ss, p) {
  var sheetVentas = getSheetStrict(ss, SHEETS.VENTAS);
  var operador = sanitizeCell(p.operador || 'SHEETS_ADMIN');
  var requestId = String(p.request_id || '').trim();
  if (requestId) {
    var existingIdem = findIdempotencyRecord(ss, requestId);
    if (existingIdem && existingIdem.processStatus === 'COMPLETED' && existingIdem.codigoPedido) {
      var prevMatches = findAllOrderRowsAcrossSheets(ss, existingIdem.codigoPedido);
      if (prevMatches.length > 0) {
        var pm = prevMatches[0];
        var pBal = _computeOrderPaidAndBalance(ss, existingIdem.codigoPedido, prevMatches);
        return jsonOut('success', 'Venta directa ya registrada previamente (' + existingIdem.codigoPedido + ').', {
          codigo_pedido: existingIdem.codigoPedido,
          idempotentReplay: true,
          fecha: pm.fecha || '',
          cliente: pm.cliente || '',
          telefonoDisplay: pm.telefono || '',
          productos: pm.productos || '',
          totalUSD: pBal.totalUSD,
          abonadoUSD: pBal.abonadoUSD,
          saldoPendienteUSD: pBal.saldoPendienteUSD,
          fechaLimite: pm.fechaLimite || '',
          estado: pm.estado,
          pagadoCompleto: pBal.saldoPendienteUSD <= 0.009 || pm.estado === 'Pago confirmado',
          stockReservado: 0,
          puntosAcreditados: pm.puntos || 0,
          reciboPdfUrl: pm.reciboPdfUrl || ''
        });
      }
    }
  }

  var cliente = sanitizeCell(String(p.cliente || '').trim());
  if (cliente.length < 2) {
    return jsonOut('validation_error', 'Ingresa el nombre del cliente (mínimo 2 caracteres).');
  }

  var rawTel = String(p.telefono || '').trim();
  var telNorm = rawTel ? normalizePhone(rawTel) : '';
  if (rawTel && !telNorm) {
    return jsonOut('validation_error', 'El WhatsApp del cliente no es válido (Ej: 04121234567).');
  }
  var telDisplay = telNorm ? formatPhoneForSheet(telNorm) : '';

  var rawItems = Array.isArray(p.items) ? p.items : [];
  if (rawItems.length === 0 || rawItems.length > 30) {
    return jsonOut('validation_error', 'Agrega entre 1 y 30 artículos a la venta directa.');
  }

  // Mapa opcional de Catalogo_Web para enriquecer precios/nombres si se omite alguno
  var catalogById = {};
  var catSheet = ss.getSheetByName(SHEETS.CATALOGO);
  if (catSheet && catSheet.getLastRow() >= 2) {
    var hmC = getHeaderMap(catSheet);
    var colCId = findColIndex(hmC, ['id', 'sku', 'codigo'], 0);
    var colCNom = findColIndex(hmC, ['nombre', 'producto', 'titulo'], 1);
    var colCPrec = findColIndex(hmC, ['preciousd', 'precio_usd', 'precio'], 3);
    var catRows = catSheet.getRange(2, 1, catSheet.getLastRow() - 1, Math.max(hmC.count, 4)).getValues();
    for (var c = 0; c < catRows.length; c++) {
      var cid = String(catRows[c][colCId] || '').trim();
      if (!cid) continue;
      catalogById[cid.toLowerCase()] = {
        id: cid,
        nombre: String(catRows[c][colCNom] || cid).trim(),
        precioUSD: roundMoney2(parseMoney(catRows[c][colCPrec]))
      };
    }
  }

  var subtotalUSD = 0;
  var itemsConStock = [];
  var descripcionPartes = [];

  for (var i = 0; i < rawItems.length; i++) {
    var it = rawItems[i] || {};
    var itemId = String(it.id || '').trim();
    var catMatch = itemId ? catalogById[itemId.toLowerCase()] : null;
    var nombre = sanitizeCell(String(it.nombre || (catMatch ? catMatch.nombre : '')).trim());
    var talla = sanitizeCell(String(it.talla || '').trim());
    var cantidad = parseInt(it.cantidad, 10);
    var precioUSD = roundMoney2(
      it.precio_usd !== undefined && it.precio_usd !== null && it.precio_usd !== ''
        ? parseMoney(it.precio_usd)
        : catMatch
          ? catMatch.precioUSD
          : 0
    );

    if (!nombre) {
      return jsonOut('validation_error', 'Uno de los artículos no tiene nombre válido.');
    }
    if (!cantidad || cantidad < 1 || cantidad > 50) {
      return jsonOut('validation_error', 'Cantidad inválida para "' + nombre + '" (1 a 50).');
    }
    if (precioUSD <= 0) {
      return jsonOut('validation_error', 'El precio USD para "' + nombre + '" debe ser mayor a 0.');
    }

    subtotalUSD = roundMoney2(subtotalUSD + precioUSD * cantidad);
    var tallaTxt = talla ? ' (Talla: ' + talla + ')' : '';
    descripcionPartes.push(cantidad + 'x ' + nombre + tallaTxt + ' [$' + precioUSD.toFixed(2) + ']');

    var descontarStock = it.descontar_stock !== false && Boolean(itemId && catMatch);
    if (descontarStock) {
      itemsConStock.push({
        id: catMatch.id,
        nombre: catMatch.nombre,
        talla: talla,
        cantidad: cantidad
      });
    }
  }

  var descuentoUSD = roundMoney2(Math.max(0, parseMoney(p.descuento_usd || 0)));
  var envioUSD = roundMoney2(Math.max(0, parseMoney(p.envio_usd || 0)));
  var totalUSD = roundMoney2(subtotalUSD - descuentoUSD + envioUSD);
  if (totalUSD <= 0) {
    return jsonOut('validation_error', 'El total de la venta debe ser mayor a $0.00 USD.');
  }

  var tasaBCV = roundMoney2(Math.max(0, parseMoney(p.tasa_bcv || 0)));
  var montoBsAbono = roundMoney2(Math.max(0, parseMoney(p.monto_bs || 0)));
  var abonoInicialUSD = 0;

  if (p.abono_inicial_usd !== undefined && p.abono_inicial_usd !== null && String(p.abono_inicial_usd).trim() !== '') {
    abonoInicialUSD = roundMoney2(parseMoney(p.abono_inicial_usd));
  } else if (montoBsAbono > 0 && tasaBCV > 0) {
    abonoInicialUSD = roundMoney2(montoBsAbono / tasaBCV);
  }

  if (abonoInicialUSD < 0) {
    return jsonOut('validation_error', 'El abono inicial no puede ser negativo.');
  }
  if (abonoInicialUSD > totalUSD + 0.02) {
    return jsonOut(
      'validation_error',
      'El abono inicial ($' + abonoInicialUSD.toFixed(2) + ') supera el total de la venta ($' + totalUSD.toFixed(2) + ').'
    );
  }
  if (abonoInicialUSD >= totalUSD - 0.01) {
    abonoInicialUSD = totalUSD;
  }

  var saldoPendienteUSD = roundMoney2(Math.max(0, totalUSD - abonoInicialUSD));
  var pagadoCompleto = saldoPendienteUSD <= 0.009;
  var metodoPago = sanitizeCell(String(p.metodo_pago || 'Efectivo / Divisas').trim() || 'Efectivo / Divisas');
  var referencia = sanitizeCell(String(p.referencia || '').trim());
  var agenciaEnvio = sanitizeCell(String(p.agencia_envio || 'Retiro en Tienda').trim() || 'Retiro en Tienda');
  var direccion = sanitizeCell(String(p.direccion || 'Retiro en Tienda').trim() || 'Retiro en Tienda');
  var vendedor = sanitizeCell(String(p.vendedor || 'VENTA_DIRECTA').trim() || 'VENTA_DIRECTA');
  var fechaLimite = p.fecha_limite ? formatYmdMaybe(p.fecha_limite) : '';
  var nota = sanitizeCell(String(p.nota || '').trim());
  var totalBS = tasaBCV > 0 ? roundMoney2(totalUSD * tasaBCV) : 0;

  if (abonoInicialUSD > 0 && montoBsAbono === 0 && tasaBCV > 0 && metodoPago.toLowerCase().indexOf('móvil') !== -1) {
    montoBsAbono = roundMoney2(abonoInicialUSD * tasaBCV);
  }

  var codigoPedido = generateDirectSaleCode(ss);
  var fechaDisplay = nowCaracasDisplay();

  // 1. Reservar inventario atómicamente ANTES de escribir la venta
  var stockReservado = 0;
  if (itemsConStock.length > 0) {
    var stockRes = _reserveInventoryUnlocked(ss, codigoPedido, itemsConStock);
    if (!stockRes.ok) {
      return jsonOut('validation_error', stockRes.message);
    }
    stockReservado = stockRes.reservedCount || itemsConStock.length;
  }

  // 2. Asegurar columnas de seguimiento al final de Registro_Ventas (R..V sin mover A..Q)
  var abonoCols = ensureRegistroVentasAbonoColumns(sheetVentas);
  var estadoInicial = pagadoCompleto ? 'Pendiente de pago' : abonoInicialUSD > 0 ? 'Pago parcial' : 'Pendiente de pago';
  var notasArr = [];
  if (descuentoUSD > 0) notasArr.push('Desc: -$' + descuentoUSD.toFixed(2));
  if (envioUSD > 0) notasArr.push('Envío: +$' + envioUSD.toFixed(2));
  if (nota) notasArr.push(nota);
  var notasTexto = sanitizeCell(notasArr.join(' | '));
  var productosTexto = descripcionPartes.join(' | ');

  // Construir la fila completa en 1 solo setValues (evita 4 escrituras separadas + múltiples flush)
  var maxColIdx = Math.max(
    16,
    abonoCols.colAbonado,
    abonoCols.colSaldo,
    abonoCols.colFechaLimite,
    abonoCols.colNotas !== -1 ? abonoCols.colNotas : 16
  );
  var rowVentas = new Array(maxColIdx + 1);
  for (var z = 0; z < rowVentas.length; z++) rowVentas[z] = '';

  rowVentas[0] = codigoPedido;
  rowVentas[1] = fechaDisplay;
  rowVentas[2] = cliente;
  rowVentas[3] = telDisplay;
  rowVentas[4] = metodoPago;
  rowVentas[5] = referencia;
  rowVentas[6] = agenciaEnvio;
  rowVentas[7] = direccion;
  rowVentas[8] = totalUSD;
  rowVentas[9] = totalBS;
  rowVentas[10] = tasaBCV;
  rowVentas[11] = sanitizeCell(productosTexto);
  rowVentas[12] = estadoInicial;
  rowVentas[13] = '';
  rowVentas[14] = 0;
  rowVentas[15] = vendedor;
  // Si Col Q es comision_usd (numérica), nunca escribir texto allí; guardar notas en Notas_Venta (Col V)
  rowVentas[16] = abonoCols.colQIsComision ? '' : notasTexto;
  rowVentas[abonoCols.colAbonado] = abonoInicialUSD;
  rowVentas[abonoCols.colSaldo] = saldoPendienteUSD;
  if (fechaLimite) rowVentas[abonoCols.colFechaLimite] = fechaLimite;
  if (abonoCols.colQIsComision && abonoCols.colNotas !== -1 && notasTexto) {
    rowVentas[abonoCols.colNotas] = notasTexto;
  }

  escribirEnPrimeraFilaVacia(sheetVentas, rowVentas, { skipFlush: true });

  // 3. Registrar el abono inicial en Abonos_Pagos si abonoInicialUSD > 0
  var idAbono = '';
  if (abonoInicialUSD > 0) {
    var abonosSheet = getOrCreateAuxSheet(ss, SHEETS.ABONOS, ABONOS_PAGOS_HEADERS);
    idAbono = generateAbonoCode(ss);
    var notaAbono = pagadoCompleto ? (nota || 'Pago completo (100%)') : (nota || 'Abono inicial');
    escribirEnPrimeraFilaVacia(
      abonosSheet,
      [
        idAbono,
        codigoPedido,
        fechaDisplay,
        cliente,
        telDisplay,
        metodoPago,
        abonoInicialUSD,
        montoBsAbono,
        tasaBCV,
        referencia,
        operador,
        sanitizeCell(notaAbono)
      ],
      { skipFlush: true }
    );
  }

  // 4. Si se pagó 100% al instante, confirmar pago, consolidar stock, acreditar puntos VIP y archivar recibo PDF
  var puntosAcreditados = 0;
  var estadoFinal = estadoInicial;
  var reciboPdfUrl = '';
  if (pagadoCompleto) {
    SpreadsheetApp.flush();
    var confRes = JSON.parse(
      _confirmPaymentUnlocked(ss, {
        codigo_pedido: codigoPedido,
        operador: operador,
        referencia_verificada: referencia,
        motivo: 'Venta directa pagada al 100%',
        _fromInstallmentCompletion: true
      }).getContent()
    );
    estadoFinal = 'Pago confirmado';
    puntosAcreditados = Number((confRes.data && confRes.data.puntosAcreditados) || 0);
    reciboPdfUrl = String((confRes.data && confRes.data.reciboPdfUrl) || '');
  } else {
    SpreadsheetApp.flush();
  }

  if (requestId) {
    try {
      upsertIdempotencyRecord(ss, -1, false, {
        requestId: requestId,
        payloadHash: sha256Hex(codigoPedido + ':' + totalUSD),
        codigoPedido: codigoPedido,
        orderState: estadoFinal,
        processStatus: 'COMPLETED',
        stagesJson: JSON.stringify({ stock: stockReservado > 0, ventas: true, abono: abonoInicialUSD > 0 }),
        telefonoNorm: telNorm,
        fechaIso: nowCaracasIso()
      });
    } catch (idemErr) {
      Logger.log('Direct sale idempotency write warning: ' + idemErr.message);
    }
  }

  recordAudit(
    ss,
    'DIRECT_SALE_CREATED',
    codigoPedido,
    operador,
    'Cliente: ' +
      cliente +
      ' | Total: $' +
      totalUSD.toFixed(2) +
      ' | Abono inicial: $' +
      abonoInicialUSD.toFixed(2) +
      ' | Saldo: $' +
      saldoPendienteUSD.toFixed(2) +
      ' | Estado: ' +
      estadoFinal +
      ' | Stock reservado: ' +
      stockReservado
  );

  return jsonOut('success', 'Venta directa registrada correctamente (' + codigoPedido + ').', {
    codigo_pedido: codigoPedido,
    id_abono: idAbono,
    fecha: fechaDisplay,
    cliente: cliente,
    telefonoDisplay: telDisplay,
    productos: productosTexto,
    totalUSD: totalUSD,
    abonadoUSD: abonoInicialUSD,
    saldoPendienteUSD: saldoPendienteUSD,
    fechaLimite: fechaLimite,
    estado: estadoFinal,
    pagadoCompleto: pagadoCompleto,
    stockReservado: stockReservado,
    puntosAcreditados: puntosAcreditados,
    reciboPdfUrl: reciboPdfUrl
  });
}

function _registerInstallmentUnlocked(ss, p) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  if (!codigo) {
    return jsonOut('validation_error', 'Debes indicar el código del pedido o venta.');
  }
  var operador = sanitizeCell(p.operador || 'SHEETS_ADMIN');

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) {
    return jsonOut('not_found', 'Venta o pedido no encontrado: ' + codigo);
  }
  var primary = matches[0];
  var estadoAnterior = primary.estado;

  if (estadoAnterior === 'Cancelado' || estadoAnterior === 'Reembolsado') {
    return jsonOut('validation_error', 'No se pueden registrar abonos en un pedido ' + estadoAnterior + '.');
  }
  if (
    estadoAnterior === 'Pago confirmado' ||
    estadoAnterior === 'En preparación' ||
    estadoAnterior === 'Enviado' ||
    estadoAnterior === 'Entregado'
  ) {
    return jsonOut('validation_error', 'Este pedido ya se encuentra en estado "' + estadoAnterior + '" (pagado al 100%).');
  }

  var bal = _computeOrderPaidAndBalance(ss, codigo, matches);
  if (bal.totalUSD <= 0) {
    return jsonOut('validation_error', 'El pedido no tiene un Total_USD mayor a 0.');
  }
  if (bal.saldoPendienteUSD <= 0.009) {
    return jsonOut('validation_error', 'Este pedido ya tiene saldo pendiente $0.00.');
  }

  var tasaBCV = roundMoney2(Math.max(0, parseMoney(p.tasa_bcv || 0)));
  var montoBS = roundMoney2(Math.max(0, parseMoney(p.monto_bs || 0)));
  var montoUSD = 0;

  if (p.monto_usd !== undefined && p.monto_usd !== null && String(p.monto_usd).trim() !== '' && parseMoney(p.monto_usd) > 0) {
    montoUSD = roundMoney2(parseMoney(p.monto_usd));
  } else if (montoBS > 0 && tasaBCV > 0) {
    montoUSD = roundMoney2(montoBS / tasaBCV);
  }

  if (montoUSD <= 0) {
    return jsonOut('validation_error', 'El monto del abono debe ser mayor a $0.00 USD (o indica Monto Bs y Tasa BCV).');
  }
  if (montoUSD > bal.saldoPendienteUSD + 0.02) {
    return jsonOut(
      'validation_error',
      'El abono ($' +
        montoUSD.toFixed(2) +
        ') supera el saldo pendiente ($' +
        bal.saldoPendienteUSD.toFixed(2) +
        ' USD).'
    );
  }
  if (montoUSD >= bal.saldoPendienteUSD - 0.01) {
    montoUSD = bal.saldoPendienteUSD;
  }

  var metodoPago = sanitizeCell(String(p.metodo_pago || 'Pago Móvil').trim() || 'Pago Móvil');
  var referencia = sanitizeCell(String(p.referencia || '').trim());
  var nota = sanitizeCell(String(p.nota || '').trim());
  if (montoBS === 0 && tasaBCV > 0 && metodoPago.toLowerCase().indexOf('móvil') !== -1) {
    montoBS = roundMoney2(montoUSD * tasaBCV);
  }

  var nuevoAbonadoUSD = roundMoney2(bal.abonadoUSD + montoUSD);
  var nuevoSaldoUSD = roundMoney2(Math.max(0, bal.totalUSD - nuevoAbonadoUSD));
  var pagadoCompleto = nuevoSaldoUSD <= 0.009;

  var fechaDisplay = nowCaracasDisplay();
  var telNorm = normalizePhone(primary.telefono);
  var telDisplay = telNorm ? formatPhoneForSheet(telNorm) : String(primary.telefono || '');
  var cliente = sanitizeCell(primary.cliente || '');

  // 1. Escribir registro inmutable en Abonos_Pagos
  var abonosSheet = getOrCreateAuxSheet(ss, SHEETS.ABONOS, ABONOS_PAGOS_HEADERS);
  var idAbono = generateAbonoCode(ss);
  var notaFinal = nota || (pagadoCompleto ? 'Liquidación final de saldo' : 'Abono #' + (bal.abInfo.count + 1));

  escribirEnPrimeraFilaVacia(abonosSheet, [
    idAbono,
    codigo,
    fechaDisplay,
    cliente,
    telDisplay,
    metodoPago,
    montoUSD,
    montoBS,
    tasaBCV,
    referencia,
    operador,
    sanitizeCell(notaFinal)
  ]);

  // 2. Actualizar columnas Abonado_USD, Saldo_Pendiente_USD, Referencia y Estado en la hoja del pedido
  for (var i = 0; i < matches.length; i++) {
    var m = matches[i];
    if (m.sheetName === SHEETS.VENTAS) {
      var vCols = ensureRegistroVentasAbonoColumns(m.sheet);
      m.sheet.getRange(m.rowNumber, vCols.colAbonado + 1).setValue(nuevoAbonadoUSD);
      m.sheet.getRange(m.rowNumber, vCols.colSaldo + 1).setValue(nuevoSaldoUSD);
    } else if (m.sheetName === SHEETS.ENCARGOS) {
      if (m.colAbonado !== -1) m.sheet.getRange(m.rowNumber, m.colAbonado + 1).setValue(nuevoAbonadoUSD);
      if (m.colSaldo !== -1) m.sheet.getRange(m.rowNumber, m.colSaldo + 1).setValue(nuevoSaldoUSD);
    }

    if (referencia && m.colRef !== -1) {
      var refPrev = String(m.referencia || '').trim();
      var nuevaRef = !refPrev
        ? referencia
        : refPrev.indexOf(referencia) !== -1
          ? refPrev
          : (refPrev + ' / ' + referencia).slice(-75);
      m.sheet.getRange(m.rowNumber, m.colRef + 1).setValue(sanitizeCell(nuevaRef));
    }
    if (!pagadoCompleto && m.colEstado !== -1) {
      m.sheet.getRange(m.rowNumber, m.colEstado + 1).setValue('Pago parcial');
    }
  }

  // 3. Si el saldo llegó a 0, confirmar el pago, acreditar puntos VIP y archivar recibo PDF automáticamente
  var puntosAcreditados = 0;
  var estadoFinal = 'Pago parcial';
  var reciboPdfUrl = '';
  if (pagadoCompleto) {
    var confRes = JSON.parse(
      _confirmPaymentUnlocked(ss, {
        codigo_pedido: codigo,
        operador: operador,
        motivo: 'Saldo liquidado mediante abono ' + idAbono,
        _fromInstallmentCompletion: true
      }).getContent()
    );
    estadoFinal = 'Pago confirmado';
    puntosAcreditados = Number((confRes.data && confRes.data.puntosAcreditados) || 0);
    reciboPdfUrl = String((confRes.data && confRes.data.reciboPdfUrl) || '');
  } else {
    SpreadsheetApp.flush();
  }

  recordAudit(
    ss,
    'INSTALLMENT_REGISTERED',
    codigo,
    operador,
    'Abono ' +
      idAbono +
      ': $' +
      montoUSD.toFixed(2) +
      ' (' +
      metodoPago +
      ') | Total abonado: $' +
      nuevoAbonadoUSD.toFixed(2) +
      ' | Saldo restante: $' +
      nuevoSaldoUSD.toFixed(2) +
      ' | Estado: ' +
      estadoFinal
  );

  return jsonOut(
    'success',
    pagadoCompleto
      ? 'Abono registrado y venta liquidada al 100% (Pago confirmado).'
      : 'Abono registrado. Saldo pendiente: $' + nuevoSaldoUSD.toFixed(2) + ' USD.',
    {
      id_abono: idAbono,
      codigo_pedido: codigo,
      fecha: fechaDisplay,
      cliente: cliente,
      telefonoDisplay: telDisplay,
      metodoPago: metodoPago,
      referencia: referencia,
      montoUSD: montoUSD,
      montoBS: montoBS,
      tasaBCV: tasaBCV,
      totalUSD: bal.totalUSD,
      abonadoUSD: nuevoAbonadoUSD,
      saldoPendienteUSD: nuevoSaldoUSD,
      estado: estadoFinal,
      pagadoCompleto: pagadoCompleto,
      puntosAcreditados: puntosAcreditados,
      reciboPdfUrl: reciboPdfUrl
    }
  );
}

// ======================== COMPROBANTE / NOTA DE ENTREGA (PDF EN DRIVE + IMPRIMIBLE) ========================

function escapeHtmlReceipt(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseProductosForReceipt(productosStr) {
  var raw = String(productosStr || '').trim();
  if (!raw) return [];
  var parts = raw.split(/\s*\|\s*/);
  var items = [];
  for (var i = 0; i < parts.length; i++) {
    var seg = String(parts[i] || '').trim();
    if (!seg) continue;
    // Formato estándar: "2x Nike Air Force 1 (Talla: 40) [$85.00]"
    var m = seg.match(/^(\d+)\s*x\s*(.+?)(?:\s*\[\$([0-9.,]+)\])?$/i);
    if (m) {
      var qty = parseInt(m[1], 10) || 1;
      var desc = String(m[2] || '').trim();
      var unit = m[3] ? roundMoney2(parseMoney(m[3])) : null;
      items.push({
        cantidad: qty,
        descripcion: desc,
        precioUnitUSD: unit,
        subtotalUSD: unit !== null ? roundMoney2(unit * qty) : null
      });
    } else {
      items.push({ cantidad: 1, descripcion: seg, precioUnitUSD: null, subtotalUSD: null });
    }
  }
  return items;
}

function buildReceiptHtml(data) {
  var pagado = Boolean(data.pagadoCompleto);
  var abonadoNum = Number(data.abonadoUSD || 0);
  var saldoNum = Number(data.saldoPendienteUSD || 0);
  var tasaNum = Number(data.tasaBCV || 0);
  var badgeBg = pagado ? '#141413' : abonadoNum > 0.009 ? '#B8532A' : '#7C4A2D';
  var badgeTxt = pagado
    ? 'PAGADO 100%'
    : abonadoNum > 0.009
      ? 'PAGO PARCIAL · SALDO PENDIENTE'
      : 'APARTADO · PENDIENTE DE PAGO';
  var docSubtitle = pagado
    ? 'Comprobante de Compra · Nota de Entrega'
    : abonadoNum > 0.009
      ? 'Recibo de Abono · Estado de Cuenta'
      : 'Nota de Apartado · Presupuesto Oficial';
  var items = parseProductosForReceipt(data.productos);
  var itemRowsHtml = '';
  var subtotalItemsUSD = 0;
  var allItemsPriced = items.length > 0;
  if (items.length > 0) {
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.subtotalUSD !== null && isFinite(it.subtotalUSD)) {
        subtotalItemsUSD = roundMoney2(subtotalItemsUSD + it.subtotalUSD);
      } else {
        allItemsPriced = false;
      }
      itemRowsHtml +=
        '<tr>' +
        '<td style="padding:9px 10px;border-bottom:1px solid #EDE8E1;text-align:center;font-weight:600">' +
        it.cantidad +
        '</td>' +
        '<td style="padding:9px 10px;border-bottom:1px solid #EDE8E1">' +
        escapeHtmlReceipt(it.descripcion) +
        '</td>' +
        '<td style="padding:9px 10px;border-bottom:1px solid #EDE8E1;text-align:right">' +
        (it.precioUnitUSD !== null ? '$' + it.precioUnitUSD.toFixed(2) : '—') +
        '</td>' +
        '<td style="padding:9px 10px;border-bottom:1px solid #EDE8E1;text-align:right;font-weight:600">' +
        (it.subtotalUSD !== null ? '$' + it.subtotalUSD.toFixed(2) : '—') +
        '</td>' +
        '</tr>';
    }
  } else {
    itemRowsHtml =
      '<tr><td colspan="4" style="padding:10px;border-bottom:1px solid #EDE8E1">' +
      escapeHtmlReceipt(data.productos || 'Compra MAVIKO') +
      '</td></tr>';
  }

  // Calcular desglose de Subtotal, Descuento y Envío para mostrarlo claramente en el PDF
  var totalCompraNum = roundMoney2(Number(data.totalUSD || 0));
  var descuentoPdfUSD = 0;
  var envioPdfUSD = 0;
  var notaStr = String(data.nota || '');
  var mDescNota = notaStr.match(/Desc:\s*-\$?([0-9]+(?:\.[0-9]+)?)/i);
  var mEnvNota = notaStr.match(/Env[ií]o:\s*\+?\$?([0-9]+(?:\.[0-9]+)?)/i);
  if (allItemsPriced && subtotalItemsUSD > 0) {
    var dNota = mDescNota ? roundMoney2(parseFloat(mDescNota[1]) || 0) : 0;
    var eNota = mEnvNota ? roundMoney2(parseFloat(mEnvNota[1]) || 0) : 0;
    if ((dNota > 0 || eNota > 0) && Math.abs(roundMoney2(subtotalItemsUSD - dNota + eNota) - totalCompraNum) <= 0.02) {
      descuentoPdfUSD = dNota;
      envioPdfUSD = eNota;
    } else {
      var diffTotal = roundMoney2(subtotalItemsUSD - totalCompraNum);
      if (diffTotal > 0.009) {
        descuentoPdfUSD = diffTotal;
      } else if (diffTotal < -0.009) {
        envioPdfUSD = Math.abs(diffTotal);
      }
    }
  } else if (mDescNota) {
    descuentoPdfUSD = roundMoney2(parseFloat(mDescNota[1]) || 0);
    if (mEnvNota) envioPdfUSD = roundMoney2(parseFloat(mEnvNota[1]) || 0);
    subtotalItemsUSD = roundMoney2(totalCompraNum + descuentoPdfUSD - envioPdfUSD);
  }
  var showBreakdown = descuentoPdfUSD > 0.009 || envioPdfUSD > 0.009;

  var abonos = Array.isArray(data.historial) ? data.historial : [];
  var pagosRowsHtml = '';
  if (abonos.length > 0) {
    for (var j = 0; j < abonos.length; j++) {
      var ab = abonos[j];
      var bsInfo =
        Number(ab.montoBS || 0) > 0
          ? ' (' + Number(ab.montoBS).toFixed(2) + ' Bs' + (Number(ab.tasaBCV || 0) > 0 ? ' @ ' + Number(ab.tasaBCV).toFixed(2) : '') + ')'
          : '';
      pagosRowsHtml +=
        '<tr>' +
        '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px">' +
        escapeHtmlReceipt(ab.fecha || '') +
        '</td>' +
        '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px">' +
        escapeHtmlReceipt(ab.metodoPago || '') +
        escapeHtmlReceipt(bsInfo) +
        '</td>' +
        '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px;font-family:monospace">' +
        escapeHtmlReceipt(ab.referencia || '—') +
        '</td>' +
        '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px;text-align:right;font-weight:600">$' +
        Number(ab.montoUSD || 0).toFixed(2) +
        '</td>' +
        '</tr>';
    }
  } else if (pagado) {
    pagosRowsHtml =
      '<tr>' +
      '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px">' +
      escapeHtmlReceipt(data.fechaEmision || data.fecha || '') +
      '</td>' +
      '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px">' +
      escapeHtmlReceipt(data.metodoPago || 'Pago verificado') +
      '</td>' +
      '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px;font-family:monospace">' +
      escapeHtmlReceipt(data.referencia || '—') +
      '</td>' +
      '<td style="padding:7px 9px;border-bottom:1px solid #EDE8E1;font-size:11px;text-align:right;font-weight:600">$' +
      Number(data.totalUSD || 0).toFixed(2) +
      '</td>' +
      '</tr>';
  }

  return [
    '<!DOCTYPE html><html><head><meta charset="utf-8" />',
    '<style>',
    'body{font-family:Helvetica,Arial,sans-serif;color:#141413;background:#FFFFFF;margin:0;padding:24px 28px;font-size:12px;line-height:1.45}',
    '.wrap{max-width:700px;margin:0 auto;border:1px solid #E8E3DC}',
    '.hdr{width:100%;border-collapse:collapse;background:#FAF8F5;color:#141413;border-bottom:2px solid #B8532A}',
    '.hdr td{padding:18px 24px;vertical-align:middle}',
    '.logo-box{width:56px;height:56px;border:1px solid #E8E3DC;display:block}',
    '.brand{font-family:Georgia,"Times New Roman",serif;font-size:25px;letter-spacing:0.22em;font-weight:700;color:#141413;margin:0;line-height:1.1}',
    '.brand-sub{font-size:9.5px;letter-spacing:0.14em;color:#B8532A;text-transform:uppercase;font-weight:700;margin-top:4px}',
    '.code-pill{display:inline-block;background:#F2EFE9;border:1px solid #E8E3DC;padding:5px 10px;font-family:monospace;font-size:12.5px;font-weight:700;color:#141413}',
    '.body{padding:20px 24px}',
    '.pill{display:inline-block;padding:5px 12px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:0.06em;color:#FAF8F5;background:' +
      badgeBg +
      '}',
    '.meta{width:100%;border-collapse:collapse;margin-bottom:16px;background:#FAF8F5;border:1px solid #E8E3DC}',
    '.meta td{padding:9px 12px;font-size:11.5px;vertical-align:top}',
    '.sec-title{font-size:10.5px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#B8532A;margin:16px 0 8px}',
    'table.grid{width:100%;border-collapse:collapse;border:1px solid #E8E3DC}',
    'table.grid th{background:#F2EFE9;color:#141413;font-size:10.5px;text-transform:uppercase;letter-spacing:0.05em;padding:8px 10px;text-align:left;border-bottom:1px solid #E8E3DC}',
    '.totals{width:310px;margin-left:auto;margin-top:14px;border-collapse:collapse}',
    '.totals td{padding:5px 8px;font-size:12px}',
    '.totals .grand td{border-top:2px solid #141413;padding-top:8px;font-size:14px;font-weight:700}',
    '.ftr{background:#FAF8F5;border-top:1px solid #E8E3DC;padding:14px 24px;font-size:10.5px;color:#6B665E;text-align:center}',
    '</style></head><body>',
    '<div class="wrap">',
    '  <table class="hdr"><tr>',
    '    <td style="width:72px;padding-right:8px"><img class="logo-box" src="' + MAVIKO_LOGO_DATA_URI + '" width="56" height="56" alt="MAVIKO" /></td>',
    '    <td style="padding-left:6px"><div class="brand">MAVIKO</div><div class="brand-sub">' + docSubtitle + '</div></td>',
    '    <td style="text-align:right"><div class="code-pill">' +
      escapeHtmlReceipt(data.codigo) +
      '</div><div style="font-size:10.5px;color:#6B665E;margin-top:5px">Emitido: ' +
      escapeHtmlReceipt(data.fechaEmision) +
      '</div></td>',
    '  </tr></table>',
    '  <div class="body">',
    '    <table style="width:100%;border-collapse:collapse;margin-bottom:14px"><tr>',
    '      <td><span class="pill">' + badgeTxt + '</span></td>',
    '      <td style="text-align:right;font-size:11px;color:#6B665E">Estado: <strong>' + escapeHtmlReceipt(data.estado) + '</strong></td>',
    '    </tr></table>',
    '    <table class="meta"><tr>',
    '      <td style="width:50%"><strong>Cliente:</strong> ' +
      escapeHtmlReceipt(data.cliente) +
      '<br /><strong>WhatsApp:</strong> ' +
      escapeHtmlReceipt(data.telefono || 'No registrado') +
      '<br /><strong>Fecha compra:</strong> ' +
      escapeHtmlReceipt(data.fecha || data.fechaEmision) +
      '</td>',
    '      <td style="width:50%"><strong>Entrega:</strong> ' +
      escapeHtmlReceipt(data.agencia || 'Retiro en Tienda') +
      '<br /><strong>Dirección:</strong> ' +
      escapeHtmlReceipt(data.direccion || 'Retiro en Tienda') +
      (data.fechaLimite ? '<br /><strong>Fecha límite:</strong> ' + escapeHtmlReceipt(data.fechaLimite) : '') +
      '</td>',
    '    </tr></table>',
    '    <div class="sec-title">Detalle de Productos</div>',
    '    <table class="grid"><thead><tr><th style="width:45px;text-align:center">Cant.</th><th>Artículo / Talla</th><th style="width:90px;text-align:right">Precio Unit.</th><th style="width:95px;text-align:right">Subtotal</th></tr></thead><tbody>' +
      itemRowsHtml +
      '</tbody></table>',
    pagosRowsHtml
      ? '    <div class="sec-title">Historial de Pagos y Abonos</div><table class="grid"><thead><tr><th>Fecha</th><th>Método</th><th>Referencia</th><th style="text-align:right">Monto USD</th></tr></thead><tbody>' +
        pagosRowsHtml +
        '</tbody></table>'
      : '',
    '    <table class="totals">',
    showBreakdown
      ? '      <tr><td style="color:#6B665E">Subtotal Productos:</td><td style="text-align:right;font-weight:600">$' +
        subtotalItemsUSD.toFixed(2) +
        ' USD</td></tr>'
      : '',
    descuentoPdfUSD > 0.009
      ? '      <tr><td style="color:#B8532A">Descuento aplicado:</td><td style="text-align:right;font-weight:600;color:#B8532A">-$' +
        descuentoPdfUSD.toFixed(2) +
        ' USD</td></tr>'
      : '',
    envioPdfUSD > 0.009
      ? '      <tr><td style="color:#6B665E">Envío / Delivery:</td><td style="text-align:right;font-weight:600">+$' +
        envioPdfUSD.toFixed(2) +
        ' USD</td></tr>'
      : '',
    '      <tr><td style="color:#141413;font-weight:600">Total Compra:</td><td style="text-align:right;font-weight:700">$' +
      totalCompraNum.toFixed(2) +
      ' USD</td></tr>',
    '      <tr><td style="color:#166534">Total Abonado:</td><td style="text-align:right;font-weight:600;color:#166534">$' +
      Number(data.abonadoUSD || 0).toFixed(2) +
      ' USD</td></tr>',
    '      <tr class="grand"><td>Saldo Pendiente:</td><td style="text-align:right;color:' +
      (saldoNum > 0.009 ? '#B8532A' : '#141413') +
      '">$' +
      saldoNum.toFixed(2) +
      ' USD</td></tr>',
    tasaNum > 0
      ? '      <tr><td colspan="2" style="text-align:right;font-size:11px;color:#6B665E;padding-top:4px">' +
        (saldoNum > 0.009
          ? 'Saldo aprox. en Bs: <strong>Bs. ' + roundMoney2(saldoNum * tasaNum).toFixed(2) + '</strong>'
          : 'Total aprox. en Bs: <strong>Bs. ' + roundMoney2(Number(data.totalUSD || 0) * tasaNum).toFixed(2) + '</strong>') +
        ' (Tasa BCV: ' +
        tasaNum.toFixed(2) +
        ')</td></tr>'
      : '',
    Number(data.puntos || 0) > 0
      ? '      <tr><td colspan="2" style="text-align:right;font-size:11px;color:#B8532A;padding-top:6px">★ MAVIKO Club: +' +
        Number(data.puntos) +
        ' puntos acreditados</td></tr>'
      : '',
    '    </table>',
    '  </div>',
    '  <div class="ftr">Comprobante comercial / Nota de entrega emitida por MAVIKO para control y respaldo de tu compra.<br />Este documento no sustituye una factura fiscal. ¡Gracias por elegir MAVIKO!</div>',
    '</div></body></html>'
  ].join('\n');
}

function getOrCreateReceiptsFolder() {
  if (typeof DriveApp === 'undefined') return null;
  var folders = DriveApp.getFoldersByName(MAVIKO_RECEIPTS_FOLDER_NAME);
  if (folders.hasNext()) {
    return folders.next();
  }
  return DriveApp.createFolder(MAVIKO_RECEIPTS_FOLDER_NAME);
}

function _buildReceiptDataForOrder(ss, codigoPedido, opts) {
  var options = opts || {};
  var codigo = String(codigoPedido || '').trim().toUpperCase();
  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) return null;

  var primary = matches[0];
  var bal = _computeOrderPaidAndBalance(ss, codigo, matches);
  var esConfirmado =
    primary.estado === 'Pago confirmado' ||
    primary.estado === 'En preparación' ||
    primary.estado === 'Enviado' ||
    primary.estado === 'Entregado' ||
    primary.estado.indexOf('Pago confirmado') === 0;

  var abonadoFinal = esConfirmado ? bal.totalUSD : bal.abonadoUSD;
  var saldoFinal = esConfirmado ? 0 : bal.saldoPendienteUSD;
  var puntosFinal = esConfirmado ? Math.max(Number(primary.puntos || 0), Math.floor(bal.totalUSD)) : 0;
  var tasaFinal = Number(primary.tasaBCV || 0) > 0 ? Number(primary.tasaBCV) : Number(options.tasaBcvFallback || 0);

  return {
    matches: matches,
    primary: primary,
    codigo: codigo,
    fecha: primary.fecha || '',
    fechaEmision: nowCaracasDisplay(),
    cliente: primary.cliente || 'Cliente MAVIKO',
    telefono: primary.telefono || '',
    metodoPago: primary.metodoPago || '',
    referencia: primary.referencia || '',
    agencia: primary.agencia || 'Retiro en Tienda',
    direccion: primary.direccion || 'Retiro en Tienda',
    vendedor: primary.vendedor || '',
    nota: primary.nota || '',
    productos: primary.productos || '',
    estado: primary.estado,
    fechaLimite: primary.fechaLimite || '',
    totalUSD: bal.totalUSD,
    tasaBCV: tasaFinal,
    abonadoUSD: abonadoFinal,
    saldoPendienteUSD: saldoFinal,
    pagadoCompleto: esConfirmado || saldoFinal <= 0.009,
    puntos: puntosFinal,
    historial: bal.abInfo.historial,
    reciboPdfUrl: primary.reciboPdfUrl || ''
  };
}

function _generateAndSaveReceiptPdfUnlocked(ss, codigoPedido, opts) {
  var options = opts || {};
  var data = _buildReceiptDataForOrder(ss, codigoPedido, options);
  if (!data) {
    return { ok: false, message: 'Pedido no encontrado: ' + codigoPedido };
  }

  var html = buildReceiptHtml(data);
  var pdfUrl = data.reciboPdfUrl || '';
  var pdfBase64 = '';
  var fileName =
    'MAVIKO_Recibo_' +
    data.codigo.replace(/[^A-Za-z0-9\-_]/g, '') +
    '_' +
    String(data.cliente || 'Cliente')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .slice(0, 28) +
    '.pdf';

  var warning = '';
  if (typeof Utilities !== 'undefined' && typeof Utilities.newBlob === 'function') {
    var needBlob = options.saveToDrive !== false || options.includeBase64 === true;
    var blob = null;
    if (needBlob) {
      try {
        blob = Utilities.newBlob(html, 'text/html', fileName.replace(/\.pdf$/i, '.html')).getAs('application/pdf');
        blob.setName(fileName);
      } catch (pdfConvErr) {
        warning = 'PDF conversion warning: ' + pdfConvErr.message;
        Logger.log('MAVIKO PDF conversion error (' + data.codigo + '): ' + pdfConvErr.message);
      }
    }

    if (options.includeBase64 === true && blob && typeof Utilities.base64Encode === 'function' && typeof blob.getBytes === 'function') {
      try {
        pdfBase64 = Utilities.base64Encode(blob.getBytes());
      } catch (b64Err) {
        Logger.log('MAVIKO PDF base64 error: ' + b64Err.message);
      }
    }

    if (options.saveToDrive !== false && blob && typeof DriveApp !== 'undefined') {
      try {
        var folder = getOrCreateReceiptsFolder();
        if (folder) {
          var file = folder.createFile(blob);
          pdfUrl = file.getUrl();

          // Guardar link del PDF en la columna Recibo_PDF (al final de Registro_Ventas, sin mover A..Q)
          for (var i = 0; i < data.matches.length; i++) {
            var m = data.matches[i];
            if (m.sheetName === SHEETS.VENTAS) {
              var cols = ensureRegistroVentasAbonoColumns(m.sheet);
              m.sheet.getRange(m.rowNumber, cols.colReciboPdf + 1).setValue(pdfUrl);
            }
          }
          SpreadsheetApp.flush();
          recordAudit(
            ss,
            'RECEIPT_PDF_ARCHIVED',
            data.codigo,
            String(options.operador || 'SHEETS_ADMIN'),
            'Archivo: ' + fileName + ' | Carpeta: ' + MAVIKO_RECEIPTS_FOLDER_NAME
          );
        }
      } catch (driveErr) {
        warning = (warning ? warning + ' | ' : '') + 'Drive warning: ' + driveErr.message;
        Logger.log('MAVIKO Drive archive error (' + data.codigo + '): ' + driveErr.message);
      }
    }
  }

  return {
    ok: true,
    codigo: data.codigo,
    cliente: data.cliente,
    estado: data.estado,
    pagadoCompleto: data.pagadoCompleto,
    fileName: fileName,
    pdfUrl: pdfUrl,
    pdfBase64: pdfBase64,
    warning: warning,
    html: html,
    data: data
  };
}

function handleAdminGenerateReceipt(p) {
  return withScriptLock(function () {
    var res = _generateAndSaveReceiptPdfUnlocked(getSpreadsheet(), p.codigo_pedido, {
      operador: p.operador || 'ADMIN',
      saveToDrive: p.save_to_drive !== false,
      includeBase64: p.include_base64 === true,
      tasaBcvFallback: Number(p.tasa_bcv || 0)
    });
    if (!res.ok) {
      return jsonOut('not_found', res.message || 'Pedido no encontrado.');
    }
    var outData = {
      codigo_pedido: res.codigo,
      fileName: res.fileName,
      pdfUrl: res.pdfUrl
    };
    if (res.pdfBase64) {
      outData.pdfBase64 = res.pdfBase64;
    } else if (res.html) {
      // Respaldo imprimible si la conversión PDF o Drive fallaron temporalmente
      outData.receiptHtml = res.html;
    }
    if (res.warning) {
      outData.warning = res.warning;
    }
    return jsonOut('success', 'Comprobante PDF generado correctamente.', outData);
  });
}

// ======================== STAFF USERS (RBAC PARA /admin) Y LISTADO OPERATIVO ========================

function normalizeStaffUsername(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40);
}

function generateStaffSalt() {
  return sha256Hex('STAFF-SALT:' + Date.now() + ':' + Math.random()).slice(0, 32);
}

function hashStaffPassword(salt, password) {
  return sha256Hex('MAVIKO-STAFF-V1:' + String(salt || '') + ':' + String(password || ''));
}

function handleAdminStaffLogin(p) {
  var ss = getSpreadsheet();
  var username = normalizeStaffUsername(p.username);
  var password = String(p.password || '');
  if (!username || password.length < 4) {
    return jsonOut('unauthorized', 'Usuario o contraseña incorrectos.');
  }

  var sheet = ss.getSheetByName(SHEETS.STAFF_USERS);
  if (!sheet || sheet.getLastRow() < 2) {
    return jsonOut('unauthorized', 'Usuario o contraseña incorrectos.');
  }

  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, STAFF_USERS_HEADERS.length).getValues();
  for (var i = 0; i < rows.length; i++) {
    var rowUser = normalizeStaffUsername(rows[i][0]);
    if (rowUser !== username) continue;

    var activo = String(rows[i][6] || '').trim().toUpperCase();
    if (activo !== 'SI' && activo !== 'TRUE' && activo !== '1') {
      recordAudit(ss, 'STAFF_LOGIN_DISABLED', username, 'STAFF_API', 'Cuenta inactiva intentó iniciar sesión');
      return jsonOut('unauthorized', 'Esta cuenta de equipo está desactivada.');
    }

    var storedHash = String(rows[i][4] || '').trim();
    var salt = String(rows[i][5] || '').trim();
    var expectedHash = hashStaffPassword(salt, password);
    if (!storedHash || !salt || !constantTimeEquals(storedHash, expectedHash)) {
      recordAudit(ss, 'STAFF_LOGIN_FAILED', username, 'STAFF_API', 'Credenciales inválidas');
      return jsonOut('unauthorized', 'Usuario o contraseña incorrectos.');
    }

    var role = String(rows[i][3] || 'VENDEDOR').trim().toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR';
    var nombre = String(rows[i][1] || username).trim();
    var vendedorId = String(rows[i][2] || nombre).trim();

    recordAudit(ss, 'STAFF_LOGIN_OK', username, username, 'Rol: ' + role + ' | Vendedor: ' + vendedorId);
    return jsonOut('success', 'Acceso autorizado.', {
      username: rowUser,
      nombre: nombre,
      vendedorId: vendedorId,
      role: role
    });
  }

  recordAudit(ss, 'STAFF_LOGIN_FAILED', username, 'STAFF_API', 'Usuario no encontrado');
  return jsonOut('unauthorized', 'Usuario o contraseña incorrectos.');
}

function handleAdminStaffManage(p) {
  return withScriptLock(function () {
    return _staffManageUnlocked(getSpreadsheet(), p);
  });
}

function _staffManageUnlocked(ss, p) {
  var op = String(p.operacion || 'list').trim().toLowerCase();
  var operador = sanitizeCell(p.operador || 'ADMIN');
  var sheet = getOrCreateAuxSheet(ss, SHEETS.STAFF_USERS, STAFF_USERS_HEADERS);

  if (op === 'list') {
    var out = [];
    if (sheet.getLastRow() >= 2) {
      var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, STAFF_USERS_HEADERS.length).getValues();
      for (var i = 0; i < rows.length; i++) {
        var u = normalizeStaffUsername(rows[i][0]);
        if (!u) continue;
        out.push({
          username: u,
          nombre: String(rows[i][1] || u),
          vendedorId: String(rows[i][2] || u),
          role: String(rows[i][3] || 'VENDEDOR').trim().toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR',
          activo: String(rows[i][6] || '').trim().toUpperCase() === 'SI',
          creadoIso: String(rows[i][7] || ''),
          actualizadoIso: String(rows[i][8] || '')
        });
      }
    }
    return jsonOut('success', 'Usuarios de equipo consultados.', { users: out });
  }

  var username = normalizeStaffUsername(p.username);
  if (!username || username.length < 3) {
    return jsonOut('validation_error', 'El usuario debe tener al menos 3 caracteres (letras, números, punto o guion).');
  }

  var nowIso = nowCaracasIso();
  var existingRow = -1;
  var existingData = null;
  if (sheet.getLastRow() >= 2) {
    var allRows = sheet.getRange(2, 1, sheet.getLastRow() - 1, STAFF_USERS_HEADERS.length).getValues();
    for (var r = 0; r < allRows.length; r++) {
      if (normalizeStaffUsername(allRows[r][0]) === username) {
        existingRow = r + 2;
        existingData = allRows[r];
        break;
      }
    }
  }

  if (op === 'toggle') {
    if (existingRow === -1) {
      return jsonOut('not_found', 'Usuario no encontrado: ' + username);
    }
    var nextActive = p.activo === true || String(p.activo || '').toUpperCase() === 'SI' ? 'SI' : 'NO';
    sheet.getRange(existingRow, 7).setValue(nextActive);
    sheet.getRange(existingRow, 9).setValue(nowIso);
    SpreadsheetApp.flush();
    recordAudit(ss, 'STAFF_USER_TOGGLED', username, operador, 'Activo -> ' + nextActive);
    return jsonOut('success', 'Estado de ' + username + ' actualizado a ' + nextActive + '.', {
      username: username,
      activo: nextActive === 'SI'
    });
  }

  if (op === 'upsert') {
    var nombre = sanitizeCell(String(p.nombre || '').trim());
    if (nombre.length < 2) {
      return jsonOut('validation_error', 'Ingresa el nombre completo del usuario.');
    }
    var vendedorId = sanitizeCell(String(p.vendedor_id || nombre).trim().toUpperCase());
    var role = String(p.role || 'VENDEDOR').trim().toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR';
    var password = String(p.password || '');
    var activoStr = p.activo === false ? 'NO' : 'SI';

    if (existingRow === -1) {
      if (password.length < 6) {
        return jsonOut('validation_error', 'La contraseña inicial debe tener al menos 6 caracteres.');
      }
      var newSalt = generateStaffSalt();
      var newHash = hashStaffPassword(newSalt, password);
      escribirEnPrimeraFilaVacia(sheet, [
        username,
        nombre,
        vendedorId,
        role,
        newHash,
        newSalt,
        activoStr,
        nowIso,
        nowIso
      ]);
      recordAudit(ss, 'STAFF_USER_CREATED', username, operador, 'Rol: ' + role + ' | Vendedor_ID: ' + vendedorId);
      return jsonOut('success', 'Usuario "' + username + '" (' + role + ') creado correctamente.', {
        username: username,
        nombre: nombre,
        vendedorId: vendedorId,
        role: role,
        activo: activoStr === 'SI'
      });
    } else {
      var hashToSave = String(existingData[4] || '');
      var saltToSave = String(existingData[5] || '');
      if (password) {
        if (password.length < 6) {
          return jsonOut('validation_error', 'La nueva contraseña debe tener al menos 6 caracteres.');
        }
        saltToSave = generateStaffSalt();
        hashToSave = hashStaffPassword(saltToSave, password);
      }
      sheet
        .getRange(existingRow, 1, 1, STAFF_USERS_HEADERS.length)
        .setValues([[username, nombre, vendedorId, role, hashToSave, saltToSave, activoStr, existingData[7] || nowIso, nowIso]]);
      SpreadsheetApp.flush();
      recordAudit(
        ss,
        'STAFF_USER_UPDATED',
        username,
        operador,
        'Rol: ' + role + ' | Vendedor_ID: ' + vendedorId + (password ? ' | Contraseña actualizada' : '')
      );
      return jsonOut('success', 'Usuario "' + username + '" actualizado correctamente.', {
        username: username,
        nombre: nombre,
        vendedorId: vendedorId,
        role: role,
        activo: activoStr === 'SI'
      });
    }
  }

  return jsonOut('validation_error', 'Operación de usuario staff no válida.');
}

function handleAdminListOrders(p) {
  var ss = getSpreadsheet();
  var jti = String(p.session_jti || '').trim();
  if (jti && isSessionJtiRevoked(ss, jti)) {
    return jsonOut('unauthorized', 'Tu sesión fue cerrada o revocada. Inicia sesión nuevamente.');
  }

  var filterMode = String(p.filter || 'all').trim().toLowerCase(); // 'all' | 'open' | 'web_pending'
  var query = String(p.q || '').trim().toLowerCase();
  var limit = Math.min(200, Math.max(10, parseInt(p.limit, 10) || 100));
  var includeCatalog = p.include_catalog !== false;

  var abonosMap = getAbonosSummaryMapByOrder(ss);
  var reservedByOrder = {};
  var resSheetList = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (resSheetList && resSheetList.getLastRow() >= 2) {
    var resRowsList = resSheetList.getRange(2, 1, resSheetList.getLastRow() - 1, 6).getValues();
    for (var ri = 0; ri < resRowsList.length; ri++) {
      var rCod = String(resRowsList[ri][0] || '').trim().toUpperCase();
      var rSt = String(resRowsList[ri][5] || '').trim().toUpperCase();
      if (!rCod || (rSt !== 'RESERVADO' && rSt !== 'CONFIRMADO')) continue;
      if (!reservedByOrder[rCod]) reservedByOrder[rCod] = [];
      reservedByOrder[rCod].push({
        id: String(resRowsList[ri][1] || '').trim(),
        nombre: String(resRowsList[ri][2] || '').trim(),
        talla: String(resRowsList[ri][3] || '').trim(),
        cantidad: Math.max(0, parseInt(resRowsList[ri][4], 10) || 0)
      });
    }
  }
  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  var orders = [];
  var abiertasCount = 0;
  var saldoPendienteTotalUSD = 0;
  var webPendientesCount = 0;
  var confirmadasCount = 0;

  if (sheetV && sheetV.getLastRow() >= 2) {
    var hm = getHeaderMap(sheetV);
    var numCols = Math.max(hm.count, 17);
    var rows = sheetV.getRange(2, 1, sheetV.getLastRow() - 1, numCols).getValues();

    var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
    var colFecha = findColIndex(hm, ['fecha', 'fecha_hora'], 1);
    var colCli = findColIndex(hm, ['cliente', 'nombre'], 2);
    var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 3);
    var colMet = findColIndex(hm, ['metodo_pago', 'metodo', 'pago'], 4);
    var colRef = findColIndex(hm, ['referencia', 'ref', 'referencia_pago'], 5);
    var colAg = findColIndex(hm, ['agencia_envio', 'agencia', 'envio'], 6);
    var colDir = findColIndex(hm, ['direccion', 'destino'], 7);
    var colTot = findColIndex(hm, ['total_usd', 'total', 'monto_usd'], 8);
    var colTasa = findColIndex(hm, ['tasa_bcv', 'tasa'], 10);
    var colProd = findColIndex(hm, ['productos', 'producto', 'detalle'], 11);
    var colEst = findColIndex(hm, ['estado', 'estatus', 'status'], 12);
    var colGui = findColIndex(hm, ['guia', 'numero_guia', 'tracking'], 13);
    var colPts = findColIndex(hm, ['puntos', 'puntos_ganados'], 14);
    var colVend = findColIndex(hm, ['vendedor', 'vendedor_id', 'canal'], 15);
    var colAbon = findColIndex(hm, ['abonado_usd', 'total_abonado_usd', 'abonado'], -1);
    var colSald = findColIndex(hm, ['saldo_pendiente_usd', 'saldo_pendiente', 'saldo'], -1);
    var colLim = findColIndex(hm, ['fecha_limite', 'fecha_vencimiento_pago', 'limite_pago'], -1);
    var colPdf = findColIndex(hm, ['recibo_pdf', 'comprobante_pdf', 'factura_pdf', 'pdf_url'], -1);
    var colNota = findColIndex(hm, ['notas_venta', 'notas_directa', 'observaciones_venta', 'nota_venta'], -1);
    if (colNota === -1) {
      var qHdrL = hm.headers && hm.headers.length > 16 ? normalizeHeader(hm.headers[16]) : '';
      if (qHdrL !== 'comision_usd' && qHdrL !== 'comision') {
        colNota = findColIndex(hm, ['cupon_notas', 'notas', 'nota'], -1);
      }
    }

    for (var i = rows.length - 1; i >= 0; i--) {
      var r = rows[i];
      var cod = String(r[colCod] || '').trim();
      if (!cod) continue;
      var codUp = cod.toUpperCase();
      var estado = String(r[colEst] || 'Pendiente de pago').trim();
      var totalNum = roundMoney2(parseMoney(r[colTot]));
      var esConfirmado =
        estado === 'Pago confirmado' ||
        estado === 'En preparación' ||
        estado === 'Enviado' ||
        estado === 'Entregado' ||
        estado.indexOf('Pago confirmado') === 0;
      var esCerrado = esConfirmado || estado === 'Cancelado' || estado === 'Reembolsado';

      var abInfo = abonosMap[codUp] || { totalAbonadoUSD: 0, count: 0, historial: [] };
      var rawAbon = colAbon !== -1 && colAbon < r.length && r[colAbon] !== '' && r[colAbon] !== null ? roundMoney2(parseMoney(r[colAbon])) : 0;
      var abonadoNum = esConfirmado ? totalNum : roundMoney2(Math.max(abInfo.totalAbonadoUSD, rawAbon));
      var saldoNum = esCerrado ? 0 : roundMoney2(Math.max(0, totalNum - abonadoNum));
      var vendedorTxt = colVend < r.length ? String(r[colVend] || '').trim() : '';
      var esWeb = vendedorTxt.toUpperCase() === 'WEB_VERIFICADA' || codUp.indexOf('MVK-VEN-') === 0;

      if (!esCerrado) {
        abiertasCount++;
        saldoPendienteTotalUSD = roundMoney2(saldoPendienteTotalUSD + saldoNum);
        if (esWeb) webPendientesCount++;
      } else if (esConfirmado) {
        confirmadasCount++;
      }

      if (filterMode === 'open' && esCerrado) continue;
      if (filterMode === 'web_pending' && (esCerrado || !esWeb)) continue;

      var cliente = String(r[colCli] || '').trim();
      var telefono = String(r[colTel] || '').trim();
      var productos = String(r[colProd] || '').trim();
      if (query) {
        var hay = (cod + ' ' + cliente + ' ' + telefono + ' ' + productos + ' ' + vendedorTxt).toLowerCase();
        if (hay.indexOf(query) === -1) continue;
      }

      if (orders.length < limit) {
        orders.push({
          codigo: cod,
          fecha: formatDateDisplayMaybe(r[colFecha]),
          cliente: cliente,
          telefono: telefono,
          metodoPago: String(r[colMet] || '').trim(),
          referencia: String(r[colRef] || '').trim(),
          agencia: String(r[colAg] || '').trim(),
          direccion: String(r[colDir] || '').trim(),
          totalUSD: totalNum,
          tasaBCV: colTasa < r.length ? roundMoney2(parseMoney(r[colTasa])) : 0,
          abonadoUSD: abonadoNum,
          saldoPendienteUSD: saldoNum,
          fechaLimite: colLim !== -1 && colLim < r.length ? formatYmdMaybe(r[colLim]) : '',
          reciboPdfUrl: colPdf !== -1 && colPdf < r.length ? String(r[colPdf] || '').trim() : '',
          nota: colNota !== -1 && colNota < r.length ? String(r[colNota] || '').trim() : '',
          productos: productos,
          reservedItems: reservedByOrder[codUp] || [],
          estado: estado,
          guia: String(r[colGui] || '').trim(),
          puntos: esConfirmado ? Math.max(0, parseInt(r[colPts] || 0, 10) || 0) : 0,
          vendedor: vendedorTxt,
          esWeb: esWeb,
          esCerrado: esCerrado,
          abonos: abInfo.historial
        });
      }
    }
  }

  var catalog = includeCatalog ? mavikoObtenerCatalogoParaModal() : [];

  return jsonOut('success', 'Listado operativo consultado.', {
    summary: {
      abiertasCount: abiertasCount,
      saldoPendienteTotalUSD: saldoPendienteTotalUSD,
      webPendientesCount: webPendientesCount,
      confirmadasCount: confirmadasCount
    },
    orders: orders,
    catalog: catalog
  });
}

function _addItemsToOpenOrderUnlocked(ss, p) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  if (!codigo) {
    return jsonOut('validation_error', 'Debes indicar el código de la venta abierta.');
  }
  var operador = sanitizeCell(p.operador || 'SHEETS_ADMIN');

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  var ventaMatch = null;
  for (var m = 0; m < matches.length; m++) {
    if (matches[m].sheetName === SHEETS.VENTAS) {
      ventaMatch = matches[m];
      break;
    }
  }
  if (!ventaMatch) {
    return jsonOut('not_found', 'Venta no encontrada en Registro_Ventas: ' + codigo);
  }

  var openStates = ['Pendiente de pago', 'Pendiente por verificar pago', 'Pago reportado', 'Pago en revisión', 'Pago parcial'];
  if (openStates.indexOf(ventaMatch.estado) === -1) {
    return jsonOut(
      'validation_error',
      'Solo se pueden agregar productos a una venta abierta (estado actual: "' + ventaMatch.estado + '"). Crea una nueva venta directa para compras adicionales.'
    );
  }

  var rawItems = Array.isArray(p.items) ? p.items : [];
  if (rawItems.length === 0 || rawItems.length > 30) {
    return jsonOut('validation_error', 'Agrega entre 1 y 30 artículos adicionales.');
  }

  var catalogById = {};
  var catSheet = ss.getSheetByName(SHEETS.CATALOGO);
  if (catSheet && catSheet.getLastRow() >= 2) {
    var hmC = getHeaderMap(catSheet);
    var colCId = findColIndex(hmC, ['id', 'sku', 'codigo'], 0);
    var colCNom = findColIndex(hmC, ['nombre', 'producto', 'titulo'], 1);
    var colCPrec = findColIndex(hmC, ['preciousd', 'precio_usd', 'precio'], 3);
    var catRows = catSheet.getRange(2, 1, catSheet.getLastRow() - 1, Math.max(hmC.count, 4)).getValues();
    for (var c = 0; c < catRows.length; c++) {
      var cid = String(catRows[c][colCId] || '').trim();
      if (!cid) continue;
      catalogById[cid.toLowerCase()] = {
        id: cid,
        nombre: String(catRows[c][colCNom] || cid).trim(),
        precioUSD: roundMoney2(parseMoney(catRows[c][colCPrec]))
      };
    }
  }

  var subtotalAdicionalUSD = 0;
  var itemsConStock = [];
  var descripcionPartes = [];

  for (var i = 0; i < rawItems.length; i++) {
    var it = rawItems[i] || {};
    var itemId = String(it.id || '').trim();
    var catMatch = itemId ? catalogById[itemId.toLowerCase()] : null;
    var nombre = sanitizeCell(String(it.nombre || (catMatch ? catMatch.nombre : '')).trim());
    var talla = sanitizeCell(String(it.talla || '').trim());
    var cantidad = parseInt(it.cantidad, 10);
    var precioUSD = roundMoney2(
      it.precio_usd !== undefined && it.precio_usd !== null && it.precio_usd !== ''
        ? parseMoney(it.precio_usd)
        : catMatch
          ? catMatch.precioUSD
          : 0
    );

    if (!nombre) {
      return jsonOut('validation_error', 'Uno de los artículos adicionales no tiene nombre válido.');
    }
    if (!cantidad || cantidad < 1 || cantidad > 50) {
      return jsonOut('validation_error', 'Cantidad inválida para "' + nombre + '" (1 a 50).');
    }
    if (precioUSD <= 0) {
      return jsonOut('validation_error', 'El precio USD para "' + nombre + '" debe ser mayor a 0.');
    }

    subtotalAdicionalUSD = roundMoney2(subtotalAdicionalUSD + precioUSD * cantidad);
    var tallaTxt = talla ? ' (Talla: ' + talla + ')' : '';
    descripcionPartes.push(cantidad + 'x ' + nombre + tallaTxt + ' [$' + precioUSD.toFixed(2) + ']');

    var descontarStock = it.descontar_stock !== false && Boolean(itemId && catMatch);
    if (descontarStock) {
      itemsConStock.push({
        id: catMatch.id,
        nombre: catMatch.nombre,
        talla: talla,
        cantidad: cantidad
      });
    }
  }

  var descuentoAdicionalUSD = roundMoney2(Math.max(0, parseMoney(p.descuento_usd || 0)));
  var adicionalUSD = roundMoney2(subtotalAdicionalUSD - descuentoAdicionalUSD);
  if (adicionalUSD <= 0) {
    return jsonOut('validation_error', 'El monto neto de los productos agregados debe ser mayor a $0.00 USD.');
  }

  // 1. Reservar stock atómicamente ANTES de modificar la fila de Registro_Ventas
  var stockReservado = 0;
  if (itemsConStock.length > 0) {
    var stockRes = _reserveInventoryUnlocked(ss, codigo, itemsConStock, { allowAppend: true });
    if (!stockRes.ok) {
      return jsonOut('validation_error', stockRes.message);
    }
    stockReservado = stockRes.reservedCount || itemsConStock.length;
  }

  // 2. Actualizar Total_USD, Total_BS, Productos, Abonado_USD y Saldo_Pendiente_USD en la misma fila
  var bal = _computeOrderPaidAndBalance(ss, codigo, [ventaMatch]);
  var totalAnteriorUSD = bal.totalUSD;
  var nuevoTotalUSD = roundMoney2(totalAnteriorUSD + adicionalUSD);
  var nuevoSaldoUSD = roundMoney2(Math.max(0, nuevoTotalUSD - bal.abonadoUSD));
  var descripcionAdicional = descripcionPartes.join(' | ');
  var nuevoProductosTexto = ventaMatch.productos
    ? ventaMatch.productos + ' | ' + descripcionAdicional
    : descripcionAdicional;

  var abonoCols = ensureRegistroVentasAbonoColumns(ventaMatch.sheet);
  ventaMatch.sheet.getRange(ventaMatch.rowNumber, ventaMatch.colTotal + 1).setValue(nuevoTotalUSD);
  if (ventaMatch.tasaBCV > 0 && ventaMatch.colTotalBS !== -1) {
    ventaMatch.sheet.getRange(ventaMatch.rowNumber, ventaMatch.colTotalBS + 1).setValue(roundMoney2(nuevoTotalUSD * ventaMatch.tasaBCV));
  }
  ventaMatch.sheet.getRange(ventaMatch.rowNumber, ventaMatch.colProductos + 1).setValue(sanitizeCell(nuevoProductosTexto));
  ventaMatch.sheet.getRange(ventaMatch.rowNumber, abonoCols.colAbonado + 1).setValue(bal.abonadoUSD);
  ventaMatch.sheet.getRange(ventaMatch.rowNumber, abonoCols.colSaldo + 1).setValue(nuevoSaldoUSD);
  if (bal.abonadoUSD > 0 && ventaMatch.estado !== 'Pago parcial') {
    ventaMatch.sheet.getRange(ventaMatch.rowNumber, ventaMatch.colEstado + 1).setValue('Pago parcial');
  }
  SpreadsheetApp.flush();

  // 3. Si además se reportó un abono simultáneo al agregar los productos, registrarlo en el mismo bloqueo
  var abonoExtraUSD = roundMoney2(Math.max(0, parseMoney(p.abono_adicional_usd || 0)));
  var montoBsExtra = roundMoney2(Math.max(0, parseMoney(p.monto_bs || 0)));
  var tasaExtra = roundMoney2(Math.max(0, parseMoney(p.tasa_bcv || 0)));
  var estadoFinal = bal.abonadoUSD > 0 ? 'Pago parcial' : ventaMatch.estado;
  var abonadoFinalUSD = bal.abonadoUSD;
  var saldoFinalUSD = nuevoSaldoUSD;
  var puntosAcreditados = 0;
  var idAbonoExtra = '';

  if (abonoExtraUSD > 0 || (montoBsExtra > 0 && tasaExtra > 0)) {
    var abRes = JSON.parse(
      _registerInstallmentUnlocked(ss, {
        codigo_pedido: codigo,
        monto_usd: abonoExtraUSD,
        monto_bs: montoBsExtra,
        tasa_bcv: tasaExtra,
        metodo_pago: p.metodo_pago || 'Pago Móvil',
        referencia: p.referencia || '',
        nota: p.nota || 'Abono al agregar producto(s)',
        operador: operador
      }).getContent()
    );
    if (abRes.status !== 'success') {
      // El producto ya quedó sumado, informar el error del abono sin mentir
      return jsonOut(
        'validation_error',
        'Productos sumados al pedido (+$' + adicionalUSD.toFixed(2) + '), pero el abono adicional falló: ' + abRes.message
      );
    }
    idAbonoExtra = abRes.data.id_abono || '';
    abonadoFinalUSD = abRes.data.abonadoUSD;
    saldoFinalUSD = abRes.data.saldoPendienteUSD;
    estadoFinal = abRes.data.estado;
    puntosAcreditados = abRes.data.puntosAcreditados || 0;
  }

  recordAudit(
    ss,
    'ORDER_ITEMS_ADDED',
    codigo,
    operador,
    'Agregados: ' +
      descripcionAdicional +
      ' (+$' +
      adicionalUSD.toFixed(2) +
      ') | Total: $' +
      totalAnteriorUSD.toFixed(2) +
      ' -> $' +
      nuevoTotalUSD.toFixed(2) +
      ' | Saldo: $' +
      saldoFinalUSD.toFixed(2) +
      ' | Stock reservado: ' +
      stockReservado
  );

  return jsonOut('success', 'Producto(s) unificados a la venta ' + codigo + '. Nuevo saldo: $' + saldoFinalUSD.toFixed(2) + ' USD.', {
    codigo_pedido: codigo,
    cliente: ventaMatch.cliente,
    productosAgregados: descripcionAdicional,
    productosTotal: nuevoProductosTexto,
    totalAnteriorUSD: totalAnteriorUSD,
    adicionalUSD: adicionalUSD,
    nuevoTotalUSD: nuevoTotalUSD,
    abonadoUSD: abonadoFinalUSD,
    saldoPendienteUSD: saldoFinalUSD,
    estado: estadoFinal,
    stockReservado: stockReservado,
    id_abono: idAbonoExtra,
    puntosAcreditados: puntosAcreditados
  });
}

function _editOrderUnlocked(ss, p) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  if (!codigo) {
    return jsonOut('validation_error', 'Debes indicar el código de la venta a editar.');
  }
  var operador = sanitizeCell(p.operador || 'ADMIN');
  var allowAdminFields = p.allow_admin_fields === true;

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  var ventaMatch = null;
  for (var m = 0; m < matches.length; m++) {
    if (matches[m].sheetName === SHEETS.VENTAS) {
      ventaMatch = matches[m];
      break;
    }
  }
  if (!ventaMatch) {
    return jsonOut('not_found', 'Venta no encontrada en Registro_Ventas: ' + codigo);
  }

  if (ventaMatch.estado === 'Cancelado' || ventaMatch.estado === 'Reembolsado') {
    return jsonOut('validation_error', 'No se puede editar una venta en estado "' + ventaMatch.estado + '".');
  }

  var openStates = ['Pendiente de pago', 'Pendiente por verificar pago', 'Pago reportado', 'Pago en revisión', 'Pago parcial'];
  var isOpenOrder = openStates.indexOf(ventaMatch.estado) !== -1;
  var replaceItems = p.replace_items === true;

  if (replaceItems) {
    if (!allowAdminFields) {
      return jsonOut('unauthorized', 'Solo el rol ADMIN puede modificar productos o montos de una venta.');
    }
    if (!isOpenOrder) {
      return jsonOut(
        'validation_error',
        'Solo se pueden modificar productos o montos en ventas abiertas (estado actual: "' + ventaMatch.estado + '").'
      );
    }
  }

  var abonoCols = ensureRegistroVentasAbonoColumns(ventaMatch.sheet);
  var rowNum = ventaMatch.rowNumber;
  var sheetV = ventaMatch.sheet;
  var changes = [];

  // 1. Validación previa de datos de contacto y entrega
  var nuevoCliente = ventaMatch.cliente;
  if (p.cliente !== undefined) {
    var cliClean = sanitizeCell(String(p.cliente || '').trim());
    if (cliClean.length < 2) {
      return jsonOut('validation_error', 'El nombre del cliente debe tener al menos 2 caracteres.');
    }
    nuevoCliente = cliClean;
  }

  var nuevoTelDisplay = ventaMatch.telefono;
  if (p.telefono !== undefined) {
    var rawTel = String(p.telefono || '').trim();
    if (!rawTel) {
      nuevoTelDisplay = '';
    } else {
      var telNorm = normalizePhone(rawTel);
      if (!telNorm) {
        return jsonOut('validation_error', 'WhatsApp del cliente inválido.');
      }
      nuevoTelDisplay = formatPhoneForSheet(telNorm);
    }
  }

  var nuevaAgencia = p.agencia_envio !== undefined ? sanitizeCell(String(p.agencia_envio || 'Retiro en Tienda').trim()) : ventaMatch.agencia;
  var nuevaDireccion = p.direccion !== undefined ? sanitizeCell(String(p.direccion || 'Retiro en Tienda').trim()) : ventaMatch.direccion;
  var nuevaFechaLimite = p.fecha_limite !== undefined ? String(p.fecha_limite || '').trim() : ventaMatch.fechaLimite;
  var nuevaNota = p.nota !== undefined ? sanitizeCell(String(p.nota || '').trim()) : ventaMatch.nota;

  var nuevoVendedor = ventaMatch.vendedor;
  if (p.vendedor !== undefined && String(p.vendedor || '').trim() !== '') {
    if (!allowAdminFields && sanitizeCell(String(p.vendedor).trim()) !== ventaMatch.vendedor) {
      return jsonOut('unauthorized', 'Solo el rol ADMIN puede reasignar el vendedor de una venta.');
    }
    if (allowAdminFields) {
      nuevoVendedor = sanitizeCell(String(p.vendedor).trim());
    }
  }

  // 2. Si el ADMIN reemplaza prendas / tallas / precios / descuento / envío en una venta abierta
  var bal = _computeOrderPaidAndBalance(ss, codigo, [ventaMatch]);
  var nuevoTotalUSD = bal.totalUSD;
  var nuevoSaldoUSD = roundMoney2(Math.max(0, nuevoTotalUSD - bal.abonadoUSD));
  var nuevoProductosTexto = ventaMatch.productos;
  var estadoFinal = ventaMatch.estado;
  var puntosAcreditados = 0;

  if (replaceItems) {
    var rawItems = Array.isArray(p.items) ? p.items : [];
    if (rawItems.length === 0 || rawItems.length > 30) {
      return jsonOut('validation_error', 'La venta debe tener entre 1 y 30 artículos.');
    }

    var catalogById = {};
    var catSheet = ss.getSheetByName(SHEETS.CATALOGO);
    if (catSheet && catSheet.getLastRow() >= 2) {
      var hmC = getHeaderMap(catSheet);
      var colCId = findColIndex(hmC, ['id', 'sku', 'codigo'], 0);
      var colCNom = findColIndex(hmC, ['nombre', 'producto', 'titulo'], 1);
      var colCPrec = findColIndex(hmC, ['preciousd', 'precio_usd', 'precio'], 3);
      var catRows = catSheet.getRange(2, 1, catSheet.getLastRow() - 1, Math.max(hmC.count, 4)).getValues();
      for (var c = 0; c < catRows.length; c++) {
        var cid = String(catRows[c][colCId] || '').trim();
        if (!cid) continue;
        catalogById[cid.toLowerCase()] = {
          id: cid,
          nombre: String(catRows[c][colCNom] || cid).trim(),
          precioUSD: roundMoney2(parseMoney(catRows[c][colCPrec]))
        };
      }
    }

    var subtotalUSD = 0;
    var itemsConStock = [];
    var descripcionPartes = [];

    for (var i = 0; i < rawItems.length; i++) {
      var it = rawItems[i] || {};
      var itemId = String(it.id || '').trim();
      var catMatch = itemId ? catalogById[itemId.toLowerCase()] : null;
      var nombreIt = sanitizeCell(String(it.nombre || (catMatch ? catMatch.nombre : '')).trim());
      var tallaIt = sanitizeCell(String(it.talla || '').trim());
      var cantidadIt = parseInt(it.cantidad, 10);
      var precioIt = roundMoney2(
        it.precio_usd !== undefined && it.precio_usd !== null && it.precio_usd !== ''
          ? parseMoney(it.precio_usd)
          : catMatch
            ? catMatch.precioUSD
            : 0
      );

      if (!nombreIt) {
        return jsonOut('validation_error', 'Uno de los artículos editados no tiene nombre válido.');
      }
      if (!cantidadIt || cantidadIt < 1 || cantidadIt > 50) {
        return jsonOut('validation_error', 'Cantidad inválida para "' + nombreIt + '" (1 a 50).');
      }
      if (precioIt <= 0) {
        return jsonOut('validation_error', 'El precio USD para "' + nombreIt + '" debe ser mayor a 0.');
      }

      subtotalUSD = roundMoney2(subtotalUSD + precioIt * cantidadIt);
      var tallaTxt = tallaIt ? ' (Talla: ' + tallaIt + ')' : '';
      descripcionPartes.push(cantidadIt + 'x ' + nombreIt + tallaTxt + ' [$' + precioIt.toFixed(2) + ']');

      var descontarStock = it.descontar_stock !== false && Boolean(itemId && catMatch);
      if (descontarStock) {
        itemsConStock.push({
          id: catMatch.id,
          nombre: catMatch.nombre,
          talla: tallaIt,
          cantidad: cantidadIt
        });
      }
    }

    var descUSD = roundMoney2(Math.max(0, parseMoney(p.descuento_usd || 0)));
    var envUSD = roundMoney2(Math.max(0, parseMoney(p.envio_usd || 0)));
    nuevoTotalUSD = roundMoney2(subtotalUSD - descUSD + envUSD);
    if (nuevoTotalUSD <= 0) {
      return jsonOut('validation_error', 'El nuevo total de la venta debe ser mayor a $0.00 USD.');
    }
    if (nuevoTotalUSD + 0.001 < bal.abonadoUSD) {
      return jsonOut(
        'validation_error',
        'El nuevo total ($' +
          nuevoTotalUSD.toFixed(2) +
          ') no puede ser menor a lo ya abonado ($' +
          bal.abonadoUSD.toFixed(2) +
          '). Si debes devolver dinero, utiliza el estado Reembolsado.'
      );
    }

    // Intercambio atómico de reservas con rollback automático si falta stock en los nuevos artículos
    var prevReservations = [];
    var resSheetPrev = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
    if (resSheetPrev && resSheetPrev.getLastRow() >= 2) {
      var prevRows = resSheetPrev.getRange(2, 1, resSheetPrev.getLastRow() - 1, 6).getValues();
      for (var pr = 0; pr < prevRows.length; pr++) {
        if (String(prevRows[pr][0] || '').trim().toUpperCase() !== codigo) continue;
        var prSt = String(prevRows[pr][5] || '').trim().toUpperCase();
        if (prSt === 'RESERVADO' || prSt === 'CONFIRMADO') {
          prevReservations.push({
            id: String(prevRows[pr][1] || '').trim(),
            nombre: String(prevRows[pr][2] || '').trim(),
            talla: String(prevRows[pr][3] || '').trim(),
            cantidad: Math.max(0, parseInt(prevRows[pr][4], 10) || 0)
          });
        }
      }
    }

    _releaseInventoryUnlocked(ss, codigo);
    if (itemsConStock.length > 0) {
      var newStockRes = _reserveInventoryUnlocked(ss, codigo, itemsConStock, { allowAppend: true });
      if (!newStockRes.ok) {
        if (prevReservations.length > 0) {
          try {
            _reserveInventoryUnlocked(ss, codigo, prevReservations, { allowAppend: true });
          } catch (rbErr) {
            Logger.log('MAVIKO edit rollback stock error (' + codigo + '): ' + rbErr.message);
          }
        }
        return jsonOut('validation_error', newStockRes.message);
      }
    }

    nuevoProductosTexto = descripcionPartes.join(' | ');
    nuevoSaldoUSD = roundMoney2(Math.max(0, nuevoTotalUSD - bal.abonadoUSD));

    if (nuevoTotalUSD !== bal.totalUSD) {
      changes.push('Total: $' + bal.totalUSD.toFixed(2) + ' -> $' + nuevoTotalUSD.toFixed(2));
    }
    if (nuevoProductosTexto !== ventaMatch.productos) {
      changes.push('Productos actualizados');
    }

    sheetV.getRange(rowNum, ventaMatch.colTotal + 1).setValue(nuevoTotalUSD);
    if (ventaMatch.tasaBCV > 0 && ventaMatch.colTotalBS !== -1) {
      sheetV.getRange(rowNum, ventaMatch.colTotalBS + 1).setValue(roundMoney2(nuevoTotalUSD * ventaMatch.tasaBCV));
    }
    sheetV.getRange(rowNum, ventaMatch.colProductos + 1).setValue(sanitizeCell(nuevoProductosTexto));
    sheetV.getRange(rowNum, abonoCols.colAbonado + 1).setValue(bal.abonadoUSD);
    sheetV.getRange(rowNum, abonoCols.colSaldo + 1).setValue(nuevoSaldoUSD);
  }

  // 3. Escribir cambios de cliente / entrega / notas (sin tocar jamás Col Q comision_usd)
  if (nuevoCliente !== ventaMatch.cliente && ventaMatch.colCliente !== -1) {
    sheetV.getRange(rowNum, ventaMatch.colCliente + 1).setValue(nuevoCliente);
    changes.push('Cliente: ' + ventaMatch.cliente + ' -> ' + nuevoCliente);
  }
  if (nuevoTelDisplay !== ventaMatch.telefono && ventaMatch.colTelefono !== -1) {
    sheetV.getRange(rowNum, ventaMatch.colTelefono + 1).setValue(nuevoTelDisplay);
    changes.push('Teléfono actualizado');
  }
  if (nuevaAgencia !== ventaMatch.agencia && ventaMatch.colAgencia !== -1) {
    sheetV.getRange(rowNum, ventaMatch.colAgencia + 1).setValue(nuevaAgencia);
    changes.push('Entrega: ' + ventaMatch.agencia + ' -> ' + nuevaAgencia);
  }
  if (nuevaDireccion !== ventaMatch.direccion && ventaMatch.colDireccion !== -1) {
    sheetV.getRange(rowNum, ventaMatch.colDireccion + 1).setValue(nuevaDireccion);
    changes.push('Dirección actualizada');
  }
  if (nuevoVendedor !== ventaMatch.vendedor && ventaMatch.colVendedor !== -1) {
    sheetV.getRange(rowNum, ventaMatch.colVendedor + 1).setValue(nuevoVendedor);
    changes.push('Vendedor: ' + ventaMatch.vendedor + ' -> ' + nuevoVendedor);
  }
  if (nuevaFechaLimite !== ventaMatch.fechaLimite && abonoCols.colFechaLimite !== -1) {
    sheetV.getRange(rowNum, abonoCols.colFechaLimite + 1).setValue(nuevaFechaLimite);
    changes.push('Fecha límite: ' + (ventaMatch.fechaLimite || '—') + ' -> ' + (nuevaFechaLimite || '—'));
  }
  var targetColNota = abonoCols.colNotas !== -1 ? abonoCols.colNotas : !abonoCols.colQIsComision ? 16 : -1;
  if (nuevaNota !== ventaMatch.nota && targetColNota !== -1) {
    sheetV.getRange(rowNum, targetColNota + 1).setValue(nuevaNota);
    changes.push('Nota actualizada');
  }

  SpreadsheetApp.flush();

  // 4. Si tras ajustar el total quedó liquidado el 100% con lo ya abonado, cerrar automáticamente
  if (replaceItems && bal.abonadoUSD > 0 && nuevoSaldoUSD <= 0.009) {
    var confEdit = JSON.parse(
      _confirmPaymentUnlocked(ss, {
        codigo_pedido: codigo,
        operador: operador,
        motivo: 'Saldo cubierto al 100% tras edición de venta',
        _fromInstallmentCompletion: true
      }).getContent()
    );
    estadoFinal = 'Pago confirmado';
    puntosAcreditados = Number((confEdit.data && confEdit.data.puntosAcreditados) || 0);
  }

  recordAudit(
    ss,
    'ORDER_EDITED',
    codigo,
    operador,
    changes.length > 0 ? changes.join(' | ') : 'Edición confirmada sin cambios visibles'
  );

  return jsonOut('success', 'Venta ' + codigo + ' actualizada correctamente.', {
    codigo_pedido: codigo,
    cliente: nuevoCliente,
    telefono: nuevoTelDisplay,
    agencia: nuevaAgencia,
    direccion: nuevaDireccion,
    vendedor: nuevoVendedor,
    fechaLimite: nuevaFechaLimite,
    nota: nuevaNota,
    productos: nuevoProductosTexto,
    totalUSD: nuevoTotalUSD,
    abonadoUSD: bal.abonadoUSD,
    saldoPendienteUSD: nuevoSaldoUSD,
    estado: estadoFinal,
    puntosAcreditados: puntosAcreditados,
    changes: changes
  });
}

function _updateStatusUnlocked(ss, p) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  var nuevoEstado = String(p.estado || '').trim();
  var operador = String(p.operador || 'ADMIN');
  var motivo = String(p.motivo || '').trim();

  if (ORDER_STATES.indexOf(nuevoEstado) === -1) {
    return jsonOut('validation_error', 'Estado inválido: ' + nuevoEstado);
  }

  // Corrección 3: Delegación directa a funciones internas sin re-adquirir LockService
  if (nuevoEstado === 'Pago confirmado') {
    return _confirmPaymentUnlocked(ss, p);
  }
  if (nuevoEstado === 'Cancelado' || nuevoEstado === 'Reembolsado') {
    return _cancelOrRefundUnlocked(ss, p, nuevoEstado);
  }

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) {
    return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
  }
  var primary = matches[0];
  var estadoAnterior = primary.estado;

  var check = validateStateTransition(estadoAnterior, nuevoEstado, {
    exceptionalOverride: Boolean(p.exceptional_override),
    motivo: motivo
  });
  if (!check.allowed) {
    return jsonOut('validation_error', check.message);
  }

  for (var i = 0; i < matches.length; i++) {
    var m = matches[i];
    if (m.colEstado !== -1) {
      m.sheet.getRange(m.rowNumber, m.colEstado + 1).setValue(nuevoEstado);
    }
    if (p.guia && m.colGuia !== -1) {
      m.sheet.getRange(m.rowNumber, m.colGuia + 1).setValue(sanitizeCell(p.guia));
    }
  }
  SpreadsheetApp.flush();

  recordAudit(
    ss,
    check.exceptional ? 'ADMIN_EXCEPTIONAL_STATUS_OVERRIDE' : 'ADMIN_UPDATE_STATUS',
    codigo,
    operador,
    estadoAnterior + ' -> ' + nuevoEstado + (motivo ? ' | Motivo: ' + motivo : '')
  );

  return jsonOut('success', 'Estado actualizado.', {
    codigo_pedido: codigo,
    estado_anterior: estadoAnterior,
    estado: nuevoEstado,
    guia: p.guia || null,
    exceptional: Boolean(check.exceptional)
  });
}

function _cancelOrRefundUnlocked(ss, p, targetState) {
  var codigo = String(p.codigo_pedido || '').trim().toUpperCase();
  var operador = String(p.operador || 'ADMIN');
  var motivo = String(p.motivo || '').trim();

  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) {
    return jsonOut('not_found', 'Pedido no encontrado: ' + codigo);
  }
  var primary = matches[0];
  var estadoAnterior = primary.estado;

  var check = validateStateTransition(estadoAnterior, targetState, {
    allowIdempotentSame: false
  });
  if (!check.allowed) {
    return jsonOut('validation_error', check.message);
  }

  for (var i = 0; i < matches.length; i++) {
    if (matches[i].colEstado !== -1) {
      matches[i].sheet.getRange(matches[i].rowNumber, matches[i].colEstado + 1).setValue(targetState);
    }
  }

  var telNorm = normalizePhone(primary.telefono);
  var puntosRevertidos = 0;
  var ledger = ss.getSheetByName(SHEETS.POINTS_LEDGER);
  if (telNorm && ledger && ledger.getLastRow() >= 2) {
    var rows = ledger.getRange(2, 1, ledger.getLastRow() - 1, 6).getValues();
    var creditTxId = 'ORDER-CREDIT-' + codigo;
    var legacyTxId = 'LEGACY-VENTA-' + codigo;
    var creditedPts = 0;
    for (var k = 0; k < rows.length; k++) {
      var tx = String(rows[k][0]).trim();
      if (tx === creditTxId || tx === legacyTxId) {
        creditedPts = Number(rows[k][5] || 0);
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
        motivo || 'Reverso automático por ' + targetState
      );
      if (reversed) puntosRevertidos = creditedPts;
    }
  }

  for (var mIdx = 0; mIdx < matches.length; mIdx++) {
    if (matches[mIdx].colPuntos !== -1) {
      matches[mIdx].sheet.getRange(matches[mIdx].rowNumber, matches[mIdx].colPuntos + 1).setValue(0);
    }
  }

  finalizeCouponForOrder(ss, codigo, 'Disponible');
  var stockRestaurado = _releaseInventoryUnlocked(ss, codigo);
  SpreadsheetApp.flush();

  recordAudit(
    ss,
    'ADMIN_' + targetState.toUpperCase(),
    codigo,
    operador,
    estadoAnterior +
      ' -> ' +
      targetState +
      ' | Puntos revertidos: ' +
      puntosRevertidos +
      ' | Stock restaurado: ' +
      stockRestaurado +
      (motivo ? ' | Motivo: ' + motivo : '')
  );

  return jsonOut('success', 'Pedido marcado como ' + targetState + '.', {
    codigo_pedido: codigo,
    estado_anterior: estadoAnterior,
    estado: targetState,
    puntosRevertidos: puntosRevertidos,
    stockRestaurado: stockRestaurado
  });
}

function _adjustPointsUnlocked(ss, p) {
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
}

function _manageCouponUnlocked(ss, p) {
  var sheet = getSheetStrict(ss, SHEETS.CUPONES);
  var op = String(p.operacion || 'create');
  var codigo = String(p.codigo || '').trim().toUpperCase();
  var operador = String(p.operador || 'ADMIN');
  var cols = getCouponColumns(sheet);

  if (op === 'create') {
    if (sheet.getLastRow() >= 2) {
      var existing = sheet.getRange(2, cols.colCod + 1, sheet.getLastRow() - 1, 1).getValues();
      for (var i = 0; i < existing.length; i++) {
        if (String(existing[i][0] || '').trim().toUpperCase() === codigo) {
          return jsonOut('validation_error', 'Ya existe un cupón con el código ' + codigo + '.');
        }
      }
    }

    var row = [
      nowCaracasIso(),
      codigo,
      p.telefono_normalizado || '',
      p.restricciones || '',
      Number(p.descuento_usd || 0),
      Number(p.min_compra_usd || 0),
      p.vence || '',
      'Disponible',
      '',
      ''
    ];
    escribirEnPrimeraFilaVacia(sheet, row);
    recordAudit(ss, 'ADMIN_CREATE_COUPON', codigo, operador, 'Descuento USD: ' + p.descuento_usd);
    return jsonOut('success', 'Cupón creado.', { codigo: codigo, estado: 'Disponible' });
  }

  var nuevoEstado = String(p.estado || '').trim();
  if (COUPON_STATES.indexOf(nuevoEstado) === -1) {
    return jsonOut('validation_error', 'Estado de cupón inválido.');
  }
  if (sheet.getLastRow() < 2) {
    return jsonOut('not_found', 'Cupón no encontrado.');
  }
  var numCols = Math.max(cols.hm.count, 8);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();
  for (var r = 0; r < rows.length; r++) {
    if (String(rows[r][cols.colCod] || '').trim().toUpperCase() === codigo) {
      sheet.getRange(r + 2, cols.colEstado + 1).setValue(nuevoEstado);
      SpreadsheetApp.flush();
      recordAudit(ss, 'ADMIN_UPDATE_COUPON', codigo, operador, 'Estado: ' + nuevoEstado);
      return jsonOut('success', 'Estado del cupón actualizado.', { codigo: codigo, estado: nuevoEstado });
    }
  }
  return jsonOut('not_found', 'Cupón no encontrado.');
}

function _verifyAccountEmailUnlocked(ss, p) {
  var telNorm = normalizePhone(p.telefono_normalizado);
  var email = String(p.email || '').trim().toLowerCase();
  var verified = p.verified !== false;
  var operador = String(p.operador || 'ADMIN');
  var motivo = String(p.motivo || 'Verificación administrativa de correo').trim();

  if (!telNorm || !isValidEmailFormat(email)) {
    return jsonOut('validation_error', 'Teléfono y correo electrónico válidos son requeridos.');
  }

  var sheet = getOrCreateAuxSheet(ss, SHEETS.ACCOUNT_BINDINGS, ACCOUNT_BINDINGS_HEADERS);
  var nowIso = nowCaracasIso();
  var flag = verified ? 'SI' : 'NO';

  // Actualizar fila existente para este teléfono si ya existe
  if (sheet.getLastRow() >= 2) {
    var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, 6).getValues();
    for (var i = 0; i < rows.length; i++) {
      if (normalizePhone(rows[i][0]) === telNorm) {
        sheet.getRange(i + 2, 1, 1, 6).setValues([[telNorm, email, flag, operador, nowIso, sanitizeCell(motivo)]]);
        SpreadsheetApp.flush();
        recordAudit(
          ss,
          'ADMIN_VERIFY_ACCOUNT_EMAIL',
          '***' + telNorm.slice(-4),
          operador,
          'Email: ' + maskEmailAddress(email) + ' | Verificado: ' + flag
        );
        return jsonOut('success', 'Vinculación de correo actualizada.', {
          telefono_masked: '***' + telNorm.slice(-4),
          email_masked: maskEmailAddress(email),
          verified: verified
        });
      }
    }
  }

  escribirEnPrimeraFilaVacia(sheet, [telNorm, email, flag, operador, nowIso, motivo]);
  recordAudit(
    ss,
    'ADMIN_VERIFY_ACCOUNT_EMAIL',
    '***' + telNorm.slice(-4),
    operador,
    'Email: ' + maskEmailAddress(email) + ' | Verificado: ' + flag
  );
  return jsonOut('success', 'Correo verificado y vinculado a la cuenta.', {
    telefono_masked: '***' + telNorm.slice(-4),
    email_masked: maskEmailAddress(email),
    verified: verified
  });
}

// ======================== MIGRACIÓN IDEMPOTENTE DE PUNTOS HISTÓRICOS ========================

function migrarPuntosHistoricosAPointsLedger() {
  var ss = getSpreadsheet();
  var importados = 0;

  var sheetVentas = ss.getSheetByName(SHEETS.VENTAS);
  if (sheetVentas && sheetVentas.getLastRow() >= 2) {
    var rowsV = sheetVentas.getRange(2, 1, sheetVentas.getLastRow() - 1, 15).getValues();
    for (var i = 0; i < rowsV.length; i++) {
      var idVenta = String(rowsV[i][0] || '').trim().toUpperCase();
      var telNorm = normalizePhone(rowsV[i][3]);
      var estado = String(rowsV[i][12] || '');
      var pts = parseInt(rowsV[i][14] || 0, 10) || 0;
      var esConfirmado =
        estado === 'Pago confirmado' ||
        estado === 'En preparación' ||
        estado === 'Enviado' ||
        estado === 'Entregado' ||
        estado.indexOf('Pago confirmado') === 0;
      if (idVenta && telNorm && pts > 0 && esConfirmado) {
        if (
          grantPointsLedgerEntry(
            ss,
            'LEGACY-VENTA-' + idVenta,
            telNorm,
            idVenta,
            'COMPRA_CONFIRMADA',
            pts,
            'MIGRACION_V2',
            'Importación histórica confirmada'
          )
        ) {
          importados++;
        }
      }
    }
  }

  var sheetSusc = ss.getSheetByName(SHEETS.SUSCRIPTORES);
  if (sheetSusc && sheetSusc.getLastRow() >= 2) {
    var rowsS = sheetSusc.getRange(2, 1, sheetSusc.getLastRow() - 1, 5).getValues();
    for (var j = 0; j < rowsS.length; j++) {
      var telS = normalizePhone(rowsS[j][2]);
      var ptsS = parseInt(rowsS[j][4] || 10, 10) || 10;
      if (telS && ptsS > 0) {
        if (
          grantPointsLedgerEntry(
            ss,
            'WELCOME-' + telS,
            telS,
            '',
            'BIENVENIDA_VIP',
            ptsS,
            'MIGRACION_V2',
            'Bono de bienvenida histórico'
          )
        ) {
          importados++;
        }
      }
    }
  }

  recordAudit(ss, 'MIGRATE_LEGACY_POINTS', 'POINTS_LEDGER', 'ADMIN', 'Registros importados: ' + importados);
  return importados;
}

// ======================== MENÚ ADMINISTRATIVO EN GOOGLE SHEETS ========================

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('MAVIKO Admin')
      .addItem('Nueva Venta Directa (POS / Abonos)', 'mavikoAbrirModalVentaDirecta')
      .addItem('Agregar producto(s) a venta abierta seleccionada', 'mavikoAbrirModalAgregarProductos')
      .addItem('Registrar Abono a fila seleccionada', 'mavikoAbrirModalRegistrarAbono')
      .addItem('Ver Estado de Cuenta / Abonos de fila', 'mavikoVerEstadoCuentaFila')
      .addItem('Generar / Ver Recibo PDF de fila seleccionada', 'mavikoAbrirModalReciboFila')
      .addSeparator()
      .addItem('Confirmar pago de fila seleccionada (+Puntos)', 'mavikoConfirmarPagoFilaSeleccionada')
      .addItem('Cancelar pedido de fila seleccionada (-Puntos / +Stock)', 'mavikoCancelarFilaSeleccionada')
      .addItem('Reembolsar pedido de fila seleccionada (-Puntos / +Stock)', 'mavikoReembolsarFilaSeleccionada')
      .addSeparator()
      .addItem('1. Inicializar hojas auxiliares, Abonos y Staff (v2.4)', 'mavikoInicializarHojasAuxiliares')
      .addItem('2. Migrar puntos históricos confirmados (idempotente)', 'mavikoEjecutarMigracionPuntos')
      .addItem('3. Vincular y verificar correo de cliente (OTP)', 'mavikoVincularCorreoCliente')
      .addItem('4. Gestionar Usuarios Staff / Vendedores (/admin)', 'mavikoAbrirModalStaffUsers')
      .addItem('5. Limpiar reservas huérfanas de stock', 'mavikoLimpiarReservasHuerfanas')
      .addSeparator()
      .addItem('📊 Enviar Resumen Diario Operativo ahora', 'mavikoEnviarResumenDiarioManual')
      .addItem('⏰ Activar Resumen Diario automático (8:00 AM)', 'mavikoActivarResumenDiario8AM')
      .addItem('🔕 Desactivar Resumen Diario automático', 'mavikoDesactivarResumenDiario')
      .addToUi();
  } catch (e) {}
}

function mavikoInicializarHojasAuxiliares() {
  var ss = getSpreadsheet();
  getOrCreateAuxSheet(ss, SHEETS.ABONOS, ABONOS_PAGOS_HEADERS);
  getOrCreateAuxSheet(ss, SHEETS.STAFF_USERS, STAFF_USERS_HEADERS);
  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  if (sheetV && sheetV.getLastRow() >= 1) {
    ensureRegistroVentasAbonoColumns(sheetV);
  }
  getOrCreateAuxSheet(ss, SHEETS.OTP, [
    'Telefono_Norm', 'OTP_Hash', 'OTP_Salt', 'Expires_At_ISO', 'Attempts', 'Max_Attempts', 'Used', 'Created_At_ISO'
  ]);
  getOrCreateAuxSheet(ss, SHEETS.ACCOUNT_BINDINGS, ACCOUNT_BINDINGS_HEADERS);
  getOrCreateAuxSheet(ss, SHEETS.REVOKED_SESSIONS, REVOKED_SESSIONS_HEADERS);
  getOrCreateAuxSheet(ss, SHEETS.IDEMPOTENCY, IDEMPOTENCY_HEADERS);
  getOrCreateAuxSheet(ss, SHEETS.INVENTORY_RESERVATIONS, INVENTORY_RESERVATION_HEADERS);
  getOrCreateAuxSheet(ss, SHEETS.POINTS_LEDGER, [
    'Tx_ID', 'Fecha_ISO', 'Telefono_Norm', 'Codigo_Pedido', 'Tipo', 'Puntos', 'Operador', 'Nota'
  ]);
  getOrCreateAuxSheet(ss, SHEETS.AUDIT, ['Fecha_ISO', 'Accion', 'Entidad_ID', 'Operador', 'Detalle']);
  SpreadsheetApp.getUi().alert(
    'Hojas auxiliares v2.4 verificadas/creadas (incluyendo Abonos_Pagos, Staff_Users y columnas Abonado_USD / Saldo_Pendiente_USD / Fecha_Limite / Recibo_PDF en Registro_Ventas) sin alterar tus columnas A-Q.'
  );
}

function mavikoEjecutarMigracionPuntos() {
  var count = migrarPuntosHistoricosAPointsLedger();
  SpreadsheetApp.getUi().alert('Migración completada sin duplicados. Registros importados a Points_Ledger: ' + count);
}

function mavikoVincularCorreoCliente() {
  var ui = SpreadsheetApp.getUi();
  var telPrompt = ui.prompt('Vincular Correo Verificado', 'Ingresa el WhatsApp del cliente (Ej: 04121234567):', ui.ButtonSet.OK_CANCEL);
  if (telPrompt.getSelectedButton() !== ui.Button.OK) return;
  var emailPrompt = ui.prompt('Vincular Correo Verificado', 'Ingresa el correo electrónico verificado del cliente:', ui.ButtonSet.OK_CANCEL);
  if (emailPrompt.getSelectedButton() !== ui.Button.OK) return;
  var userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  var res = handleAdminVerifyAccountEmail({
    telefono_normalizado: telPrompt.getResponseText(),
    email: emailPrompt.getResponseText(),
    verified: true,
    operador: userEmail,
    motivo: 'Verificación manual desde Sheets UI'
  });
  ui.alert(JSON.parse(res.getContent()).message);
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
  var defaultCodCol = sheet.getName() === SHEETS.ENCARGOS ? 12 : 0;
  var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id'], defaultCodCol);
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
  var defaultCodCol = sheet.getName() === SHEETS.ENCARGOS ? 12 : 0;
  var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id'], defaultCodCol);
  var codigo = String(sheet.getRange(row, colCod + 1).getValue() || '').trim();
  if (!codigo) {
    ui.alert('La fila seleccionada no tiene código de pedido.');
    return;
  }
  var userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  var res = handleAdminCancelOrRefund({ codigo_pedido: codigo, operador: userEmail, motivo: 'Desde Sheets UI' }, estadoDestino);
  ui.alert(JSON.parse(res.getContent()).message);
}

// ======================== FORMULARIOS UI (VENTAS DIRECTAS Y ABONOS) ========================

function mavikoSafeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function mavikoObtenerCatalogoParaModal() {
  var ss = getSpreadsheet();
  var catSheet = ss.getSheetByName(SHEETS.CATALOGO);
  if (!catSheet || catSheet.getLastRow() < 2) return [];

  var hm = getHeaderMap(catSheet);
  var colId = findColIndex(hm, ['id', 'sku', 'codigo'], 0);
  var colNombre = findColIndex(hm, ['nombre', 'producto', 'titulo'], 1);
  var colPrecio = findColIndex(hm, ['preciousd', 'precio_usd', 'precio'], 3);
  var colStock = findColIndex(hm, ['stock_tallas', 'stock', 'disponibilidad'], 5);
  var colActivo = findColIndex(hm, ['activo', 'disponible_web', 'publicado'], -1);

  var numCols = Math.max(hm.count, colStock + 1, colActivo + 1, 6);
  var numRows = catSheet.getLastRow() - 1;
  var rows = catSheet.getRange(2, 1, numRows, numCols).getValues();
  var stockRange = catSheet.getRange(2, colStock + 1, numRows, 1);
  var stockFormulas = typeof stockRange.getFormulas === 'function' ? stockRange.getFormulas() : [];
  var activeReservedMap = _getActiveReservedInventoryMap(ss);

  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var id = String(rows[i][colId] || '').trim();
    var nombre = String(rows[i][colNombre] || '').trim();
    if (!id || !nombre) continue;
    var activeVal = colActivo !== -1 ? String(rows[i][colActivo] || '').trim().toUpperCase() : 'SI';
    if (activeVal === 'NO' || activeVal === 'FALSE' || activeVal === '0' || activeVal === 'INACTIVO') continue;

    var precioUSD = roundMoney2(parseMoney(rows[i][colPrecio]));
    var rawFormula = stockFormulas[i] && stockFormulas[i][0] ? String(stockFormulas[i][0]).trim() : '';
    var hasFormula = rawFormula.indexOf('=') === 0;
    var parsed = parseStockTallasCell(rows[i][colStock]);
    var pidLow = id.toLowerCase();
    var tallas = [];
    var stockTotal = 0;

    if (parsed.mode === 'integer') {
      var avail = hasFormula ? Math.max(0, parsed.total - (activeReservedMap[pidLow + '||*'] || 0)) : parsed.total;
      stockTotal = avail;
      tallas.push({ talla: 'Única', qty: avail });
    } else {
      for (var t = 0; t < parsed.entries.length; t++) {
        var tName = String(parsed.entries[t].talla || '').trim();
        var qty = parsed.entries[t].qty;
        if (hasFormula) {
          qty = Math.max(0, qty - (activeReservedMap[pidLow + '||' + tName.toLowerCase()] || 0));
        }
        stockTotal += qty;
        tallas.push({ talla: tName, qty: qty });
      }
    }

    out.push({
      id: id,
      nombre: nombre,
      precioUSD: precioUSD,
      stockTotal: stockTotal,
      tallas: tallas
    });
  }
  return out;
}

function mavikoObtenerResumenFilaSeleccionada() {
  var ss = getSpreadsheet();
  var sheet = SpreadsheetApp.getActiveSheet();
  var sheetName = sheet.getName();
  if (sheetName !== SHEETS.VENTAS && sheetName !== SHEETS.ENCARGOS) {
    return { ok: false, message: 'Selecciona primero una fila dentro de la hoja Registro_Ventas o Encargos_Web.' };
  }
  var range = sheet.getActiveRange();
  var row = range ? range.getRow() : 0;
  if (row < 2) {
    return { ok: false, message: 'Selecciona una fila de venta válida (fila 2 o superior).' };
  }
  var hm = getHeaderMap(sheet);
  var defaultCodCol = sheetName === SHEETS.ENCARGOS ? 12 : 0;
  var colCod = findColIndex(hm, ['id_venta', 'codigo_pedido', 'id_encargo', 'codigo', 'id'], defaultCodCol);
  var codigo = String(sheet.getRange(row, colCod + 1).getValue() || '').trim().toUpperCase();
  if (!codigo) {
    return { ok: false, message: 'La fila seleccionada no tiene código de venta/pedido.' };
  }
  var matches = findAllOrderRowsAcrossSheets(ss, codigo);
  if (matches.length === 0) {
    return { ok: false, message: 'No se encontró la venta con código ' + codigo + '.' };
  }
  var primary = matches[0];
  var bal = _computeOrderPaidAndBalance(ss, codigo, matches);
  return {
    ok: true,
    codigo: codigo,
    cliente: primary.cliente,
    telefono: primary.telefono,
    productos: primary.productos,
    estado: primary.estado,
    fechaLimite: primary.fechaLimite || '',
    totalUSD: bal.totalUSD,
    abonadoUSD: bal.abonadoUSD,
    saldoPendienteUSD: bal.saldoPendienteUSD,
    historial: bal.abInfo.historial
  };
}

function mavikoUiCrearVentaDirecta(formData) {
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var payload = formData || {};
  payload.operador = userEmail;
  var res = handleAdminCreateDirectSale(payload);
  return JSON.parse(res.getContent());
}

function mavikoUiRegistrarAbono(formData) {
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var payload = formData || {};
  payload.operador = userEmail;
  var res = handleAdminRegisterInstallment(payload);
  return JSON.parse(res.getContent());
}

function mavikoUiAgregarProductosVenta(formData) {
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var payload = formData || {};
  payload.operador = userEmail;
  var res = handleAdminAddItemsToOrder(payload);
  return JSON.parse(res.getContent());
}

function mavikoAbrirModalAgregarProductos() {
  var ui = SpreadsheetApp.getUi();
  var info = mavikoObtenerResumenFilaSeleccionada();
  if (!info.ok) {
    ui.alert(info.message);
    return;
  }
  var openStates = ['Pendiente de pago', 'Pendiente por verificar pago', 'Pago reportado', 'Pago en revisión', 'Pago parcial'];
  if (openStates.indexOf(info.estado) === -1) {
    ui.alert(
      'La venta ' +
        info.codigo +
        ' tiene estado "' +
        info.estado +
        '". Solo se pueden sumar productos a ventas abiertas (Pendiente / Pago parcial).'
    );
    return;
  }

  var catalog = mavikoObtenerCatalogoParaModal();
  var html = [
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">',
    '<style>',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#FAF8F5;color:#141413;font-size:13px}',
    'h2{margin:0 0 4px;font-size:17px}',
    '.sub{margin:0 0 12px;color:#6B665E;font-size:12px}',
    '.card{background:#fff;border:1px solid #E8E3DC;border-radius:14px;padding:12px 14px;margin-bottom:12px}',
    '.card h3{margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#B8532A}',
    '.stats{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center}',
    '.stat{background:#FAF8F5;border:1px solid #E8E3DC;border-radius:10px;padding:8px}',
    '.stat small{display:block;font-size:10px;color:#6B665E;text-transform:uppercase}',
    '.stat strong{font-size:15px}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    '.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}',
    'label{display:block;font-size:11px;font-weight:600;color:#6B665E;margin-bottom:3px}',
    'input,select,textarea{width:100%;padding:7px 9px;border:1px solid #DDD6CC;border-radius:9px;font-size:12.5px;background:#FAF8F5;color:#141413}',
    '.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 14px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer}',
    '.btn-dark{background:#141413;color:#FAF8F5}.btn-accent{background:#B8532A;color:#fff}.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.btn-sm{padding:5px 10px;font-size:11px}',
    '.cart-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 9px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:10px;margin-top:6px;font-size:12px}',
    '.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:#F2EFE9;color:#B8532A}',
    '.summary{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-top:1px dashed #E8E3DC;margin-top:8px}',
    '.err{background:#FEF2F2;border:1px solid #FECACA;color:#991B1B;padding:9px 12px;border-radius:10px;margin-bottom:10px;font-size:12px;display:none}',
    '.ok{background:#F0FDF4;border:1px solid #BBF7D0;color:#166534;padding:12px 14px;border-radius:12px;font-size:12.5px;display:none}',
    'textarea.wa{width:100%;min-height:115px;font-family:monospace;font-size:11.5px;background:#FAF8F5;margin-top:8px}',
    '.row-end{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}',
    '.hidden{display:none}',
    '</style></head><body>',
    '<h2>Sumar Producto(s) · <span style="font-family:monospace;color:#B8532A" id="lblCod"></span></h2>',
    '<p class="sub" id="lblCli"></p>',
    '<div id="errBox" class="err"></div>',
    '<div id="okBox" class="ok"></div>',
    '<div id="formWrap">',
    '  <div class="card">',
    '    <div class="stats">',
    '      <div class="stat"><small>Total Actual</small><strong id="stTotal"></strong></div>',
    '      <div class="stat"><small>Abonado</small><strong id="stAbon" style="color:#166534"></strong></div>',
    '      <div class="stat"><small>Saldo Actual</small><strong id="stSaldo" style="color:#B8532A"></strong></div>',
    '    </div>',
    '  </div>',
    '  <div class="card">',
    '    <h3>1. Productos a Unificar en Esta Cuenta</h3>',
    '    <div class="grid" style="grid-template-columns:2fr 1fr">',
    '      <div><label>Producto del catálogo</label><select id="selProd" onchange="onSelectProd()"></select></div>',
    '      <div><label>Talla / Stock</label><select id="selTalla"></select></div>',
    '    </div>',
    '    <div class="grid3" style="margin-top:8px">',
    '      <div><label>Cantidad</label><input id="inpQty" type="number" min="1" max="50" value="1"></div>',
    '      <div><label>Precio Unit. (USD)</label><input id="inpPrecio" type="number" step="0.01" min="0.01"></div>',
    '      <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-dark" style="width:100%" onclick="addCatalogItem()">+ Agregar</button></div>',
    '    </div>',
    '    <details style="margin-top:8px"><summary style="cursor:pointer;font-size:11px;color:#B8532A;font-weight:600">+ Agregar artículo manual (fuera de catálogo)</summary>',
    '      <div class="grid3" style="margin-top:6px">',
    '        <div><label>Nombre</label><input id="manNom" placeholder="Ej: Bolso adicional"></div>',
    '        <div><label>Talla / Nota</label><input id="manTalla" placeholder="Única"></div>',
    '        <div><label>Precio USD</label><input id="manPrecio" type="number" step="0.01" min="0.01"></div>',
    '      </div>',
    '      <div class="row-end"><button type="button" class="btn btn-soft btn-sm" onclick="addManualItem()">Agregar manual</button></div>',
    '    </details>',
    '    <div id="cartList" style="margin-top:8px"></div>',
    '    <div class="grid" style="margin-top:10px">',
    '      <div><label>Descuento en estos productos (USD)</label><input id="inpDesc" type="number" step="0.01" min="0" value="0" oninput="recalc()"></div>',
    '      <div style="text-align:right;padding-top:14px"><span style="font-size:11px;color:#6B665E">SUMA ADICIONAL: </span><strong id="lblAdd" style="font-size:15px">+$0.00</strong></div>',
    '    </div>',
    '  </div>',
    '  <div class="card">',
    '    <h3>2. Abono Adicional Hoy (Opcional)</h3>',
    '    <div class="grid3">',
    '      <div><label>Tasa BCV</label><input id="inpTasa" type="number" step="0.01" min="0" oninput="onBs()"></div>',
    '      <div><label>Monto Bs</label><input id="inpBs" type="number" step="0.01" min="0" oninput="onBs()"></div>',
    '      <div><label>Abono Extra (USD)</label><input id="inpAbonoUsd" type="number" step="0.01" min="0" value="0" oninput="recalc()"></div>',
    '    </div>',
    '    <div class="grid" style="margin-top:8px">',
    '      <div><label>Método de Pago</label><select id="selMetodo"><option>Pago Móvil</option><option>Zelle</option><option>Efectivo / Divisas</option><option>Binance / USDT</option></select></div>',
    '      <div><label>Referencia</label><input id="inpRef" placeholder="Opcional si abona hoy"></div>',
    '    </div>',
    '    <div class="summary">',
    '      <span style="font-size:12px;color:#6B665E">Nuevo Total: <strong id="lblNewTotal">$0.00</strong></span>',
    '      <strong id="lblNewSaldo" style="font-size:15px;color:#B8532A">Nuevo Saldo: $0.00 USD</strong>',
    '    </div>',
    '  </div>',
    '  <div class="row-end">',
    '    <button type="button" class="btn btn-soft" onclick="google.script.host.close()">Cancelar</button>',
    '    <button type="button" id="btnGuardar" class="btn btn-accent" onclick="guardar()">Unificar a Esta Venta</button>',
    '  </div>',
    '</div>',
    '<script>',
    'var INFO = ' + mavikoSafeJsonForScript(info) + ';',
    'var CATALOG = ' + mavikoSafeJsonForScript(catalog) + ';',
    'var cart = [];',
    'function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}',
    'document.getElementById("lblCod").textContent = INFO.codigo;',
    'document.getElementById("lblCli").textContent = INFO.cliente + (INFO.telefono ? " ("+INFO.telefono+")" : "") + " · Ya lleva: " + INFO.productos;',
    'document.getElementById("stTotal").textContent = "$"+INFO.totalUSD.toFixed(2);',
    'document.getElementById("stAbon").textContent = "$"+INFO.abonadoUSD.toFixed(2);',
    'document.getElementById("stSaldo").textContent = "$"+INFO.saldoPendienteUSD.toFixed(2);',
    'function init(){',
    '  var sel = document.getElementById("selProd");',
    '  if(!CATALOG.length){ sel.innerHTML="<option value=\\"\\">Sin catálogo activo</option>"; return; }',
    '  sel.innerHTML = CATALOG.map(function(p, idx){',
    '    return "<option value=\\""+idx+"\\">"+esc(p.nombre)+" — $"+p.precioUSD.toFixed(2)+" (Disp: "+p.stockTotal+")</option>";',
    '  }).join("");',
    '  onSelectProd();',
    '}',
    'function onSelectProd(){',
    '  var p = CATALOG[parseInt(document.getElementById("selProd").value,10)]; if(!p) return;',
    '  document.getElementById("inpPrecio").value = p.precioUSD.toFixed(2);',
    '  document.getElementById("selTalla").innerHTML = p.tallas.map(function(t){ return "<option value=\\""+esc(t.talla)+"\\">"+esc(t.talla)+" (Stock: "+t.qty+")</option>"; }).join("");',
    '}',
    'function addCatalogItem(){',
    '  var p = CATALOG[parseInt(document.getElementById("selProd").value,10)]; if(!p) return showErr("Selecciona un producto.");',
    '  cart.push({id:p.id,nombre:p.nombre,talla:document.getElementById("selTalla").value,cantidad:parseInt(document.getElementById("inpQty").value,10)||1,precio_usd:parseFloat(document.getElementById("inpPrecio").value)||p.precioUSD,descontar_stock:true});',
    '  renderCart();',
    '}',
    'function addManualItem(){',
    '  var nom=document.getElementById("manNom").value.trim(), talla=document.getElementById("manTalla").value.trim(), pr=parseFloat(document.getElementById("manPrecio").value);',
    '  if(!nom || !(pr>0)) return showErr("Indica nombre y precio USD.");',
    '  cart.push({id:"",nombre:nom,talla:talla,cantidad:1,precio_usd:pr,descontar_stock:false});',
    '  document.getElementById("manNom").value="";document.getElementById("manTalla").value="";document.getElementById("manPrecio").value="";',
    '  renderCart();',
    '}',
    'function removeItem(i){cart.splice(i,1);renderCart();}',
    'function renderCart(){',
    '  document.getElementById("errBox").style.display="none";',
    '  var box=document.getElementById("cartList");',
    '  if(!cart.length){ box.innerHTML="<p style=\\"font-size:11.5px;color:#6B665E;margin:6px 0 0\\">Agrega los productos que se sumarán a esta venta.</p>"; recalc(); return; }',
    '  box.innerHTML = cart.map(function(it,i){',
    '    var sub=(it.precio_usd*it.cantidad).toFixed(2);',
    '    return "<div class=\\"cart-item\\"><div><strong>"+it.cantidad+"x "+esc(it.nombre)+"</strong> "+(it.talla?"("+esc(it.talla)+") ":"")+"<span class=\\"badge\\">"+(it.descontar_stock?"Stock":"Manual")+"</span></div><div style=\\"display:flex;align-items:center;gap:8px\\"><strong>$"+sub+"</strong><button type=\\"button\\" class=\\"btn btn-soft btn-sm\\" onclick=\\"removeItem("+i+")\\">✕</button></div></div>";',
    '  }).join("");',
    '  recalc();',
    '}',
    'function onBs(){',
    '  var bs=parseFloat(document.getElementById("inpBs").value)||0, t=parseFloat(document.getElementById("inpTasa").value)||0;',
    '  if(bs>0 && t>0){ document.getElementById("inpAbonoUsd").value=(bs/t).toFixed(2); recalc(); }',
    '}',
    'function recalc(){',
    '  var sub=cart.reduce(function(a,b){return a+b.precio_usd*b.cantidad;},0);',
    '  var desc=Math.max(0,parseFloat(document.getElementById("inpDesc").value)||0);',
    '  var add=Math.max(0,Math.round((sub-desc)*100)/100);',
    '  var abEx=Math.max(0,parseFloat(document.getElementById("inpAbonoUsd").value)||0);',
    '  var newTot=Math.round((INFO.totalUSD+add)*100)/100;',
    '  var newSal=Math.max(0,Math.round((newTot-INFO.abonadoUSD-abEx)*100)/100);',
    '  document.getElementById("lblAdd").textContent="+$"+add.toFixed(2);',
    '  document.getElementById("lblNewTotal").textContent="$"+newTot.toFixed(2);',
    '  document.getElementById("lblNewSaldo").textContent="Nuevo Saldo: $"+newSal.toFixed(2)+" USD";',
    '}',
    'function showErr(m){var el=document.getElementById("errBox");el.textContent=m;el.style.display="block";}',
    'function guardar(){',
    '  document.getElementById("errBox").style.display="none";',
    '  if(!cart.length) return showErr("Agrega al menos 1 producto para sumar a esta cuenta.");',
    '  var btn=document.getElementById("btnGuardar"); btn.disabled=true; btn.textContent="Actualizando...";',
    '  google.script.run.withSuccessHandler(function(res){',
    '    btn.disabled=false; btn.textContent="Unificar a Esta Venta";',
    '    if(!res || res.status!=="success") return showErr((res&&res.message)||"No se pudo actualizar la venta.");',
    '    var d=res.data;',
    '    var wa="¡Hola "+d.cliente+"! Actualizamos tu cuenta abierta en MAVIKO.\\n\\n"',
    '      +"Código: "+d.codigo_pedido+"\\n"',
    '      +"Agregado: "+d.productosAgregados+" (+$"+Number(d.adicionalUSD).toFixed(2)+")\\n"',
    '      +"Nuevo total unificado: $"+Number(d.nuevoTotalUSD).toFixed(2)+" USD\\n"',
    '      +"Total abonado: $"+Number(d.abonadoUSD).toFixed(2)+" USD\\n"',
    '      +"Nuevo saldo pendiente: $"+Number(d.saldoPendienteUSD).toFixed(2)+" USD";',
    '    document.getElementById("formWrap").classList.add("hidden");',
    '    var ok=document.getElementById("okBox");',
    '    ok.innerHTML="<strong>✓ "+esc(res.message)+"</strong><br>"',
    '      +"Total: $"+Number(d.totalAnteriorUSD).toFixed(2)+" → <strong>$"+Number(d.nuevoTotalUSD).toFixed(2)+" USD</strong> · Abonado: $"+Number(d.abonadoUSD).toFixed(2)+" · Saldo: <strong>$"+Number(d.saldoPendienteUSD).toFixed(2)+" USD</strong>"',
    '      +"<br><label style=\\"margin-top:8px\\">Resumen actualizado para WhatsApp:</label><textarea id=\\"waTxt\\" class=\\"wa\\">"+esc(wa)+"</textarea>"',
    '      +"<div class=\\"row-end\\"><button class=\\"btn btn-soft\\" onclick=\\"copyWa()\\">Copiar resumen</button><button class=\\"btn btn-dark\\" onclick=\\"google.script.host.close()\\">Cerrar</button></div>";',
    '    ok.style.display="block";',
    '  }).withFailureHandler(function(err){',
    '    btn.disabled=false; btn.textContent="Unificar a Esta Venta";',
    '    showErr(err&&err.message?err.message:"Error de conexión.");',
    '  }).mavikoUiAgregarProductosVenta({',
    '    codigo_pedido: INFO.codigo,',
    '    items: cart,',
    '    descuento_usd: parseFloat(document.getElementById("inpDesc").value)||0,',
    '    abono_adicional_usd: parseFloat(document.getElementById("inpAbonoUsd").value)||0,',
    '    monto_bs: parseFloat(document.getElementById("inpBs").value)||0,',
    '    tasa_bcv: parseFloat(document.getElementById("inpTasa").value)||0,',
    '    metodo_pago: document.getElementById("selMetodo").value,',
    '    referencia: document.getElementById("inpRef").value.trim()',
    '  });',
    '}',
    'function copyWa(){var t=document.getElementById("waTxt");t.select();document.execCommand("copy");}',
    'init();renderCart();',
    '</script></body></html>'
  ].join('\n');

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(660).setHeight(650),
    'MAVIKO · Sumar Producto(s) a Venta Abierta'
  );
}

function mavikoAbrirModalVentaDirecta() {
  var catalog = mavikoObtenerCatalogoParaModal();
  var html = [
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">',
    '<style>',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#FAF8F5;color:#141413;font-size:13px}',
    'h2{margin:0 0 4px;font-size:18px;letter-spacing:-0.01em}',
    '.sub{margin:0 0 14px;color:#6B665E;font-size:12px}',
    '.card{background:#fff;border:1px solid #E8E3DC;border-radius:14px;padding:12px 14px;margin-bottom:12px}',
    '.card h3{margin:0 0 10px;font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#B8532A}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    '.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}',
    'label{display:block;font-size:11px;font-weight:600;color:#6B665E;margin-bottom:3px}',
    'input,select,textarea{width:100%;padding:7px 9px;border:1px solid #DDD6CC;border-radius:9px;font-size:12.5px;background:#FAF8F5;color:#141413}',
    'input:focus,select:focus{outline:none;border-color:#B8532A;background:#fff}',
    '.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 14px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer}',
    '.btn-dark{background:#141413;color:#FAF8F5}',
    '.btn-dark:hover{background:#2B2A28}',
    '.btn-accent{background:#B8532A;color:#fff}',
    '.btn-accent:hover{background:#9E4521}',
    '.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.btn-sm{padding:5px 10px;font-size:11px}',
    '.cart-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 9px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:10px;margin-top:6px;font-size:12px}',
    '.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:#F2EFE9;color:#B8532A}',
    '.summary{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-top:1px dashed #E8E3DC;margin-top:8px}',
    '.total{font-size:16px;font-weight:700;color:#141413}',
    '.err{background:#FEF2F2;border:1px solid #FECACA;color:#991B1B;padding:9px 12px;border-radius:10px;margin-bottom:10px;font-size:12px;display:none}',
    '.ok{background:#F0FDF4;border:1px solid #BBF7D0;color:#166534;padding:12px 14px;border-radius:12px;margin-bottom:10px;font-size:12.5px;display:none}',
    'textarea.wa{width:100%;min-height:110px;font-family:monospace;font-size:11.5px;background:#FAF8F5;margin-top:8px}',
    '.row-end{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}',
    '.hidden{display:none}',
    '</style></head><body>',
    '<h2>Nueva Venta Directa</h2>',
    '<p class="sub">Registra ventas de tienda o WhatsApp con pago completo o plan de abonos. Descuenta stock en vivo automáticamente.</p>',
    '<div id="errBox" class="err"></div>',
    '<div id="okBox" class="ok"></div>',
    '<div id="formWrap">',
    '  <div class="card">',
    '    <h3>1. Productos de la venta</h3>',
    '    <div class="grid" style="grid-template-columns:2fr 1fr">',
    '      <div><label>Producto del catálogo</label><select id="selProd" onchange="onSelectProd()"></select></div>',
    '      <div><label>Talla / Stock</label><select id="selTalla"></select></div>',
    '    </div>',
    '    <div class="grid3" style="margin-top:8px">',
    '      <div><label>Cantidad</label><input id="inpQty" type="number" min="1" max="50" value="1"></div>',
    '      <div><label>Precio Unit. (USD)</label><input id="inpPrecio" type="number" step="0.01" min="0.01"></div>',
    '      <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-dark" style="width:100%" onclick="addCatalogItem()">+ Agregar</button></div>',
    '    </div>',
    '    <details style="margin-top:8px"><summary style="cursor:pointer;font-size:11px;color:#B8532A;font-weight:600">+ Agregar artículo manual (fuera de catálogo)</summary>',
    '      <div class="grid3" style="margin-top:6px">',
    '        <div><label>Nombre</label><input id="manNom" placeholder="Ej: Cartera especial"></div>',
    '        <div><label>Talla / Nota</label><input id="manTalla" placeholder="Única"></div>',
    '        <div><label>Precio USD</label><input id="manPrecio" type="number" step="0.01" min="0.01"></div>',
    '      </div>',
    '      <div class="row-end"><button type="button" class="btn btn-soft btn-sm" onclick="addManualItem()">Agregar manual</button></div>',
    '    </details>',
    '    <div id="cartList" style="margin-top:8px"></div>',
    '    <div class="grid3" style="margin-top:10px">',
    '      <div><label>Descuento (USD)</label><input id="inpDesc" type="number" step="0.01" min="0" value="0" oninput="recalc()"></div>',
    '      <div><label>Envío / Delivery (USD)</label><input id="inpEnvio" type="number" step="0.01" min="0" value="0" oninput="recalc()"></div>',
    '      <div style="text-align:right;padding-top:14px"><span style="font-size:11px;color:#6B665E">TOTAL: </span><span id="lblTotal" class="total">$0.00</span></div>',
    '    </div>',
    '  </div>',
    '  <div class="card">',
    '    <h3>2. Datos del Cliente y Entrega</h3>',
    '    <div class="grid">',
    '      <div><label>Nombre y Apellido *</label><input id="inpCliente" placeholder="Ej: María Pérez"></div>',
    '      <div><label>WhatsApp (para Puntos y Mi Cuenta)</label><input id="inpTel" placeholder="04121234567"></div>',
    '    </div>',
    '    <div class="grid3" style="margin-top:8px">',
    '      <div><label>Modalidad Entrega</label><select id="selAgencia"><option>Retiro en Tienda</option><option>Delivery Local</option><option>MRW (Cobro en Destino)</option><option>Zoom (Cobro en Destino)</option><option>Tealca (Cobro en Destino)</option></select></div>',
    '      <div><label>Dirección / Ciudad</label><input id="inpDir" value="Retiro en Tienda"></div>',
    '      <div><label>Vendedor / Canal</label><input id="inpVend" value="VENTA_DIRECTA"></div>',
    '    </div>',
    '  </div>',
    '  <div class="card">',
    '    <h3>3. Pago Inicial o Plan de Abonos</h3>',
    '    <div class="grid3">',
    '      <div><label>Tipo de Pago</label><select id="selModoPago" onchange="onModoPago()"><option value="parcial">Abono Inicial (Parcial)</option><option value="completo">Pago Completo (100%)</option><option value="credito">Apartado sin abono ($0)</option></select></div>',
    '      <div><label>Método de Pago</label><select id="selMetodo"><option>Pago Móvil</option><option>Zelle</option><option>Efectivo / Divisas</option><option>Binance / USDT</option><option>Transferencia</option></select></div>',
    '      <div><label>Fecha Límite (Opcional)</label><input id="inpFechaLim" type="date"></div>',
    '    </div>',
    '    <div class="grid3" style="margin-top:8px">',
    '      <div><label>Tasa BCV (opcional)</label><input id="inpTasa" type="number" step="0.01" min="0" placeholder="Ej: 55.50" oninput="onTasaOrBs()"></div>',
    '      <div><label>Monto Abono (Bs)</label><input id="inpBs" type="number" step="0.01" min="0" placeholder="Auto / Opcional" oninput="onBsInput()"></div>',
    '      <div><label>Abono Inicial (USD) *</label><input id="inpAbonoUsd" type="number" step="0.01" min="0" value="0" oninput="recalc()"></div>',
    '    </div>',
    '    <div class="grid" style="margin-top:8px">',
    '      <div><label>Referencia Bancaria</label><input id="inpRef" placeholder="Ej: 849201 o Efectivo"></div>',
    '      <div><label>Nota interna</label><input id="inpNota" placeholder="Ej: Apartado 15 días"></div>',
    '    </div>',
    '    <div class="summary">',
    '      <span style="font-size:12px;color:#6B665E">Saldo pendiente tras este pago:</span>',
    '      <strong id="lblSaldo" style="font-size:15px;color:#B8532A">$0.00 USD</strong>',
    '    </div>',
    '  </div>',
    '  <div class="row-end">',
    '    <button type="button" class="btn btn-soft" onclick="google.script.host.close()">Cancelar</button>',
    '    <button type="button" id="btnGuardar" class="btn btn-accent" onclick="guardarVenta()">Registrar Venta Directa</button>',
    '  </div>',
    '</div>',
    '<script>',
    'var CATALOG = ' + mavikoSafeJsonForScript(catalog) + ';',
    'var cart = [];',
    'function init(){',
    '  var sel = document.getElementById("selProd");',
    '  if(!CATALOG.length){ sel.innerHTML="<option value=\\"\\">Sin catálogo activo</option>"; return; }',
    '  sel.innerHTML = CATALOG.map(function(p, idx){',
    '    return "<option value=\\""+idx+"\\">"+esc(p.nombre)+" — $"+p.precioUSD.toFixed(2)+" (Disp: "+p.stockTotal+")</option>";',
    '  }).join("");',
    '  onSelectProd();',
    '}',
    'function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}',
    'function onSelectProd(){',
    '  var idx = parseInt(document.getElementById("selProd").value,10);',
    '  var p = CATALOG[idx]; if(!p) return;',
    '  document.getElementById("inpPrecio").value = p.precioUSD.toFixed(2);',
    '  var st = document.getElementById("selTalla");',
    '  st.innerHTML = p.tallas.map(function(t){',
    '    return "<option value=\\""+esc(t.talla)+"\\">"+esc(t.talla)+" (Stock: "+t.qty+")</option>";',
    '  }).join("");',
    '}',
    'function addCatalogItem(){',
    '  var idx = parseInt(document.getElementById("selProd").value,10);',
    '  var p = CATALOG[idx]; if(!p) return showErr("Selecciona un producto válido.");',
    '  var talla = document.getElementById("selTalla").value;',
    '  var qty = parseInt(document.getElementById("inpQty").value,10)||1;',
    '  var precio = parseFloat(document.getElementById("inpPrecio").value)||p.precioUSD;',
    '  cart.push({id:p.id,nombre:p.nombre,talla:talla,cantidad:qty,precio_usd:precio,descontar_stock:true});',
    '  renderCart();',
    '}',
    'function addManualItem(){',
    '  var nom = document.getElementById("manNom").value.trim();',
    '  var talla = document.getElementById("manTalla").value.trim();',
    '  var precio = parseFloat(document.getElementById("manPrecio").value);',
    '  if(!nom || !(precio>0)) return showErr("Indica nombre y precio USD para el artículo manual.");',
    '  cart.push({id:"",nombre:nom,talla:talla,cantidad:1,precio_usd:precio,descontar_stock:false});',
    '  document.getElementById("manNom").value="";document.getElementById("manTalla").value="";document.getElementById("manPrecio").value="";',
    '  renderCart();',
    '}',
    'function removeItem(i){cart.splice(i,1);renderCart();}',
    'function renderCart(){',
    '  hideErr();',
    '  var box = document.getElementById("cartList");',
    '  if(!cart.length){ box.innerHTML="<p style=\\"font-size:11.5px;color:#6B665E;margin:6px 0 0\\">Aún no has agregado productos.</p>"; recalc(); return; }',
    '  box.innerHTML = cart.map(function(it,i){',
    '    var sub = (it.precio_usd * it.cantidad).toFixed(2);',
    '    var stk = it.descontar_stock ? "<span class=\\"badge\\">Stock</span>" : "<span class=\\"badge\\">Manual</span>";',
    '    return "<div class=\\"cart-item\\"><div><strong>"+it.cantidad+"x "+esc(it.nombre)+"</strong> "+(it.talla?"("+esc(it.talla)+") ":"")+stk+"</div><div style=\\"display:flex;align-items:center;gap:8px\\"><strong>$"+sub+"</strong><button type=\\"button\\" class=\\"btn btn-soft btn-sm\\" onclick=\\"removeItem("+i+")\\">✕</button></div></div>";',
    '  }).join("");',
    '  recalc();',
    '}',
    'function getTotal(){',
    '  var sub = cart.reduce(function(a,b){return a + b.precio_usd*b.cantidad;},0);',
    '  var d = Math.max(0, parseFloat(document.getElementById("inpDesc").value)||0);',
    '  var e = Math.max(0, parseFloat(document.getElementById("inpEnvio").value)||0);',
    '  return Math.max(0, Math.round((sub - d + e)*100)/100);',
    '}',
    'function onModoPago(){',
    '  var m = document.getElementById("selModoPago").value;',
    '  var t = getTotal();',
    '  if(m==="completo") document.getElementById("inpAbonoUsd").value = t.toFixed(2);',
    '  else if(m==="credito") document.getElementById("inpAbonoUsd").value = "0.00";',
    '  recalc();',
    '}',
    'function onBsInput(){',
    '  var bs = parseFloat(document.getElementById("inpBs").value)||0;',
    '  var tasa = parseFloat(document.getElementById("inpTasa").value)||0;',
    '  if(bs>0 && tasa>0){ document.getElementById("inpAbonoUsd").value = (bs/tasa).toFixed(2); recalc(); }',
    '}',
    'function onTasaOrBs(){',
    '  var bs = parseFloat(document.getElementById("inpBs").value)||0;',
    '  var tasa = parseFloat(document.getElementById("inpTasa").value)||0;',
    '  if(bs>0 && tasa>0){ document.getElementById("inpAbonoUsd").value = (bs/tasa).toFixed(2); }',
    '  recalc();',
    '}',
    'function recalc(){',
    '  var t = getTotal();',
    '  document.getElementById("lblTotal").textContent = "$"+t.toFixed(2);',
    '  if(document.getElementById("selModoPago").value==="completo") document.getElementById("inpAbonoUsd").value = t.toFixed(2);',
    '  var ab = Math.max(0, parseFloat(document.getElementById("inpAbonoUsd").value)||0);',
    '  var sal = Math.max(0, t - ab);',
    '  document.getElementById("lblSaldo").textContent = "$"+sal.toFixed(2)+" USD";',
    '}',
    'function showErr(m){var el=document.getElementById("errBox");el.textContent=m;el.style.display="block";}',
    'function hideErr(){document.getElementById("errBox").style.display="none";}',
    'function guardarVenta(){',
    '  hideErr();',
    '  if(!cart.length) return showErr("Agrega al menos 1 producto antes de guardar.");',
    '  var cliente = document.getElementById("inpCliente").value.trim();',
    '  if(cliente.length<2) return showErr("Ingresa el nombre del cliente.");',
    '  var btn = document.getElementById("btnGuardar"); btn.disabled=true; btn.textContent="Guardando...";',
    '  var payload = {',
    '    cliente: cliente,',
    '    telefono: document.getElementById("inpTel").value.trim(),',
    '    agencia_envio: document.getElementById("selAgencia").value,',
    '    direccion: document.getElementById("inpDir").value.trim() || "Retiro en Tienda",',
    '    vendedor: document.getElementById("inpVend").value.trim() || "VENTA_DIRECTA",',
    '    metodo_pago: document.getElementById("selMetodo").value,',
    '    referencia: document.getElementById("inpRef").value.trim(),',
    '    fecha_limite: document.getElementById("inpFechaLim").value,',
    '    descuento_usd: parseFloat(document.getElementById("inpDesc").value)||0,',
    '    envio_usd: parseFloat(document.getElementById("inpEnvio").value)||0,',
    '    tasa_bcv: parseFloat(document.getElementById("inpTasa").value)||0,',
    '    monto_bs: parseFloat(document.getElementById("inpBs").value)||0,',
    '    abono_inicial_usd: parseFloat(document.getElementById("inpAbonoUsd").value)||0,',
    '    nota: document.getElementById("inpNota").value.trim(),',
    '    items: cart',
    '  };',
    '  google.script.run.withSuccessHandler(function(res){',
    '    btn.disabled=false; btn.textContent="Registrar Venta Directa";',
    '    if(!res || res.status!=="success"){ return showErr((res&&res.message)||"No se pudo guardar."); }',
    '    var d = res.data;',
    '    var wa = "¡Hola "+d.cliente+"! Gracias por tu compra en MAVIKO.\\n\\n"',
    '      + "Código: "+d.codigo_pedido+"\\n"',
    '      + "Detalle: "+d.productos+"\\n"',
    '      + "Total: $"+Number(d.totalUSD).toFixed(2)+" USD\\n"',
    '      + "Abonado: $"+Number(d.abonadoUSD).toFixed(2)+" USD\\n"',
    '      + "Saldo pendiente: $"+Number(d.saldoPendienteUSD).toFixed(2)+" USD"',
    '      + (d.fechaLimite ? "\\nFecha límite: "+d.fechaLimite : "")',
    '      + (d.pagadoCompleto ? "\\nEstado: Pago confirmado (100%)." : "\\nEstado: "+d.estado+".");',
    '    document.getElementById("formWrap").classList.add("hidden");',
    '    var ok = document.getElementById("okBox");',
    '    ok.innerHTML = "<strong>✓ Venta registrada: "+esc(d.codigo_pedido)+"</strong><br>"',
    '      + "Estado: <strong>"+esc(d.estado)+"</strong> · Total: $"+Number(d.totalUSD).toFixed(2)+" · Abonado: $"+Number(d.abonadoUSD).toFixed(2)+" · Saldo: <strong>$"+Number(d.saldoPendienteUSD).toFixed(2)+" USD</strong>"',
    '      + (d.puntosAcreditados>0 ? "<br>Puntos VIP acreditados: +"+d.puntosAcreditados+" pts" : "")',
    '      + (d.reciboPdfUrl ? "<br>Recibo PDF archivado en Drive: <a href=\\""+esc(d.reciboPdfUrl)+"\\" target=\\"_blank\\" style=\\"color:#166534;font-weight:700\\">Abrir PDF en MAVIKO_Recibos ↗</a>" : "")',
    '      + "<br><label style=\\"margin-top:8px\\">Comprobante listo para WhatsApp:</label><textarea id=\\"waTxt\\" class=\\"wa\\">"+esc(wa)+"</textarea>"',
    '      + "<div class=\\"row-end\\"><button class=\\"btn btn-soft\\" onclick=\\"copyWa()\\">Copiar comprobante</button><button class=\\"btn btn-dark\\" onclick=\\"google.script.host.close()\\">Cerrar</button></div>";',
    '    ok.style.display="block";',
    '  }).withFailureHandler(function(err){',
    '    btn.disabled=false; btn.textContent="Registrar Venta Directa";',
    '    showErr(err && err.message ? err.message : "Error de conexión con Sheets.");',
    '  }).mavikoUiCrearVentaDirecta(payload);',
    '}',
    'function copyWa(){var t=document.getElementById("waTxt");t.select();document.execCommand("copy");}',
    'init();renderCart();',
    '</script></body></html>'
  ].join('\n');

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(680).setHeight(670),
    'MAVIKO · Nueva Venta Directa'
  );
}

function mavikoAbrirModalRegistrarAbono() {
  var ui = SpreadsheetApp.getUi();
  var info = mavikoObtenerResumenFilaSeleccionada();
  if (!info.ok) {
    ui.alert(info.message);
    return;
  }
  if (info.estado === 'Cancelado' || info.estado === 'Reembolsado') {
    ui.alert('No se pueden registrar abonos en una venta con estado "' + info.estado + '".');
    return;
  }
  if (info.saldoPendienteUSD <= 0.009 || info.estado === 'Pago confirmado' || info.estado === 'Enviado' || info.estado === 'Entregado') {
    ui.alert('La venta ' + info.codigo + ' ya está liquidada al 100% (Estado: ' + info.estado + ').');
    return;
  }

  var html = [
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">',
    '<style>',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#FAF8F5;color:#141413;font-size:13px}',
    'h2{margin:0 0 4px;font-size:17px}',
    '.sub{margin:0 0 12px;color:#6B665E;font-size:12px}',
    '.card{background:#fff;border:1px solid #E8E3DC;border-radius:14px;padding:12px 14px;margin-bottom:12px}',
    '.stats{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center}',
    '.stat{background:#FAF8F5;border:1px solid #E8E3DC;border-radius:10px;padding:8px}',
    '.stat small{display:block;font-size:10px;color:#6B665E;text-transform:uppercase}',
    '.stat strong{font-size:15px}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    '.grid3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px}',
    'label{display:block;font-size:11px;font-weight:600;color:#6B665E;margin-bottom:3px}',
    'input,select,textarea{width:100%;padding:7px 9px;border:1px solid #DDD6CC;border-radius:9px;font-size:12.5px;background:#FAF8F5;color:#141413}',
    '.btn{display:inline-flex;align-items:center;justify-content:center;padding:8px 14px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer}',
    '.btn-accent{background:#B8532A;color:#fff}.btn-dark{background:#141413;color:#FAF8F5}.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.hist-row{display:flex;justify-content:space-between;font-size:11.5px;padding:5px 0;border-bottom:1px solid #F2EFE9}',
    '.err{background:#FEF2F2;border:1px solid #FECACA;color:#991B1B;padding:9px 12px;border-radius:10px;margin-bottom:10px;font-size:12px;display:none}',
    '.ok{background:#F0FDF4;border:1px solid #BBF7D0;color:#166534;padding:12px 14px;border-radius:12px;font-size:12.5px;display:none}',
    'textarea.wa{width:100%;min-height:105px;font-family:monospace;font-size:11.5px;background:#FAF8F5;margin-top:8px}',
    '.row-end{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}',
    '.hidden{display:none}',
    '</style></head><body>',
    '<h2>Registrar Abono · <span style="font-family:monospace;color:#B8532A" id="lblCod"></span></h2>',
    '<p class="sub" id="lblCli"></p>',
    '<div id="errBox" class="err"></div>',
    '<div id="okBox" class="ok"></div>',
    '<div id="formWrap">',
    '  <div class="card">',
    '    <div class="stats">',
    '      <div class="stat"><small>Total Venta</small><strong id="stTotal"></strong></div>',
    '      <div class="stat"><small>Abonado</small><strong id="stAbon" style="color:#166534"></strong></div>',
    '      <div class="stat"><small>Saldo Pendiente</small><strong id="stSaldo" style="color:#B8532A"></strong></div>',
    '    </div>',
    '    <div id="histWrap" style="margin-top:10px"></div>',
    '  </div>',
    '  <div class="card">',
    '    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">',
    '      <strong style="font-size:12px;color:#B8532A;text-transform:uppercase">Nuevo Abono</strong>',
    '      <button type="button" class="btn btn-soft" style="padding:4px 10px;font-size:11px" onclick="liquidarTodo()">Liquidar saldo completo</button>',
    '    </div>',
    '    <div class="grid3">',
    '      <div><label>Tasa BCV (opcional)</label><input id="inpTasa" type="number" step="0.01" min="0" placeholder="Ej: 55.50" oninput="onBs()"></div>',
    '      <div><label>Monto en Bs (opcional)</label><input id="inpBs" type="number" step="0.01" min="0" oninput="onBs()"></div>',
    '      <div><label>Monto Abono (USD) *</label><input id="inpUsd" type="number" step="0.01" min="0.01"></div>',
    '    </div>',
    '    <div class="grid" style="margin-top:8px">',
    '      <div><label>Método de Pago</label><select id="selMetodo"><option>Pago Móvil</option><option>Zelle</option><option>Efectivo / Divisas</option><option>Binance / USDT</option><option>Transferencia</option></select></div>',
    '      <div><label>Referencia</label><input id="inpRef" placeholder="Últimos dígitos o Efectivo"></div>',
    '    </div>',
    '    <div style="margin-top:8px"><label>Nota</label><input id="inpNota" placeholder="Ej: 2do abono / Saldo final"></div>',
    '  </div>',
    '  <div class="row-end">',
    '    <button type="button" class="btn btn-soft" onclick="google.script.host.close()">Cancelar</button>',
    '    <button type="button" id="btnGuardar" class="btn btn-accent" onclick="guardarAbono()">Guardar Abono</button>',
    '  </div>',
    '</div>',
    '<script>',
    'var INFO = ' + mavikoSafeJsonForScript(info) + ';',
    'function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}',
    'document.getElementById("lblCod").textContent = INFO.codigo;',
    'document.getElementById("lblCli").textContent = INFO.cliente + (INFO.telefono ? " ("+INFO.telefono+")" : "") + " · " + INFO.productos;',
    'document.getElementById("stTotal").textContent = "$"+INFO.totalUSD.toFixed(2);',
    'document.getElementById("stAbon").textContent = "$"+INFO.abonadoUSD.toFixed(2);',
    'document.getElementById("stSaldo").textContent = "$"+INFO.saldoPendienteUSD.toFixed(2);',
    'if(INFO.historial && INFO.historial.length){',
    '  document.getElementById("histWrap").innerHTML = "<div style=\\"font-size:11px;font-weight:600;color:#6B665E;margin-bottom:4px\\">Abonos anteriores ("+INFO.historial.length+"):</div>"',
    '    + INFO.historial.map(function(h){ return "<div class=\\"hist-row\\"><span>"+esc(h.fecha)+" · "+esc(h.metodoPago)+(h.referencia?" ("+esc(h.referencia)+")":"")+"</span><strong>$"+Number(h.montoUSD).toFixed(2)+"</strong></div>"; }).join("");',
    '}',
    'function liquidarTodo(){ document.getElementById("inpUsd").value = INFO.saldoPendienteUSD.toFixed(2); }',
    'function onBs(){',
    '  var bs=parseFloat(document.getElementById("inpBs").value)||0, t=parseFloat(document.getElementById("inpTasa").value)||0;',
    '  if(bs>0 && t>0) document.getElementById("inpUsd").value = (bs/t).toFixed(2);',
    '}',
    'function showErr(m){var el=document.getElementById("errBox");el.textContent=m;el.style.display="block";}',
    'function guardarAbono(){',
    '  document.getElementById("errBox").style.display="none";',
    '  var usd = parseFloat(document.getElementById("inpUsd").value)||0;',
    '  var bs = parseFloat(document.getElementById("inpBs").value)||0;',
    '  var tasa = parseFloat(document.getElementById("inpTasa").value)||0;',
    '  if(!(usd>0) && !(bs>0 && tasa>0)) return showErr("Ingresa el monto del abono en USD (o Bs + Tasa BCV).");',
    '  var btn = document.getElementById("btnGuardar"); btn.disabled=true; btn.textContent="Registrando...";',
    '  google.script.run.withSuccessHandler(function(res){',
    '    btn.disabled=false; btn.textContent="Guardar Abono";',
    '    if(!res || res.status!=="success") return showErr((res&&res.message)||"No se pudo registrar el abono.");',
    '    var d = res.data;',
    '    var wa = "¡Hola "+d.cliente+"! Confirmamos la recepción de tu abono en MAVIKO.\\n\\n"',
    '      + "Pedido: "+d.codigo_pedido+"\\n"',
    '      + "Abono recibido: $"+Number(d.montoUSD).toFixed(2)+" USD ("+d.metodoPago+")\\n"',
    '      + "Total abonado: $"+Number(d.abonadoUSD).toFixed(2)+" / $"+Number(d.totalUSD).toFixed(2)+" USD\\n"',
    '      + (d.pagadoCompleto ? "Saldo pendiente: $0.00 USD — ¡Pago completado al 100%!" : "Saldo pendiente: $"+Number(d.saldoPendienteUSD).toFixed(2)+" USD");',
    '    document.getElementById("formWrap").classList.add("hidden");',
    '    var ok = document.getElementById("okBox");',
    '    ok.innerHTML = "<strong>✓ "+esc(res.message)+"</strong><br>"',
    '      + "Recibo: <code>"+esc(d.id_abono)+"</code> · Nuevo saldo: <strong>$"+Number(d.saldoPendienteUSD).toFixed(2)+" USD</strong>"',
    '      + (d.puntosAcreditados>0 ? "<br>Puntos VIP acreditados automáticamente: +"+d.puntosAcreditados+" pts" : "")',
    '      + (d.reciboPdfUrl ? "<br>Recibo PDF archivado en Drive: <a href=\\""+esc(d.reciboPdfUrl)+"\\" target=\\"_blank\\" style=\\"color:#166534;font-weight:700\\">Abrir Recibo PDF en MAVIKO_Recibos ↗</a>" : "")',
    '      + "<br><label style=\\"margin-top:8px\\">Comprobante listo para WhatsApp:</label><textarea id=\\"waTxt\\" class=\\"wa\\">"+esc(wa)+"</textarea>"',
    '      + "<div class=\\"row-end\\"><button class=\\"btn btn-soft\\" onclick=\\"copyWa()\\">Copiar comprobante</button><button class=\\"btn btn-dark\\" onclick=\\"google.script.host.close()\\">Cerrar</button></div>";',
    '    ok.style.display="block";',
    '  }).withFailureHandler(function(err){',
    '    btn.disabled=false; btn.textContent="Guardar Abono";',
    '    showErr(err&&err.message?err.message:"Error de conexión.");',
    '  }).mavikoUiRegistrarAbono({',
    '    codigo_pedido: INFO.codigo,',
    '    monto_usd: usd,',
    '    monto_bs: bs,',
    '    tasa_bcv: tasa,',
    '    metodo_pago: document.getElementById("selMetodo").value,',
    '    referencia: document.getElementById("inpRef").value.trim(),',
    '    nota: document.getElementById("inpNota").value.trim()',
    '  });',
    '}',
    'function copyWa(){var t=document.getElementById("waTxt");t.select();document.execCommand("copy");}',
    '</script></body></html>'
  ].join('\n');

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(560).setHeight(590),
    'MAVIKO · Registrar Abono'
  );
}

function mavikoVerEstadoCuentaFila() {
  var ui = SpreadsheetApp.getUi();
  var info = mavikoObtenerResumenFilaSeleccionada();
  if (!info.ok) {
    ui.alert(info.message);
    return;
  }
  var waLines = [
    '¡Hola ' + info.cliente + '! Te compartimos el estado de cuenta de tu compra en MAVIKO:',
    '',
    'Código: ' + info.codigo,
    'Detalle: ' + info.productos,
    'Total: $' + info.totalUSD.toFixed(2) + ' USD',
    'Total abonado: $' + info.abonadoUSD.toFixed(2) + ' USD',
    'Saldo pendiente: $' + info.saldoPendienteUSD.toFixed(2) + ' USD'
  ];
  if (info.fechaLimite) waLines.push('Fecha límite: ' + info.fechaLimite);
  if (info.historial.length > 0) {
    waLines.push('', 'Historial de abonos:');
    for (var i = 0; i < info.historial.length; i++) {
      var h = info.historial[i];
      waLines.push('- ' + h.fecha + ': $' + Number(h.montoUSD).toFixed(2) + ' (' + h.metodoPago + ')');
    }
  }
  info.waResumen = waLines.join('\n');

  var html = [
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">',
    '<style>',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#FAF8F5;color:#141413;font-size:13px}',
    '.card{background:#fff;border:1px solid #E8E3DC;border-radius:14px;padding:12px 14px;margin-bottom:12px}',
    '.stats{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;text-align:center}',
    '.stat{background:#FAF8F5;border:1px solid #E8E3DC;border-radius:10px;padding:8px}',
    '.stat small{display:block;font-size:10px;color:#6B665E;text-transform:uppercase}',
    '.stat strong{font-size:15px}',
    '.hist-row{display:flex;justify-content:space-between;font-size:11.5px;padding:6px 0;border-bottom:1px solid #F2EFE9}',
    'textarea{width:100%;min-height:130px;font-family:monospace;font-size:11.5px;background:#FAF8F5;border:1px solid #DDD6CC;border-radius:10px;padding:8px}',
    '.btn{padding:8px 14px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer}',
    '.btn-dark{background:#141413;color:#FAF8F5}.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.row-end{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}',
    '</style></head><body>',
    '<h3 style="margin:0 0 4px" id="hdr"></h3>',
    '<p style="margin:0 0 12px;color:#6B665E;font-size:12px" id="cli"></p>',
    '<div class="card"><div class="stats">',
    '  <div class="stat"><small>Total</small><strong id="t"></strong></div>',
    '  <div class="stat"><small>Abonado</small><strong id="a" style="color:#166534"></strong></div>',
    '  <div class="stat"><small>Pendiente</small><strong id="s" style="color:#B8532A"></strong></div>',
    '</div><div id="hist" style="margin-top:10px"></div></div>',
    '<div class="card"><label style="display:block;font-size:11px;font-weight:600;color:#6B665E;margin-bottom:5px">Mensaje listo para WhatsApp:</label><textarea id="wa"></textarea></div>',
    '<div class="row-end"><button class="btn btn-soft" onclick="copyWa()">Copiar mensaje</button><button class="btn btn-dark" onclick="google.script.host.close()">Cerrar</button></div>',
    '<script>',
    'var INFO=' + mavikoSafeJsonForScript(info) + ';',
    'function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");}',
    'document.getElementById("hdr").textContent = INFO.codigo + " · " + INFO.estado;',
    'document.getElementById("cli").textContent = INFO.cliente + (INFO.telefono?" ("+INFO.telefono+")":"") + " · " + INFO.productos;',
    'document.getElementById("t").textContent = "$"+INFO.totalUSD.toFixed(2);',
    'document.getElementById("a").textContent = "$"+INFO.abonadoUSD.toFixed(2);',
    'document.getElementById("s").textContent = "$"+INFO.saldoPendienteUSD.toFixed(2);',
    'document.getElementById("wa").value = INFO.waResumen;',
    'document.getElementById("hist").innerHTML = INFO.historial.length ? INFO.historial.map(function(h){',
    '  return "<div class=\\"hist-row\\"><span>"+esc(h.fecha)+" · "+esc(h.metodoPago)+(h.referencia?" · Ref "+esc(h.referencia):"")+(h.nota?" · "+esc(h.nota):"")+"</span><strong>$"+Number(h.montoUSD).toFixed(2)+"</strong></div>";',
    '}).join("") : "<p style=\\"font-size:11.5px;color:#6B665E;margin:4px 0 0\\">Aún no hay abonos registrados en Abonos_Pagos para esta venta.</p>";',
    'function copyWa(){var t=document.getElementById("wa");t.select();document.execCommand("copy");}',
    '</script></body></html>'
  ].join('\n');

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(540).setHeight(520),
    'MAVIKO · Estado de Cuenta'
  );
}

function mavikoUiGenerarReciboPdf(codigoPedido) {
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var res = handleAdminGenerateReceipt({
    codigo_pedido: codigoPedido,
    operador: userEmail,
    save_to_drive: true
  });
  return JSON.parse(res.getContent());
}

function mavikoAbrirModalReciboFila() {
  var ui = SpreadsheetApp.getUi();
  var info = mavikoObtenerResumenFilaSeleccionada();
  if (!info.ok) {
    ui.alert(info.message);
    return;
  }

  var ss = getSpreadsheet();
  var built = _generateAndSaveReceiptPdfUnlocked(ss, info.codigo, { saveToDrive: false });
  if (!built.ok) {
    ui.alert(built.message || 'No se pudo construir el comprobante.');
    return;
  }

  var existingUrl = built.pdfUrl || '';
  var toolbarCss = [
    '<style>',
    '@media print { .no-print { display: none !important; } body { padding: 0 !important; } }',
    '.no-print{max-width:700px;margin:0 auto 14px;display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:12px;padding:10px 14px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    '.btn{padding:7px 13px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;gap:5px}',
    '.btn-dark{background:#141413;color:#FAF8F5}.btn-accent{background:#B8532A;color:#fff}.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.msg{font-size:11.5px;color:#166534;font-weight:600}',
    '</style>'
  ].join('');

  var toolbarHtml = [
    '<div class="no-print">',
    '  <div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center">',
    '    <button type="button" class="btn btn-dark" onclick="window.print()">Imprimir / Guardar PDF</button>',
    '    <button type="button" id="btnDrive" class="btn btn-accent" onclick="guardarDrive()">' +
      (existingUrl ? 'Actualizar PDF en Drive' : 'Guardar PDF en Drive') +
      '</button>',
    '    <span id="driveLinkWrap">' +
      (existingUrl
        ? '<a href="' + escapeHtmlReceipt(existingUrl) + '" target="_blank" class="btn btn-soft">Abrir en Drive ↗</a>'
        : '') +
      '</span>',
    '  </div>',
    '  <button type="button" class="btn btn-soft" onclick="google.script.host.close()">Cerrar</button>',
    '  <div id="statusMsg" class="msg" style="width:100%;display:none"></div>',
    '</div>',
    '<script>',
    'var CODIGO_RECIBO = ' + mavikoSafeJsonForScript(info.codigo) + ';',
    'function guardarDrive(){',
    '  var b=document.getElementById("btnDrive"), m=document.getElementById("statusMsg");',
    '  b.disabled=true; b.textContent="Guardando en Drive..."; m.style.display="none";',
    '  google.script.run.withSuccessHandler(function(res){',
    '    b.disabled=false; b.textContent="Actualizar PDF en Drive";',
    '    if(!res || res.status!=="success"){ m.style.color="#991B1B"; m.textContent=(res&&res.message)||"No se pudo guardar en Drive."; m.style.display="block"; return; }',
    '    var url=(res.data&&res.data.pdfUrl)||"";',
    '    if(url){ document.getElementById("driveLinkWrap").innerHTML="<a href=\\""+url.replace(/"/g,"&quot;")+"\\" target=\\"_blank\\" class=\\"btn btn-soft\\">Abrir en Drive ↗</a>"; }',
    '    m.style.color="#166534"; m.textContent="✓ PDF guardado en Google Drive (carpeta MAVIKO_Recibos) y enlazado en Registro_Ventas."; m.style.display="block";',
    '  }).withFailureHandler(function(err){',
    '    b.disabled=false; b.textContent="Guardar PDF en Drive";',
    '    m.style.color="#991B1B"; m.textContent=(err&&err.message)||"Error guardando PDF en Drive."; m.style.display="block";',
    '  }).mavikoUiGenerarReciboPdf(CODIGO_RECIBO);',
    '}',
    '</script>'
  ].join('\n');

  var modalHtml = built.html
    .replace('</head>', toolbarCss + '</head>')
    .replace('<body>', '<body>' + toolbarHtml);

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(modalHtml).setWidth(760).setHeight(660),
    'MAVIKO · Comprobante / Nota de Entrega'
  );
}

function mavikoUiGestionarStaff(formData) {
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var payload = formData || {};
  payload.operador = userEmail;
  var res = handleAdminStaffManage(payload);
  return JSON.parse(res.getContent());
}

function mavikoAbrirModalStaffUsers() {
  var listRes = JSON.parse(handleAdminStaffManage({ operacion: 'list' }).getContent());
  var users = (listRes.data && listRes.data.users) || [];
  var html = [
    '<!DOCTYPE html><html><head><base target="_top"><meta charset="utf-8">',
    '<style>',
    '*{box-sizing:border-box;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}',
    'body{margin:0;padding:16px;background:#FAF8F5;color:#141413;font-size:13px}',
    'h2{margin:0 0 4px;font-size:17px}.sub{margin:0 0 12px;color:#6B665E;font-size:12px}',
    '.card{background:#fff;border:1px solid #E8E3DC;border-radius:14px;padding:12px 14px;margin-bottom:12px}',
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
    'label{display:block;font-size:11px;font-weight:600;color:#6B665E;margin-bottom:3px}',
    'input,select{width:100%;padding:7px 9px;border:1px solid #DDD6CC;border-radius:9px;font-size:12.5px;background:#FAF8F5}',
    '.btn{padding:7px 14px;border-radius:999px;border:none;font-size:12px;font-weight:600;cursor:pointer}',
    '.btn-accent{background:#B8532A;color:#fff}.btn-dark{background:#141413;color:#FAF8F5}.btn-soft{background:#F2EFE9;color:#141413;border:1px solid #E8E3DC}',
    '.btn-sm{padding:4px 9px;font-size:11px}',
    '.u-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid #F2EFE9;font-size:12px}',
    '.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:#F2EFE9;color:#141413}',
    '.pill-admin{background:#141413;color:#FAF8F5}.pill-off{background:#FEF2F2;color:#991B1B}',
    '.msg{padding:8px 10px;border-radius:10px;font-size:12px;margin-bottom:10px;display:none}',
    '</style></head><body>',
    '<h2>Equipo y Vendedores · Panel /admin</h2>',
    '<p class="sub">Crea usuarios para entrar en <strong>somosmaviko.com/admin</strong> desde el celular. Las contraseñas se guardan cifradas (hash SHA-256 con salt).</p>',
    '<div id="msgBox" class="msg"></div>',
    '<div class="card">',
    '  <div class="grid">',
    '    <div><label>Usuario (login) *</label><input id="uUser" placeholder="Ej: genesis o maria"></div>',
    '    <div><label>Nombre completo *</label><input id="uNom" placeholder="Ej: María López"></div>',
    '  </div>',
    '  <div class="grid" style="margin-top:8px">',
    '    <div><label>Etiqueta Vendedor_ID</label><input id="uVend" placeholder="Ej: VEND_MARIA"></div>',
    '    <div><label>Rol</label><select id="uRol"><option value="VENDEDOR">VENDEDOR (Ventas y Abonos)</option><option value="ADMIN">ADMIN (Control total)</option></select></div>',
    '  </div>',
    '  <div style="margin-top:8px"><label>Contraseña (mín. 6 caracteres; dejar vacía si solo editas nombre/rol)</label><input id="uPass" type="password" placeholder="••••••"></div>',
    '  <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">',
    '    <button type="button" id="btnSave" class="btn btn-accent" onclick="guardar()">Guardar Usuario</button>',
    '  </div>',
    '</div>',
    '<div class="card"><strong style="font-size:12px;color:#B8532A;text-transform:uppercase">Usuarios Registrados</strong><div id="uList" style="margin-top:6px"></div></div>',
    '<div style="text-align:right"><button class="btn btn-dark" onclick="google.script.host.close()">Cerrar</button></div>',
    '<script>',
    'var USERS=' + mavikoSafeJsonForScript(users) + ';',
    'function esc(s){return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}',
    'function showMsg(t,ok){var m=document.getElementById("msgBox");m.textContent=t;m.style.background=ok?"#F0FDF4":"#FEF2F2";m.style.color=ok?"#166534":"#991B1B";m.style.display="block";}',
    'function render(){',
    '  var box=document.getElementById("uList");',
    '  if(!USERS.length){box.innerHTML="<p style=\\"color:#6B665E;font-size:12px\\">Aún no has creado usuarios. Crea primero tu usuario ADMIN.</p>";return;}',
    '  box.innerHTML=USERS.map(function(u){',
    '    var rp = u.role==="ADMIN" ? "<span class=\\"pill pill-admin\\">ADMIN</span>" : "<span class=\\"pill\\">VENDEDOR</span>";',
    '    var ap = u.activo ? "" : " <span class=\\"pill pill-off\\">Inactivo</span>";',
    '    return "<div class=\\"u-row\\"><div><strong>"+esc(u.username)+"</strong> · "+esc(u.nombre)+" <span style=\\"color:#6B665E\\">("+esc(u.vendedorId)+")</span> "+rp+ap+"</div>"',
    '      +"<button class=\\"btn btn-soft btn-sm\\" onclick=\\"toggle(\'"+esc(u.username)+"\',"+(!u.activo)+")\\">"+(u.activo?"Desactivar":"Activar")+"</button></div>";',
    '  }).join("");',
    '}',
    'function reload(){google.script.run.withSuccessHandler(function(r){if(r&&r.data){USERS=r.data.users||[];render();}}).mavikoUiGestionarStaff({operacion:"list"});}',
    'function guardar(){',
    '  var b=document.getElementById("btnSave"); b.disabled=true; b.textContent="Guardando...";',
    '  google.script.run.withSuccessHandler(function(r){',
    '    b.disabled=false; b.textContent="Guardar Usuario";',
    '    if(!r||r.status!=="success") return showMsg((r&&r.message)||"Error",false);',
    '    showMsg("✓ "+r.message,true);',
    '    document.getElementById("uPass").value="";',
    '    reload();',
    '  }).withFailureHandler(function(e){b.disabled=false;b.textContent="Guardar Usuario";showMsg(e.message||"Error",false);}).mavikoUiGestionarStaff({',
    '    operacion:"upsert",',
    '    username:document.getElementById("uUser").value.trim(),',
    '    nombre:document.getElementById("uNom").value.trim(),',
    '    vendedor_id:document.getElementById("uVend").value.trim(),',
    '    role:document.getElementById("uRol").value,',
    '    password:document.getElementById("uPass").value',
    '  });',
    '}',
    'function toggle(u,next){',
    '  google.script.run.withSuccessHandler(function(r){showMsg(r.message||"Listo",r.status==="success");reload();}).mavikoUiGestionarStaff({operacion:"toggle",username:u,activo:next});',
    '}',
    'render();',
    '</script></body></html>'
  ].join('\n');

  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput(html).setWidth(580).setHeight(560),
    'MAVIKO · Usuarios Staff (/admin)'
  );
}

/**
 * Libera reservas activas ("RESERVADO") en Inventory_Reservations cuyo Codigo_Pedido
 * ya no existe en Registro_Ventas ni Encargos_Web (p. ej. tras borrar filas duplicadas a mano).
 * Restaura automáticamente el stock en Catalogo_Web respetando fórmulas intactas.
 */
function _cleanupOrphanReservationsUnlocked(ss, operador) {
  var resSheet = ss.getSheetByName(SHEETS.INVENTORY_RESERVATIONS);
  if (!resSheet || resSheet.getLastRow() < 2) {
    return { orphanOrders: [], releasedRows: 0, restoredUnits: 0 };
  }

  var existingCodes = {};
  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  if (sheetV && sheetV.getLastRow() >= 2) {
    var colCodV = findColIndex(getHeaderMap(sheetV), ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
    var vVals = sheetV.getRange(2, colCodV + 1, sheetV.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < vVals.length; i++) {
      var vc = String(vVals[i][0] || '').trim().toUpperCase();
      if (vc) existingCodes[vc] = true;
    }
  }
  var sheetE = ss.getSheetByName(SHEETS.ENCARGOS);
  if (sheetE && sheetE.getLastRow() >= 2) {
    var colCodE = findColIndex(getHeaderMap(sheetE), ['codigo_pedido', 'id_encargo', 'codigo'], 12);
    if (colCodE < sheetE.getLastColumn()) {
      var eVals = sheetE.getRange(2, colCodE + 1, sheetE.getLastRow() - 1, 1).getValues();
      for (var j = 0; j < eVals.length; j++) {
        var ec = String(eVals[j][0] || '').trim().toUpperCase();
        if (ec) existingCodes[ec] = true;
      }
    }
  }

  var resRows = resSheet.getRange(2, 1, resSheet.getLastRow() - 1, 6).getValues();
  var orphanMap = {};
  var orphanOrders = [];
  var releasedRows = 0;
  for (var r = 0; r < resRows.length; r++) {
    var st = String(resRows[r][5] || '').trim().toUpperCase();
    if (st !== 'RESERVADO') continue;
    var cod = String(resRows[r][0] || '').trim().toUpperCase();
    if (!cod || existingCodes[cod]) continue;
    releasedRows++;
    if (!orphanMap[cod]) {
      orphanMap[cod] = true;
      orphanOrders.push(cod);
    }
  }

  var restoredUnits = 0;
  for (var k = 0; k < orphanOrders.length; k++) {
    restoredUnits += _releaseInventoryUnlocked(ss, orphanOrders[k]);
  }

  if (orphanOrders.length > 0) {
    recordAudit(
      ss,
      'CLEANUP_ORPHAN_RESERVATIONS',
      'INVENTORY',
      String(operador || 'SHEETS_ADMIN'),
      'Pedidos huérfanos liberados (' + orphanOrders.length + '): ' + orphanOrders.join(', ') + ' | Unidades restauradas: ' + restoredUnits
    );
  }

  return {
    orphanOrders: orphanOrders,
    releasedRows: releasedRows,
    restoredUnits: restoredUnits
  };
}

function mavikoLimpiarReservasHuerfanas() {
  var ui = SpreadsheetApp.getUi();
  var userEmail = 'SHEETS_ADMIN';
  try {
    userEmail = Session.getActiveUser().getEmail() || 'SHEETS_ADMIN';
  } catch (e) {}
  var out = withScriptLock(function () {
    return jsonOut('success', 'Limpieza completada.', _cleanupOrphanReservationsUnlocked(getSpreadsheet(), userEmail));
  });
  var parsed = JSON.parse(out.getContent());
  var d = parsed.data || {};
  if (!d.orphanOrders || d.orphanOrders.length === 0) {
    ui.alert('Tu inventario está 100% limpio: no se encontraron reservas huérfanas.');
  } else {
    ui.alert(
      '✓ Se liberaron ' +
        d.releasedRows +
        ' reserva(s) huérfana(s) de ' +
        d.orphanOrders.length +
        ' pedido(s) eliminado(s) (' +
        d.orphanOrders.join(', ') +
        '). Unidades restauradas: ' +
        d.restoredUnits +
        '.'
    );
  }
}

// ======================== RUTINA AUTOMÁTICA: RESUMEN DIARIO OPERATIVO (v2.8) ========================

function _mavikoEscHtmlEmail(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function mavikoCompilarResumenOperativo(ss) {
  var spreadsheet = ss || getSpreadsheet();
  var pendingVerification = [];
  var openBalances = [];
  var totalOpenBalanceUSD = 0;
  var lowStockItems = [];
  var recentAbandoned = [];

  // 1. Registro_Ventas: pedidos pendientes por verificar pago y saldos abiertos
  var sheetV = spreadsheet.getSheetByName(SHEETS.VENTAS);
  if (sheetV && sheetV.getLastRow() >= 2) {
    var vRows = sheetV.getDataRange().getValues();
    for (var i = 1; i < vRows.length; i++) {
      var r = vRows[i];
      var code = String(r[1] || '').trim();
      if (!code) continue;
      var cliente = String(r[2] || '').trim();
      var tel = String(r[3] || '').trim();
      var totalUsd = parseFloat(String(r[11] || '0').replace(/[^0-9.,-]/g, '').replace(',', '.')) || 0;
      var estado = String(r[12] || '').trim();
      var estadoLow = estado.toLowerCase();
      var saldoUsd = parseFloat(String(r[18] || '0').replace(/[^0-9.,-]/g, '').replace(',', '.')) || 0;

      if (estadoLow.indexOf('pendiente') !== -1 && estadoLow.indexOf('cancel') === -1 && estadoLow.indexOf('reembols') === -1) {
        pendingVerification.push({ code: code, cliente: cliente, tel: tel, totalUsd: totalUsd, estado: estado });
      }
      if (saldoUsd > 0.01 && estadoLow.indexOf('cancel') === -1 && estadoLow.indexOf('reembols') === -1) {
        totalOpenBalanceUSD += saldoUsd;
        openBalances.push({ code: code, cliente: cliente, tel: tel, saldoUsd: saldoUsd, estado: estado });
      }
    }
  }

  // 2. Catalogo_Web: productos activos con stock bajo (1 o 2 unidades)
  var sheetCat = spreadsheet.getSheetByName(SHEETS.CATALOGO);
  if (sheetCat && sheetCat.getLastRow() >= 2) {
    var cRows = sheetCat.getDataRange().getValues();
    var cHeaders = cRows[0].map(function (h) {
      return String(h || '').trim().toLowerCase().replace(/\s+/g, '_');
    });
    var idxId = cHeaders.indexOf('id');
    var idxNom = cHeaders.indexOf('nombre');
    var idxAct = cHeaders.indexOf('activo');
    var idxStock = cHeaders.indexOf('stock_tallas');
    if (idxId !== -1 && idxNom !== -1 && idxStock !== -1) {
      for (var c = 1; c < cRows.length; c++) {
        var cr = cRows[c];
        if (idxAct !== -1) {
          var actStr = String(cr[idxAct] || '').trim().toUpperCase();
          if (actStr !== 'TRUE' && actStr !== 'VERDADERO' && actStr !== 'SI' && actStr !== '1') continue;
        }
        var rawStock = String(cr[idxStock] || '').trim();
        var totalQty = 0;
        if (rawStock.indexOf(':') !== -1) {
          var pairs = rawStock.split(',');
          for (var p = 0; p < pairs.length; p++) {
            var kv = pairs[p].split(':');
            if (kv.length >= 2) totalQty += Math.max(0, parseInt(String(kv[1]).trim(), 10) || 0);
          }
        } else {
          totalQty = Math.max(0, parseInt(rawStock, 10) || 0);
        }
        if (totalQty > 0 && totalQty <= 2) {
          lowStockItems.push({
            id: String(cr[idxId] || '').trim(),
            nombre: String(cr[idxNom] || '').trim(),
            stock: totalQty,
            detalle: rawStock
          });
        }
      }
    }
  }

  // 3. Carritos_Abandonados: últimos 10 pendientes (últimos 7 días)
  var sheetAb = spreadsheet.getSheetByName(SHEETS.ABANDONED);
  if (sheetAb && sheetAb.getLastRow() >= 2) {
    var aRows = sheetAb.getDataRange().getValues();
    for (var a = Math.max(1, aRows.length - 10); a < aRows.length; a++) {
      var ar = aRows[a];
      var aTel = String(ar[2] || ar[1] || '').trim();
      if (!aTel) continue;
      recentAbandoned.push({
        fecha: String(ar[0] || '').trim(),
        cliente: String(ar[1] || 'Cliente Web').trim(),
        tel: aTel,
        detalle: String(ar[3] || ar[4] || '').trim().slice(0, 100)
      });
    }
  }

  return {
    generatedAtCaracas: formatCaracasTimestamp(),
    pendingVerification: pendingVerification,
    openBalances: openBalances,
    totalOpenBalanceUSD: Math.round(totalOpenBalanceUSD * 100) / 100,
    lowStockItems: lowStockItems,
    recentAbandoned: recentAbandoned
  };
}

function mavikoEnviarResumenDiarioOperativo() {
  var props = PropertiesService.getScriptProperties();
  var recipient = String(props.getProperty('DAILY_REPORT_EMAIL') || 'hola@somosmaviko.com').trim();
  var summary = mavikoCompilarResumenOperativo(getSpreadsheet());

  var renderList = function (items, emptyText, formatter) {
    if (!items || items.length === 0) {
      return '<p style="margin:6px 0;color:#6B665E;font-size:13px">' + _mavikoEscHtmlEmail(emptyText) + '</p>';
    }
    return (
      '<ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#141413">' +
      items
        .slice(0, 15)
        .map(function (it) {
          return '<li style="margin-bottom:5px">' + formatter(it) + '</li>';
        })
        .join('') +
      '</ul>'
    );
  };

  var html =
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:#FAF8F5;padding:24px;color:#141413">' +
    '<div style="max-width:620px;margin:0 auto;background:#FFFFFF;border:1px solid #E8E3DC;border-radius:16px;padding:24px">' +
    '<p style="margin:0;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#B8532A;font-weight:700">MAVIKO · REPORTE OPERATIVO DIARIO</p>' +
    '<h2 style="margin:6px 0 4px;font-family:Georgia,serif;font-weight:500">Resumen del día (' + _mavikoEscHtmlEmail(summary.generatedAtCaracas) + ')</h2>' +
    '<p style="margin:0 0 18px;font-size:13px;color:#6B665E">Dominio oficial: somosmaviko.com · Panel equipo: <a href="https://somosmaviko.com/admin" style="color:#B8532A">somosmaviko.com/admin</a></p>' +
    '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:18px">' +
    '<div style="flex:1;min-width:120px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:12px;padding:12px"><div style="font-size:11px;color:#6B665E">Por verificar</div><div style="font-size:20px;font-weight:700">' + summary.pendingVerification.length + '</div></div>' +
    '<div style="flex:1;min-width:120px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:12px;padding:12px"><div style="font-size:11px;color:#6B665E">Saldos por cobrar</div><div style="font-size:20px;font-weight:700;color:#B8532A">$' + summary.totalOpenBalanceUSD.toFixed(2) + '</div></div>' +
    '<div style="flex:1;min-width:120px;background:#FAF8F5;border:1px solid #E8E3DC;border-radius:12px;padding:12px"><div style="font-size:11px;color:#6B665E">Stock bajo (≤2)</div><div style="font-size:20px;font-weight:700">' + summary.lowStockItems.length + '</div></div>' +
    '</div>' +
    '<h3 style="margin:18px 0 6px;font-size:14px;border-bottom:1px solid #E8E3DC;padding-bottom:4px">1. Pagos pendientes por verificar (' + summary.pendingVerification.length + ')</h3>' +
    renderList(summary.pendingVerification, 'Sin pagos pendientes por verificar hoy.', function (it) {
      return '<strong>' + _mavikoEscHtmlEmail(it.code) + '</strong> · ' + _mavikoEscHtmlEmail(it.cliente) + ' (' + _mavikoEscHtmlEmail(it.tel) + ') — $' + it.totalUsd.toFixed(2) + ' USD';
    }) +
    '<h3 style="margin:18px 0 6px;font-size:14px;border-bottom:1px solid #E8E3DC;padding-bottom:4px">2. Saldos pendientes / Plan 50-50 (' + summary.openBalances.length + ')</h3>' +
    renderList(summary.openBalances, 'Sin saldos pendientes por cobrar.', function (it) {
      return '<strong>' + _mavikoEscHtmlEmail(it.code) + '</strong> · ' + _mavikoEscHtmlEmail(it.cliente) + ' — Saldo: <strong style="color:#B8532A">$' + it.saldoUsd.toFixed(2) + ' USD</strong>';
    }) +
    '<h3 style="margin:18px 0 6px;font-size:14px;border-bottom:1px solid #E8E3DC;padding-bottom:4px">3. Inventario con stock bajo ≤ 2 uds (' + summary.lowStockItems.length + ')</h3>' +
    renderList(summary.lowStockItems, 'Sin alertas de stock bajo.', function (it) {
      return '<strong>' + _mavikoEscHtmlEmail(it.nombre) + '</strong> (' + _mavikoEscHtmlEmail(it.id) + ') — Quedan <strong>' + it.stock + '</strong> [' + _mavikoEscHtmlEmail(it.detalle) + ']';
    }) +
    '<h3 style="margin:18px 0 6px;font-size:14px;border-bottom:1px solid #E8E3DC;padding-bottom:4px">4. Carritos abandonados recientes (' + summary.recentAbandoned.length + ')</h3>' +
    renderList(summary.recentAbandoned, 'Sin carritos abandonados registrados.', function (it) {
      return _mavikoEscHtmlEmail(it.cliente) + ' (' + _mavikoEscHtmlEmail(it.tel) + ') — ' + _mavikoEscHtmlEmail(it.detalle);
    }) +
    '<div style="margin-top:22px;text-align:center"><a href="https://somosmaviko.com/admin" style="display:inline-block;background:#141413;color:#FAF8F5;text-decoration:none;padding:11px 22px;border-radius:999px;font-size:13px;font-weight:600">Abrir Panel MAVIKO /admin</a></div>' +
    '</div></div>';

  MailApp.sendEmail({
    to: recipient,
    subject: 'MAVIKO · Reporte Diario (' + summary.pendingVerification.length + ' por verificar · $' + summary.totalOpenBalanceUSD.toFixed(2) + ' por cobrar)',
    htmlBody: html,
    name: 'MAVIKO Operación Automática'
  });

  return summary;
}

function mavikoEnviarResumenDiarioManual() {
  var ui = SpreadsheetApp.getUi();
  var s = mavikoEnviarResumenDiarioOperativo();
  var recipient = String(PropertiesService.getScriptProperties().getProperty('DAILY_REPORT_EMAIL') || 'hola@somosmaviko.com').trim();
  ui.alert(
    '✓ Resumen diario enviado a ' +
      recipient +
      '\n\n• Por verificar: ' + s.pendingVerification.length +
      '\n• Saldos pendientes: $' + s.totalOpenBalanceUSD.toFixed(2) + ' USD' +
      '\n• Stock bajo (≤2): ' + s.lowStockItems.length +
      '\n• Carritos abandonados: ' + s.recentAbandoned.length
  );
}

function mavikoActivarResumenDiario8AM() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'mavikoEnviarResumenDiarioOperativo') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('mavikoEnviarResumenDiarioOperativo')
    .timeBased()
    .everyDays(1)
    .atHour(8)
    .inTimezone('America/Caracas')
    .create();
  SpreadsheetApp.getUi().alert('✓ Resumen Diario automático activado.\nLlegará cada mañana a las 8:00 AM (hora Caracas) a hola@somosmaviko.com.');
}

function mavikoDesactivarResumenDiario() {
  var triggers = ScriptApp.getProjectTriggers();
  var removed = 0;
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'mavikoEnviarResumenDiarioOperativo') {
      ScriptApp.deleteTrigger(triggers[i]);
      removed++;
    }
  }
  SpreadsheetApp.getUi().alert(
    removed > 0
      ? '✓ Resumen Diario automático desactivado (' + removed + ' disparador eliminado).'
      : 'No había ningún Resumen Diario automático activo.'
  );
}
