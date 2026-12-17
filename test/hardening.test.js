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

test('Multimodal image support: /v1/models declares image input and Chat/Tool images pass through as MCP image blocks', async (t) => {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://relay.vision.test',
    API_KEY: 'k'.repeat(40),
    OWNER_CODE: 'c'.repeat(40),
    EVENT_KEY: crypto.randomBytes(32).toString('base64url'),
    WARM_POOL_SIZE: 0,
    TOOL_SHORT_WAIT_MS: 2000,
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

  // 1. /v1/models declares image input capability
  const modelsRes = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${config.API_KEY}` },
  });
  assert.equal(modelsRes.status, 200);
  const modelsJson = await modelsRes.json();
  const ultra = modelsJson.data.find((m) => m.id === 'gpt-6.3-astra-ultra');
  assert.ok(ultra);
  assert.deepEqual(ultra.modalities.input, ['text', 'image']);
  assert.equal(ultra.capabilities.vision, true);

  // Mint OAuth token
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcr = await (await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'V', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', scope: 'mcp:read mcp:write' }),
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

  const mcpCall = async (name, args, id) => {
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
          name,
          arguments: args,
          _meta: { 'openai/session': 's-vis', windowId: 'w-vis', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    });
    return res.json();
  };

  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const dataUri = `data:image/png;base64,${pngB64}`;

  // 2. User sends image_url in chat/completions -> claim_work returns MCP image block
  const turn1Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'vis-sess-1',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this logo' },
            { type: 'image_url', image_url: { url: dataUri } },
          ],
        },
      ],
    }),
  });

  await new Promise((r) => setTimeout(r, 30));
  const listRes = await mcpCall('list_work', {}, 10);
  const taskId = listRes.result.structuredContent.items[0].taskId;
  const claimRes = await mcpCall('claim_work', { taskId }, 11);

  const claimImgBlock = claimRes.result.content.find((c) => c.type === 'image');
  assert.ok(claimImgBlock, 'Expected MCP image block in claim_work response');
  assert.equal(claimImgBlock.mimeType, 'image/png');
  assert.equal(claimImgBlock.data, pngB64);
  assert.equal(claimRes.result.structuredContent._mcpImages, undefined);

  // 3. Tool receipt carries an image (e.g. client read_file("logo.png")) -> invoke_client_tool returns MCP image block
  const invokePromise = mcpCall('invoke_client_tool', {
    taskId,
    requestId: 'req-img-1',
    name: 'read_file',
    args: { path: 'logo.png' },
  }, 12);

  const turn1Json = await (await turn1Promise).json();
  const callId = turn1Json.choices[0].message.tool_calls[0].id;

  const turn2Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'vis-sess-1',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [
        { role: 'user', content: 'Inspect this logo' },
        { role: 'assistant', content: '', tool_calls: turn1Json.choices[0].message.tool_calls },
        {
          role: 'tool',
          tool_call_id: callId,
          content: [
            { type: 'text', text: 'Loaded logo.png' },
            { type: 'image_url', image_url: { url: dataUri } },
          ],
        },
      ],
    }),
  });

  const invokeRes = await invokePromise;
  const toolImgBlock = invokeRes.result.content.find((c) => c.type === 'image');
  assert.ok(toolImgBlock, 'Expected MCP image block in invoke_client_tool receipt');
  assert.equal(toolImgBlock.mimeType, 'image/png');
  assert.equal(toolImgBlock.data, pngB64);

  await mcpCall('deliver_work', { taskId, text: 'I can see the PNG logo clearly.' }, 13);
  const turn2Json = await (await turn2Promise).json();
  assert.equal(turn2Json.choices[0].message.content, 'I can see the PNG logo clearly.');
  assert.equal(ultra.capabilities.attachment, true);
  assert.deepEqual(ultra.capabilities.input, { text: true, image: true });
});

test('Background session-title fast-path replies locally without touching scheduler', async (t) => {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://relay.title.test',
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

  // 1. DSH title over /v1/chat/completions
  const dshRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [{ role: 'user', content: 'Generate the session title from this JSON array of human messages: ["帮我重构支付模块并补齐单测"]' }],
    }),
  });
  assert.equal(dshRes.status, 200);
  const dshJson = await dshRes.json();
  assert.equal(dshJson.choices[0].message.content, '帮我重构支付模块并补齐单测');
  assert.equal(app.scheduler.listWork().length, 0);

  // 2. Codex structured title over /v1/responses
  const codexRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      text: { format: { type: 'json_schema' } },
      input: 'You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title for a task.\nUser prompt: Fix WebSocket reconnect loop',
    }),
  });
  assert.equal(codexRes.status, 200);
  const codexJson = await codexRes.json();
  const parsedTitle = JSON.parse(codexJson.output_text);
  assert.equal(parsedTitle.title, 'Fix WebSocket reconnect loop');
  assert.equal(app.scheduler.listWork().length, 0);

  // 3. Claude title over /v1/messages
  const claudeRes = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': config.API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Please write a 5-10 word title for the following conversation: 优化数据库索引查询性能' }],
    }),
  });
  assert.equal(claudeRes.status, 200);
  const claudeJson = await claudeRes.json();
  assert.equal(claudeJson.content[0].text, '优化数据库索引查询性能');
  assert.equal(app.scheduler.listWork().length, 0);
});

test('Claude Anthropic Messages API (/v1/messages, /claude/v1/messages, count_tokens, SSE, tool_use, fallback model)', async (t) => {
  const db = openDatabase(':memory:');
  const config = loadConfig({
    PUBLIC_URL: 'https://relay.claude.test',
    API_KEY: 'k'.repeat(40),
    OWNER_CODE: 'c'.repeat(40),
    EVENT_KEY: crypto.randomBytes(32).toString('base64url'),
    WARM_POOL_SIZE: 0,
    TOOL_SHORT_WAIT_MS: 2000,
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

  // 1. count_tokens on /claude/v1/messages/count_tokens
  const countRes = await fetch(`${baseUrl}/claude/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'x-api-key': config.API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      system: 'You are helpful.',
      messages: [{ role: 'user', content: 'Hello Claude gateway!' }],
    }),
  });
  assert.equal(countRes.status, 200);
  const countJson = await countRes.json();
  assert.ok(countJson.input_tokens > 0);

  // Mint OAuth token for simulated Dot worker
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcr = await (await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'C', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none', scope: 'mcp:read mcp:write' }),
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

  const mcpCall = async (name, args, id) => {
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
          name,
          arguments: args,
          _meta: { 'openai/session': 's-cl', windowId: 'w-cl', 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
        },
      }),
    });
    return res.json();
  };

  // 2. Streaming /v1/messages with Claude model name fallback + thinking milestone + tool_use -> tool_result
  const turn1Promise = fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': config.API_KEY,
      'Content-Type': 'application/json',
      'X-Session-Id': 'claude-e2e-1',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      stream: true,
      tools: [{ name: 'read_file', description: 'Read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
      messages: [{ role: 'user', content: 'Check package.json' }],
    }),
  });

  await new Promise((r) => setTimeout(r, 30));
  const listRes = await mcpCall('list_work', {}, 20);
  const taskId = listRes.result.structuredContent.items[0].taskId;
  await mcpCall('claim_work', { taskId }, 21);
  await mcpCall('deliver_work', { taskId, partial: 1, reasoning: true, text: 'Reading package.json first.' }, 22);

  const invokePromise = mcpCall('invoke_client_tool', {
    taskId,
    requestId: 'cl-req-1',
    name: 'read_file',
    args: { path: 'package.json' },
  }, 23);

  const turn1Text = await (await turn1Promise).text();
  assert.ok(turn1Text.includes('event: message_start'));
  assert.ok(turn1Text.includes('thinking_delta'));
  assert.ok(turn1Text.includes('"type":"tool_use"'));
  assert.ok(turn1Text.includes('"stop_reason":"tool_use"'));

  // Extract tool_use id from SSE stream
  const toolUseMatch = /"type":"tool_use","id":"([^"]+)"/.exec(turn1Text);
  assert.ok(toolUseMatch, 'Expected tool_use id in Claude SSE stream');
  const toolUseId = toolUseMatch[1];

  // Turn 2: send tool_result back via /claude/v1/messages (non-stream)
  const turn2Promise = fetch(`${baseUrl}/claude/v1/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': config.API_KEY,
      'Content-Type': 'application/json',
      'X-Session-Id': 'claude-e2e-1',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [
        { role: 'user', content: 'Check package.json' },
        { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'read_file', input: { path: 'package.json' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: '{"name":"pulse-relay"}' }] },
      ],
    }),
  });

  const invokeRes = await invokePromise;
  assert.equal(invokeRes.result.structuredContent.state, 'completed');
  assert.equal(invokeRes.result.structuredContent.result, '{"name":"pulse-relay"}');

  await mcpCall('deliver_work', { taskId, text: 'The package name is pulse-relay.' }, 24);
  const turn2Json = await (await turn2Promise).json();
  assert.equal(turn2Json.type, 'message');
  assert.equal(turn2Json.model, 'claude-sonnet-4-5');
  assert.equal(turn2Json.stop_reason, 'end_turn');
  assert.equal(turn2Json.content[0].text, 'The package name is pulse-relay.');
});
