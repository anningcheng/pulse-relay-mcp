import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { installOAuth } from './oauth.js';
import { createWebhookHub } from './webhooks.js';
import { createTelemetry } from './telemetry.js';
import { PulseScheduler } from './scheduler.js';
import { createMcpHandler } from './mcp-server.js';
import { installChatApi } from './chat-api.js';
import { installResponsesApi } from './responses-api.js';
import { installClaudeApi } from './claude-api.js';
import { renderConsoleHtml } from './console-ui.js';

const MCP_READ_ONLY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'ping',
  'tools/list',
  'server/discover',
  'events/list',
]);

const MCP_READ_ONLY_TOOLS = new Set(['list_work']);

function sha256(value) {
  return createHash('sha256').update(String(value)).digest();
}

function safeEqualSecret(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function extractBearerOrApiKey(req) {
  const authHeader = typeof req.get === 'function'
    ? req.get('authorization')
    : req.headers?.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const apiKeyHeader = typeof req.get === 'function'
    ? req.get('x-api-key')
    : req.headers?.['x-api-key'];
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim().length > 0) {
    return apiKeyHeader.trim();
  }
  return '';
}

function requiresMcpWriteScope(rpcBody) {
  if (!rpcBody || typeof rpcBody !== 'object') return false;
  const items = Array.isArray(rpcBody) ? rpcBody : [rpcBody];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const method = item.method;
    if (typeof method !== 'string') continue;
    if (MCP_READ_ONLY_METHODS.has(method)) continue;
    if (method === 'tools/call') {
      const toolName = item.params?.name;
      if (typeof toolName === 'string' && MCP_READ_ONLY_TOOLS.has(toolName)) {
        continue;
      }
      return true;
    }
    // events/subscribe, events/unsubscribe, or any other mutating RPC requires write scope.
    return true;
  }
  return false;
}

export function createApp(db, config, options = {}) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: false, limit: '256kb' }));

  // Concise HTTP request logging (metadata only; never logs tokens/bodies)
  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      if (req.path === '/health') return;
      const ms = Date.now() - startedAt;
      const rpcMethod =
        req.path === '/mcp' && req.body && !Array.isArray(req.body) && typeof req.body.method === 'string'
          ? ` rpc=${req.body.method}`
          : '';
      const protoVer = req.get('mcp-protocol-version');
      const protoTag = protoVer ? ` mcp-ver=${protoVer}` : '';
      console.log(`[http] ${req.method} ${req.path} ${res.statusCode} ${ms}ms${rpcMethod}${protoTag}`);
    });
    next();
  });

  const requireApiKey = (req, res, next) => {
    const token = extractBearerOrApiKey(req);
    if (!safeEqualSecret(token, config.API_KEY)) {
      return res.status(401).json({
        error: {
          message: 'Invalid or missing API key',
          type: 'authentication_error',
          param: null,
          code: 'invalid_api_key',
        },
      });
    }
    return next();
  };

  // Console dashboard (unauthenticated HTML shell; API key is entered client-side)
  const serveConsole = (_req, res) => {
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(renderConsoleHtml());
  };
  app.get('/', serveConsole);
  app.get('/console', serveConsole);

  // Healthcheck (unauthenticated for Docker / reverse proxy probes)
  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'pulse-relay',
      uptimeSeconds: Math.floor(process.uptime()),
    });
  });

  // OAuth 2.1 endpoints & middleware
  const requireOAuth = installOAuth(app, db, config);

  // Core runtime components
  const telemetry = createTelemetry({
    maxEntries: 50,
    persistPath: options.telemetryPersistPath || null,
  });
  const webhooks = createWebhookHub(db, config, options.webhookDeps || {});
  const scheduler = new PulseScheduler({ db, webhooks, telemetry, config });
  const mcpHandler = createMcpHandler(scheduler, webhooks);

  // OpenAI & Claude-compatible APIs (API key protected)
  app.use('/v1', requireApiKey);
  app.use('/claude/v1', requireApiKey);
  installChatApi(app, scheduler, config);
  const responsesRuntime = installResponsesApi(app, scheduler, config);
  installClaudeApi(app, scheduler, config);

  // Telemetry & operational metrics (API key protected)
  app.get('/metrics', requireApiKey, (_req, res) => {
    const subs = webhooks.listSubscriptions();
    const telemetrySnapshot = telemetry.snapshot();
    res.json({
      service: 'pulse-relay',
      uptimeSeconds: Math.floor(process.uptime()),
      ...telemetrySnapshot,
      telemetry: telemetrySnapshot,
      subscriptions: Array.isArray(subs) ? subs.length : 0,
      pool: typeof scheduler.getPoolStatus === 'function' ? scheduler.getPoolStatus() : null,
    });
  });

  // Console action: manually trigger 1 warm standby replenish (API key protected)
  app.post('/api/console/replenish', requireApiKey, (req, res) => {
    if (typeof scheduler.triggerWarmReplenish !== 'function') {
      return res.status(501).json({
        ok: false,
        error: 'Warm pool replenish is not supported by current scheduler',
      });
    }
    const result = scheduler.triggerWarmReplenish(req.body || {});
    if (result && typeof result === 'object') {
      const status = Number.isInteger(result.status) ? result.status : 200;
      return res.status(status).json(result.ok !== undefined ? result : { ok: true, ...result });
    }
    return res.json({ ok: true });
  });

  // MCP Streamable HTTP endpoint (OAuth protected + write-scope enforcement)
  const enforceMcpWriteScope = (req, res, next) => {
    if (req.method === 'POST' && requiresMcpWriteScope(req.body) && !req.oauthWrite) {
      const rpcId = !Array.isArray(req.body) ? (req.body?.id ?? null) : null;
      return res.status(403).json({
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32003,
          message: 'Insufficient OAuth scope: write permission required',
        },
      });
    }
    return next();
  };

  app.all('/mcp', requireOAuth, enforceMcpWriteScope, async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      await mcpHandler(req, res, next);
    } catch (err) {
      next(err);
    }
  });

  // Clean 404 JSON response
  app.use((_req, res) => {
    res.status(404).json({
      error: {
        message: 'Not found',
        type: 'invalid_request_error',
        param: null,
        code: 'not_found',
      },
    });
  });

  // Clean JSON error handler
  app.use((err, _req, res, _next) => {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }

    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({
        error: {
          message: 'Malformed JSON request body',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_json',
        },
      });
    }

    if (err?.type === 'entity.too.large') {
      return res.status(413).json({
        error: {
          message: 'Request payload too large',
          type: 'invalid_request_error',
          param: null,
          code: 'payload_too_large',
        },
      });
    }

    const status = Number.isInteger(err?.status) ? err.status : 500;
    return res.status(status).json({
      error: {
        message: status >= 500 ? 'Internal server error' : (err?.message || 'Request failed'),
        type: status >= 500 ? 'server_error' : 'invalid_request_error',
        param: null,
        code: null,
      },
    });
  });

  // Expose components on app for inspection and testing
  app.locals.scheduler = scheduler;
  app.locals.webhooks = webhooks;
  app.locals.telemetry = telemetry;
  app.scheduler = scheduler;
  app.webhooks = webhooks;
  app.telemetry = telemetry;
  app.attachWebSockets = (server) =>
    responsesRuntime.attachWebSocket(server, {
      authenticate: (req) => safeEqualSecret(extractBearerOrApiKey(req), config.API_KEY),
    });

  return app;
}
