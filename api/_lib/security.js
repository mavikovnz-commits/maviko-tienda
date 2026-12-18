'use strict';

const crypto = require('crypto');
const {
  checkDistributedRateLimit,
  markSessionRevoked,
  isSessionRevokedInStore,
  resetRateLimitStoreForTests
} = require('./rateLimitStore');

const SESSION_COOKIE_NAME = 'maviko_session';
const STAFF_SESSION_COOKIE_NAME = 'maviko_staff_session';
const DEFAULT_SESSION_TTL_SEC = 60 * 60 * 24 * 7; // 7 días
const DEFAULT_STAFF_SESSION_TTL_SEC = 60 * 60 * 12; // 12 horas
const MAX_BODY_BYTES = 32 * 1024; // 32 KB
const MIN_SECRET_LENGTH = 32; // Corrección 8: mínimo unificado de 32 caracteres en Vercel y Apps Script

function isValidSecret(secret) {
  return typeof secret === 'string' && secret.trim().length >= MIN_SECRET_LENGTH;
}

function getClientIp(req) {
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  const realIp = req.headers?.['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

async function checkRateLimit(bucketKey, limit = 30, windowMs = 60_000, options = {}) {
  return checkDistributedRateLimit(bucketKey, limit, windowMs, options);
}

function resetRateLimitsForTests() {
  resetRateLimitStoreForTests();
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hmacSha256Hex(secret, message) {
  return crypto.createHmac('sha256', String(secret)).update(String(message), 'utf8').digest('hex');
}

function sha256Hex(message) {
  return crypto.createHash('sha256').update(String(message), 'utf8').digest('hex');
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value
      .map((item) => (item === undefined || typeof item === 'function' || typeof item === 'symbol' ? 'null' : canonicalStringify(item)))
      .join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined && typeof value[k] !== 'function' && typeof value[k] !== 'symbol')
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

function hashCanonicalPayload(value) {
  return sha256Hex(canonicalStringify(value || {}));
}

function signBridgeEnvelope(action, payload, bridgeSecret, adminSecret = null) {
  if (!isValidSecret(bridgeSecret)) {
    const err = new Error(`APPS_SCRIPT_BRIDGE_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  if (adminSecret !== null && adminSecret !== undefined && !isValidSecret(adminSecret)) {
    const err = new Error(`ADMIN_API_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  const ts = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const bodyCanon = canonicalStringify(payload || {});
  const signingInput = `${ts}.${nonce}.${action}.${bodyCanon}`;
  const sig = hmacSha256Hex(bridgeSecret, signingInput);

  const auth = { ts, nonce, sig };
  if (adminSecret) {
    auth.adminSig = hmacSha256Hex(adminSecret, `${signingInput}.ADMIN`);
  }
  return { auth, action, payload: payload || {} };
}

function verifyBridgeEnvelope(envelope, bridgeSecret, maxSkewMs = 5 * 60 * 1000) {
  if (!isValidSecret(bridgeSecret)) {
    return { valid: false, reason: 'invalid_secret_config' };
  }
  if (!envelope || typeof envelope !== 'object' || !envelope.auth || !envelope.action) {
    return { valid: false, reason: 'missing_envelope' };
  }
  const { ts, nonce, sig } = envelope.auth;
  if (!ts || !nonce || !sig) {
    return { valid: false, reason: 'missing_auth_fields' };
  }
  if (Math.abs(Date.now() - Number(ts)) > maxSkewMs) {
    return { valid: false, reason: 'timestamp_expired' };
  }
  const bodyCanon = canonicalStringify(envelope.payload || {});
  const signingInput = `${ts}.${nonce}.${envelope.action}.${bodyCanon}`;
  const expected = hmacSha256Hex(bridgeSecret, signingInput);
  if (!timingSafeEqualStr(sig, expected)) {
    return { valid: false, reason: 'invalid_signature' };
  }
  return { valid: true };
}

function parseCookies(req) {
  const header = req.headers?.cookie;
  const cookies = {};
  if (!header || typeof header !== 'string') return cookies;
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  });
  return cookies;
}

function createSessionToken(phoneNormalized, secret, ttlSec = DEFAULT_SESSION_TTL_SEC) {
  if (!isValidSecret(secret)) {
    const err = new Error(`SESSION_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadObj = {
    v: 1,
    jti: crypto.randomBytes(16).toString('hex'),
    sub: String(phoneNormalized),
    iat: nowSec,
    exp: nowSec + ttlSec
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = hmacSha256Hex(secret, payloadB64);
  return `${payloadB64}.${sig}`;
}

function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !isValidSecret(secret)) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = hmacSha256Hex(secret, payloadB64);
  if (!timingSafeEqualStr(sig, expected)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!decoded || decoded.v !== 1 || !decoded.sub || typeof decoded.exp !== 'number') {
      return null;
    }
    if (nowSec >= decoded.exp) return null;
    return decoded;
  } catch {
    return null;
  }
}

function getAuthenticatedSession(req, secret = process.env.SESSION_SECRET) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  return verifySessionToken(token, secret);
}

async function revokeSessionFromRequest(req, secret = process.env.SESSION_SECRET, options = {}) {
  const session = getAuthenticatedSession(req, secret);
  if (!session || !session.jti) return null;
  const remainingMs = Math.max(60_000, (session.exp - Math.floor(Date.now() / 1000)) * 1000);
  await markSessionRevoked(session.jti, remainingMs, options);
  return session;
}

async function isSessionRevoked(session, options = {}) {
  if (!session || !session.jti) return false;
  return isSessionRevokedInStore(session.jti, options);
}

function buildSessionCookieHeader(token, maxAgeSec = DEFAULT_SESSION_TTL_SEC, isSecure = true) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearSessionCookieHeader(isSecure = true) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function createStaffSessionToken(staffUser, secret, ttlSec = DEFAULT_STAFF_SESSION_TTL_SEC) {
  if (!isValidSecret(secret)) {
    const err = new Error(`SESSION_SECRET debe tener al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const role = String(staffUser?.role || 'VENDEDOR').toUpperCase() === 'ADMIN' ? 'ADMIN' : 'VENDEDOR';
  const payloadObj = {
    v: 2,
    scope: 'staff',
    jti: crypto.randomBytes(16).toString('hex'),
    sub: String(staffUser?.username || '').trim().toLowerCase(),
    name: String(staffUser?.nombre || staffUser?.name || staffUser?.username || '').trim().slice(0, 80),
    vendedorId: String(staffUser?.vendedorId || staffUser?.username || '').trim().slice(0, 60),
    role,
    iat: nowSec,
    exp: nowSec + ttlSec
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = hmacSha256Hex(secret, `STAFF.${payloadB64}`);
  return `${payloadB64}.${sig}`;
}

function verifyStaffSessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !isValidSecret(secret)) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sig] = parts;
  const expected = hmacSha256Hex(secret, `STAFF.${payloadB64}`);
  if (!timingSafeEqualStr(sig, expected)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !decoded ||
      decoded.v !== 2 ||
      decoded.scope !== 'staff' ||
      !decoded.sub ||
      !['ADMIN', 'VENDEDOR'].includes(decoded.role) ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    if (nowSec >= decoded.exp) return null;
    return decoded;
  } catch {
    return null;
  }
}

function getAuthenticatedStaffSession(req, secret = process.env.SESSION_SECRET) {
  const cookies = parseCookies(req);
  const token = cookies[STAFF_SESSION_COOKIE_NAME];
  return verifyStaffSessionToken(token, secret);
}

async function revokeStaffSessionFromRequest(req, secret = process.env.SESSION_SECRET, options = {}) {
  const session = getAuthenticatedStaffSession(req, secret);
  if (!session || !session.jti) return null;
  const remainingMs = Math.max(60_000, (session.exp - Math.floor(Date.now() / 1000)) * 1000);
  await markSessionRevoked(session.jti, remainingMs, options);
  return session;
}

function buildStaffSessionCookieHeader(token, maxAgeSec = DEFAULT_STAFF_SESSION_TTL_SEC, isSecure = true) {
  const parts = [
    `${STAFF_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSec}`
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearStaffSessionCookieHeader(isSecure = true) {
  const parts = [
    `${STAFF_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

function isRequestSecure(req) {
  const proto = req.headers?.['x-forwarded-proto'];
  if (proto === 'https') return true;
  if (process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') return true;
  return false;
}

function checkAllowedOrigin(req) {
  const origin = req.headers?.origin;
  if (!origin) return true;
  const host = req.headers?.host;
  try {
    const originUrl = new URL(origin);
    if (host && originUrl.host === host) return true;
  } catch {
    return false;
  }

  const configured = (process.env.ALLOWED_ORIGINS || 'https://somosmaviko.com,https://www.somosmaviko.com,https://maviko-tienda.vercel.app')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (configured.includes(origin)) return true;

  if (process.env.VERCEL_URL && origin === `https://${process.env.VERCEL_URL}`) {
    return true;
  }

  return false;
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      const size = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
      if (size > maxBytes) {
        const err = new Error('El cuerpo de la solicitud excede el tamaño máximo permitido.');
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      return req.body;
    }
    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    if (Buffer.byteLength(rawStr, 'utf8') > maxBytes) {
      const err = new Error('El cuerpo de la solicitud excede el tamaño máximo permitido.');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    try {
      return rawStr.trim() ? JSON.parse(rawStr) : {};
    } catch {
      const err = new Error('JSON inválido.');
      err.code = 'INVALID_JSON';
      throw err;
    }
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        const err = new Error('El cuerpo de la solicitud excede el tamaño máximo permitido.');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('JSON inválido.');
        err.code = 'INVALID_JSON';
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function sendJson(res, httpStatus, statusCode, message, data = null, extraHeaders = {}) {
  res.statusCode = httpStatus;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) {
      res.setHeader(k, v);
    }
  }

  const body = {
    status: statusCode,
    ok: statusCode === 'success',
    message: message || ''
  };
  if (data !== null && data !== undefined) {
    body.data = data;
  }
  res.end(JSON.stringify(body));
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 4) return '***';
  return `***${digits.slice(-4)}`;
}

function safeLogError(context, err, meta = {}) {
  const sanitizedMeta = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (/tel|phone|whatsapp|dir|address|ref|secret|token|otp|cedula|pass|cookie|sig/i.test(k)) {
      sanitizedMeta[k] = '[REDACTED]';
    } else {
      sanitizedMeta[k] = v;
    }
  }
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      context,
      error: err?.message || String(err),
      meta: sanitizedMeta
    })
  );
}

function verifyAdminAuthorization(req, adminSecret = process.env.ADMIN_API_SECRET) {
  if (!isValidSecret(adminSecret)) {
    return false;
  }
  const authHeader = req.headers?.authorization || '';
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length).trim();
  return timingSafeEqualStr(provided, adminSecret);
}

module.exports = {
  SESSION_COOKIE_NAME,
  STAFF_SESSION_COOKIE_NAME,
  DEFAULT_SESSION_TTL_SEC,
  DEFAULT_STAFF_SESSION_TTL_SEC,
  MAX_BODY_BYTES,
  MIN_SECRET_LENGTH,
  isValidSecret,
  getClientIp,
  checkRateLimit,
  resetRateLimitsForTests,
  timingSafeEqualStr,
  hmacSha256Hex,
  sha256Hex,
  canonicalStringify,
  hashCanonicalPayload,
  signBridgeEnvelope,
  verifyBridgeEnvelope,
  parseCookies,
  createSessionToken,
  verifySessionToken,
  getAuthenticatedSession,
  revokeSessionFromRequest,
  isSessionRevoked,
  buildSessionCookieHeader,
  buildClearSessionCookieHeader,
  createStaffSessionToken,
  verifyStaffSessionToken,
  getAuthenticatedStaffSession,
  revokeStaffSessionFromRequest,
  buildStaffSessionCookieHeader,
  buildClearStaffSessionCookieHeader,
  isRequestSecure,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  maskPhone,
  safeLogError,
  verifyAdminAuthorization
};
