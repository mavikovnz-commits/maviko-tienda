'use strict';

const { signBridgeEnvelope, isValidSecret, MIN_SECRET_LENGTH } = require('./security');

async function callAppsScript(action, payload = {}, options = {}) {
  const webhookUrl = options.webhookUrl || process.env.APPS_SCRIPT_WEBHOOK_URL;
  const bridgeSecret = options.bridgeSecret || process.env.APPS_SCRIPT_BRIDGE_SECRET;
  const adminSecret = options.adminSecret || null;
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = options.timeoutMs || 15000;

  if (!webhookUrl) {
    const err = new Error('APPS_SCRIPT_WEBHOOK_URL no está configurada en las variables de entorno.');
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  if (!isValidSecret(bridgeSecret)) {
    const err = new Error(`APPS_SCRIPT_BRIDGE_SECRET debe estar configurada con al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }
  if (adminSecret !== null && !isValidSecret(adminSecret)) {
    const err = new Error(`ADMIN_API_SECRET debe estar configurada con al menos ${MIN_SECRET_LENGTH} caracteres.`);
    err.code = 'CONFIG_MISSING';
    throw err;
  }

  const envelope = signBridgeEnvelope(action, payload, bridgeSecret, adminSecret);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetchImpl(webhookUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'application/json'
      },
      body: JSON.stringify(envelope),
      signal: controller.signal
    });

    const rawText = await resp.text();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const err = new Error(`Respuesta no JSON desde Apps Script (HTTP ${resp.status}).`);
      err.code = 'BAD_BACKEND_RESPONSE';
      throw err;
    }

    if (!resp.ok || !parsed || typeof parsed !== 'object' || !parsed.status) {
      const err = new Error(parsed?.message || `Error en Apps Script (HTTP ${resp.status}).`);
      err.code = parsed?.status || 'BACKEND_ERROR';
      err.backendResponse = parsed;
      throw err;
    }

    return parsed;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  callAppsScript
};
