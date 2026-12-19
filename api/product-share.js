'use strict';

const {
  getClientIp,
  checkRateLimit,
  safeLogError
} = require('./_lib/security');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate
} = require('./_lib/catalog');
const {
  cleanText,
  validateSafeMediaUrl
} = require('./_lib/validation');

const CANONICAL_BASE_URL = 'https://somosmaviko.com';
const FALLBACK_OG_IMAGE = `${CANONICAL_BASE_URL}/og-maviko.jpg`;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function formatBsEstimate(priceUsd, bcvRate) {
  if (!Number.isFinite(priceUsd) || !Number.isFinite(bcvRate) || bcvRate <= 0) return '';
  const totalBs = Math.round(priceUsd * bcvRate * 100) / 100;
  try {
    return `Bs. ${totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  } catch {
    return `Bs. ${totalBs.toFixed(2)}`;
  }
}

function resolveShareImageUrl(product) {
  const candidates = [];
  if (product && typeof product.imagen === 'string') candidates.push(product.imagen);
  if (product && Array.isArray(product.galeriaFotos)) candidates.push(...product.galeriaFotos);

  for (const raw of candidates) {
    const safe = validateSafeMediaUrl(raw);
    if (!safe || !safe.startsWith('https://')) continue;
    // WhatsApp y Meta no renderizan SVG como og:image
    try {
      const parsed = new URL(safe);
      if (/\.svg$/i.test(parsed.pathname)) continue;
    } catch {
      continue;
    }
    return safe;
  }
  return FALLBACK_OG_IMAGE;
}

function extractProductId(req) {
  const urlObj = new URL(req.url || '/api/product-share', 'http://localhost');
  const queryId = urlObj.searchParams.get('id');
  if (queryId) return cleanText(queryId, 80);

  const match = urlObj.pathname.match(/^\/p\/([^/]+)\/?$/i);
  if (match && match[1]) {
    try {
      return cleanText(decodeURIComponent(match[1]), 80);
    } catch {
      return cleanText(match[1], 80);
    }
  }
  return '';
}

function buildProductShareHtml(product, bcvRate) {
  const encodedId = encodeURIComponent(product.id);
  const shareUrl = `${CANONICAL_BASE_URL}/p/${encodedId}`;
  const targetRelativeUrl = `/?id=${encodedId}`;
  const imageUrl = resolveShareImageUrl(product);

  const priceUsdStr = Number(product.precioUSD).toFixed(2);
  const hasDiscount = Number(product.precioAnteriorUSD) > Number(product.precioUSD);
  const oldPriceStr = hasDiscount ? Number(product.precioAnteriorUSD).toFixed(2) : '';

  const ogTitle = hasDiscount
    ? `${product.nombre} — $${priceUsdStr} USD (Antes $${oldPriceStr}) | MAVIKO`
    : `${product.nombre} — $${priceUsdStr} USD | MAVIKO`;

  const stockBadge = product.stockTotal > 0 ? 'Entrega Inmediata' : 'Por Encargo · Plan 50/50';
  const bsFormatted = formatBsEstimate(product.precioUSD, bcvRate);

  const descParts = [stockBadge];
  if (bsFormatted) descParts.push(`${bsFormatted} (tasa BCV)`);
  if (product.marca) descParts.push(product.marca);
  if (product.descripcion) {
    descParts.push(product.descripcion);
  } else {
    descParts.push('100% original con envíos asegurados en toda Venezuela.');
  }
  const ogDescription = cleanText(descParts.join(' · '), 240);

  const ogAvailability = product.stockTotal > 0 ? 'in stock' : 'preorder';
  const schemaAvailability =
    product.stockTotal > 0 ? 'https://schema.org/InStock' : 'https://schema.org/PreOrder';

  const productSchema = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.nombre,
    sku: product.id,
    image: [imageUrl],
    description: ogDescription,
    ...(product.marca ? { brand: { '@type': 'Brand', name: product.marca } } : {}),
    offers: {
      '@type': 'Offer',
      url: shareUrl,
      priceCurrency: 'USD',
      price: priceUsdStr,
      availability: schemaAvailability,
      itemCondition: 'https://schema.org/NewCondition',
      seller: {
        '@type': 'Organization',
        name: 'MAVIKO'
      }
    }
  };

  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(ogTitle)}</title>
  <meta name="description" content="${escapeHtml(ogDescription)}">
  <link rel="canonical" href="${escapeHtml(shareUrl)}">

  <meta property="og:type" content="product">
  <meta property="og:site_name" content="MAVIKO | Tienda Oficial">
  <meta property="og:url" content="${escapeHtml(shareUrl)}">
  <meta property="og:title" content="${escapeHtml(ogTitle)}">
  <meta property="og:description" content="${escapeHtml(ogDescription)}">
  <meta property="og:image" content="${escapeHtml(imageUrl)}">
  <meta property="og:image:secure_url" content="${escapeHtml(imageUrl)}">
  <meta property="og:image:alt" content="${escapeHtml(`${product.nombre} | MAVIKO`)}">
  <meta property="product:price:amount" content="${escapeHtml(priceUsdStr)}">
  <meta property="product:price:currency" content="USD">
  <meta property="product:availability" content="${escapeHtml(ogAvailability)}">

  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(ogTitle)}">
  <meta name="twitter:description" content="${escapeHtml(ogDescription)}">
  <meta name="twitter:image" content="${escapeHtml(imageUrl)}">

  <link rel="icon" type="image/svg+xml" href="/maviko-monogram.svg">
  <script type="application/ld+json">${safeJsonForScript(productSchema)}</script>
  <script>window.location.replace(${safeJsonForScript(targetRelativeUrl)});</script>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#FAF8F5;color:#141413;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
    .card{max-width:420px;width:100%;background:#fff;border:1px solid #E8E3DC;border-radius:16px;overflow:hidden;text-align:center;box-shadow:0 8px 24px rgba(20,20,19,.06)}
    .card img{width:100%;max-height:360px;object-fit:cover;display:block;background:#F2EFE9}
    .body{padding:20px}
    .eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#B8532A;font-weight:700;margin:0 0 6px}
    h1{font-size:18px;margin:0 0 8px;line-height:1.3}
    .price{font-size:17px;font-weight:700;margin:0 0 14px}
    .btn{display:inline-block;padding:11px 22px;border-radius:999px;background:#141413;color:#FAF8F5;text-decoration:none;font-size:13px;font-weight:600}
  </style>
</head>
<body>
  <main class="card">
    <img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(product.nombre)}">
    <div class="body">
      <p class="eyebrow">MAVIKO · ${escapeHtml(stockBadge)}</p>
      <h1>${escapeHtml(product.nombre)}</h1>
      <p class="price">$${escapeHtml(priceUsdStr)} USD${bsFormatted ? ` · ${escapeHtml(bsFormatted)}` : ''}</p>
      <a class="btn" href="${escapeHtml(targetRelativeUrl)}">Ver producto en MAVIKO</a>
    </div>
  </main>
</body>
</html>`;
}

function buildFallbackStoreHtml() {
  const title = 'MAVIKO | Tienda Oficial';
  const desc = 'Calzado, bolsos, skincare, fragancias y accesorios 100% originales en Venezuela con precios a tasa oficial BCV.';
  return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)}</title>
  <meta name="robots" content="noindex, follow">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="MAVIKO">
  <meta property="og:url" content="${CANONICAL_BASE_URL}/">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(desc)}">
  <meta property="og:image" content="${FALLBACK_OG_IMAGE}">
  <meta property="og:image:secure_url" content="${FALLBACK_OG_IMAGE}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(desc)}">
  <meta name="twitter:image" content="${FALLBACK_OG_IMAGE}">
  <script>window.location.replace("/");</script>
</head>
<body style="font-family:sans-serif;text-align:center;padding:48px;background:#FAF8F5;color:#141413">
  <p>Redirigiendo a <strong>MAVIKO Tienda Oficial</strong>…</p>
  <p><a href="/" style="color:#B8532A">Ir al catálogo completo</a></p>
</body>
</html>`;
}

function sendHtml(res, statusCode, html, headers = {}, isHead = false) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  for (const [key, val] of Object.entries(headers)) {
    res.setHeader(key, val);
  }
  res.end(isHead ? '' : html);
}

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;

  return async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      res.statusCode = 405;
      res.setHeader('Allow', 'GET, HEAD');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Method Not Allowed');
    }

    const isHead = method === 'HEAD';
    const ip = getClientIp(req);
    const rl = await checkRateLimit(`product_share:${ip}`, 120, 60_000);
    if (!rl.allowed) {
      res.statusCode = 429;
      res.setHeader('Retry-After', String(rl.retryAfterSec));
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Too Many Requests');
    }

    const productId = extractProductId(req);
    if (!productId) {
      return sendHtml(res, 404, buildFallbackStoreHtml(), { 'Cache-Control': 'no-store' }, isHead);
    }

    try {
      const [catalogRes, bcvRes] = await Promise.all([
        getCatalog(),
        getBcv().catch(() => ({ rate: 0 }))
      ]);

      const products = Array.isArray(catalogRes?.products) ? catalogRes.products : [];
      const found = products.find(
        (p) => p && typeof p.id === 'string' && p.id.toLowerCase() === productId.toLowerCase()
      );

      if (!found) {
        return sendHtml(res, 404, buildFallbackStoreHtml(), { 'Cache-Control': 'no-store' }, isHead);
      }

      const bcvRate = Number(bcvRes?.rate) > 0 ? Number(bcvRes.rate) : 0;
      const html = buildProductShareHtml(found, bcvRate);

      return sendHtml(
        res,
        200,
        html,
        {
          'Cache-Control': catalogRes.stale
            ? 'no-store'
            : 'public, s-maxage=120, stale-while-revalidate=600'
        },
        isHead
      );
    } catch (err) {
      safeLogError('api/product-share', err);
      return sendHtml(res, 200, buildFallbackStoreHtml(), { 'Cache-Control': 'no-store' }, isHead);
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
handler.buildProductShareHtml = buildProductShareHtml;
handler.resolveShareImageUrl = resolveShareImageUrl;
module.exports = handler;
