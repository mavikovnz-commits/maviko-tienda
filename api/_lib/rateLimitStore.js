'use strict';

/**
 * Almacenamiento compartido para Rate Limiting distribuido y Revocación de sesiones (jti).
 *
 * Soporta:
 *   1. Upstash Redis / Vercel KV REST API (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 *      o KV_REST_API_URL + KV_REST_API_TOKEN) con operaciones atómicas (INCR + PEXPIRE NX).
 *   2. Store compartido inyectable para pruebas multi-instancia (setDistributedStoreForTests).
 *   3. Respaldo local en memoria cuando no se ha configurado Redis (con política fail-closed
 *      para operaciones sensibles cuando el store configurado falla o REQUIRE_DISTRIBUTED_RATE_LIMIT=true).
 */

const memoryCounters = new Map();
const memoryRevoked = new Map();

let injectedStore = null;

function createMemoryBackedStore() {
  return {
    async increment(key, windowMs) {
      const now = Date.now();
      const entry = memoryCounters.get(key);
      if (!entry || now >= entry.resetAt) {
        const next = { count: 1, resetAt: now + windowMs };
        memoryCounters.set(key, next);
        if (memoryCounters.size > 4000) {
          for (const [k, v] of memoryCounters.entries()) {
            if (now >= v.resetAt) memoryCounters.delete(k);
          }
        }
        return { count: 1, ttlMs: windowMs };
      }
      entry.count += 1;
      return { count: entry.count, ttlMs: Math.max(1, entry.resetAt - now) };
    },
    async setRevoked(jti, ttlMs) {
      memoryRevoked.set(String(jti), Date.now() + ttlMs);
    },
    async isRevoked(jti) {
      const exp = memoryRevoked.get(String(jti));
      if (!exp) return false;
      if (Date.now() > exp) {
        memoryRevoked.delete(String(jti));
        return false;
      }
      return true;
    },
    reset() {
      memoryCounters.clear();
      memoryRevoked.clear();
    }
  };
}

const defaultMemoryStore = createMemoryBackedStore();

function getRedisConfig(env = process.env) {
  const url = (env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const token = (env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN || '').trim();
  if (url && token) {
    return { url, token };
  }
  return null;
}

async function redisPipeline(config, commands, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3500);
  try {
    const resp = await fetchImpl(`${config.url}/pipeline`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commands),
      signal: controller.signal
    });
    if (!resp.ok) {
      throw new Error(`Redis REST HTTP ${resp.status}`);
    }
    const json = await resp.json();
    if (!Array.isArray(json)) {
      throw new Error('Respuesta inválida de Redis REST pipeline');
    }
    for (const item of json) {
      if (item && item.error) {
        throw new Error(`Redis error: ${item.error}`);
      }
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function checkDistributedRateLimit(
  bucketKey,
  limit = 30,
  windowMs = 60_000,
  options = {}
) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const failClosed = Boolean(options.failClosed);
  const requireDistributed = String(env.REQUIRE_DISTRIBUTED_RATE_LIMIT || '').toLowerCase() === 'true';
  const redisKey = `mvk:rl:${bucketKey}`;

  // 1. Store inyectado (usado en pruebas multi-instancia o adaptadores custom)
  if (injectedStore) {
    try {
      const { count, ttlMs } = await injectedStore.increment(redisKey, windowMs);
      if (count > limit) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)),
          storeUnavailable: false
        };
      }
      return {
        allowed: true,
        remaining: Math.max(0, limit - count),
        retryAfterSec: 0,
        storeUnavailable: false
      };
    } catch (err) {
      if (failClosed) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: 30,
          storeUnavailable: true
        };
      }
      // Fallo abierto controlado solo para rutas no sensibles si falla el store
      return { allowed: true, remaining: limit, retryAfterSec: 0, storeUnavailable: true };
    }
  }

  // 2. Redis REST (Upstash / Vercel KV) cuando está configurado
  const redisCfg = getRedisConfig(env);
  if (redisCfg) {
    try {
      // Pipeline atómico: INCR + PEXPIRE NX + PTTL
      const results = await redisPipeline(
        redisCfg,
        [
          ['INCR', redisKey],
          ['PEXPIRE', redisKey, String(windowMs), 'NX'],
          ['PTTL', redisKey]
        ],
        fetchImpl
      );
      const count = Number(results[0]?.result || 1);
      let ttlMs = Number(results[2]?.result || windowMs);
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) ttlMs = windowMs;

      if (count > limit) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)),
          storeUnavailable: false
        };
      }
      return {
        allowed: true,
        remaining: Math.max(0, limit - count),
        retryAfterSec: 0,
        storeUnavailable: false
      };
    } catch {
      if (failClosed) {
        return {
          allowed: false,
          remaining: 0,
          retryAfterSec: 30,
          storeUnavailable: true
        };
      }
    }
  } else if (requireDistributed && failClosed) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: 30,
      storeUnavailable: true
    };
  }

  // 3. Respaldo en memoria local
  const { count, ttlMs } = await defaultMemoryStore.increment(redisKey, windowMs);
  if (count > limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.max(1, Math.ceil(ttlMs / 1000)),
      storeUnavailable: false
    };
  }
  return {
    allowed: true,
    remaining: Math.max(0, limit - count),
    retryAfterSec: 0,
    storeUnavailable: false
  };
}

async function markSessionRevoked(jti, ttlMs = 7 * 24 * 60 * 60 * 1000, options = {}) {
  if (!jti) return;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const key = `mvk:revoked:${jti}`;

  await defaultMemoryStore.setRevoked(jti, ttlMs);

  if (injectedStore && typeof injectedStore.setRevoked === 'function') {
    await injectedStore.setRevoked(jti, ttlMs);
    return;
  }

  const redisCfg = getRedisConfig(env);
  if (redisCfg) {
    try {
      await redisPipeline(redisCfg, [['SET', key, '1', 'PX', String(ttlMs)]], fetchImpl);
    } catch {
      // Apps Script Revoked_Sessions actúa como respaldo persistente
    }
  }
}

async function isSessionRevokedInStore(jti, options = {}) {
  if (!jti) return false;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const key = `mvk:revoked:${jti}`;

  if (await defaultMemoryStore.isRevoked(jti)) return true;

  if (injectedStore && typeof injectedStore.isRevoked === 'function') {
    try {
      if (await injectedStore.isRevoked(jti)) return true;
    } catch {
      return false;
    }
  }

  const redisCfg = getRedisConfig(env);
  if (redisCfg) {
    try {
      const results = await redisPipeline(redisCfg, [['GET', key]], fetchImpl);
      return Boolean(results[0]?.result);
    } catch {
      return false;
    }
  }
  return false;
}

async function setEphemeralFlag(flagKey, ttlMs = 15 * 60 * 1000, options = {}) {
  if (!flagKey) return;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const memKey = `flag:${flagKey}`;
  const redisKey = `mvk:flag:${flagKey}`;

  await defaultMemoryStore.setRevoked(memKey, ttlMs);

  if (injectedStore && typeof injectedStore.setRevoked === 'function') {
    await injectedStore.setRevoked(memKey, ttlMs);
    return;
  }

  const redisCfg = getRedisConfig(env);
  if (redisCfg) {
    try {
      await redisPipeline(redisCfg, [['SET', redisKey, '1', 'PX', String(ttlMs)]], fetchImpl);
    } catch {
      // Fallback en memoria local
    }
  }
}

async function hasEphemeralFlag(flagKey, options = {}) {
  if (!flagKey) return false;
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const memKey = `flag:${flagKey}`;
  const redisKey = `mvk:flag:${flagKey}`;

  if (await defaultMemoryStore.isRevoked(memKey)) return true;

  if (injectedStore && typeof injectedStore.isRevoked === 'function') {
    try {
      if (await injectedStore.isRevoked(memKey)) return true;
    } catch {
      return false;
    }
  }

  const redisCfg = getRedisConfig(env);
  if (redisCfg) {
    try {
      const results = await redisPipeline(redisCfg, [['GET', redisKey]], fetchImpl);
      return Boolean(results[0]?.result);
    } catch {
      return false;
    }
  }
  return false;
}

function setDistributedStoreForTests(store) {
  injectedStore = store || null;
}

function resetRateLimitStoreForTests() {
  defaultMemoryStore.reset();
  injectedStore = null;
}

module.exports = {
  createMemoryBackedStore,
  checkDistributedRateLimit,
  markSessionRevoked,
  isSessionRevokedInStore,
  setEphemeralFlag,
  hasEphemeralFlag,
  setDistributedStoreForTests,
  resetRateLimitStoreForTests
};
