'use strict';

(function () {
  const STATE = {
    user: null,
    summary: {},
    orders: [],
    catalog: [],
    filteredCatalog: [],
    cart: [],
    addItemsCart: [],
    filter: 'open',
    searchQ: '',
    tasaBCV: 0,
    staffUsers: [],
    pendingSaleRequestId: null,
    draftRestoredUser: null
  };

  function getDraftStorageKey() {
    const u = STATE.user && STATE.user.username ? STATE.user.username : '';
    return u ? `maviko_admin_draft_v1_${u}` : '';
  }

  function formatDraftTime(ts) {
    try {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' });
    } catch {
      return '';
    }
  }

  function updateDraftBar(savedAt) {
    const bar = $('posDraftBar');
    const txt = $('posDraftTxt');
    if (!bar) return;
    if (!savedAt) {
      bar.classList.add('hidden');
      return;
    }
    const hm = formatDraftTime(savedAt);
    if (txt) {
      txt.textContent = hm
        ? `Borrador guardado automáticamente (${hm}) · No descuenta stock hasta registrar`
        : 'Borrador guardado automáticamente · No descuenta stock hasta registrar';
    }
    bar.classList.remove('hidden');
  }

  function collectPosDraft() {
    return {
      cart: Array.isArray(STATE.cart) ? STATE.cart.slice() : [],
      cliente: $('posCliente')?.value || '',
      telefono: $('posTel')?.value || '',
      agencia: $('posAgencia')?.value || 'Retiro en Tienda',
      direccion: $('posDir')?.value || 'Retiro en Tienda',
      vendedor: $('posVend')?.value || '',
      modoPago: $('posModoPago')?.value || 'parcial',
      metodo: $('posMetodo')?.value || 'Pago Móvil',
      fechaLim: $('posFechaLim')?.value || '',
      tasa: $('posTasa')?.value || '',
      bs: $('posBs')?.value || '',
      abonoUsd: $('posAbonoUsd')?.value || '0',
      ref: $('posRef')?.value || '',
      nota: $('posNota')?.value || '',
      desc: $('posDesc')?.value || '0',
      envio: $('posEnvio')?.value || '0',
      savedAt: Date.now()
    };
  }

  function hasMeaningfulDraft(d) {
    if (!d || typeof d !== 'object') return false;
    if (Array.isArray(d.cart) && d.cart.length > 0) return true;
    if (String(d.cliente || '').trim()) return true;
    if (String(d.telefono || '').trim()) return true;
    if (String(d.ref || '').trim()) return true;
    if (String(d.nota || '').trim()) return true;
    if (String(d.fechaLim || '').trim()) return true;
    if (Number(d.desc || 0) > 0 || Number(d.envio || 0) > 0 || Number(d.bs || 0) > 0 || Number(d.abonoUsd || 0) > 0) return true;
    if (d.agencia && d.agencia !== 'Retiro en Tienda') return true;
    if (String(d.direccion || '').trim() && String(d.direccion || '').trim() !== 'Retiro en Tienda') return true;
    return false;
  }

  function savePosDraft() {
    const key = getDraftStorageKey();
    if (!key) return;
    try {
      const draft = collectPosDraft();
      if (!hasMeaningfulDraft(draft)) {
        localStorage.removeItem(key);
        updateDraftBar(null);
        return;
      }
      localStorage.setItem(key, JSON.stringify(draft));
      updateDraftBar(draft.savedAt);
    } catch {}
  }

  function clearPosDraft(resetForm = false) {
    const key = getDraftStorageKey();
    if (key) {
      try { localStorage.removeItem(key); } catch {}
    }
    updateDraftBar(null);
    if (resetForm) {
      STATE.cart = [];
      STATE.pendingSaleRequestId = null;
      if ($('posCliente')) $('posCliente').value = '';
      if ($('posTel')) $('posTel').value = '';
      if ($('posAgencia')) $('posAgencia').value = 'Retiro en Tienda';
      if ($('posDir')) $('posDir').value = 'Retiro en Tienda';
      if ($('posModoPago')) $('posModoPago').value = 'parcial';
      if ($('posMetodo')) $('posMetodo').value = 'Pago Móvil';
      if ($('posFechaLim')) $('posFechaLim').value = '';
      if ($('posBs')) $('posBs').value = '';
      if ($('posAbonoUsd')) $('posAbonoUsd').value = '0';
      if ($('posRef')) $('posRef').value = '';
      if ($('posNota')) $('posNota').value = '';
      if ($('posDesc')) $('posDesc').value = '0';
      if ($('posEnvio')) $('posEnvio').value = '0';
      if ($('posVend') && STATE.user) {
        $('posVend').value = STATE.user.vendedorId || STATE.user.username;
      }
      if ($('posTasa') && STATE.tasaBCV > 0) {
        $('posTasa').value = STATE.tasaBCV.toFixed(2);
      }
      renderPosCart(true);
    }
  }

  function restorePosDraftIfAny() {
    if (!STATE.user || STATE.draftRestoredUser === STATE.user.username) return;
    STATE.draftRestoredUser = STATE.user.username;
    const key = getDraftStorageKey();
    if (!key) return;
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return;
      const d = JSON.parse(raw);
      if (!hasMeaningfulDraft(d)) return;

      STATE.cart = Array.isArray(d.cart)
        ? d.cart
            .filter((it) => it && it.nombre && Number(it.cantidad) > 0 && Number(it.precio_usd) > 0)
            .map((it) => ({
              id: String(it.id || ''),
              nombre: String(it.nombre),
              talla: String(it.talla || ''),
              cantidad: Number(it.cantidad) || 1,
              precio_usd: Number(it.precio_usd) || 0,
              descontar_stock: it.descontar_stock !== false
            }))
        : [];
      if ($('posCliente')) $('posCliente').value = d.cliente || '';
      if ($('posTel')) $('posTel').value = d.telefono || '';
      if ($('posAgencia') && d.agencia) $('posAgencia').value = d.agencia;
      if ($('posDir')) $('posDir').value = d.direccion || 'Retiro en Tienda';
      if ($('posVend') && STATE.user.role === 'ADMIN' && d.vendedor) $('posVend').value = d.vendedor;
      if ($('posModoPago') && d.modoPago) $('posModoPago').value = d.modoPago;
      if ($('posMetodo') && d.metodo) $('posMetodo').value = d.metodo;
      if ($('posFechaLim')) $('posFechaLim').value = d.fechaLim || '';
      if ($('posTasa') && d.tasa) $('posTasa').value = d.tasa;
      if ($('posBs')) $('posBs').value = d.bs || '';
      if ($('posAbonoUsd') && d.abonoUsd !== undefined) $('posAbonoUsd').value = d.abonoUsd;
      if ($('posRef')) $('posRef').value = d.ref || '';
      if ($('posNota')) $('posNota').value = d.nota || '';
      if ($('posDesc')) $('posDesc').value = d.desc || '0';
      if ($('posEnvio')) $('posEnvio').value = d.envio || '0';

      renderPosCart(true);
      updateDraftBar(d.savedAt || Date.now());
      showToast('Borrador de venta recuperado automáticamente.');
    } catch {}
  }

  function generateRequestId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return 'pos_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    }
    return 'pos_' + Date.now() + '_' + Math.random().toString(36).slice(2, 12);
  }

  const $ = (id) => document.getElementById(id);

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function waLink(phone, text) {
    const digits = String(phone || '').replace(/\D/g, '');
    let clean = digits;
    if (clean.startsWith('0') && clean.length === 11) clean = '58' + clean.slice(1);
    else if (clean.startsWith('4') && clean.length === 10) clean = '58' + clean;
    const base = clean ? `https://wa.me/${clean}` : 'https://wa.me/';
    return `${base}?text=${encodeURIComponent(text)}`;
  }

  function formatBullets(productosStr) {
    return String(productosStr || '')
      .split(/\s*\|\s*/)
      .filter(Boolean)
      .map((line) => `• ${line}`)
      .join('\n');
  }

  function formatBsLine(usdAmount, tasa) {
    const t = Number(tasa || STATE.tasaBCV || 0);
    if (!(t > 0) || !(usdAmount > 0)) return '';
    return `\nEquiv. aprox.: Bs. ${(usdAmount * t).toFixed(2)} (Tasa BCV ${t.toFixed(2)})`;
  }

  function formatSaleWaText(d) {
    const titulo = d.pagadoCompleto
      ? '*MAVIKO · Comprobante de Compra*'
      : Number(d.abonadoUSD) > 0
        ? '*MAVIKO · Recibo de Abono Inicial*'
        : '*MAVIKO · Nota de Apartado*';
    const bs = formatBsLine(d.saldoPendienteUSD > 0 ? d.saldoPendienteUSD : d.totalUSD);
    return (
      `${titulo}\n\n` +
      `Hola *${d.cliente}*, aquí tienes el detalle oficial de tu pedido:\n\n` +
      `*Código:* ${d.codigo_pedido}\n` +
      `*Productos:*\n${formatBullets(d.productos)}\n\n` +
      `*Total:* $${Number(d.totalUSD).toFixed(2)} USD\n` +
      `*Abonado:* $${Number(d.abonadoUSD).toFixed(2)} USD\n` +
      `*Saldo pendiente:* $${Number(d.saldoPendienteUSD).toFixed(2)} USD${bs}` +
      (d.fechaLimite ? `\n*Fecha límite:* ${d.fechaLimite}` : '') +
      `\n*Estado:* ${d.estado}` +
      `\n\n¡Gracias por elegir MAVIKO!`
    );
  }

  function formatInstallmentWaText(d) {
    const bs = formatBsLine(d.saldoPendienteUSD);
    return (
      `*MAVIKO · Confirmación de Abono*\n\n` +
      `Hola *${d.cliente}*, confirmamos la recepción de tu pago:\n\n` +
      `*Pedido:* ${d.codigo_pedido}\n` +
      `*Abono recibido:* $${Number(d.montoUSD).toFixed(2)} USD (${d.metodoPago})\n` +
      `*Total abonado:* $${Number(d.abonadoUSD).toFixed(2)} / $${Number(d.totalUSD).toFixed(2)} USD\n` +
      (d.pagadoCompleto
        ? `*Saldo pendiente:* $0.00 USD — *¡Pago completado al 100%!*`
        : `*Saldo pendiente:* $${Number(d.saldoPendienteUSD).toFixed(2)} USD${bs}`) +
      `\n\n¡Gracias por elegir MAVIKO!`
    );
  }

  function formatOrderWaText(o) {
    const bs = formatBsLine(o.saldoPendienteUSD);
    if (o.saldoPendienteUSD > 0.009) {
      return (
        `*MAVIKO · Estado de Cuenta*\n\n` +
        `Hola *${o.cliente}*, te compartimos el resumen actualizado de tu compra:\n\n` +
        `*Código:* ${o.codigo}\n` +
        `*Productos:*\n${formatBullets(o.productos)}\n\n` +
        `*Total:* $${o.totalUSD.toFixed(2)} USD\n` +
        `*Abonado:* $${o.abonadoUSD.toFixed(2)} USD\n` +
        `*Saldo pendiente:* $${o.saldoPendienteUSD.toFixed(2)} USD${bs}` +
        (o.fechaLimite ? `\n*Fecha límite:* ${o.fechaLimite}` : '') +
        `\n\n¡Gracias por elegir MAVIKO!`
      );
    }
    return (
      `*MAVIKO · Comprobante de Pedido*\n\n` +
      `Hola *${o.cliente}*, tu pedido *${o.codigo}* está en estado *${o.estado}*.\n\n` +
      `*Productos:*\n${formatBullets(o.productos)}\n\n` +
      `*Total pagado:* $${o.totalUSD.toFixed(2)} USD\n\n¡Gracias por elegir MAVIKO!`
    );
  }

  function triggerBase64PdfDownload(base64, fileName) {
    const binStr = atob(base64);
    const len = binStr.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName || 'MAVIKO_Recibo.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function downloadReceiptPdf(code, btn) {
    const origText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Generando PDF...';
    }
    const r = await apiStaff('POST', {
      action: 'generate_receipt',
      codigo_pedido: code,
      include_base64: true,
      tasa_bcv: STATE.tasaBCV || 0
    });
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
    if (!r.ok) {
      showToast(r.message || 'No se pudo generar el PDF.');
      return null;
    }
    if (r.data?.pdfBase64) {
      triggerBase64PdfDownload(r.data.pdfBase64, r.data.fileName || `MAVIKO_${code}.pdf`);
      showToast(
        r.data.pdfUrl
          ? '✓ PDF descargado y guardado en MAVIKO_Recibos. Ya puedes adjuntarlo en WhatsApp.'
          : '✓ PDF descargado a tu dispositivo. Ya puedes adjuntarlo en WhatsApp.'
      );
    } else if (r.data?.pdfUrl) {
      window.open(r.data.pdfUrl, '_blank', 'noopener,noreferrer');
      showToast('Recibo PDF archivado en MAVIKO_Recibos.');
    } else if (r.data?.receiptHtml) {
      const win = window.open('', '_blank', 'noopener');
      if (win) {
        win.document.open();
        win.document.write(r.data.receiptHtml);
        win.document.close();
        setTimeout(() => { try { win.print(); } catch {} }, 350);
      }
      showToast('Comprobante abierto listo para Guardar como PDF.');
    }
    syncPanel({ skipCatalog: true });
    return r.data;
  }

  async function apiStaff(method, bodyOrQuery = null) {
    let url = '/api/staff';
    const opts = {
      method,
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store'
    };
    if (method === 'GET' && bodyOrQuery) {
      const qs = new URLSearchParams(bodyOrQuery).toString();
      if (qs) url += `?${qs}`;
    } else if (method === 'POST') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(bodyOrQuery || {});
    }
    const resp = await fetch(url, opts);
    const json = await resp.json().catch(() => ({ ok: false, message: 'Respuesta inválida del servidor.' }));
    return { status: resp.status, ok: resp.ok && json.ok, ...json };
  }

  async function loadBcvRate() {
    try {
      const r = await fetch('/api/catalog?only=bcv', { cache: 'no-store' });
      const j = await r.json();
      const tasa = Number(j?.data?.bcv?.rate || j?.data?.tasaBCV || 0);
      if (tasa > 0) {
        STATE.tasaBCV = tasa;
        if ($('posTasa') && !Number($('posTasa').value)) {
          $('posTasa').value = tasa.toFixed(2);
        }
      }
    } catch {}
  }

  function switchTab(tabName) {
    document.querySelectorAll('.tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    $('tabNueva').classList.toggle('hidden', tabName !== 'nueva');
    $('tabVentas').classList.toggle('hidden', tabName !== 'ventas');
    $('tabEquipo').classList.toggle('hidden', tabName !== 'equipo');
    if (tabName === 'equipo' && STATE.user?.role === 'ADMIN') {
      loadStaffUsers();
    }
  }

  async function syncPanel(opts = {}) {
    const res = await apiStaff('GET', {
      filter: STATE.filter,
      q: STATE.searchQ,
      catalog: opts.skipCatalog ? '0' : '1'
    });
    if (res.status === 401) {
      STATE.user = null;
      $('appView').classList.add('hidden');
      $('loginView').classList.remove('hidden');
      return false;
    }
    if (!res.ok || !res.data) {
      showToast(res.message || 'No se pudo sincronizar el panel.');
      return false;
    }

    STATE.user = res.data.user;
    STATE.summary = res.data.summary || {};
    STATE.orders = Array.isArray(res.data.orders) ? res.data.orders : [];
    if (!opts.skipCatalog && Array.isArray(res.data.catalog)) {
      STATE.catalog = res.data.catalog;
      filterCatalogOptions();
    }

    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');

    const isAdmin = STATE.user.role === 'ADMIN';
    $('userNameLbl').textContent = STATE.user.nombre || STATE.user.username;
    $('userRolePill').textContent = STATE.user.role;
    $('userRolePill').className = `role-pill${isAdmin ? '' : ' seller'}`;
    $('tabEquipoBtn').classList.toggle('hidden', !isAdmin);

    const vendInput = $('posVend');
    if (vendInput) {
      if (!isAdmin || !vendInput.value.trim()) {
        vendInput.value = STATE.user.vendedorId || STATE.user.username;
      }
      vendInput.readOnly = !isAdmin;
      vendInput.title = isAdmin ? 'Puedes asignar cualquier vendedor' : 'Atribuido automáticamente a tu usuario';
    }

    restorePosDraftIfAny();

    $('kpiOpen').textContent = String(STATE.summary.abiertasCount || 0);
    $('kpiSaldo').textContent = `$${Number(STATE.summary.saldoPendienteTotalUSD || 0).toFixed(2)}`;
    $('kpiWeb').textContent = String(STATE.summary.webPendientesCount || 0);

    renderOrders();
    return true;
  }

  // ---- POS: CATÁLOGO Y CARRITO ----

  function filterCatalogOptions() {
    const q = ($('posSearchProd')?.value || '').trim().toLowerCase();
    STATE.filteredCatalog = q
      ? STATE.catalog.filter((p) => `${p.id} ${p.nombre}`.toLowerCase().includes(q))
      : STATE.catalog.slice();
    const sel = $('posSelProd');
    if (!sel) return;
    if (!STATE.filteredCatalog.length) {
      sel.innerHTML = '<option value="">Sin coincidencias en catálogo</option>';
      $('posSelTalla').innerHTML = '';
      return;
    }
    sel.innerHTML = STATE.filteredCatalog
      .map((p, i) => `<option value="${i}">${esc(p.nombre)} — $${Number(p.precioUSD).toFixed(2)} (Disp: ${p.stockTotal})</option>`)
      .join('');
    onSelectPosProduct();
  }

  function onSelectPosProduct() {
    const idx = parseInt($('posSelProd').value, 10);
    const p = STATE.filteredCatalog[idx];
    if (!p) return;
    $('posPrecio').value = Number(p.precioUSD).toFixed(2);
    $('posSelTalla').innerHTML = (p.tallas || [])
      .map((t) => `<option value="${esc(t.talla)}">${esc(t.talla)} (Stock: ${t.qty})</option>`)
      .join('');
  }

  function getPosTotal() {
    const sub = STATE.cart.reduce((a, b) => a + b.precio_usd * b.cantidad, 0);
    const d = Math.max(0, parseFloat($('posDesc').value) || 0);
    const e = Math.max(0, parseFloat($('posEnvio').value) || 0);
    return Math.max(0, Math.round((sub - d + e) * 100) / 100);
  }

  function recalcPos() {
    const t = getPosTotal();
    $('posTotalLbl').textContent = `$${t.toFixed(2)}`;
    const mode = $('posModoPago').value;
    if (mode === 'completo') $('posAbonoUsd').value = t.toFixed(2);
    else if (mode === 'credito') $('posAbonoUsd').value = '0.00';
    const ab = Math.max(0, parseFloat($('posAbonoUsd').value) || 0);
    const sal = Math.max(0, Math.round((t - ab) * 100) / 100);
    $('posSaldoLbl').textContent = `$${sal.toFixed(2)} USD`;
  }

  function renderPosCart(skipDraftSave = false) {
    const box = $('posCartList');
    if (!STATE.cart.length) {
      box.innerHTML = '<p class="muted" style="font-size:12px;margin:4px 0 0">Aún no has agregado productos.</p>';
      recalcPos();
      if (!skipDraftSave) savePosDraft();
      return;
    }
    box.innerHTML = STATE.cart
      .map(
        (it, i) => `
      <div class="cart-row">
        <div>
          <strong>${it.cantidad}x ${esc(it.nombre)}</strong>
          ${it.talla ? `<span class="muted">(${esc(it.talla)})</span>` : ''}
          <span class="badge ${it.descontar_stock ? 'badge-accent' : ''}">${it.descontar_stock ? 'Stock' : 'Manual'}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          <strong>$${(it.precio_usd * it.cantidad).toFixed(2)}</strong>
          <button type="button" class="btn btn-soft btn-sm" data-rm-cart="${i}">✕</button>
        </div>
      </div>`
      )
      .join('');
    recalcPos();
    if (!skipDraftSave) savePosDraft();
  }

  async function submitDirectSale() {
    $('posError').classList.add('hidden');
    $('posSuccess').classList.add('hidden');
    if (!STATE.cart.length) {
      $('posError').textContent = 'Agrega al menos 1 producto al carrito.';
      $('posError').classList.remove('hidden');
      return;
    }
    const cliente = $('posCliente').value.trim();
    if (cliente.length < 2) {
      $('posError').textContent = 'Ingresa el nombre del cliente.';
      $('posError').classList.remove('hidden');
      return;
    }

    const btn = $('btnSubmitSale');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = 'Registrando venta...';

    if (!STATE.pendingSaleRequestId) {
      STATE.pendingSaleRequestId = generateRequestId();
    }

    const payload = {
      action: 'create_direct_sale',
      request_id: STATE.pendingSaleRequestId,
      cliente,
      telefono: $('posTel').value.trim(),
      agencia_envio: $('posAgencia').value,
      direccion: $('posDir').value.trim() || 'Retiro en Tienda',
      vendedor: $('posVend').value.trim(),
      metodo_pago: $('posMetodo').value,
      referencia: $('posRef').value.trim(),
      fecha_limite: $('posFechaLim').value,
      descuento_usd: parseFloat($('posDesc').value) || 0,
      envio_usd: parseFloat($('posEnvio').value) || 0,
      tasa_bcv: parseFloat($('posTasa').value) || STATE.tasaBCV || 0,
      monto_bs: parseFloat($('posBs').value) || 0,
      abono_inicial_usd: parseFloat($('posAbonoUsd').value) || 0,
      nota: $('posNota').value.trim(),
      items: STATE.cart
    };

    const res = await apiStaff('POST', payload);
    btn.disabled = false;
    btn.textContent = 'Registrar Venta Directa';

    if (!res.ok) {
      $('posError').textContent = res.message || 'No se pudo registrar la venta.';
      $('posError').classList.remove('hidden');
      if (res.status === 400) {
        STATE.pendingSaleRequestId = null;
      }
      return;
    }

    STATE.pendingSaleRequestId = null;

    const d = res.data;
    const waText = formatSaleWaText(d);

    const okBox = $('posSuccess');
    okBox.innerHTML = `
      <div><strong>✓ Venta registrada: <span class="mono">${esc(d.codigo_pedido)}</span></strong></div>
      <div style="margin-top:4px">Estado: <strong>${esc(d.estado)}</strong> · Total: $${Number(d.totalUSD).toFixed(2)} · Abonado: $${Number(d.abonadoUSD).toFixed(2)} · Saldo: <strong>$${Number(d.saldoPendienteUSD).toFixed(2)} USD</strong></div>
      ${d.puntosAcreditados > 0 ? `<div>★ Puntos VIP acreditados: +${d.puntosAcreditados} pts</div>` : ''}
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">
        <button type="button" id="btnDlSalePdf" class="btn btn-accent btn-sm">Descargar PDF para WhatsApp</button>
        <a href="${waLink(d.telefonoDisplay, waText)}" target="_blank" rel="noopener noreferrer" class="btn btn-dark btn-sm">Enviar texto WhatsApp</a>
        <button type="button" id="btnCopySaleWa" class="btn btn-soft btn-sm">Copiar texto</button>
        ${d.reciboPdfUrl ? `<a href="${esc(d.reciboPdfUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-soft btn-sm">Drive ↗</a>` : ''}
      </div>
    `;
    okBox.classList.remove('hidden');
    $('btnDlSalePdf')?.addEventListener('click', (ev) => downloadReceiptPdf(d.codigo_pedido, ev.currentTarget));
    $('btnCopySaleWa')?.addEventListener('click', () => {
      navigator.clipboard?.writeText(waText);
      showToast('Comprobante copiado.');
    });

    // Reset formulario y borrar borrador
    clearPosDraft(true);
    syncPanel();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---- LISTADO DE VENTAS Y ABONOS ----

  function statusBadgeClass(estado) {
    if (['Pago confirmado', 'En preparación', 'Enviado', 'Entregado'].includes(estado) || String(estado || '').startsWith('Pago confirmado')) return 'badge-ok';
    if (['Cancelado', 'Reembolsado'].includes(estado)) return 'badge-err';
    return 'badge-accent';
  }

  function renderOrders() {
    const box = $('ordersList');
    if (!STATE.orders.length) {
      box.innerHTML = '<div class="card muted" style="text-align:center;padding:28px">No hay ventas en esta vista.</div>';
      return;
    }

    const isAdmin = STATE.user?.role === 'ADMIN';
    box.innerHTML = STATE.orders
      .map((o) => {
        const pct = o.totalUSD > 0 ? Math.min(100, Math.round((o.abonadoUSD / o.totalUSD) * 100)) : 0;
        const waMsg = formatOrderWaText(o);

        return `
        <article class="order-card" data-code="${esc(o.codigo)}">
          <div class="flex-between" style="align-items:flex-start">
            <div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span class="mono" style="font-weight:700;font-size:12px">${esc(o.codigo)}</span>
                <span class="badge ${statusBadgeClass(o.estado)}">${esc(o.estado)}</span>
                <span class="badge">${o.esWeb ? 'Web' : esc(o.vendedor || 'Directa')}</span>
              </div>
              <div style="font-weight:600;margin-top:4px">${esc(o.cliente)} ${o.telefono ? `<span class="muted" style="font-weight:400">· ${esc(o.telefono)}</span>` : ''}</div>
              <div class="muted" style="font-size:12px">${esc(o.fecha)} · ${esc(o.agencia || 'Retiro en Tienda')}</div>
            </div>
            <div style="text-align:right">
              <div style="font-size:15px;font-weight:700">$${o.totalUSD.toFixed(2)}</div>
              ${o.saldoPendienteUSD > 0.009
                ? `<div style="font-size:11.5px;font-weight:700;color:var(--accent)">Debe $${o.saldoPendienteUSD.toFixed(2)}</div>`
                : `<div style="font-size:11px;color:var(--ok);font-weight:600">Abonado $${o.abonadoUSD.toFixed(2)}</div>`}
            </div>
          </div>

          <div style="font-size:12.5px;margin-top:8px;padding:8px 10px;background:var(--bg);border-radius:10px;border:1px solid var(--border)">
            ${esc(o.productos)}
          </div>

          ${!o.esCerrado || (o.abonos && o.abonos.length > 0) ? `
            <div style="margin-top:8px">
              <div class="flex-between muted" style="font-size:11px">
                <span>Abonado: <strong>$${o.abonadoUSD.toFixed(2)}</strong> (${pct}%)</span>
                ${o.fechaLimite ? `<span>Límite: <strong>${esc(o.fechaLimite)}</strong></span>` : ''}
              </div>
              <div class="prog-track"><div class="prog-fill" style="width:${pct}%"></div></div>
            </div>
          ` : ''}

          ${o.abonos && o.abonos.length > 0 ? `
            <details style="margin-top:4px">
              <summary class="muted" style="cursor:pointer;font-size:11.5px">Ver historial de abonos (${o.abonos.length})</summary>
              <div style="margin-top:6px;space-y:4px">
                ${o.abonos.map((a) => `
                  <div class="flex-between" style="font-size:11.5px;padding:4px 0;border-bottom:1px solid var(--soft)">
                    <span class="muted">${esc(a.fecha)} · ${esc(a.metodoPago)}${a.referencia ? ` (${esc(a.referencia)})` : ''}</span>
                    <strong>$${Number(a.montoUSD).toFixed(2)}</strong>
                  </div>
                `).join('')}
              </div>
            </details>
          ` : ''}

          <div class="actions-row">
            ${!o.esCerrado ? `<button type="button" class="btn btn-accent btn-sm" data-act="abono" data-code="${esc(o.codigo)}">Registrar Abono</button>` : ''}
            ${!o.esCerrado ? `<button type="button" class="btn btn-soft btn-sm" data-act="add-items" data-code="${esc(o.codigo)}">+ Sumar Prenda</button>` : ''}
            ${isAdmin && !o.esCerrado && o.estado !== 'Pago parcial' ? `<button type="button" class="btn btn-dark btn-sm" data-act="confirm-web" data-code="${esc(o.codigo)}">Confirmar Pago</button>` : ''}
            <button type="button" class="btn btn-soft btn-sm" data-act="gen-pdf" data-code="${esc(o.codigo)}">Descargar PDF</button>
            ${!['Cancelado', 'Reembolsado'].includes(o.estado) ? `<button type="button" class="btn btn-soft btn-sm" data-act="edit" data-code="${esc(o.codigo)}">Editar</button>` : ''}
            ${o.reciboPdfUrl ? `<a href="${esc(o.reciboPdfUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-soft btn-sm">Drive ↗</a>` : ''}
            <a href="${waLink(o.telefono, waMsg)}" target="_blank" rel="noopener noreferrer" class="btn btn-soft btn-sm">WhatsApp</a>
            ${isAdmin && !['Cancelado', 'Reembolsado'].includes(o.estado) ? `<button type="button" class="btn btn-soft btn-sm" data-act="status" data-code="${esc(o.codigo)}">Estado / Guía</button>` : ''}
            ${isAdmin && !['Cancelado', 'Reembolsado', 'Enviado', 'Entregado'].includes(o.estado) ? `<button type="button" class="btn btn-danger btn-sm" data-act="cancel" data-code="${esc(o.codigo)}">Cancelar</button>` : ''}
          </div>
        </article>`;
      })
      .join('');
  }

  // ---- MODALES DE ACCIÓN ----

  function openModal(html) {
    $('modalSheet').innerHTML = html;
    $('modalBackdrop').classList.remove('hidden');
  }

  function closeModal() {
    $('modalBackdrop').classList.add('hidden');
    $('modalSheet').innerHTML = '';
  }

  function openAbonoModal(order) {
    openModal(`
      <div class="flex-between" style="margin-bottom:10px">
        <strong style="font-size:16px">Registrar Abono · <span class="mono" style="color:var(--accent)">${esc(order.codigo)}</span></strong>
        <button type="button" class="btn btn-soft btn-sm" id="mClose">✕</button>
      </div>
      <div class="muted" style="font-size:12.5px;margin-bottom:10px">${esc(order.cliente)} · Saldo pendiente: <strong style="color:var(--accent)">$${order.saldoPendienteUSD.toFixed(2)} USD</strong></div>
      <div id="mErr" class="alert alert-err hidden"></div>
      <div id="mOk" class="alert alert-ok hidden"></div>
      <div id="mForm">
        <div style="text-align:right;margin-bottom:8px">
          <button type="button" class="btn btn-soft btn-sm" id="mLiquidar">Liquidar saldo completo ($${order.saldoPendienteUSD.toFixed(2)})</button>
        </div>
        <div class="grid3">
          <div><label>Tasa BCV</label><input id="mTasa" type="number" step="0.01" value="${STATE.tasaBCV > 0 ? STATE.tasaBCV.toFixed(2) : ''}" /></div>
          <div><label>Monto en Bs</label><input id="mBs" type="number" step="0.01" placeholder="Opcional" /></div>
          <div><label>Monto USD *</label><input id="mUsd" type="number" step="0.01" min="0.01" /></div>
        </div>
        <div class="grid2" style="margin-top:8px">
          <div>
            <label>Método de Pago</label>
            <select id="mMetodo">
              <option>Pago Móvil</option><option>Zelle</option><option>Efectivo / Divisas</option><option>Binance / USDT</option><option>Transferencia</option>
            </select>
          </div>
          <div><label>Referencia</label><input id="mRef" placeholder="Últimos dígitos o Efectivo" /></div>
        </div>
        <div style="margin-top:8px"><label>Nota</label><input id="mNota" placeholder="Ej: 2do abono / Saldo final" /></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button type="button" class="btn btn-soft" id="mCancel">Cancelar</button>
          <button type="button" class="btn btn-accent" id="mSave">Guardar Abono</button>
        </div>
      </div>
    `);

    $('mClose').onclick = closeModal;
    $('mCancel').onclick = closeModal;
    $('mLiquidar').onclick = () => { $('mUsd').value = order.saldoPendienteUSD.toFixed(2); };
    const convBs = () => {
      const bs = parseFloat($('mBs').value) || 0;
      const t = parseFloat($('mTasa').value) || 0;
      if (bs > 0 && t > 0) $('mUsd').value = (bs / t).toFixed(2);
    };
    $('mBs').oninput = convBs;
    $('mTasa').oninput = convBs;

    $('mSave').onclick = async () => {
      $('mErr').classList.add('hidden');
      const btn = $('mSave');
      btn.disabled = true;
      btn.textContent = 'Guardando...';
      const res = await apiStaff('POST', {
        action: 'register_installment',
        codigo_pedido: order.codigo,
        monto_usd: parseFloat($('mUsd').value) || 0,
        monto_bs: parseFloat($('mBs').value) || 0,
        tasa_bcv: parseFloat($('mTasa').value) || 0,
        metodo_pago: $('mMetodo').value,
        referencia: $('mRef').value.trim(),
        nota: $('mNota').value.trim()
      });
      btn.disabled = false;
      btn.textContent = 'Guardar Abono';
      if (!res.ok) {
        $('mErr').textContent = res.message || 'No se pudo registrar el abono.';
        $('mErr').classList.remove('hidden');
        return;
      }
      const d = res.data;
      const wa = formatInstallmentWaText(d);
      $('mForm').classList.add('hidden');
      $('mOk').innerHTML = `
        <div><strong>✓ ${esc(res.message)}</strong></div>
        <div style="margin-top:4px">Nuevo saldo: <strong>$${Number(d.saldoPendienteUSD).toFixed(2)} USD</strong>${d.puntosAcreditados > 0 ? ` · +${d.puntosAcreditados} pts VIP` : ''}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:10px">
          <button type="button" class="btn btn-accent btn-sm" id="mDlPdf">Descargar PDF</button>
          <a href="${waLink(d.telefonoDisplay, wa)}" target="_blank" rel="noopener noreferrer" class="btn btn-dark btn-sm">Enviar texto WhatsApp</a>
          ${d.reciboPdfUrl ? `<a href="${esc(d.reciboPdfUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-soft btn-sm">Drive ↗</a>` : ''}
          <button type="button" class="btn btn-soft btn-sm" id="mDone">Cerrar</button>
        </div>`;
      $('mOk').classList.remove('hidden');
      $('mDlPdf').onclick = (ev) => downloadReceiptPdf(d.codigo_pedido, ev.currentTarget);
      $('mDone').onclick = closeModal;
      syncPanel({ skipCatalog: true });
    };
  }

  function openAddItemsModal(order) {
    STATE.addItemsCart = [];
    const catOpts = STATE.catalog
      .map((p, i) => `<option value="${i}">${esc(p.nombre)} — $${Number(p.precioUSD).toFixed(2)} (Disp: ${p.stockTotal})</option>`)
      .join('');
    openModal(`
      <div class="flex-between" style="margin-bottom:8px">
        <strong style="font-size:16px">+ Sumar Prenda · <span class="mono" style="color:var(--accent)">${esc(order.codigo)}</span></strong>
        <button type="button" class="btn btn-soft btn-sm" id="mClose">✕</button>
      </div>
      <div class="muted" style="font-size:12px;margin-bottom:10px">${esc(order.cliente)} · Total actual: $${order.totalUSD.toFixed(2)} · Saldo: $${order.saldoPendienteUSD.toFixed(2)}</div>
      <div id="mErr" class="alert alert-err hidden"></div>
      <div id="mForm">
        <div class="grid2">
          <div><label>Producto</label><select id="mProd">${catOpts}</select></div>
          <div><label>Talla / Stock</label><select id="mTalla"></select></div>
        </div>
        <div class="grid3" style="margin-top:8px">
          <div><label>Cantidad</label><input id="mQty" type="number" min="1" value="1" /></div>
          <div><label>Precio USD</label><input id="mPrec" type="number" step="0.01" min="0.01" /></div>
          <div style="display:flex;align-items:flex-end"><button type="button" class="btn btn-dark btn-full btn-sm" id="mAddBtn">+ Sumar</button></div>
        </div>
        <details style="margin-top:8px">
          <summary style="cursor:pointer;font-size:11.5px;color:var(--accent);font-weight:600">+ Artículo manual</summary>
          <div class="grid3" style="margin-top:6px">
            <div><label>Nombre</label><input id="mManNom" /></div>
            <div><label>Talla</label><input id="mManTal" value="Única" /></div>
            <div><label>Precio USD</label><input id="mManPre" type="number" step="0.01" /></div>
          </div>
          <div style="text-align:right;margin-top:6px"><button type="button" class="btn btn-soft btn-sm" id="mAddManBtn">Agregar manual</button></div>
        </details>
        <div id="mCart" style="margin-top:8px"></div>
        <div class="grid2" style="margin-top:8px">
          <div><label>Abono extra hoy (USD, opcional)</label><input id="mAbEx" type="number" step="0.01" min="0" value="0" /></div>
          <div><label>Referencia (si abona hoy)</label><input id="mAbRef" /></div>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
          <button type="button" class="btn btn-soft" id="mCancel">Cancelar</button>
          <button type="button" class="btn btn-accent" id="mSave">Unificar a Esta Venta</button>
        </div>
      </div>
    `);

    $('mClose').onclick = closeModal;
    $('mCancel').onclick = closeModal;

    const syncTallas = () => {
      const p = STATE.catalog[parseInt($('mProd').value, 10)];
      if (!p) return;
      $('mPrec').value = Number(p.precioUSD).toFixed(2);
      $('mTalla').innerHTML = (p.tallas || []).map((t) => `<option value="${esc(t.talla)}">${esc(t.talla)} (${t.qty})</option>`).join('');
    };
    $('mProd').onchange = syncTallas;
    syncTallas();

    const renderMCart = () => {
      $('mCart').innerHTML = STATE.addItemsCart.length
        ? STATE.addItemsCart
            .map((it, i) => `<div class="cart-row"><span><strong>${it.cantidad}x ${esc(it.nombre)}</strong> (${esc(it.talla || 'Única')})</span><span>$${(it.precio_usd * it.cantidad).toFixed(2)} <button type="button" class="btn btn-soft btn-sm" data-rm-m="${i}">✕</button></span></div>`)
            .join('')
        : '<p class="muted" style="font-size:12px">Agrega al menos 1 producto.</p>';
      $('mCart').querySelectorAll('[data-rm-m]').forEach((b) => {
        b.onclick = () => { STATE.addItemsCart.splice(Number(b.dataset.rmM), 1); renderMCart(); };
      });
    };
    renderMCart();

    $('mAddBtn').onclick = () => {
      const p = STATE.catalog[parseInt($('mProd').value, 10)];
      if (!p) return;
      STATE.addItemsCart.push({
        id: p.id,
        nombre: p.nombre,
        talla: $('mTalla').value,
        cantidad: parseInt($('mQty').value, 10) || 1,
        precio_usd: parseFloat($('mPrec').value) || p.precioUSD,
        descontar_stock: true
      });
      renderMCart();
    };
    $('mAddManBtn').onclick = () => {
      const n = $('mManNom').value.trim();
      const pr = parseFloat($('mManPre').value);
      if (!n || !(pr > 0)) return;
      STATE.addItemsCart.push({ id: '', nombre: n, talla: $('mManTal').value.trim(), cantidad: 1, precio_usd: pr, descontar_stock: false });
      $('mManNom').value = '';
      $('mManPre').value = '';
      renderMCart();
    };

    $('mSave').onclick = async () => {
      $('mErr').classList.add('hidden');
      if (!STATE.addItemsCart.length) {
        $('mErr').textContent = 'Agrega al menos 1 producto.';
        $('mErr').classList.remove('hidden');
        return;
      }
      const btn = $('mSave');
      btn.disabled = true;
      btn.textContent = 'Actualizando...';
      const res = await apiStaff('POST', {
        action: 'add_items_to_order',
        codigo_pedido: order.codigo,
        items: STATE.addItemsCart,
        abono_adicional_usd: parseFloat($('mAbEx').value) || 0,
        referencia: $('mAbRef').value.trim()
      });
      btn.disabled = false;
      btn.textContent = 'Unificar a Esta Venta';
      if (!res.ok) {
        $('mErr').textContent = res.message || 'No se pudo actualizar.';
        $('mErr').classList.remove('hidden');
        return;
      }
      closeModal();
      showToast(res.message || 'Productos unificados.');
      syncPanel();
    };
  }

  function openStatusModal(order) {
    const states = ['Pago en revisión', 'Pago confirmado', 'En preparación', 'Enviado', 'Entregado', 'Reembolsado'];
    openModal(`
      <div class="flex-between" style="margin-bottom:10px">
        <strong style="font-size:16px">Estado y Guía · <span class="mono">${esc(order.codigo)}</span></strong>
        <button type="button" class="btn btn-soft btn-sm" id="mClose">✕</button>
      </div>
      <div id="mErr" class="alert alert-err hidden"></div>
      <div style="margin-bottom:8px">
        <label>Nuevo Estado</label>
        <select id="mEstado">${states.map((s) => `<option value="${esc(s)}" ${s === order.estado ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select>
      </div>
      <div style="margin-bottom:8px"><label>Número de Guía (opcional)</label><input id="mGuia" value="${esc(order.guia || '')}" placeholder="Ej: MRW-123456" /></div>
      <div style="margin-bottom:12px"><label>Motivo / Nota</label><input id="mMotivo" placeholder="Opcional" /></div>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button type="button" class="btn btn-soft" id="mCancel">Cancelar</button>
        <button type="button" class="btn btn-dark" id="mSave">Actualizar</button>
      </div>
    `);
    $('mClose').onclick = closeModal;
    $('mCancel').onclick = closeModal;
    $('mSave').onclick = async () => {
      const btn = $('mSave');
      btn.disabled = true;
      const target = $('mEstado').value;
      const act = target === 'Reembolsado' ? 'refund_order' : 'update_status';
      const res = await apiStaff('POST', {
        action: act,
        codigo_pedido: order.codigo,
        estado: target,
        guia: $('mGuia').value.trim(),
        motivo: $('mMotivo').value.trim()
      });
      btn.disabled = false;
      if (!res.ok) {
        $('mErr').textContent = res.message || 'No se pudo actualizar.';
        $('mErr').classList.remove('hidden');
        return;
      }
      closeModal();
      showToast(res.message || 'Estado actualizado.');
      syncPanel({ skipCatalog: true });
    };
  }

  function parseOrderItemsForEdit(order) {
    const reservedPool = Array.isArray(order.reservedItems)
      ? order.reservedItems.map((r) => ({ ...r, used: false }))
      : [];
    const parts = String(order.productos || '')
      .split(/\s*\|\s*/)
      .map((s) => s.trim())
      .filter(Boolean);

    const parsed = [];
    for (const seg of parts) {
      let rest = seg;
      let cantidad = 1;
      const qtyM = rest.match(/^(\d+)\s*x\s+/i);
      if (qtyM) {
        cantidad = Math.max(1, parseInt(qtyM[1], 10) || 1);
        rest = rest.slice(qtyM[0].length);
      }
      let precio = 0;
      const prM = rest.match(/\[\$([0-9]+(?:[.,][0-9]+)?)\]\s*$/);
      if (prM) {
        precio = parseFloat(prM[1].replace(',', '.')) || 0;
        rest = rest.slice(0, prM.index).trim();
      }
      let talla = '';
      const talM = rest.match(/\(Talla:\s*([^)]+)\)\s*$/i);
      if (talM) {
        talla = talM[1].trim();
        rest = rest.slice(0, talM.index).trim();
      }
      const nombre = rest.trim() || seg;
      const nomLow = nombre.toLowerCase();
      const talLow = talla.toLowerCase();

      // Buscar coincidencia con reservas activas o catálogo en vivo para preservar ID de inventario
      let matchedId = '';
      let descontarStock = false;
      const resMatch = reservedPool.find(
        (r) => !r.used && r.nombre.toLowerCase() === nomLow && (!talLow || r.talla.toLowerCase() === talLow || r.talla === '')
      );
      if (resMatch) {
        resMatch.used = true;
        matchedId = resMatch.id;
        descontarStock = true;
        if (!talla && resMatch.talla) talla = resMatch.talla;
      } else {
        const catMatch = STATE.catalog.find((c) => c.nombre.toLowerCase() === nomLow);
        if (catMatch) {
          matchedId = catMatch.id;
          descontarStock = reservedPool.length === 0 ? false : true;
          if (!(precio > 0)) precio = Number(catMatch.precioUSD) || 0;
        }
      }

      parsed.push({
        id: matchedId,
        nombre,
        talla,
        cantidad,
        precio_usd: precio > 0 ? precio : 0,
        descontar_stock: descontarStock
      });
    }
    return parsed;
  }

  function openEditOrderModal(order) {
    const isAdmin = STATE.user?.role === 'ADMIN';
    const canEditItems = isAdmin && !order.esCerrado;
    const editItems = canEditItems ? parseOrderItemsForEdit(order) : [];
    const subParsed = editItems.reduce((a, b) => a + b.precio_usd * b.cantidad, 0);
    const diffInitial = Math.round((subParsed - Number(order.totalUSD || 0)) * 100) / 100;
    const initDesc = diffInitial > 0.009 ? diffInitial : 0;
    const initEnvio = diffInitial < -0.009 ? Math.abs(diffInitial) : 0;

    const agencias = [
      'Retiro en Tienda',
      'Delivery Local',
      'MRW (Cobro en Destino)',
      'Zoom (Cobro en Destino)',
      'Tealca (Cobro en Destino)'
    ];
    if (order.agencia && !agencias.includes(order.agencia)) {
      agencias.unshift(order.agencia);
    }

    openModal(`
      <div class="flex-between" style="margin-bottom:10px">
        <strong style="font-size:16px">Editar Venta · <span class="mono" style="color:var(--accent)">${esc(order.codigo)}</span></strong>
        <button type="button" class="btn btn-soft btn-sm" id="mClose">✕</button>
      </div>
      <div class="muted" style="font-size:12px;margin-bottom:10px">
        Estado: <strong>${esc(order.estado)}</strong> · Total actual: <strong>$${order.totalUSD.toFixed(2)}</strong> · Abonado: <strong>$${order.abonadoUSD.toFixed(2)}</strong>
      </div>
      <div id="mErr" class="alert alert-err hidden"></div>

      <div class="grid2">
        <div><label>Cliente *</label><input id="eCli" value="${esc(order.cliente || '')}" /></div>
        <div><label>WhatsApp</label><input id="eTel" type="tel" value="${esc(order.telefono || '')}" placeholder="04121234567" /></div>
      </div>
      <div class="grid2" style="margin-top:8px">
        <div>
          <label>Modalidad Entrega</label>
          <select id="eAg">${agencias.map((a) => `<option value="${esc(a)}" ${a === order.agencia ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>
        </div>
        <div><label>Fecha Límite</label><input id="eLim" type="date" value="${esc(order.fechaLimite || '')}" /></div>
      </div>
      <div style="margin-top:8px"><label>Dirección / Destino</label><input id="eDir" value="${esc(order.direccion || '')}" /></div>
      <div class="${isAdmin ? 'grid2' : ''}" style="margin-top:8px">
        ${isAdmin ? `<div><label>Vendedor (ADMIN)</label><input id="eVend" value="${esc(order.vendedor || '')}" /></div>` : ''}
        <div><label>Nota interna</label><input id="eNota" value="${esc(order.nota || '')}" placeholder="Opcional" /></div>
      </div>

      ${canEditItems ? `
        <div style="margin-top:12px;padding-top:10px;border-top:1px dashed var(--border)">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--accent);font-weight:700;font-size:12.5px;margin-bottom:8px">
            <input id="eModItems" type="checkbox" style="width:auto" />
            Modificar prendas, tallas, precios o descuento/envío (recalcula stock y saldo)
          </label>
          <div id="eItemsPanel" class="hidden">
            <div id="eItemsList"></div>
            <div style="margin-top:8px;padding:10px;background:var(--card);border:1px solid var(--border);border-radius:12px">
              <div style="font-size:11.5px;font-weight:700;color:var(--muted);margin-bottom:6px">+ Agregar prenda del catálogo</div>
              <input id="eSearchCat" type="search" placeholder="Filtrar producto..." style="margin-bottom:6px" />
              <div class="grid2">
                <div><select id="eCatProd"></select></div>
                <div><select id="eCatTalla"></select></div>
              </div>
              <div class="grid3" style="margin-top:6px">
                <div><input id="eCatQty" type="number" min="1" max="50" value="1" /></div>
                <div><input id="eCatPrec" type="number" step="0.01" min="0.01" /></div>
                <div><button type="button" class="btn btn-dark btn-full btn-sm" id="eAddCatBtn">+ Agregar</button></div>
              </div>
              <details style="margin-top:8px">
                <summary style="cursor:pointer;font-size:11.5px;color:var(--accent);font-weight:600">+ Artículo manual</summary>
                <div class="grid3" style="margin-top:6px">
                  <input id="eManNom" placeholder="Nombre" />
                  <input id="eManTal" placeholder="Talla" />
                  <input id="eManPre" type="number" step="0.01" placeholder="USD" />
                </div>
                <div style="text-align:right;margin-top:6px"><button type="button" class="btn btn-soft btn-sm" id="eAddManBtn">Añadir manual</button></div>
              </details>
            </div>
            <div class="grid2" style="margin-top:8px">
              <div><label>Descuento (USD)</label><input id="eDesc" type="number" step="0.01" min="0" value="${initDesc.toFixed(2)}" /></div>
              <div><label>Envío / Delivery (USD)</label><input id="eEnvio" type="number" step="0.01" min="0" value="${initEnvio.toFixed(2)}" /></div>
            </div>
            <div id="eTotalsBox" style="margin-top:8px;padding:8px 10px;background:var(--card);border:1px solid var(--border);border-radius:10px;font-size:12px"></div>
          </div>
        </div>
      ` : ''}

      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
        <button type="button" class="btn btn-soft" id="mCancel">Cancelar</button>
        <button type="button" class="btn btn-accent" id="mSave">Guardar Cambios</button>
      </div>
    `);

    $('mClose').onclick = closeModal;
    $('mCancel').onclick = closeModal;

    if (canEditItems) {
      let filteredEditCat = STATE.catalog.slice();

      const updateEditTotals = () => {
        const sub = editItems.reduce((a, b) => a + Number(b.precio_usd || 0) * Number(b.cantidad || 0), 0);
        const desc = Math.max(0, parseFloat($('eDesc').value) || 0);
        const env = Math.max(0, parseFloat($('eEnvio').value) || 0);
        const tot = Math.max(0, Math.round((sub - desc + env) * 100) / 100);
        const sal = Math.round((tot - order.abonadoUSD) * 100) / 100;
        const invalidBelowPaid = tot + 0.001 < order.abonadoUSD;
        $('eTotalsBox').innerHTML = `
          <div class="flex-between">
            <span>Nuevo Total: <strong>$${tot.toFixed(2)} USD</strong></span>
            <span>Abonado: <strong>$${order.abonadoUSD.toFixed(2)}</strong></span>
            <span style="color:${invalidBelowPaid ? 'var(--err)' : 'var(--accent)'};font-weight:700">
              ${invalidBelowPaid ? 'Total menor a lo abonado' : `Nuevo Saldo: $${Math.max(0, sal).toFixed(2)}`}
            </span>
          </div>
        `;
      };

      const renderEditItems = () => {
        const box = $('eItemsList');
        if (!editItems.length) {
          box.innerHTML = '<p class="muted" style="font-size:12px">Agrega al menos 1 prenda.</p>';
          updateEditTotals();
          return;
        }
        box.innerHTML = editItems
          .map(
            (it, idx) => `
          <div class="cart-row" style="flex-direction:column;align-items:stretch;gap:6px">
            <div class="flex-between">
              <div>
                <strong>${esc(it.nombre)}</strong>
                ${it.talla ? `<span class="muted">(${esc(it.talla)})</span>` : ''}
                <span class="badge ${it.descontar_stock ? 'badge-accent' : ''}">${it.descontar_stock ? 'Stock' : 'Manual'}</span>
              </div>
              <button type="button" class="btn btn-danger btn-sm" data-e-rm="${idx}">✕</button>
            </div>
            <div class="grid2">
              <div><label>Cant.</label><input type="number" min="1" max="50" value="${it.cantidad}" data-e-qty="${idx}" /></div>
              <div><label>Precio Unit. (USD)</label><input type="number" step="0.01" min="0.01" value="${Number(it.precio_usd || 0).toFixed(2)}" data-e-pr="${idx}" /></div>
            </div>
          </div>`
          )
          .join('');

        box.querySelectorAll('[data-e-rm]').forEach((b) => {
          b.onclick = () => {
            editItems.splice(Number(b.dataset.eRm), 1);
            renderEditItems();
          };
        });
        box.querySelectorAll('[data-e-qty]').forEach((inp) => {
          inp.oninput = () => {
            editItems[Number(inp.dataset.eQty)].cantidad = Math.max(1, parseInt(inp.value, 10) || 1);
            updateEditTotals();
          };
        });
        box.querySelectorAll('[data-e-pr]').forEach((inp) => {
          inp.oninput = () => {
            editItems[Number(inp.dataset.ePr)].precio_usd = Math.max(0, parseFloat(inp.value) || 0);
            updateEditTotals();
          };
        });
        updateEditTotals();
      };

      const syncEditCatTallas = () => {
        const p = filteredEditCat[parseInt($('eCatProd').value, 10)];
        if (!p) {
          $('eCatTalla').innerHTML = '';
          return;
        }
        $('eCatPrec').value = Number(p.precioUSD).toFixed(2);
        $('eCatTalla').innerHTML = (p.tallas || [])
          .map((t) => `<option value="${esc(t.talla)}">${esc(t.talla)} (${t.qty})</option>`)
          .join('');
      };

      const filterEditCat = () => {
        const q = ($('eSearchCat').value || '').trim().toLowerCase();
        filteredEditCat = q ? STATE.catalog.filter((p) => `${p.id} ${p.nombre}`.toLowerCase().includes(q)) : STATE.catalog.slice();
        $('eCatProd').innerHTML = filteredEditCat.length
          ? filteredEditCat.map((p, i) => `<option value="${i}">${esc(p.nombre)} — $${Number(p.precioUSD).toFixed(2)} (Disp: ${p.stockTotal})</option>`).join('')
          : '<option value="">Sin coincidencias</option>';
        syncEditCatTallas();
      };

      $('eModItems').onchange = () => {
        $('eItemsPanel').classList.toggle('hidden', !$('eModItems').checked);
      };
      $('eSearchCat').oninput = filterEditCat;
      $('eCatProd').onchange = syncEditCatTallas;
      $('eDesc').oninput = updateEditTotals;
      $('eEnvio').oninput = updateEditTotals;

      $('eAddCatBtn').onclick = () => {
        const p = filteredEditCat[parseInt($('eCatProd').value, 10)];
        if (!p) return;
        editItems.push({
          id: p.id,
          nombre: p.nombre,
          talla: $('eCatTalla').value,
          cantidad: Math.max(1, parseInt($('eCatQty').value, 10) || 1),
          precio_usd: parseFloat($('eCatPrec').value) || p.precioUSD,
          descontar_stock: true
        });
        renderEditItems();
      };

      $('eAddManBtn').onclick = () => {
        const nom = $('eManNom').value.trim();
        const pr = parseFloat($('eManPre').value);
        if (!nom || !(pr > 0)) return;
        editItems.push({ id: '', nombre: nom, talla: $('eManTal').value.trim(), cantidad: 1, precio_usd: pr, descontar_stock: false });
        $('eManNom').value = '';
        $('eManTal').value = '';
        $('eManPre').value = '';
        renderEditItems();
      };

      filterEditCat();
      renderEditItems();
    }

    $('mSave').onclick = async () => {
      $('mErr').classList.add('hidden');
      const cli = $('eCli').value.trim();
      if (cli.length < 2) {
        $('mErr').textContent = 'Ingresa el nombre del cliente (mínimo 2 caracteres).';
        $('mErr').classList.remove('hidden');
        return;
      }

      const payload = {
        action: 'edit_order',
        codigo_pedido: order.codigo,
        cliente: cli,
        telefono: $('eTel').value.trim(),
        agencia_envio: $('eAg').value,
        direccion: $('eDir').value.trim() || 'Retiro en Tienda',
        fecha_limite: $('eLim').value,
        nota: $('eNota').value.trim()
      };
      if (isAdmin && $('eVend')) {
        payload.vendedor = $('eVend').value.trim();
      }
      if (canEditItems && $('eModItems')?.checked) {
        if (!editItems.length) {
          $('mErr').textContent = 'Debes dejar al menos 1 producto en la venta.';
          $('mErr').classList.remove('hidden');
          return;
        }
        payload.replace_items = true;
        payload.items = editItems;
        payload.descuento_usd = parseFloat($('eDesc').value) || 0;
        payload.envio_usd = parseFloat($('eEnvio').value) || 0;
      }

      const btn = $('mSave');
      btn.disabled = true;
      btn.textContent = 'Guardando...';
      const res = await apiStaff('POST', payload);
      btn.disabled = false;
      btn.textContent = 'Guardar Cambios';
      if (!res.ok) {
        $('mErr').textContent = res.message || 'No se pudo editar la venta.';
        $('mErr').classList.remove('hidden');
        return;
      }
      closeModal();
      showToast(res.message || 'Venta actualizada.');
      syncPanel({ skipCatalog: !payload.replace_items });
    };
  }

  // ---- GESTIÓN DE EQUIPO (ADMIN ONLY) ----

  async function loadStaffUsers() {
    const res = await apiStaff('POST', { action: 'manage_staff', operacion: 'list' });
    if (!res.ok) return;
    STATE.staffUsers = res.data?.users || [];
    const box = $('staffList');
    if (!STATE.staffUsers.length) {
      box.innerHTML = '<p class="muted" style="font-size:12.5px">Aún no hay usuarios creados en Staff_Users.</p>';
      return;
    }
    box.innerHTML = STATE.staffUsers
      .map(
        (u) => `
      <div class="flex-between" style="padding:8px 0;border-bottom:1px solid var(--soft)">
        <div>
          <strong>${esc(u.username)}</strong> · ${esc(u.nombre)}
          <span class="muted" style="font-size:12px">(${esc(u.vendedorId)})</span>
          <span class="badge ${u.role === 'ADMIN' ? 'badge-accent' : ''}">${esc(u.role)}</span>
          ${!u.activo ? '<span class="badge badge-err">Inactivo</span>' : ''}
        </div>
        <button type="button" class="btn btn-soft btn-sm" data-toggle-staff="${esc(u.username)}" data-next="${!u.activo}">
          ${u.activo ? 'Desactivar' : 'Activar'}
        </button>
      </div>`
      )
      .join('');
    box.querySelectorAll('[data-toggle-staff]').forEach((b) => {
      b.onclick = async () => {
        const r = await apiStaff('POST', {
          action: 'manage_staff',
          operacion: 'toggle',
          username: b.dataset.toggleStaff,
          activo: b.dataset.next === 'true'
        });
        showToast(r.message || 'Actualizado.');
        loadStaffUsers();
      };
    });
  }

  // ---- EVENTOS ----

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginErr').classList.add('hidden');
    const btn = $('btnLogin');
    btn.disabled = true;
    btn.textContent = 'Verificando...';
    const res = await apiStaff('POST', {
      action: 'login',
      username: $('loginUser').value.trim(),
      password: $('loginPass').value
    });
    btn.disabled = false;
    btn.textContent = 'Iniciar Sesión';
    if (!res.ok) {
      $('loginErr').textContent = res.message || 'Credenciales incorrectas.';
      $('loginErr').classList.remove('hidden');
      return;
    }
    $('loginPass').value = '';
    await Promise.all([syncPanel(), loadBcvRate()]);
  });

  $('btnLogout').onclick = async () => {
    clearPosDraft(true);
    STATE.draftRestoredUser = null;
    await apiStaff('POST', { action: 'logout' });
    STATE.user = null;
    $('appView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    showToast('Sesión cerrada.');
  };

  $('btnClearDraft')?.addEventListener('click', () => {
    if (STATE.cart.length > 0 && !confirm('¿Limpiar el borrador actual de Nueva Venta?')) return;
    clearPosDraft(true);
    showToast('Borrador limpiado.');
  });

  $('btnRefresh').onclick = () => {
    syncPanel();
    showToast('Panel sincronizado.');
  };

  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.onclick = () => switchTab(b.dataset.tab);
  });

  document.querySelectorAll('[data-kpi-filter]').forEach((k) => {
    k.onclick = () => {
      STATE.filter = k.dataset.kpiFilter;
      document.querySelectorAll('.filter-btn').forEach((fb) => {
        fb.className = `btn btn-sm filter-btn ${fb.dataset.filter === STATE.filter ? 'btn-dark' : 'btn-soft'}`;
      });
      switchTab('ventas');
      syncPanel({ skipCatalog: true });
    };
  });

  document.querySelectorAll('.filter-btn').forEach((fb) => {
    fb.onclick = () => {
      STATE.filter = fb.dataset.filter;
      document.querySelectorAll('.filter-btn').forEach((x) => {
        x.className = `btn btn-sm filter-btn ${x.dataset.filter === STATE.filter ? 'btn-dark' : 'btn-soft'}`;
      });
      syncPanel({ skipCatalog: true });
    };
  });

  let searchTimer = null;
  $('ordersSearch').oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      STATE.searchQ = $('ordersSearch').value.trim();
      syncPanel({ skipCatalog: true });
    }, 300);
  };

  $('posSearchProd').oninput = filterCatalogOptions;
  $('posSelProd').onchange = onSelectPosProduct;
  $('posDesc').oninput = () => { recalcPos(); savePosDraft(); };
  $('posEnvio').oninput = () => { recalcPos(); savePosDraft(); };
  $('posModoPago').onchange = () => { recalcPos(); savePosDraft(); };
  $('posAbonoUsd').oninput = () => { recalcPos(); savePosDraft(); };
  const syncPosBs = () => {
    const bs = parseFloat($('posBs').value) || 0;
    const t = parseFloat($('posTasa').value) || 0;
    if (bs > 0 && t > 0) {
      $('posAbonoUsd').value = (bs / t).toFixed(2);
      recalcPos();
    }
    savePosDraft();
  };
  $('posBs').oninput = syncPosBs;
  $('posTasa').oninput = syncPosBs;

  ['posCliente', 'posTel', 'posAgencia', 'posDir', 'posVend', 'posMetodo', 'posFechaLim', 'posRef', 'posNota'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('input', savePosDraft);
    el.addEventListener('change', savePosDraft);
  });

  $('btnAddCatItem').onclick = () => {
    const p = STATE.filteredCatalog[parseInt($('posSelProd').value, 10)];
    if (!p) return showToast('Selecciona un producto válido.');
    STATE.pendingSaleRequestId = null;
    STATE.cart.push({
      id: p.id,
      nombre: p.nombre,
      talla: $('posSelTalla').value,
      cantidad: parseInt($('posQty').value, 10) || 1,
      precio_usd: parseFloat($('posPrecio').value) || p.precioUSD,
      descontar_stock: true
    });
    renderPosCart();
  };

  $('btnAddManItem').onclick = () => {
    const nom = $('posManNom').value.trim();
    const pr = parseFloat($('posManPrecio').value);
    if (!nom || !(pr > 0)) return showToast('Indica nombre y precio USD.');
    STATE.pendingSaleRequestId = null;
    STATE.cart.push({ id: '', nombre: nom, talla: $('posManTalla').value.trim(), cantidad: 1, precio_usd: pr, descontar_stock: false });
    $('posManNom').value = '';
    $('posManTalla').value = '';
    $('posManPrecio').value = '';
    renderPosCart();
  };

  $('posCartList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-rm-cart]');
    if (!btn) return;
    STATE.pendingSaleRequestId = null;
    STATE.cart.splice(Number(btn.dataset.rmCart), 1);
    renderPosCart();
  });

  $('btnSubmitSale').onclick = submitDirectSale;

  $('ordersList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const code = btn.dataset.code;
    const act = btn.dataset.act;
    const order = STATE.orders.find((o) => o.codigo === code);
    if (!order) return;

    if (act === 'abono') return openAbonoModal(order);
    if (act === 'add-items') return openAddItemsModal(order);
    if (act === 'edit') return openEditOrderModal(order);
    if (act === 'status') return openStatusModal(order);

    if (act === 'gen-pdf') {
      await downloadReceiptPdf(code, btn);
      return;
    }

    if (act === 'confirm-web') {
      if (!confirm(`¿Confirmar pago total del pedido ${code} ($${order.totalUSD.toFixed(2)}) y acreditar puntos VIP?`)) return;
      btn.disabled = true;
      const r = await apiStaff('POST', { action: 'confirm_payment', codigo_pedido: code });
      btn.disabled = false;
      showToast(r.message || (r.ok ? 'Pago confirmado.' : 'Error.'));
      syncPanel({ skipCatalog: true });
      return;
    }

    if (act === 'cancel') {
      const motivo = prompt(`Motivo para cancelar ${code} (devuelve el stock reservado):`, 'Cancelado desde panel /admin');
      if (motivo === null) return;
      btn.disabled = true;
      const r = await apiStaff('POST', { action: 'cancel_order', codigo_pedido: code, motivo });
      btn.disabled = false;
      showToast(r.message || (r.ok ? 'Pedido cancelado.' : 'Error.'));
      syncPanel();
    }
  });

  $('btnSaveStaff').onclick = async () => {
    const msg = $('staffMsg');
    msg.classList.add('hidden');
    const res = await apiStaff('POST', {
      action: 'manage_staff',
      operacion: 'upsert',
      username: $('stUser').value.trim(),
      nombre: $('stNom').value.trim(),
      vendedor_id: $('stVend').value.trim(),
      role: $('stRol').value,
      password: $('stPass').value
    });
    msg.textContent = res.message || (res.ok ? 'Guardado.' : 'Error.');
    msg.className = `alert ${res.ok ? 'alert-ok' : 'alert-err'}`;
    if (res.ok) {
      $('stPass').value = '';
      loadStaffUsers();
    }
  };

  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });

  // Inicialización
  renderPosCart();
  syncPanel().then((ok) => {
    if (ok) loadBcvRate();
  });
})();
