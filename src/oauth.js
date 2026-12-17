import crypto from 'node:crypto';
import express from 'express';

const SUPPORTED_SCOPES = ['mcp:read', 'mcp:write'];
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CONSENT_NONCE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_CONSENTS = 256;
const MAX_OWNER_CODE_RETRIES = 5;
const MAX_REGISTERED_CLIENTS = 500;
const STALE_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64url');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function randomToken(prefix, bytes = 32) {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function isAllowedRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri || rawUri.length > 2048) return false;
  if (rawUri.includes('..') || /%2e/i.test(rawUri)) return false;
  let parsed;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.port !== '') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.search || parsed.hash) return false;

  if (parsed.hostname === 'chatgpt.com') {
    if (parsed.pathname === '/connector_platform_oauth_redirect') return true;
    if (parsed.pathname.startsWith('/connector/oauth/') && parsed.pathname.length > '/connector/oauth/'.length) {
      return true;
    }
    return false;
  }

  if (
    parsed.hostname === 'oauth-redirect.googleusercontent.com' ||
    parsed.hostname === 'oauth-redirect-sandbox.googleusercontent.com' ||
    parsed.hostname === 'oauth-redirect-test.googleusercontent.com'
  ) {
    return /^\/[ra]\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
  }

  return false;
}

function normalizeScope(rawScope, allowedScopeStr = SUPPORTED_SCOPES.join(' ')) {
  const allowed = new Set(allowedScopeStr.split(/\s+/).filter((s) => SUPPORTED_SCOPES.includes(s)));
  if (!rawScope || typeof rawScope !== 'string' || !rawScope.trim()) {
    return Array.from(allowed).join(' ');
  }
  const requested = rawScope.trim().split(/\s+/).filter(Boolean);
  if (!requested.every((s) => allowed.has(s))) return null;
  return Array.from(new Set(requested)).join(' ');
}

function normalizeAndValidateResource(rawResource, publicUrl) {
  if (rawResource === undefined || rawResource === null) {
    return { ok: true, value: null };
  }
  if (typeof rawResource !== 'string') {
    return { ok: false, value: null };
  }
  const trimmed = rawResource.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  const normalized = trimmed.replace(/\/+$/, '');
  const baseUrl = String(publicUrl || '').replace(/\/+$/, '');
  if (normalized === baseUrl || normalized === `${baseUrl}/mcp`) {
    return { ok: true, value: normalized };
  }
  return { ok: false, value: null };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderConsentPage({ clientName, scope, nonce, errorMessage }) {
  const safeName = escapeHtml(clientName || 'ChatGPT Connector');
  const safeScope = escapeHtml(scope);
  const safeNonce = escapeHtml(nonce);
  const errorBanner = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : '';

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize Pulse Relay</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 16px; }
    .card { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; max-width: 420px; width: 100%; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    h1 { font-size: 1.25rem; margin: 0 0 8px; }
    p { font-size: 0.9rem; color: #94a3b8; line-height: 1.45; }
    .meta { background: #0f172a; border-radius: 8px; padding: 10px 12px; font-size: 0.85rem; margin: 14px 0; }
    .meta code { color: #38bdf8; }
    label { display: block; font-size: 0.85rem; margin-bottom: 6px; font-weight: 600; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    .actions { display: flex; gap: 10px; margin-top: 16px; }
    button { flex: 1; padding: 10px 14px; border-radius: 8px; border: 0; font-weight: 600; cursor: pointer; font-size: 0.9rem; }
    .approve { background: #2563eb; color: #fff; }
    .deny { background: #334155; color: #cbd5e1; }
    .error { background: #7f1d1d; color: #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 0.85rem; margin-bottom: 14px; }
  </style>
</head>
<body>
  <main class="card">
    <h1>Authorize Pulse Relay</h1>
    <p><strong>${safeName}</strong> is requesting MCP access to your Pulse Relay instance.</p>
    <div class="meta">Scopes: <code>${safeScope}</code></div>
    ${errorBanner}
    <form method="POST" action="/authorize" autocomplete="off">
      <input type="hidden" name="nonce" value="${safeNonce}">
      <label for="owner_code">Owner Code</label>
      <input id="owner_code" name="owner_code" type="password" required autofocus placeholder="Enter OWNER_CODE">
      <div class="actions">
        <button class="approve" type="submit" name="action" value="approve">Approve</button>
        <button class="deny" type="submit" name="action" value="deny" formnovalidate>Deny</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

function parseBasicAuth(headerValue) {
  if (typeof headerValue !== 'string' || !headerValue.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(headerValue.slice(6).trim(), 'base64').toString('utf8');
    const colonIdx = decoded.indexOf(':');
    if (colonIdx === -1) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, colonIdx)),
      clientSecret: decodeURIComponent(decoded.slice(colonIdx + 1)),
    };
  } catch {
    return null;
  }
}

export function installOAuth(app, db, config) {
  const pendingConsents = new Map();

  const stmts = {
    insertClient: db.prepare(`
      INSERT INTO relay_oauth_clients (
        client_id, client_secret_hash, client_name, redirect_uris,
        grant_types, response_types, token_endpoint_auth_method, scope, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    getClient: db.prepare(`SELECT * FROM relay_oauth_clients WHERE client_id = ?`),
    insertGrant: db.prepare(`
      INSERT INTO relay_oauth_grants (
        grant_type, token_hash, client_id, scope, redirect_uri,
        code_challenge, code_challenge_method, resource, family_id,
        expires_at, consumed_at, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    `),
    getGrantByHash: db.prepare(`
      SELECT * FROM relay_oauth_grants WHERE token_hash = ? AND grant_type = ?
    `),
    consumeGrant: db.prepare(`
      UPDATE relay_oauth_grants
      SET consumed_at = ?
      WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL
    `),
    revokeFamily: db.prepare(`
      UPDATE relay_oauth_grants
      SET revoked_at = ?
      WHERE family_id = ? AND revoked_at IS NULL
    `),
    getActiveAccessToken: db.prepare(`
      SELECT client_id, scope, resource, expires_at
      FROM relay_oauth_grants
      WHERE token_hash = ? AND grant_type = 'access_token' AND revoked_at IS NULL AND expires_at > ?
    `),
    pruneExpiredGrants: db.prepare(`
      DELETE FROM relay_oauth_grants
      WHERE expires_at <= ? OR revoked_at IS NOT NULL
    `),
    pruneStaleClients: db.prepare(`
      DELETE FROM relay_oauth_clients
      WHERE created_at <= ?
        AND NOT EXISTS (
          SELECT 1 FROM relay_oauth_grants g
          WHERE g.client_id = relay_oauth_clients.client_id
            AND g.revoked_at IS NULL
            AND g.expires_at > ?
        )
    `),
    countClients: db.prepare(`SELECT COUNT(*) AS count FROM relay_oauth_clients`),
  };

  function pruneConsents(now = Date.now()) {
    for (const [key, entry] of pendingConsents.entries()) {
      if (entry.expiresAt <= now) {
        pendingConsents.delete(key);
      }
    }
    while (pendingConsents.size >= MAX_PENDING_CONSENTS) {
      const oldestKey = pendingConsents.keys().next().value;
      if (!oldestKey) break;
      pendingConsents.delete(oldestKey);
    }
  }

  function createConsentNonce(payload) {
    const now = Date.now();
    pruneConsents(now);
    const nonce = crypto.randomBytes(24).toString('base64url');
    pendingConsents.set(nonce, { ...payload, expiresAt: now + CONSENT_NONCE_TTL_MS });
    return nonce;
  }

  function protectedResourceMetadata() {
    return {
      resource: `${config.PUBLIC_URL}/mcp`,
      authorization_servers: [config.PUBLIC_URL],
      bearer_methods_supported: ['header'],
      scopes_supported: SUPPORTED_SCOPES,
    };
  }

  app.get('/.well-known/oauth-protected-resource', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(protectedResourceMetadata());
  });

  app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(protectedResourceMetadata());
  });

  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      issuer: config.PUBLIC_URL,
      authorization_endpoint: `${config.PUBLIC_URL}/authorize`,
      token_endpoint: `${config.PUBLIC_URL}/token`,
      registration_endpoint: `${config.PUBLIC_URL}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: SUPPORTED_SCOPES,
      authorization_response_iss_parameter_supported: true,
    });
  });

  // Dynamic Client Registration (RFC 7591)
  app.post('/register', express.json({ limit: '64kb' }), (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const redirectUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];

    if (redirectUris.length === 0 || !redirectUris.every((u) => isAllowedRedirectUri(u))) {
      console.warn('[oauth] rejected /register redirect_uris:', JSON.stringify(redirectUris));
      return res.status(400).json({
        error: 'invalid_redirect_uri',
        error_description:
          'redirect_uris must be a non-empty list of allowed OAuth redirect URLs',
      });
    }

    const authMethod =
      typeof body.token_endpoint_auth_method === 'string'
        ? body.token_endpoint_auth_method
        : 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
      return res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'Unsupported token_endpoint_auth_method',
      });
    }

    const grantTypes = Array.isArray(body.grant_types)
      ? body.grant_types
      : ['authorization_code', 'refresh_token'];
    if (
      grantTypes.length === 0 ||
      !grantTypes.every((g) => ['authorization_code', 'refresh_token'].includes(g))
    ) {
      return res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'Unsupported grant_types',
      });
    }

    const responseTypes = Array.isArray(body.response_types) ? body.response_types : ['code'];
    if (responseTypes.length !== 1 || responseTypes[0] !== 'code') {
      return res.status(400).json({
        error: 'invalid_client_metadata',
        error_description: 'Only response_types=["code"] is supported',
      });
    }

    let scope;
    if (body.scope === undefined || body.scope === null || (typeof body.scope === 'string' && !body.scope.trim())) {
      scope = SUPPORTED_SCOPES.join(' ');
    } else if (typeof body.scope !== 'string') {
      return res.status(400).json({
        error: 'invalid_scope',
        error_description: 'Requested scope is not supported',
      });
    } else {
      scope = normalizeScope(body.scope);
      if (!scope) {
        return res.status(400).json({
          error: 'invalid_scope',
          error_description: 'Requested scope is not supported',
        });
      }
    }
    const clientName =
      typeof body.client_name === 'string' && body.client_name.trim()
        ? body.client_name.trim().slice(0, 128)
        : 'ChatGPT Connector';

    const now = Date.now();
    stmts.pruneExpiredGrants.run(now);
    stmts.pruneStaleClients.run(now - STALE_CLIENT_TTL_MS, now);

    const { count: clientCount } = stmts.countClients.get();
    if (clientCount >= MAX_REGISTERED_CLIENTS) {
      return res.status(429).json({
        error: 'too_many_requests',
        error_description: 'Client registration limit reached',
      });
    }

    const clientId = `pr_cli_${crypto.randomBytes(16).toString('hex')}`;
    const clientSecret = authMethod === 'none' ? null : randomToken('pr_sec_', 32);
    const clientSecretHash = clientSecret ? sha256Hex(clientSecret) : null;

    stmts.insertClient.run(
      clientId,
      clientSecretHash,
      clientName,
      JSON.stringify(redirectUris),
      JSON.stringify(grantTypes),
      JSON.stringify(responseTypes),
      authMethod,
      scope,
      now
    );

    const responsePayload = {
      client_id: clientId,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      scope,
    };
    if (clientSecret) {
      responsePayload.client_secret = clientSecret;
      responsePayload.client_secret_expires_at = 0;
    }

    return res.status(201).json(responsePayload);
  });

  function setConsentHeaders(res) {
    res.set({
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://oauth-redirect.googleusercontent.com https://oauth-redirect-sandbox.googleusercontent.com https://oauth-redirect-test.googleusercontent.com; frame-ancestors 'none'; base-uri 'none'",
    });
  }

  // OAuth 2.1 Authorization Endpoint (GET)
  app.get('/authorize', (req, res) => {
    setConsentHeaders(res);
    const {
      response_type: responseType,
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      scope: rawScope,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      resource,
    } = req.query;

    if (typeof clientId !== 'string' || !clientId) {
      return res.status(400).send('Missing client_id');
    }
    const client = stmts.getClient.get(clientId);
    if (!client) {
      return res.status(400).send('Unknown client_id');
    }

    const registeredUris = JSON.parse(client.redirect_uris);
    if (
      typeof redirectUri !== 'string' ||
      !registeredUris.includes(redirectUri) ||
      !isAllowedRedirectUri(redirectUri)
    ) {
      return res.status(400).send('Invalid redirect_uri');
    }

    const redirectError = (error, description) => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      if (description) target.searchParams.set('error_description', description);
      if (typeof state === 'string' && state) target.searchParams.set('state', state);
      target.searchParams.set('iss', config.PUBLIC_URL);
      return res.redirect(302, target.toString());
    };

    if (responseType !== 'code') {
      return redirectError('unsupported_response_type', 'Only response_type=code is supported');
    }

    if (
      typeof codeChallenge !== 'string' ||
      !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge) ||
      codeChallengeMethod !== 'S256'
    ) {
      return redirectError('invalid_request', 'PKCE S256 code_challenge is required');
    }

    const scope = normalizeScope(typeof rawScope === 'string' ? rawScope : '', client.scope);
    if (!scope) {
      return redirectError('invalid_scope', 'Requested scope is not permitted');
    }

    const resourceCheck = normalizeAndValidateResource(resource, config.PUBLIC_URL);
    if (!resourceCheck.ok) {
      return redirectError('invalid_target', 'Requested resource is not supported');
    }

    const nonce = createConsentNonce({
      clientId,
      clientName: client.client_name,
      redirectUri,
      state: typeof state === 'string' ? state : '',
      scope,
      codeChallenge,
      codeChallengeMethod: 'S256',
      resource: resourceCheck.value ?? `${config.PUBLIC_URL}/mcp`,
      retries: 0,
    });

    return res.status(200).type('html').send(
      renderConsentPage({
        clientName: client.client_name,
        scope,
        nonce,
      })
    );
  });

  // OAuth 2.1 Authorization Endpoint (POST)
  app.post('/authorize', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    setConsentHeaders(res);

    const origin = req.get('origin');
    const isSameOrigin =
      origin === config.PUBLIC_URL ||
      ((!origin || origin === 'null') &&
        (req.get('sec-fetch-site') === 'same-origin' ||
          (req.get('referer') || '').startsWith(`${config.PUBLIC_URL}/`)));
    if (!isSameOrigin) {
      return res.status(403).send('Forbidden: invalid Origin header');
    }

    const nonce = typeof req.body?.nonce === 'string' ? req.body.nonce : '';
    const entry = pendingConsents.get(nonce);
    pendingConsents.delete(nonce);

    if (!entry || entry.expiresAt <= Date.now()) {
      return res.status(400).send('Authorization session expired. Please restart OAuth flow.');
    }

    const action = req.body?.action;
    if (action === 'deny') {
      const target = new URL(entry.redirectUri);
      target.searchParams.set('error', 'access_denied');
      if (entry.state) target.searchParams.set('state', entry.state);
      target.searchParams.set('iss', config.PUBLIC_URL);
      return res.redirect(303, target.toString());
    }

    const ownerCode = typeof req.body?.owner_code === 'string' ? req.body.owner_code.trim() : '';
    if (!timingSafeEqualStr(ownerCode, config.OWNER_CODE)) {
      const nextRetries = (entry.retries || 0) + 1;
      if (nextRetries >= MAX_OWNER_CODE_RETRIES) {
        return res
          .status(429)
          .send('Too many invalid owner code attempts. Please restart OAuth flow.');
      }
      const retryNonce = createConsentNonce({
        clientId: entry.clientId,
        clientName: entry.clientName,
        redirectUri: entry.redirectUri,
        state: entry.state,
        scope: entry.scope,
        codeChallenge: entry.codeChallenge,
        codeChallengeMethod: entry.codeChallengeMethod,
        resource: entry.resource,
        retries: nextRetries,
      });
      return res.status(403).type('html').send(
        renderConsentPage({
          clientName: entry.clientName,
          scope: entry.scope,
          nonce: retryNonce,
          errorMessage: 'Invalid owner code. Please try again.',
        })
      );
    }

    const code = randomToken('pr_code_', 32);
    const now = Date.now();
    stmts.insertGrant.run(
      'authorization_code',
      sha256Hex(code),
      entry.clientId,
      entry.scope,
      entry.redirectUri,
      entry.codeChallenge,
      entry.codeChallengeMethod,
      entry.resource,
      null,
      now + AUTH_CODE_TTL_MS,
      now
    );

    const target = new URL(entry.redirectUri);
    target.searchParams.set('code', code);
    if (entry.state) target.searchParams.set('state', entry.state);
    target.searchParams.set('iss', config.PUBLIC_URL);
    return res.redirect(303, target.toString());
  });

  // OAuth 2.1 Token Endpoint
  app.post(
    '/token',
    express.urlencoded({ extended: false, limit: '32kb' }),
    express.json({ limit: '32kb' }),
    (req, res) => {
      res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const grantType = body.grant_type;

      const basic = parseBasicAuth(req.get('authorization'));
      const clientId = basic?.clientId || (typeof body.client_id === 'string' ? body.client_id : '');
      const clientSecret =
        basic?.clientSecret || (typeof body.client_secret === 'string' ? body.client_secret : '');

      if (!clientId) {
        return res.status(401).json({ error: 'invalid_client', error_description: 'Missing client_id' });
      }
      const client = stmts.getClient.get(clientId);
      if (!client) {
        return res.status(401).json({ error: 'invalid_client', error_description: 'Unknown client_id' });
      }

      if (client.token_endpoint_auth_method !== 'none') {
        if (!clientSecret || !client.client_secret_hash) {
          return res
            .status(401)
            .json({ error: 'invalid_client', error_description: 'Client authentication required' });
        }
        if (!timingSafeEqualStr(sha256Hex(clientSecret), client.client_secret_hash)) {
          return res
            .status(401)
            .json({ error: 'invalid_client', error_description: 'Invalid client credentials' });
        }
      }

      const now = Date.now();

      if (grantType === 'authorization_code') {
        const code = typeof body.code === 'string' ? body.code : '';
        const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
        const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';

        if (!code || !redirectUri || !codeVerifier) {
          return res.status(400).json({
            error: 'invalid_request',
            error_description: 'code, redirect_uri, and code_verifier are required',
          });
        }

        const row = stmts.getGrantByHash.get(sha256Hex(code), 'authorization_code');
        if (
          !row ||
          row.client_id !== clientId ||
          row.redirect_uri !== redirectUri ||
          row.consumed_at !== null ||
          row.revoked_at !== null ||
          row.expires_at <= now
        ) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid or expired code' });
        }

        const expectedChallenge = sha256Base64Url(codeVerifier);
        if (!timingSafeEqualStr(expectedChallenge, row.code_challenge || '')) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
        }

        const resourceCheck = normalizeAndValidateResource(body.resource, config.PUBLIC_URL);
        if (!resourceCheck.ok) {
          return res.status(400).json({ error: 'invalid_target', error_description: 'Requested resource is not supported' });
        }
        const targetResource = resourceCheck.value ?? row.resource ?? `${config.PUBLIC_URL}/mcp`;

        const familyId = `fam_${crypto.randomBytes(16).toString('hex')}`;
        const accessToken = randomToken('pr_at_', 32);
        const refreshToken = randomToken('pr_rt_', 32);

        db.exec('BEGIN IMMEDIATE');
        try {
          const consumed = stmts.consumeGrant.run(now, row.id);
          if (consumed.changes !== 1) {
            db.exec('ROLLBACK');
            return res.status(400).json({ error: 'invalid_grant', error_description: 'Authorization code already used' });
          }

          stmts.insertGrant.run(
            'access_token',
            sha256Hex(accessToken),
            clientId,
            row.scope,
            null,
            null,
            null,
            targetResource,
            familyId,
            now + ACCESS_TOKEN_TTL_MS,
            now
          );
          stmts.insertGrant.run(
            'refresh_token',
            sha256Hex(refreshToken),
            clientId,
            row.scope,
            null,
            null,
            null,
            targetResource,
            familyId,
            now + REFRESH_TOKEN_TTL_MS,
            now
          );
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore rollback failure
          }
          throw err;
        }

        return res.status(200).json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: refreshToken,
          scope: row.scope,
        });
      }

      if (grantType === 'refresh_token') {
        const refreshTokenInput = typeof body.refresh_token === 'string' ? body.refresh_token : '';
        if (!refreshTokenInput) {
          return res.status(400).json({ error: 'invalid_request', error_description: 'refresh_token is required' });
        }

        const row = stmts.getGrantByHash.get(sha256Hex(refreshTokenInput), 'refresh_token');
        if (!row || row.client_id !== clientId) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid refresh_token' });
        }

        if (row.consumed_at !== null) {
          // Reuse detection: revoke entire token family
          if (row.family_id) {
            stmts.revokeFamily.run(now, row.family_id);
          }
          return res
            .status(400)
            .json({ error: 'invalid_grant', error_description: 'Refresh token reuse detected' });
        }

        if (row.revoked_at !== null || row.expires_at <= now) {
          return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token expired or revoked' });
        }

        // Validate scope and resource BEFORE consuming the refresh token
        const requestedScope =
          typeof body.scope === 'string' && body.scope.trim()
            ? normalizeScope(body.scope, row.scope)
            : body.scope !== undefined && body.scope !== null && body.scope !== ''
              ? null
              : row.scope;
        if (!requestedScope) {
          return res.status(400).json({ error: 'invalid_scope', error_description: 'Scope exceeds original grant' });
        }

        const resourceCheck = normalizeAndValidateResource(body.resource, config.PUBLIC_URL);
        if (!resourceCheck.ok) {
          return res.status(400).json({ error: 'invalid_target', error_description: 'Requested resource is not supported' });
        }
        const targetResource = resourceCheck.value ?? row.resource;

        const accessToken = randomToken('pr_at_', 32);
        const nextRefreshToken = randomToken('pr_rt_', 32);

        db.exec('BEGIN IMMEDIATE');
        try {
          const consumed = stmts.consumeGrant.run(now, row.id);
          if (consumed.changes !== 1) {
            if (row.family_id) stmts.revokeFamily.run(now, row.family_id);
            db.exec('COMMIT');
            return res.status(400).json({ error: 'invalid_grant', error_description: 'Refresh token already rotated' });
          }

          stmts.insertGrant.run(
            'access_token',
            sha256Hex(accessToken),
            clientId,
            requestedScope,
            null,
            null,
            null,
            targetResource,
            row.family_id,
            now + ACCESS_TOKEN_TTL_MS,
            now
          );
          stmts.insertGrant.run(
            'refresh_token',
            sha256Hex(nextRefreshToken),
            clientId,
            requestedScope,
            null,
            null,
            null,
            targetResource,
            row.family_id,
            now + REFRESH_TOKEN_TTL_MS,
            now
          );
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // ignore rollback failure
          }
          throw err;
        }

        return res.status(200).json({
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
          refresh_token: nextRefreshToken,
          scope: requestedScope,
        });
      }

      return res.status(400).json({
        error: 'unsupported_grant_type',
        error_description: 'Supported grant types: authorization_code, refresh_token',
      });
    }
  );

  function requireOAuth(req, res, next) {
    const authHeader = req.get('authorization') || '';
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const wwwAuth = `Bearer resource_metadata="${config.PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", scope="${SUPPORTED_SCOPES.join(' ')}"`;

    if (!match) {
      res.set('WWW-Authenticate', wwwAuth);
      return res.status(401).json({ error: 'unauthorized', error_description: 'Missing Bearer token' });
    }

    const token = match[1].trim();
    const row = stmts.getActiveAccessToken.get(sha256Hex(token), Date.now());
    if (!row) {
      res.set('WWW-Authenticate', wwwAuth);
      return res.status(401).json({ error: 'invalid_token', error_description: 'Invalid or expired access token' });
    }

    if (row.resource != null && !normalizeAndValidateResource(row.resource, config.PUBLIC_URL).ok) {
      res.set('WWW-Authenticate', wwwAuth);
      return res.status(401).json({ error: 'invalid_token', error_description: 'Access token resource mismatch' });
    }

    const scopes = new Set(String(row.scope || '').split(/\s+/).filter(Boolean));
    req.oauthClientId = row.client_id;
    req.oauthScope = row.scope;
    req.oauthScopes = scopes;
    req.oauthWrite = scopes.has('mcp:write');
    return next();
  }

  return requireOAuth;
}
