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
    pendingSaleRequestId: null
  };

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
      vendInput.value = STATE.user.vendedorId || STATE.user.username;
      vendInput.readOnly = !isAdmin;
      vendInput.title = isAdmin ? 'Puedes asignar cualquier vendedor' : 'Atribuido automáticamente a tu usuario';
    }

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

  function renderPosCart() {
    const box = $('posCartList');
    if (!STATE.cart.length) {
      box.innerHTML = '<p class="muted" style="font-size:12px;margin:4px 0 0">Aún no has agregado productos.</p>';
      recalcPos();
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

    // Reset formulario
    STATE.cart = [];
    $('posCliente').value = '';
    $('posTel').value = '';
    $('posRef').value = '';
    $('posNota').value = '';
    $('posDesc').value = '0';
    $('posEnvio').value = '0';
    $('posBs').value = '';
    $('posAbonoUsd').value = '0';
    renderPosCart();
    syncPanel();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---- LISTADO DE VENTAS Y ABONOS ----

  function statusBadgeClass(estado) {
    if (['Pago confirmado', 'En preparación', 'Enviado', 'Entregado'].includes(estado)) return 'badge-ok';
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
    await apiStaff('POST', { action: 'logout' });
    STATE.user = null;
    $('appView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    showToast('Sesión cerrada.');
  };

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
  $('posDesc').oninput = recalcPos;
  $('posEnvio').oninput = recalcPos;
  $('posModoPago').onchange = recalcPos;
  $('posAbonoUsd').oninput = recalcPos;
  const syncPosBs = () => {
    const bs = parseFloat($('posBs').value) || 0;
    const t = parseFloat($('posTasa').value) || 0;
    if (bs > 0 && t > 0) {
      $('posAbonoUsd').value = (bs / t).toFixed(2);
      recalcPos();
    }
  };
  $('posBs').oninput = syncPosBs;
  $('posTasa').oninput = syncPosBs;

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
