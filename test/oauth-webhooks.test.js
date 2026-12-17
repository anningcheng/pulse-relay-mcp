import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import express from 'express';
import { Webhook } from 'standardwebhooks';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, parseWarmPoolTargets } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { resolveModelRoute } from '../src/models.js';
import { installOAuth, isAllowedRedirectUri } from '../src/oauth.js';
import {
  createWebhookHub,
  PULSE_READY_EVENT,
  PULSE_READY_PAYLOAD_SCHEMA,
  validateWebhookUrl,
} from '../src/webhooks.js';

function makeTestConfig(overrides = {}) {
  return loadConfig({
    PUBLIC_URL: 'https://relay.example.test',
    API_KEY: 'a'.repeat(40),
    OWNER_CODE: 'o'.repeat(40),
    EVENT_KEY: crypto.randomBytes(32).toString('base64url'),
    ...overrides,
  });
}

function sha256Base64Url(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64url');
}

function extractNonce(html) {
  const match = /name="nonce"\s+value="([^"]+)"/.exec(html);
  assert.ok(match, 'Expected consent form nonce in HTML');
  return match[1];
}

async function startTestServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('OAuth 2.1: metadata, DCR, redirect URI allowlist, PKCE S256, OWNER_CODE, and refresh rotation + reuse revocation', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeTestConfig();
  const app = express();
  const requireOAuth = installOAuth(app, db, config);

  app.get('/protected', requireOAuth, (req, res) => {
    res.json({
      clientId: req.oauthClientId,
      scope: req.oauthScope,
      write: req.oauthWrite,
    });
  });

  const srv = await startTestServer(app);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  // 1. Redirect URI unit checks
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect'), true);
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc123'), true);
  assert.equal(
    isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-987052dacd7e232b7f5a0499'),
    true,
  );
  assert.equal(
    isAllowedRedirectUri('https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-987052dacd7e232b7f5a0499'),
    true,
  );
  assert.equal(
    isAllowedRedirectUri('https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-987052dacd7e232b7f5a0499'),
    true,
  );
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/r/'), false);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/other/abc'), false);
  assert.equal(isAllowedRedirectUri('http://chatgpt.com/connector_platform_oauth_redirect'), false);
  assert.equal(isAllowedRedirectUri('https://evil.com/connector_platform_oauth_redirect'), false);
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/../admin'), false);
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect?x=1'), false);

  // 2. Well-known metadata
  const prMetaRes = await fetch(`${srv.baseUrl}/.well-known/oauth-protected-resource/mcp`);
  assert.equal(prMetaRes.status, 200);
  const prMeta = await prMetaRes.json();
  assert.equal(prMeta.resource, `${config.PUBLIC_URL}/mcp`);
  assert.deepEqual(prMeta.authorization_servers, [config.PUBLIC_URL]);

  const asMetaRes = await fetch(`${srv.baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(asMetaRes.status, 200);
  const asMeta = await asMetaRes.json();
  assert.equal(asMeta.issuer, config.PUBLIC_URL);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
  assert.equal(asMeta.authorization_response_iss_parameter_supported, true);

  // 3. DCR rejects invalid redirect URI
  const badDcr = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }),
  });
  assert.equal(badDcr.status, 400);

  // 4. DCR registers valid client
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcrRes = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Dot Test Client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(dcrRes.status, 201);
  const client = await dcrRes.json();
  assert.ok(client.client_id.startsWith('pr_cli_'));

  // 5. GET /authorize without PKCE redirects with invalid_request
  const noPkceRes = await fetch(
    `${srv.baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st1`,
    { redirect: 'manual' },
  );
  assert.equal(noPkceRes.status, 302);
  const noPkceLoc = new URL(noPkceRes.headers.get('location'));
  assert.equal(noPkceLoc.searchParams.get('error'), 'invalid_request');
  assert.equal(noPkceLoc.searchParams.get('state'), 'st1');

  // 6. GET /authorize with PKCE S256 renders consent HTML
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = sha256Base64Url(codeVerifier);
  const authGetRes = await fetch(
    `${srv.baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=st_ok&scope=mcp:read%20mcp:write&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256`,
    { redirect: 'manual' },
  );
  assert.equal(authGetRes.status, 200);
  assert.equal(authGetRes.headers.get('referrer-policy'), 'same-origin');
  const nonce1 = extractNonce(await authGetRes.text());

  // 7. POST /authorize with bad Origin or Origin: null without same-origin signal is rejected (403)
  const badOriginRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://attacker.example',
    },
    body: new URLSearchParams({ nonce: nonce1, owner_code: config.OWNER_CODE, action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(badOriginRes.status, 403);

  const nullOriginCrossSiteRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'null',
      'Sec-Fetch-Site': 'cross-site',
    },
    body: new URLSearchParams({ nonce: nonce1, owner_code: config.OWNER_CODE, action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(nullOriginCrossSiteRes.status, 403);

  // 8. POST /authorize with wrong OWNER_CODE returns 403 + retry nonce (accepts Origin: null + Sec-Fetch-Site: same-origin)
  const wrongCodeRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'null',
      'Sec-Fetch-Site': 'same-origin',
    },
    body: new URLSearchParams({ nonce: nonce1, owner_code: 'wrong-code', action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(wrongCodeRes.status, 403);
  const nonce2 = extractNonce(await wrongCodeRes.text());
  assert.notEqual(nonce2, nonce1);

  // 9. POST /authorize with correct OWNER_CODE (trimmed) redirects 303 with code and iss
  const approveRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: config.PUBLIC_URL,
    },
    body: new URLSearchParams({ nonce: nonce2, owner_code: `  ${config.OWNER_CODE}  `, action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(approveRes.status, 303);
  const approveLoc = new URL(approveRes.headers.get('location'));
  const authCode = approveLoc.searchParams.get('code');
  assert.ok(authCode && authCode.startsWith('pr_code_'));
  assert.equal(approveLoc.searchParams.get('state'), 'st_ok');
  assert.equal(approveLoc.searchParams.get('iss'), config.PUBLIC_URL);

  // 10. POST /token with wrong PKCE verifier fails
  const badPkceTokenRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: 'wrong-verifier-value-that-does-not-match',
    }),
  });
  assert.equal(badPkceTokenRes.status, 400);
  assert.equal((await badPkceTokenRes.json()).error, 'invalid_grant');

  // 11. POST /token with valid PKCE verifier succeeds
  const tokenRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tok1 = await tokenRes.json();
  assert.ok(tok1.access_token.startsWith('pr_at_'));
  assert.ok(tok1.refresh_token.startsWith('pr_rt_'));
  assert.equal(tok1.token_type, 'Bearer');

  // Reusing authorization code fails
  const codeReuseRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(codeReuseRes.status, 400);

  // Access token works on protected endpoint
  const prot1 = await fetch(`${srv.baseUrl}/protected`, {
    headers: { Authorization: `Bearer ${tok1.access_token}` },
  });
  assert.equal(prot1.status, 200);
  const prot1Body = await prot1.json();
  assert.equal(prot1Body.clientId, client.client_id);
  assert.equal(prot1Body.write, true);

  // 12. Refresh token rotation
  const refreshRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: tok1.refresh_token,
    }),
  });
  assert.equal(refreshRes.status, 200);
  const tok2 = await refreshRes.json();
  assert.notEqual(tok2.refresh_token, tok1.refresh_token);
  assert.notEqual(tok2.access_token, tok1.access_token);

  // 13. Refresh token reuse detection revokes entire family
  const reuseRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: tok1.refresh_token,
    }),
  });
  assert.equal(reuseRes.status, 400);
  const reuseBody = await reuseRes.json();
  assert.equal(reuseBody.error, 'invalid_grant');

  // Both tok2.access_token and tok2.refresh_token are now revoked!
  const protRevoked = await fetch(`${srv.baseUrl}/protected`, {
    headers: { Authorization: `Bearer ${tok2.access_token}` },
  });
  assert.equal(protRevoked.status, 401);
  assert.match(protRevoked.headers.get('www-authenticate') || '', /resource_metadata=/);

  const rtRevoked = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: tok2.refresh_token,
    }),
  });
  assert.equal(rtRevoked.status, 400);
});

test('Webhooks: URL/IP validation, AES-GCM encryption at rest, challenge verification, payload schema, retries & abort', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeTestConfig();
  t.after(() => db.close());

  const publicLookup = async () => [{ address: '104.18.32.47', family: 4 }];
  const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const privateLookup = async () => [{ address: '10.0.0.5', family: 4 }];

  // 1. validateWebhookUrl checks
  const validUrl = await validateWebhookUrl('https://hooks.chatgpt.com/v1/events', publicLookup);
  assert.equal(validUrl, 'https://hooks.chatgpt.com/v1/events');

  await assert.rejects(() => validateWebhookUrl('http://hooks.chatgpt.com/v1/events', publicLookup), /https/i);
  await assert.rejects(() => validateWebhookUrl('https://evil.example.com/hook', publicLookup), /chatgpt\.com|openai\.com/i);
  await assert.rejects(() => validateWebhookUrl('https://hooks.openai.com:8443/hook', publicLookup), /443/);
  await assert.rejects(() => validateWebhookUrl('https://hooks.chatgpt.com/v1/events', loopbackLookup), /non-public/i);
  await assert.rejects(() => validateWebhookUrl('https://hooks.openai.com/v1/events', privateLookup), /non-public/i);

  // 2. Payload schema check (no firstTurnReview, kind enum task | replenish_warm)
  assert.deepEqual(PULSE_READY_PAYLOAD_SCHEMA.properties.kind.enum, ['task', 'replenish_warm']);
  assert.equal('firstTurnReview' in PULSE_READY_PAYLOAD_SCHEMA.properties, false);
  assert.deepEqual(PULSE_READY_PAYLOAD_SCHEMA.required, ['kind', 'preferredModel']);

  // 3. Mock MCP server + mock fetch for challenge & delivery retries
  const handlers = new Map();
  const fakeMcp = {
    setRequestHandler(schema, fn) {
      const method = schema.shape.method._def.value;
      handlers.set(method, fn);
    },
  };

  let failDeliveriesRemaining = 2;
  const deliveredCalls = [];
  const subSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;

  const mockFetch = async (url, init) => {
    const bodyText = String(init.body || '');
    const parsed = JSON.parse(bodyText);

    // Verify Standard Webhooks signature on every outbound call
    const wh = new Webhook(subSecret);
    wh.verify(bodyText, {
      'webhook-id': init.headers['webhook-id'],
      'webhook-timestamp': init.headers['webhook-timestamp'],
      'webhook-signature': init.headers['webhook-signature'],
    });

    if (parsed.type === 'verification' || parsed.type === 'events.challenge') {
      assert.ok(init.headers['X-MCP-Subscription-Id']);
      return new Response(JSON.stringify({ challenge: parsed.challenge }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    deliveredCalls.push({ url, headers: init.headers, body: parsed });
    if (failDeliveriesRemaining > 0) {
      failDeliveriesRemaining -= 1;
      return new Response('upstream error', { status: 500 });
    }
    return new Response('ok', { status: 200 });
  };

  const hub = createWebhookHub(db, config, {
    fetch: mockFetch,
    lookup: publicLookup,
    baseRetryDelayMs: 10,
  });
  hub.attachMcpEvents(fakeMcp);

  // events/list
  const listRes = await handlers.get('events/list')({ method: 'events/list' });
  assert.equal(listRes.events.length, 1);
  assert.equal(listRes.events[0].name, PULSE_READY_EVENT);

  // events/subscribe (Dot 2026-07-28 nested delivery shape)
  const targetUrl = 'https://hooks.openai.com/dot/pulse';
  const subRes = await handlers.get('events/subscribe')({
    method: 'events/subscribe',
    params: {
      name: PULSE_READY_EVENT,
      delivery: {
        mode: 'webhook',
        url: targetUrl,
        secret: subSecret,
      },
    },
  });
  assert.ok(subRes.id.startsWith('sub_'));
  assert.equal(subRes.subscriptionId, subRes.id);
  assert.equal(subRes.event, PULSE_READY_EVENT);
  assert.equal(subRes.cursor, null);
  assert.equal(subRes.truncated, false);
  assert.ok(subRes.refreshBefore);
  assert.equal(hub.listSubscriptions().length, 1);

  // Verify AES-256-GCM encryption at rest in SQLite
  const rawRow = db.prepare('SELECT encrypted_target, encrypted_secret FROM relay_event_subs WHERE subscription_id = ?').get(subRes.subscriptionId);
  assert.ok(rawRow.encrypted_target.startsWith('v1:'));
  assert.ok(rawRow.encrypted_secret.startsWith('v1:'));
  assert.equal(rawRow.encrypted_target.includes('openai.com'), false);
  assert.equal(rawRow.encrypted_secret.includes(subSecret), false);

  // emitPulseReady retries twice (500, 500) and succeeds on 3rd attempt
  const emitRes = await hub.emitPulseReady({
    kind: 'task',
    taskId: 'tsk_123',
    agentName: null,
    newAgentName: 'pr_abc',
    preferredModel: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    poolTarget: 1,
  });
  assert.deepEqual(emitRes, { attempted: 1, delivered: 1 });
  assert.equal(deliveredCalls.length, 3);
  assert.equal(deliveredCalls[2].body.event, PULSE_READY_EVENT);
  assert.equal(deliveredCalls[2].body.data.kind, 'task');
  assert.equal(deliveredCalls[2].body.data.preferredModel, 'gpt-6.3-astra');
  assert.equal(deliveredCalls[2].body.data.reasoningEffort, 'low');

  // Abortable retry test
  failDeliveriesRemaining = 10;
  deliveredCalls.length = 0;
  const ac = new AbortController();
  const slowHub = createWebhookHub(db, config, {
    fetch: async (url, init) => {
      deliveredCalls.push(url);
      setTimeout(() => ac.abort(), 15);
      return new Response('fail', { status: 500 });
    },
    lookup: publicLookup,
    baseRetryDelayMs: 5000,
  });
  const t0 = Date.now();
  const abortRes = await slowHub.emitPulseReady(
    { kind: 'replenish_warm', preferredModel: 'gpt-6.3-astra', reasoningEffort: 'low' },
    ac.signal,
  );
  const elapsed = Date.now() - t0;
  assert.deepEqual(abortRes, { attempted: 1, delivered: 0 });
  assert.equal(deliveredCalls.length, 1);
  assert.ok(elapsed < 1000, `Expected abort to cut retry wait short, took ${elapsed}ms`);

  // events/unsubscribe (Dot 2026-07-28 delivery.url shape)
  const unsubRes = await handlers.get('events/unsubscribe')({
    method: 'events/unsubscribe',
    params: { name: PULSE_READY_EVENT, delivery: { mode: 'webhook', url: targetUrl } },
  });
  assert.equal(unsubRes.unsubscribed, true);
  assert.equal(hub.listSubscriptions().length, 0);
});

test('OAuth /register prunes stale clients and returns 429 at 500 clients', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeTestConfig();
  const app = express();
  installOAuth(app, db, config);
  const srv = await startTestServer(app);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const now = Date.now();
  const staleCreatedAt = now - 31 * 24 * 60 * 60 * 1000;
  const insertClient = db.prepare(`
    INSERT INTO relay_oauth_clients (
      client_id, client_secret_hash, client_name, redirect_uris,
      grant_types, response_types, token_endpoint_auth_method, scope, created_at
    ) VALUES (?, NULL, ?, ?, '["authorization_code"]', '["code"]', 'none', 'mcp:read mcp:write', ?)
  `);

  // Seed 499 fresh clients + 1 stale (>30d) client with an expired grant -> stale one should be pruned on /register
  for (let i = 0; i < 499; i += 1) {
    insertClient.run(`pr_cli_fresh_${i}`, `Fresh ${i}`, JSON.stringify([redirectUri]), now);
  }
  insertClient.run('pr_cli_stale_0', 'Stale 0', JSON.stringify([redirectUri]), staleCreatedAt);
  db.prepare(`
    INSERT INTO relay_oauth_grants (
      grant_type, token_hash, client_id, scope, expires_at, created_at
    ) VALUES ('access_token', 'expired_tok_hash', 'pr_cli_stale_0', 'mcp:read', ?, ?)
  `).run(now - 1000, staleCreatedAt);

  // Registration succeeds (201) because stale client + expired grant are pruned, bringing count to 500
  const okRes = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri] }),
  });
  assert.equal(okRes.status, 201);
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS count FROM relay_oauth_clients WHERE client_id = 'pr_cli_stale_0'`).get().count,
    0,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM relay_oauth_clients').get().count, 500);

  // Next registration hits the 500-client cap -> 429 too_many_requests
  const capRes = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [redirectUri] }),
  });
  assert.equal(capRes.status, 429);
  const capBody = await capRes.json();
  assert.deepEqual(capBody, {
    error: 'too_many_requests',
    error_description: 'Client registration limit reached',
  });
});

test('Webhooks decrypt failure logs clear error and removes unreadable subscription row', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());

  const oldConfig = makeTestConfig();
  const rotatedConfig = makeTestConfig(); // different random EVENT_KEY
  const publicLookup = async () => [{ address: '104.18.32.47', family: 4 }];
  const subSecret = `whsec_${crypto.randomBytes(32).toString('base64')}`;

  // Subscribe with oldConfig
  const handlers = new Map();
  const fakeMcp = {
    setRequestHandler(schema, fn) {
      handlers.set(schema.shape.method._def.value, fn);
    },
  };
  const oldHub = createWebhookHub(db, oldConfig, {
    fetch: async (_url, init) => {
      const parsed = JSON.parse(String(init.body || '{}'));
      return new Response(JSON.stringify({ challenge: parsed.challenge }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
    lookup: publicLookup,
    baseRetryDelayMs: 10,
  });
  oldHub.attachMcpEvents(fakeMcp);

  const subRes = await handlers.get('events/subscribe')({
    method: 'events/subscribe',
    params: {
      name: PULSE_READY_EVENT,
      delivery: { mode: 'webhook', url: 'https://hooks.openai.com/dot/rotated', secret: subSecret },
    },
  });
  assert.equal(oldHub.listSubscriptions().length, 1);

  // Create new hub with rotated EVENT_KEY and emit -> decrypt fails, logs error, deletes unreadable row
  const errorLogs = [];
  const origConsoleError = console.error;
  console.error = (...args) => errorLogs.push(args.join(' '));
  t.after(() => {
    console.error = origConsoleError;
  });

  const rotatedHub = createWebhookHub(db, rotatedConfig, {
    fetch: async () => {
      throw new Error('fetch must not be called when decrypt fails');
    },
    lookup: publicLookup,
    baseRetryDelayMs: 10,
  });

  const emitRes = await rotatedHub.emitPulseReady({
    kind: 'task',
    taskId: 'tsk_rotated',
    preferredModel: 'gpt-6.3-astra',
    reasoningEffort: 'low',
  });
  assert.deepEqual(emitRes, { attempted: 1, delivered: 0 });
  assert.equal(rotatedHub.listSubscriptions().length, 0);
  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /Failed to decrypt subscription/);
  assert.ok(errorLogs[0].includes(subRes.subscriptionId));
  assert.match(errorLogs[0], /check EVENT_KEY/);
});

test('OAuth security fixes: refresh invalid_scope preserves token family, resource validation, /register invalid_scope, and owner_code retry cap', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeTestConfig();
  const app = express();
  const requireOAuth = installOAuth(app, db, config);

  app.get('/protected', requireOAuth, (req, res) => {
    res.json({ clientId: req.oauthClientId, scope: req.oauthScope });
  });

  const srv = await startTestServer(app);
  t.after(async () => {
    await srv.close();
    db.close();
  });

  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';

  // 1. POST /register with explicit invalid scope returns 400 invalid_scope
  const badScopeReg = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      scope: 'admin:all',
    }),
  });
  assert.equal(badScopeReg.status, 400);
  assert.equal((await badScopeReg.json()).error, 'invalid_scope');

  // Register a read-only client
  const dcrRes = await fetch(`${srv.baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      scope: 'mcp:read',
    }),
  });
  assert.equal(dcrRes.status, 201);
  const client = await dcrRes.json();
  assert.equal(client.scope, 'mcp:read');

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = sha256Base64Url(codeVerifier);

  // 2. GET /authorize rejects foreign resource with invalid_target
  const badResAuth = await fetch(
    `${srv.baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&resource=${encodeURIComponent('https://other.example/mcp')}`,
    { redirect: 'manual' },
  );
  assert.equal(badResAuth.status, 302);
  assert.equal(new URL(badResAuth.headers.get('location')).searchParams.get('error'), 'invalid_target');

  // 3. POST /authorize caps failed owner_code retries at 5 attempts
  const retryAuthGet = await fetch(
    `${srv.baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&resource=${encodeURIComponent(`${config.PUBLIC_URL}/`)}`,
    { redirect: 'manual' },
  );
  assert.equal(retryAuthGet.status, 200);
  let retryNonce = extractNonce(await retryAuthGet.text());
  for (let i = 0; i < 4; i += 1) {
    const r = await fetch(`${srv.baseUrl}/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: config.PUBLIC_URL },
      body: new URLSearchParams({ nonce: retryNonce, owner_code: 'wrong-code', action: 'approve' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 403);
    retryNonce = extractNonce(await r.text());
  }
  const lockedRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: config.PUBLIC_URL },
    body: new URLSearchParams({ nonce: retryNonce, owner_code: 'wrong-code', action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(lockedRes.status, 429);

  // 4. Complete valid authorization flow for mcp:read
  const okAuthGet = await fetch(
    `${srv.baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=mcp:read&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256&resource=${encodeURIComponent(`${config.PUBLIC_URL}/mcp`)}`,
    { redirect: 'manual' },
  );
  assert.equal(okAuthGet.status, 200);
  const okNonce = extractNonce(await okAuthGet.text());
  const approveRes = await fetch(`${srv.baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: config.PUBLIC_URL },
    body: new URLSearchParams({ nonce: okNonce, owner_code: config.OWNER_CODE, action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(approveRes.status, 303);
  const authCode = new URL(approveRes.headers.get('location')).searchParams.get('code');

  // POST /token rejects invalid resource without consuming authorization code
  const badResToken = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      resource: 'https://evil.example/mcp',
    }),
  });
  assert.equal(badResToken.status, 400);
  assert.equal((await badResToken.json()).error, 'invalid_target');

  // Exchange authorization code validly
  const tokenRes = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: client.client_id,
      code: authCode,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tok1 = await tokenRes.json();

  // 5. Refresh with invalid/escalated scope returns 400 invalid_scope and does NOT consume or revoke the token family
  const badScopeRefresh = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: tok1.refresh_token,
      scope: 'mcp:write',
    }),
  });
  assert.equal(badScopeRefresh.status, 400);
  assert.equal((await badScopeRefresh.json()).error, 'invalid_scope');

  // Active access token still works
  const stillActive = await fetch(`${srv.baseUrl}/protected`, {
    headers: { Authorization: `Bearer ${tok1.access_token}` },
  });
  assert.equal(stillActive.status, 200);

  // Subsequent refresh with valid scope succeeds (token was NOT consumed by failed scope check)
  const goodRefresh = await fetch(`${srv.baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: client.client_id,
      refresh_token: tok1.refresh_token,
      scope: 'mcp:read',
    }),
  });
  assert.equal(goodRefresh.status, 200);
  const tok2 = await goodRefresh.json();
  assert.ok(tok2.access_token.startsWith('pr_at_'));

  // 6. requireOAuth allows legacy NULL resource rows, rejects mismatched resource rows
  const legacyToken = 'pr_at_legacy_null_resource_token';
  const foreignToken = 'pr_at_foreign_resource_token';
  const now = Date.now();
  const insertGrant = db.prepare(`
    INSERT INTO relay_oauth_grants (
      grant_type, token_hash, client_id, scope, resource, expires_at, created_at
    ) VALUES ('access_token', ?, ?, 'mcp:read', ?, ?, ?)
  `);
  insertGrant.run(
    crypto.createHash('sha256').update(legacyToken, 'utf8').digest('hex'),
    client.client_id,
    null,
    now + 60_000,
    now,
  );
  insertGrant.run(
    crypto.createHash('sha256').update(foreignToken, 'utf8').digest('hex'),
    client.client_id,
    'https://other.example/mcp',
    now + 60_000,
    now,
  );

  const legacyRes = await fetch(`${srv.baseUrl}/protected`, {
    headers: { Authorization: `Bearer ${legacyToken}` },
  });
  assert.equal(legacyRes.status, 200);

  const foreignRes = await fetch(`${srv.baseUrl}/protected`, {
    headers: { Authorization: `Bearer ${foreignToken}` },
  });
  assert.equal(foreignRes.status, 401);
});

test('Webhooks security fixes: flat url unsubscribe, empty unsubscribe safe, ttlMs expiry, IPv6 SSRF, and DB migration', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-relay-db-mig-'));
  const dbPath = path.join(tmpDir, 'relay.sqlite');
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Verify idempotent migration on an older DB lacking expires_at preserves existing subscriptions
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE relay_event_subs (
      subscription_id TEXT PRIMARY KEY,
      event_name TEXT NOT NULL,
      encrypted_target TEXT NOT NULL,
      encrypted_secret TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  legacyDb.prepare(`
    INSERT INTO relay_event_subs (subscription_id, event_name, encrypted_target, encrypted_secret, created_at, updated_at)
    VALUES ('sub_legacy', 'pulse.ready', 'v1:a:b:c', 'v1:a:b:c', 1, 1)
  `).run();
  legacyDb.close();

  const migratedDb = openDatabase(dbPath);
  const cols = migratedDb.prepare('PRAGMA table_info(relay_event_subs)').all();
  assert.ok(cols.some((c) => c.name === 'expires_at'));
  const preserved = migratedDb.prepare(`SELECT subscription_id, expires_at FROM relay_event_subs WHERE subscription_id = 'sub_legacy'`).get();
  assert.equal(preserved.subscription_id, 'sub_legacy');
  assert.equal(preserved.expires_at, null);
  migratedDb.close();

  // 2. IPv6 & IPv4-mapped IPv6 SSRF checks
  await assert.rejects(
    () => validateWebhookUrl('https://hooks.chatgpt.com/v1/events', async () => [
      { address: '104.18.32.47', family: 4 },
      { address: '::1', family: 6 },
    ]),
    /non-public/i,
  );
  await assert.rejects(
    () => validateWebhookUrl('https://hooks.chatgpt.com/v1/events', async () => [
      { address: '::ffff:127.0.0.1', family: 6 },
    ]),
    /non-public/i,
  );
  const ipv6Public = await validateWebhookUrl('https://hooks.chatgpt.com/v1/events', async () => [
    { address: '2606:4700:4700::1111', family: 6 },
  ]);
  assert.equal(ipv6Public, 'https://hooks.chatgpt.com/v1/events');

  // 3. Flat url unsubscribe, safe empty unsubscribe, and ttlMs expiry
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const config = makeTestConfig();
  const publicLookup = async () => [{ address: '104.18.32.47', family: 4 }];
  const deliveredUrls = [];

  const handlers = new Map();
  const fakeMcp = {
    setRequestHandler(schema, fn) {
      handlers.set(schema.shape.method._def.value, fn);
    },
  };

  const hub = createWebhookHub(db, config, {
    fetch: async (url, init) => {
      const parsed = JSON.parse(String(init.body || '{}'));
      if (parsed.type === 'verification') {
        return new Response(JSON.stringify({ challenge: parsed.challenge }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      deliveredUrls.push(url);
      return new Response('ok', { status: 200 });
    },
    lookup: publicLookup,
    baseRetryDelayMs: 10,
  });
  hub.attachMcpEvents(fakeMcp);

  const urlA = 'https://hooks.openai.com/dot/sub-a';
  const urlB = 'https://hooks.openai.com/dot/sub-b';
  const urlExpiring = 'https://hooks.openai.com/dot/sub-expiring';

  await handlers.get('events/subscribe')({
    method: 'events/subscribe',
    params: { event: PULSE_READY_EVENT, url: urlA },
  });
  await handlers.get('events/subscribe')({
    method: 'events/subscribe',
    params: { event: PULSE_READY_EVENT, url: urlB },
  });
  assert.equal(hub.listSubscriptions().length, 2);

  // Empty params `{}` must NOT wipe all subscriptions
  const emptyUnsub = await handlers.get('events/unsubscribe')({
    method: 'events/unsubscribe',
    params: {},
  });
  assert.equal(emptyUnsub.unsubscribed, false);
  assert.equal(hub.listSubscriptions().length, 2);

  // Flat `url` deletes ONLY that subscription
  const flatUnsub = await handlers.get('events/unsubscribe')({
    method: 'events/unsubscribe',
    params: { url: urlA },
  });
  assert.equal(flatUnsub.unsubscribed, true);
  assert.equal(hub.listSubscriptions().length, 1);

  // Subscribe with short ttlMs -> expires and stops delivery
  const expSub = await handlers.get('events/subscribe')({
    method: 'events/subscribe',
    params: { event: PULSE_READY_EVENT, url: urlExpiring, ttlMs: 40 },
  });
  assert.equal(hub.listSubscriptions().length, 2);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hub.listSubscriptions().length, 1);
  assert.equal(
    hub.listSubscriptions().some((s) => s.subscriptionId === expSub.subscriptionId),
    false,
  );

  deliveredUrls.length = 0;
  const emitRes = await hub.emitPulseReady({
    kind: 'task',
    taskId: 'tsk_ttl',
    preferredModel: 'gpt-6.3-astra',
    reasoningEffort: 'low',
  });
  assert.deepEqual(emitRes, { attempted: 1, delivered: 1 });
  assert.deepEqual(deliveredUrls, [urlB]);

  // Explicit all: true deletes remaining subscriptions
  const allUnsub = await handlers.get('events/unsubscribe')({
    method: 'events/unsubscribe',
    params: { all: true },
  });
  assert.equal(allUnsub.unsubscribed, true);
  assert.equal(hub.listSubscriptions().length, 0);
});

test('Models & Config security fixes: invalid explicitEffort returns null, rejects bad WARM_POOL_TARGETS/WARM_POOL_MODEL, trims secrets', () => {
  // Invalid explicitEffort returns null instead of falling back to defaults or overwriting suffix
  assert.equal(resolveModelRoute('gpt-6.3-astra', 'typo'), null);
  assert.equal(resolveModelRoute('gpt-6.3-astra-high', 'typo'), null);
  assert.equal(resolveModelRoute('gpt-auto', 'typo'), null);

  // Omitted/empty explicitEffort keeps default/suffix behavior
  assert.equal(resolveModelRoute('gpt-6.3-astra', null)?.reasoningEffort, 'low');
  assert.equal(resolveModelRoute('gpt-6.3-astra', '')?.reasoningEffort, 'low');
  assert.equal(resolveModelRoute('gpt-6.3-astra-high', null)?.reasoningEffort, 'high');
  assert.equal(resolveModelRoute('gpt-auto', null)?.reasoningEffort, null);

  // parseWarmPoolTargets rejects invalid efforts
  assert.throws(() => parseWarmPoolTargets('gpt-6.3-astra:typo:2'), /Unsupported model or reasoning effort/i);

  // loadConfig rejects invalid legacy WARM_POOL_MODEL / WARM_POOL_EFFORT
  assert.throws(
    () => makeTestConfig({ WARM_POOL_MODEL: 'nonexistent-model', WARM_POOL_SIZE: '1' }),
    /unsupported WARM_POOL_MODEL/i,
  );
  assert.throws(
    () => makeTestConfig({ WARM_POOL_MODEL: 'gpt-6.3-astra', WARM_POOL_EFFORT: 'typo', WARM_POOL_SIZE: '1' }),
    /unsupported WARM_POOL_MODEL/i,
  );

  // loadConfig trims API_KEY and OWNER_CODE
  const cfg = makeTestConfig({
    API_KEY: `  ${'k'.repeat(32)}  `,
    OWNER_CODE: `  ${'c'.repeat(32)}  `,
  });
  assert.equal(cfg.API_KEY, 'k'.repeat(32));
  assert.equal(cfg.OWNER_CODE, 'c'.repeat(32));
});
