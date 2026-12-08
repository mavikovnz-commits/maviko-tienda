'use strict';

const {
  getClientIp,
  checkRateLimit,
  sendJson,
  safeLogError
} = require('./_lib/security');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate
} = require('./_lib/catalog');
const { formatCaracasTimestamp } = require('./_lib/validation');

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;

  return async function handler(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa GET.');
    }

    const ip = getClientIp(req);
    const rl = await checkRateLimit(`catalog:${ip}`, 90, 60_000);
    if (!rl.allowed) {
      return sendJson(res, 429, 'rate_limited', 'Demasiadas solicitudes. Intenta en unos segundos.', null, {
        'Retry-After': String(rl.retryAfterSec)
      });
    }

    const urlObj = new URL(req.url || '/api/catalog', 'http://localhost');
    const onlyBcv = urlObj.searchParams.get('only') === 'bcv';
    const forceRefresh = urlObj.searchParams.get('refresh') === '1';

    try {
      if (onlyBcv) {
        const bcv = await getBcv({ forceRefresh });
        return sendJson(
          res,
          200,
          'success',
          'Tasa BCV consultada.',
          {
            bcv,
            serverTimeCaracas: formatCaracasTimestamp()
          },
          {
            'Cache-Control': 'public, s-maxage=120, stale-while-revalidate=300'
          }
        );
      }

      const [catalogRes, bcvRes] = await Promise.all([
        getCatalog({ forceRefresh }),
        getBcv({ forceRefresh }).catch(() => ({ rate: 0, source: 'unavailable', updatedAt: null, stale: true }))
      ]);

      return sendJson(
        res,
        200,
        'success',
        catalogRes.stale ? 'Catálogo desde caché de respaldo.' : 'Catálogo actualizado.',
        {
          products: catalogRes.products,
          syncedAt: catalogRes.syncedAt,
          fromCache: catalogRes.fromCache,
          stale: catalogRes.stale,
          warning: catalogRes.warning || null,
          bcv: bcvRes,
          serverTimeCaracas: formatCaracasTimestamp()
        },
        {
          'Cache-Control': catalogRes.stale
            ? 'no-store'
            : 'public, s-maxage=60, stale-while-revalidate=300'
        }
      );
    } catch (err) {
      safeLogError('api/catalog', err);
      return sendJson(
        res,
        503,
        'server_error',
        'El catálogo no está disponible temporalmente. Intenta nuevamente en unos momentos.'
      );
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
module.exports = handler;
