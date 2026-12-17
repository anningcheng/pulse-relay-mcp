import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import WebSocket from 'ws';

import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/app.js';
import express from 'express';
import { PulseScheduler } from '../src/scheduler.js';
import { installChatApi } from '../src/chat-api.js';

function makeConfig() {
  return loadConfig({
    PUBLIC_URL: 'https://relay.e2e.test',
    API_KEY: 'k'.repeat(40),
    OWNER_CODE: 'c'.repeat(40),
    EVENT_KEY: crypto.randomBytes(32).toString('base64url'),
    TURN_TIMEOUT_MS: 8000,
    CLAIM_TIMEOUT_MS: 5000,
    POLL_WAIT_MS: 1000,
    TOOL_SHORT_WAIT_MS: 1500,
    TOOL_POLL_WAIT_MS: 2000,
    WARM_POOL_SIZE: 1,
    WARM_POOL_MODEL: 'gpt-6.3-astra',
    WARM_POOL_EFFORT: 'low',
    WARM_IDLE_MAX_POLLS: 2,
    SESSION_QUEUE_WAIT_MS: 3000,
  });
}

function sha256Base64Url(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64url');
}

async function mintOAuthToken(baseUrl, config, scope = 'mcp:read mcp:write') {
  const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const dcrRes = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'E2E Connector',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      scope,
    }),
  });
  assert.equal(dcrRes.status, 201);
  const { client_id: clientId } = await dcrRes.json();

  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = sha256Base64Url(verifier);

  const authGet = await fetch(
    `${baseUrl}/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&scope=${encodeURIComponent(scope)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`,
    { redirect: 'manual' },
  );
  assert.equal(authGet.status, 200);
  const html = await authGet.text();
  const nonce = /name="nonce"\s+value="([^"]+)"/.exec(html)[1];

  const authPost = await fetch(`${baseUrl}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: config.PUBLIC_URL,
    },
    body: new URLSearchParams({ nonce, owner_code: config.OWNER_CODE, action: 'approve' }),
    redirect: 'manual',
  });
  assert.equal(authPost.status, 303);
  const code = new URL(authPost.headers.get('location')).searchParams.get('code');

  const tokRes = await fetch(`${baseUrl}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  assert.equal(tokRes.status, 200);
  const tok = await tokRes.json();
  return tok.access_token;
}

async function mcpRpc(baseUrl, token, method, params = undefined, id = 1) {
  const payload = { jsonrpc: '2.0', id, method };
  if (params !== undefined) payload.params = params;
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function mcpCallTool(baseUrl, token, name, args, meta = null, id = 10) {
  const params = { name, arguments: args };
  if (meta) params._meta = meta;
  const { status, body } = await mcpRpc(baseUrl, token, 'tools/call', params, id);
  return { status, body };
}

function parseToolJson(rpcBody) {
  assert.ok(rpcBody.result, `Expected MCP result, got: ${JSON.stringify(rpcBody)}`);
  const text = rpcBody.result.content?.[0]?.text ?? '{}';
  return {
    isError: Boolean(rpcBody.result.isError),
    data: rpcBody.result.structuredContent ?? JSON.parse(text),
  };
}

function parseSseFrames(rawText) {
  const blocks = rawText.split(/\r?\n\r?\n/).filter((b) => b.trim() && !b.trim().startsWith(':'));
  return blocks.map((block) => {
    let event = null;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    const rawData = dataLines.join('\n');
    return {
      event,
      rawData,
      json: rawData && rawData !== '[DONE]' ? JSON.parse(rawData) : null,
    };
  });
}

test('Gateway E2E: /health, /v1/models, /mcp, /v1/chat/completions, /v1/responses, and /metrics', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeConfig();
  const app = createApp(db, config);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    app.scheduler.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  // 1. /health (unauthenticated)
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'pulse-relay');

  // 2. /v1/models auth check + response
  const unauthModels = await fetch(`${baseUrl}/v1/models`);
  assert.equal(unauthModels.status, 401);

  const modelsRes = await fetch(`${baseUrl}/v1/models`, {
    headers: { Authorization: `Bearer ${config.API_KEY}` },
  });
  assert.equal(modelsRes.status, 200);
  const modelsBody = await modelsRes.json();
  assert.equal(modelsBody.object, 'list');
  const modelIds = modelsBody.data.map((m) => m.id);
  assert.ok(modelIds.includes('gpt-auto'));
  assert.ok(modelIds.includes('gpt-6.3-astra-low'));
  assert.ok(modelIds.includes('gpt-5.6-luna'));
  assert.ok(modelIds.includes('gpt-5.5'));

  // 3. OAuth tokens (full write + read-only)
  const rwToken = await mintOAuthToken(baseUrl, config, 'mcp:read mcp:write');
  const roToken = await mintOAuthToken(baseUrl, config, 'mcp:read');

  // 4. /mcp protocol checks
  const unauthMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(unauthMcp.status, 401);

  const initRes = await mcpRpc(baseUrl, rwToken, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'e2e-test', version: '1.0.0' },
  }, 1);
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.result.serverInfo.name, 'pulse-relay');

  const discoverRes = await mcpRpc(baseUrl, roToken, 'server/discover', {}, 2);
  assert.equal(discoverRes.status, 200);
  assert.equal(discoverRes.body.result.resultType, 'complete');
  assert.deepEqual(discoverRes.body.result.supportedVersions, ['2026-07-28']);
  assert.equal(discoverRes.body.result._meta['io.modelcontextprotocol/serverInfo'].name, 'pulse-relay');

  // Dot 2026-07-28 MCP-Protocol-Version header must succeed with resultType='complete'
  const dot2026ToolsRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${roToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }),
  });
  assert.equal(dot2026ToolsRes.status, 200);
  const dot2026ToolsBody = await dot2026ToolsRes.json();
  assert.equal(dot2026ToolsBody.result.resultType, 'complete');
  assert.equal(dot2026ToolsBody.result.tools.length, 6);

  const dot2026EventsRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${roToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2026-07-28',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'events/list', params: {} }),
  });
  assert.equal(dot2026EventsRes.status, 200);
  const dot2026EventsBody = await dot2026EventsRes.json();
  assert.equal(dot2026EventsBody.result.resultType, 'complete');
  assert.equal(dot2026EventsBody.result.events[0].name, 'pulse.ready');
  assert.deepEqual(dot2026EventsBody.result.events[0].delivery, ['webhook']);

  const toolsListRes = await mcpRpc(baseUrl, roToken, 'tools/list', {}, 3);
  assert.equal(toolsListRes.status, 200);
  assert.deepEqual(
    toolsListRes.body.result.tools.map((tool) => tool.name).sort(),
    ['claim_work', 'deliver_work', 'invoke_client_tool', 'list_work', 'poll_tool_result', 'wait_for_work'],
  );

  const eventsListRes = await mcpRpc(baseUrl, roToken, 'events/list', {}, 4);
  assert.equal(eventsListRes.status, 200);
  assert.equal(eventsListRes.body.result.events[0].name, 'pulse.ready');

  // Read-only token allowed on list_work, forbidden (403) on wait_for_work
  const roListWork = await mcpCallTool(baseUrl, roToken, 'list_work', {}, null, 5);
  assert.equal(roListWork.status, 200);
  assert.equal(parseToolJson(roListWork.body).isError, false);

  const roWriteDenied = await mcpCallTool(
    baseUrl,
    roToken,
    'wait_for_work',
    { executionModel: 'gpt-6.3-astra', reasoningEffort: 'low' },
    { 'openai/session': 'ro-s', windowId: 'ro-w' },
    6,
  );
  assert.equal(roWriteDenied.status, 403);
  assert.equal(roWriteDenied.body.error.code, -32003);

  // Worker _meta enforcement on claim_work
  const missingMeta = await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: 'tsk_none' }, null, 7);
  assert.equal(missingMeta.status, 200);
  const missingMetaParsed = parseToolJson(missingMeta.body);
  assert.equal(missingMetaParsed.isError, true);
  assert.match(missingMetaParsed.data.error, /_meta/);

  // 5. /v1/chat/completions 鈥?non-streaming via warm standby worker
  const workerMeta = { 'openai/session': 'dot-sess-1', windowId: 'dot-win-1' };
  const warmPollPromise = mcpCallTool(
    baseUrl,
    rwToken,
    'wait_for_work',
    { agentName: 'pr_warm_e2e', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    workerMeta,
    20,
  );
  await new Promise((r) => setTimeout(r, 25));

  const chatResPromise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'chat-e2e-1',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra',
      reasoning_effort: 'low',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
    }),
  });

  const warmWork = parseToolJson((await warmPollPromise).body).data;
  assert.equal(warmWork.action, 'execute');
  assert.match(warmWork.messages[0].content, /\[Image attached: https:\/\/example\.com\/a\.png\]/);

  const delChat = await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: warmWork.taskId, text: 'Looks great!' },
    workerMeta,
    21,
  );
  assert.equal(parseToolJson(delChat.body).data.delivered, true);

  const chatRes = await chatResPromise;
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(chatJson.object, 'chat.completion');
  assert.equal(chatJson.model, 'gpt-6.3-astra-low');
  assert.equal(chatJson.choices[0].message.content, 'Looks great!');
  assert.equal(chatJson.choices[0].finish_reason, 'stop');
  assert.ok(chatJson.usage.total_tokens > 0);

  // 6. /v1/chat/completions 鈥?SSE streaming + immediate headers before worker claims + include_usage
  const streamFetchPromise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'chat-stream-1',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: 'Stream hello' }],
    }),
  });

  // Headers MUST resolve immediately via flushHeaders() before any worker claims!
  const streamRes = await streamFetchPromise;
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') || '', /text\/event-stream/);

  const streamTextPromise = streamRes.text();
  const pendingList = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 30)).body).data.items;
  const streamTask = pendingList.find((i) => i.kind === 'task');
  assert.ok(streamTask);

  const workerStreamMeta = { 'openai/session': 'dot-stream', windowId: 'win-stream' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: streamTask.taskId }, workerStreamMeta, 31);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: streamTask.taskId, text: 'Hi ', partial: 1 }, workerStreamMeta, 32);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: streamTask.taskId, text: 'Hi there!', }, workerStreamMeta, 33);

  const chatSseFrames = parseSseFrames(await streamTextPromise);
  assert.equal(chatSseFrames.at(-1).rawData, '[DONE]');
  const deltas = chatSseFrames
    .filter((f) => f.json?.choices?.[0]?.delta?.content)
    .map((f) => f.json.choices[0].delta.content);
  assert.equal(deltas.join(''), 'Hi there!');
  assert.ok(chatSseFrames.some((f) => f.json?.usage?.total_tokens > 0), 'Expected usage frame when include_usage=true');

  // 7. /v1/chat/completions 鈥?tool call roundtrip
  const toolTurn1Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'chat-tool-sess',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      tools: [{ type: 'function', function: { name: 'sum', parameters: { type: 'object' } } }],
      messages: [{ role: 'user', content: 'Add 2+3' }],
    }),
  });

  await new Promise((r) => setTimeout(r, 25));
  const toolTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 40)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerToolMeta = { 'openai/session': 'dot-tool', windowId: 'win-tool' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: toolTask.taskId }, workerToolMeta, 41);

  const invokePromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    { taskId: toolTask.taskId, requestId: 'r-sum-1', name: 'sum', args: { a: 2, b: 3 } },
    workerToolMeta,
    42,
  );

  const toolTurn1Json = await (await toolTurn1Promise).json();
  assert.equal(toolTurn1Json.choices[0].finish_reason, 'tool_calls');
  const tc = toolTurn1Json.choices[0].message.tool_calls[0];
  assert.equal(tc.function.name, 'sum');

  const toolTurn2Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'chat-tool-sess',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [
        { role: 'user', content: 'Add 2+3' },
        { role: 'tool', tool_call_id: tc.id, content: '5' },
      ],
    }),
  });

  const invokeOut = parseToolJson((await invokePromise).body).data;
  assert.deepEqual(invokeOut, { state: 'completed', callId: tc.id, result: '5' });

  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: toolTask.taskId, text: 'The sum is 5.' }, workerToolMeta, 43);
  const toolTurn2Json = await (await toolTurn2Promise).json();
  assert.equal(toolTurn2Json.choices[0].message.content, 'The sum is 5.');

  // 8. /v1/responses 鈥?non-stream + function_call / function_call_output + previous_response_id
  const resp1Promise = fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-5.6-luna',
      reasoning: { effort: 'high' },
      instructions: 'Be concise.',
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
      input: 'Find item 42',
    }),
  });

  await new Promise((r) => setTimeout(r, 25));
  const respTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 50)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerRespMeta = { 'openai/session': 'dot-resp', windowId: 'win-resp' };
  const claimedResp = parseToolJson(
    (await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: respTask.taskId }, workerRespMeta, 51)).body,
  ).data;
  assert.equal(claimedResp.messages[0].role, 'system');
  assert.equal(claimedResp.messages[0].content, 'Be concise.');

  const respInvokePromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    { taskId: respTask.taskId, requestId: 'r-lookup-1', name: 'lookup', args: { id: 42 } },
    workerRespMeta,
    52,
  );

  const resp1Res = await resp1Promise;
  assert.equal(resp1Res.status, 200);
  const resp1Json = await resp1Res.json();
  assert.equal(resp1Json.object, 'response');
  assert.equal(resp1Json.status, 'completed');
  assert.equal(resp1Json.model, 'gpt-5.6-luna-high');
  assert.equal(resp1Json.reasoning.effort, 'high');
  const fcItem = resp1Json.output.find((o) => o.type === 'function_call');
  assert.ok(fcItem, 'Expected function_call output item');
  assert.equal(fcItem.name, 'lookup');

  // Follow-up using previous_response_id (no X-Session-Id header needed!)
  const resp2Promise = fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-5.6-luna',
      reasoning: { effort: 'high' },
      previous_response_id: resp1Json.id,
      input: [
        { type: 'function_call_output', call_id: fcItem.call_id, output: '{"name":"Widget"}' },
      ],
    }),
  });

  const respInvokeOut = parseToolJson((await respInvokePromise).body).data;
  assert.deepEqual(respInvokeOut, { state: 'completed', callId: fcItem.call_id, result: '{"name":"Widget"}' });

  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: respTask.taskId, text: 'Item 42 is Widget.' }, workerRespMeta, 53);
  const resp2Json = await (await resp2Promise).json();
  assert.equal(resp2Json.status, 'completed');
  assert.equal(resp2Json.output_text, 'Item 42 is Widget.');
  assert.equal(resp2Json.previous_response_id, resp1Json.id);

  // 9. /v1/responses 鈥?SSE streaming with immediate headers & lifecycle events
  const respStreamRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-5.5',
      stream: true,
      input: 'Say hi',
    }),
  });
  assert.equal(respStreamRes.status, 200);
  assert.match(respStreamRes.headers.get('content-type') || '', /text\/event-stream/);
  const respStreamTextPromise = respStreamRes.text();

  const respStreamTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 60)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerRespStreamMeta = { 'openai/session': 'dot-resp-s', windowId: 'win-resp-s' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: respStreamTask.taskId }, workerRespStreamMeta, 61);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: respStreamTask.taskId, text: 'Hello ', partial: 1 }, workerRespStreamMeta, 62);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: respStreamTask.taskId, text: 'Hello Codex!' }, workerRespStreamMeta, 63);

  const respFrames = parseSseFrames(await respStreamTextPromise);
  const eventTypes = respFrames.map((f) => f.event);
  assert.ok(eventTypes.includes('response.created'));
  assert.ok(eventTypes.includes('response.in_progress'));
  assert.ok(eventTypes.includes('response.output_text.delta'));
  assert.ok(eventTypes.includes('response.output_text.done'));
  assert.equal(eventTypes.at(-1), 'response.completed');
  assert.equal(respFrames.at(-1).json.response.output_text, 'Hello Codex!');

  // 10. /metrics
  const metricsRes = await fetch(`${baseUrl}/metrics`, {
    headers: { 'x-api-key': config.API_KEY },
  });
  assert.equal(metricsRes.status, 200);
  const metrics = await metricsRes.json();
  assert.ok(metrics.totalRecorded >= 5);
  assert.equal(metrics.subscriptions, 0);
  assert.ok(metrics.summaryByMode.warm_pool.completed >= 1);
  assert.ok(metrics.summaryByMode.cold_webhook.completed >= 4);

  // 11. Validation edge cases: empty normalized messages / instructions-only responses input
  const emptyChatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [null],
    }),
  });
  assert.equal(emptyChatRes.status, 400);
  const emptyChatJson = await emptyChatRes.json();
  assert.equal(emptyChatJson.error.type, 'invalid_request_error');

  const emptyRespRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      instructions: 'System prompt only',
      input: [],
    }),
  });
  assert.equal(emptyRespRes.status, 400);
  const emptyRespJson = await emptyRespRes.json();
  assert.equal(emptyRespJson.error.type, 'invalid_request_error');

  const blankStrRespRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      instructions: 'System prompt only',
      input: '   ',
    }),
  });
  assert.equal(blankStrRespRes.status, 400);
  const blankStrRespJson = await blankStrRespRes.json();
  assert.equal(blankStrRespJson.error.type, 'invalid_request_error');

  // 12. Codex CLI stateless tool-call continuation via session_id header (no X-Session-Id, no previous_response_id)
  const codexSessionId = 'codex-cli-sess-e2e-1';
  const codexTurn1Promise = fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      session_id: codexSessionId,
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra',
      reasoning: { effort: 'low' },
      store: false,
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
      input: 'Read README.md',
    }),
  });

  await new Promise((r) => setTimeout(r, 25));
  const codexTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 70)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  assert.ok(codexTask, 'Expected Codex CLI turn 1 task');
  const workerCodexMeta = { 'openai/session': 'dot-codex', windowId: 'win-codex' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: codexTask.taskId }, workerCodexMeta, 71);

  const codexInvokePromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    { taskId: codexTask.taskId, requestId: 'r-codex-1', name: 'read_file', args: { path: 'README.md' } },
    workerCodexMeta,
    72,
  );

  const codexTurn1Res = await codexTurn1Promise;
  assert.equal(codexTurn1Res.status, 200);
  const codexTurn1Json = await codexTurn1Res.json();
  const codexFc = codexTurn1Json.output.find((o) => o.type === 'function_call');
  assert.ok(codexFc, 'Expected function_call in Codex CLI turn 1 response');
  assert.equal(codexFc.name, 'read_file');

  const codexTurn2Promise = fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      session_id: codexSessionId,
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra',
      reasoning: { effort: 'low' },
      store: false,
      input: [
        { type: 'function_call_output', call_id: codexFc.call_id, output: '# Pulse Relay' },
      ],
    }),
  });

  const codexInvokeOut = parseToolJson((await codexInvokePromise).body).data;
  assert.deepEqual(codexInvokeOut, { state: 'completed', callId: codexFc.call_id, result: '# Pulse Relay' });

  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: codexTask.taskId, text: 'README title is Pulse Relay.' },
    workerCodexMeta,
    73,
  );
  const codexTurn2Res = await codexTurn2Promise;
  assert.equal(codexTurn2Res.status, 200);
  const codexTurn2Json = await codexTurn2Res.json();
  assert.equal(codexTurn2Json.status, 'completed');
  assert.equal(codexTurn2Json.output_text, 'README title is Pulse Relay.');
});


test('Headerless chat: concurrent Turn 1 get distinct ephemeral ids; Turn 2 resolves to Turn 1 session', async (t) => {
  const db = openDatabase(':memory:');
  const scheduler = new PulseScheduler({ db, config: { TURN_TIMEOUT_MS: 5000, CLAIM_TIMEOUT_MS: 5000, POLL_WAIT_MS: 100 } });
  const app = express();
  app.use(express.json());
  installChatApi(app, scheduler, {});
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { scheduler.close(); server.close(); db.close(); });
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  const post = (messages) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.3-astra-low', messages }),
    }).then((r) => r.json());

  const waitForWorkCount = async (expected) => {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const list = scheduler.listWork();
      if (list.length >= expected) return list;
      await new Promise((r) => setTimeout(r, 15));
    }
    return scheduler.listWork();
  };

  const u1 = { role: 'user', content: 'remember 520' };
  const pa = post([u1]);
  const pb = post([u1]);
  const work = await waitForWorkCount(2);
  assert.equal(work.length, 2);
  const sids = work.map((w) => scheduler.tasks.get(w.taskId).sessionId);
  assert.notEqual(sids[0], sids[1]);
  assert.ok(sids.every((s) => s.startsWith('ephemeral_')));
  work.forEach((w, i) => {
    const wid = { openaiSession: `s${i}`, windowId: `w${i}` };
    scheduler.claimWork({ taskId: w.taskId }, wid);
    scheduler.deliverWork({ taskId: w.taskId, text: 'OK-520' }, wid);
  });
  await Promise.all([pa, pb]);

  const p2 = post([u1, { role: 'assistant', content: 'OK-520' }, { role: 'user', content: 'what code?' }]);
  const [w2] = await waitForWorkCount(1);
  assert.ok(w2);
  assert.ok(sids.includes(scheduler.tasks.get(w2.taskId).sessionId));
  const wid2 = { openaiSession: 's9', windowId: 'w9' };
  scheduler.claimWork({ taskId: w2.taskId }, wid2);
  scheduler.deliverWork({ taskId: w2.taskId, text: '520' }, wid2);
  await p2;
});

test('Gateway E2E: Batched invoke_client_tool (3 parallel calls) across Chat Completions (JSON + SSE) and Responses API (JSON + SSE)', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeConfig();
  const app = createApp(db, config);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    app.scheduler.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  const rwToken = await mintOAuthToken(baseUrl, config, 'mcp:read mcp:write');

  // 1. /v1/chat/completions (non-streaming) with 3 batched tool calls
  const chat1Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-batch-chat',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      tools: [
        { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
        { type: 'function', function: { name: 'list_dir', parameters: { type: 'object' } } },
      ],
      messages: [{ role: 'user', content: 'Inspect project' }],
    }),
  });

  await new Promise((r) => setTimeout(r, 25));
  const chatTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 100)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerChatMeta = { 'openai/session': 'dot-batch-chat', windowId: 'win-batch-chat' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: chatTask.taskId }, workerChatMeta, 101);

  const chatBatchPromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    {
      taskId: chatTask.taskId,
      requestId: 'batch-chat-1',
      calls: [
        { name: 'read_file', args: { path: 'package.json' } },
        { name: 'read_file', args: { path: 'README.md' } },
        { name: 'list_dir', args: { path: 'src' } },
      ],
    },
    workerChatMeta,
    102,
  );

  const chat1Json = await (await chat1Promise).json();
  assert.equal(chat1Json.choices[0].finish_reason, 'tool_calls');
  const chatTcs = chat1Json.choices[0].message.tool_calls;
  assert.equal(chatTcs.length, 3);
  assert.deepEqual(chatTcs.map((c) => c.function.name), ['read_file', 'read_file', 'list_dir']);

  const chat2Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-batch-chat',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [
        { role: 'user', content: 'Inspect project' },
        { role: 'tool', tool_call_id: chatTcs[0].id, content: '{"name":"pulse-relay"}' },
        { role: 'tool', tool_call_id: chatTcs[1].id, content: '# README' },
        { role: 'tool', tool_call_id: chatTcs[2].id, content: 'index.js,scheduler.js' },
      ],
    }),
  });

  const chatBatchOut = parseToolJson((await chatBatchPromise).body).data;
  assert.deepEqual(chatBatchOut, {
    state: 'completed',
    callId: chatTcs[0].id,
    callIds: chatTcs.map((c) => c.id),
    results: [
      { callId: chatTcs[0].id, name: 'read_file', result: '{"name":"pulse-relay"}' },
      { callId: chatTcs[1].id, name: 'read_file', result: '# README' },
      { callId: chatTcs[2].id, name: 'list_dir', result: 'index.js,scheduler.js' },
    ],
  });

  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: chatTask.taskId, text: 'Inspected all 3.' }, workerChatMeta, 103);
  const chat2Json = await (await chat2Promise).json();
  assert.equal(chat2Json.choices[0].message.content, 'Inspected all 3.');

  // 2. /v1/chat/completions (SSE streaming) verifies index 0, 1, 2
  const chatSseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-batch-chat-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      stream: true,
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      messages: [{ role: 'user', content: 'Stream batch' }],
    }),
  });
  const chatSseTextPromise = chatSseRes.text();
  await new Promise((r) => setTimeout(r, 25));
  const chatSseTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 110)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerSseMeta = { 'openai/session': 'dot-batch-sse', windowId: 'win-batch-sse' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: chatSseTask.taskId }, workerSseMeta, 111);

  const sseBatchPromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    {
      taskId: chatSseTask.taskId,
      requestId: 'batch-sse-1',
      calls: [
        { name: 'read_file', args: { path: '1.txt' } },
        { name: 'read_file', args: { path: '2.txt' } },
        { name: 'read_file', args: { path: '3.txt' } },
      ],
    },
    workerSseMeta,
    112,
  );

  const sseFrames = parseSseFrames(await chatSseTextPromise);
  const tcChunks = sseFrames
    .filter((f) => Array.isArray(f.json?.choices?.[0]?.delta?.tool_calls))
    .flatMap((f) => f.json.choices[0].delta.tool_calls);
  assert.equal(tcChunks.length, 3);
  assert.deepEqual(tcChunks.map((c) => c.index), [0, 1, 2]);
  assert.ok(sseFrames.some((f) => f.json?.choices?.[0]?.finish_reason === 'tool_calls'));

  const sseTurn2Promise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-batch-chat-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [
        { role: 'tool', tool_call_id: tcChunks[0].id, content: 'r1' },
        { role: 'tool', tool_call_id: tcChunks[1].id, content: 'r2' },
        { role: 'tool', tool_call_id: tcChunks[2].id, content: 'r3' },
      ],
    }),
  });
  const sseBatchOut = parseToolJson((await sseBatchPromise).body).data;
  assert.equal(sseBatchOut.state, 'completed');
  assert.equal(sseBatchOut.results.length, 3);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: chatSseTask.taskId, text: 'SSE batch done' }, workerSseMeta, 113);
  const sseTurn2Json = await (await sseTurn2Promise).json();
  assert.equal(sseTurn2Json.choices[0].message.content, 'SSE batch done');

  // 3. /v1/responses (SSE streaming) verifies 3 function_call output items
  const respSseRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      session_id: 'e2e-batch-resp-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      stream: true,
      tools: [{ type: 'function', name: 'read_file', parameters: { type: 'object' } }],
      input: 'Batch responses',
    }),
  });
  const respSseTextPromise = respSseRes.text();
  await new Promise((r) => setTimeout(r, 25));
  const respSseTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 120)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerRespBatchMeta = { 'openai/session': 'dot-batch-resp', windowId: 'win-batch-resp' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: respSseTask.taskId }, workerRespBatchMeta, 121);

  const respBatchPromise = mcpCallTool(
    baseUrl,
    rwToken,
    'invoke_client_tool',
    {
      taskId: respSseTask.taskId,
      requestId: 'batch-resp-1',
      calls: [
        { name: 'read_file', args: { path: 'x.js' } },
        { name: 'read_file', args: { path: 'y.js' } },
        { name: 'read_file', args: { path: 'z.js' } },
      ],
    },
    workerRespBatchMeta,
    122,
  );

  const respSseFrames = parseSseFrames(await respSseTextPromise);
  const completedFrame = respSseFrames.find((f) => f.event === 'response.completed');
  assert.ok(completedFrame);
  const fcOutputs = completedFrame.json.response.output.filter((o) => o.type === 'function_call');
  assert.equal(fcOutputs.length, 3);

  const resp2Promise = fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      session_id: 'e2e-batch-resp-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      input: fcOutputs.map((fc, idx) => ({
        type: 'function_call_output',
        call_id: fc.call_id,
        output: `file-${idx}`,
      })),
    }),
  });

  const respBatchOut = parseToolJson((await respBatchPromise).body).data;
  assert.equal(respBatchOut.state, 'completed');
  assert.deepEqual(respBatchOut.results.map((r) => r.result), ['file-0', 'file-1', 'file-2']);

  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: respSseTask.taskId, text: 'Responses batch done' }, workerRespBatchMeta, 123);
  const resp2Json = await (await resp2Promise).json();
  assert.equal(resp2Json.output_text, 'Responses batch done');
});

test('Gateway E2E: deliver_work reasoning: true streams delta.reasoning_content & response.reasoning_summary_text.delta without polluting final answer', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeConfig();
  const app = createApp(db, config);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    app.scheduler.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  const rwToken = await mintOAuthToken(baseUrl, config, 'mcp:read mcp:write');

  // Verify tools/list advertises optional boolean `reasoning` on deliver_work
  const toolsListRes = await mcpRpc(baseUrl, rwToken, 'tools/list', {}, 200);
  const deliverTool = toolsListRes.body.result.tools.find((tool) => tool.name === 'deliver_work');
  assert.ok(deliverTool);
  assert.equal(deliverTool.inputSchema.properties.reasoning.type, 'boolean');

  // 1. /v1/chat/completions SSE: reasoning_content emitted first, then unpolluted content
  const chatSseRes = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-reason-chat-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      stream: true,
      messages: [{ role: 'user', content: 'Patch config' }],
    }),
  });
  assert.equal(chatSseRes.status, 200);
  const chatSseTextPromise = chatSseRes.text();

  const chatSseTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 201)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerChatMeta = { 'openai/session': 'dot-reason-chat', windowId: 'win-reason-chat' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: chatSseTask.taskId }, workerChatMeta, 202);
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: chatSseTask.taskId, partial: 1, reasoning: true, text: 'Checked logs, patching config.' },
    workerChatMeta,
    203,
  );
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: chatSseTask.taskId, text: 'Done!' },
    workerChatMeta,
    204,
  );

  const chatFrames = parseSseFrames(await chatSseTextPromise);
  assert.equal(chatFrames.at(-1).rawData, '[DONE]');
  const reasoningIdx = chatFrames.findIndex((f) => f.json?.choices?.[0]?.delta?.reasoning_content);
  const contentIdx = chatFrames.findIndex((f) => f.json?.choices?.[0]?.delta?.content);
  assert.ok(reasoningIdx >= 0, 'Expected delta.reasoning_content frame');
  assert.ok(contentIdx > reasoningIdx, 'Expected delta.content after delta.reasoning_content');
  assert.equal(chatFrames[reasoningIdx].json.choices[0].delta.role, 'assistant');
  assert.equal(chatFrames[reasoningIdx].json.choices[0].delta.reasoning_content, 'Checked logs, patching config.');
  const allChatContent = chatFrames
    .filter((f) => f.json?.choices?.[0]?.delta?.content)
    .map((f) => f.json.choices[0].delta.content)
    .join('');
  assert.equal(allChatContent, 'Done!');

  // 2. /v1/responses SSE: reasoning item added, delta streamed, closed before message item at output_index 1
  const respSseRes = await fetch(`${baseUrl}/v1/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      session_id: 'e2e-reason-resp-sse',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      stream: true,
      input: 'Patch config via responses',
    }),
  });
  assert.equal(respSseRes.status, 200);
  const respSseTextPromise = respSseRes.text();

  const respSseTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 210)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerRespMeta = { 'openai/session': 'dot-reason-resp', windowId: 'win-reason-resp' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: respSseTask.taskId }, workerRespMeta, 211);
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: respSseTask.taskId, partial: 1, reasoning: true, text: 'Checked logs, patching config.' },
    workerRespMeta,
    212,
  );
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: respSseTask.taskId, text: 'Done!' },
    workerRespMeta,
    213,
  );

  const respFrames = parseSseFrames(await respSseTextPromise);
  const rsAddedIdx = respFrames.findIndex((f) => f.event === 'response.output_item.added' && f.json?.item?.type === 'reasoning');
  const rsDeltaIdx = respFrames.findIndex((f) => f.event === 'response.reasoning_summary_text.delta');
  const rsDoneIdx = respFrames.findIndex((f) => f.event === 'response.output_item.done' && f.json?.item?.type === 'reasoning');
  const msgAddedIdx = respFrames.findIndex((f) => f.event === 'response.output_item.added' && f.json?.item?.type === 'message');
  const msgDeltaIdx = respFrames.findIndex((f) => f.event === 'response.output_text.delta');

  assert.ok(rsAddedIdx >= 0, 'Expected reasoning output_item.added');
  assert.equal(respFrames[rsAddedIdx].json.output_index, 0);
  assert.ok(rsDeltaIdx > rsAddedIdx, 'Expected reasoning_summary_text.delta after reasoning output_item.added');
  assert.equal(respFrames[rsDeltaIdx].json.delta, 'Checked logs, patching config.');
  assert.ok(rsDoneIdx > rsDeltaIdx, 'Expected reasoning output_item.done after delta');
  assert.equal(respFrames[rsDoneIdx].json.item.status, 'completed');
  assert.deepEqual(respFrames[rsDoneIdx].json.item.summary, [
    { type: 'summary_text', text: 'Checked logs, patching config.' },
  ]);
  assert.ok(msgAddedIdx > rsDoneIdx, 'Expected message output_item.added after reasoning item closed');
  assert.equal(respFrames[msgAddedIdx].json.output_index, 1);
  assert.ok(msgDeltaIdx > msgAddedIdx);
  assert.equal(respFrames[msgDeltaIdx].json.output_index, 1);
  assert.equal(respFrames[msgDeltaIdx].json.delta, 'Done!');

  const completed = respFrames.find((f) => f.event === 'response.completed');
  assert.ok(completed);
  assert.equal(completed.json.response.output_text, 'Done!');
  assert.equal(completed.json.response.output.length, 2);
  assert.equal(completed.json.response.output[0].type, 'reasoning');
  assert.equal(completed.json.response.output[1].type, 'message');

  // 3. Non-streaming /v1/chat/completions accepts reasoning partial cleanly without polluting content
  const chatNonStreamPromise = fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      'Content-Type': 'application/json',
      'X-Session-Id': 'e2e-reason-chat-json',
    },
    body: JSON.stringify({
      model: 'gpt-6.3-astra-low',
      messages: [{ role: 'user', content: 'Non-stream patch' }],
    }),
  });
  await new Promise((r) => setTimeout(r, 25));
  const jsonTask = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 220)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  const workerJsonMeta = { 'openai/session': 'dot-reason-json', windowId: 'win-reason-json' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: jsonTask.taskId }, workerJsonMeta, 221);
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: jsonTask.taskId, partial: 1, reasoning: true, text: 'Checked logs, patching config.' },
    workerJsonMeta,
    222,
  );
  await mcpCallTool(
    baseUrl,
    rwToken,
    'deliver_work',
    { taskId: jsonTask.taskId, text: 'Done!' },
    workerJsonMeta,
    223,
  );
  const chatNonStreamRes = await chatNonStreamPromise;
  assert.equal(chatNonStreamRes.status, 200);
  const chatNonStreamJson = await chatNonStreamRes.json();
  assert.equal(chatNonStreamJson.choices[0].message.content, 'Done!');
});

test('WebSocket /v1/responses supports auth, warmup, streaming response.create, and previous_response_id', async (t) => {
  const db = openDatabase(':memory:');
  const config = makeConfig();
  const app = createApp(db, config);
  const server = http.createServer(app);
  const wsRuntime = app.attachWebSockets(server);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/v1/responses`;

  t.after(async () => {
    wsRuntime.close();
    app.scheduler.close();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  const rwToken = await mintOAuthToken(baseUrl, config, 'mcp:read mcp:write');

  // 1. Unauthorized WebSocket upgrade is rejected with 401
  const unauthStatus = await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  assert.equal(unauthStatus, 401);

  // 2. Unknown WebSocket path is rejected with 404
  const badPathStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/other`, {
      headers: { Authorization: `Bearer ${config.API_KEY}` },
    });
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.on('error', () => {});
  });
  assert.equal(badPathStatus, 404);

  // 3. Authenticated WebSocket connection
  const ws = new WebSocket(wsUrl, {
    headers: {
      Authorization: `Bearer ${config.API_KEY}`,
      session_id: 'ws-e2e-session-1',
    },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const collectUntilTerminal = () =>
    new Promise((resolve, reject) => {
      const events = [];
      const onMessage = (raw) => {
        const ev = JSON.parse(raw.toString('utf8'));
        events.push(ev);
        if (ev.type === 'response.completed' || ev.type === 'response.failed' || ev.type === 'error') {
          ws.off('message', onMessage);
          ws.off('error', onError);
          resolve(events);
        }
      };
      const onError = (err) => {
        ws.off('message', onMessage);
        reject(err);
      };
      ws.on('message', onMessage);
      ws.on('error', onError);
    });

  // 3a. Warm-up frame (generate: false)
  const warmupPromise = collectUntilTerminal();
  ws.send(JSON.stringify({
    type: 'response.create',
    model: 'gpt-6.3-astra-low',
    generate: false,
    instructions: 'You are Codex.',
  }));
  const warmupEvents = await warmupPromise;
  assert.equal(warmupEvents[0].type, 'response.created');
  const warmupDone = warmupEvents.find((e) => e.type === 'response.completed');
  assert.ok(warmupDone);
  assert.deepEqual(warmupDone.response.output, []);

  // 3b. Streaming response.create turn 1
  const turn1Promise = collectUntilTerminal();
  ws.send(JSON.stringify({
    type: 'response.create',
    model: 'gpt-6.3-astra',
    reasoning: { effort: 'low' },
    previous_response_id: warmupDone.response.id,
    input: 'Say hi over WebSocket',
  }));

  await new Promise((r) => setTimeout(r, 25));
  const task1 = parseToolJson((await mcpCallTool(baseUrl, rwToken, 'list_work', {}, null, 301)).body).data.items.find(
    (i) => i.kind === 'task',
  );
  assert.ok(task1, 'Expected WebSocket turn 1 task');
  const workerMeta = { 'openai/session': 'dot-ws-1', windowId: 'win-ws-1' };
  await mcpCallTool(baseUrl, rwToken, 'claim_work', { taskId: task1.taskId }, workerMeta, 302);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: task1.taskId, partial: 1, text: 'Hello ' }, workerMeta, 303);
  await mcpCallTool(baseUrl, rwToken, 'deliver_work', { taskId: task1.taskId, text: 'Hello WS!' }, workerMeta, 304);

  const turn1Events = await turn1Promise;
  assert.equal(turn1Events[0].type, 'response.created');
  assert.equal(turn1Events[1].type, 'response.in_progress');
  const deltaEvents = turn1Events.filter((e) => e.type === 'response.output_text.delta');
  assert.ok(deltaEvents.length >= 1);
  const done1 = turn1Events.find((e) => e.type === 'response.completed');
  assert.ok(done1);
  assert.equal(done1.response.output_text, 'Hello WS!');

  // 3c. Invalid client event returns error frame without closing socket
  const errPromise = collectUntilTerminal();
  ws.send(JSON.stringify({ type: 'unknown.event' }));
  const errEvents = await errPromise;
  assert.equal(errEvents[0].type, 'error');
  assert.equal(errEvents[0].status, 400);
  assert.equal(ws.readyState, WebSocket.OPEN);

  ws.close();
});
