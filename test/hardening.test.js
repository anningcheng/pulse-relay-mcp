import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { RepeatFailureAdvisor } from '../src/repeat-advisor.js';
import { decodeMirrorHeader } from '../src/mcp-server.js';
import { createTelemetry } from '../src/telemetry.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';

test('RepeatFailureAdvisor ignores requestId, warns on >=2 identical failures, clears on success/TTL', () => {
  let clock = 1_000;
  const advisor = new RepeatFailureAdvisor({ limit: 2, ttlMs: 60_000, now: () => clock });

  const f1 = advisor.recordFailure('invoke_client_tool', { taskId: 't1', requestId: 'r1', name: 'bad' }, 'UNKNOWN_CLIENT_TOOL');
  assert.equal(f1.count, 1);
  assert.equal(f1.warning, null);

  // Different requestId, identical logical args -> triggers repeat warning
  const f2 = advisor.recordFailure('invoke_client_tool', { taskId: 't1', requestId: 'r2', name: 'bad' }, 'UNKNOWN_CLIENT_TOOL');
  assert.equal(f2.count, 2);
  assert.ok(f2.warning && f2.warning.includes('Repeat warning'));

  // Success clears history
  advisor.recordSuccess('invoke_client_tool', { taskId: 't1', requestId: 'r3', name: 'bad' });
  const f3 = advisor.recordFailure('invoke_client_tool', { taskId: 't1', requestId: 'r4', name: 'bad' }, 'UNKNOWN_CLIENT_TOOL');
  assert.equal(f3.count, 1);
  assert.equal(f3.warning, null);

  // TTL expiry resets count
  clock += 61_000;
  const f4 = advisor.recordFailure('invoke_client_tool', { taskId: 't1', requestId: 'r5', name: 'bad' }, 'UNKNOWN_CLIENT_TOOL');
  assert.equal(f4.count, 1);
  assert.equal(f4.warning, null);
});

test('decodeMirrorHeader supports plain and =?base64?...?= sentinel values', () => {
  assert.equal(decodeMirrorHeader('list_work'), 'list_work');
  const encoded = `=?base64?${Buffer.from('list_work', 'utf8').toString('base64')}?=`;
  assert.equal(decodeMirrorHeader(encoded), 'list_work');
  assert.equal(decodeMirrorHeader('=?base64?!!!invalid!!!?='), null);
});

test('createTelemetry persists up to 50 recent tasks and restores across restart', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-telemetry-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const persistPath = path.join(tmpDir, 'recent-tasks.json');

  const tel1 = createTelemetry({ maxEntries: 50, persistPath });
  for (let i = 1; i <= 60; i += 1) {
    const id = `tsk_${String(i).padStart(3, '0')}`;
    tel1.startTask({ taskId: id, sessionId: `s_${i}`, model: 'gpt-6.3-astra-high', mode: 'warm_pool' });
    tel1.mark(id, 'claimedAt');
    tel1.mark(id, 'completedAt', { status: 'completed' });
  }
  // Add one in-flight task that did not complete before restart
  tel1.startTask({ taskId: 'tsk_inflight', sessionId: 's_inf', model: 'gpt-6.3-astra-high', mode: 'cold_webhook' });
  tel1.flush();

  assert.equal(fs.existsSync(persistPath), true);

  // Reload in a brand-new telemetry instance
  const tel2 = createTelemetry({ maxEntries: 50, persistPath });
  const snap = tel2.snapshot();
  assert.equal(snap.totalRecorded, 50);
  assert.equal(snap.recentTasks.length, 50);
  // Newest is tsk_inflight (normalized to aborted on restart), oldest kept is tsk_012
  assert.equal(snap.recentTasks[0].taskId, 'tsk_inflight');
  assert.equal(snap.recentTasks[0].status, 'aborted');
  assert.equal(snap.recentTasks[0].error, 'Server restarted');
  assert.equal(snap.recentTasks[snap.recentTasks.length - 1].taskId, 'tsk_012');
});

test('MCP 2026-07-28: discover instructions, base64 Mcp-Name header, structured errors with repeat warning, and notifications/cancelled', async (t) => {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://relay.hardening.test',
    API_KEY: 'k'.repeat(40),
    OWNER_CODE: 'c'.repeat(40),
    EVENT_KEY: crypto.randomBytes(32).toString('base64url'),
    WARM_POOL_SIZE: 0,
  });
  const app = createApp(db, config);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    app.scheduler.close();
    await new Promise((r) => server.close(r));
    db.close();
  });

  // Mint OAuth token
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcr = await (await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'H', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', scope: 'mcp:read mcp:write' }),
  })).json();
  const ver = crypto.randomBytes(32).toString('base64url');
  const ch = crypto.createHash('sha256').update(ver).digest('base64url');
  const html = await (await fetch(`${baseUrl}/authorize?response_type=code&client_id=${dcr.client_id}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=mcp:read%20mcp:write&code_challenge=${ch}&code_challenge_method=S256`)).text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(html)[1];
  const ap = await fetch(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: config.PUBLIC_URL },
    body: new URLSearchParams({ nonce, owner_code: config.OWNER_CODE, action: 'approve' }),
    redirect: 'manual',
  });
  const code = new URL(ap.headers.get('location')).searchParams.get('code');
  const tok = await (await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: dcr.client_id, code, redirect_uri: redirectUri, code_verifier: ver }),
  })).json();

  // 1. server/discover includes instructions
  const discRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      'Content-Type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }),
  });
  assert.equal(discRes.status, 200);
  const discJson = await discRes.json();
  assert.ok(typeof discJson.result.instructions === 'string' && discJson.result.instructions.includes('Autonomous execution'));

  // 2. Base64-encoded Mcp-Name mirror header is accepted for tools/call
  const b64Name = `=?base64?${Buffer.from('list_work', 'utf8').toString('base64')}?=`;
  const mirrorOk = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      'Content-Type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': b64Name,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_work', arguments: {} } }),
  });
  assert.equal(mirrorOk.status, 200);
  const mirrorOkJson = await mirrorOk.json();
  assert.ok(Array.isArray(mirrorOkJson.result.structuredContent.items));

  // 3. Repeated error on claim_work returns structuredContent + Retryable: no + Repeat warning on 2nd attempt
  const callBadClaim = async (id) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tok.access_token}`,
        'Content-Type': 'application/json',
        'mcp-protocol-version': '2026-07-28',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'claim_work',
          arguments: { taskId: 'tsk_does_not_exist' },
          _meta: { 'openai/session': 's-h', windowId: 'w-h', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    });
    return res.json();
  };

  const err1 = await callBadClaim(3);
  assert.equal(err1.result.isError, true);
  assert.equal(err1.result.structuredContent.code, 'NOT_FOUND');
  assert.equal(err1.result.structuredContent.retryable, false);
  assert.ok(err1.result.content[0].text.includes('Retryable: no'));
  assert.equal(err1.result.structuredContent.repeat_warning, undefined);

  const err2 = await callBadClaim(4);
  assert.equal(err2.result.isError, true);
  assert.ok(err2.result.content[0].text.includes('Repeat warning'));
  assert.equal(err2.result.structuredContent.repeat_count, 2);

  // 4. notifications/cancelled returns 202 cleanly
  const cancelRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      'Content-Type': 'application/json',
      'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99, reason: 'client timeout' } }),
  });
  assert.equal(cancelRes.status, 202);
});
