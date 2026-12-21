'use strict';

const API_ENDPOINTS = {
  CATALOG: '/api/catalog',
  PAYMENT_METHODS: '/api/payment-methods',
  ORDERS: '/api/orders',
  COUPONS: '/api/coupons',
  VIP: '/api/vip',
  ABANDONED_CART: '/api/abandoned-cart',
  ACCOUNT: '/api/account'
};

const NUMERO_WHATSAPP = "584127701750";
const META_ENVIO_USD = 60;
const PRODUCTOS_POR_PAGINA = 24;
const IMAGEN_RESPALDO = "./maviko-monogram.svg";
const CATALOG_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutos
const CLIENT_DATA_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 días máximo

const MARCAS_CONOCIDAS = [
  "Nike", "Jordan", "Adidas", "New Balance", "Puma", "Converse", "Vans",
  "Skechers", "Under Armour", "Reebok", "Crocs", "Timberland", "Fila", "Asics",
  "Caterpillar", "CAT", "Brooks", "Hoka", "On Cloud", "Saucony", "Mizuno", "Merrell", "Salomon", "DC",
  "Tommy Hilfiger", "Ralph Lauren", "Lacoste", "Calvin Klein", "Guess", "Coach",
  "Michael Kors", "Kate Spade", "Steve Madden", "Victoria's Secret", "Bath & Body Works",
  "Nautica", "US Polo", "Kenneth Cole", "Nine West", "Aldo", "Hollister", "Abercrombie", "Old Navy", "Gap",
  "Zara", "Shein", "CeraVe", "La Roche-Posay", "Eucerin", "Neutrogena", "Cetaphil",
  "The Ordinary", "Garnier", "L'Oreal", "Maybelline", "MAC", "Rare Beauty", "Sheglam", "Revlon", "NYX", "Dior",
  "Chanel", "Carolina Herrera", "Paco Rabanne", "Ard Al Zaafaran", "Maison Alhambra", "Al Haramain",
  "Lattafa", "Armaf", "Rasasi", "Afnan", "Bharara", "Riiffs", "Nusuk", "Arabiyat Prestige",
  "Paris Hilton", "Shakira", "Sofia Vergara", "Nina Ricci", "CR7", "Jessica Twain",
  "Versace", "Armani", "Curren", "Casio", "G-Shock", "Fossil", "Invicta", "Bearcliff", "Palmers",
  "Stanley", "Yeti", "Owala", "Jansport", "Kipling", "Totto", "The North Face", "Columbia", "Champion",
  "Levi's", "Oakley", "Ray-Ban", "Apple", "Samsung", "Xiaomi", "JBL", "Sony", "Anker", "Marsriva", "WGP",
  "Nivea", "Bioderma", "Isdin", "Vichy", "Avene", "Clinique", "Estee Lauder",
  "Kylie", "Fenty", "Sol de Janeiro", "Tree Hut", "Olaplex", "Pantene", "Dove",
  "Lady Speed Stick", "Speed Stick", "Sedal"
];

const ALIAS_MARCAS = {
  caterpillar: "CAT",
  cat: "CAT",
  "la roche": "La Roche-Posay"
};

const STORAGE_KEYS = {
  CARRITO: 'maviko_carrito',
  CARRITO_TS: 'maviko_carrito_timestamp',
  CATALOGO: 'maviko_catalogo_cache_v2',
  TASA_BCV: 'maviko_tasa_bcv_cache',
  FAVORITOS: 'maviko_favoritos_v1',
  OFERTAS_VISTAS: 'maviko_ofertas_vistas',
  CLIENTE: 'maviko_cliente_v1'
};

let tasaBCV = parseFloat(localStorage.getItem(STORAGE_KEYS.TASA_BCV)) || 0;
let productos = [];
let carrito = leerJSONStorage(STORAGE_KEYS.CARRITO, []);
let favoritos = leerJSONStorage(STORAGE_KEYS.FAVORITOS, []);
let categoriaActual = 'todas';
let marcaActual = 'todas';
let tallaActual = 'todas';
let paginaActual = 1;
let soloInmediata = false;
let soloFavoritos = false;
let filtrosURLAplicados = false;
let productoModalActual = null;
let tallaSeleccionadaActual = "";
let costoEnvioAdicional = 0;
let cuponAplicado = null; // { codigo, descuentoUSD, minCompraUSD }
let toastTimeout = null;
let timerAbandonoLead = null;
let ultimoLeadEnviadoFirma = "";
let eventoInstalacionDirecta = window.__mavikoDeferredInstallPrompt || null;
let intervaloCarruselModal = null;
let fotosModalActuales = [];
let indiceFotoModalActual = 0;
let touchStartX = 0;
let touchStartY = 0;
let historialModalActivo = false;
let historialCarritoActivo = false;
let detalleInicialAbierto = false;
let enviandoPedido = false;
let pendingOrderRequestId = null;
let paymentMethodsCache = { info: null, checkout: null };
let sesionVerificada = false;
let telefonoSesionVerificada = '';
let catalogoEsCacheAntigua = false;

// ======================== UTILIDADES GENERALES ========================

function leerJSONStorage(clave, defecto) {
  try {
    const raw = localStorage.getItem(clave);
    return raw ? JSON.parse(raw) : defecto;
  } catch (e) {
    return defecto;
  }
}

function sanitizeMediaUrl(url) {
  const raw = String(url || '').trim();
  if (!raw) return IMAGEN_RESPALDO;
  if (raw.startsWith('./') && !raw.includes('..')) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') return parsed.toString();
  } catch (e) {}
  return IMAGEN_RESPALDO;
}

function generarRequestId() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return `req_${window.crypto.randomUUID()}`;
  }
  const arr = new Uint8Array(16);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  }
  const hex = Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
  return `req_${Date.now()}_${hex || Math.random().toString(36).slice(2, 12)}`;
}

function limpiarDatosClienteExpirados() {
  try {
    // Limpiar claves obsoletas de versiones anteriores que guardaban historial/cupones locales
    localStorage.removeItem('maviko_pedidos_local_v1');
    localStorage.removeItem('maviko_catalogo_cache_v1');
    sessionStorage.removeItem('maviko_cupones_verificados');

    const datos = leerJSONStorage(STORAGE_KEYS.CLIENTE, null);
    if (datos && datos.savedAt && Date.now() - Number(datos.savedAt) > CLIENT_DATA_TTL_MS) {
      localStorage.removeItem(STORAGE_KEYS.CLIENTE);
    }
  } catch (e) {}
}

function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatearBs(montoUSD) {
  if (!tasaBCV || tasaBCV <= 0) return 'Calculando...';
  return (montoUSD * tasaBCV).toLocaleString('es-VE', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }) + ' Bs.';
}

function vibrar() {
  if (navigator.vibrate) navigator.vibrate(25);
}

function trackEvent(eventName, params = {}) {
  try {
    if (typeof window.gtag === 'function') {
      window.gtag('event', eventName, params);
    }
    if (typeof window.fbq === 'function') {
      const fbMap = {
        view_item: 'ViewContent',
        add_to_cart: 'AddToCart',
        begin_checkout: 'InitiateCheckout',
        purchase: 'Purchase',
        sign_up: 'Lead'
      };
      const fbEvent = fbMap[eventName];
      if (fbEvent) {
        const fbParams = {};
        if (params.currency) fbParams.currency = params.currency;
        if (typeof params.value === 'number' && Number.isFinite(params.value)) fbParams.value = params.value;
        if (Array.isArray(params.items) && params.items.length > 0) {
          fbParams.content_type = 'product';
          fbParams.content_ids = params.items.map((it) => String(it.item_id || '')).filter(Boolean);
          if (params.items.length === 1 && params.items[0].item_name) {
            fbParams.content_name = String(params.items[0].item_name);
          }
          fbParams.num_items = params.items.reduce((acc, it) => acc + (Number(it.quantity) || 1), 0);
        } else if (params.method) {
          fbParams.content_name = String(params.method);
        }
        window.fbq('track', fbEvent, fbParams);
      }
    }
  } catch (e) {}
}

function guardarCarritoEnStorage() {
  try {
    localStorage.setItem(STORAGE_KEYS.CARRITO, JSON.stringify(carrito));
    if (carrito.length > 0) {
      localStorage.setItem(STORAGE_KEYS.CARRITO_TS, Date.now().toString());
    } else {
      localStorage.removeItem(STORAGE_KEYS.CARRITO_TS);
    }
  } catch (e) {}
}

function guardarFavoritosEnStorage() {
  try {
    localStorage.setItem(STORAGE_KEYS.FAVORITOS, JSON.stringify(favoritos));
  } catch (e) {}
  actualizarContadorFavoritos();
}

function normalizarTextoBusqueda(txt) {
  return (txt || '')
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .split(/\s+/)
    .map(palabra => palabra.replace(/(es|s)$/, ''))
    .filter(Boolean);
}

function barajarProductos(lista) {
  const copia = [...lista];
  for (let i = copia.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copia[i], copia[j]] = [copia[j], copia[i]];
  }
  return copia;
}

// Intercala productos por categoría (round-robin) priorizando entrega inmediata para lograr una vitrina surtida
function surtirProductosPorCategoria(lista) {
  const intercalar = (sublista) => {
    const grupos = new Map();
    sublista.forEach(item => {
      const cat = (item.categoria || 'otros').toLowerCase();
      if (!grupos.has(cat)) grupos.set(cat, []);
      grupos.get(cat).push(item);
    });

    const colas = barajarProductos([...grupos.values()].map(items => barajarProductos(items)));
    const resultado = [];
    let activos = true;
    while (activos) {
      activos = false;
      for (const cola of colas) {
        if (cola.length > 0) {
          resultado.push(cola.shift());
          activos = true;
        }
      }
    }
    return resultado;
  };

  const enStock = lista.filter(p => (p.stockTotal || 0) > 0);
  const porEncargo = lista.filter(p => (p.stockTotal || 0) <= 0);
  return [...intercalar(enStock), ...intercalar(porEncargo)];
}

// ======================== FAVORITOS ========================

function actualizarContadorFavoritos() {
  const el = document.getElementById('favCount');
  if (el) el.innerText = favoritos.length;
  const btn = document.getElementById('btnFavoritosHeader');
  if (btn) {
    if (soloFavoritos) {
      btn.classList.add('bg-[#141413]', 'border-[#141413]', 'text-[#FAF8F5]');
      btn.classList.remove('bg-white', 'border-[#E8E3DC]', 'text-[#141413]');
      if (el) { el.classList.add('text-[#FAF8F5]'); el.classList.remove('text-[#141413]'); }
    } else {
      btn.classList.remove('bg-[#141413]', 'border-[#141413]', 'text-[#FAF8F5]');
      btn.classList.add('bg-white', 'border-[#E8E3DC]', 'text-[#141413]');
      if (el) { el.classList.remove('text-[#FAF8F5]'); el.classList.add('text-[#141413]'); }
    }
  }
}

function toggleFavorito(id, btnEl = null) {
  vibrar();
  const idx = favoritos.indexOf(id);
  const agregado = idx === -1;
  if (agregado) {
    favoritos.push(id);
  } else {
    favoritos.splice(idx, 1);
  }
  guardarFavoritosEnStorage();

  if (btnEl) {
    const icon = btnEl.querySelector('i');
    if (icon) {
      icon.className = agregado
        ? 'fa-solid fa-heart text-[#B8532A] heart-pop text-xs pointer-events-none'
        : 'fa-regular fa-heart text-[#6B665E] text-xs pointer-events-none';
    }
  }

  actualizarBotonFavoritoModal();
  if (soloFavoritos) {
    renderProductos(obtenerProductosFiltrados());
  }

  const prod = productos.find(p => p.id === id);
  if (prod) {
    mostrarToast(
      agregado ? `"${prod.nombre}" guardado en tus favoritos` : `"${prod.nombre}" quitado de favoritos`,
      agregado ? "Guardado en Favoritos" : "Favorito eliminado",
      true
    );
  }
}

function actualizarBotonFavoritoModal() {
  const btn = document.getElementById('btnFavoritoModal');
  if (!btn || !productoModalActual) return;
  const esFav = favoritos.includes(productoModalActual.id);
  btn.innerHTML = esFav
    ? `<i class="fa-solid fa-heart text-[#B8532A] heart-pop text-sm"></i>`
    : `<i class="fa-regular fa-heart text-sm"></i>`;
}

function toggleFavoritoModal() {
  if (!productoModalActual) return;
  toggleFavorito(productoModalActual.id);
  renderProductos(obtenerProductosFiltrados());
}

function toggleSoloFavoritos() {
  vibrar();
  soloFavoritos = !soloFavoritos;
  paginaActual = 1;
  actualizarContadorFavoritos();
  renderProductos(obtenerProductosFiltrados());
  if (soloFavoritos) {
    document.getElementById('barraCatalogo')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function toggleFiltrosMovil() {
  vibrar();
  const box = document.getElementById('contenedorControlesFiltro');
  const btn = document.getElementById('btnToggleFiltrosMovil');
  if (!box) return;
  const estabaOculto = box.classList.contains('hidden');
  box.classList.toggle('hidden', !estabaOculto);
  box.classList.toggle('flex', estabaOculto);
  if (btn) {
    btn.setAttribute('aria-expanded', estabaOculto ? 'true' : 'false');
    btn.classList.toggle('border-[#141413]', estabaOculto);
    btn.classList.toggle('bg-[#F2EFE9]', estabaOculto);
  }
}

function toggleSoloInmediata() {
  vibrar();
  soloInmediata = !soloInmediata;
  paginaActual = 1;
  const btn = document.getElementById('btnFiltroInmediata');
  if (btn) {
    if (soloInmediata) {
      btn.className = "bg-[#141413] text-[#FAF8F5] border border-[#141413] rounded-full px-3.5 py-2.5 text-xs font-medium transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap";
    } else {
      btn.className = "bg-white hover:border-[#141413] text-[#141413] border border-[#E8E3DC] rounded-full px-3.5 py-2.5 text-xs font-medium transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap";
    }
  }
  renderProductos(obtenerProductosFiltrados());
}

function manejarInputBusqueda() {
  const input = document.getElementById('searchInput');
  const btn = document.getElementById('btnLimpiarBusqueda');
  if (btn && input) {
    btn.classList.toggle('hidden', input.value.trim().length === 0);
  }
  paginaActual = 1;
  filtrarProductos();
}

function limpiarBusqueda() {
  const input = document.getElementById('searchInput');
  if (input) {
    input.value = '';
    input.focus();
  }
  manejarInputBusqueda();
}

function resetearTodosLosFiltros() {
  categoriaActual = 'todas';
  marcaActual = 'todas';
  tallaActual = 'todas';
  paginaActual = 1;
  soloInmediata = false;
  soloFavoritos = false;
  const input = document.getElementById('searchInput');
  if (input) input.value = '';
  const orden = document.getElementById('ordenSelect');
  if (orden) orden.value = 'destacados';
  const precio = document.getElementById('precioSelect');
  if (precio) precio.value = 'todos';
  document.getElementById('btnLimpiarBusqueda')?.classList.add('hidden');
  const btnInm = document.getElementById('btnFiltroInmediata');
  if (btnInm) {
    btnInm.className = "bg-white hover:border-[#141413] text-[#141413] border border-[#E8E3DC] rounded-full px-3.5 py-2.5 text-xs font-medium transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap";
  }
  cerrarMenusDesplegables();
  actualizarContadorFavoritos();
  generarBotonesCategoriasDinamicos();
  generarMenuYBarraMarcas();
  generarMenuTallas();
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
}

function limpiarFrasesInspiracion(txt) {
  return (txt || '')
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*(?:inspirad[oa]|similar|dupe|version|estilo)[^)]*\)/gi, ' ')
    .replace(/(?:inspirad[oa]\s+en|similar\s+a|dupe\s+de|version\s+de)[^.,;\n]*/gi, ' ');
}

function detectarMarca(item) {
  const marcaExplicita = (item.marca || '').trim();
  if (marcaExplicita) {
    return ALIAS_MARCAS[marcaExplicita.toLowerCase()] || marcaExplicita;
  }

  const nombreLimpio = limpiarFrasesInspiracion(item.nombre);
  const descLimpia = limpiarFrasesInspiracion(item.descripcion);
  const catNorm = (item.categoria || '').toLowerCase();

  const buscarEnTexto = (txt) => {
    for (const m of MARCAS_CONOCIDAS) {
      const mNorm = m.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const esc = mNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?:^|[^a-zA-Z0-9])${esc}(?:$|[^a-zA-Z0-9])`, 'i');
      if (regex.test(txt)) {
        if (mNorm.toLowerCase() === 'dc') {
          const esVoltaje = /\bdc\s*\d+\s*v\b|\bups\b|\brouter\b|\bvolt/i.test(txt);
          const esModa = /zapat|calzad|ropa|franela|gorra|bolso|morral/i.test(catNorm) || /\bdc\s*shoes?\b/i.test(txt);
          if (esVoltaje || !esModa) continue;
        }
        return ALIAS_MARCAS[m.toLowerCase()] || m;
      }
    }
    if (/\b(effaclar|anthelios|mela\s*b3|retinol\s*b3|hyalu\s*b5|pure\s*vitamin\s*c12|cicaplast|la\s*roche)\b/i.test(txt)) {
      return "La Roche-Posay";
    }
    return '';
  };

  return buscarEnTexto(nombreLimpio) || buscarEnTexto(descLimpia);
}

function guardarDatosCliente() {
  try {
    const datos = {
      nombre: document.getElementById('nombreCliente')?.value.trim() || '',
      telefono: document.getElementById('telefonoCliente')?.value.trim() || '',
      agencia: document.getElementById('empresaEnvio')?.value || '',
      metodoPago: document.getElementById('metodoPago')?.value || '',
      direccion: document.getElementById('direccionEnvio')?.value.trim() || '',
      savedAt: Date.now()
    };
    localStorage.setItem(STORAGE_KEYS.CLIENTE, JSON.stringify(datos));
  } catch (e) {}
}

function cargarDatosClienteGuardados() {
  limpiarDatosClienteExpirados();
  const datos = leerJSONStorage(STORAGE_KEYS.CLIENTE, null);
  if (!datos) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val) el.value = val;
  };
  setVal('nombreCliente', datos.nombre);
  setVal('telefonoCliente', datos.telefono);
  setVal('direccionEnvio', datos.direccion);
  if (datos.agencia) {
    const sel = document.getElementById('empresaEnvio');
    if (sel && Array.from(sel.options).some(o => o.value === datos.agencia)) {
      sel.value = datos.agencia;
      actualizarCostoEnvio();
    }
  }
  if (datos.metodoPago) {
    const selPago = document.getElementById('metodoPago');
    if (selPago && Array.from(selPago.options).some(o => o.value === datos.metodoPago)) {
      selPago.value = datos.metodoPago;
      mostrarDatosPago();
    }
  }
}

// ======================== CATÁLOGO VÍA API VERCEL + CACHÉ CONTROLADA ========================

function actualizarEstadoSync(tipo, texto) {
  const el = document.getElementById('estadoSync');
  if (!el) return;
  if (tipo === 'cargando') {
    el.className = "inline-flex items-center gap-1.5 text-[#6B665E]";
    el.innerHTML = `<i class="fa-solid fa-rotate fa-spin text-[10px] text-[#B8532A]"></i> ${escapeHTML(texto)}`;
  } else if (tipo === 'ok') {
    el.className = "inline-flex items-center gap-1.5 text-[#6B665E]";
    el.innerHTML = `<i class="fa-solid fa-circle-check text-[10px] text-[#B8532A]"></i> ${escapeHTML(texto)}`;
  } else {
    el.className = "inline-flex items-center gap-1.5 text-[#B8532A]";
    el.innerHTML = `<i class="fa-solid fa-wifi text-[10px]"></i> ${escapeHTML(texto)}`;
  }
}

function formatearHoraSync(isoOrMs) {
  try {
    const d = new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
}

function normalizarListaProductos(rawList) {
  return (Array.isArray(rawList) ? rawList : [])
    .filter(p => p && p.id && p.nombre && Number.isFinite(Number(p.precioUSD)) && Number(p.precioUSD) > 0)
    .map(p => {
      const galeriaSegura = (Array.isArray(p.galeriaFotos) ? p.galeriaFotos : [])
        .map(sanitizeMediaUrl)
        .filter(u => u && u !== IMAGEN_RESPALDO);
      const videoSeguro = p.videoURL ? sanitizeMediaUrl(p.videoURL) : null;
      return {
        ...p,
        precioUSD: Number(p.precioUSD),
        precioAnteriorUSD: Number(p.precioAnteriorUSD || 0) > Number(p.precioUSD) ? Number(p.precioAnteriorUSD) : 0,
        marca: detectarMarca(p) || '',
        imagen: galeriaSegura[0] || sanitizeMediaUrl(p.imagen),
        galeriaFotos: galeriaSegura.length > 0 ? galeriaSegura : [IMAGEN_RESPALDO],
        videoURL: videoSeguro && videoSeguro !== IMAGEN_RESPALDO ? videoSeguro : null
      };
    });
}

function cargarCatalogoDesdeCache() {
  const cache = leerJSONStorage(STORAGE_KEYS.CATALOGO, null);
  if (cache && Array.isArray(cache.productos) && cache.productos.length > 0) {
    const edadMs = Date.now() - Number(cache.updatedAt || 0);
    // No mostrar caché excesivamente obsoleta (> 24h) como si fuera stock confirmado
    if (edadMs > 24 * 60 * 60 * 1000) {
      try { localStorage.removeItem(STORAGE_KEYS.CATALOGO); } catch (e) {}
      return;
    }
    const normalizados = normalizarListaProductos(cache.productos);
    if (normalizados.length === 0) return;

    catalogoEsCacheAntigua = edadMs > CATALOG_CACHE_TTL_MS;
    productos = surtirProductosPorCategoria(normalizados);
    aplicarFiltrosDesdeURL();
    generarBotonesCategoriasDinamicos();
    generarMenuYBarraMarcas();
    generarMenuTallas();
    renderCarruselOfertas();
    renderProductos(obtenerProductosFiltrados());
    abrirProductoDesdeURLSiAplica();
    actualizarEstadoSync('cargando', 'Actualizando precios y stock...');
  }
}

function mostrarErrorCargaCatalogo(mensaje) {
  const container = document.getElementById('gridProductos');
  if (!container) return;
  container.innerHTML = `
    <div class="col-span-full bg-white border border-[#E8E3DC] p-8 rounded-3xl text-center space-y-3">
      <i class="fa-solid fa-triangle-exclamation text-[#B8532A] text-2xl"></i>
      <h3 class="font-editorial text-lg text-[#141413]">Aviso de Sincronización</h3>
      <p class="text-[#6B665E] text-xs max-w-lg mx-auto bg-[#FAF8F5] p-3 rounded-xl border border-[#E8E3DC]">
        ${escapeHTML(mensaje || 'No pudimos conectar con el catálogo en este momento. Verifica tu conexión e intenta nuevamente.')}
      </p>
      <button type="button" onclick="cargarCatalogoDesdeHoja(true)" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium px-5 py-2.5 rounded-full text-xs cursor-pointer">
        Reintentar ahora
      </button>
    </div>
  `;
}

async function cargarCatalogoDesdeHoja(forceRefresh = false) {
  actualizarEstadoSync('cargando', 'Sincronizando catálogo...');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const url = forceRefresh ? `${API_ENDPOINTS.CATALOG}?refresh=1` : API_ENDPOINTS.CATALOG;
    const resp = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    const payload = await resp.json();

    if (!resp.ok || !payload.ok || !payload.data || !Array.isArray(payload.data.products)) {
      throw new Error(payload?.message || 'Respuesta inválida del servidor de catálogo.');
    }

    const nuevosProductos = normalizarListaProductos(payload.data.products);
    if (nuevosProductos.length === 0) {
      throw new Error('No se encontraron productos válidos con precio activo.');
    }

    productos = surtirProductosPorCategoria(nuevosProductos);
    catalogoEsCacheAntigua = Boolean(payload.data.stale);

    // Sincronizar tasa BCV oficial incluida en el payload del servidor
    if (payload.data.bcv && Number(payload.data.bcv.rate) > 10) {
      aplicarTasaBCV(Number(payload.data.bcv.rate));
    }

    const syncedAt = payload.data.syncedAt || new Date().toISOString();
    try {
      localStorage.setItem(STORAGE_KEYS.CATALOGO, JSON.stringify({
        updatedAt: Date.now(),
        syncedAt,
        productos
      }));
    } catch (e) {}

    aplicarFiltrosDesdeURL();
    generarBotonesCategoriasDinamicos();
    generarMenuYBarraMarcas();
    generarMenuTallas();
    renderCarruselOfertas();
    renderProductos(obtenerProductosFiltrados());
    verificarYNotificarOfertasNuevas(productos);

    const horaFmt = formatearHoraSync(syncedAt);
    if (payload.data.stale) {
      actualizarEstadoSync('warn', `Respaldo (${horaFmt}) · Precios sujetos a confirmación`);
    } else {
      actualizarEstadoSync('ok', horaFmt ? `Actualizado ${horaFmt}` : 'Catálogo actualizado');
    }
    abrirProductoDesdeURLSiAplica();
  } catch (err) {
    if (productos.length > 0) {
      catalogoEsCacheAntigua = true;
      actualizarEstadoSync('warn', 'Sin conexión · Catálogo en caché (no confirmado)');
    } else {
      actualizarEstadoSync('warn', 'Sin conexión con el catálogo');
      mostrarErrorCargaCatalogo('No pudimos cargar los precios y disponibilidad en tiempo real. Reintenta en unos segundos.');
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

function abrirProductoDesdeURLSiAplica() {
  if (detalleInicialAbierto || !productos.length) return;
  const params = new URLSearchParams(window.location.search);
  const idUrl = params.get('id');
  if (idUrl) {
    const encontrado = productos.find(p => p.id.toLowerCase() === idUrl.trim().toLowerCase());
    if (encontrado) {
      detalleInicialAbierto = true;
      abrirDetalleProducto(encontrado.id, false);
    }
  }
}

function verificarYNotificarOfertasNuevas(listaProductos) {
  const ofertasActivas = listaProductos.filter(p => p.precioAnteriorUSD > p.precioUSD);
  if (ofertasActivas.length === 0) return;

  const idsVistos = leerJSONStorage(STORAGE_KEYS.OFERTAS_VISTAS, []);
  const nuevasOfertas = ofertasActivas.filter(p => !idsVistos.includes(p.id));

  if (nuevasOfertas.length > 0) {
    const ofertaDestacada = nuevasOfertas[0];
    try {
      localStorage.setItem(STORAGE_KEYS.OFERTAS_VISTAS, JSON.stringify(ofertasActivas.map(p => p.id)));
    } catch (e) {}

    if ("Notification" in window && Notification.permission === "granted") {
      try {
        new Notification("🔥 ¡Nueva Oferta en Maviko!", {
          body: `${ofertaDestacada.nombre} ahora en $${ofertaDestacada.precioUSD.toFixed(2)} (Antes $${ofertaDestacada.precioAnteriorUSD.toFixed(2)})`,
          icon: "./icon-192.png"
        });
      } catch (e) {}
    }
    mostrarToast(`🔥 Oferta: ${ofertaDestacada.nombre} en $${ofertaDestacada.precioUSD.toFixed(2)}`, "¡Nueva Rebaja Disponible!", true);
  }
}

// ======================== FILTROS, DESPLEGABLES, MARCAS Y PAGINACIÓN ========================

function cerrarMenusDesplegables() {
  document.getElementById('panelCategorias')?.classList.add('hidden');
  document.getElementById('panelMarcas')?.classList.add('hidden');
  document.getElementById('panelTallas')?.classList.add('hidden');
  document.getElementById('chevronCategorias')?.classList.remove('rotate-180');
  document.getElementById('chevronMarcas')?.classList.remove('rotate-180');
  document.getElementById('chevronTallas')?.classList.remove('rotate-180');
}

function toggleMenuCategorias() {
  vibrar();
  const panel = document.getElementById('panelCategorias');
  const estabaOculto = panel?.classList.contains('hidden');
  cerrarMenusDesplegables();
  if (estabaOculto && panel) {
    panel.classList.remove('hidden');
    document.getElementById('chevronCategorias')?.classList.add('rotate-180');
  }
}

function toggleMenuMarcas() {
  vibrar();
  const panel = document.getElementById('panelMarcas');
  const estabaOculto = panel?.classList.contains('hidden');
  cerrarMenusDesplegables();
  if (estabaOculto && panel) {
    panel.classList.remove('hidden');
    document.getElementById('chevronMarcas')?.classList.add('rotate-180');
  }
}

function toggleMenuTallas() {
  vibrar();
  const panel = document.getElementById('panelTallas');
  const estabaOculto = panel?.classList.contains('hidden');
  cerrarMenusDesplegables();
  if (estabaOculto && panel) {
    panel.classList.remove('hidden');
    document.getElementById('chevronTallas')?.classList.add('rotate-180');
  }
}

function generarMenuTallas() {
  const dropdown = document.getElementById('dropdownTallas');
  const panelContenedor = document.getElementById('contenedorTallasPanel');
  const labelActiva = document.getElementById('labelTallaActiva');
  const btnMenu = document.getElementById('btnMenuTallas');

  const conteoTallas = new Map();
  productos.forEach(p => {
    if (!p.tieneTallas || !p.mapaTallas) return;
    Object.entries(p.mapaTallas).forEach(([talla, qty]) => {
      if (qty > 0) {
        conteoTallas.set(talla, (conteoTallas.get(talla) || 0) + 1);
      }
    });
  });

  const ordenRopa = { XS: 1, S: 2, M: 3, L: 4, XL: 5, XXL: 6, XXXL: 7 };
  const tallasOrdenadas = [...conteoTallas.entries()].sort((a, b) => {
    const na = parseFloat(a[0]);
    const nb = parseFloat(b[0]);
    const aNum = !Number.isNaN(na) && /^\d/.test(a[0]);
    const bNum = !Number.isNaN(nb) && /^\d/.test(b[0]);
    if (aNum && bNum) return na - nb;
    if (aNum) return -1;
    if (bNum) return 1;
    const ra = ordenRopa[a[0]] || 99;
    const rb = ordenRopa[b[0]] || 99;
    if (ra !== rb) return ra - rb;
    return a[0].localeCompare(b[0]);
  });

  if (tallasOrdenadas.length === 0) {
    dropdown?.classList.add('hidden');
    return;
  }

  dropdown?.classList.remove('hidden');

  if (panelContenedor) {
    panelContenedor.innerHTML = '';
    const crearBtnTalla = (key, etiqueta, count, activo) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.talla = key;
      btn.className = `${activo ? 'bg-[#141413] text-[#FAF8F5] font-semibold border-[#141413]' : 'bg-[#FAF8F5] hover:bg-[#F2EFE9] text-[#141413] border-[#E8E3DC]'} px-2 py-2 rounded-xl text-xs transition-all cursor-pointer border flex flex-col items-center justify-center leading-tight`;
      btn.innerHTML = `<span>${escapeHTML(etiqueta)}</span><span class="text-[9px] ${activo ? 'text-[#E7E3DC]' : 'text-[#6B665E]'}">${count} disp.</span>`;
      return btn;
    };

    tallasOrdenadas.forEach(([talla, count]) => {
      panelContenedor.appendChild(crearBtnTalla(talla, talla, count, tallaActual === talla));
    });
  }

  if (labelActiva) {
    labelActiva.textContent = tallaActual === 'todas' ? 'Tallas' : `Talla: ${tallaActual}`;
  }
  if (btnMenu) {
    btnMenu.classList.toggle('border-[#141413]', tallaActual !== 'todas');
    btnMenu.classList.toggle('bg-[#F2EFE9]', tallaActual !== 'todas');
  }
}

function filtrarTalla(talla) {
  vibrar();
  tallaActual = (tallaActual === talla && talla !== 'todas') ? 'todas' : talla;
  paginaActual = 1;
  cerrarMenusDesplegables();
  generarMenuTallas();
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
}

function renderCarruselOfertas() {
  const seccion = document.getElementById('seccionOfertasFlash');
  const carrusel = document.getElementById('carruselOfertas');
  if (!seccion || !carrusel) return;

  const ofertas = productos
    .filter(p => p.precioAnteriorUSD > p.precioUSD)
    .sort((a, b) => ((b.precioAnteriorUSD - b.precioUSD) / b.precioAnteriorUSD) - ((a.precioAnteriorUSD - a.precioUSD) / a.precioAnteriorUSD))
    .slice(0, 10);

  if (ofertas.length === 0) {
    seccion.classList.add('hidden');
    carrusel.innerHTML = '';
    return;
  }

  seccion.classList.remove('hidden');
  carrusel.innerHTML = ofertas.map(p => {
    const pct = Math.round(((p.precioAnteriorUSD - p.precioUSD) / p.precioAnteriorUSD) * 100);
    return `
      <button type="button" data-action="detalle" data-id="${escapeHTML(p.id)}" class="snap-start shrink-0 w-44 sm:w-48 bg-white border border-[#E8E3DC] hover:border-[#B8532A]/60 rounded-2xl p-2.5 text-left transition-all cursor-pointer flex flex-col justify-between gap-2 group">
        <div class="h-32 rounded-xl bg-[#F2EFE9] relative flex items-center justify-center p-2 overflow-hidden">
          <img src="${escapeHTML(p.imagen || IMAGEN_RESPALDO)}" alt="${escapeHTML(p.nombre)}" loading="lazy" onerror="this.src='${IMAGEN_RESPALDO}'" class="product-photo max-w-full max-h-full object-contain group-hover:scale-105 transition-transform duration-300">
          <span class="absolute top-2 left-2 bg-[#B8532A] text-white text-[9px] font-semibold px-2 py-0.5 rounded-full">-${pct}%</span>
        </div>
        <div class="space-y-0.5 px-0.5">
          <p class="text-[11px] font-medium text-[#141413] line-clamp-1">${escapeHTML(p.nombre)}</p>
          <div class="flex items-baseline gap-1.5">
            <span class="text-xs font-semibold text-[#141413]">$${p.precioUSD.toFixed(2)}</span>
            <span class="text-[10px] text-[#6B665E] line-through">$${p.precioAnteriorUSD.toFixed(2)}</span>
          </div>
        </div>
      </button>
    `;
  }).join('');
}

function verSoloOfertas() {
  vibrar();
  const sel = document.getElementById('ordenSelect');
  if (sel) sel.value = 'ofertas';
  paginaActual = 1;
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
  document.getElementById('barraCatalogo')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function sincronizarFiltrosEnURL() {
  try {
    const url = new URL(window.location.href);
    if (categoriaActual !== 'todas') url.searchParams.set('categoria', categoriaActual);
    else url.searchParams.delete('categoria');

    if (marcaActual !== 'todas') url.searchParams.set('marca', marcaActual);
    else url.searchParams.delete('marca');

    if (tallaActual !== 'todas') url.searchParams.set('talla', tallaActual);
    else url.searchParams.delete('talla');

    const orden = document.getElementById('ordenSelect')?.value || 'destacados';
    if (orden === 'ofertas') url.searchParams.set('filtro', 'ofertas');
    else if (soloInmediata) url.searchParams.set('filtro', 'inmediata');
    else url.searchParams.delete('filtro');

    history.replaceState({}, '', url.toString());
  } catch (e) {}
}

function aplicarFiltrosDesdeURL() {
  if (filtrosURLAplicados || !productos.length) return;
  filtrosURLAplicados = true;

  const params = new URLSearchParams(window.location.search);
  const catParam = params.get('categoria');
  const marcaParam = params.get('marca');
  const tallaParam = params.get('talla');

  if (catParam) {
    const catBuscada = catParam.trim().toLowerCase();
    const matchCat = productos.find(p => p.categoria === catBuscada);
    if (matchCat) categoriaActual = matchCat.categoria;
  }

  if (marcaParam) {
    const marcaBuscada = marcaParam.trim().toLowerCase();
    const matchMarca = productos.find(p => (p.marca || '').toLowerCase() === marcaBuscada);
    if (matchMarca) marcaActual = matchMarca.marca;
  }

  if (tallaParam) {
    const tallaBuscada = tallaParam.trim().toUpperCase();
    const matchTalla = productos.find(p => p.tieneTallas && p.mapaTallas && p.mapaTallas[tallaBuscada] > 0);
    if (matchTalla) tallaActual = tallaBuscada;
  }
}

async function compartirEnlaceFiltro() {
  vibrar();
  sincronizarFiltrosEnURL();
  const url = window.location.href;
  const partes = [];
  if (marcaActual !== 'todas') partes.push(marcaActual);
  if (categoriaActual !== 'todas') partes.push(categoriaActual);
  if (tallaActual !== 'todas') partes.push(`Talla ${tallaActual}`);
  const titulo = partes.length > 0 ? `Maviko — ${partes.join(' · ')}` : 'Maviko | Tienda Oficial';

  if (navigator.share) {
    try {
      await navigator.share({ title: titulo, text: `Mira esta selección disponible en Maviko:`, url });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    mostrarToast("Enlace filtrado copiado. ¡Pégalo en tus historias de Instagram o WhatsApp!", "Enlace copiado", true);
  } catch (e) {
    mostrarToast(url, "Copia este enlace", true);
  }
}

function generarBotonesCategoriasDinamicos() {
  const contenedor = document.getElementById('contenedorFiltros');
  const labelActiva = document.getElementById('labelCategoriaActiva');
  const btnMenu = document.getElementById('btnMenuCategorias');
  if (!contenedor) return;

  const categoriasUnicas = [...new Set(productos.map(p => p.categoria).filter(Boolean))].sort();
  contenedor.innerHTML = '';

  const crearBtn = (cat, nombre, count, activo) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.cat = cat;
    btn.className = `cat-btn ${activo ? 'bg-[#141413] text-[#FAF8F5] font-semibold border-[#141413]' : 'bg-[#FAF8F5] hover:bg-[#F2EFE9] text-[#141413] border-[#E8E3DC]'} px-3 py-2 rounded-xl text-xs transition-all cursor-pointer border flex items-center justify-between gap-2 text-left`;
    btn.innerHTML = `<span class="truncate">${escapeHTML(nombre)}</span><span class="text-[10px] px-1.5 py-0.5 rounded-md ${activo ? 'bg-white/15 text-[#FAF8F5]' : 'bg-white text-[#6B665E]'}">${count}</span>`;
    return btn;
  };

  contenedor.appendChild(crearBtn('todas', 'Todas', productos.length, categoriaActual === 'todas'));

  categoriasUnicas.forEach(cat => {
    const count = productos.filter(p => p.categoria === cat).length;
    const nombreVisible = cat.charAt(0).toUpperCase() + cat.slice(1);
    contenedor.appendChild(crearBtn(cat, nombreVisible, count, categoriaActual === cat));
  });

  if (labelActiva) {
    if (categoriaActual === 'todas') {
      labelActiva.textContent = `Categorías (${productos.length})`;
    } else {
      const visible = categoriaActual.charAt(0).toUpperCase() + categoriaActual.slice(1);
      labelActiva.textContent = `Categoría: ${visible}`;
    }
  }
  if (btnMenu) {
    btnMenu.classList.toggle('border-[#141413]', categoriaActual !== 'todas');
    btnMenu.classList.toggle('bg-[#F2EFE9]', categoriaActual !== 'todas');
  }
}

function generarMenuYBarraMarcas() {
  const dropdown = document.getElementById('dropdownMarcas');
  const panelContenedor = document.getElementById('contenedorMarcasPanel');
  const seccionBarra = document.getElementById('seccionBarraMarcas');
  const barra = document.getElementById('barraMarcas');
  const labelActiva = document.getElementById('labelMarcaActiva');
  const btnMenu = document.getElementById('btnMenuMarcas');

  const conteoMarcas = new Map();
  productos.forEach(p => {
    const m = (p.marca || '').trim();
    if (!m) return;
    conteoMarcas.set(m, (conteoMarcas.get(m) || 0) + 1);
  });

  const marcasOrdenadas = [...conteoMarcas.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  if (marcasOrdenadas.length === 0) {
    dropdown?.classList.add('hidden');
    seccionBarra?.classList.add('hidden');
    return;
  }

  dropdown?.classList.remove('hidden');
  seccionBarra?.classList.remove('hidden');

  if (panelContenedor) {
    panelContenedor.innerHTML = '';

    const crearItemPanel = (marcaKey, etiqueta, count, activo) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.marca = marcaKey;
      btn.className = `${activo ? 'bg-[#141413] text-[#FAF8F5] font-semibold border-[#141413]' : 'bg-[#FAF8F5] hover:bg-[#F2EFE9] text-[#141413] border-[#E8E3DC]'} px-2.5 py-2 rounded-xl text-xs transition-all cursor-pointer border flex items-center justify-between gap-1.5 text-left`;
      btn.innerHTML = `<span class="truncate">${escapeHTML(etiqueta)}</span><span class="text-[10px] px-1.5 py-0.5 rounded-md ${activo ? 'bg-white/15 text-[#FAF8F5]' : 'bg-white text-[#6B665E]'}">${count}</span>`;
      return btn;
    };

    panelContenedor.appendChild(crearItemPanel('todas', 'Todas', productos.length, marcaActual === 'todas'));
    marcasOrdenadas.forEach(([marca, count]) => {
      panelContenedor.appendChild(crearItemPanel(marca, marca, count, marcaActual === marca));
    });
  }

  if (barra) {
    barra.innerHTML = '';
    const btnTodas = document.createElement('button');
    btnTodas.type = 'button';
    btnTodas.dataset.marca = 'todas';
    btnTodas.className = `${marcaActual === 'todas' ? 'bg-[#141413] text-[#FAF8F5] font-semibold border-[#141413]' : 'bg-white hover:border-[#141413] text-[#6B665E] border-[#E8E3DC]'} px-3.5 py-1.5 rounded-full text-[11px] border transition-all cursor-pointer whitespace-nowrap`;
    btnTodas.textContent = 'Todas';
    barra.appendChild(btnTodas);

    marcasOrdenadas.slice(0, 14).forEach(([marca, count]) => {
      const activo = marcaActual === marca;
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.dataset.marca = marca;
      pill.className = `${activo ? 'bg-[#141413] text-[#FAF8F5] font-semibold border-[#141413]' : 'bg-white hover:border-[#141413] text-[#141413] border-[#E8E3DC]'} px-3.5 py-1.5 rounded-full text-[11px] border transition-all cursor-pointer whitespace-nowrap flex items-center gap-1.5`;
      pill.innerHTML = `<span>${escapeHTML(marca)}</span><span class="text-[10px] ${activo ? 'text-[#E7E3DC]' : 'text-[#6B665E]'}">${count}</span>`;
      barra.appendChild(pill);
    });
  }

  if (labelActiva) {
    labelActiva.textContent = marcaActual === 'todas' ? `Marcas (${marcasOrdenadas.length})` : `Marca: ${marcaActual}`;
  }
  if (btnMenu) {
    btnMenu.classList.toggle('border-[#141413]', marcaActual !== 'todas');
    btnMenu.classList.toggle('bg-[#F2EFE9]', marcaActual !== 'todas');
  }
}

function filtrarCategoria(cat) {
  vibrar();
  categoriaActual = cat;
  paginaActual = 1;
  cerrarMenusDesplegables();
  generarBotonesCategoriasDinamicos();
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
}

function filtrarMarca(marca) {
  vibrar();
  marcaActual = (marcaActual === marca && marca !== 'todas') ? 'todas' : marca;
  paginaActual = 1;
  cerrarMenusDesplegables();
  generarMenuYBarraMarcas();
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
}

function limpiarFiltroPrecio() {
  const sel = document.getElementById('precioSelect');
  if (sel) sel.value = 'todos';
  filtrarProductos();
}

function renderFiltrosActivos() {
  const bar = document.getElementById('filtrosActivosBar');
  if (!bar) return;

  const precioVal = document.getElementById('precioSelect')?.value || 'todos';
  const etiquetasPrecio = {
    '0-30': 'Hasta $30',
    '30-60': '$30 – $60',
    '60-100': '$60 – $100',
    '100+': 'Más de $100'
  };

  const chips = [];
  const chipClass = "bg-[#F2EFE9] text-[#141413] border border-[#E8E3DC] hover:border-[#141413] px-2.5 py-0.5 rounded-full text-[10px] font-medium flex items-center gap-1.5 cursor-pointer transition-colors";
  if (categoriaActual !== 'todas') {
    const visible = categoriaActual.charAt(0).toUpperCase() + categoriaActual.slice(1);
    chips.push(`<button type="button" onclick="filtrarCategoria('todas')" class="${chipClass}"><span>${escapeHTML(visible)}</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }
  if (marcaActual !== 'todas') {
    chips.push(`<button type="button" onclick="filtrarMarca('todas')" class="${chipClass}"><span>${escapeHTML(marcaActual)}</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }
  if (tallaActual !== 'todas') {
    chips.push(`<button type="button" onclick="filtrarTalla('todas')" class="${chipClass}"><span>Talla ${escapeHTML(tallaActual)}</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }
  if (precioVal !== 'todos' && etiquetasPrecio[precioVal]) {
    chips.push(`<button type="button" onclick="limpiarFiltroPrecio()" class="${chipClass}"><span>${etiquetasPrecio[precioVal]}</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }
  if (soloInmediata) {
    chips.push(`<button type="button" onclick="toggleSoloInmediata()" class="${chipClass}"><span>En Stock</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }
  if (soloFavoritos) {
    chips.push(`<button type="button" onclick="toggleSoloFavoritos()" class="${chipClass}"><span>Favoritos</span><i class="fa-solid fa-xmark text-[#6B665E]"></i></button>`);
  }

  const dotMovil = document.getElementById('dotFiltrosMovil');
  if (dotMovil) {
    dotMovil.classList.toggle('hidden', chips.length === 0);
  }

  if (chips.length > 0) {
    chips.push(`<button type="button" onclick="compartirEnlaceFiltro()" class="bg-white hover:border-[#141413] text-[#141413] border border-[#E8E3DC] px-2.5 py-0.5 rounded-full text-[10px] font-medium flex items-center gap-1 cursor-pointer transition-colors" title="Copiar enlace directo de esta selección"><i class="fa-solid fa-share-nodes text-[#B8532A]"></i> Compartir</button>`);
    chips.push(`<button type="button" onclick="resetearTodosLosFiltros()" class="text-[10px] text-[#6B665E] hover:text-[#141413] underline underline-offset-2 cursor-pointer ml-1">Limpiar</button>`);
    bar.innerHTML = chips.join('');
    bar.classList.remove('hidden');
  } else {
    bar.innerHTML = '';
    bar.classList.add('hidden');
  }
}

function filtrarProductos() {
  paginaActual = 1;
  sincronizarFiltrosEnURL();
  renderProductos(obtenerProductosFiltrados());
}

function obtenerProductosFiltrados() {
  const textoRaw = (document.getElementById('searchInput')?.value || '').trim();
  const tokensBusqueda = normalizarTextoBusqueda(textoRaw);
  const orden = document.getElementById('ordenSelect')?.value || 'destacados';
  const rangoPrecio = document.getElementById('precioSelect')?.value || 'todos';

  let filtrados = productos.filter(p => {
    const coincideCat = categoriaActual === 'todas' || p.categoria === categoriaActual;
    const coincideMarca = marcaActual === 'todas' || (p.marca || '').toLowerCase() === marcaActual.toLowerCase();
    const coincideTalla = tallaActual === 'todas' || (p.tieneTallas && p.mapaTallas && p.mapaTallas[tallaActual] > 0);
    const textoProducto = `${p.nombre} ${p.categoria} ${p.marca || ''} ${p.id} ${p.descripcion}`
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    const coincideBusqueda = tokensBusqueda.length === 0 || tokensBusqueda.every(tok => textoProducto.includes(tok));
    const coincideOferta = orden !== 'ofertas' || p.precioAnteriorUSD > 0;
    const coincideInmediata = !soloInmediata || p.stockTotal > 0;
    const coincideFav = !soloFavoritos || favoritos.includes(p.id);

    let coincidePrecio = true;
    if (rangoPrecio === '0-30') coincidePrecio = p.precioUSD <= 30;
    else if (rangoPrecio === '30-60') coincidePrecio = p.precioUSD > 30 && p.precioUSD <= 60;
    else if (rangoPrecio === '60-100') coincidePrecio = p.precioUSD > 60 && p.precioUSD <= 100;
    else if (rangoPrecio === '100+') coincidePrecio = p.precioUSD > 100;

    return coincideCat && coincideMarca && coincideTalla && coincidePrecio && coincideBusqueda && coincideOferta && coincideInmediata && coincideFav;
  });

  if (orden === 'menor-precio') {
    filtrados.sort((a, b) => a.precioUSD - b.precioUSD);
  } else if (orden === 'mayor-precio') {
    filtrados.sort((a, b) => b.precioUSD - a.precioUSD);
  }

  return filtrados;
}

function irAPagina(num) {
  vibrar();
  paginaActual = num;
  renderProductos(obtenerProductosFiltrados());
}

function renderPaginacion(totalItems, totalPaginas) {
  const nav = document.getElementById('paginacionCatalogo');
  if (!nav) return;

  if (totalItems <= 0) {
    nav.innerHTML = '';
    nav.classList.add('hidden');
    return;
  }

  const mostrados = Math.min(totalItems, paginaActual * PRODUCTOS_POR_PAGINA);
  const restantes = Math.max(0, totalItems - mostrados);
  const pct = Math.min(100, Math.round((mostrados / totalItems) * 100));

  if (restantes === 0 && totalItems <= PRODUCTOS_POR_PAGINA) {
    nav.innerHTML = '';
    nav.classList.add('hidden');
    return;
  }

  nav.classList.remove('hidden');

  const proximoLote = Math.min(PRODUCTOS_POR_PAGINA, restantes);
  const accionesHTML = restantes > 0 ? `
    <div class="flex flex-wrap items-center justify-center gap-2.5 pt-1">
      <button type="button" data-page="${paginaActual + 1}" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] text-xs font-medium tracking-wide px-6 py-2.5 rounded-full transition-all cursor-pointer active:scale-95 flex items-center gap-2">
        <span>Ver más productos</span>
        <span class="text-[#E7E3DC]/75">(+${proximoLote})</span>
      </button>
      ${restantes > PRODUCTOS_POR_PAGINA ? `
        <button type="button" data-page="${totalPaginas}" class="bg-white hover:border-[#141413] text-[#141413] border border-[#E8E3DC] text-xs font-medium px-4 py-2.5 rounded-full transition-all cursor-pointer">
          Ver todos (${totalItems})
        </button>
      ` : ''}
    </div>
  ` : '';

  nav.innerHTML = `
    <div class="flex flex-col items-center gap-2 w-full max-w-xs">
      <p class="text-[11px] text-[#6B665E]">
        Mostrando <strong class="text-[#141413]">${mostrados}</strong> de <strong class="text-[#141413]">${totalItems}</strong> productos
      </p>
      <div class="w-48 h-1 bg-[#E8E3DC] rounded-full overflow-hidden">
        <div class="bg-[#141413] h-full transition-all duration-300" style="width: ${pct}%"></div>
      </div>
    </div>
    ${accionesHTML}
  `;
}

function renderProductos(lista) {
  const container = document.getElementById('gridProductos');
  const contador = document.getElementById('contadorResultados');
  if (!container) return;

  renderFiltrosActivos();

  const totalPaginas = Math.max(1, Math.ceil(lista.length / PRODUCTOS_POR_PAGINA));
  if (paginaActual > totalPaginas) paginaActual = totalPaginas;
  if (paginaActual < 1) paginaActual = 1;

  const mostrados = Math.min(lista.length, paginaActual * PRODUCTOS_POR_PAGINA);
  const paginaItems = lista.slice(0, mostrados);

  if (contador) {
    if (productos.length === 0) {
      contador.textContent = 'Cargando catálogo...';
    } else if (lista.length === 0) {
      contador.textContent = '0 artículos encontrados';
    } else if (mostrados < lista.length) {
      contador.textContent = `Mostrando ${mostrados} de ${lista.length} artículos`;
    } else if (lista.length === productos.length) {
      contador.textContent = `Mostrando ${lista.length} artículos disponibles`;
    } else {
      contador.textContent = `Mostrando ${lista.length} de ${productos.length} artículos`;
    }
  }

  container.innerHTML = '';

  if (lista.length === 0) {
    renderPaginacion(0, 0);
    container.innerHTML = `
      <div class="col-span-full bg-white border border-[#E8E3DC] rounded-3xl text-center py-14 px-4 space-y-3">
        <i class="fa-solid fa-magnifying-glass text-[#6B665E] text-2xl"></i>
        <p class="text-[#141413] font-medium text-sm">${soloFavoritos ? 'Aún no tienes piezas guardadas en favoritos.' : 'No se encontraron piezas con esos filtros.'}</p>
        <button onclick="resetearTodosLosFiltros()" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium text-xs px-5 py-2.5 rounded-full cursor-pointer transition-colors">
          Ver toda la colección
        </button>
      </div>
    `;
    return;
  }

  const fragment = document.createDocumentFragment();

  paginaItems.forEach(p => {
    const precioBsTexto = formatearBs(p.precioUSD);
    const esFav = favoritos.includes(p.id);
    const safeId = escapeHTML(p.id);
    const safeNombre = escapeHTML(p.nombre);
    const safeMarcaOCat = escapeHTML((p.marca || p.categoria || 'MAVIKO').toUpperCase());
    const safeImg = escapeHTML(p.imagen || IMAGEN_RESPALDO);

    const card = document.createElement('article');
    card.className = "product-card bg-white border border-[#E8E3DC] hover:border-[#D4CCC0] rounded-2xl overflow-hidden flex flex-col justify-between group";

    let badgePrincipal = '';
    let precioAnteriorHTML = '';
    if (p.precioAnteriorUSD > 0) {
      const pct = Math.round(((p.precioAnteriorUSD - p.precioUSD) / p.precioAnteriorUSD) * 100);
      badgePrincipal = `<span class="bg-[#B8532A] text-white text-[9px] sm:text-[10px] tracking-wider uppercase font-semibold px-2.5 py-1 rounded-full">-${pct}%</span>`;
      precioAnteriorHTML = `<span class="text-[11px] text-[#6B665E] line-through mr-1">$${p.precioAnteriorUSD.toFixed(2)}</span>`;
    } else if (p.stockTotal <= 0) {
      badgePrincipal = `<span class="bg-white/92 text-[#6B665E] border border-[#E8E3DC] text-[9px] sm:text-[10px] tracking-wider uppercase font-medium px-2.5 py-1 rounded-full">Encargo</span>`;
    } else if (p.stockTotal <= 3) {
      badgePrincipal = `<span class="bg-white/92 text-[#B8532A] border border-[#E8E3DC] text-[9px] sm:text-[10px] tracking-wider uppercase font-semibold px-2.5 py-1 rounded-full">Últ. ${p.stockTotal}</span>`;
    } else {
      badgePrincipal = `<span class="bg-white/92 text-[#141413] border border-[#E8E3DC] text-[9px] sm:text-[10px] tracking-wider uppercase font-medium px-2.5 py-1 rounded-full">En Stock</span>`;
    }

    const tallasDisponibles = p.tieneTallas ? Object.keys(p.mapaTallas).filter(t => p.mapaTallas[t] > 0) : [];
    const textoTallas = p.tieneTallas
      ? `<p class="text-[11px] text-[#6B665E] line-clamp-1">Tallas: ${escapeHTML(tallasDisponibles.length > 0 ? tallasDisponibles.join(' · ') : 'Bajo encargo')}</p>`
      : '';

    card.innerHTML = `
      <div>
        <div class="aspect-square sm:aspect-[4/5] bg-[#F2EFE9] overflow-hidden relative cursor-pointer flex items-center justify-center p-3" data-action="detalle" data-id="${safeId}">
          <img src="${safeImg}" alt="${safeNombre}" loading="lazy" decoding="async" onerror="this.onerror=null; this.src='${IMAGEN_RESPALDO}';" class="product-photo max-w-full max-h-full object-contain group-hover:scale-105 transition-transform duration-500">

          <div class="absolute top-2.5 left-2.5 z-10 pointer-events-none">
            ${badgePrincipal}
          </div>

          <button type="button" data-action="favorito" data-id="${safeId}" class="absolute top-2.5 right-2.5 z-10 w-8 h-8 rounded-full bg-white/90 hover:bg-white border border-[#E8E3DC] flex items-center justify-center cursor-pointer transition-all active:scale-90" title="Guardar en favoritos" aria-label="Guardar en favoritos">
            <i class="${esFav ? 'fa-solid fa-heart text-[#B8532A]' : 'fa-regular fa-heart text-[#6B665E]'} text-xs pointer-events-none"></i>
          </button>

          ${p.videoURL ? `<span class="absolute bottom-2.5 right-2.5 bg-white/90 text-[#141413] text-[9px] sm:text-[10px] px-2 py-0.5 rounded-full flex items-center gap-1 border border-[#E8E3DC] pointer-events-none"><i class="fa-solid fa-play text-[#B8532A] text-[8px]"></i> Video</span>` : ''}
        </div>

        <div class="p-3 sm:p-4 pb-1 space-y-1">
          <p class="text-[9px] sm:text-[10px] tracking-eyebrow font-semibold uppercase text-[#B8532A] truncate">${safeMarcaOCat}</p>
          <h3 class="font-medium text-[#141413] text-xs sm:text-sm cursor-pointer hover:text-[#B8532A] transition-colors line-clamp-2 min-h-[2.25rem] leading-snug" data-action="detalle" data-id="${safeId}">${safeNombre}</h3>
          ${textoTallas}
        </div>
      </div>

      <div class="p-3 sm:p-4 pt-2 space-y-2.5">
        <div class="flex items-baseline justify-between gap-1 flex-wrap leading-tight">
          <div class="flex items-baseline">
            ${precioAnteriorHTML}
            <span class="text-sm sm:text-base font-semibold text-[#141413]">$${p.precioUSD.toFixed(2)}</span>
          </div>
          <span class="text-[10px] sm:text-[11px] text-[#6B665E]">${escapeHTML(precioBsTexto)}</span>
        </div>
        <button type="button" data-action="agregar" data-id="${safeId}" class="w-full ${p.stockTotal <= 0 ? 'bg-transparent hover:bg-[#F2EFE9] text-[#141413] border border-[#D8D1C7]' : 'bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5]'} cursor-pointer font-medium py-2 sm:py-2.5 rounded-xl text-[11px] sm:text-xs tracking-wide transition-colors flex items-center justify-center gap-1.5">
          ${p.stockTotal <= 0 ? 'Solicitar Encargo' : 'Agregar a la Bolsa'}
        </button>
      </div>
    `;

    fragment.appendChild(card);
  });

  container.appendChild(fragment);
  renderPaginacion(lista.length, totalPaginas);
}

// ======================== TASA BCV (DESDE SERVIDOR + ZONA HORARIA CARACAS) ========================

function aplicarTasaBCV(nuevaTasa) {
  const displayEl = document.getElementById('displayTasa');
  if (!Number.isFinite(nuevaTasa) || nuevaTasa <= 10) return;

  const cambio = Math.abs(nuevaTasa - tasaBCV) > 0.001;
  tasaBCV = Math.round(nuevaTasa * 100) / 100;
  try {
    localStorage.setItem(STORAGE_KEYS.TASA_BCV, tasaBCV.toFixed(2));
  } catch (e) {}

  if (displayEl) displayEl.innerText = tasaBCV.toFixed(2);
  actualizarCarritoUI();

  if (cambio && productos.length > 0) {
    renderProductos(obtenerProductosFiltrados());
  }
  if (productoModalActual) {
    const modalBs = document.getElementById('precioModalBS');
    if (modalBs) modalBs.innerText = `/ ${formatearBs(productoModalActual.precioUSD)}`;
    const footerBs = document.getElementById('precioModalFooterBS');
    if (footerBs) footerBs.innerText = formatearBs(productoModalActual.precioUSD);
  }
}

async function obtenerTasaBCV() {
  const displayEl = document.getElementById('displayTasa');
  if (tasaBCV > 0 && displayEl) {
    displayEl.innerText = tasaBCV.toFixed(2);
  }

  try {
    const resp = await fetch(`${API_ENDPOINTS.CATALOG}?only=bcv`, { cache: 'no-store' });
    if (resp.ok) {
      const payload = await resp.json();
      const rate = Number(payload?.data?.bcv?.rate || 0);
      if (rate > 10) {
        aplicarTasaBCV(rate);
        return;
      }
    }
  } catch (e) {}

  if (displayEl) {
    displayEl.innerText = tasaBCV > 0 ? tasaBCV.toFixed(2) : 'Consultar';
  }
}

function iniciarContadorBCV() {
  function actualizarTimer() {
    // Venezuela siempre es UTC-4 (sin horario de verano)
    const ahoraUtcMs = Date.now();
    const caracasOffsetMs = 4 * 60 * 60 * 1000;
    const caracasNow = new Date(ahoraUtcMs - caracasOffsetMs);
    const targetCaracas = new Date(caracasNow.getTime());
    targetCaracas.setUTCHours(17, 0, 0, 0);
    if (caracasNow >= targetCaracas) {
      targetCaracas.setUTCDate(targetCaracas.getUTCDate() + 1);
    }

    const diferencia = Math.max(0, targetCaracas.getTime() - caracasNow.getTime());
    const horas = Math.floor((diferencia / (1000 * 60 * 60)) % 24);
    const minutos = Math.floor((diferencia / (1000 * 60)) % 60);
    const segundos = Math.floor((diferencia / 1000) % 60);

    const el = document.getElementById('timerBCV');
    if (el) {
      el.innerText = `${horas.toString().padStart(2, '0')}:${minutos.toString().padStart(2, '0')}:${segundos.toString().padStart(2, '0')}`;
    }
  }
  actualizarTimer();
  setInterval(actualizarTimer, 1000);
}

// ======================== PWA INSTALACIÓN (ANDROID + iOS + IN-APP) ========================

const PWA_BANNER_DISMISS_KEY = 'maviko_pwa_banner_dismissed_at';
const PWA_BANNER_COOLDOWN_MS = 3 * 24 * 60 * 60 * 1000;

function esAppInstalada() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

async function estaInstaladaEnDispositivo() {
  if (esAppInstalada()) return true;
  if (typeof navigator.getInstalledRelatedApps !== 'function') return false;
  try {
    const apps = await navigator.getInstalledRelatedApps();
    return Array.isArray(apps) && apps.length > 0;
  } catch (e) {
    return false;
  }
}

function bannerInstalarEnCooldown() {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('instalar') === '1') return false;
    const raw = localStorage.getItem(PWA_BANNER_DISMISS_KEY);
    if (!raw) return false;
    const ts = Number(raw);
    return Number.isFinite(ts) && (Date.now() - ts) < PWA_BANNER_COOLDOWN_MS;
  } catch (e) {
    return false;
  }
}

function cerrarBannerInstalar(recordar = false) {
  document.getElementById('bannerInstalarApp')?.classList.add('hidden');
  if (recordar) {
    try {
      localStorage.setItem(PWA_BANNER_DISMISS_KEY, String(Date.now()));
    } catch (e) {}
  }
}

function mostrarBannerInstalarSiAplica() {
  const banner = document.getElementById('bannerInstalarApp');
  if (!banner) return;
  const promptEvt = eventoInstalacionDirecta || window.__mavikoDeferredInstallPrompt;
  if (!promptEvt || esAppInstalada() || bannerInstalarEnCooldown()) {
    banner.classList.add('hidden');
    return;
  }
  const modalAbierto = !document.getElementById('modalInstalarApp')?.classList.contains('hidden');
  if (modalAbierto) return;
  banner.classList.remove('hidden');
}

function restaurarBotonInstalarUI() {
  const icono = document.getElementById('iconoInstalarApp');
  const texto = document.getElementById('textoInstalarApp');
  const btn = document.getElementById('btnInstalarApp');
  const listo = Boolean(eventoInstalacionDirecta || window.__mavikoDeferredInstallPrompt);
  if (icono) {
    icono.className = listo
      ? "fa-solid fa-download text-[11px] text-[#B8532A]"
      : "fa-solid fa-download text-[11px] text-[#6B665E]";
  }
  if (texto) texto.innerText = "App";
  if (btn) {
    btn.classList.toggle('border-[#B8532A]', listo);
    btn.title = listo ? "Instalar Maviko App en 1 toque" : "Instalar Maviko App en tu dispositivo";
  }
}

function actualizarModalInstalacionSiAbierto() {
  const modal = document.getElementById('modalInstalarApp');
  if (!modal || modal.classList.contains('hidden')) return;
  const promptEvt = eventoInstalacionDirecta || window.__mavikoDeferredInstallPrompt;
  if (!promptEvt) return;

  const box = document.getElementById('instruccionesInstalacion');
  const extra = document.getElementById('accionesInstalacionExtra');
  if (!box || !extra) return;

  box.innerHTML = `
    <p class="font-semibold text-[#141413] flex items-center gap-1.5">
      <i class="fa-solid fa-circle-check text-[#B8532A]"></i> ¡Instalación directa lista!
    </p>
    <p class="text-[#6B665E]">Tu navegador ya habilitó la instalación automática de <strong class="text-[#141413]">Maviko App</strong> en 1 toque.</p>
  `;
  extra.innerHTML = `
    <button type="button" onclick="accionInstalarApp()" class="w-full bg-[#B8532A] hover:bg-[#9C421E] text-[#FAF8F5] font-semibold py-2.5 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2">
      <i class="fa-solid fa-download"></i> Instalar Maviko ahora
    </button>
    <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-white hover:border-[#141413] text-[#141413] font-medium py-2 rounded-full text-xs cursor-pointer border border-[#E8E3DC]">
      Ahora no
    </button>
  `;
}

function onInstallPromptReady(e) {
  eventoInstalacionDirecta = e;
  window.__mavikoDeferredInstallPrompt = e;
  const btn = document.getElementById('btnInstalarApp');
  if (btn && !esAppInstalada()) {
    btn.classList.remove('hidden');
  }
  restaurarBotonInstalarUI();
  actualizarModalInstalacionSiAbierto();
  mostrarBannerInstalarSiAplica();
}

window.__mavikoOnInstallPromptReady = onInstallPromptReady;

function actualizarVisibilidadBotonInstalar() {
  const btn = document.getElementById('btnInstalarApp');
  if (!eventoInstalacionDirecta && window.__mavikoDeferredInstallPrompt) {
    eventoInstalacionDirecta = window.__mavikoDeferredInstallPrompt;
  }
  if (esAppInstalada()) {
    if (btn) btn.classList.add('hidden');
    cerrarBannerInstalar(false);
    return;
  }
  if (btn) btn.classList.remove('hidden');
  restaurarBotonInstalarUI();
  mostrarBannerInstalarSiAplica();
}

window.addEventListener('appinstalled', () => {
  eventoInstalacionDirecta = null;
  window.__mavikoDeferredInstallPrompt = null;
  const btn = document.getElementById('btnInstalarApp');
  if (btn) btn.classList.add('hidden');
  cerrarBannerInstalar(false);
  toggleModalInstalar(false);
  mostrarToast("¡Maviko App instalada en tu pantalla de inicio!", "Instalación Completada", true);
});

async function accionInstalarApp() {
  vibrar();
  const promptEvt = eventoInstalacionDirecta || window.__mavikoDeferredInstallPrompt;
  if (promptEvt) {
    eventoInstalacionDirecta = null;
    window.__mavikoDeferredInstallPrompt = null;
    cerrarBannerInstalar(false);
    toggleModalInstalar(false);
    try {
      // Llamar prompt() de forma síncrona para preservar el gesto de usuario del navegador
      const promptResult = promptEvt.prompt();
      if (promptResult && typeof promptResult.then === 'function') {
        await promptResult;
      }
      const { outcome } = await promptEvt.userChoice;
      if (outcome === 'accepted') {
        const icono = document.getElementById('iconoInstalarApp');
        const texto = document.getElementById('textoInstalarApp');
        if (icono) icono.className = "fa-solid fa-circle-notch fa-spin text-xs text-[#B8532A]";
        if (texto) texto.innerText = "Instalando...";
        mostrarToast("Instalando Maviko App en tu dispositivo...", "Maviko App", true);
      } else {
        restaurarBotonInstalarUI();
      }
      return;
    } catch (err) {
      restaurarBotonInstalarUI();
    }
  }

  if (esAppInstalada()) {
    actualizarVisibilidadBotonInstalar();
    mostrarToast("Ya estás usando Maviko App instalada.", "Maviko App", true);
    return;
  }

  if (await estaInstaladaEnDispositivo()) {
    const box = document.getElementById('instruccionesInstalacion');
    const extra = document.getElementById('accionesInstalacionExtra');
    if (box && extra) {
      box.innerHTML = `
        <p class="font-semibold text-[#141413] flex items-center gap-1.5">
          <i class="fa-solid fa-circle-check text-[#B8532A]"></i> ¡Maviko App ya está instalada!
        </p>
        <p class="text-[#6B665E]">Tu dispositivo ya tiene la app de <strong class="text-[#141413]">Maviko</strong> instalada, por eso el navegador no muestra la descarga de nuevo. Búscala en tu pantalla de inicio o cajón de aplicaciones.</p>
      `;
      extra.innerHTML = `
        <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer">
          Entendido
        </button>
      `;
      toggleModalInstalar(true);
      return;
    }
  }

  // Respaldo inteligente para iPhone (Safari), navegadores propios (Honor/Huawei/Samsung) o Instagram/WhatsApp
  mostrarGuiaInstalacion();
}

function mostrarGuiaInstalacion() {
  const ua = navigator.userAgent || '';
  const uaPlatform = (navigator.userAgentData && navigator.userAgentData.platform) || '';
  const esIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const esTouchSolo =
    (navigator.maxTouchPoints || 0) > 0 &&
    Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches) &&
    Boolean(window.matchMedia && window.matchMedia('(hover: none)').matches);
  const esHarmonyOHonor = /HarmonyOS|OpenHarmony|HMSCore|HonorBrowser|HuaweiBrowser/i.test(ua);
  const esAndroid = /Android/i.test(ua) || /Android/i.test(uaPlatform);
  // Chrome en móvil (Honor/Android) con "Sitio para computadoras" activado envía X11; Linux sin "Android"
  const esVistaEscritorioMovil = !esIOS && !esAndroid && !esHarmonyOHonor && esTouchSolo && !/Windows|Win64|Macintosh|CrOS/i.test(ua);
  const esInApp = /Instagram|FBAN|FBAV|TikTok|WhatsApp|Line|; wv\)/i.test(ua);
  const esSafariIOS = esIOS && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|Instagram|FBAN|FBAV|WhatsApp/i.test(ua);
  const esNavegadorNoChromeAndroid = (esAndroid || esHarmonyOHonor) && (
    esInApp ||
    /HuaweiBrowser|HonorBrowser|HMSCore|HarmonyOS|OpenHarmony|SamsungBrowser|MiuiBrowser|OPR|Opera|UCBrowser|Firefox/i.test(ua) ||
    !/Chrome\/\d+/i.test(ua)
  );
  const rutaIntent = window.location.pathname === '/' ? '/?instalar=1' : `${window.location.pathname}?instalar=1`;
  const intentChromeUrl = `intent://${window.location.host}${rutaIntent}#Intent;scheme=https;package=com.android.chrome;end`;

  const box = document.getElementById('instruccionesInstalacion');
  const extra = document.getElementById('accionesInstalacionExtra');
  if (!box || !extra) return;

  if (esInApp && !esIOS) {
    box.innerHTML = `
      <p class="text-[#B8532A] font-semibold flex items-center gap-1.5"><i class="fa-solid fa-triangle-exclamation"></i> Estás en un navegador interno</p>
      <p>WhatsApp e Instagram no permiten instalar apps directamente. Toca el botón de abajo para abrir <strong class="text-[#141413]">Maviko en Google Chrome</strong> e instalarla en 1 toque:</p>
    `;
    extra.innerHTML = `
      <a href="${intentChromeUrl}" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2">
        <i class="fa-brands fa-chrome text-sm"></i> Abrir directo en Chrome para instalar
      </a>
      <button type="button" onclick="copiarEnlaceTienda()" class="w-full bg-white hover:border-[#141413] text-[#141413] font-medium py-2 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2 border border-[#E8E3DC]">
        <i class="fa-regular fa-copy"></i> Copiar enlace
      </button>
    `;
  } else if (esIOS && !esSafariIOS) {
    box.innerHTML = `
      <p class="text-[#B8532A] font-semibold flex items-center gap-1.5"><i class="fa-solid fa-compass"></i> Ábrela en Safari (iPhone / iPad)</p>
      <p class="text-[#6B665E]">Apple solo permite instalar apps web desde <strong class="text-[#141413]">Safari</strong>:</p>
      <ol class="list-decimal list-inside space-y-2 text-[#6B665E]">
        <li>Copia el enlace o toca el ícono de <strong class="text-[#141413]">Abrir en Safari</strong>.</li>
        <li>En Safari, toca <strong class="text-[#141413]">Compartir</strong> <span class="inline-block bg-[#FAF8F5] px-1.5 py-0.5 rounded border border-[#E8E3DC]"><i class="fa-solid fa-arrow-up-from-bracket text-[#B8532A]"></i></span> y elige <strong class="text-[#141413]">"Agregar a inicio"</strong>.</li>
      </ol>
    `;
    extra.innerHTML = `
      <button type="button" onclick="copiarEnlaceTienda()" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2">
        <i class="fa-regular fa-copy"></i> Copiar enlace para Safari
      </button>
      <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-white hover:border-[#141413] text-[#141413] font-medium py-2 rounded-full text-xs cursor-pointer border border-[#E8E3DC]">
        Entendido
      </button>
    `;
  } else if (esIOS) {
    box.innerHTML = `
      <p class="font-semibold text-[#141413]">Instalar en iPhone / iPad (Safari):</p>
      <ol class="list-decimal list-inside space-y-2 text-[#6B665E]">
        <li>Toca el botón <strong class="text-[#141413]">Compartir</strong> <span class="inline-block bg-[#FAF8F5] px-1.5 py-0.5 rounded border border-[#E8E3DC]"><i class="fa-solid fa-arrow-up-from-bracket text-[#B8532A]"></i></span> en la barra inferior de Safari.</li>
        <li>Desliza hacia abajo y elige <strong class="text-[#141413]">"Agregar a inicio"</strong> <i class="fa-regular fa-square-plus text-[#B8532A]"></i>.</li>
        <li>Pulsa <strong class="text-[#141413]">Agregar</strong> arriba a la derecha.</li>
      </ol>
      <p class="text-[10px] text-[#6B665E] pt-1">Por políticas de Apple, iOS siempre solicita este paso manual desde Safari.</p>
    `;
    extra.innerHTML = `
      <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer">
        Entendido
      </button>
    `;
  } else if (esVistaEscritorioMovil) {
    box.innerHTML = `
      <p class="text-[#B8532A] font-semibold flex items-center gap-1.5"><i class="fa-solid fa-mobile-screen-button"></i> Tienes activa la "Vista de escritorio"</p>
      <p class="text-[#6B665E]">Tu navegador está cargando la tienda como si fuera una PC, por eso no aparece la instalación directa:</p>
      <ol class="list-decimal list-inside space-y-2 text-[#6B665E]">
        <li>Toca el menú <strong class="text-[#141413]">⋮</strong> arriba a la derecha y desmarca <strong class="text-[#141413]">"Sitio para computadoras"</strong> (o <strong class="text-[#141413]">"Vista de escritorio"</strong>).</li>
        <li>Al recargarse en versión móvil, toca el botón <strong class="text-[#141413]">App</strong> o el menú <strong class="text-[#141413]">⋮</strong> → <strong class="text-[#141413]">"Instalar aplicación"</strong> / <strong class="text-[#141413]">"Añadir a pantalla de inicio"</strong>.</li>
      </ol>
    `;
    extra.innerHTML = `
      <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer">
        Entendido
      </button>
    `;
  } else if (esNavegadorNoChromeAndroid) {
    box.innerHTML = `
      <p class="font-semibold text-[#141413]">Instalar en tu Android:</p>
      <p class="text-[#6B665E]">Para instalación directa en 1 toque, ábrela en <strong class="text-[#141413]">Google Chrome</strong> o agrégala desde el menú de este navegador:</p>
      <ol class="list-decimal list-inside space-y-1.5 text-[#6B665E]">
        <li>Toca <strong class="text-[#141413]">"Abrir en Chrome"</strong> abajo y pulsa <strong class="text-[#141413]">Instalar</strong>.</li>
        <li>O en este navegador toca el menú <strong class="text-[#141413]">(≡ o ⋮)</strong> → <strong class="text-[#141413]">"Añadir a pantalla de inicio"</strong>.</li>
      </ol>
    `;
    extra.innerHTML = `
      <a href="${intentChromeUrl}" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2">
        <i class="fa-brands fa-chrome text-sm"></i> Abrir en Google Chrome
      </a>
      <button type="button" onclick="copiarEnlaceTienda()" class="w-full bg-white hover:border-[#141413] text-[#141413] font-medium py-2 rounded-full text-xs cursor-pointer flex items-center justify-center gap-2 border border-[#E8E3DC]">
        <i class="fa-regular fa-copy"></i> Copiar enlace
      </button>
    `;
  } else if (esAndroid) {
    box.innerHTML = `
      <p class="font-semibold text-[#141413]">Instalar en Android (Chrome):</p>
      <ol class="list-decimal list-inside space-y-2 text-[#6B665E]">
        <li>Toca el menú <strong class="text-[#141413]">⋮</strong> en la esquina superior derecha de Chrome.</li>
        <li>Selecciona <strong class="text-[#141413]">"Instalar aplicación"</strong> o <strong class="text-[#141413]">"Añadir a pantalla de inicio"</strong>.</li>
        <li>Confirma tocando <strong class="text-[#141413]">Instalar</strong>.</li>
      </ol>
      <p class="text-[10px] text-[#6B665E] pt-1">Nota: Chrome bloquea el aviso automático en modo incógnito, si ya la instalaste antes o si cerraste el aviso recientemente.</p>
    `;
    extra.innerHTML = `
      <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer">
        Entendido
      </button>
    `;
  } else {
    box.innerHTML = `
      <p class="font-semibold text-[#141413]">Instalar en tu PC (Chrome / Edge):</p>
      <ol class="list-decimal list-inside space-y-2 text-[#6B665E]">
        <li>Haz clic en el ícono de <strong class="text-[#141413]">instalar</strong> <i class="fa-solid fa-desktop text-[#B8532A]"></i> en la parte derecha de la barra de direcciones.</li>
        <li>O abre el menú del navegador y elige <strong class="text-[#141413]">"Instalar Maviko"</strong>.</li>
      </ol>
      <p class="text-[10px] text-[#6B665E] pt-1">Nota: Si estás en modo incógnito o ya instalaste la app antes, el navegador no dispara la ventana automática.</p>
    `;
    extra.innerHTML = `
      <button type="button" onclick="toggleModalInstalar(false)" class="w-full bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium py-2.5 rounded-full text-xs cursor-pointer">
        Entendido
      </button>
    `;
  }

  toggleModalInstalar(true);
}

function toggleModalInstalar(abrir) {
  document.getElementById('modalInstalarApp')?.classList.toggle('hidden', !abrir);
  if (abrir) cerrarBannerInstalar(false);
}

function copiarEnlaceTienda() {
  const url = window.location.origin + '/';
  navigator.clipboard?.writeText(url).then(() => {
    mostrarToast("Enlace copiado. Pégalo en Chrome o Safari para instalar la App.", "¡Enlace copiado!", true);
  });
}

// ======================== MODAL DETALLE, CARRUSEL, SWIPE Y COMPARTIR ========================

function iniciarPaseAutomatico() {
  pausarPaseAutomatico();
  if (fotosModalActuales.length <= 1) return;
  intervaloCarruselModal = setInterval(() => {
    const video = document.getElementById('videoPrincipalModal');
    if (video && !video.classList.contains('hidden')) return;
    indiceFotoModalActual = (indiceFotoModalActual + 1) % fotosModalActuales.length;
    seleccionarFotoModalPorIndice(indiceFotoModalActual);
  }, 3800);
}

function pausarPaseAutomatico() {
  if (intervaloCarruselModal) {
    clearInterval(intervaloCarruselModal);
    intervaloCarruselModal = null;
  }
}

function cambiarFotoRelativa(delta) {
  if (fotosModalActuales.length <= 1) return;
  vibrar();
  pausarPaseAutomatico();
  indiceFotoModalActual = (indiceFotoModalActual + delta + fotosModalActuales.length) % fotosModalActuales.length;
  seleccionarFotoModalPorIndice(indiceFotoModalActual);
  iniciarPaseAutomatico();
}

function seleccionarFotoModalPorIndice(idx) {
  const fotoPrincipal = document.getElementById('fotoPrincipalModal');
  const videoPrincipal = document.getElementById('videoPrincipalModal');
  const zoomHint = document.getElementById('zoomHint');
  const galeria = document.getElementById('galeriaMiniaturas');
  const contador = document.getElementById('contadorFotosModal');

  if (videoPrincipal) {
    videoPrincipal.pause();
    videoPrincipal.classList.add('hidden');
  }
  fotoPrincipal.classList.remove('hidden');
  zoomHint.classList.remove('hidden');
  fotoPrincipal.src = fotosModalActuales[idx] || IMAGEN_RESPALDO;
  indiceFotoModalActual = idx;
  resetearZoom();

  if (contador && fotosModalActuales.length > 1) {
    contador.textContent = `${idx + 1} / ${fotosModalActuales.length}`;
    contador.classList.remove('hidden');
  }

  Array.from(galeria.children).forEach((el, i) => {
    el.className = el.className.replace(/border-\[#141413\] ring-2 ring-\[#141413\]\/15/g, 'border-[#E8E3DC]');
    if (i === idx) {
      el.className = el.className.replace('border-[#E8E3DC]', 'border-[#141413] ring-2 ring-[#141413]/15');
    }
  });
}

function abrirDetalleProducto(id, pushHist = true) {
  const prod = productos.find(p => p.id === id);
  if (!prod) return;

  productoModalActual = prod;
  tallaSeleccionadaActual = "";
  fotosModalActuales = prod.galeriaFotos.length > 0 ? prod.galeriaFotos : [IMAGEN_RESPALDO];
  indiceFotoModalActual = 0;

  trackEvent('view_item', {
    currency: 'USD',
    value: prod.precioUSD,
    items: [{ item_id: prod.id, item_name: prod.nombre, item_category: prod.categoria, price: prod.precioUSD }]
  });

  document.getElementById('skuModal').innerText = `Ref: ${prod.id}`;
  document.getElementById('tituloModal').innerText = prod.nombre;
  document.getElementById('categoriaModal').innerText = prod.categoria;

  const estadoStock = document.getElementById('estadoStockModal');
  if (estadoStock) {
    if (prod.stockTotal <= 0) {
      estadoStock.className = "bg-[#F2EFE9] text-[#6B665E] text-[10px] font-medium px-2.5 py-0.5 rounded-full border border-[#E8E3DC]";
      estadoStock.innerText = "Bajo Encargo";
    } else {
      estadoStock.className = "bg-white text-[#141413] text-[10px] font-medium px-2.5 py-0.5 rounded-full border border-[#E8E3DC]";
      estadoStock.innerText = `En Stock (${prod.stockTotal})`;
    }
  }

  const precioAntEl = document.getElementById('precioAnteriorModal');
  if (prod.precioAnteriorUSD > 0) {
    precioAntEl.innerText = `$${prod.precioAnteriorUSD.toFixed(2)}`;
    precioAntEl.classList.remove('hidden');
  } else {
    precioAntEl.classList.add('hidden');
  }

  document.getElementById('precioModalUSD').innerText = `$${prod.precioUSD.toFixed(2)}`;
  document.getElementById('precioModalBS').innerText = `/ ${formatearBs(prod.precioUSD)}`;
  const footerUSD = document.getElementById('precioModalFooterUSD');
  const footerBS = document.getElementById('precioModalFooterBS');
  if (footerUSD) footerUSD.innerText = `$${prod.precioUSD.toFixed(2)}`;
  if (footerBS) footerBS.innerText = formatearBs(prod.precioUSD);
  document.getElementById('descModalText').innerText = prod.descripcion || 'Producto 100% original disponible en Maviko.';

  const linkProducto = `${window.location.origin}/p/${encodeURIComponent(prod.id)}`;
  const msgConsulta = `¡Hola Maviko! Me interesa el producto *${prod.nombre}* (Ref: ${prod.id}) de $${prod.precioUSD.toFixed(2)}. ¿Tienen disponibilidad?\n${linkProducto}`;
  document.getElementById('btnConsultaDirectaModal').href = `https://wa.me/${NUMERO_WHATSAPP}?text=${encodeURIComponent(msgConsulta)}`;

  const boxTallas = document.getElementById('boxTallasModal');
  const gridTallas = document.getElementById('gridTallasModal');
  const labelTalla = document.getElementById('labelTallaSeleccionada');
  gridTallas.innerHTML = '';
  labelTalla.innerText = '';

  if (prod.tieneTallas) {
    boxTallas.classList.remove('hidden');
    Object.entries(prod.mapaTallas).forEach(([talla, stockTalla]) => {
      const btnTalla = document.createElement('button');
      btnTalla.type = "button";
      btnTalla.className = "btn-talla bg-white hover:border-[#141413] text-[#141413] font-medium px-3.5 py-1.5 rounded-full text-xs border border-[#E8E3DC] transition-all cursor-pointer";
      btnTalla.innerText = stockTalla > 0 ? `${talla} (${stockTalla})` : `${talla} (Encargo)`;
      btnTalla.onclick = () => {
        vibrar();
        document.querySelectorAll('.btn-talla').forEach(b => {
          b.classList.remove('bg-[#141413]', 'text-[#FAF8F5]', 'border-[#141413]');
          b.classList.add('bg-white', 'text-[#141413]', 'border-[#E8E3DC]');
        });
        btnTalla.classList.remove('bg-white', 'text-[#141413]', 'border-[#E8E3DC]');
        btnTalla.classList.add('bg-[#141413]', 'text-[#FAF8F5]', 'border-[#141413]');
        tallaSeleccionadaActual = talla;
        labelTalla.innerText = stockTalla > 0 ? `Opción: ${talla} (${stockTalla} disp.)` : `Opción: ${talla} (Por encargo)`;
      };
      gridTallas.appendChild(btnTalla);
    });
  } else {
    boxTallas.classList.add('hidden');
  }

  const fotoPrincipal = document.getElementById('fotoPrincipalModal');
  const videoPrincipal = document.getElementById('videoPrincipalModal');
  const zoomHint = document.getElementById('zoomHint');
  const btnPrev = document.getElementById('btnPrevFoto');
  const btnNext = document.getElementById('btnNextFoto');
  const contadorFotos = document.getElementById('contadorFotosModal');

  videoPrincipal.pause();
  videoPrincipal.classList.add('hidden');
  fotoPrincipal.classList.remove('hidden');
  zoomHint.classList.remove('hidden');
  fotoPrincipal.src = fotosModalActuales[0];
  fotoPrincipal.onerror = () => { fotoPrincipal.src = IMAGEN_RESPALDO; };
  resetearZoom();

  const tieneMultiples = fotosModalActuales.length > 1;
  btnPrev?.classList.toggle('hidden', !tieneMultiples);
  btnNext?.classList.toggle('hidden', !tieneMultiples);
  if (contadorFotos) {
    contadorFotos.classList.toggle('hidden', !tieneMultiples);
    contadorFotos.textContent = `1 / ${fotosModalActuales.length}`;
  }

  const galeria = document.getElementById('galeriaMiniaturas');
  galeria.innerHTML = '';

  fotosModalActuales.forEach((imgUrl, idx) => {
    const thumb = document.createElement('div');
    thumb.className = `w-14 h-14 rounded-xl border flex items-center justify-center p-1 bg-[#F2EFE9] cursor-pointer transition-all shrink-0 ${idx === 0 ? 'border-[#141413] ring-2 ring-[#141413]/15' : 'border-[#E8E3DC] hover:border-[#9A948A]'}`;
    thumb.innerHTML = `<img src="${escapeHTML(imgUrl)}" loading="lazy" onerror="this.src='${IMAGEN_RESPALDO}'" class="product-photo max-w-full max-h-full object-contain pointer-events-none">`;
    thumb.onclick = () => seleccionarFotoModalPorIndice(idx);
    galeria.appendChild(thumb);
  });

  if (prod.videoURL) {
    const thumbVideo = document.createElement('div');
    thumbVideo.className = "w-14 h-14 rounded-xl border border-[#E8E3DC] hover:border-[#9A948A] flex flex-col items-center justify-center p-1 bg-[#F2EFE9] text-[#B8532A] cursor-pointer transition-all shrink-0";
    thumbVideo.innerHTML = `<i class="fa-solid fa-play text-sm"></i><span class="text-[9px] font-semibold mt-0.5 text-[#141413]">Video</span>`;
    thumbVideo.onclick = () => {
      pausarPaseAutomatico();
      fotoPrincipal.classList.add('hidden');
      zoomHint.classList.add('hidden');
      videoPrincipal.classList.remove('hidden');
      videoPrincipal.src = prod.videoURL;
      videoPrincipal.play().catch(() => {});
      Array.from(galeria.children).forEach(el => {
        el.className = el.className.replace(/border-\[#141413\] ring-2 ring-\[#141413\]\/15/g, 'border-[#E8E3DC]');
      });
      thumbVideo.className = thumbVideo.className.replace('border-[#E8E3DC]', 'border-[#141413] ring-2 ring-[#141413]/15');
    };
    galeria.appendChild(thumbVideo);
  }

  const fichaList = document.getElementById('fichaModalList');
  fichaList.innerHTML = '';
  if (prod.fichaTecnica && prod.fichaTecnica.length > 0) {
    prod.fichaTecnica.forEach(item => {
      const li = document.createElement('li');
      li.innerText = item;
      fichaList.appendChild(li);
    });
  } else {
    fichaList.innerHTML = `<li class="text-[#6B665E]">Sin especificaciones adicionales.</li>`;
  }

  const btnAgregar = document.getElementById('btnAgregarModal');
  btnAgregar.className = "flex-grow bg-[#141413] hover:bg-[#2B2A28] active:scale-[0.99] text-[#FAF8F5] font-medium py-3 px-4 rounded-xl transition-all flex items-center justify-center gap-2 cursor-pointer text-xs sm:text-sm tracking-wide";
  btnAgregar.innerHTML = prod.stockTotal <= 0
    ? `<i class="fa-solid fa-clock text-xs"></i> <span>Solicitar por Encargo</span>`
    : `<i class="fa-solid fa-bag-shopping text-xs"></i> <span>Agregar a la Bolsa</span>`;

  btnAgregar.onclick = () => {
    if (prod.tieneTallas && !tallaSeleccionadaActual) {
      mostrarToast("Por favor selecciona una opción o talla antes de agregar.", "Selecciona tu talla", true);
      document.getElementById('boxTallasModal')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    vibrar();
    agregarAlCarrito(prod.id, tallaSeleccionadaActual);
    cerrarDetalle();
  };

  actualizarBotonFavoritoModal();
  renderProductosRelacionados(prod);
  cambiarTab('desc');
  const modalEl = document.getElementById('modalDetalle');
  modalEl.classList.remove('hidden');
  const modalBody = document.getElementById('modalDetalleBody');
  if (modalBody) modalBody.scrollTop = 0;
  document.body.classList.add('overflow-hidden');
  iniciarPaseAutomatico();

  // Actualizar URL con ?id=SKU y habilitar botón "Atrás" del móvil
  if (pushHist) {
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('id', prod.id);
      history.pushState({ modal: 'detalle', id: prod.id }, '', url.toString());
      historialModalActivo = true;
    } catch (e) {}
  }
}

function renderProductosRelacionados(prodActual) {
  const seccion = document.getElementById('seccionRelacionados');
  const grid = document.getElementById('gridRelacionados');
  if (!seccion || !grid) return;

  const candidatos = productos
    .filter(p => p.id !== prodActual.id)
    .map(p => {
      let score = 0;
      if (p.categoria === prodActual.categoria) score += 3;
      if (prodActual.marca && p.marca && p.marca.toLowerCase() === prodActual.marca.toLowerCase()) score += 4;
      if (p.stockTotal > 0) score += 1;
      return { p, score };
    })
    .filter(x => x.score >= 3)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(x => x.p);

  if (candidatos.length === 0) {
    seccion.classList.add('hidden');
    grid.innerHTML = '';
    return;
  }

  seccion.classList.remove('hidden');
  grid.innerHTML = candidatos.map(r => `
    <button type="button" data-action="detalle" data-id="${escapeHTML(r.id)}" class="bg-white hover:border-[#141413] border border-[#E8E3DC] rounded-xl p-2 text-left transition-all cursor-pointer flex flex-col justify-between gap-1.5 group">
      <div class="h-24 rounded-lg bg-[#F2EFE9] flex items-center justify-center p-2 overflow-hidden">
        <img src="${escapeHTML(r.imagen || IMAGEN_RESPALDO)}" alt="${escapeHTML(r.nombre)}" loading="lazy" onerror="this.src='${IMAGEN_RESPALDO}'" class="product-photo max-w-full max-h-full object-contain group-hover:scale-105 transition-transform duration-200">
      </div>
      <div>
        <p class="text-[11px] font-medium text-[#141413] line-clamp-1">${escapeHTML(r.nombre)}</p>
        <p class="text-xs font-semibold text-[#B8532A]">$${r.precioUSD.toFixed(2)}</p>
      </div>
    </button>
  `).join('');
}

const TABLAS_TALLAS = {
  caballero: [
    { eu: '39', us: '6.5', cm: '24.5 cm' },
    { eu: '40', us: '7', cm: '25.0 cm' },
    { eu: '41', us: '8', cm: '26.0 cm' },
    { eu: '42', us: '8.5', cm: '26.5 cm' },
    { eu: '43', us: '9.5', cm: '27.5 cm' },
    { eu: '44', us: '10', cm: '28.0 cm' },
    { eu: '45', us: '11', cm: '29.0 cm' },
    { eu: '46', us: '12', cm: '30.0 cm' }
  ],
  dama: [
    { eu: '35', us: '5', cm: '22.0 cm' },
    { eu: '36', us: '5.5', cm: '22.5 cm' },
    { eu: '37', us: '6.5', cm: '23.5 cm' },
    { eu: '38', us: '7', cm: '24.0 cm' },
    { eu: '39', us: '8', cm: '25.0 cm' },
    { eu: '40', us: '8.5', cm: '25.5 cm' },
    { eu: '41', us: '9.5', cm: '26.5 cm' }
  ]
};

function toggleGuiaTallas(abrir) {
  const modal = document.getElementById('modalGuiaTallas');
  if (!modal) return;
  modal.classList.toggle('hidden', !abrir);
  if (abrir) cambiarTabGuiaTallas('caballero');
}

function cambiarTabGuiaTallas(genero) {
  const btnCab = document.getElementById('tabGuiaCaballero');
  const btnDama = document.getElementById('tabGuiaDama');
  const tabla = document.getElementById('tablaGuiaTallas');
  if (!tabla) return;

  if (btnCab && btnDama) {
    if (genero === 'caballero') {
      btnCab.className = "bg-[#141413] text-[#FAF8F5] py-1.5 rounded-full cursor-pointer transition-colors";
      btnDama.className = "text-[#6B665E] hover:text-[#141413] py-1.5 rounded-full cursor-pointer transition-colors";
    } else {
      btnDama.className = "bg-[#141413] text-[#FAF8F5] py-1.5 rounded-full cursor-pointer transition-colors";
      btnCab.className = "text-[#6B665E] hover:text-[#141413] py-1.5 rounded-full cursor-pointer transition-colors";
    }
  }

  const filas = TABLAS_TALLAS[genero] || TABLAS_TALLAS.caballero;
  tabla.innerHTML = `
    <table class="w-full text-center border-collapse">
      <thead class="bg-[#F2EFE9] text-[#6B665E] text-[11px] uppercase">
        <tr>
          <th class="py-2 px-3 border-b border-[#E8E3DC]">Talla EU / VE</th>
          <th class="py-2 px-3 border-b border-[#E8E3DC]">Talla US</th>
          <th class="py-2 px-3 border-b border-[#E8E3DC]">Largo del pie</th>
        </tr>
      </thead>
      <tbody class="divide-y divide-[#E8E3DC] text-[#141413]">
        ${filas.map(f => `
          <tr class="hover:bg-[#FAF8F5]">
            <td class="py-2 px-3 font-semibold text-[#B8532A]">${f.eu}</td>
            <td class="py-2 px-3">${f.us}</td>
            <td class="py-2 px-3 font-mono text-[#6B665E]">${f.cm}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

async function compartirProductoActual() {
  if (!productoModalActual) return;
  vibrar();
  const url = `${window.location.origin}/p/${encodeURIComponent(productoModalActual.id)}`;
  const texto = `Mira *${productoModalActual.nombre}* en Maviko por $${productoModalActual.precioUSD.toFixed(2)} USD (${formatearBs(productoModalActual.precioUSD)})`;

  if (navigator.share) {
    try {
      await navigator.share({
        title: `${productoModalActual.nombre} | Maviko`,
        text: texto,
        url
      });
      return;
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    mostrarToast("Enlace del producto copiado. ¡Compártelo por WhatsApp o Instagram!", "Enlace copiado", true);
  } catch (e) {
    mostrarToast(url, "Copia este enlace", true);
  }
}

function aplicarZoom(e) {
  const container = e.currentTarget;
  const img = container.querySelector('#fotoPrincipalModal');
  if (!img || img.classList.contains('hidden')) return;

  const rect = container.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * 100;
  const y = ((e.clientY - rect.top) / rect.height) * 100;

  img.style.transformOrigin = `${x}% ${y}%`;
  img.style.transform = "scale(2.1)";
}

function resetearZoom() {
  const img = document.querySelector('#fotoPrincipalModal');
  if (img) {
    img.style.transform = "scale(1)";
    img.style.transformOrigin = "center center";
  }
}

function cerrarDetallePorOverlay(e) {
  if (e.target.id === 'modalDetalle') cerrarDetalle();
}

function cerrarDetalle(desdePopState = false) {
  const modal = document.getElementById('modalDetalle');
  if (!modal || modal.classList.contains('hidden')) return;

  pausarPaseAutomatico();
  const video = document.getElementById('videoPrincipalModal');
  if (video) video.pause();
  modal.classList.add('hidden');
  document.body.classList.remove('overflow-hidden');
  resetearZoom();
  productoModalActual = null;

  if (!desdePopState && historialModalActivo) {
    historialModalActivo = false;
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('id');
      history.replaceState({}, '', url.toString());
    } catch (e) {}
  } else {
    historialModalActivo = false;
  }
}

function cambiarTab(tab) {
  const btnDesc = document.getElementById('tabDescBtn');
  const btnFicha = document.getElementById('tabFichaBtn');
  const boxDesc = document.getElementById('tabDescripcion');
  const boxFicha = document.getElementById('tabFicha');

  if (tab === 'desc') {
    boxDesc.classList.remove('hidden');
    boxFicha.classList.add('hidden');
    btnDesc.className = "tab-btn text-[#141413] border-b-2 border-[#B8532A] pb-2 cursor-pointer transition-colors";
    btnFicha.className = "tab-btn text-[#6B665E] hover:text-[#141413] pb-2 cursor-pointer transition-colors";
  } else {
    boxDesc.classList.add('hidden');
    boxFicha.classList.remove('hidden');
    btnFicha.className = "tab-btn text-[#141413] border-b-2 border-[#B8532A] pb-2 cursor-pointer transition-colors";
    btnDesc.className = "tab-btn text-[#6B665E] hover:text-[#141413] pb-2 cursor-pointer transition-colors";
  }
}

// ======================== CARRITO Y CHECKOUT ========================

function agregarAlCarritoAccionDirecta(id) {
  vibrar();
  const prod = productos.find(p => p.id === id);
  if (!prod) return;
  if (prod.tieneTallas) {
    abrirDetalleProducto(id);
  } else {
    agregarAlCarrito(id, "");
  }
}

function agregarAlCarrito(id, talla = "") {
  const prod = productos.find(p => p.id === id);
  if (!prod) return;
  if (!prod.id || !Number.isFinite(Number(prod.precioUSD)) || Number(prod.precioUSD) <= 0) {
    mostrarToast('Este producto no tiene un precio válido configurado. Consúltanos por WhatsApp.', 'Producto no disponible', true);
    return;
  }
  const claveCarrito = `${id}-${talla}`;
  const existe = carrito.find(item => item.clave === claveCarrito);

  const limiteStock = prod.tieneTallas ? (prod.mapaTallas[talla] || 0) : prod.stockTotal;
  const modalidadInicial = limiteStock <= 0 ? 'Encargo' : 'Inmediata';

  if (existe) {
    if (existe.modalidad === 'Inmediata' && existe.cantidad + 1 > limiteStock) {
      mostrarToast(`Solo quedan ${limiteStock} und. en stock inmediato. Puedes cambiarlo a "Por Encargo" en tu bolsa.`, 'Stock limitado', true);
      return;
    }
    existe.cantidad++;
  } else {
    carrito.push({
      ...prod,
      clave: claveCarrito,
      tallaSeleccionada: talla,
      cantidad: 1,
      modalidad: modalidadInicial
    });
  }

  pendingOrderRequestId = null;

  trackEvent('add_to_cart', {
    currency: 'USD',
    value: prod.precioUSD,
    items: [{ item_id: prod.id, item_name: prod.nombre, price: prod.precioUSD, quantity: 1 }]
  });

  guardarCarritoEnStorage();
  actualizarCarritoUI();

  const textoTalla = talla ? ` (${talla})` : '';
  mostrarToast(`${prod.nombre}${textoTalla}`);
}

function agregarEncargoExternoAlCarrito() {
  const nombre = document.getElementById('extNombreProd').value.trim();
  const detalle = document.getElementById('extTallaColor').value.trim();
  if (!nombre) {
    mostrarToast('Escribe el nombre o descripción del artículo que deseas encargar.', 'Dato requerido', true);
    document.getElementById('extNombreProd')?.focus();
    return;
  }
  const idExt = `EXT-${Date.now().toString().slice(-6)}`;
  carrito.push({
    id: idExt,
    clave: idExt,
    nombre: `${nombre} (Por cotizar)`,
    precioUSD: 0,
    imagen: IMAGEN_RESPALDO,
    tallaSeleccionada: detalle,
    cantidad: 1,
    modalidad: 'Encargo',
    esExterno: true
  });
  pendingOrderRequestId = null;
  document.getElementById('extNombreProd').value = '';
  document.getElementById('extTallaColor').value = '';
  toggleEncargoExterno(false);
  guardarCarritoEnStorage();
  actualizarCarritoUI();
  mostrarToast("Artículo especial añadido a tu lista de encargo", "Encargo Agregado", true);
}

function cambiarModalidadItem(clave, nuevaModalidad) {
  const item = carrito.find(i => i.clave === clave);
  if (!item) return;

  if (item.esExterno && nuevaModalidad !== 'Encargo') {
    mostrarToast('Los encargos especiales solo están disponibles bajo modalidad "Por Encargo".', 'Solo por encargo', true);
    actualizarCarritoUI();
    return;
  }

  if (nuevaModalidad === 'Inmediata') {
    const prod = productos.find(p => p.id === item.id);
    const limiteStock = prod ? (item.tallaSeleccionada ? (prod.mapaTallas[item.tallaSeleccionada] || 0) : prod.stockTotal) : 0;
    if (limiteStock < item.cantidad) {
      mostrarToast(
        limiteStock <= 0
          ? 'Este artículo no tiene stock inmediato; debe solicitarse "Por Encargo".'
          : `Solo hay ${limiteStock} und. disponibles para entrega inmediata.`,
        'Stock insuficiente',
        true
      );
      actualizarCarritoUI();
      return;
    }
  }

  item.modalidad = nuevaModalidad;
  pendingOrderRequestId = null;
  guardarCarritoEnStorage();
  actualizarCarritoUI();
}

function cambiarCantidad(clave, delta) {
  vibrar();
  const item = carrito.find(i => i.clave === clave);
  if (item) {
    const prod = productos.find(p => p.id === item.id);
    const limiteStock = prod ? (item.tallaSeleccionada ? (prod.mapaTallas[item.tallaSeleccionada] || 0) : prod.stockTotal) : 99;

    if (delta > 0 && item.modalidad === 'Inmediata' && item.cantidad + 1 > limiteStock) {
      mostrarToast(`Límite disponible en entrega inmediata: ${limiteStock} und.`, 'Stock máximo', true);
      return;
    }

    item.cantidad += delta;
    if (item.cantidad <= 0) {
      carrito = carrito.filter(i => i.clave !== clave);
    }
    pendingOrderRequestId = null;
  }
  guardarCarritoEnStorage();
  actualizarCarritoUI();
}

function eliminarItemCarrito(clave) {
  vibrar();
  carrito = carrito.filter(i => i.clave !== clave);
  pendingOrderRequestId = null;
  guardarCarritoEnStorage();
  actualizarCarritoUI();
}

function solicitarVaciarCarrito() {
  if (carrito.length === 0) return;
  document.getElementById('confirmVaciarBar')?.classList.remove('hidden');
}

function cancelarVaciarCarrito() {
  document.getElementById('confirmVaciarBar')?.classList.add('hidden');
}

function confirmarVaciarCarrito() {
  document.getElementById('confirmVaciarBar')?.classList.add('hidden');
  carrito = [];
  cuponAplicado = null;
  pendingOrderRequestId = null;
  const msgCupon = document.getElementById('mensajeCuponEstado');
  if (msgCupon) msgCupon.classList.add('hidden');
  guardarCarritoEnStorage();
  actualizarCarritoUI();
  mostrarToast('Tu bolsa fue vaciada.', 'Bolsa vacía', true);
}

function vaciarCarrito() {
  solicitarVaciarCarrito();
}

function actualizarCostoEnvio() {
  const select = document.getElementById('empresaEnvio');
  const selectedOption = select.options[select.selectedIndex];
  const costo = parseFloat(selectedOption.getAttribute('data-costo')) || 0;
  costoEnvioAdicional = costo;

  const textoCosto = document.getElementById('costoEnvioText');
  if (costo > 0) {
    textoCosto.innerText = `+$${costo.toFixed(2)}`;
  } else if (select.value === 'Retiro en Tienda') {
    textoCosto.innerText = "Gratis";
  } else {
    textoCosto.innerText = "Cobro en destino";
  }

  actualizarCarritoUI();
}

function actualizarCarritoUI() {
  const count = carrito.reduce((acc, i) => acc + i.cantidad, 0);
  const cartCountEl = document.getElementById('cartCount');
  if (cartCountEl) cartCountEl.innerText = count;

  const listContainer = document.getElementById('cartItemsList');
  if (!listContainer) return;
  listContainer.innerHTML = '';

  const checkoutFooter = document.getElementById('cartCheckoutFooter');
  const boxMetaEnvio = document.getElementById('boxMetaEnvio');
  if (checkoutFooter) checkoutFooter.classList.toggle('hidden', carrito.length === 0);
  if (boxMetaEnvio) boxMetaEnvio.classList.toggle('hidden', carrito.length === 0);
  if (carrito.length === 0) {
    document.getElementById('bannerCarritoPendiente')?.classList.add('hidden');
  }

  if (carrito.length === 0) {
    listContainer.innerHTML = `
      <div class="text-center py-20 px-4 text-[#6B665E] space-y-3">
        <div class="w-14 h-14 mx-auto rounded-full bg-white border border-[#E8E3DC] flex items-center justify-center text-[#B8532A]">
          <i class="fa-solid fa-bag-shopping text-xl"></i>
        </div>
        <div class="space-y-1">
          <p class="font-editorial text-lg text-[#141413]">Tu bolsa está vacía</p>
          <p class="text-xs text-[#6B665E]">Explora nuestra selección 100% original y agrega tus favoritos.</p>
        </div>
        <button type="button" onclick="toggleCarrito(false)" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] text-xs font-medium px-5 py-2.5 rounded-full cursor-pointer transition-colors">
          Explorar colección
        </button>
      </div>
    `;
  } else {
    carrito.forEach(i => {
      const safeClave = escapeHTML(i.clave);
      const safeNombre = escapeHTML(i.nombre);
      const safeImg = escapeHTML(i.imagen || IMAGEN_RESPALDO);
      const textoTalla = i.tallaSeleccionada
        ? `<span class="bg-[#F2EFE9] text-[#B8532A] text-[10px] font-semibold px-1.5 py-0.5 rounded ml-1 border border-[#E8E3DC]">${escapeHTML(i.tallaSeleccionada)}</span>`
        : '';

      const itemEl = document.createElement('div');
      itemEl.className = "py-3.5 flex items-center justify-between gap-3";
      itemEl.innerHTML = `
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-16 h-16 bg-[#F2EFE9] rounded-xl border border-[#E8E3DC] flex items-center justify-center p-1.5 shrink-0">
            <img src="${safeImg}" onerror="this.src='${IMAGEN_RESPALDO}'" class="product-photo max-w-full max-h-full object-contain">
          </div>
          <div class="space-y-1 min-w-0">
            <h4 class="font-medium text-xs text-[#141413] leading-snug">${safeNombre} ${textoTalla}</h4>
            <p class="text-xs text-[#141413] font-semibold">${i.esExterno ? 'Cotización WhatsApp' : '$' + (i.precioUSD * i.cantidad).toFixed(2)}</p>
            <select data-action="modalidad" data-clave="${safeClave}" class="bg-white border border-[#E8E3DC] rounded-lg px-2 py-0.5 text-[10px] font-medium ${i.modalidad === 'Encargo' ? 'text-[#B8532A]' : 'text-[#141413]'}">
              <option value="Inmediata" ${i.modalidad === 'Inmediata' ? 'selected' : ''}>Entrega Inmediata</option>
              <option value="Encargo" ${i.modalidad === 'Encargo' ? 'selected' : ''}>Por Encargo</option>
            </select>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" data-action="menos" data-clave="${safeClave}" class="w-6 h-6 bg-white border border-[#E8E3DC] rounded-full text-[#141413] font-semibold text-xs cursor-pointer hover:border-[#141413] flex items-center justify-center">-</button>
          <span class="text-xs font-semibold w-4 text-center text-[#141413]">${i.cantidad}</span>
          <button type="button" data-action="mas" data-clave="${safeClave}" class="w-6 h-6 bg-white border border-[#E8E3DC] rounded-full text-[#141413] font-semibold text-xs cursor-pointer hover:border-[#141413] flex items-center justify-center">+</button>
          <button type="button" data-action="eliminar" data-clave="${safeClave}" class="w-6 h-6 text-[#6B665E] hover:text-[#B8532A] text-xs cursor-pointer flex items-center justify-center ml-1" title="Eliminar">
            <i class="fa-solid fa-trash-can pointer-events-none"></i>
          </button>
        </div>
      `;
      listContainer.appendChild(itemEl);
    });
  }

  const subtotalUSD = carrito.reduce((acc, i) => acc + (i.precioUSD * i.cantidad), 0);

  let descuentoUSD = 0;
  const filaCupon = document.getElementById('filaDescuentoCupon');
  const msgCupon = document.getElementById('mensajeCuponEstado');
  if (cuponAplicado && subtotalUSD > 0) {
    if (subtotalUSD >= cuponAplicado.minCompraUSD) {
      descuentoUSD = cuponAplicado.descuentoUSD;
      filaCupon.classList.remove('hidden');
      document.getElementById('montoDescuentoCupon').innerText = descuentoUSD.toFixed(2);
      msgCupon.className = "text-[11px] font-medium text-[#141413]";
      msgCupon.innerText = `✓ Cupón ${cuponAplicado.codigo} aplicado (-$${descuentoUSD} USD).`;
      msgCupon.classList.remove('hidden');
    } else {
      filaCupon.classList.add('hidden');
      msgCupon.className = "text-[11px] font-medium text-[#B8532A]";
      msgCupon.innerText = `El cupón ${cuponAplicado.codigo} requiere una compra mínima de $${cuponAplicado.minCompraUSD} USD.`;
      msgCupon.classList.remove('hidden');
    }
  } else {
    filaCupon.classList.add('hidden');
  }

  const totalUSD = Math.max(0, subtotalUSD - descuentoUSD) + (subtotalUSD > 0 ? costoEnvioAdicional : 0);
  const totalBS = tasaBCV > 0
    ? (totalUSD * tasaBCV).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '0,00';

  const itemsEncargo = carrito.filter(i => i.modalidad === 'Encargo');
  const boxEncargo = document.getElementById('boxOpcionesEncargo');
  if (itemsEncargo.length > 0) {
    boxEncargo.classList.remove('hidden');
    const totalEncargoUSD = itemsEncargo.reduce((acc, i) => acc + (i.precioUSD * i.cantidad), 0);
    const plan = document.getElementById('planPagoEncargo').value;
    const resumenEl = document.getElementById('resumenCuotasEncargo');
    if (plan.includes('2 Partes')) {
      const abono = (totalEncargoUSD * 0.5).toFixed(2);
      resumenEl.innerText = `Abono Inicial (50%): $${abono} USD | Saldo al llegar (50%): $${abono} USD`;
    } else {
      resumenEl.innerText = `Pago Único Total Encargo: $${totalEncargoUSD.toFixed(2)} USD`;
    }
  } else {
    boxEncargo.classList.add('hidden');
  }

  const barraMeta = document.getElementById('barraMetaEnvio');
  const textoMeta = document.getElementById('textoMetaEnvio');
  if (barraMeta && textoMeta) {
    const porcentaje = Math.min(100, (subtotalUSD / META_ENVIO_USD) * 100);
    barraMeta.style.width = `${porcentaje}%`;
    if (subtotalUSD >= META_ENVIO_USD) {
      barraMeta.className = "bg-[#141413] h-full transition-all duration-300";
      textoMeta.innerHTML = `<strong class="text-[#141413]">Despacho prioritario y embalaje blindado desbloqueado.</strong>`;
    } else {
      barraMeta.className = "bg-[#B8532A] h-full transition-all duration-300";
      const faltante = (META_ENVIO_USD - subtotalUSD).toFixed(2);
      textoMeta.innerHTML = `Te faltan <strong class="text-[#B8532A]">$${faltante}</strong> para despacho prioritario sin costo de embalaje`;
    }
  }

  document.getElementById('subtotalUSD').innerText = subtotalUSD.toFixed(2);
  document.getElementById('totalUSD').innerText = totalUSD.toFixed(2);
  document.getElementById('totalBS').innerText = totalBS;

  // Actualizar barra inferior flotante del carrito en móvil y posición del botón WhatsApp
  const barraMovil = document.getElementById('barraCarritoMovil');
  const movilCount = document.getElementById('movilCartCount');
  const movilSub = document.getElementById('movilCartSub');
  const btnWa = document.getElementById('floatingWhatsApp');

  if (barraMovil) {
    if (count > 0) {
      barraMovil.classList.remove('hidden');
      if (movilCount) movilCount.innerText = count;
      if (movilSub) movilSub.innerText = `$${totalUSD.toFixed(2)} USD${tasaBCV > 0 ? ' · ' + totalBS + ' Bs.' : ''}`;
      if (btnWa) {
        btnWa.classList.remove('bottom-6');
        btnWa.classList.add('bottom-20', 'sm:bottom-6');
      }
    } else {
      barraMovil.classList.add('hidden');
      if (btnWa) {
        btnWa.classList.remove('bottom-20', 'sm:bottom-6');
        btnWa.classList.add('bottom-6');
      }
    }
  }
}

async function cargarMetodosPago(context = 'info') {
  if (paymentMethodsCache[context]) return paymentMethodsCache[context];
  try {
    const resp = await fetch(`${API_ENDPOINTS.PAYMENT_METHODS}?context=${encodeURIComponent(context)}`, {
      cache: 'no-store'
    });
    const payload = await resp.json();
    if (resp.ok && payload.ok && payload.data) {
      paymentMethodsCache[context] = payload.data;
      return payload.data;
    }
  } catch (e) {}
  return null;
}

async function mostrarDatosPago() {
  const metodo = document.getElementById('metodoPago')?.value || 'Pago Móvil';
  const box = document.getElementById('infoPagoBox');
  const campoRef = document.getElementById('campoReferencia');
  if (!box || !campoRef) return;

  if (metodo === 'Efectivo / Divisas') {
    campoRef.classList.add('hidden');
    box.innerHTML = `
      <p class="font-semibold text-[#B8532A] mb-0.5">Efectivo contra entrega:</p>
      <p class="text-[#6B665E]">Pagas en divisas/efectivo al momento de la entrega acordada.</p>
    `;
    return;
  }

  campoRef.classList.remove('hidden');
  box.innerHTML = `<p class="text-[#6B665E]"><i class="fa-solid fa-spinner fa-spin text-[#B8532A] mr-1"></i> Cargando instrucciones de pago...</p>`;

  const cfg = await cargarMetodosPago('checkout');
  if (metodo === 'Pago Móvil') {
    const pm = cfg?.pagoMovil;
    if (pm && pm.disponible) {
      box.innerHTML = `
        <div class="flex justify-between items-center mb-1">
          <p class="font-semibold text-[#B8532A]">Datos para Pago Móvil:</p>
          <button type="button" onclick="copiarDatosPagoMovil(this)" class="bg-white hover:border-[#141413] text-[#141413] px-2.5 py-0.5 rounded-full text-[10px] font-medium border border-[#E8E3DC] transition-all flex items-center gap-1 cursor-pointer">
            <i class="fa-regular fa-copy text-[#B8532A]"></i> <span>Copiar</span>
          </button>
        </div>
        <p class="text-[#6B665E]"><strong class="text-[#141413]">Banco:</strong> ${escapeHTML(pm.banco)} | <strong class="text-[#141413]">CI:</strong> ${escapeHTML(pm.cedula)} | <strong class="text-[#141413]">Tel:</strong> ${escapeHTML(pm.telefono)}</p>
        <p class="text-[10px] text-[#6B665E] pt-1">Confirma disponibilidad antes de transferir. El pago se valida manualmente por administración.</p>
      `;
    } else {
      box.innerHTML = `
        <p class="font-semibold text-[#B8532A] mb-0.5">Pago Móvil:</p>
        <p class="text-[#6B665E]">${escapeHTML(pm?.mensaje || 'Recibirás los datos de Pago Móvil por WhatsApp al enviar tu solicitud.')}</p>
      `;
    }
  } else if (metodo === 'Zelle') {
    const zl = cfg?.zelle;
    if (zl && zl.disponible) {
      box.innerHTML = `
        <p class="font-semibold text-[#B8532A] mb-0.5">Datos para Zelle:</p>
        <p class="text-[#6B665E]"><strong class="text-[#141413]">Correo:</strong> ${escapeHTML(zl.correo)} | <strong class="text-[#141413]">Titular:</strong> ${escapeHTML(zl.titular)}</p>
        <p class="text-[10px] text-[#6B665E] pt-1">El pago se confirma únicamente tras verificación bancaria del equipo MAVIKO.</p>
      `;
    } else {
      box.innerHTML = `
        <p class="font-semibold text-[#B8532A] mb-0.5">Zelle:</p>
        <p class="text-[#6B665E]">${escapeHTML(zl?.mensaje || 'Solicita los datos de Zelle por WhatsApp al enviar tu pedido.')}</p>
      `;
    }
  }
}

function toggleCarrito(forceOpen = false, desdePopState = false) {
  const drawer = document.getElementById('cartDrawer');
  const overlay = document.getElementById('cartOverlay');
  if (!drawer || !overlay) return;

  const estaCerrado = drawer.classList.contains('translate-x-full');
  const abrir = forceOpen ? true : estaCerrado;

  if (abrir) {
    drawer.classList.remove('translate-x-full');
    overlay.classList.remove('hidden');
    document.body.classList.add('overflow-hidden');
    setTimeout(() => overlay.classList.remove('opacity-0'), 10);
    mostrarDatosPago();
    if (!historialCarritoActivo) {
      try {
        history.pushState({ modal: 'carrito' }, '');
        historialCarritoActivo = true;
      } catch (e) {}
    }
  } else {
    drawer.classList.add('translate-x-full');
    overlay.classList.add('opacity-0');
    document.body.classList.remove('overflow-hidden');
    setTimeout(() => overlay.classList.add('hidden'), 300);
    cancelarVaciarCarrito();
    if (desdePopState) historialCarritoActivo = false;
    if (carrito.length > 0) enviarLeadAbandonadoSiAplica();
  }
}

function cerrarConfirmacionPedido() {
  document.getElementById('modalConfirmacionPedido')?.classList.add('hidden');
}

function mostrarModalConfirmacionPedido(orderData, cliente, telefono, agencia, direccion, metodo, ref, planEncargo, fechaEncargo) {
  const modal = document.getElementById('modalConfirmacionPedido');
  const detalle = document.getElementById('detalleConfirmacionPedido');
  const btnWa = document.getElementById('btnAbrirWhatsAppConfirmado');
  if (!modal || !detalle || !btnWa) return;

  const totals = orderData.totals || {};
  const items = Array.isArray(orderData.items) ? orderData.items : [];
  const totalUSD = Number(totals.totalUSD || 0);
  const totalBSNum = Number(totals.totalBS || 0);
  const tasaSegura = Number(totals.tasaBCV || 0);
  const totalBSFmt = totalBSNum > 0
    ? totalBSNum.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : 'Consultar';
  const waNum = orderData.whatsappNumber || NUMERO_WHATSAPP;

  detalle.innerHTML = `
    <div class="flex items-center justify-between gap-2 pb-2 border-b border-[#E8E3DC]">
      <span class="text-[#6B665E]">Código oficial:</span>
      <span class="font-mono font-semibold text-[#141413] text-[11px] break-all">${escapeHTML(orderData.codigo_pedido)}</span>
    </div>
    <div class="flex items-center justify-between gap-2">
      <span class="text-[#6B665E]">Estado actual:</span>
      <span class="bg-[#F2EFE9] text-[#B8532A] font-semibold px-2.5 py-0.5 rounded-full border border-[#E8E3DC]">${escapeHTML(orderData.estado)}</span>
    </div>
    <div class="flex items-center justify-between gap-2">
      <span class="text-[#6B665E]">Total verificado USD:</span>
      <strong class="text-[#141413] text-sm">$${totalUSD.toFixed(2)}</strong>
    </div>
    ${tasaSegura > 0 ? `
      <div class="flex items-center justify-between gap-2">
        <span class="text-[#6B665E]">Total Bs. (BCV ${tasaSegura.toFixed(2)}):</span>
        <span class="text-[#141413] font-medium">${escapeHTML(totalBSFmt)} Bs.</span>
      </div>
    ` : ''}
    ${totals.descuentoUSD > 0 ? `
      <div class="flex items-center justify-between gap-2 text-[#B8532A]">
        <span>Cupón (${escapeHTML(totals.cuponCodigo)}):</span>
        <span>-$${Number(totals.descuentoUSD).toFixed(2)}</span>
      </div>
    ` : ''}
    <p class="text-[10px] text-[#6B665E] pt-2 border-t border-[#E8E3DC]">
      Tus puntos de MAVIKO Club se acreditarán automáticamente cuando administración confirme tu pago.
    </p>
  `;

  // Construir mensaje limpio de WhatsApp sin exponer datos innecesarios
  let mensaje = `*¡Hola Maviko! Envié esta solicitud de pedido:*\n\n`;
  mensaje += `🔖 *Código:* ${orderData.codigo_pedido}\n`;
  mensaje += `📌 *Estado:* ${orderData.estado}\n`;
  mensaje += `👤 *Cliente:* ${cliente}\n`;
  mensaje += `🚚 *Entrega:* ${agencia}\n`;
  if (direccion) mensaje += `📍 *Destino:* ${direccion}\n`;
  mensaje += `💳 *Método de pago:* ${metodo}\n`;
  if (ref) mensaje += `🔢 *Referencia reportada:* ${ref}\n`;

  const tieneEncargo = items.some(i => i.modalidad === 'Encargo');
  if (tieneEncargo) {
    mensaje += `📦 *Plan Encargo:* ${planEncargo}${fechaEncargo ? ' · Fecha: ' + fechaEncargo : ''}\n`;
  }

  mensaje += `\n📦 *Artículos:*\n`;
  items.forEach(i => {
    const etiquetaMod = i.modalidad === 'Encargo' ? ' (Encargo)' : '';
    const precioTxt = i.esExterno ? 'Por cotizar' : `$${Number(i.subtotalUSD || 0).toFixed(2)}`;
    mensaje += `• ${i.nombre}${i.talla ? ' (' + i.talla + ')' : ''}${etiquetaMod} [x${i.cantidad}] - ${precioTxt}\n`;
  });

  if (totals.descuentoUSD > 0) mensaje += `\n🎟️ *Cupón (${totals.cuponCodigo}):* -$${Number(totals.descuentoUSD).toFixed(2)}`;
  if (totals.envioUSD > 0) mensaje += `\n🚚 *Envío:* +$${Number(totals.envioUSD).toFixed(2)}`;
  mensaje += `\n💵 *Total USD:* $${totalUSD.toFixed(2)}`;
  if (tasaSegura > 0) {
    mensaje += `\n🇻🇪 *Total Bs. (Tasa BCV ${tasaSegura.toFixed(2)}):* ${totalBSFmt} Bs.\n\n`;
  } else {
    mensaje += `\n\n`;
  }
  mensaje += `⚠️ *Quedo atento para confirmar disponibilidad y validación de pago.*`;

  btnWa.href = `https://wa.me/${waNum}?text=${encodeURIComponent(mensaje)}`;
  modal.classList.remove('hidden');
}

async function enviarPedidoWhatsApp() {
  if (enviandoPedido) return;
  if (!carrito.length) {
    mostrarToast('Agrega al menos un producto antes de enviar tu solicitud.', 'Tu bolsa está vacía', true);
    return;
  }

  const cliente = document.getElementById('nombreCliente').value.trim();
  const telefono = document.getElementById('telefonoCliente').value.trim();
  const metodo = document.getElementById('metodoPago').value;
  const ref = document.getElementById('referenciaPago')?.value.trim() || "";
  const agencia = document.getElementById('empresaEnvio').value;
  const direccion = document.getElementById('direccionEnvio').value.trim();
  const fechaEncargo = document.getElementById('fechaEncargo')?.value || '';
  const planEncargo = document.getElementById('planPagoEncargo')?.value || '2 Partes (50% Abono / 50% Entrega)';

  if (!cliente || cliente.length < 2) {
    mostrarToast('Completa tu Nombre y Apellido para enviar la solicitud.', 'Datos requeridos', true);
    document.getElementById('nombreCliente')?.focus();
    return;
  }
  if (!telefono || telefono.replace(/\D/g, '').length < 10) {
    mostrarToast('Ingresa un número de WhatsApp válido (Ej: 04121234567).', 'WhatsApp requerido', true);
    document.getElementById('telefonoCliente')?.focus();
    return;
  }
  if (agencia !== 'Retiro en Tienda' && direccion.length < 3) {
    mostrarToast('Indica tu ciudad, estado o agencia de entrega.', 'Destino requerido', true);
    document.getElementById('direccionEnvio')?.focus();
    return;
  }

  // Bloqueo anti-doble clic + llave de idempotencia reutilizada si hay reintento de red
  enviandoPedido = true;
  if (!pendingOrderRequestId) {
    pendingOrderRequestId = generarRequestId();
  }

  const btnEnviar = document.getElementById('btnEnviarPedido');
  const textoOrigBtn = btnEnviar ? btnEnviar.innerHTML : '';
  if (btnEnviar) {
    btnEnviar.disabled = true;
    btnEnviar.innerHTML = `<i class="fa-solid fa-spinner fa-spin text-xs"></i> <span>Registrando solicitud...</span>`;
  }

  clearTimeout(timerAbandonoLead);
  ultimoLeadEnviadoFirma = "";
  guardarDatosCliente();
  actualizarUIHeaderCuenta();

  try {
    const resp = await fetch(API_ENDPOINTS.ORDERS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        action: 'create',
        request_id: pendingOrderRequestId,
        cliente,
        telefono,
        metodo_pago: metodo,
        referencia: ref,
        agencia_envio: agencia,
        direccion,
        fecha_encargo: fechaEncargo,
        plan_encargo: planEncargo,
        cupon: cuponAplicado ? cuponAplicado.codigo : '',
        items: carrito.map(i => ({
          id: i.id,
          nombre: i.esExterno ? i.nombre : undefined,
          cantidad: i.cantidad,
          modalidad: i.esExterno ? 'Encargo' : i.modalidad,
          tallaSeleccionada: i.tallaSeleccionada || '',
          esExterno: Boolean(i.esExterno)
        }))
      })
    });

    const payload = await resp.json();

    if (!resp.ok || !payload.ok || !payload.data?.codigo_pedido) {
      // En errores 4xx (validación, stock insuficiente, cupón inválido o conflicto) regenerar request_id
      // para evitar 409 Conflict si el cliente corrige sus datos; conservarlo solo en 5xx para recuperación.
      if (resp.status >= 400 && resp.status < 500) {
        pendingOrderRequestId = null;
      }
      mostrarToast(
        payload?.message || 'No pudimos registrar tu solicitud. Revisa los datos e intenta nuevamente.',
        'Solicitud no completada',
        true
      );
      return;
    }

    const orderData = payload.data;
    const orderItemsTrack = carrito.map((it) => ({
      item_id: it.id,
      item_name: it.nombre,
      price: Number(it.precioUSD || 0),
      quantity: Number(it.cantidad || 1)
    }));
    const orderValueUsd = Number(orderData.totals?.totalUSD || 0);
    trackEvent('begin_checkout', { currency: 'USD', value: orderValueUsd, items: orderItemsTrack });
    trackEvent('purchase', {
      transaction_id: orderData.codigo_pedido,
      currency: 'USD',
      value: orderValueUsd,
      items: orderItemsTrack
    });

    // SOLO tras confirmación real del servidor limpiamos la bolsa y mostramos el recibo
    vibrar();
    carrito = [];
    cuponAplicado = null;
    pendingOrderRequestId = null;
    const refInput = document.getElementById('referenciaPago');
    if (refInput) refInput.value = '';
    const cupInput = document.getElementById('inputCodigoCupon');
    if (cupInput) cupInput.value = '';
    document.getElementById('mensajeCuponEstado')?.classList.add('hidden');
    guardarCarritoEnStorage();
    actualizarCarritoUI();
    toggleCarrito(false);

    mostrarModalConfirmacionPedido(
      orderData,
      cliente,
      telefono,
      agencia,
      direccion,
      metodo,
      ref,
      planEncargo,
      fechaEncargo
    );
  } catch (err) {
    mostrarToast(
      'Error de conexión al registrar tu pedido. Tu bolsa sigue intacta; intenta de nuevo en unos segundos.',
      'Sin conexión',
      true
    );
  } finally {
    enviandoPedido = false;
    if (btnEnviar) {
      btnEnviar.disabled = false;
      btnEnviar.innerHTML = textoOrigBtn;
    }
  }
}

// ======================== MI CUENTA (AUTENTICACIÓN OTP EN SERVIDOR), PUNTOS Y CLUB VIP ========================

function normalizarTelefonoConsulta(tel) {
  const soloDigitos = String(tel || '').replace(/\D/g, '');
  const sinPais = soloDigitos.length >= 12 && soloDigitos.startsWith('58') ? soloDigitos.slice(2) : soloDigitos;
  return sinPais.replace(/^0+/, '') || soloDigitos;
}

function actualizarUIHeaderCuenta() {
  const label = document.getElementById('labelMiCuentaTop');
  if (!label) return;
  const datos = leerJSONStorage(STORAGE_KEYS.CLIENTE, null);
  const primerNombre = (datos?.nombre || '').trim().split(/\s+/)[0];
  if (sesionVerificada && primerNombre) {
    label.innerHTML = `<span class="hidden sm:inline">Hola, ${escapeHTML(primerNombre)}</span><span class="sm:hidden">Mi Cuenta</span>`;
  } else {
    label.innerHTML = `<span class="hidden sm:inline">Mi Cuenta · Pedidos</span><span class="sm:hidden">Mi Cuenta</span>`;
  }
}

function sincronizarVistaPerfilCuenta() {
  const datos = leerJSONStorage(STORAGE_KEYS.CLIENTE, {}) || {};
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && val !== undefined) el.value = val || '';
  };
  setVal('perfilNombre', datos.nombre);
  setVal('perfilTelefono', telefonoSesionVerificada || datos.telefono);
  setVal('perfilDireccion', datos.direccion);
  if (datos.agencia) setVal('perfilAgencia', datos.agencia);
  if (datos.metodoPago) setVal('perfilMetodoPago', datos.metodoPago);

  const nombreEl = document.getElementById('nombreCuentaActiva');
  const telEl = document.getElementById('telefonoCuentaActiva');
  const avatarEl = document.getElementById('avatarCuentaInicial');
  const nombreMostrado = (datos.nombre || '').trim() || 'Cliente Maviko';
  if (nombreEl) nombreEl.textContent = nombreMostrado;
  if (telEl) telEl.textContent = telefonoSesionVerificada || datos.telefono || '';
  if (avatarEl) avatarEl.textContent = nombreMostrado.charAt(0).toUpperCase() || 'M';
}

function guardarPerfilCuenta() {
  vibrar();
  const nombre = (document.getElementById('perfilNombre')?.value || '').trim();
  const telefono = (document.getElementById('perfilTelefono')?.value || '').trim();
  const agencia = document.getElementById('perfilAgencia')?.value || 'MRW (Cobro en Destino)';
  const metodoPago = document.getElementById('perfilMetodoPago')?.value || 'Pago Móvil';
  const direccion = (document.getElementById('perfilDireccion')?.value || '').trim();

  if (!telefono) {
    mostrarToast('Ingresa tu número de WhatsApp para guardar tus preferencias.', 'WhatsApp requerido', true);
    return;
  }

  try {
    localStorage.setItem(STORAGE_KEYS.CLIENTE, JSON.stringify({
      nombre,
      telefono,
      agencia,
      metodoPago,
      direccion,
      savedAt: Date.now()
    }));
  } catch (e) {}

  cargarDatosClienteGuardados();
  actualizarUIHeaderCuenta();
  sincronizarVistaPerfilCuenta();
  mostrarToast('Tus preferencias locales quedaron guardadas por 7 días.', 'Perfil actualizado', true);
}

async function cerrarSesionCuenta() {
  vibrar();
  try {
    await fetch(API_ENDPOINTS.ACCOUNT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'logout' })
    });
  } catch (e) {}

  sesionVerificada = false;
  telefonoSesionVerificada = '';
  cuponAplicado = null;

  // Eliminar TODOS los datos personales locales al cerrar sesión (Sección 2.4)
  try {
    localStorage.removeItem(STORAGE_KEYS.CLIENTE);
    localStorage.removeItem('maviko_pedidos_local_v1');
    sessionStorage.removeItem('maviko_cupones_verificados');
  } catch (e) {}

  ['inputTelefonoConsulta', 'inputEmailConsulta', 'inputCodigoOTP', 'nombreCliente', 'telefonoCliente', 'direccionEnvio', 'referenciaPago', 'perfilNombre', 'perfilTelefono', 'perfilDireccion'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });

  reiniciarPasoOTP();
  cambiarTabCuenta('pedidos');
  document.getElementById('cuentaEstadoPanel')?.classList.add('hidden');
  document.getElementById('cuentaEstadoAcceso')?.classList.remove('hidden');
  const pedidosBox = document.getElementById('resultadoPedidosLista');
  const clubBox = document.getElementById('resultadoPedidosCliente');
  if (pedidosBox) pedidosBox.innerHTML = '';
  if (clubBox) clubBox.innerHTML = '';
  actualizarUIHeaderCuenta();
  mostrarToast('Sesión cerrada y datos personales borrados de este dispositivo.', 'Sesión cerrada', true);
}

function reiniciarPasoOTP() {
  document.getElementById('cuentaPasoSolicitarOTP')?.classList.remove('hidden');
  document.getElementById('cuentaPasoVerificarOTP')?.classList.add('hidden');
  document.getElementById('errorAccesoCuenta')?.classList.add('hidden');
  const otpInput = document.getElementById('inputCodigoOTP');
  if (otpInput) otpInput.value = '';
}

async function solicitarCodigoOTP() {
  const tel = (document.getElementById('inputTelefonoConsulta')?.value || '').trim();
  const email = (document.getElementById('inputEmailConsulta')?.value || '').trim();
  const errEl = document.getElementById('errorAccesoCuenta');
  const btn = document.getElementById('btnSolicitarOTP');

  if (!tel || tel.replace(/\D/g, '').length < 10) {
    if (errEl) {
      errEl.textContent = 'Ingresa un número de WhatsApp válido (Ej: 04121234567).';
      errEl.classList.remove('hidden');
    }
    return;
  }

  if (errEl) errEl.classList.add('hidden');
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Enviando código...';
  }

  try {
    const resp = await fetch(API_ENDPOINTS.ACCOUNT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ action: 'request_otp', telefono: tel, email })
    });
    const payload = await resp.json();

    if (!resp.ok || !payload.ok) {
      if (errEl) {
        errEl.textContent = payload?.message || 'No pudimos enviar el código de verificación.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    const msgBox = document.getElementById('mensajeEstadoOTP');
    if (msgBox) {
      const dest = payload?.data?.maskedDestination ? ` Destino: ${payload.data.maskedDestination}.` : '';
      msgBox.textContent = `${payload.message || 'Código enviado. Ingresa los 6 dígitos para acceder.'}${dest}`;
    }
    document.getElementById('cuentaPasoSolicitarOTP')?.classList.add('hidden');
    document.getElementById('cuentaPasoVerificarOTP')?.classList.remove('hidden');
    document.getElementById('inputCodigoOTP')?.focus();
  } catch (e) {
    if (errEl) {
      errEl.textContent = 'Error de conexión solicitando el código. Intenta nuevamente.';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

async function verificarCodigoOTP() {
  const tel = (document.getElementById('inputTelefonoConsulta')?.value || '').trim();
  const codigo = (document.getElementById('inputCodigoOTP')?.value || '').replace(/\D/g, '');
  const errEl = document.getElementById('errorAccesoCuenta');
  const btn = document.getElementById('btnVerificarOTP');

  if (codigo.length !== 6) {
    if (errEl) {
      errEl.textContent = 'Ingresa el código numérico de 6 dígitos.';
      errEl.classList.remove('hidden');
    }
    return;
  }

  if (errEl) errEl.classList.add('hidden');
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verificando...';
  }

  try {
    const resp = await fetch(API_ENDPOINTS.ACCOUNT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ action: 'verify_otp', telefono: tel, codigo })
    });
    const payload = await resp.json();

    if (!resp.ok || !payload.ok || !payload.data?.authenticated) {
      if (errEl) {
        errEl.textContent = payload?.message || 'Código incorrecto o expirado.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    sesionVerificada = true;
    telefonoSesionVerificada = payload.data.telefono || tel;
    reiniciarPasoOTP();
    await consultarPedidosCliente(false);
  } catch (e) {
    if (errEl) {
      errEl.textContent = 'No se pudo verificar el código en este momento.';
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function cambiarTabCuenta(tab) {
  const tabs = [
    { key: 'pedidos', btn: 'tabCuentaPedidos', panel: 'panelCuentaPedidos' },
    { key: 'club', btn: 'tabCuentaClub', panel: 'panelCuentaClub' },
    { key: 'perfil', btn: 'tabCuentaPerfil', panel: 'panelCuentaPerfil' }
  ];
  tabs.forEach(t => {
    const btn = document.getElementById(t.btn);
    const panel = document.getElementById(t.panel);
    const activo = t.key === tab;
    if (panel) panel.classList.toggle('hidden', !activo);
    if (btn) {
      btn.className = activo
        ? 'bg-[#141413] text-[#FAF8F5] py-1.5 rounded-full cursor-pointer transition-colors'
        : 'text-[#6B665E] hover:text-[#141413] py-1.5 rounded-full cursor-pointer transition-colors';
    }
  });
}

function obtenerPasoEstado(estadoRaw) {
  const s = String(estadoRaw || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (s.includes('reembols')) return -2;
  if (s.includes('cancel') || s.includes('anulad')) return -1;
  if (s.includes('entreg') || s.includes('complet') || s.includes('finaliz')) return 4;
  if (s.includes('envi') || s.includes('despach') || s.includes('camin') || s.includes('transit')) return 3;
  if (s.includes('confirm') || s.includes('prepar')) return 2;
  return 1;
}

function obtenerUrlRastreo(guia, agenciaRaw) {
  const g = String(guia || '').trim();
  if (!g || /pendiente|n\/a|sin\s*guia|-/i.test(g)) return null;
  const ag = String(agenciaRaw || '').toLowerCase();
  if (ag.includes('zoom')) return { label: 'Rastrear Zoom', url: 'https://zoom.red/tracking-de-envios-personas/' };
  if (ag.includes('tealca')) return { label: 'Rastrear Tealca', url: 'https://www.tealca.com/rastreo/' };
  return { label: 'Rastrear MRW', url: 'https://mrwve.com/tracking' };
}

function copiarTextoSimple(texto, btn) {
  vibrar();
  navigator.clipboard?.writeText(texto).then(() => {
    if (btn) {
      const orig = btn.innerHTML;
      btn.innerHTML = `<i class="fa-solid fa-check text-[#B8532A]"></i> <span>Copiado</span>`;
      setTimeout(() => { btn.innerHTML = orig; }, 2000);
    }
    mostrarToast(`Copiado: ${texto}`, 'Copiado al portapapeles', true);
  });
}

function renderTarjetaPedido(p) {
  const paso = obtenerPasoEstado(p.estado);
  const pasos = ['Solicitud', 'Confirmado', 'Enviado', 'Entregado'];
  const guiaLimpia = String(p.guia || '').trim();
  const tieneGuia = guiaLimpia && !/^pendiente$/i.test(guiaLimpia) && guiaLimpia !== '-';
  const rastreo = tieneGuia ? obtenerUrlRastreo(guiaLimpia, p.agencia || p.productos) : null;
  const codigoVisible = p.codigo ? `<span class="font-mono text-[10px] font-semibold bg-[#F2EFE9] text-[#141413] px-2 py-0.5 rounded-full border border-[#E8E3DC]">${escapeHTML(p.codigo)}</span>` : '';
  const tipoBadge = p.tipo === 'Venta Directa'
    ? `<span class="text-[9px] font-semibold uppercase tracking-wider bg-[#FAF8F5] text-[#6B665E] px-2 py-0.5 rounded-full border border-[#E8E3DC]">Venta Directa</span>`
    : '';
  const estadoTexto = String(p.estado || 'Pendiente de pago');

  const totalNum = parseFloat(p.totalUSD || 0) || 0;
  const abonadoNum = parseFloat(p.abonadoUSD || 0) || 0;
  const saldoNum = parseFloat(p.saldoPendienteUSD || 0) || 0;
  const abonosList = Array.isArray(p.abonos) ? p.abonos : [];
  const mostrarBloqueAbonos = Boolean(
    p.tieneAbonos && (saldoNum > 0.009 || abonosList.length > 1 || estadoTexto === 'Pago parcial')
  );
  const pctPagado = totalNum > 0 ? Math.min(100, Math.round((abonadoNum / totalNum) * 100)) : 0;

  const msgWa = saldoNum > 0.009
    ? `¡Hola Maviko! Quiero consultar o reportar un abono para mi pedido${p.codigo ? ' ' + p.codigo : ''} (Saldo pendiente: $${saldoNum.toFixed(2)} USD).`
    : `¡Hola Maviko! Consulto el estado de mi pedido${p.codigo ? ' ' + p.codigo : ''} (${p.fecha || 'reciente'}).`;

  const bloqueAbonosHTML = mostrarBloqueAbonos
    ? `
      <div class="bg-[#FAF8F5] border border-[#E8E3DC] rounded-xl p-3 space-y-2">
        <div class="flex items-center justify-between gap-2 text-[11px]">
          <span class="text-[#6B665E] font-medium">Progreso de abonos (${pctPagado}%)</span>
          ${saldoNum > 0.009
            ? `<span class="font-semibold text-[#B8532A]">Saldo pendiente: $${saldoNum.toFixed(2)} USD</span>`
            : `<span class="font-semibold text-[#141413]">Liquidado 100%</span>`}
        </div>
        <div class="w-full bg-[#E8E3DC] h-1.5 rounded-full overflow-hidden">
          <div class="bg-[#B8532A] h-full rounded-full" style="width: ${pctPagado}%"></div>
        </div>
        <div class="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#6B665E]">
          <span>Abonado: <strong class="text-[#141413]">$${abonadoNum.toFixed(2)}</strong> de $${totalNum.toFixed(2)} USD</span>
          ${p.fechaLimite ? `<span>Límite: <strong class="text-[#141413]">${escapeHTML(p.fechaLimite)}</strong></span>` : ''}
        </div>
        ${abonosList.length > 0 ? `
          <div class="pt-1.5 border-t border-[#E8E3DC] space-y-1">
            ${abonosList.map((ab) => `
              <div class="flex items-center justify-between text-[10px] text-[#6B665E]">
                <span>${escapeHTML(ab.fecha || '')}${ab.metodoPago ? ' · ' + escapeHTML(ab.metodoPago) : ''}</span>
                <strong class="text-[#141413]">$${escapeHTML(ab.montoUSD || '0.00')}</strong>
              </div>
            `).join('')}
          </div>
        ` : ''}
      </div>
    `
    : '';

  const timelineHTML = paso < 0
    ? `<div class="bg-[#FAF8F5] border border-[#E8E3DC] rounded-xl px-3 py-2 text-[11px] text-[#6B665E]">Estado: <strong class="text-[#B8532A]">${escapeHTML(estadoTexto)}</strong></div>`
    : `
      <div class="pt-1 space-y-1.5">
        <div class="flex items-center justify-between text-[10px]">
          <span class="text-[#6B665E]">Estado oficial:</span>
          <span class="font-semibold text-[#B8532A]">${escapeHTML(estadoTexto)}</span>
        </div>
        <div class="grid grid-cols-4 gap-1">
          ${pasos.map((lbl, idx) => {
            const num = idx + 1;
            const completado = num <= paso;
            return `
              <div class="space-y-1">
                <div class="h-1.5 rounded-full ${completado ? (num === paso ? 'bg-[#B8532A]' : 'bg-[#141413]') : 'bg-[#E8E3DC]'}"></div>
                <p class="text-[9px] text-center ${completado ? 'text-[#141413] font-semibold' : 'text-[#6B665E]'}">${lbl}</p>
              </div>
            `;
          }).join('')}
        </div>
      </div>
    `;

  return `
    <div class="bg-white p-4 rounded-2xl border border-[#E8E3DC] space-y-3">
      <div class="flex items-start justify-between gap-2">
        <div class="space-y-1 min-w-0">
          <div class="flex items-center gap-1.5 flex-wrap">
            ${codigoVisible}
            ${tipoBadge}
            <span class="text-[11px] text-[#6B665E]">${escapeHTML(p.fecha || 'Reciente')}</span>
          </div>
          <p class="text-xs font-medium text-[#141413] leading-snug">${escapeHTML(p.productos || 'Pedido Maviko')}</p>
        </div>
        <div class="text-right shrink-0">
          ${p.totalUSD ? `<p class="text-xs font-semibold text-[#141413]">$${escapeHTML(p.totalUSD)}</p>` : ''}
          ${Number(p.puntos) > 0 ? `<p class="text-[10px] font-semibold text-[#B8532A]">+${escapeHTML(p.puntos)} pts</p>` : ''}
        </div>
      </div>

      ${bloqueAbonosHTML}

      ${timelineHTML}

      <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#E8E3DC] text-[11px]">
        <div class="flex items-center gap-1.5 min-w-0">
          <span class="text-[#6B665E]">Guía:</span>
          <strong class="font-mono text-[#141413] truncate">${escapeHTML(tieneGuia ? guiaLimpia : 'Por asignar')}</strong>
          ${tieneGuia ? `<button type="button" data-action="copiar-guia" data-guia="${escapeHTML(guiaLimpia)}" class="bg-[#FAF8F5] hover:border-[#141413] text-[#141413] border border-[#E8E3DC] px-2 py-0.5 rounded-full text-[10px] font-medium cursor-pointer flex items-center gap-1"><i class="fa-regular fa-copy text-[9px] text-[#B8532A]"></i> <span>Copiar</span></button>` : ''}
        </div>
        <div class="flex items-center gap-1.5">
          ${rastreo ? `<a href="${rastreo.url}" target="_blank" rel="noopener noreferrer" class="bg-[#FAF8F5] hover:border-[#141413] text-[#141413] border border-[#E8E3DC] px-2.5 py-1 rounded-full text-[10px] font-medium transition-colors">${rastreo.label}</a>` : ''}
          <a href="https://wa.me/${NUMERO_WHATSAPP}?text=${encodeURIComponent(msgWa)}" target="_blank" rel="noopener noreferrer" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] px-2.5 py-1 rounded-full text-[10px] font-medium flex items-center gap-1 transition-colors">
            <i class="fa-brands fa-whatsapp text-xs"></i> ${saldoNum > 0.009 ? 'Abonar' : 'Ayuda'}
          </a>
        </div>
      </div>
    </div>
  `;
}

async function consultarPedidosCliente(silencioso = false) {
  const clubBox = document.getElementById('resultadoPedidosCliente');
  const pedidosBox = document.getElementById('resultadoPedidosLista');
  const panelEl = document.getElementById('cuentaEstadoPanel');
  const accesoEl = document.getElementById('cuentaEstadoAcceso');

  if (pedidosBox && !silencioso && sesionVerificada) {
    pedidosBox.innerHTML = `<div class="bg-white border border-[#E8E3DC] rounded-2xl p-4 text-center text-[#6B665E]"><i class="fa-solid fa-spinner fa-spin text-[#B8532A] mr-1.5"></i> Sincronizando tus pedidos...</div>`;
  }
  if (clubBox && !silencioso && sesionVerificada) {
    clubBox.innerHTML = `<div class="bg-white border border-[#E8E3DC] rounded-2xl p-4 text-center text-[#6B665E]"><i class="fa-solid fa-spinner fa-spin text-[#B8532A] mr-1.5"></i> Consultando tus puntos confirmados...</div>`;
  }

  try {
    // La autenticación se valida estrictamente en el servidor mediante cookie HttpOnly
    const resp = await fetch(API_ENDPOINTS.ACCOUNT, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    });

    if (resp.status === 401 || resp.status === 403) {
      sesionVerificada = false;
      telefonoSesionVerificada = '';
      actualizarUIHeaderCuenta();
      panelEl?.classList.add('hidden');
      accesoEl?.classList.remove('hidden');
      return;
    }

    const payload = await resp.json();
    if (!resp.ok || !payload.ok || !payload.data) {
      throw new Error(payload?.message || 'Error consultando la cuenta');
    }

    const data = payload.data;
    sesionVerificada = true;
    telefonoSesionVerificada = data.telefono || telefonoSesionVerificada;

    const estabaOculto = panelEl?.classList.contains('hidden');
    actualizarUIHeaderCuenta();
    sincronizarVistaPerfilCuenta();
    accesoEl?.classList.add('hidden');
    panelEl?.classList.remove('hidden');
    if (estabaOculto) cambiarTabCuenta('pedidos');

    const puntos = parseInt(data.puntosTotales || 0, 10);
    let meta = 50;
    let premioTexto = "Cupón de $3 USD (compra mín. $25)";
    if (puntos >= 50 && puntos < 100) {
      meta = 100;
      premioTexto = "Cupón de $8 USD (compra mín. $50)";
    } else if (puntos >= 100) {
      meta = 200;
      premioTexto = "Cupón de $20 USD (compra mín. $80)";
    }

    const pct = Math.min(100, Math.round((puntos / meta) * 100));
    const faltan = Math.max(0, meta - puntos);

    let htmlClub = `
      <div class="bg-white p-4 rounded-2xl border border-[#E8E3DC] space-y-2.5">
        <div class="flex justify-between items-center">
          <span class="text-[#6B665E] font-medium">Saldo Maviko Club (Confirmado):</span>
          <span class="text-lg font-semibold text-[#B8532A]">${puntos} Puntos</span>
        </div>
        <div class="w-full bg-[#F2EFE9] h-2 rounded-full overflow-hidden">
          <div class="bg-[#B8532A] h-full transition-all duration-300" style="width: ${pct}%"></div>
        </div>
        <p class="text-[11px] text-[#6B665E]">
          ${faltan > 0 ? `Te faltan <strong class="text-[#141413]">${faltan} pts</strong> para desbloquear: <span class="text-[#B8532A] font-medium">${premioTexto}</span>` : `<strong class="text-[#141413]">Ya desbloqueaste el nivel máximo de beneficios.</strong>`}
        </p>
      </div>
    `;

    // Solo mostrar cupones reales emitidos por el servidor (nunca generar códigos predecibles en JS)
    const cupones = Array.isArray(data.cupones) ? data.cupones : [];
    if (cupones.length > 0) {
      htmlClub += `<div class="space-y-1.5"><p class="font-semibold text-[#141413]">Tus Cupones Activos:</p>`;
      cupones.forEach(c => {
        const codigo = String(c.codigo || '').trim().toUpperCase();
        const desc = parseFloat(c.descuentoUSD || 0);
        const min = parseFloat(c.minCompraUSD || 0);
        const venceTxt = c.vence ? ` · Vence ${escapeHTML(c.vence)}` : '';
        htmlClub += `
          <div class="bg-white border border-[#E8E3DC] p-3 rounded-xl flex justify-between items-center gap-2">
            <div>
              <p class="font-mono font-semibold text-[#141413] text-xs">${escapeHTML(codigo)}</p>
              <p class="text-[10px] text-[#B8532A]">Descuento: -$${desc.toFixed(2)} USD (Mín. $${min.toFixed(2)})${venceTxt}</p>
            </div>
            <button type="button" data-action="aplicar-cupon" data-codigo="${escapeHTML(codigo)}" data-descuento="${desc}" data-min="${min}" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] font-medium px-3 py-1.5 rounded-full text-[10px] cursor-pointer shrink-0">
              Aplicar
            </button>
          </div>
        `;
      });
      htmlClub += `</div>`;
    } else {
      htmlClub += `
        <div class="bg-[#F2EFE9] border border-[#E8E3DC] p-3.5 rounded-2xl text-[11px] text-[#6B665E] space-y-1">
          <p class="font-semibold text-[#141413]">¿Cómo acumular puntos y cupones?</p>
          <p>Ganas <strong>1 punto por cada $1 USD</strong> en compras con pago confirmado. Al alcanzar 50, 100 o 200 puntos, nuestro equipo emite tu cupón oficial de $3, $8 o $20 USD aquí.</p>
        </div>
      `;
    }

    if (clubBox) clubBox.innerHTML = htmlClub;

    const nube = Array.isArray(data.pedidos) ? data.pedidos : [];
    if (pedidosBox) {
      if (nube.length > 0) {
        pedidosBox.innerHTML = nube.map(renderTarjetaPedido).join('');
      } else {
        pedidosBox.innerHTML = `
          <div class="bg-white border border-[#E8E3DC] rounded-2xl p-6 text-center space-y-2.5">
            <div class="w-11 h-11 mx-auto rounded-full bg-[#F2EFE9] text-[#B8532A] flex items-center justify-center">
              <i class="fa-solid fa-box-open text-base"></i>
            </div>
            <p class="font-semibold text-[#141413]">Aún no tienes pedidos registrados</p>
            <p class="text-[11px] text-[#6B665E]">Cuando envíes tu primera solicitud de compra, aquí verás tu código oficial, estado real y guía de envío.</p>
            <button type="button" onclick="toggleModalPedidos(false)" class="bg-[#141413] hover:bg-[#2B2A28] text-[#FAF8F5] text-xs font-medium px-5 py-2 rounded-full cursor-pointer">
              Explorar colección
            </button>
          </div>
        `;
      }
    }
  } catch (e) {
    if (pedidosBox && sesionVerificada) {
      pedidosBox.innerHTML = `<p class="text-[#B8532A] bg-white p-4 rounded-2xl border border-[#E8E3DC]">Error al consultar el historial. Intenta nuevamente.</p>`;
    }
    if (clubBox && sesionVerificada) {
      clubBox.innerHTML = `<p class="text-[#B8532A] bg-white p-4 rounded-2xl border border-[#E8E3DC]">No pudimos sincronizar tus puntos ahora. Intenta de nuevo.</p>`;
    }
  }
}

function aplicarCuponDesdeModal(codigo, descuentoUSD, minCompraUSD) {
  cuponAplicado = {
    codigo: String(codigo).toUpperCase(),
    descuentoUSD: parseFloat(descuentoUSD),
    minCompraUSD: parseFloat(minCompraUSD)
  };
  pendingOrderRequestId = null;
  const inputCupon = document.getElementById('inputCodigoCupon');
  if (inputCupon) inputCupon.value = cuponAplicado.codigo;
  toggleModalPedidos(false);
  toggleCarrito(true);
  actualizarCarritoUI();
  mostrarToast(`Cupón ${cuponAplicado.codigo} (-$${Number(descuentoUSD).toFixed(2)} USD) seleccionado. Se validará al enviar tu pedido.`, "Cupón seleccionado", true);
}

async function validarYAplicarCupon() {
  const code = document.getElementById('inputCodigoCupon').value.trim().toUpperCase();
  const msgEl = document.getElementById('mensajeCuponEstado');
  const btn = document.getElementById('btnAplicarCupon');
  if (!code) return;

  const tel = (document.getElementById('telefonoCliente')?.value || telefonoSesionVerificada || '').trim();
  if (!tel && !sesionVerificada) {
    cuponAplicado = null;
    msgEl.className = "text-[11px] font-semibold text-[#B8532A]";
    msgEl.innerText = "Ingresa primero tu número de WhatsApp arriba (o inicia sesión en 'Mi Cuenta') para validar tu cupón.";
    msgEl.classList.remove('hidden');
    actualizarCarritoUI();
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerText = "...";
  }
  msgEl.className = "text-[11px] font-medium text-[#6B665E]";
  msgEl.innerText = "Validando cupón en el servidor...";
  msgEl.classList.remove('hidden');

  try {
    const subtotalUSD = carrito.reduce((acc, i) => acc + (i.precioUSD * i.cantidad), 0);
    const resp = await fetch(API_ENDPOINTS.COUPONS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        codigo: code,
        telefono: tel,
        subtotal_usd: subtotalUSD
      })
    });
    const payload = await resp.json();

    if (!resp.ok || !payload.ok || !payload.data) {
      cuponAplicado = null;
      msgEl.className = "text-[11px] font-semibold text-[#B8532A]";
      msgEl.innerText = payload?.message || "Cupón inválido, vencido o no disponible para este número.";
      actualizarCarritoUI();
      return;
    }

    cuponAplicado = {
      codigo: String(payload.data.codigo).toUpperCase(),
      descuentoUSD: Number(payload.data.descuentoUSD || 0),
      minCompraUSD: Number(payload.data.minCompraUSD || 0)
    };
    pendingOrderRequestId = null;
    actualizarCarritoUI();
  } catch (e) {
    cuponAplicado = null;
    msgEl.className = "text-[11px] font-semibold text-[#B8532A]";
    msgEl.innerText = "No se pudo verificar el cupón en este momento. Intenta de nuevo.";
    actualizarCarritoUI();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = "Aplicar";
    }
  }
}

async function registrarSuscriptorVIP() {
  const nombre = document.getElementById('vipNombre').value.trim();
  const telefono = document.getElementById('vipTelefono').value.trim();
  const email = (document.getElementById('vipEmail')?.value || '').trim();
  const interes = document.getElementById('vipInteres').value;
  const consentimiento = Boolean(document.getElementById('vipConsentimiento')?.checked);
  const btn = document.getElementById('btnRegistrarVIP');

  if (!nombre || !telefono) {
    mostrarToast('Completa tu nombre y número de WhatsApp para unirte al Club VIP.', 'Datos requeridos', true);
    (!nombre ? document.getElementById('vipNombre') : document.getElementById('vipTelefono'))?.focus();
    return;
  }
  if (!consentimiento) {
    mostrarToast('Debes marcar la casilla de autorización para unirte al Club VIP.', 'Consentimiento requerido', true);
    document.getElementById('vipConsentimiento')?.focus();
    return;
  }

  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Registrando...';
  }

  try {
    const resp = await fetch(API_ENDPOINTS.VIP, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        nombre,
        telefono,
        email,
        interes,
        consentimiento_marketing: true
      })
    });
    const payload = await resp.json();

    if (!resp.ok || !payload.ok) {
      mostrarToast(payload?.message || 'No pudimos completar tu suscripción VIP.', 'Error en registro', true);
      return;
    }

    trackEvent('sign_up', { method: 'Club VIP' });
    const previo = leerJSONStorage(STORAGE_KEYS.CLIENTE, {}) || {};
    try {
      localStorage.setItem(STORAGE_KEYS.CLIENTE, JSON.stringify({ ...previo, nombre, telefono, savedAt: Date.now() }));
    } catch (e) {}
    cargarDatosClienteGuardados();
    toggleClubVIP(false);
    mostrarToast(payload.message || 'Suscripción VIP confirmada.', 'MAVIKO Club', true);
  } catch (e) {
    mostrarToast('Sin conexión al servidor. Intenta registrarte en unos segundos.', 'Error de conexión', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function enviarLeadAbandonadoSiAplica() {
  clearTimeout(timerAbandonoLead);
  if (carrito.length === 0) return;

  // Regla 2.4: Solo registrar carrito abandonado cuando exista consentimiento explícito
  const tieneConsentimiento = Boolean(document.getElementById('consentimientoAbandono')?.checked);
  if (!tieneConsentimiento) return;

  const tel = (document.getElementById('telefonoCliente')?.value || '').trim();
  const telDigitos = tel.replace(/\D/g, '');
  if (telDigitos.length < 10) return;

  const nombre = (document.getElementById('nombreCliente')?.value || '').trim();
  const prods = carrito.map(i => `${i.nombre} x${i.cantidad}`).join(', ');
  const firma = `${telDigitos}|${prods}`;

  if (firma === ultimoLeadEnviadoFirma) return;
  ultimoLeadEnviadoFirma = firma;

  fetch(API_ENDPOINTS.ABANDONED_CART, {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      nombre: nombre || 'Cliente Web',
      telefono: tel,
      consentimiento_recordatorio: true,
      items: carrito.map(i => ({ id: i.id, nombre: i.nombre, cantidad: i.cantidad }))
    })
  }).catch(() => {});
}

function programarCapturaAbandono() {
  clearTimeout(timerAbandonoLead);
  if (!document.getElementById('consentimientoAbandono')?.checked) return;
  timerAbandonoLead = setTimeout(() => {
    enviarLeadAbandonadoSiAplica();
  }, 35000);
}

// ======================== TOAST, MODALES Y PORTAPAPELES ========================

async function copiarDatosPagoMovil(btn) {
  vibrar();
  const cfg = await cargarMetodosPago('checkout');
  const pm = cfg?.pagoMovil;
  if (!pm || !pm.disponible) {
    mostrarToast('Los datos de Pago Móvil no están disponibles aún.', 'Información', true);
    return;
  }
  const texto = `Banco: ${pm.banco}\nCédula: ${pm.cedula}\nTeléfono: ${pm.telefono}`;
  navigator.clipboard?.writeText(texto).then(() => {
    const textoOriginal = btn.innerHTML;
    btn.innerHTML = `<i class="fa-solid fa-check text-[#B8532A]"></i> <span class="text-[#B8532A]">¡Copiado!</span>`;
    mostrarToast("Datos de Pago Móvil copiados al portapapeles", "¡Copiado con éxito!", true);
    setTimeout(() => { btn.innerHTML = textoOriginal; }, 2200);
  });
}

async function toggleQRModal(abrir) {
  const modal = document.getElementById('modalQR');
  if (!modal) return;
  modal.classList.toggle('hidden', !abrir);
  if (!abrir) return;

  const box = document.getElementById('contenidoModalPago');
  if (!box) return;
  box.innerHTML = `<p class="text-center"><i class="fa-solid fa-spinner fa-spin text-[#B8532A] mr-1"></i> Cargando métodos de pago...</p>`;

  const cfg = await cargarMetodosPago('info');
  if (!cfg) {
    box.innerHTML = `<p class="text-center text-[#B8532A]">No pudimos cargar las instrucciones de pago en este momento. Consulta por WhatsApp.</p>`;
    return;
  }

  const pm = cfg.pagoMovil;
  const zl = cfg.zelle;
  box.innerHTML = `
    <div class="space-y-1">
      <p class="font-semibold text-[#141413]">Pago Móvil</p>
      ${pm?.disponible
        ? `<p>Banco: <strong>${escapeHTML(pm.banco)}</strong></p>
           <p>Cédula: <strong class="font-mono">${escapeHTML(pm.cedula)}</strong> <span class="text-[10px] text-[#B8532A]">(completa en tu bolsa)</span></p>
           <p>Teléfono: <strong class="font-mono">${escapeHTML(pm.telefono)}</strong></p>`
        : `<p>${escapeHTML(pm?.mensaje || 'Disponible al confirmar tu solicitud.')}</p>`}
    </div>
    <div class="pt-2 border-t border-[#E8E3DC] space-y-1">
      <p class="font-semibold text-[#141413]">Zelle</p>
      <p>${zl?.disponible ? `Titular: <strong>${escapeHTML(zl.titular)}</strong> · ${escapeHTML(zl.correo)}` : escapeHTML(zl?.mensaje || 'Disponible por WhatsApp.')}</p>
    </div>
    <div class="pt-2 border-t border-[#E8E3DC] space-y-1">
      <p class="font-semibold text-[#141413]">Efectivo / Divisas</p>
      <p>${escapeHTML(cfg.efectivo?.descripcion || 'Pago contra entrega coordinada.')}</p>
    </div>
  `;
}

function toggleModalPedidos(abrir, tabInicial = 'pedidos') {
  const modal = document.getElementById('modalPedidos');
  if (!modal) return;
  modal.classList.toggle('hidden', !abrir);
  if (abrir) {
    const datos = leerJSONStorage(STORAGE_KEYS.CLIENTE, {}) || {};
    const inputCons = document.getElementById('inputTelefonoConsulta');
    if (inputCons && !inputCons.value && datos.telefono) {
      inputCons.value = datos.telefono;
    }
    cambiarTabCuenta(tabInicial);
    consultarPedidosCliente(false);
  }
}

function toggleClubVIP(abrir) {
  document.getElementById('modalClubVIP')?.classList.toggle('hidden', !abrir);
}

function toggleEncargoExterno(abrir) {
  document.getElementById('modalEncargoExterno')?.classList.toggle('hidden', !abrir);
}

function toggleEmpresaInfo() {
  document.getElementById('seccionEmpresa')?.classList.toggle('hidden');
}

function descartarAvisoCarrito() {
  document.getElementById('bannerCarritoPendiente')?.classList.add('hidden');
  sessionStorage.setItem('maviko_banner_descartado', '1');
}

function mostrarToast(mensaje, titulo = "¡Producto agregado!", ocultarBoton = false) {
  const toast = document.getElementById('toastNotification');
  const toastMsg = document.getElementById('toastMessage');
  const toastTitle = document.getElementById('toastTitle');
  const toastBtn = document.getElementById('toastBtnAccion');
  const toastIcon = document.getElementById('toastIcon');
  if (!toast) return;

  toastTitle.innerText = titulo;
  toastMsg.innerText = mensaje;

  if (ocultarBoton) {
    toastIcon.innerHTML = `<i class="fa-solid fa-bell text-sm text-[#B8532A]"></i>`;
    toastIcon.className = "w-9 h-9 rounded-full bg-[#F2EFE9] text-[#B8532A] flex items-center justify-center shrink-0";
    toastBtn.classList.add('hidden');
  } else {
    toastIcon.innerHTML = `<i class="fa-solid fa-check text-sm"></i>`;
    toastIcon.className = "w-9 h-9 rounded-full bg-[#141413] text-[#FAF8F5] flex items-center justify-center shrink-0";
    toastBtn.classList.remove('hidden');
  }

  toast.classList.remove('translate-y-24', 'opacity-0', 'pointer-events-none');
  toast.classList.add('translate-y-0', 'opacity-100', 'pointer-events-auto');

  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => {
    toast.classList.remove('translate-y-0', 'opacity-100', 'pointer-events-auto');
    toast.classList.add('translate-y-24', 'opacity-0', 'pointer-events-none');
  }, 3200);
}

// ======================== TEMAS AUTOMÁTICOS SEGÚN LA FECHA ========================

const TEMAS_TEMPORADA = {
  navidad: {
    badge: "Edición Festiva",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#B8532A]",
    mensajes: [
      "Edición Festiva Maviko",
      "Productos 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Tasa Oficial BCV"
    ]
  },
  sanvalentin: {
    badge: "Edición Especial",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#B8532A]",
    mensajes: [
      "Selección San Valentín",
      "Productos 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Tasa Oficial BCV"
    ]
  },
  madres: {
    badge: "Día de las Madres",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#B8532A]",
    mensajes: [
      "Especial Día de las Madres",
      "Productos 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Maviko Club Puntos"
    ]
  },
  padres: {
    badge: "Día del Padre",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#141413]",
    mensajes: [
      "Especial Día del Padre",
      "Calzado y Accesorios 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Tasa Oficial BCV"
    ]
  },
  clases: {
    badge: "Nueva Temporada",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#141413]",
    mensajes: [
      "Esenciales de Temporada",
      "Morrales y Calzado 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Tasa Oficial BCV"
    ]
  },
  halloween: {
    badge: "Edición Otoño",
    badgeClass: "bg-[#F2EFE9] border-[#E8E3DC] text-[#B8532A]",
    mensajes: [
      "Selección Especial de Temporada",
      "Productos 100% Originales",
      "Envíos Asegurados · MRW · Zoom · Tealca",
      "Tasa Oficial BCV"
    ]
  }
};

function detectarTemaPorFecha() {
  // Desactivado por defecto para mantener una identidad limpia y uniforme todo el año.
  // Se puede activar manualmente por URL si se desea (ej: ?tema=navidad).
  const params = new URLSearchParams(window.location.search);
  const override = (params.get('tema') || '').trim().toLowerCase();
  if (override && TEMAS_TEMPORADA[override]) return override;
  return null;
}

function crearCoposNieve() {
  const capa = document.getElementById('capaNieve');
  if (!capa) return;
  capa.innerHTML = '';
  capa.classList.remove('hidden');

  const simbolos = ['❄', '•', '✦'];
  const totalCopos = 14;
  for (let i = 0; i < totalCopos; i++) {
    const copo = document.createElement('span');
    copo.className = 'snowflake';
    copo.textContent = simbolos[i % simbolos.length];
    copo.style.left = `${Math.round((i / totalCopos) * 96 + (i % 3) * 2)}%`;
    copo.style.fontSize = `${9 + (i % 4) * 2.5}px`;
    copo.style.opacity = `${0.22 + (i % 4) * 0.07}`;
    copo.style.animationDuration = `${11 + (i % 5) * 3}s`;
    copo.style.animationDelay = `-${(i * 1.9).toFixed(1)}s`;
    capa.appendChild(copo);
  }
}

function aplicarTemaTemporada() {
  const claveTema = detectarTemaPorFecha();
  if (!claveTema || !TEMAS_TEMPORADA[claveTema]) return;

  const cfg = TEMAS_TEMPORADA[claveTema];
  document.body.setAttribute('data-tema', claveTema);

  const badge = document.getElementById('badgeTemporada');
  if (badge) {
    badge.textContent = cfg.badge;
    badge.className = `hidden sm:inline-flex items-center gap-1 text-[10px] tracking-wider uppercase font-medium px-2.5 py-0.5 rounded-full border ${cfg.badgeClass}`;
  }

  const subtitulo = document.getElementById('subtituloMarca');
  if (subtitulo && cfg.subtitulo) {
    subtitulo.textContent = cfg.subtitulo;
  }

  const marquee = document.getElementById('textoMarquee');
  if (marquee && Array.isArray(cfg.mensajes)) {
    const bp = ['', 'hidden sm:inline', 'hidden md:inline', 'hidden lg:inline'];
    marquee.innerHTML = cfg.mensajes.map((m, idx) => {
      const vis = bp[idx] || 'hidden lg:inline';
      const sep = idx > 0 ? `<span class="${vis} text-[#D4CCC0]">·</span>` : '';
      return `${sep}<span class="${vis} ${idx === 0 ? 'truncate' : ''}">${escapeHTML(m)}</span>`;
    }).join('');
  }
}

// ======================== SERVICE WORKER E INICIALIZACIÓN ========================

if ('serviceWorker' in navigator && !window.__mavikoSwPromise) {
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(err => console.warn('SW:', err));
}

document.addEventListener('DOMContentLoaded', () => {
  aplicarTemaTemporada();
  actualizarVisibilidadBotonInstalar();
  actualizarContadorFavoritos();
  mostrarDatosPago();
  cargarDatosClienteGuardados();
  actualizarUIHeaderCuenta();
  actualizarCarritoUI();
  iniciarContadorBCV();

  // Recordar datos del cliente automáticamente al editar
  ['nombreCliente', 'telefonoCliente', 'direccionEnvio'].forEach(id => {
    document.getElementById(id)?.addEventListener('blur', guardarDatosCliente);
  });
  ['empresaEnvio', 'metodoPago'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', guardarDatosCliente);
  });

  // Botón Volver Arriba
  window.addEventListener('scroll', () => {
    const btn = document.getElementById('btnVolverArriba');
    if (btn) btn.classList.toggle('hidden', window.scrollY < 450);
  }, { passive: true });

  // Capturar carrito abandonado al instante si el cliente sale o minimiza la pestaña sin comprar
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && carrito.length > 0) {
      enviarLeadAbandonadoSiAplica();
    }
  });
  window.addEventListener('pagehide', () => {
    if (carrito.length > 0) enviarLeadAbandonadoSiAplica();
  });

  // Aplicar accesos directos desde URL (?filtro=ofertas | ?filtro=inmediata)
  const params = new URLSearchParams(window.location.search);
  const filtroUrl = params.get('filtro');
  if (filtroUrl === 'ofertas') {
    const sel = document.getElementById('ordenSelect');
    if (sel) sel.value = 'ofertas';
  } else if (filtroUrl === 'inmediata') {
    toggleSoloInmediata();
  }

  // Cargar catálogo instantáneamente desde caché y actualizar desde Google Sheets en segundo plano
  cargarCatalogoDesdeCache();
  obtenerTasaBCV();
  cargarCatalogoDesdeHoja();

  // Delegación de eventos en categorías (menú desplegable)
  document.getElementById('contenedorFiltros')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-cat]');
    if (!btn) return;
    filtrarCategoria(btn.dataset.cat);
  });

  // Delegación de eventos en marcas (panel flotante y cinta rápida)
  const manejarClickMarca = (e) => {
    const btn = e.target.closest('button[data-marca]');
    if (!btn) return;
    filtrarMarca(btn.dataset.marca);
  };
  document.getElementById('contenedorMarcasPanel')?.addEventListener('click', manejarClickMarca);
  document.getElementById('barraMarcas')?.addEventListener('click', manejarClickMarca);

  // Delegación de eventos en tallas (menú desplegable)
  document.getElementById('contenedorTallasPanel')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-talla]');
    if (!btn) return;
    filtrarTalla(btn.dataset.talla);
  });

  // Delegación de eventos en carrusel de ofertas y productos relacionados
  const manejarClickTarjetaDetalle = (e) => {
    const target = e.target.closest('[data-action="detalle"]');
    if (!target || !target.dataset.id) return;
    abrirDetalleProducto(target.dataset.id);
  };
  document.getElementById('carruselOfertas')?.addEventListener('click', manejarClickTarjetaDetalle);
  document.getElementById('gridRelacionados')?.addEventListener('click', manejarClickTarjetaDetalle);

  // Delegación de eventos en paginación (cambio de hoja)
  document.getElementById('paginacionCatalogo')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-page]');
    if (!btn || btn.disabled) return;
    const p = parseInt(btn.dataset.page, 10);
    if (!Number.isNaN(p) && p >= 1) irAPagina(p);
  });

  // Cerrar desplegables de categorías, marcas y tallas al hacer clic fuera
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#dropdownCategorias') && !e.target.closest('#dropdownMarcas') && !e.target.closest('#dropdownTallas')) {
      cerrarMenusDesplegables();
    }
  });

  // Delegación de eventos en cuadrícula de productos (100% seguro contra comillas/caracteres)
  document.getElementById('gridProductos')?.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const { action, id } = target.dataset;
    if (!id) return;
    if (action === 'favorito') {
      e.stopPropagation();
      toggleFavorito(id, target);
    } else if (action === 'detalle') {
      abrirDetalleProducto(id);
    } else if (action === 'agregar') {
      agregarAlCarritoAccionDirecta(id);
    }
  });

  // Delegación de eventos en el carrito
  const cartList = document.getElementById('cartItemsList');
  cartList?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, clave } = btn.dataset;
    if (action === 'menos') cambiarCantidad(clave, -1);
    else if (action === 'mas') cambiarCantidad(clave, 1);
    else if (action === 'eliminar') eliminarItemCarrito(clave);
  });
  cartList?.addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-action="modalidad"]');
    if (!sel) return;
    cambiarModalidadItem(sel.dataset.clave, sel.value);
  });

  // Swipe táctil en visor de fotos del modal
  const visor = document.getElementById('contenedorVisor');
  visor?.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) {
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
      pausarPaseAutomatico();
    }
  }, { passive: true });

  visor?.addEventListener('touchend', (e) => {
    if (e.changedTouches.length === 1 && fotosModalActuales.length > 1) {
      const dx = e.changedTouches[0].clientX - touchStartX;
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy)) {
        cambiarFotoRelativa(dx < 0 ? 1 : -1);
        return;
      }
    }
    iniciarPaseAutomatico();
  }, { passive: true });

  // Botón "Atrás" del navegador/móvil cierra modal o carrito
  window.addEventListener('popstate', () => {
    const modal = document.getElementById('modalDetalle');
    const drawer = document.getElementById('cartDrawer');
    if (modal && !modal.classList.contains('hidden')) {
      cerrarDetalle(true);
    } else if (drawer && !drawer.classList.contains('translate-x-full')) {
      toggleCarrito(false, true);
    }
  });

  // Aviso de retorno si hay productos pendientes en carrito
  if (carrito.length > 0 && !sessionStorage.getItem('maviko_banner_descartado')) {
    setTimeout(() => {
      document.getElementById('bannerCarritoPendiente')?.classList.remove('hidden');
    }, 2500);
  }

  // Delegación de eventos segura en Mi Cuenta (sin onclick inline vulnerables a XSS)
  document.getElementById('resultadoPedidosLista')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="copiar-guia"]');
    if (!btn || !btn.dataset.guia) return;
    copiarTextoSimple(btn.dataset.guia, btn);
  });
  document.getElementById('resultadoPedidosCliente')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="aplicar-cupon"]');
    if (!btn || !btn.dataset.codigo) return;
    aplicarCuponDesdeModal(btn.dataset.codigo, Number(btn.dataset.descuento || 0), Number(btn.dataset.min || 0));
  });

  // Atajo Escape para cerrar modales y desplegables
  document.addEventListener('keydown', (e) => {
    if (e.key === "Escape") {
      cerrarMenusDesplegables();
      cerrarDetalle();
      toggleCarrito(false);
      toggleQRModal(false);
      toggleModalPedidos(false);
      toggleClubVIP(false);
      toggleEncargoExterno(false);
      toggleModalInstalar(false);
      toggleGuiaTallas(false);
      cerrarConfirmacionPedido();
      toggleAsistenteMaviko(false);
    }
  });

  // Delegación de eventos segura del Asistente Concierge MAVIKO
  document.getElementById('mavikoAssistantMessages')?.addEventListener('click', (e) => {
    const prodBtn = e.target.closest('button[data-open-product]');
    if (!prodBtn) return;
    const prodId = prodBtn.dataset.openProduct;
    if (!prodId) return;
    toggleAsistenteMaviko(false);
    if (typeof abrirDetalleProducto === 'function') {
      abrirDetalleProducto(prodId, true);
    }
  });

  document.getElementById('mavikoAssistantChips')?.addEventListener('click', (e) => {
    const chipBtn = e.target.closest('button[data-chip-query]');
    if (!chipBtn) return;
    const q = chipBtn.dataset.chipQuery;
    if (q) consultarAsistenteMaviko(q);
  });
});

// ======================== ASISTENTE CONCIERGE INTELIGENTE MAVIKO (v2.7) ========================
let asistenteInicializado = false;
let asistenteOcupado = false;
const asistenteHistorial = [];

function toggleAsistenteMaviko(forzarEstado) {
  const panel = document.getElementById('mavikoAssistantPanel');
  const fab = document.getElementById('mavikoAssistantFab');
  if (!panel) return;
  const abrir = typeof forzarEstado === 'boolean' ? forzarEstado : panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !abrir);
  if (fab) fab.setAttribute('aria-expanded', abrir ? 'true' : 'false');

  if (abrir) {
    vibrar();
    if (!asistenteInicializado) {
      inicializarAsistenteMaviko();
    }
    setTimeout(() => {
      document.getElementById('mavikoAssistantInput')?.focus();
    }, 80);
  }
}

function inicializarAsistenteMaviko() {
  asistenteInicializado = true;
  const box = document.getElementById('mavikoAssistantMessages');
  if (box && box.children.length === 0) {
    agregarMensajeAsistente(
      'bot',
      '¡Hola! Soy tu Asistente Concierge de MAVIKO ✨\nPuedo buscar en vivo entre nuestras piezas 100% originales por marca, talla o presupuesto, darte precios a tasa oficial BCV o explicarte el Plan 50/50 y envíos.'
    );
  }
  renderChipsAsistente([
    'Entrega inmediata',
    'Solo ofertas de hoy',
    '¿Cómo funciona el Plan 50/50?',
    'Envíos y Club VIP'
  ]);
}

function renderChipsAsistente(chips) {
  const cont = document.getElementById('mavikoAssistantChips');
  if (!cont) return;
  const lista = Array.isArray(chips) ? chips.slice(0, 4) : [];
  cont.innerHTML = lista
    .map(
      (texto) =>
        `<button type="button" class="maviko-assistant-chip" data-chip-query="${escapeHTML(texto)}">${escapeHTML(texto)}</button>`
    )
    .join('');
}

function agregarMensajeAsistente(rol, texto, extra = {}) {
  const box = document.getElementById('mavikoAssistantMessages');
  if (!box) return null;

  const wrapper = document.createElement('div');
  wrapper.className = rol === 'user' ? 'maviko-msg-user' : 'maviko-msg-bot';
  wrapper.textContent = texto;
  box.appendChild(wrapper);

  if (rol === 'bot' && Array.isArray(extra.products) && extra.products.length > 0) {
    const prodList = document.createElement('div');
    prodList.className = 'maviko-assistant-products';
    prodList.innerHTML = extra.products
      .map((p) => {
        const precioUsd = Number(p.precioUSD || 0).toFixed(2);
        const bs = p.precioBS ? ` · ${escapeHTML(p.precioBS)}` : '';
        const stockTag = p.stockTotal > 0 ? 'Entrega Inmediata' : 'Por Encargo 50/50';
        const tallasTxt =
          Array.isArray(p.tallasDisponibles) && p.tallasDisponibles.length > 0
            ? ` · Tallas: ${escapeHTML(p.tallasDisponibles.slice(0, 5).join(', '))}`
            : '';
        const imgSrc = escapeHTML(p.imagen || './maviko-monogram.svg');
        return `
          <button type="button" class="maviko-assistant-product-btn" data-open-product="${escapeHTML(p.id)}">
            <img src="${imgSrc}" alt="${escapeHTML(p.nombre)}" class="maviko-assistant-product-thumb" loading="lazy">
            <div class="min-w-0 flex-1">
              <p class="text-[11px] font-semibold text-[#141413] truncate">${escapeHTML(p.nombre)}</p>
              <p class="text-[11px] font-bold text-[#B8532A]">$${precioUsd} USD<span class="font-normal text-[#6B665E]">${bs}</span></p>
              <p class="text-[10px] text-[#6B665E] truncate">${escapeHTML(stockTag)}${tallasTxt}</p>
            </div>
            <i class="fa-solid fa-chevron-right text-[10px] text-[#6B665E] shrink-0"></i>
          </button>
        `;
      })
      .join('');
    box.appendChild(prodList);
  }

  if (rol === 'bot' && extra.escalateWhatsApp && extra.whatsappUrl) {
    const waLink = document.createElement('a');
    waLink.href = extra.whatsappUrl;
    waLink.target = '_blank';
    waLink.rel = 'noopener noreferrer';
    waLink.className = 'maviko-assistant-wa';
    waLink.innerHTML = '<i class="fa-brands fa-whatsapp text-sm"></i><span>Continuar por WhatsApp con un asesor</span>';
    box.appendChild(waLink);
  }

  box.scrollTop = box.scrollHeight;
  return wrapper;
}

function enviarConsultaAsistente(e) {
  if (e) e.preventDefault();
  const input = document.getElementById('mavikoAssistantInput');
  if (!input) return;
  const texto = input.value.trim();
  if (!texto) return;
  input.value = '';
  consultarAsistenteMaviko(texto);
}

async function consultarAsistenteMaviko(texto) {
  if (asistenteOcupado) return;
  const clean = String(texto || '').trim().slice(0, 320);
  if (!clean) return;

  asistenteOcupado = true;
  const sendBtn = document.getElementById('mavikoAssistantSendBtn');
  if (sendBtn) sendBtn.disabled = true;

  agregarMensajeAsistente('user', clean);
  const loadingBubble = agregarMensajeAsistente('bot', 'Consultando catálogo en vivo…');

  try {
    const resp = await fetch('/api/assistant', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: clean,
        history: asistenteHistorial.slice(-4)
      })
    });
    const payload = await resp.json().catch(() => null);
    if (loadingBubble) loadingBubble.remove();

    if (!resp.ok || !payload?.ok || !payload?.data?.reply) {
      const msgErr =
        payload?.message || 'No pudimos consultar el asistente ahora. Puedes escribirnos directo por WhatsApp.';
      agregarMensajeAsistente('bot', msgErr, {
        escalateWhatsApp: true,
        whatsappUrl: `https://wa.me/${NUMERO_WHATSAPP}?text=${encodeURIComponent(`¡Hola MAVIKO! Mi consulta: ${clean}`)}`
      });
      return;
    }

    const data = payload.data;
    agregarMensajeAsistente('bot', data.reply, {
      products: data.products,
      escalateWhatsApp: data.escalateWhatsApp,
      whatsappUrl: data.whatsappUrl
    });

    asistenteHistorial.push({ role: 'user', text: clean });
    asistenteHistorial.push({ role: 'model', text: data.reply });
    if (asistenteHistorial.length > 8) asistenteHistorial.splice(0, asistenteHistorial.length - 8);

    if (Array.isArray(data.suggestedChips) && data.suggestedChips.length > 0) {
      renderChipsAsistente(data.suggestedChips);
    }
  } catch (err) {
    if (loadingBubble) loadingBubble.remove();
    agregarMensajeAsistente(
      'bot',
      'Hubo un problema de conexión al consultar el catálogo. Puedes escribirnos directo por WhatsApp y te ayudamos al instante.',
      {
        escalateWhatsApp: true,
        whatsappUrl: `https://wa.me/${NUMERO_WHATSAPP}?text=${encodeURIComponent(`¡Hola MAVIKO! Mi consulta: ${clean}`)}`
      }
    );
  } finally {
    asistenteOcupado = false;
    if (sendBtn) sendBtn.disabled = false;
  }
}
