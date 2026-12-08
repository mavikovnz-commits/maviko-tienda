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

// Corrección 5: Matriz estricta de transiciones de estado válidas
var ALLOWED_STATE_TRANSITIONS = {
  'Pendiente de pago': ['Pago reportado', 'Pago en revisión', 'Pago confirmado', 'Cancelado'],
  'Pago reportado': ['Pago en revisión', 'Pago confirmado', 'Cancelado'],
  'Pago en revisión': ['Pago confirmado', 'Cancelado'],
  'Pago confirmado': ['En preparación', 'Enviado', 'Cancelado', 'Reembolsado'],
  'En preparación': ['Enviado', 'Cancelado', 'Reembolsado'],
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
  admin_verify_account_email: true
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

function escribirEnPrimeraFilaVacia(sheet, rowValues) {
  if (!sheet) {
    throw new Error('Hoja destino inválida.');
  }
  var cleanRow = rowValues.map(sanitizeCell);
  var targetRow = Math.max(2, sheet.getLastRow() + 1);
  sheet.getRange(targetRow, 1, 1, cleanRow.length).setValues([cleanRow]);
  SpreadsheetApp.flush();

  if (sheet.getLastRow() < targetRow) {
    throw new Error('No se pudo confirmar la escritura en la hoja ' + sheet.getName());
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
function _reserveInventoryUnlocked(ss, codigoPedido, itemsInmediata) {
  if (!Array.isArray(itemsInmediata) || itemsInmediata.length === 0) {
    return { ok: true, reservedCount: 0 };
  }

  // Si es un reintento de recuperación y ya existe reserva activa para este pedido, no descontar doble
  if (hasActiveInventoryReservation(ss, codigoPedido)) {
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

    for (var eIdx = 0; eIdx < reservationEntries.length; eIdx++) {
      var entry = reservationEntries[eIdx];
      escribirEnPrimeraFilaVacia(resSheet, [
        codigoPedido,
        entry.id,
        entry.nombre,
        entry.talla,
        entry.cantidad,
        'RESERVADO',
        nowIso,
        nowIso
      ]);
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

  var pedidos = [];
  collectVentasForPhone(ss, telNorm, pedidos);
  collectEncargosForPhone(ss, telNorm, pedidos);
  pedidos.reverse();

  var puntosTotales = getConfirmedPointsBalance(ss, telNorm);
  var cupones = getActiveCouponsForPhone(ss, telNorm);

  return jsonOut('success', 'Resumen de cuenta consultado.', {
    puntosTotales: puntosTotales,
    cupones: cupones,
    pedidos: pedidos
  });
}

function collectVentasForPhone(ss, telNorm, targetArray) {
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

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[colTel]) !== telNorm) continue;

    var estado = String(r[colEstado] || 'Pendiente de pago');
    var esConfirmado =
      estado === 'Pago confirmado' ||
      estado === 'En preparación' ||
      estado === 'Enviado' ||
      estado === 'Entregado' ||
      estado.indexOf('Pago confirmado') === 0;

    targetArray.push({
      tipo: 'Compra',
      codigo: String(r[colCodigo] || ''),
      fecha: String(r[colFecha] || ''),
      productos: String(r[colProd] || ''),
      totalUSD: parseMoney(r[colTotal]).toFixed(2),
      agencia: String(r[colAgencia] || ''),
      metodoPago: String(r[colMetodo] || ''),
      estado: estado,
      guia: String(r[colGuia] || 'Pendiente') || 'Pendiente',
      puntos: esConfirmado ? Math.max(0, parseInt(r[colPuntos] || 0, 10) || 0) : 0
    });
  }
}

function collectEncargosForPhone(ss, telNorm, targetArray) {
  var sheet = ss.getSheetByName(SHEETS.ENCARGOS);
  if (!sheet || sheet.getLastRow() < 2) return;

  var hm = getHeaderMap(sheet);
  var numCols = Math.max(hm.count, 12);
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, numCols).getValues();

  var colFecha = findColIndex(hm, ['fecha', 'fecha_hora'], 0);
  var colTel = findColIndex(hm, ['telefono', 'whatsapp', 'tel'], 2);
  var colProd = findColIndex(hm, ['producto', 'productos', 'articulos', 'detalle'], 3);
  var colTotal = findColIndex(hm, ['total_encargo_usd', 'total_usd', 'total'], 6);
  var colEstado = findColIndex(hm, ['estado', 'estatus', 'status'], 9);
  var colCodigo = findColIndex(hm, ['codigo_pedido', 'id_encargo', 'codigo'], 12);
  var colMetodo = findColIndex(hm, ['metodo_pago', 'metodo'], 13);
  var colAgencia = findColIndex(hm, ['agencia_envio', 'agencia'], 15);
  var colGuia = findColIndex(hm, ['guia', 'numero_guia', 'tracking'], 17);

  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (normalizePhone(r[colTel]) !== telNorm) continue;

    targetArray.push({
      tipo: 'Encargo',
      codigo: colCodigo < r.length ? String(r[colCodigo] || '') : '',
      fecha: String(r[colFecha] || ''),
      productos: String(r[colProd] || ''),
      totalUSD: parseMoney(r[colTotal]).toFixed(2),
      agencia: colAgencia < r.length ? String(r[colAgencia] || '') : '',
      metodoPago: colMetodo < r.length ? String(r[colMetodo] || '') : '',
      estado: String(r[colEstado] || 'Pendiente de pago'),
      guia: colGuia < r.length && r[colGuia] ? String(r[colGuia]) : 'Pendiente',
      puntos: 0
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

// ======================== MATRIZ DE TRANSICIONES Y OPERACIONES ADMIN (CORR 3 & 5) ========================

function findAllOrderRowsAcrossSheets(ss, codigoPedido) {
  var results = [];

  var sheetV = ss.getSheetByName(SHEETS.VENTAS);
  if (sheetV && sheetV.getLastRow() >= 2) {
    var hmV = getHeaderMap(sheetV);
    var numColsV = Math.max(hmV.count, 16);
    var colCodV = findColIndex(hmV, ['id_venta', 'codigo_pedido', 'codigo', 'id'], 0);
    var colTelV = findColIndex(hmV, ['telefono', 'whatsapp', 'tel'], 3);
    var colMetV = findColIndex(hmV, ['metodo_pago', 'metodo', 'pago'], 4);
    var colRefV = findColIndex(hmV, ['referencia', 'ref', 'referencia_pago'], 5);
    var colTotV = findColIndex(hmV, ['total_usd', 'total', 'monto_usd'], 8);
    var colEstV = findColIndex(hmV, ['estado', 'estatus', 'status'], 12);
    var colGuiV = findColIndex(hmV, ['guia', 'numero_guia', 'tracking'], 13);
    var colPtsV = findColIndex(hmV, ['puntos', 'puntos_ganados'], 14);

    var rowsV = sheetV.getRange(2, 1, sheetV.getLastRow() - 1, numColsV).getValues();
    for (var i = 0; i < rowsV.length; i++) {
      if (String(rowsV[i][colCodV] || '').trim().toUpperCase() === codigoPedido) {
        results.push({
          sheet: sheetV,
          sheetName: SHEETS.VENTAS,
          rowNumber: i + 2,
          telefono: String(rowsV[i][colTelV] || ''),
          totalUSD: parseMoney(rowsV[i][colTotV]),
          estado: String(rowsV[i][colEstV] || 'Pendiente de pago').trim(),
          colEstado: colEstV,
          colRef: colRefV,
          colMetodo: colMetV,
          colGuia: colGuiV,
          colPuntos: colPtsV
        });
      }
    }
  }

  var sheetE = ss.getSheetByName(SHEETS.ENCARGOS);
  if (sheetE && sheetE.getLastRow() >= 2) {
    var hmE = getHeaderMap(sheetE);
    var numColsE = Math.max(hmE.count, 18);
    var colTelE = findColIndex(hmE, ['telefono', 'whatsapp', 'tel'], 2);
    var colTotE = findColIndex(hmE, ['total_encargo_usd', 'total_usd', 'total'], 6);
    var colEstE = findColIndex(hmE, ['estado', 'estatus', 'status'], 9);
    var colCodE = findColIndex(hmE, ['codigo_pedido', 'id_encargo', 'codigo'], 12);
    var colMetE = findColIndex(hmE, ['metodo_pago', 'metodo'], 13);
    var colRefE = findColIndex(hmE, ['referencia', 'ref'], 14);
    var colGuiE = findColIndex(hmE, ['guia', 'numero_guia', 'tracking'], 17);

    var rowsE = sheetE.getRange(2, 1, sheetE.getLastRow() - 1, numColsE).getValues();
    for (var j = 0; j < rowsE.length; j++) {
      if (String(rowsE[j][colCodE] || '').trim().toUpperCase() === codigoPedido) {
        results.push({
          sheet: sheetE,
          sheetName: SHEETS.ENCARGOS,
          rowNumber: j + 2,
          telefono: String(rowsE[j][colTelE] || ''),
          totalUSD: parseMoney(rowsE[j][colTotE]),
          estado: String(rowsE[j][colEstE] || 'Pendiente de pago').trim(),
          colEstado: colEstE,
          colRef: colRefE,
          colMetodo: colMetE,
          colGuia: colGuiE,
          colPuntos: -1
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

  // Corrección 5: Solo permite confirmar desde Pendiente/Reportado/En revisión (o idempotente si ya está en Pago confirmado)
  var check = validateStateTransition(estadoAnterior, 'Pago confirmado', {
    allowIdempotentSame: true
  });
  if (!check.allowed) {
    return jsonOut('validation_error', check.message);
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

  recordAudit(
    ss,
    'ADMIN_CONFIRM_PAYMENT',
    codigo,
    operador,
    estadoAnterior +
      ' -> Pago confirmado | Puntos acreditados: ' +
      (credited ? puntosCalculados : 0) +
      (motivo ? ' | Motivo: ' + motivo : '')
  );

  return jsonOut('success', 'Pago confirmado correctamente.', {
    codigo_pedido: codigo,
    estado_anterior: estadoAnterior,
    estado: 'Pago confirmado',
    puntosAcreditados: credited ? puntosCalculados : 0,
    yaEstabaAcreditado: !credited && puntosCalculados > 0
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
      .addItem('1. Inicializar hojas auxiliares de seguridad (v2.2)', 'mavikoInicializarHojasAuxiliares')
      .addItem('2. Migrar puntos históricos confirmados (idempotente)', 'mavikoEjecutarMigracionPuntos')
      .addItem('3. Vincular y verificar correo de cliente (OTP)', 'mavikoVincularCorreoCliente')
      .addSeparator()
      .addItem('Confirmar pago de fila seleccionada (+Puntos)', 'mavikoConfirmarPagoFilaSeleccionada')
      .addItem('Cancelar pedido de fila seleccionada (-Puntos / +Stock)', 'mavikoCancelarFilaSeleccionada')
      .addItem('Reembolsar pedido de fila seleccionada (-Puntos / +Stock)', 'mavikoReembolsarFilaSeleccionada')
      .addToUi();
  } catch (e) {}
}

function mavikoInicializarHojasAuxiliares() {
  var ss = getSpreadsheet();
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
  SpreadsheetApp.getUi().alert('Hojas auxiliares v2.2 verificadas/creadas sin alterar tus hojas actuales.');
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
