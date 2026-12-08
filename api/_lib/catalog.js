'use strict';

const {
  SHIPPING_AGENCIES,
  cleanText,
  validateSafeMediaUrl
} = require('./validation');

const DEFAULT_SHEET_ID = '1COZTlUBgqv2GPT6TMG1mfkkvliprvBGZw4-0-PTw5dM';
const DEFAULT_GID = '1599022863';
const IMAGEN_RESPALDO = './maviko-monogram.svg';
const CATALOG_CACHE_TTL_MS = 60 * 1000;
const BCV_CACHE_TTL_MS = 5 * 60 * 1000;

let catalogCache = {
  products: [],
  fetchedAt: 0
};

let bcvCache = {
  rate: 0,
  source: '',
  fetchedAt: 0
};

function parseGvizJson(rawText) {
  const text = String(rawText || '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Respuesta GViz inválida');
  }
  return JSON.parse(text.slice(start, end + 1));
}

function optimizeExternalImageUrl(safeUrl) {
  if (!safeUrl || !safeUrl.startsWith('https://')) return safeUrl;
  try {
    const parsed = new URL(safeUrl);
    const host = parsed.hostname.toLowerCase();

    // 1. Shopify CDN (/cdn/shop/...&width=5000 -> width=800)
    if (parsed.pathname.includes('/cdn/shop/') && parsed.searchParams.has('width')) {
      const w = Number.parseInt(parsed.searchParams.get('width'), 10);
      if (Number.isFinite(w) && w > 800) {
        parsed.searchParams.set('width', '800');
        return parsed.toString();
      }
    }

    // 2. Cencosud PIM Thumbor resizer (/adaptive-fit-in/1920x0/ -> /adaptive-fit-in/800x0/)
    if (host === 'cl-cenco-pim-resizer.ecomm.cencosud.com' && /\/adaptive-fit-in\/1\d{3}x0\//.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/adaptive-fit-in\/1\d{3}x0\//, '/adaptive-fit-in/800x0/');
      return parsed.toString();
    }

    // 3. Falabella Media (/w=1200,h=1200, -> /w=800,h=800,)
    if (host === 'media.falabella.com' && /\/w=1\d{3},h=1\d{3},/.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/w=1\d{3},h=1\d{3},/, '/w=800,h=800,');
      return parsed.toString();
    }

    return safeUrl;
  } catch {
    return safeUrl;
  }
}

function parseCatalogFromGviz(gvizData) {
  if (!gvizData || !gvizData.table || !Array.isArray(gvizData.table.rows)) {
    return [];
  }

  const headers = (gvizData.table.cols || []).map((c, idx) =>
    String(c.label || `col_${idx}`).trim().toLowerCase().replace(/\s+/g, '_')
  );

  const seenIds = new Set();
  const validProducts = [];

  for (const row of gvizData.table.rows) {
    const obj = {};
    (row.c || []).forEach((cell, idx) => {
      const key = headers[idx] || `col_${idx}`;
      obj[key] = cell && cell.v !== null && cell.v !== undefined ? String(cell.v) : '';
    });

    const activoVal = String(obj.activo || '').trim().toUpperCase();
    if (!['TRUE', 'VERDADERO', 'SI', '1'].includes(activoVal)) continue;

    const id = cleanText(obj.id, 60);
    const nombre = cleanText(obj.nombre, 160);
    if (!id || !nombre || seenIds.has(id.toLowerCase())) continue;

    const precioRaw = String(obj.preciousd || obj.precio || '0')
      .replace(/[^0-9.,]/g, '')
      .replace(',', '.');
    const precioAnteriorRaw = String(obj.precio_anterior || '0')
      .replace(/[^0-9.,]/g, '')
      .replace(',', '.');

    const precioUSD = Number.parseFloat(precioRaw);
    const precioAnteriorUSD = Number.parseFloat(precioAnteriorRaw) || 0;

    // Regla 7.1: Un producto sin precio válido (> 0) NO debe poder comprarse ni mostrarse en $0.00
    if (!Number.isFinite(precioUSD) || precioUSD <= 0 || precioUSD > 100000) continue;

    const mapaTallas = {};
    let stockTotal = 0;
    const campoStock = String(obj.stock_tallas || '').trim();
    if (campoStock.includes(':')) {
      campoStock.split(',').forEach((par) => {
        const [t, cant] = par.split(':');
        if (t && cant !== undefined) {
          const tallaKey = cleanText(t, 24).toUpperCase();
          const qty = Math.max(0, Number.parseInt(cant.trim(), 10) || 0);
          if (tallaKey) {
            mapaTallas[tallaKey] = qty;
            stockTotal += qty;
          }
        }
      });
    } else {
      stockTotal = Math.max(0, Number.parseInt(campoStock, 10) || 0);
    }

    const galeriaFotos = [obj.foto_1, obj.foto_2, obj.foto_3, obj.foto_4]
      .map((u) => optimizeExternalImageUrl(validateSafeMediaUrl(u)))
      .filter(Boolean);

    const videoURL = validateSafeMediaUrl(obj.video_url) || null;
    const fichaTecnica = obj.ficha_tecnica
      ? String(obj.ficha_tecnica)
          .split('|')
          .map((item) => cleanText(item, 200))
          .filter(Boolean)
      : [];

    seenIds.add(id.toLowerCase());
    validProducts.push({
      id,
      nombre,
      categoria: cleanText(obj.categoria || 'otros', 60).toLowerCase(),
      marca: cleanText(obj.marca || '', 60),
      precioUSD: Math.round(precioUSD * 100) / 100,
      precioAnteriorUSD:
        precioAnteriorUSD > precioUSD ? Math.round(precioAnteriorUSD * 100) / 100 : 0,
      mapaTallas,
      tieneTallas: Object.keys(mapaTallas).length > 0,
      stockTotal,
      imagen: galeriaFotos[0] || IMAGEN_RESPALDO,
      galeriaFotos,
      videoURL,
      descripcion: cleanText(obj.descripcion || '', 800),
      fichaTecnica
    });
  }

  return validProducts;
}

async function fetchCatalog({ forceRefresh = false, fetchImpl = fetch } = {}) {
  const now = Date.now();
  if (!forceRefresh && catalogCache.products.length > 0 && now - catalogCache.fetchedAt < CATALOG_CACHE_TTL_MS) {
    return {
      products: catalogCache.products,
      syncedAt: new Date(catalogCache.fetchedAt).toISOString(),
      fromCache: true,
      stale: false
    };
  }

  const sheetId = process.env.GOOGLE_SHEET_ID || DEFAULT_SHEET_ID;
  const gid = process.env.GID_CATALOGO_WEB || DEFAULT_GID;
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:json&gid=${encodeURIComponent(gid)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9000);

  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json, text/plain' },
      signal: controller.signal
    });
    if (!resp.ok) {
      throw new Error(`GViz HTTP ${resp.status}`);
    }
    const raw = await resp.text();
    const gviz = parseGvizJson(raw);
    const products = parseCatalogFromGviz(gviz);

    if (products.length > 0) {
      catalogCache = { products, fetchedAt: Date.now() };
      return {
        products,
        syncedAt: new Date(catalogCache.fetchedAt).toISOString(),
        fromCache: false,
        stale: false
      };
    }

    throw new Error('El catálogo no devolvió productos válidos.');
  } catch (err) {
    if (catalogCache.products.length > 0) {
      return {
        products: catalogCache.products,
        syncedAt: new Date(catalogCache.fetchedAt).toISOString(),
        fromCache: true,
        stale: true,
        warning: 'Mostrando última copia sincronizada por indisponibilidad temporal de Google Sheets.'
      };
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchAuthoritativeBCVRate({ forceRefresh = false, fetchImpl = fetch } = {}) {
  const now = Date.now();
  if (!forceRefresh && bcvCache.rate > 0 && now - bcvCache.fetchedAt < BCV_CACHE_TTL_MS) {
    return {
      rate: bcvCache.rate,
      source: bcvCache.source,
      updatedAt: new Date(bcvCache.fetchedAt).toISOString(),
      stale: false
    };
  }

  const sources = [
    {
      name: 'dolarvzla',
      url: 'https://rates.dolarvzla.com/bcv/current.json',
      extract: (d) => Number.parseFloat(d?.current?.usd)
    },
    {
      name: 'dolarapi',
      url: 'https://ve.dolarapi.com/v1/dolares/oficial',
      extract: (d) => Number.parseFloat(d?.promedio)
    }
  ];

  for (const src of sources) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetchImpl(src.url, { signal: controller.signal });
      if (!resp.ok) continue;
      const json = await resp.json();
      const val = src.extract(json);
      if (Number.isFinite(val) && val > 10 && val < 100000) {
        const rounded = Math.round(val * 100) / 100;
        bcvCache = { rate: rounded, source: src.name, fetchedAt: Date.now() };
        return {
          rate: rounded,
          source: src.name,
          updatedAt: new Date(bcvCache.fetchedAt).toISOString(),
          stale: false
        };
      }
    } catch {
      // Probar siguiente fuente
    } finally {
      clearTimeout(timeout);
    }
  }

  if (bcvCache.rate > 0) {
    return {
      rate: bcvCache.rate,
      source: bcvCache.source,
      updatedAt: new Date(bcvCache.fetchedAt).toISOString(),
      stale: true
    };
  }

  return { rate: 0, source: 'unavailable', updatedAt: null, stale: true };
}

/**
 * Recalcula precios, stock, descuentos, envío y totales en USD/Bs en el servidor.
 * Ignora cualquier precio o total enviado por el navegador.
 */
function priceAndValidateOrder({
  items,
  catalogProducts,
  agenciaEnvio,
  planEncargo,
  coupon = null,
  bcvRate = 0
}) {
  const byId = new Map();
  for (const p of catalogProducts || []) {
    byId.set(String(p.id).toLowerCase(), p);
  }

  const errors = [];
  const pricedItems = [];

  for (const item of items) {
    if (item.esExterno) {
      pricedItems.push({
        id: item.id,
        nombre: item.nombreExterno,
        talla: item.talla,
        cantidad: item.cantidad,
        modalidad: 'Encargo',
        esExterno: true,
        precioUnitarioUSD: 0,
        subtotalUSD: 0
      });
      continue;
    }

    const prod = byId.get(String(item.id).toLowerCase());
    if (!prod) {
      errors.push(`El producto "${item.id}" no existe o ya no está disponible en el catálogo.`);
      continue;
    }
    if (!Number.isFinite(prod.precioUSD) || prod.precioUSD <= 0) {
      errors.push(`El producto "${prod.nombre}" no tiene un precio válido configurado.`);
      continue;
    }

    let stockDisponible = prod.stockTotal;
    let tallaFinal = item.talla || '';

    if (prod.tieneTallas) {
      const tallaUpper = tallaFinal.toUpperCase();
      if (!tallaUpper || !Object.prototype.hasOwnProperty.call(prod.mapaTallas, tallaUpper)) {
        errors.push(`Debes seleccionar una talla válida para "${prod.nombre}".`);
        continue;
      }
      tallaFinal = tallaUpper;
      stockDisponible = prod.mapaTallas[tallaUpper] || 0;
    }

    if (item.modalidad === 'Inmediata' && stockDisponible < item.cantidad) {
      errors.push(
        stockDisponible <= 0
          ? `"${prod.nombre}"${tallaFinal ? ` (Talla ${tallaFinal})` : ''} no tiene stock inmediato; solicítalo bajo modalidad "Por Encargo".`
          : `Solo hay ${stockDisponible} und. disponibles de "${prod.nombre}"${tallaFinal ? ` (Talla ${tallaFinal})` : ''} para entrega inmediata.`
      );
      continue;
    }

    const subtotalLine = Math.round(prod.precioUSD * item.cantidad * 100) / 100;
    pricedItems.push({
      id: prod.id,
      nombre: prod.nombre,
      talla: tallaFinal,
      cantidad: item.cantidad,
      modalidad: item.modalidad,
      esExterno: false,
      precioUnitarioUSD: prod.precioUSD,
      subtotalUSD: subtotalLine
    });
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  const itemsInmediatos = pricedItems.filter((i) => i.modalidad === 'Inmediata');
  const itemsEncargo = pricedItems.filter((i) => i.modalidad === 'Encargo');

  const subtotalInmediataUSD =
    Math.round(itemsInmediatos.reduce((acc, i) => acc + i.subtotalUSD, 0) * 100) / 100;
  const subtotalEncargoUSD =
    Math.round(itemsEncargo.reduce((acc, i) => acc + i.subtotalUSD, 0) * 100) / 100;
  const subtotalUSD = Math.round((subtotalInmediataUSD + subtotalEncargoUSD) * 100) / 100;

  let descuentoUSD = 0;
  let cuponAplicadoCodigo = '';
  if (coupon) {
    const minCompra = Number(coupon.minCompraUSD || 0);
    const desc = Number(coupon.descuentoUSD || 0);
    if (subtotalUSD < minCompra) {
      return {
        valid: false,
        errors: [
          `El cupón ${coupon.codigo} requiere una compra mínima de $${minCompra.toFixed(2)} USD.`
        ]
      };
    }
    descuentoUSD = Math.min(subtotalUSD, Math.max(0, Math.round(desc * 100) / 100));
    cuponAplicadoCodigo = coupon.codigo;
  }

  const envioUSD = subtotalUSD > 0 ? Number(SHIPPING_AGENCIES[agenciaEnvio] || 0) : 0;
  const totalUSD = Math.round((Math.max(0, subtotalUSD - descuentoUSD) + envioUSD) * 100) / 100;
  const tasaSegura = Number.isFinite(bcvRate) && bcvRate > 0 ? Math.round(bcvRate * 100) / 100 : 0;
  const totalBS = tasaSegura > 0 ? Math.round(totalUSD * tasaSegura * 100) / 100 : 0;

  // Distribuir descuento proporcionalmente entre inmediata y encargo si el carrito es mixto
  const descuentoInm =
    subtotalUSD > 0
      ? Math.round((descuentoUSD * (subtotalInmediataUSD / subtotalUSD)) * 100) / 100
      : 0;
  const descuentoEnc = Math.round((descuentoUSD - descuentoInm) * 100) / 100;

  const totalInmediataUSD =
    itemsInmediatos.length > 0
      ? Math.round((Math.max(0, subtotalInmediataUSD - descuentoInm) + envioUSD) * 100) / 100
      : 0;
  const totalEncargoUSD =
    itemsEncargo.length > 0
      ? Math.round(
          (Math.max(0, subtotalEncargoUSD - descuentoEnc) +
            (itemsInmediatos.length === 0 ? envioUSD : 0)) *
            100
        ) / 100
      : 0;

  const esDosPartes = String(planEncargo || '').includes('2 Partes');
  const abonoEncargoUSD =
    totalEncargoUSD > 0
      ? Math.round((esDosPartes ? totalEncargoUSD * 0.5 : totalEncargoUSD) * 100) / 100
      : 0;
  const saldoEncargoUSD =
    totalEncargoUSD > 0 ? Math.round((totalEncargoUSD - abonoEncargoUSD) * 100) / 100 : 0;

  return {
    valid: true,
    pricedItems,
    itemsInmediatos,
    itemsEncargo,
    totals: {
      subtotalUSD,
      subtotalInmediataUSD,
      subtotalEncargoUSD,
      descuentoUSD,
      cuponCodigo: cuponAplicadoCodigo,
      envioUSD,
      totalUSD,
      totalInmediataUSD,
      totalEncargoUSD,
      abonoEncargoUSD,
      saldoEncargoUSD,
      tasaBCV: tasaSegura,
      totalBS
    }
  };
}

function resetCatalogCacheForTests() {
  catalogCache = { products: [], fetchedAt: 0 };
  bcvCache = { rate: 0, source: '', fetchedAt: 0 };
}

module.exports = {
  IMAGEN_RESPALDO,
  parseGvizJson,
  optimizeExternalImageUrl,
  parseCatalogFromGviz,
  fetchCatalog,
  fetchAuthoritativeBCVRate,
  priceAndValidateOrder,
  resetCatalogCacheForTests
};
