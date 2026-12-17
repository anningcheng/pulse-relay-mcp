import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { Webhook } from 'standardwebhooks';
import { z } from 'zod';

export const PULSE_READY_EVENT = 'pulse.ready';

export const PULSE_READY_PAYLOAD_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['task', 'replenish_warm'] },
    taskId: { type: ['string', 'null'] },
    agentName: { type: ['string', 'null'] },
    newAgentName: { type: ['string', 'null'] },
    preferredModel: { type: 'string' },
    reasoningEffort: { type: ['string', 'null'] },
    poolTarget: { type: ['integer', 'null'] },
  },
  required: ['kind', 'preferredModel'],
  additionalProperties: true,
});

const MAX_DELIVERY_ATTEMPTS = 6;
const BASE_RETRY_DELAY_MS = 1000;
const HTTP_TIMEOUT_MS = 10000;
const MAX_CHALLENGE_RESPONSE_BYTES = 16384;

const EventsListRequestSchema = z.object({
  method: z.literal('events/list'),
  params: z.record(z.unknown()).optional(),
});

const EventsSubscribeRequestSchema = z.object({
  method: z.literal('events/subscribe'),
  params: z.record(z.unknown()),
});

const EventsUnsubscribeRequestSchema = z.object({
  method: z.literal('events/unsubscribe'),
  params: z.record(z.unknown()).optional(),
});

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedWebhookHost(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'openai.com' ||
    host.endsWith('.openai.com')
  );
}

export async function validateWebhookUrl(rawUrl, lookupFn = dns.lookup) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Webhook URL is required');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid webhook URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must use https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Webhook URL must not contain credentials');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new Error('Webhook URL must use default HTTPS port 443');
  }
  if (!isAllowedWebhookHost(parsed.hostname)) {
    throw new Error('Webhook host must be under chatgpt.com or openai.com');
  }

  // In edge runtimes (e.g. Cloudflare Workers) where `node:dns` is unavailable and
  // egress SSRF isolation is enforced by the platform, callers may pass lookupFn = null.
  if (lookupFn === null) {
    return parsed.toString();
  }

  let records;
  try {
    records = await lookupFn(parsed.hostname, { all: true });
  } catch {
    throw new Error('Failed to resolve webhook hostname');
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error('Webhook hostname did not resolve to any IP address');
  }

  for (const record of records) {
    const addrStr = typeof record === 'string' ? record : record?.address;
    if (!addrStr || !ipaddr.isValid(addrStr)) {
      throw new Error(`Invalid IP address resolved for webhook host: ${addrStr}`);
    }
    const parsedIp = ipaddr.parse(addrStr);
    const range =
      typeof parsedIp.isIPv4MappedAddress === 'function' && parsedIp.isIPv4MappedAddress()
        ? parsedIp.toIPv4Address().range()
        : parsedIp.range();
    if (range !== 'unicast') {
      throw new Error(`Webhook host resolved to non-public IP range: ${range}`);
    }
  }

  return parsed.toString();
}

function createCipherHelpers(eventKeyBase64Url) {
  const key = Buffer.from(eventKeyBase64Url, 'base64url');
  if (key.length !== 32) {
    throw new Error('EVENT_KEY must decode to 32 bytes for AES-256-GCM');
  }

  return {
    encrypt(plaintext) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ct.toString('base64url')}`;
    },
    decrypt(encoded) {
      const parts = String(encoded || '').split(':');
      if (parts.length !== 4 || parts[0] !== 'v1') {
        throw new Error('Malformed encrypted webhook payload');
      }
      const iv = Buffer.from(parts[1], 'base64url');
      const tag = Buffer.from(parts[2], 'base64url');
      const ct = Buffer.from(parts[3], 'base64url');
      if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('Malformed encrypted webhook payload');
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    },
  };
}

function buildWebhookSigner(secret) {
  if (secret.startsWith('whsec_')) {
    return new Webhook(secret);
  }
  // If already valid base64 with >= 16 bytes, use directly; otherwise pass raw UTF-8 bytes
  const asBase64 = Buffer.from(secret, 'base64');
  if (asBase64.length >= 16 && asBase64.toString('base64') === secret) {
    return new Webhook(secret);
  }
  return new Webhook(Buffer.from(secret, 'utf8'));
}

function buildSignedHeaders(
  secret,
  bodyString,
  msgId = `msg_${crypto.randomBytes(16).toString('hex')}`,
  subscriptionId = null
) {
  const now = new Date();
  const signer = buildWebhookSigner(secret);
  const signature = signer.sign(msgId, now, bodyString);
  const headers = {
    'Content-Type': 'application/json',
    'webhook-id': msgId,
    'webhook-timestamp': String(Math.floor(now.getTime() / 1000)),
    'webhook-signature': signature,
  };
  if (subscriptionId) {
    headers['X-MCP-Subscription-Id'] = subscriptionId;
  }
  return headers;
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return AbortSignal.any([signal, timeoutSignal]);
}

export function createWebhookHub(db, config, deps = {}) {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const lookupFn = deps.lookup !== undefined ? deps.lookup : dns.lookup;
  const baseRetryDelayMs = deps.baseRetryDelayMs ?? BASE_RETRY_DELAY_MS;
  const cipher = createCipherHelpers(config.EVENT_KEY);

  const stmts = {
    insertSub: db.prepare(`
      INSERT OR REPLACE INTO relay_event_subs (
        subscription_id, event_name, encrypted_target, encrypted_secret, created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `),
    deleteSubById: db.prepare(`DELETE FROM relay_event_subs WHERE subscription_id = ?`),
    deleteSubsByEvent: db.prepare(`DELETE FROM relay_event_subs WHERE event_name = ?`),
    listSubsSafe: db.prepare(`
      SELECT subscription_id, event_name, created_at, updated_at, expires_at
      FROM relay_event_subs
      WHERE expires_at IS NULL OR expires_at > ?
      ORDER BY created_at DESC
    `),
    getSubsByEvent: db.prepare(`
      SELECT subscription_id, encrypted_target, encrypted_secret
      FROM relay_event_subs
      WHERE event_name = ? AND (expires_at IS NULL OR expires_at > ?)
    `),
  };

  function urlSubscriptionId(validatedUrl) {
    return `sub_${crypto.createHash('sha256').update(validatedUrl, 'utf8').digest('hex').slice(0, 32)}`;
  }

  function getEventDefinitions() {
    return [
      {
        name: PULSE_READY_EVENT,
        description:
          'Emitted when a Pulse Relay task or warm standby pool replenishment is ready for dispatch.',
        delivery: ['webhook'],
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false,
        },
        payloadSchema: PULSE_READY_PAYLOAD_SCHEMA,
      },
    ];
  }

  async function readBoundedText(response, maxBytes = MAX_CHALLENGE_RESPONSE_BYTES) {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Webhook challenge response exceeded ${maxBytes} bytes`);
          }
          chunks.push(chunk);
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Webhook challenge response exceeded ${maxBytes} bytes`);
    }
    return text;
  }

  async function verifyChallenge(targetUrl, secret, subscriptionId) {
    const challenge = crypto.randomUUID();
    const bodyString = JSON.stringify({
      type: 'verification',
      challenge,
    });
    const headers = buildSignedHeaders(secret, bodyString, crypto.randomUUID(), subscriptionId);

    const response = await fetchFn(targetUrl, {
      method: 'POST',
      headers,
      body: bodyString,
      redirect: 'manual',
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Webhook challenge redirect rejected (HTTP ${response.status})`);
    }

    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(`Webhook challenge failed with HTTP ${response.status}`);
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const rawText = await readBoundedText(response, MAX_CHALLENGE_RESPONSE_BYTES);
    if (contentType.includes('application/json')) {
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('Webhook challenge returned invalid JSON');
      }
      if (!timingSafeEqualStr(String(parsed?.challenge ?? ''), challenge)) {
        throw new Error('Webhook challenge mismatch');
      }
      return;
    }

    if (!timingSafeEqualStr(rawText.trim(), challenge)) {
      throw new Error('Webhook challenge response did not echo expected challenge');
    }
  }

  function attachMcpEvents(mcpServer) {
    const targetServer = mcpServer?.server ?? mcpServer;
    if (!targetServer || typeof targetServer.setRequestHandler !== 'function') {
      throw new Error('attachMcpEvents requires an MCP server supporting setRequestHandler');
    }

    targetServer.setRequestHandler(EventsListRequestSchema, async () => {
      return {
        events: getEventDefinitions(),
      };
    });

    targetServer.setRequestHandler(EventsSubscribeRequestSchema, async (request) => {
      try {
        const params = request.params || {};
        const eventName = params.event || params.eventName || params.name;
        if (eventName !== PULSE_READY_EVENT) {
          throw new Error(`Unsupported event: ${String(eventName)}`);
        }

        const delivery = params.delivery && typeof params.delivery === 'object' ? params.delivery : null;
        const rawUrl =
          delivery?.url || params.url || params.webhookUrl || params.targetUrl || params.callbackUrl;
        const validatedUrl = await validateWebhookUrl(rawUrl, lookupFn);

        const rawSecret =
          typeof delivery?.secret === 'string' && delivery.secret.trim()
            ? delivery.secret.trim()
            : typeof params.secret === 'string' && params.secret.trim()
              ? params.secret.trim()
              : typeof params.signingSecret === 'string' && params.signingSecret.trim()
                ? params.signingSecret.trim()
                : `whsec_${crypto.randomBytes(32).toString('base64')}`;

        const subscriptionId = urlSubscriptionId(validatedUrl);
        await verifyChallenge(validatedUrl, rawSecret, subscriptionId);

        const now = Date.now();
        const hasExplicitTtl =
          typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0;
        const expiresAt = hasExplicitTtl ? Math.min(253402300799000, now + params.ttlMs) : null;
        const refreshBeforeTs = expiresAt ?? Math.min(253402300799000, now + 365 * 24 * 60 * 60 * 1000);

        stmts.insertSub.run(
          subscriptionId,
          PULSE_READY_EVENT,
          cipher.encrypt(validatedUrl),
          cipher.encrypt(rawSecret),
          now,
          now,
          expiresAt
        );

        return {
          id: subscriptionId,
          subscriptionId,
          event: PULSE_READY_EVENT,
          secret: rawSecret,
          refreshBefore: new Date(refreshBeforeTs).toISOString(),
          cursor: null,
          truncated: false,
        };
      } catch (err) {
        console.error('[webhooks] events/subscribe failed:', err?.message || err);
        throw err;
      }
    });

    targetServer.setRequestHandler(EventsUnsubscribeRequestSchema, async (request) => {
      const params = request.params || {};
      const subscriptionId = params.subscriptionId || params.id;
      if (typeof subscriptionId === 'string' && subscriptionId.trim()) {
        const result = stmts.deleteSubById.run(subscriptionId.trim());
        return { unsubscribed: result.changes > 0, subscriptionId: subscriptionId.trim() };
      }

      const deliveryUrl =
        params.delivery?.url ||
        params.url ||
        params.webhookUrl ||
        params.targetUrl ||
        params.callbackUrl;
      if (typeof deliveryUrl === 'string' && deliveryUrl.trim()) {
        try {
          const normalized = new URL(deliveryUrl.trim()).toString();
          const id = urlSubscriptionId(normalized);
          const result = stmts.deleteSubById.run(id);
          return { unsubscribed: result.changes > 0, subscriptionId: id };
        } catch {
          return { unsubscribed: false };
        }
      }

      if (params.all === true) {
        const eventName = params.event || params.eventName || params.name || PULSE_READY_EVENT;
        const result = stmts.deleteSubsByEvent.run(eventName);
        return { unsubscribed: result.changes > 0, event: eventName };
      }

      return { unsubscribed: false, error: 'subscriptionId, url, or all=true is required' };
    });
  }

  async function deliverSingleSubscription(row, bodyString, signal, eventId) {
    let targetUrl;
    let secret;
    try {
      targetUrl = cipher.decrypt(row.encrypted_target);
      secret = cipher.decrypt(row.encrypted_secret);
    } catch {
      console.error(
        '[webhooks] Failed to decrypt subscription',
        row.subscription_id,
        '- check EVENT_KEY; removing unreadable subscription'
      );
      try {
        stmts.deleteSubById.run(row.subscription_id);
      } catch {
        // Ignore cleanup errors if DB is already closing
      }
      return false;
    }

    try {
      await validateWebhookUrl(targetUrl, lookupFn);
    } catch {
      return false;
    }

    const msgId = eventId || `msg_${crypto.randomBytes(16).toString('hex')}`;

    for (let attempt = 0; attempt < MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) return false;

      try {
        const headers = buildSignedHeaders(secret, bodyString, msgId, row.subscription_id);
        const response = await fetchFn(targetUrl, {
          method: 'POST',
          headers,
          body: bodyString,
          redirect: 'manual',
          signal: combineSignals(signal, HTTP_TIMEOUT_MS),
        });
        const ok = response.ok && !(response.status >= 300 && response.status < 400);
        await response.body?.cancel?.().catch(() => {});
        if (ok) {
          return true;
        }
      } catch {
        if (signal?.aborted) return false;
      }

      if (attempt < MAX_DELIVERY_ATTEMPTS - 1) {
        const delayMs = baseRetryDelayMs * 2 ** attempt;
        await abortableSleep(delayMs, signal);
      }
    }

    return false;
  }

  async function emitPulseReady(payload, signal) {
    const subs = stmts.getSubsByEvent.all(PULSE_READY_EVENT, Date.now());
    if (subs.length === 0) {
      return { attempted: 0, delivered: 0 };
    }

    const eventId = crypto.randomUUID();
    const envelope = {
      eventId,
      name: PULSE_READY_EVENT,
      event: PULSE_READY_EVENT,
      timestamp: new Date().toISOString(),
      data: payload,
      cursor: null,
    };
    const bodyString = JSON.stringify(envelope);

    const results = await Promise.all(
      subs.map((row) => deliverSingleSubscription(row, bodyString, signal, eventId))
    );
    const delivered = results.filter(Boolean).length;
    return { attempted: subs.length, delivered };
  }

  function listSubscriptions() {
    return stmts.listSubsSafe.all(Date.now()).map((row) => ({
      subscriptionId: row.subscription_id,
      eventName: row.event_name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at ?? null,
    }));
  }

  return {
    attachMcpEvents,
    emitPulseReady,
    listSubscriptions,
    getEventDefinitions,
  };
}
