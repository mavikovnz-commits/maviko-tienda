'use strict';

const crypto = require('crypto');
const {
  checkRateLimit,
  timingSafeEqualStr,
  safeLogError
} = require('./_lib/security');
const {
  setEphemeralFlag,
  hasEphemeralFlag
} = require('./_lib/rateLimitStore');
const {
  fetchCatalog,
  fetchAuthoritativeBCVRate
} = require('./_lib/catalog');
const { runConciergeQuery } = require('./_lib/conciergeEngine');
const { cleanText } = require('./_lib/validation');

const MAX_WEBHOOK_BYTES = 128 * 1024;
const GRAPH_API_VERSION = 'v22.0';
const DEFAULT_HUMAN_PAUSE_MINUTES = 30;
const DEDUP_TTL_MS = 15 * 60 * 1000;
const COMMENT_DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const BOT_ECHO_TTL_MS = 5 * 60 * 1000;
const GRAPH_TIMEOUT_MS = 8000;

const COMMENT_KEYWORD_REGEX =
  /\b(info|informacion|información|precio|precios|catalogo|catálogo|disponible|talla|tallas|50\/50|50%|quiero|cuanto|cuánto|link|enlace|envio|envío|envios|envíos|comprar)\b/i;

function readRawBody(req, maxBytes = MAX_WEBHOOK_BYTES) {
  if (req.rawBody !== undefined && req.rawBody !== null) {
    const buf = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody), 'utf8');
    if (buf.length > maxBytes) {
      const err = new Error('Payload excede límite.');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    return Promise.resolve(buf);
  }
  if (req.body !== undefined && req.body !== null) {
    const buf = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? Buffer.from(req.body, 'utf8')
        : Buffer.from(JSON.stringify(req.body), 'utf8');
    if (buf.length > maxBytes) {
      const err = new Error('Payload excede límite.');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    return Promise.resolve(buf);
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
        const err = new Error('Payload excede límite.');
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function verifyMetaHubSignature(rawBodyBuffer, signatureHeader, appSecret) {
  if (!appSecret || String(appSecret).trim().length < 16) return false;
  const sig = String(signatureHeader || '').trim();
  if (!sig.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', String(appSecret).trim()).update(rawBodyBuffer).digest('hex')}`;
  return timingSafeEqualStr(sig, expected);
}

function getHumanPauseMs(env) {
  const mins = Number.parseInt(String(env.META_HUMAN_PAUSE_MINUTES || DEFAULT_HUMAN_PAUSE_MINUTES), 10);
  const clamped = Number.isFinite(mins) && mins >= 1 && mins <= 1440 ? mins : DEFAULT_HUMAN_PAUSE_MINUTES;
  return clamped * 60 * 1000;
}

async function sendInstagramReply({ recipient, text, env, fetchImpl }) {
  const token = String(env.META_INSTAGRAM_ACCESS_TOKEN || '').trim();
  if (!token) return { sent: false, reason: 'missing_token' };

  // Tokens IG* usan graph.instagram.com/me/messages; tokens System User (EAA*) usan graph.facebook.com/<IG_ACCOUNT_ID>/messages
  const isIgLoginToken = token.startsWith('IG');
  const apiHost =
    String(env.META_INSTAGRAM_API_HOST || '').trim() ||
    (isIgLoginToken ? 'https://graph.instagram.com' : 'https://graph.facebook.com');
  const igAccountId = String(env.META_INSTAGRAM_ACCOUNT_ID || '').trim();
  const targetNode = isIgLoginToken ? 'me' : (igAccountId || 'me');
  const igEndpoint = `${apiHost.replace(/\/+$/, '')}/${GRAPH_API_VERSION}/${encodeURIComponent(targetNode)}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(igEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        recipient,
        message: { text: cleanText(text, 980) }
      }),
      signal: controller.signal
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { sent: false, status: resp.status, reason: 'graph_error' };
    }
    const mid = data?.message_id || data?.id || null;
    if (mid) {
      await setEphemeralFlag(`meta_bot_mid:${mid}`, BOT_ECHO_TTL_MS, { env, fetchImpl });
    }
    return { sent: true, messageId: mid };
  } catch {
    return { sent: false, reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

async function sendWhatsAppReply({ to, text, env, fetchImpl }) {
  if (String(env.WHATSAPP_AI_AUTO_REPLY || '').toLowerCase() !== 'true') {
    return { sent: false, reason: 'disabled_by_flag' };
  }
  const token = String(env.WHATSAPP_CLOUD_TOKEN || '').trim();
  const phoneId = String(env.WHATSAPP_CLOUD_PHONE_NUMBER_ID || '').trim();
  if (!token || !phoneId) return { sent: false, reason: 'missing_token_or_phone_id' };

  const waEndpoint = `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(phoneId)}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GRAPH_TIMEOUT_MS);
  try {
    const resp = await fetchImpl(waEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: cleanText(to, 30),
        type: 'text',
        text: {
          preview_url: true,
          body: cleanText(text, 3900)
        }
      }),
      signal: controller.signal
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return { sent: false, status: resp.status, reason: 'graph_error' };
    }
    const mid = data?.messages?.[0]?.id || null;
    if (mid) {
      await setEphemeralFlag(`meta_bot_mid:${mid}`, BOT_ECHO_TTL_MS, { env, fetchImpl });
    }
    return { sent: true, messageId: mid };
  } catch {
    return { sent: false, reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

async function processInstagramPayload(payload, ctx) {
  const { env, fetchImpl, getCatalog, getBcv, summary } = ctx;
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const pauseMs = getHumanPauseMs(env);

  for (const entry of entries) {
    // 1. Mensajes Directos (DM)
    const messagingEvents = Array.isArray(entry?.messaging) ? entry.messaging : [];
    for (const ev of messagingEvents) {
      const msg = ev?.message;
      if (!msg) continue;

      // Control Human-in-the-Loop: eco enviado por el equipo humano desde la app/Business Suite
      if (msg.is_echo) {
        const mid = msg.mid ? String(msg.mid) : '';
        const isOwnBot = mid ? await hasEphemeralFlag(`meta_bot_mid:${mid}`, { env, fetchImpl }) : false;
        const recipientId = ev?.recipient?.id ? String(ev.recipient.id) : '';
        if (!isOwnBot && recipientId) {
          await setEphemeralFlag(`meta_human_pause:instagram:${recipientId}`, pauseMs, { env, fetchImpl });
          summary.humanPauses++;
        }
        continue;
      }

      const senderId = ev?.sender?.id ? String(ev.sender.id) : '';
      const text = typeof msg.text === 'string' ? cleanText(msg.text, 320) : '';
      const mid = msg.mid ? String(msg.mid) : '';
      if (!senderId || !text) continue;

      // Deduplicación por mid
      if (mid) {
        const dedupKey = `meta_dedup:ig:${mid}`;
        if (await hasEphemeralFlag(dedupKey, { env, fetchImpl })) {
          summary.deduplicated++;
          continue;
        }
        await setEphemeralFlag(dedupKey, DEDUP_TTL_MS, { env, fetchImpl });
      }

      // Verificar pausa Human-in-the-Loop
      if (await hasEphemeralFlag(`meta_human_pause:instagram:${senderId}`, { env, fetchImpl })) {
        summary.skippedHumanPaused++;
        continue;
      }

      // Rate limit por remitente
      const rl = await checkRateLimit(`meta_ig:${senderId}`, 12, 5 * 60_000, { env, fetchImpl });
      if (!rl.allowed) {
        summary.rateLimited++;
        continue;
      }

      const result = await runConciergeQuery({
        message: text,
        channel: 'instagram',
        getCatalog,
        getBcv,
        fetchImpl,
        env
      });

      const sendRes = await sendInstagramReply({
        recipient: { id: senderId },
        text: result.channelText,
        env,
        fetchImpl
      });
      summary.processed++;
      if (sendRes.sent) summary.sent++;
    }

    // 2. Comentarios en publicaciones/Reels -> respuesta privada al DM por palabra clave
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const ch of changes) {
      if (ch?.field !== 'comments') continue;
      const val = ch?.value || {};
      const commentId = val.id ? String(val.id) : '';
      const text = typeof val.text === 'string' ? cleanText(val.text, 320) : '';
      const authorId = val.from?.id ? String(val.from.id) : '';
      const selfId = String(env.META_INSTAGRAM_ACCOUNT_ID || '').trim();

      if (!commentId || !text) continue;
      if (selfId && authorId === selfId) continue;
      if (!COMMENT_KEYWORD_REGEX.test(text)) continue;

      const dedupKey = `meta_dedup:ig_comment:${commentId}`;
      if (await hasEphemeralFlag(dedupKey, { env, fetchImpl })) {
        summary.deduplicated++;
        continue;
      }
      await setEphemeralFlag(dedupKey, COMMENT_DEDUP_TTL_MS, { env, fetchImpl });

      const result = await runConciergeQuery({
        message: text,
        channel: 'instagram',
        getCatalog,
        getBcv,
        fetchImpl,
        env
      });

      const sendRes = await sendInstagramReply({
        recipient: { comment_id: commentId },
        text: result.channelText,
        env,
        fetchImpl
      });
      summary.processed++;
      if (sendRes.sent) summary.sent++;
    }
  }
}

async function processWhatsAppPayload(payload, ctx) {
  const { env, fetchImpl, getCatalog, getBcv, summary } = ctx;
  const entries = Array.isArray(payload?.entry) ? payload.entry : [];
  const pauseMs = getHumanPauseMs(env);

  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const ch of changes) {
      // Control Human-in-the-Loop en modo Coexistence (eco humano desde app del celular)
      if (ch?.field === 'smb_message_echoes') {
        const echoes = Array.isArray(ch?.value?.message_echoes) ? ch.value.message_echoes : [];
        for (const echo of echoes) {
          const to = echo?.to ? String(echo.to) : '';
          const mid = echo?.id ? String(echo.id) : '';
          const isOwnBot = mid ? await hasEphemeralFlag(`meta_bot_mid:${mid}`, { env, fetchImpl }) : false;
          if (!isOwnBot && to) {
            await setEphemeralFlag(`meta_human_pause:whatsapp:${to}`, pauseMs, { env, fetchImpl });
            summary.humanPauses++;
          }
        }
        continue;
      }

      if (ch?.field !== 'messages') continue;
      const messages = Array.isArray(ch?.value?.messages) ? ch.value.messages : [];
      for (const msg of messages) {
        if (msg?.type !== 'text') continue;
        const from = msg.from ? String(msg.from) : '';
        const text = typeof msg.text?.body === 'string' ? cleanText(msg.text.body, 320) : '';
        const mid = msg.id ? String(msg.id) : '';
        if (!from || !text) continue;

        if (mid) {
          const dedupKey = `meta_dedup:wa:${mid}`;
          if (await hasEphemeralFlag(dedupKey, { env, fetchImpl })) {
            summary.deduplicated++;
            continue;
          }
          await setEphemeralFlag(dedupKey, DEDUP_TTL_MS, { env, fetchImpl });
        }

        if (await hasEphemeralFlag(`meta_human_pause:whatsapp:${from}`, { env, fetchImpl })) {
          summary.skippedHumanPaused++;
          continue;
        }

        const rl = await checkRateLimit(`meta_wa:${from}`, 12, 5 * 60_000, { env, fetchImpl });
        if (!rl.allowed) {
          summary.rateLimited++;
          continue;
        }

        const result = await runConciergeQuery({
          message: text,
          channel: 'whatsapp',
          getCatalog,
          getBcv,
          fetchImpl,
          env
        });

        const sendRes = await sendWhatsAppReply({
          to: from,
          text: result.channelText,
          env,
          fetchImpl
        });
        summary.processed++;
        if (sendRes.sent) summary.sent++;
      }
    }
  }
}

function createHandler(deps = {}) {
  const getCatalog = deps.fetchCatalog || fetchCatalog;
  const getBcv = deps.fetchAuthoritativeBCVRate || fetchAuthoritativeBCVRate;
  const fetchImpl = deps.fetchImpl || global.fetch;
  const env = deps.env || process.env;

  return async function handler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();

    // 1. Verificación inicial del Webhook por Meta (GET hub.challenge)
    if (method === 'GET') {
      const verifyToken = String(env.META_WEBHOOK_VERIFY_TOKEN || '').trim();
      if (verifyToken.length < 16) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end('Webhook verify token not configured');
      }

      const urlObj = new URL(req.url || '/api/meta-webhook', 'http://localhost');
      const mode = urlObj.searchParams.get('hub.mode');
      const token = urlObj.searchParams.get('hub.verify_token') || '';
      const challenge = cleanText(urlObj.searchParams.get('hub.challenge') || '', 200);

      if (mode === 'subscribe' && timingSafeEqualStr(token, verifyToken)) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        return res.end(challenge);
      }

      res.statusCode = 403;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Forbidden');
    }

    if (method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'GET, POST');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      return res.end('Method Not Allowed');
    }

    // 2. Verificación criptográfica obligatoria X-Hub-Signature-256 (HMAC-SHA256)
    const appSecret = String(env.META_APP_SECRET || '').trim();
    if (appSecret.length < 16) {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, status: 'server_error', message: 'META_APP_SECRET no configurado.' }));
    }

    let rawBody;
    try {
      rawBody = await readRawBody(req, MAX_WEBHOOK_BYTES);
    } catch (err) {
      res.statusCode = err?.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, status: 'validation_error', message: 'Cuerpo inválido.' }));
    }

    const sigHeader = req.headers?.['x-hub-signature-256'] || req.headers?.['X-Hub-Signature-256'] || '';
    if (!verifyMetaHubSignature(rawBody, sigHeader, appSecret)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, status: 'unauthorized', message: 'Firma Meta inválida.' }));
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8') || '{}');
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: false, status: 'validation_error', message: 'JSON inválido.' }));
    }

    const summary = {
      object: String(payload?.object || ''),
      processed: 0,
      sent: 0,
      deduplicated: 0,
      humanPauses: 0,
      skippedHumanPaused: 0,
      rateLimited: 0
    };

    try {
      const ctx = { env, fetchImpl, getCatalog, getBcv, summary };
      if (payload?.object === 'instagram' || payload?.object === 'page') {
        await processInstagramPayload(payload, ctx);
      } else if (payload?.object === 'whatsapp_business_account') {
        await processWhatsAppPayload(payload, ctx);
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: true, status: 'EVENT_RECEIVED', summary }));
    } catch (err) {
      safeLogError('api/meta-webhook', err);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      return res.end(JSON.stringify({ ok: true, status: 'EVENT_RECEIVED', summary }));
    }
  };
}

const handler = createHandler();
handler.config = { api: { bodyParser: false } };
handler.createHandler = createHandler;
handler.verifyMetaHubSignature = verifyMetaHubSignature;
module.exports = handler;
