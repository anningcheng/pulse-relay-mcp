import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { PulseRelayDO, buildCfConfig } from '../cf/worker.js';

function createMockDoState() {
  const rawDb = new DatabaseSync(':memory:');
  return {
    rawDb,
    storage: {
      sql: {
        exec(sql, ...params) {
          const trimmed = String(sql).trim();
          // Mirror real Cloudflare DO SQLite: forbid SQL BEGIN/COMMIT/ROLLBACK statements
          if (/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(trimmed)) {
            throw new Error('Use state.storage.transactionSync() instead of SQL BEGIN/COMMIT/ROLLBACK');
          }
          const isRead = /^(SELECT|PRAGMA)\b/i.test(trimmed);
          const stmt = rawDb.prepare(trimmed);
          if (isRead) {
            const rows = stmt.all(...params);
            return {
              toArray: () => rows,
              rowsWritten: 0,
            };
          }
          const info = stmt.run(...params);
          const changes = Number(info?.changes ?? 0);
          // Mirror real Cloudflare DO SQLite: rowsWritten includes index B-tree writes (>1 for 1-row update)
          return {
            toArray: () => [],
            rowsWritten: changes > 0 ? changes + 2 : 0,
          };
        },
      },
    },
  };
}

test('Cloudflare Workers buildCfConfig supports single ACCESS_KEY derivation and auto PUBLIC_URL', () => {
  const accessKey = 'a'.repeat(40);
  const cfg = buildCfConfig({ ACCESS_KEY: accessKey }, 'https://pulse.example.workers.dev/health');
  assert.equal(cfg.PUBLIC_URL, 'https://pulse.example.workers.dev');
  assert.equal(cfg.API_KEY, accessKey);
  assert.equal(cfg.OWNER_CODE, accessKey);
  assert.equal(Buffer.from(cfg.EVENT_KEY, 'base64url').length, 32);
  assert.equal(cfg.WARM_POOL_SIZE, 0);
});

test('Cloudflare PulseRelayDO end-to-end: /health, /v1/models, OAuth 2.1, MCP 2026-07-28, SSE chat, Claude API, and title fast-path', async (t) => {
  const state = createMockDoState();
  const accessKey = 'cf_secret_key_for_pulse_relay_test_123456';
  const env = {
    ACCESS_KEY: accessKey,
    PUBLIC_URL: 'https://pulse.cf.test',
  };
  const doInstance = new PulseRelayDO(state, env);
  t.after(() => {
    doInstance.app?.scheduler?.close();
    state.rawDb.close();
  });

  // 1. /health
  const healthRes = await doInstance.fetch(new Request('https://pulse.cf.test/health'));
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.service, 'pulse-relay');

  // 2. /v1/models with Bearer ACCESS_KEY
  const modelsRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/v1/models', {
      headers: { Authorization: `Bearer ${accessKey}` },
    }),
  );
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  assert.ok(modelsJson.data.some((m) => m.id === 'gpt-6.3-astra-ultra' && m.capabilities.input.image === true));

  // 3. Title fast-path over /v1/chat/completions
  const titleRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.3-astra-low',
        messages: [
          { role: 'user', content: 'Generate the session title from this JSON array of human messages: ["CF Workers 部署测试"]' },
        ],
      }),
    }),
  );
  assert.equal(titleRes.status, 200);
  const titleJson = await titleRes.json();
  assert.equal(titleJson.choices[0].message.content, 'CF Workers 部署测试');

  // 4. OAuth 2.1 DCR + Authorize + PKCE Token inside DO SQLite
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcrRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'CF Test Connector',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        scope: 'mcp:read mcp:write',
      }),
    }),
  );
  assert.equal(dcrRes.status, 201);
  const { client_id: clientId } = await dcrRes.json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authGet = await doInstance.fetch(
    new Request(
      `https://pulse.cf.test/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=mcp:read%20mcp:write&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
    ),
  );
  assert.equal(authGet.status, 200);
  const html = await authGet.text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(html)[1];

  const authPost = await doInstance.fetch(
    new Request('https://pulse.cf.test/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: 'https://pulse.cf.test',
      },
      body: new URLSearchParams({ nonce, owner_code: accessKey, action: 'approve' }).toString(),
    }),
  );
  assert.equal(authPost.status, 303);
  const code = new URL(authPost.headers.get('location')).searchParams.get('code');

  const tokRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    }),
  );
  assert.equal(tokRes.status, 200);
  const { access_token: mcpToken } = await tokRes.json();

  // 5. Streaming SSE /v1/chat/completions + MCP claim_work & deliver_work over Fetch adapter
  const chatPromise = doInstance.fetch(
    new Request('https://pulse.cf.test/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessKey}`,
        'Content-Type': 'application/json',
        'X-Session-Id': 'cf-sse-1',
      },
      body: JSON.stringify({
        model: 'gpt-6.3-astra-low',
        stream: true,
        messages: [{ role: 'user', content: 'Hello from CF Workers!' }],
      }),
    }),
  );

  await new Promise((r) => setTimeout(r, 30));
  const listRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_work', arguments: {} } }),
    }),
  );
  const listJson = await listRes.json();
  const taskId = listJson.result.structuredContent.items[0].taskId;

  const meta = { 'openai/session': 'cf-dot', windowId: 'cf-win', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  await doInstance.fetch(
    new Request('https://pulse.cf.test/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mcpToken}`, 'Content-Type': 'application/json', 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'claim_work', arguments: { taskId }, _meta: meta } }),
    }),
  );
  await doInstance.fetch(
    new Request('https://pulse.cf.test/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mcpToken}`, 'Content-Type': 'application/json', 'mcp-protocol-version': '2026-07-28' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deliver_work', arguments: { taskId, text: 'CF SSE works!' }, _meta: meta } }),
    }),
  );

  const chatRes = await chatPromise;
  assert.equal(chatRes.status, 200);
  const sseText = await chatRes.text();
  assert.ok(sseText.includes('CF SSE works!'));
  assert.ok(sseText.includes('[DONE]'));

  // 6. Standard MCP SDK StreamableHTTPServerTransport (non-2026-07-28) works without explicit Host header
  const initRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'chatgpt-test', version: '1.0' } },
      }),
    }),
  );
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result?.serverInfo?.name, 'pulse-relay');

  const sdkToolsRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mcpToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }),
    }),
  );
  assert.equal(sdkToolsRes.status, 200);
  const sdkToolsJson = await sdkToolsRes.json();
  assert.ok(Array.isArray(sdkToolsJson.result?.tools) && sdkToolsJson.result.tools.length >= 6);

  // 7. Claude count_tokens works inside CF DO
  const ctRes = await doInstance.fetch(
    new Request('https://pulse.cf.test/v1/messages/count_tokens', {
      method: 'POST',
      headers: { 'x-api-key': accessKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [{ role: 'user', content: 'Hi CF!' }] }),
    }),
  );
  assert.equal(ctRes.status, 200);
  const ctJson = await ctRes.json();
  assert.ok(ctJson.input_tokens > 0);
});
