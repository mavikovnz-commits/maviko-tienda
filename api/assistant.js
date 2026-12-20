'use strict';

const {
  getClientIp,
  checkRateLimit,
  checkAllowedOrigin,
  readJsonBody,
  sendJson,
  safeLogError
} = require('./_lib/security');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate
} = require('./_lib/catalog');
const { cleanText } = require('./_lib/validation');

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_TIMEOUT_MS = 8000;
const MAX_ASSISTANT_BODY_BYTES = 8 * 1024;
const WHATSAPP_NUMBER = '584127701750';

const STOP_WORDS = new Set([
  'hola', 'buenas', 'buenos', 'dias', 'tardes', 'noches', 'quiero', 'busco', 'tienen',
  'tienes', 'hay', 'alguna', 'alguno', 'algun', 'unos', 'unas', 'para', 'con', 'sin',
  'por', 'favor', 'precio', 'precios', 'cuanto', 'cuesta', 'vale', 'como', 'donde',
  'que', 'cual', 'cuales', 'ver', 'mostrar', 'muestrame', 'dame', 'necesito', 'me',
  'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'en', 'y', 'o', 'a', 'al', 'es',
  'son', 'esta', 'estan', 'menos', 'mas', 'hasta', 'entre', 'bajo', 'debajo', 'maximo',
  'minimo', 'usd', 'dolares', 'bolivares', 'bs', 'talla', 'tallas', 'numero', 'num',
  'entrega', 'inmediata', 'stock', 'disponible', 'disponibles', 'encargo', 'oferta',
  'ofertas', 'descuento', 'descuentos', 'promo', 'hoy', 'ahora', 'maviko', 'original',
  'originales', 'algo', 'producto', 'productos', 'articulo', 'articulos', 'pieza', 'piezas'
]);

const CATEGORY_SYNONYMS = {
  calzado: ['calzado', 'zapato', 'zapatos', 'tenis', 'sneaker', 'sneakers', 'deportivo', 'deportivos', 'zapatilla', 'zapatillas', 'bota', 'botas', 'sandalia', 'sandalias', 'mocasin'],
  bolsos: ['bolso', 'bolsos', 'cartera', 'carteras', 'mochila', 'mochilas', 'morral', 'morrales', 'bandolera', 'crossbody', 'tote', 'billetera', 'maletin', 'lonchera'],
  skincare: ['skincare', 'piel', 'crema', 'cremas', 'serum', 'suero', 'limpiador', 'protector', 'solar', 'facial', 'hidratante', 'locion', 'cosmetico', 'maquillaje'],
  fragancias: ['fragancia', 'fragancias', 'perfume', 'perfumes', 'colonia', 'body', 'mist', 'splash', 'aroma'],
  accesorios: ['accesorio', 'accesorios', 'reloj', 'relojes', 'lentes', 'gafas', 'gorra', 'gorras', 'cinturon', 'correa', 'termo', 'vaso', 'stanley']
};

function normalizeStr(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function formatBs(priceUsd, bcvRate) {
  if (!Number.isFinite(priceUsd) || !Number.isFinite(bcvRate) || bcvRate <= 0) return '';
  const bs = Math.round(priceUsd * bcvRate * 100) / 100;
  try {
    return `Bs. ${bs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  } catch {
    return `Bs. ${bs.toFixed(2)}`;
  }
}

function parseUserQuery(rawMessage) {
  const clean = cleanText(rawMessage, 320);
  const norm = normalizeStr(clean);

  // 1. Detectar escalamiento humano (negociación, reclamos, mayoristas, asesor humano)
  const escalateHuman =
    /\b(reclamo|queja|devolucion|devolver|cambio|garantia|no llego|no recibi|problema con mi pedido|al mayor|mayorista|revender|descuento adicional|rebaja extra|rebajame|hablar con|asesor|humano|persona real|encargo especial|no esta en el catalogo)\b/.test(
      norm
    );

  // 2. Detectar intenciones FAQ controladas
  const faqs = [];
  if (/\b(50\/50|50%|cincuenta|por encargo|apartar|abono|abonos|plan 50)\b/.test(norm)) {
    faqs.push('plan5050');
  }
  if (/\b(envio|envios|mrw|zoom|tealca|delivery|retiro|tienda fisica|envian|despacho|donde estan|ubicacion)\b/.test(norm)) {
    faqs.push('envios');
  }
  if (/\b(pago|pagos|pago movil|zelle|divisas|efectivo|tasa|bcv|bolivares|como pagar|metodos)\b/.test(norm)) {
    faqs.push('pagos');
  }
  if (/\b(vip|club vip|puntos|cupon|cupones|beneficios|mi cuenta|otp)\b/.test(norm)) {
    faqs.push('vip');
  }
  if (/\b(original|originales|autentic|replica|copia|legit)\b/.test(norm)) {
    faqs.push('autenticidad');
  }
  if (/\b(instalar|app|aplicacion|como comprar|pasos para comprar)\b/.test(norm)) {
    faqs.push('como_comprar');
  }

  // 3. Filtros de disponibilidad y ofertas
  const wantInmediata = /\b(entrega inmediata|inmediata|en stock|disponible hoy|para hoy|en tienda)\b/.test(norm);
  const wantEncargo = /\b(por encargo|bajo encargo)\b/.test(norm) && !wantInmediata;
  const wantOfertas = /\b(oferta|ofertas|descuento|descuentos|rebaja|promo|promocion|liquidacion)\b/.test(norm);
  const wantEconomico = /\b(barato|baratos|economico|economicos|mas barato)\b/.test(norm);

  // 4. Rango de precio USD
  let minPrice = null;
  let maxPrice = null;
  const rangeMatch = norm.match(/\bentre\s+\$?(\d+(?:[.,]\d+)?)\s+y\s+\$?(\d+(?:[.,]\d+)?)/);
  if (rangeMatch) {
    minPrice = parseFloat(rangeMatch[1].replace(',', '.'));
    maxPrice = parseFloat(rangeMatch[2].replace(',', '.'));
  } else {
    const maxMatch = norm.match(
      /\b(?:menos de|menor(?:es)? (?:a|de)|hasta|maximo|max|bajo(?: de)?|debajo de|presupuesto(?: de)?|<)\s*\$?(\d+(?:[.,]\d+)?)/
    );
    if (maxMatch) {
      maxPrice = parseFloat(maxMatch[1].replace(',', '.'));
    }
    const minMatch = norm.match(/\b(?:mas de|mayor(?:es)? (?:a|de)|desde|minimo|>)\s*\$?(\d+(?:[.,]\d+)?)/);
    if (minMatch) {
      minPrice = parseFloat(minMatch[1].replace(',', '.'));
    }
  }

  // 5. Talla explícita
  let size = null;
  const sizeMatch = norm.match(/\b(?:talla|talle|numero|num\.?|us|eu)\s*[:#]?\s*([a-z0-9]{1,5}(?:\.[05])?)\b/);
  if (sizeMatch) {
    size = sizeMatch[1].toUpperCase();
  }

  // 6. Categorías detectadas por sinónimos
  const matchedCategories = [];
  for (const [cat, syns] of Object.entries(CATEGORY_SYNONYMS)) {
    if (syns.some((syn) => new RegExp(`\\b${syn}\\b`).test(norm))) {
      matchedCategories.push(cat);
    }
  }

  // 7. Palabras clave limpias (marcas, modelos, colores, SKU)
  const rawTokens = norm
    .replace(/[^a-z0-9\- ]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
  const tokens = rawTokens.filter((t) => {
    if (maxPrice !== null && t === String(Math.trunc(maxPrice))) return false;
    if (minPrice !== null && t === String(Math.trunc(minPrice))) return false;
    if (size && t.toUpperCase() === size) return false;
    return true;
  });

  const isGreetingOnly =
    /^(hola|buenas|buenos dias|buenas tardes|buenas noches|hey|hi|saludos|que tal)[!.\s?]*$/.test(norm);

  const wantsProducts =
    matchedCategories.length > 0 ||
    tokens.length > 0 ||
    wantInmediata ||
    wantEncargo ||
    wantOfertas ||
    wantEconomico ||
    maxPrice !== null ||
    minPrice !== null ||
    size !== null;

  return {
    clean,
    norm,
    escalateHuman,
    faqs,
    wantInmediata,
    wantEncargo,
    wantOfertas,
    wantEconomico,
    minPrice,
    maxPrice,
    size,
    matchedCategories,
    tokens,
    isGreetingOnly,
    wantsProducts
  };
}

function getAvailableSizes(product) {
  if (!product || !product.tieneTallas || !product.mapaTallas) return [];
  return Object.entries(product.mapaTallas)
    .filter(([, qty]) => Number(qty) > 0)
    .map(([talla]) => talla);
}

function matchesSize(product, requestedSize) {
  if (!requestedSize) return true;
  const req = requestedSize.toUpperCase();
  if (!product.mapaTallas || typeof product.mapaTallas !== 'object') return false;
  for (const [key, qty] of Object.entries(product.mapaTallas)) {
    const k = String(key).toUpperCase().trim();
    if (k === req || k.includes(req)) {
      return Number(qty) > 0;
    }
  }
  return false;
}

function searchVerifiedCatalog(products, query, bcvRate) {
  if (!Array.isArray(products) || products.length === 0 || !query.wantsProducts) {
    return [];
  }

  const scored = [];
  for (const p of products) {
    if (!p || !p.id || !p.nombre || !(p.precioUSD > 0)) continue;

    // Filtros duros solicitados por el cliente
    if (query.wantInmediata && !(p.stockTotal > 0)) continue;
    if (query.wantEncargo && p.stockTotal > 0) continue;
    if (query.wantOfertas && !(p.precioAnteriorUSD > p.precioUSD)) continue;
    if (query.maxPrice !== null && p.precioUSD > query.maxPrice) continue;
    if (query.minPrice !== null && p.precioUSD < query.minPrice) continue;
    if (query.size && !matchesSize(p, query.size)) continue;

    const hayName = normalizeStr(p.nombre);
    const hayBrand = normalizeStr(p.marca);
    const hayCat = normalizeStr(p.categoria);
    const hayDesc = normalizeStr(p.descripcion);
    const hayId = normalizeStr(p.id);

    let score = 0;

    // Coincidencia de categoría por sinónimos
    if (query.matchedCategories.length > 0) {
      let catHit = false;
      for (const catKey of query.matchedCategories) {
        const syns = CATEGORY_SYNONYMS[catKey] || [catKey];
        if (syns.some((s) => hayCat.includes(s) || hayName.includes(s))) {
          catHit = true;
          score += 12;
        }
      }
      if (!catHit && query.tokens.length === 0) continue;
    }

    // Coincidencia por tokens (marca, SKU, modelo, color)
    let tokenHits = 0;
    for (const tok of query.tokens) {
      if (hayId === tok) {
        score += 40;
        tokenHits++;
      } else if (hayBrand && hayBrand.includes(tok)) {
        score += 18;
        tokenHits++;
      } else if (hayName.includes(tok)) {
        score += 14;
        tokenHits++;
      } else if (hayCat.includes(tok)) {
        score += 10;
        tokenHits++;
      } else if (hayDesc.includes(tok)) {
        score += 5;
        tokenHits++;
      }
    }

    // Si el usuario escribió términos concretos de producto/marca y ninguno coincidió, no devolver ruido
    const nonCatTokens = query.tokens.filter((tok) => {
      for (const syns of Object.values(CATEGORY_SYNONYMS)) {
        if (syns.includes(tok)) return false;
      }
      return true;
    });
    if (nonCatTokens.length > 0 && tokenHits === 0) continue;

    // Bonus por stock inmediato y ofertas reales
    if (p.stockTotal > 0) score += 4;
    if (p.precioAnteriorUSD > p.precioUSD) score += 3;
    if (query.size && matchesSize(p, query.size)) score += 10;

    scored.push({ product: p, score });
  }

  scored.sort((a, b) => {
    if (query.wantEconomico) {
      if (a.product.precioUSD !== b.product.precioUSD) {
        return a.product.precioUSD - b.product.precioUSD;
      }
    }
    if (b.score !== a.score) return b.score - a.score;
    return (b.product.stockTotal || 0) - (a.product.stockTotal || 0);
  });

  return scored.slice(0, 4).map(({ product: p }) => ({
    id: p.id,
    nombre: p.nombre,
    marca: p.marca || '',
    categoria: p.categoria || '',
    precioUSD: p.precioUSD,
    precioAnteriorUSD: p.precioAnteriorUSD || 0,
    precioBS: formatBs(p.precioUSD, bcvRate),
    imagen: p.imagen,
    stockTotal: p.stockTotal || 0,
    tallasDisponibles: getAvailableSizes(p),
    disponibilidad: p.stockTotal > 0 ? 'Entrega Inmediata' : 'Por Encargo · Plan 50/50',
    shareUrl: `/p/${encodeURIComponent(p.id)}`
  }));
}

function buildDeterministicReply(query, matchedProducts, bcvRate, totalCatalogCount) {
  const bcvLine =
    bcvRate > 0 ? `tasa oficial BCV vigente (${bcvRate.toFixed(2)} Bs/USD)` : 'tasa oficial BCV vigente';

  if (query.isGreetingOnly) {
    return (
      `¡Hola! Bienvenido(a) a MAVIKO ✨ Soy tu Asistente Concierge. ` +
      `Tengo acceso en vivo a nuestro catálogo (${totalCatalogCount} piezas 100% originales) a ${bcvLine}. ` +
      `Puedes preguntarme por marca, talla, presupuesto (ej. "bolsos menos de $60" o "calzado talla 40 entrega inmediata"), Plan 50/50 o envíos.`
    );
  }

  if (query.escalateHuman) {
    return (
      `Para atender tu solicitud de forma personalizada y segura, nuestro equipo oficial en WhatsApp (+58 412-7701750) te ayudará de inmediato. ` +
      `Toca el botón de WhatsApp abajo y tu mensaje irá listo para que un asesor te atienda.`
    );
  }

  const sections = [];

  if (matchedProducts.length > 0) {
    const intro =
      matchedProducts.length === 1
        ? `Encontré esta pieza verificada en nuestro catálogo en vivo:`
        : `Encontré estas ${matchedProducts.length} opciones verificadas en nuestro catálogo en vivo (precios en USD y Bs a ${bcvLine}):`;
    sections.push(`${intro} Toca cualquiera para ver fotos en detalle, tallas y agregarla a tu bolsa.`);
  } else if (query.wantsProducts && query.faqs.length === 0) {
    sections.push(
      `No encontré una coincidencia exacta en stock en este momento con esos filtros. ` +
        `Puedes probar buscando por otra talla o marca, o escribirnos por WhatsApp para cotizarlo como Encargo Especial con Plan 50/50.`
    );
  }

  if (query.faqs.includes('plan5050')) {
    sections.push(
      `Plan 50/50 (Por Encargo): apartas tu pieza con el 50% al encargar y cancelas el 50% restante al recibirla. También puedes optar por pago único (100%).`
    );
  }
  if (query.faqs.includes('pagos')) {
    sections.push(
      `Métodos de pago: Pago Móvil (calculado automáticamente a ${bcvLine}), Zelle y divisas en efectivo. Los datos bancarios oficiales aparecen al confirmar tu bolsa.`
    );
  }
  if (query.faqs.includes('envios')) {
    sections.push(
      `Envíos asegurados a toda Venezuela por MRW, Zoom y Tealca (cobro en destino), además de delivery local y retiro coordinado.`
    );
  }
  if (query.faqs.includes('vip')) {
    sections.push(
      `MAVIKO Club VIP: al unirte recibes +10 puntos de bienvenida, sumas puntos en cada compra y puedes canjear cupones de descuento de hasta $20 USD. En "Mi Cuenta" sigues tus pedidos y abonos 24/7.`
    );
  }
  if (query.faqs.includes('autenticidad')) {
    sections.push(
      `Todas las piezas de MAVIKO son 100% originales y pasan por verificación de autenticidad antes del despacho.`
    );
  }
  if (query.faqs.includes('como_comprar')) {
    sections.push(
      `Comprar toma menos de 1 minuto: elige tu producto y talla, agrégalo a la bolsa, selecciona tu agencia de envío y reporta tu pago ahí mismo. También puedes instalar nuestra App desde el botón "App" del menú.`
    );
  }

  if (sections.length === 0) {
    return (
      `Puedo ayudarte a buscar productos 100% originales en tiempo real (por marca, talla, presupuesto u ofertas), consultar precios a ${bcvLine}, ` +
      `explicarte el Plan 50/50, envíos por MRW/Zoom/Tealca o Club VIP. ¿Qué estás buscando hoy?`
    );
  }

  return sections.join('\n\n');
}

function buildSuggestedChips(query, matchedProducts) {
  if (query.escalateHuman) {
    return ['Ver entrega inmediata', 'Ver ofertas de hoy', '¿Cómo funciona el Plan 50/50?'];
  }
  if (matchedProducts.length > 0) {
    return ['¿Cómo funciona el Plan 50/50?', 'Métodos de pago y tasa BCV', 'Envíos MRW, Zoom y Tealca'];
  }
  return ['Entrega inmediata', 'Solo ofertas de hoy', 'Plan 50/50 por encargo', 'MAVIKO Club VIP'];
}

async function callGeminiFlash({ message, history, matchedProducts, bcvRate, totalCatalogCount, env, fetchImpl }) {
  const apiKey = String(env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;

  const model = cleanText(env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL, 60) || DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const systemInstruction = [
    'Eres el Asistente Concierge oficial de MAVIKO Tienda Oficial (somosmaviko.com) en Venezuela.',
    'Tono: editorial, amable, claro, conciso (máximo 4-5 líneas), en español natural venezolano profesional.',
    'REGLAS INQUEBRANTABLES DE CONTROL:',
    '1. SOLO puedes mencionar productos, precios y tallas incluidos en CATALOGO_VERIFICADO. NUNCA inventes productos, precios, descuentos ni stock.',
    '2. Si CATALOGO_VERIFICADO tiene productos, recomiéndalos brevemente (sin repetir URLs largas porque la interfaz ya muestra las tarjetas clicables) e invita a tocar la tarjeta para ver fotos y agregar a la bolsa.',
    '3. Si el cliente pregunta por un producto que no aparece en CATALOGO_VERIFICADO, indícale amablemente que no figura en stock ahora mismo pero puede solicitarlo como Encargo Especial por WhatsApp.',
    '4. Si el cliente pide reclamos, devoluciones, descuentos adicionales o ventas al mayor, NO negocies ni prometas excepciones: indícale usar el botón de WhatsApp para hablar con un asesor oficial (+58 412-7701750).',
    `5. Políticas oficiales verificadas: Productos 100% originales; Tasa oficial BCV vigente = ${bcvRate > 0 ? bcvRate.toFixed(2) + ' Bs/USD' : 'actualizada en vivo'}; Entrega Inmediata (stock reservado hoy) o Por Encargo con Plan 50/50 (50% al encargar, 50% al recibir); Pagos: Pago Móvil, Zelle y divisas; Envíos: MRW, Zoom, Tealca y delivery; MAVIKO Club VIP: +10 pts de bienvenida y cupones de hasta $20 USD; Total catálogo activo: ${totalCatalogCount} artículos.`
  ].join('\n');

  const safeHistory = Array.isArray(history)
    ? history
        .slice(-4)
        .filter((h) => h && (h.role === 'user' || h.role === 'model') && typeof h.text === 'string' && h.text.trim())
        .map((h) => ({
          role: h.role === 'model' ? 'model' : 'user',
          parts: [{ text: cleanText(h.text, 280) }]
        }))
    : [];

  const groundedUserPrompt =
    `CONSULTA DEL CLIENTE: ${message}\n\n` +
    `CATALOGO_VERIFICADO (JSON real en vivo): ${JSON.stringify(
      matchedProducts.map((p) => ({
        id: p.id,
        nombre: p.nombre,
        marca: p.marca,
        precioUSD: p.precioUSD,
        precioAnteriorUSD: p.precioAnteriorUSD,
        precioBS: p.precioBS,
        disponibilidad: p.disponibilidad,
        tallasDisponibles: p.tallasDisponibles
      }))
    )}`;

  const body = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      ...safeHistory,
      { role: 'user', parts: [{ text: groundedUserPrompt }] }
    ],
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 320
    }
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const text = data?.candidates?.[0]?.content?.parts
      ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('')
      .trim();
    return text ? cleanText(text, 900) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;
  const fetchImpl = deps.fetchImpl || global.fetch;
  const env = deps.env || process.env;

  return async function handler(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, 'validation_error', 'Método no permitido. Usa POST.');
    }

    if (!checkAllowedOrigin(req)) {
      return sendJson(res, 403, 'forbidden', 'Origen no permitido.');
    }

    const ip = getClientIp(req);
    const rl = await checkRateLimit(`assistant:${ip}`, 20, 60_000, { env });
    if (!rl.allowed) {
      return sendJson(
        res,
        429,
        'rate_limited',
        'Has hecho varias consultas seguidas. Espera unos segundos o escríbenos por WhatsApp.',
        null,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_ASSISTANT_BODY_BYTES);
    } catch (err) {
      if (err && err.code === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, 'validation_error', err.message);
      }
      return sendJson(res, 400, 'validation_error', 'Cuerpo JSON inválido.');
    }

    const rawMessage = typeof body?.message === 'string' ? body.message.trim() : '';
    const message = cleanText(rawMessage, 320);
    if (!message) {
      return sendJson(res, 400, 'validation_error', 'Escribe tu consulta para poder ayudarte.');
    }

    try {
      const [catalogRes, bcvRes] = await Promise.all([
        getCatalog().catch(() => ({ products: [], stale: true })),
        getBcv().catch(() => ({ rate: 0 }))
      ]);

      const products = Array.isArray(catalogRes?.products) ? catalogRes.products : [];
      const bcvRate = Number(bcvRes?.rate) > 0 ? Number(bcvRes.rate) : 0;

      const query = parseUserQuery(message);
      const matchedProducts = query.escalateHuman
        ? []
        : searchVerifiedCatalog(products, query, bcvRate);

      let reply = null;
      let mode = 'concierge';

      // Si hay GEMINI_API_KEY configurada y no es saludo vacío, enriquecer con Gemini Flash blindado
      if (env.GEMINI_API_KEY && !query.isGreetingOnly) {
        reply = await callGeminiFlash({
          message,
          history: body?.history,
          matchedProducts,
          bcvRate,
          totalCatalogCount: products.length,
          env,
          fetchImpl
        });
        if (reply) mode = 'ai';
      }

      if (!reply) {
        reply = buildDeterministicReply(query, matchedProducts, bcvRate, products.length);
      }

      const waText = `¡Hola MAVIKO! Vengo del Asistente en somosmaviko.com. Mi consulta: ${message}`;
      const waNum = cleanText(env.WHATSAPP_BUSINESS_NUMBER || WHATSAPP_NUMBER, 20).replace(/\D/g, '') || WHATSAPP_NUMBER;
      const whatsappUrl = `https://wa.me/${waNum}?text=${encodeURIComponent(waText)}`;

      const escalateWhatsApp =
        query.escalateHuman || (query.wantsProducts && matchedProducts.length === 0 && query.faqs.length === 0);

      return sendJson(res, 200, 'success', 'Respuesta del Asistente MAVIKO.', {
        reply,
        mode,
        escalateWhatsApp,
        whatsappUrl,
        bcvRate,
        products: matchedProducts,
        suggestedChips: buildSuggestedChips(query, matchedProducts)
      });
    } catch (err) {
      safeLogError('api/assistant', err);
      return sendJson(
        res,
        500,
        'server_error',
        'El asistente está temporalmente ocupado. Puedes escribirnos directo por WhatsApp.'
      );
    }
  };
}

const handler = createHandler();
handler.createHandler = createHandler;
handler.parseUserQuery = parseUserQuery;
handler.searchVerifiedCatalog = searchVerifiedCatalog;
module.exports = handler;
