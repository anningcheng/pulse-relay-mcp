import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createCfSqliteDatabase } from './cf-sqlite.js';
import { handleFetchWithExpress } from './express-fetch-adapter.js';

function sha256Buf(str) {
  return createHash('sha256').update(String(str), 'utf8').digest();
}

function deriveBase64Url32(seed, purpose) {
  return createHash('sha256').update(`${purpose}:${seed}`, 'utf8').digest('base64url');
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

function extractApiKeyFromRequest(request) {
  const auth = request.headers.get('authorization');
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const xKey = request.headers.get('x-api-key');
  return xKey ? xKey.trim() : '';
}

/**
 * Build a validated Pulse Relay config from Cloudflare Workers `env`.
 * Supports either full secrets (API_KEY, OWNER_CODE, EVENT_KEY) or a single
 * `ACCESS_KEY` secret (at least 32 chars) from which missing keys are derived.
 */
export function buildCfConfig(env, requestUrl) {
  const origin = (() => {
    if (env.PUBLIC_URL && String(env.PUBLIC_URL).trim()) {
      return String(env.PUBLIC_URL).trim().replace(/\/+$/, '');
    }
    const parsed = new URL(requestUrl);
    return `https://${parsed.host}`;
  })();

  const accessKey = typeof env.ACCESS_KEY === 'string' ? env.ACCESS_KEY.trim() : '';
  const apiKey = (typeof env.API_KEY === 'string' && env.API_KEY.trim()) || accessKey;
  const ownerCode = (typeof env.OWNER_CODE === 'string' && env.OWNER_CODE.trim()) || accessKey;
  const eventKey =
    (typeof env.EVENT_KEY === 'string' && env.EVENT_KEY.trim()) ||
    (accessKey ? deriveBase64Url32(accessKey, 'pulse-relay-event-key') : '');

  return loadConfig({
    PUBLIC_URL: origin,
    API_KEY: apiKey,
    OWNER_CODE: ownerCode,
    EVENT_KEY: eventKey,
    // Default warm pool to 0 on Cloudflare Workers free plan to avoid idle polling usage;
    // users on paid plans can still set WARM_POOL_TARGETS or WARM_POOL_SIZE in wrangler.toml / Dashboard.
    WARM_POOL_SIZE: env.WARM_POOL_SIZE ?? '0',
    ...(env.WARM_POOL_MODEL ? { WARM_POOL_MODEL: env.WARM_POOL_MODEL } : {}),
    ...(env.WARM_POOL_EFFORT ? { WARM_POOL_EFFORT: env.WARM_POOL_EFFORT } : {}),
    ...(env.WARM_POOL_TARGETS ? { WARM_POOL_TARGETS: env.WARM_POOL_TARGETS } : {}),
    ...(env.TURN_TIMEOUT_MS ? { TURN_TIMEOUT_MS: env.TURN_TIMEOUT_MS } : {}),
    ...(env.CLAIM_TIMEOUT_MS ? { CLAIM_TIMEOUT_MS: env.CLAIM_TIMEOUT_MS } : {}),
    ...(env.MAX_TOOL_CALLS ? { MAX_TOOL_CALLS: env.MAX_TOOL_CALLS } : {}),
  });
}

async function handleResponsesWebSocketUpgrade(app, config, request) {
  const token = extractApiKeyFromRequest(request);
  if (!safeEqual(token, config.API_KEY)) {
    return new Response(
      JSON.stringify({
        error: {
          message: 'Invalid or missing API key',
          type: 'authentication_error',
          param: null,
          code: 'invalid_api_key',
        },
      }),
      { status: 401, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
    );
  }

  if (typeof globalThis.WebSocketPair !== 'function') {
    return new Response('WebSocketPair is not available in this runtime', { status: 501 });
  }

  const pair = new globalThis.WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  let activeAbort = null;
  let running = false;

  const sendJson = (obj) => {
    try {
      server.send(JSON.stringify(obj));
    } catch {}
  };

  server.addEventListener('close', () => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  });

  server.addEventListener('message', async (event) => {
    let msg;
    try {
      msg = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
    } catch {
      sendJson({
        type: 'error',
        status: 400,
        error: { message: 'Malformed JSON WebSocket message', type: 'invalid_request_error', code: 'invalid_json' },
      });
      return;
    }

    if (!msg || typeof msg !== 'object') {
      sendJson({
        type: 'error',
        status: 400,
        error: { message: 'WebSocket message must be a JSON object', type: 'invalid_request_error', code: 'invalid_body' },
      });
      return;
    }

    if (msg.type === 'ping') {
      sendJson({ type: 'pong' });
      return;
    }

    const msgType = typeof msg.type === 'string' ? msg.type : 'response.create';
    if (msgType !== 'response.create') {
      sendJson({
        type: 'error',
        status: 400,
        error: { message: `Unsupported WebSocket client event type: ${msgType}`, type: 'invalid_request_error', code: 'unsupported_event_type' },
      });
      return;
    }

    if (running) {
      sendJson({
        type: 'error',
        status: 409,
        error: { message: 'A response is already in progress on this WebSocket connection', type: 'invalid_request_error', code: 'response_in_progress' },
      });
      return;
    }

    const body = msg.response && typeof msg.response === 'object' && !msg.model ? msg.response : msg;

    // Warm-up frame (generate: false)
    if (body.generate === false) {
      const respId = `resp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const base = {
        id: respId,
        object: 'response',
        created_at: Math.floor(Date.now() / 1000),
        model: body.model || 'gpt-auto',
        output: [],
        output_text: '',
      };
      sendJson({ type: 'response.created', sequence_number: 0, response: { ...base, status: 'in_progress' } });
      sendJson({ type: 'response.completed', sequence_number: 1, response: { ...base, status: 'completed' } });
      return;
    }

    running = true;
    const abortController = new AbortController();
    activeAbort = abortController;

    try {
      const forwardHeaders = new Headers({
        'content-type': 'application/json',
        authorization: `Bearer ${config.API_KEY}`,
      });
      for (const h of ['x-session-id', 'session_id', 'x-codex-session-id']) {
        const val = request.headers.get(h);
        if (val) forwardHeaders.set(h, val);
      }

      const internalReq = new Request(new URL('/v1/responses', request.url).toString(), {
        method: 'POST',
        headers: forwardHeaders,
        body: JSON.stringify({ ...body, stream: true }),
        signal: abortController.signal,
      });

      const sseRes = await handleFetchWithExpress(app, internalReq);
      if (!sseRes.ok || !sseRes.body) {
        const errJson = await sseRes.json().catch(() => ({ error: { message: `HTTP ${sseRes.status}` } }));
        sendJson({ type: 'error', status: sseRes.status, error: errJson.error || errJson });
        return;
      }

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            server.send(data);
          } catch {
            abortController.abort();
            return;
          }
        }
      }
    } catch (err) {
      if (!abortController.signal.aborted) {
        sendJson({
          type: 'error',
          status: 500,
          error: { message: err?.message || 'Internal server error', type: 'server_error' },
        });
      }
    } finally {
      if (activeAbort === abortController) activeAbort = null;
      running = false;
    }
  });

  return new Response(null, { status: 101, webSocket: client });
}

/**
 * Singleton Durable Object hosting the full Pulse Relay state (SQLite + in-memory scheduler).
 */
export class PulseRelayDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.app = null;
    this.config = null;
    this.db = null;
  }

  #ensureApp(requestUrl) {
    if (this.app) return this.app;
    this.config = buildCfConfig(this.env, requestUrl);
    this.db = createCfSqliteDatabase(this.state.storage.sql);
    this.app = createApp(this.db, this.config, {
      webhookDeps: { lookup: null },
    });
    return this.app;
  }

  async fetch(request) {
    let app;
    try {
      app = this.#ensureApp(request.url);
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: {
            message: `Pulse Relay CF configuration error: ${err?.message || err}`,
            type: 'server_error',
          },
        }),
        { status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
      );
    }

    const url = new URL(request.url);
    const upgradeHeader = request.headers.get('upgrade');
    if (upgradeHeader && upgradeHeader.toLowerCase() === 'websocket' && url.pathname === '/v1/responses') {
      return handleResponsesWebSocketUpgrade(app, this.config, request);
    }

    return handleFetchWithExpress(app, request);
  }
}

export default {
  async fetch(request, env) {
    const id = env.PULSE_RELAY.idFromName('singleton');
    const stub = env.PULSE_RELAY.get(id);
    return stub.fetch(request);
  },
};
