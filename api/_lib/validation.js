'use strict';

const crypto = require('crypto');

const BUSINESS_TIMEZONE = 'America/Caracas';

const ORDER_STATES = Object.freeze([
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
]);

const COUPON_STATES = Object.freeze([
  'Disponible',
  'Reservado',
  'Utilizado',
  'Vencido',
  'Cancelado'
]);

const ALLOWED_PAYMENT_METHODS = Object.freeze([
  'Pago Móvil',
  'Zelle',
  'Efectivo / Divisas'
]);

const SHIPPING_AGENCIES = Object.freeze({
  'MRW (Cobro en Destino)': 0,
  'Zoom (Cobro en Destino)': 0,
  'Tealca (Cobro en Destino)': 0,
  'Delivery Local': 3,
  'Retiro en Tienda': 0
});

const ALLOWED_ENCARGO_PLANS = Object.freeze([
  '2 Partes (50% Abono / 50% Entrega)',
  'Pago Único (100%)'
]);

const ALLOWED_VIP_INTERESTS = Object.freeze([
  'Todo el Catálogo',
  'Solo Ofertas',
  'Calzado',
  'Bolsos y Morrales',
  'Skincare y Cosméticos'
]);

/**
 * Normaliza números de teléfono de Venezuela y números internacionales
 * para comparaciones EXACTAS (nunca includes()).
 * Ej: "0412-7701750", "+58 412 770 1750", "4127701750" -> "4127701750"
 */
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';

  // Teléfono venezolano con código país 58 (+58 0412... o +58 412...)
  let cleaned = digits;
  if (cleaned.startsWith('58') && cleaned.length >= 12 && cleaned.length <= 13) {
    cleaned = cleaned.slice(2);
  }
  cleaned = cleaned.replace(/^0+/, '');

  // Mínimo 10 dígitos (ej. 4127701750), máximo 15 (E.164)
  if (cleaned.length < 10 || cleaned.length > 15) return '';
  return cleaned;
}

/**
 * Formato legible seguro para Google Sheets (nunca empieza con "+").
 */
function formatPhoneForDisplay(normalized) {
  if (!normalized) return '';
  if (normalized.length === 10 && /^4\d{9}$/.test(normalized)) {
    return `0${normalized.slice(0, 3)}-${normalized.slice(3)}`;
  }
  return normalized;
}

function cleanText(val, maxLen = 200) {
  const str = String(val ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim();
  return str.slice(0, maxLen);
}

/**
 * Protege contra inyección de fórmulas en Google Sheets (=, +, -, @, tab, cr)
 * sin alterar teléfonos o referencias legítimas que ya empiezan con dígito/letra.
 */
function sanitizeForSheet(val, maxLen = 500) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  const cleaned = cleanText(val, maxLen);
  if (!cleaned) return '';
  if (/^[=+\-@\t\r]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

function validateSafeMediaUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return '';
  if (raw.startsWith('./') && !raw.includes('..') && !raw.includes('"') && !raw.includes("'")) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

function generateOrderCode(now = new Date()) {
  const year = getCaracasYear(now);
  const uuid = crypto.randomUUID().toUpperCase();
  return `MVK-VEN-${year}-${uuid}`;
}

function getCaracasYear(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: BUSINESS_TIMEZONE,
      year: 'numeric'
    }).format(date);
  } catch {
    return String(date.getUTCFullYear());
  }
}

function formatCaracasTimestamp(date = new Date()) {
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: BUSINESS_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
    return `${fmt.format(date).replace(' ', 'T')}-04:00`;
  } catch {
    return date.toISOString();
  }
}

function formatCaracasDisplayDate(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('es-VE', {
      timeZone: BUSINESS_TIMEZONE,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function isValidEmail(email) {
  const s = String(email || '').trim().toLowerCase();
  if (!s || s.length > 150) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s);
}

function isValidCouponCode(code) {
  const s = String(code || '').trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9\-_]{3,31}$/.test(s);
}

function isValidRequestId(reqId) {
  const s = String(reqId || '').trim();
  return /^[a-zA-Z0-9\-_]{12,64}$/.test(s);
}

function isValidOrderCode(code) {
  const s = String(code || '').trim().toUpperCase();
  return /^MVK-(?:(?:VEN|DIR)-\d{4}-[A-F0-9-]{4,36}|\d{4}-[A-Z0-9]{4,12})$/.test(s);
}

function isValidReference(ref) {
  const s = String(ref || '').trim();
  if (!s) return true; // Opcional al crear solicitud
  return /^[A-Za-z0-9\-\s#/.]{4,40}$/.test(s);
}

function validateOrderRequest(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    return { valid: false, errors: ['Solicitud inválida.'] };
  }

  // Rechazar explícitamente intentos de enviar operaciones administrativas o confirmar pago desde el cliente
  if (body.tipo && !['solicitud_pedido', 'pedido_web'].includes(String(body.tipo))) {
    return {
      valid: false,
      errors: ['Tipo de operación no permitido en este endpoint público.']
    };
  }

  const requestId = cleanText(body.request_id, 64);
  if (!isValidRequestId(requestId)) {
    errors.push('Falta un identificador único de solicitud (request_id) válido.');
  }

  const cliente = cleanText(body.cliente, 100);
  if (cliente.length < 2) {
    errors.push('Ingresa tu nombre y apellido (mínimo 2 caracteres).');
  }

  const telefonoNorm = normalizePhone(body.telefono);
  if (!telefonoNorm) {
    errors.push('Ingresa un número de WhatsApp válido (Ej: 04121234567).');
  }

  const email = body.email ? cleanText(body.email, 150).toLowerCase() : '';
  if (email && !isValidEmail(email)) {
    errors.push('El correo electrónico no tiene un formato válido.');
  }

  const metodoPago = cleanText(body.metodo_pago, 50);
  if (!ALLOWED_PAYMENT_METHODS.includes(metodoPago)) {
    errors.push('Método de pago no válido.');
  }

  const agenciaEnvio = cleanText(body.agencia_envio, 60);
  if (!Object.prototype.hasOwnProperty.call(SHIPPING_AGENCIES, agenciaEnvio)) {
    errors.push('Agencia o modalidad de envío no válida.');
  }

  const direccion = cleanText(body.direccion, 220);
  if (agenciaEnvio !== 'Retiro en Tienda' && direccion.length < 3) {
    errors.push('Indica tu ciudad, estado o agencia de entrega.');
  }

  const referencia = cleanText(body.referencia, 40);
  if (referencia && !isValidReference(referencia)) {
    errors.push('El número de referencia contiene caracteres inválidos o longitud incorrecta (4-40 caracteres).');
  }

  const planEncargo = cleanText(body.plan_encargo || ALLOWED_ENCARGO_PLANS[0], 60);
  if (!ALLOWED_ENCARGO_PLANS.includes(planEncargo)) {
    errors.push('Plan de pago para encargo inválido.');
  }

  let fechaEncargo = '';
  if (body.fecha_encargo) {
    const f = cleanText(body.fecha_encargo, 20);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) {
      errors.push('La fecha tentativa de encargo debe tener formato AAAA-MM-DD.');
    } else {
      fechaEncargo = f;
    }
  }

  let cupon = '';
  if (body.cupon) {
    const c = cleanText(body.cupon, 32).toUpperCase();
    if (!isValidCouponCode(c)) {
      errors.push('El código de cupón no tiene un formato válido.');
    } else {
      cupon = c;
    }
  }

  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) {
    errors.push('El pedido debe contener entre 1 y 30 artículos.');
  }

  const itemsSanitizados = [];
  if (Array.isArray(body.items)) {
    for (const rawItem of body.items) {
      if (!rawItem || typeof rawItem !== 'object') {
        errors.push('Artículo malformado en el carrito.');
        continue;
      }
      const id = cleanText(rawItem.id, 60);
      const cantidad = Number(rawItem.cantidad);
      const esExterno = Boolean(rawItem.esExterno);
      const modalidad = cleanText(rawItem.modalidad || 'Inmediata', 20);
      const talla = cleanText(rawItem.tallaSeleccionada || rawItem.talla || '', 40);
      const nombreExterno = esExterno ? cleanText(rawItem.nombre, 120) : '';

      if (!id) {
        errors.push('Un artículo del carrito no tiene identificador válido.');
        continue;
      }
      if (!Number.isInteger(cantidad) || cantidad < 1 || cantidad > 20) {
        errors.push(`Cantidad inválida para el artículo ${id} (debe ser entre 1 y 20).`);
        continue;
      }
      if (!['Inmediata', 'Encargo'].includes(modalidad)) {
        errors.push(`Modalidad inválida para el artículo ${id}.`);
        continue;
      }
      if (esExterno && !nombreExterno) {
        errors.push('El encargo especial requiere un nombre o referencia.');
        continue;
      }
      itemsSanitizados.push({
        id,
        cantidad,
        modalidad: esExterno ? 'Encargo' : modalidad,
        talla,
        esExterno,
        nombreExterno
      });
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    value: {
      request_id: requestId,
      cliente,
      telefono_normalizado: telefonoNorm,
      telefono_display: formatPhoneForDisplay(telefonoNorm),
      email,
      metodo_pago: metodoPago,
      referencia,
      agencia_envio: agenciaEnvio,
      direccion: direccion || 'Retiro en Tienda',
      fecha_encargo: fechaEncargo,
      plan_encargo: planEncargo,
      cupon,
      items: itemsSanitizados
    }
  };
}

function validateReportPaymentRequest(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    return { valid: false, errors: ['Solicitud inválida.'] };
  }
  const codigoPedido = cleanText(body.codigo_pedido, 64).toUpperCase();
  if (!isValidOrderCode(codigoPedido)) {
    errors.push('Código de pedido inválido.');
  }
  const telefonoNorm = normalizePhone(body.telefono);
  if (!telefonoNorm) {
    errors.push('Número de WhatsApp inválido.');
  }
  const referencia = cleanText(body.referencia, 40);
  if (!referencia || !isValidReference(referencia)) {
    errors.push('Ingresa una referencia bancaria válida (4 a 40 caracteres).');
  }
  const metodoPago = body.metodo_pago ? cleanText(body.metodo_pago, 50) : '';
  if (metodoPago && !ALLOWED_PAYMENT_METHODS.includes(metodoPago)) {
    errors.push('Método de pago inválido.');
  }
  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    value: {
      codigo_pedido: codigoPedido,
      telefono_normalizado: telefonoNorm,
      referencia,
      metodo_pago: metodoPago
    }
  };
}

function validateVipSubscriptionRequest(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    return { valid: false, errors: ['Solicitud inválida.'] };
  }
  const nombre = cleanText(body.nombre, 100);
  if (nombre.length < 2) errors.push('Ingresa tu nombre completo.');

  const telefonoNorm = normalizePhone(body.telefono);
  if (!telefonoNorm) errors.push('Ingresa un número de WhatsApp válido.');

  const email = body.email ? cleanText(body.email, 150).toLowerCase() : '';
  if (email && !isValidEmail(email)) errors.push('Correo electrónico inválido.');

  const interes = cleanText(body.interes || 'Todo el Catálogo', 60);
  if (!ALLOWED_VIP_INTERESTS.includes(interes)) {
    errors.push('Categoría de interés no válida.');
  }

  if (body.consentimiento_marketing !== true) {
    errors.push('Debes aceptar recibir comunicaciones de MAVIKO Club para suscribirte.');
  }

  if (errors.length > 0) return { valid: false, errors };
  return {
    valid: true,
    value: {
      nombre,
      telefono_normalizado: telefonoNorm,
      telefono_display: formatPhoneForDisplay(telefonoNorm),
      email,
      interes,
      consentimiento_marketing: true
    }
  };
}

function validateAbandonedCartRequest(body) {
  const errors = [];
  if (!body || typeof body !== 'object') {
    return { valid: false, errors: ['Solicitud inválida.'] };
  }
  if (body.consentimiento_recordatorio !== true) {
    errors.push('Se requiere consentimiento explícito para guardar recordatorios de carrito.');
  }
  const telefonoNorm = normalizePhone(body.telefono);
  if (!telefonoNorm) errors.push('Teléfono inválido.');

  const nombre = cleanText(body.nombre || 'Cliente Web', 100);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) {
    errors.push('El carrito debe tener artículos válidos.');
  }

  if (errors.length > 0) return { valid: false, errors };
  const items = body.items.map((i) => ({
    id: cleanText(i?.id, 60),
    nombre: cleanText(i?.nombre, 120),
    cantidad: Number.isInteger(Number(i?.cantidad)) ? Math.max(1, Math.min(20, Number(i.cantidad))) : 1
  }));
  return {
    valid: true,
    value: {
      nombre,
      telefono_normalizado: telefonoNorm,
      telefono_display: formatPhoneForDisplay(telefonoNorm),
      items,
      consentimiento_recordatorio: true
    }
  };
}

module.exports = {
  BUSINESS_TIMEZONE,
  ORDER_STATES,
  COUPON_STATES,
  ALLOWED_PAYMENT_METHODS,
  SHIPPING_AGENCIES,
  ALLOWED_ENCARGO_PLANS,
  ALLOWED_VIP_INTERESTS,
  normalizePhone,
  formatPhoneForDisplay,
  cleanText,
  sanitizeForSheet,
  validateSafeMediaUrl,
  generateOrderCode,
  formatCaracasTimestamp,
  formatCaracasDisplayDate,
  isValidEmail,
  isValidCouponCode,
  isValidRequestId,
  isValidOrderCode,
  isValidReference,
  validateOrderRequest,
  validateReportPaymentRequest,
  validateVipSubscriptionRequest,
  validateAbandonedCartRequest
};
