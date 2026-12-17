import test from 'node:test';
import assert from 'node:assert/strict';

import { listModelIds, resolveModelRoute } from '../src/models.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createTelemetry } from '../src/telemetry.js';
import { PulseScheduler } from '../src/scheduler.js';
import { createMcpHandler } from '../src/mcp-server.js';
import { EventEmitter } from 'node:events';

function makeScheduler(t, { webhooks = null, config = {} } = {}) {
  const db = openDatabase(':memory:');
  const telemetry = createTelemetry();
  const scheduler = new PulseScheduler({
    db,
    webhooks,
    telemetry,
    config: {
      TURN_TIMEOUT_MS: 5000,
      CLAIM_TIMEOUT_MS: 3000,
      POLL_WAIT_MS: 120,
      TOOL_SHORT_WAIT_MS: 120,
      TOOL_POLL_WAIT_MS: 200,
      WARM_POOL_SIZE: 1,
      WARM_POOL_MODEL: 'gpt-6.3-astra',
      WARM_POOL_EFFORT: 'low',
      WARM_IDLE_MAX_POLLS: 2,
      WARM_ACTIVE_WINDOW_MS: 60_000,
      SESSION_QUEUE_WAIT_MS: 3000,
      ...config,
    },
  });
  t.after(() => {
    scheduler.close();
    db.close();
  });
  return { db, telemetry, scheduler };
}

test('Model & explicit reasoningEffort resolution (gpt-5.6-luna, gpt-5.5, aliases, clamping, gpt-auto)', () => {
  const ids = listModelIds();
  assert.ok(ids.includes('gpt-auto'));
  assert.ok(ids.includes('gpt-6.3-astra'));
  assert.ok(ids.includes('gpt-6.3-astra-low'));
  assert.ok(ids.includes('gpt-6.3-astra-persistent'));
  assert.ok(ids.includes('gpt-5.6-luna'));
  assert.ok(ids.includes('gpt-5.5'));

  // Concrete models always resolve explicit reasoningEffort
  assert.deepEqual(resolveModelRoute('gpt-6.3-astra'), {
    model: 'gpt-6.3-astra',
    preferredModel: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    canonicalId: 'gpt-6.3-astra-low',
  });

  assert.deepEqual(resolveModelRoute('gpt-5.6-luna'), {
    model: 'gpt-5.6-luna',
    preferredModel: 'gpt-5.6-luna',
    reasoningEffort: 'low',
    canonicalId: 'gpt-5.6-luna-low',
  });

  // gpt-5.6-luna max effort is 'max'; 'ultra' clamps down to 'max'
  assert.deepEqual(resolveModelRoute('gpt-5.6-luna', 'ultra'), {
    model: 'gpt-5.6-luna',
    preferredModel: 'gpt-5.6-luna',
    reasoningEffort: 'max',
    canonicalId: 'gpt-5.6-luna-max',
  });

  // gpt-5.5 default effort is 'medium'; 'max' clamps down to 'xhigh'
  assert.deepEqual(resolveModelRoute('gpt-5.5'), {
    model: 'gpt-5.5',
    preferredModel: 'gpt-5.5',
    reasoningEffort: 'medium',
    canonicalId: 'gpt-5.5-medium',
  });
  assert.deepEqual(resolveModelRoute('gpt-5.5', 'max'), {
    model: 'gpt-5.5',
    preferredModel: 'gpt-5.5',
    reasoningEffort: 'xhigh',
    canonicalId: 'gpt-5.5-xhigh',
  });

  // Suffixed alias + explicit effort override
  assert.deepEqual(resolveModelRoute('gpt-6.2-sol-ultra'), {
    model: 'gpt-6.2-sol',
    preferredModel: 'gpt-6.2-sol',
    reasoningEffort: 'ultra',
    canonicalId: 'gpt-6.2-sol-ultra',
  });
  assert.deepEqual(resolveModelRoute('gpt-6.2-sol-ultra', 'high'), {
    model: 'gpt-6.2-sol',
    preferredModel: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    canonicalId: 'gpt-6.2-sol-high',
  });

  // gpt-auto
  assert.deepEqual(resolveModelRoute('gpt-auto'), {
    model: 'auto',
    preferredModel: 'auto',
    reasoningEffort: null,
    canonicalId: 'gpt-auto',
  });
  assert.deepEqual(resolveModelRoute('gpt-auto', 'high'), {
    model: 'auto',
    preferredModel: 'auto',
    reasoningEffort: 'high',
    canonicalId: 'gpt-auto',
  });

  // Unknown model returns null
  assert.equal(resolveModelRoute('unknown-model-999'), null);
});

test('Warm standby pool instant handoff + async replenish_warm trigger + hot session reuse', async (t) => {
  const emitted = [];
  const webhooks = {
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };
  const { scheduler, telemetry } = makeScheduler(t, { webhooks });

  const workerId = { openaiSession: 'sess-warm-1', windowId: 'win-1' };

  // Worker enters warm standby pool
  const waitPromise = scheduler.waitForWork(
    { agentName: 'pr_warm_1', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    workerId,
  );
  assert.equal(scheduler.getPoolStatus().warmPoolCount, 1);

  // User submits a matching task -> instant handoff from warm pool!
  const submitPromise = scheduler.submit({
    sessionId: 'user-sess-1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Hello warm pool' }],
  });

  const work = await waitPromise;
  assert.equal(work.action, 'execute');
  assert.ok(work.taskId.startsWith('tsk_'));
  assert.equal(work.messages[0].content, 'Hello warm pool');

  // Async replenish_warm webhook must have been triggered
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].payload.kind, 'replenish_warm');
  assert.equal(emitted[0].payload.preferredModel, 'gpt-6.3-astra');
  assert.equal(emitted[0].payload.reasoningEffort, 'low');
  assert.equal(emitted[0].payload.poolTarget, 1);
  assert.ok(emitted[0].payload.newAgentName.startsWith('pr_warm_'));

  // Worker delivers answer
  const del = scheduler.deliverWork({ taskId: work.taskId, text: 'Warm reply!' }, workerId);
  assert.deepEqual(del, { delivered: true, nextAction: 'wait_for_work' });

  const result = await submitPromise;
  assert.equal(result.ok, true);
  assert.equal(result.content, 'Warm reply!');
  assert.equal(telemetry.getTask(work.taskId).mode, 'warm_pool');

  // Same worker re-enters wait_for_work -> now bound as hot_session for user-sess-1
  const hotWaitPromise = scheduler.waitForWork(
    { agentName: 'pr_warm_1', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    workerId,
  );
  assert.equal(scheduler.getPoolStatus().hotSessionCount, 1);

  const submit2 = scheduler.submit({
    sessionId: 'user-sess-1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Second turn' }],
  });

  const work2 = await hotWaitPromise;
  assert.equal(work2.action, 'execute');
  scheduler.deliverWork({ taskId: work2.taskId, text: 'Hot reply!' }, workerId);
  const res2 = await submit2;
  assert.equal(res2.ok, true);
  assert.equal(res2.content, 'Hot reply!');
  assert.equal(telemetry.getTask(work2.taskId).mode, 'hot_session');
});

test('Warm pool idle retirement (poll_again -> retire at WARM_IDLE_MAX_POLLS)', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { POLL_WAIT_MS: 40, WARM_IDLE_MAX_POLLS: 2 },
  });
  const workerId = { openaiSession: 'sess-idle', windowId: 'win-idle' };

  const r0 = await scheduler.waitForWork(
    { agentName: 'pr_warm_idle', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    workerId,
  );
  assert.deepEqual(r0, { action: 'poll_again', nextIdleCount: 1 });

  const r1 = await scheduler.waitForWork(
    { agentName: 'pr_warm_idle', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 1 },
    workerId,
  );
  assert.deepEqual(r1, { action: 'poll_again', nextIdleCount: 2 });

  const r2 = await scheduler.waitForWork(
    { agentName: 'pr_warm_idle', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 2 },
    workerId,
  );
  assert.deepEqual(r2, { action: 'retire', reason: 'idle_limit' });
});

test('Cold webhook fallback (no firstTurnReview, atomic claim aborts retry signal)', async (t) => {
  const emitted = [];
  const webhooks = {
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };
  const { scheduler, telemetry } = makeScheduler(t, { webhooks, config: { WARM_POOL_SIZE: 0 } });

  const submitPromise = scheduler.submit({
    sessionId: 'cold-sess',
    model: 'gpt-5.6-luna',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Cold start request' }],
  });
  await new Promise((r) => setImmediate(r));

  assert.equal(emitted.length, 1);
  const { payload, signal } = emitted[0];
  assert.equal(payload.kind, 'task');
  assert.equal(payload.preferredModel, 'gpt-5.6-luna');
  assert.equal(payload.reasoningEffort, 'high');
  assert.equal('firstTurnReview' in payload, false);
  assert.equal(signal.aborted, false);

  const workerA = { openaiSession: 'w-a', windowId: 'win-a' };
  const workerB = { openaiSession: 'w-b', windowId: 'win-b' };

  const claimed = scheduler.claimWork(
    { taskId: payload.taskId, agentName: payload.newAgentName, executionModel: 'gpt-5.6-luna', reasoningEffort: 'high' },
    workerA,
  );
  assert.equal(claimed.taskId, payload.taskId);
  assert.equal(signal.aborted, true, 'Claiming a cold task must abort webhook retry signal');

  // Another worker attempting to claim the same task gets 409
  assert.throws(
    () => scheduler.claimWork({ taskId: payload.taskId }, workerB),
    (err) => err.status === 409,
  );

  scheduler.deliverWork({ taskId: payload.taskId, text: 'Cold done' }, workerA);
  const res = await submitPromise;
  assert.equal(res.ok, true);
  assert.equal(res.content, 'Cold done');
  assert.equal(telemetry.getTask(payload.taskId).mode, 'cold_webhook');
});

test('Same-session concurrent requests queue sequentially (no premature 409)', async (t) => {
  const { scheduler } = makeScheduler(t);
  const workerId = { openaiSession: 'sess-q', windowId: 'win-q' };

  const p1 = scheduler.submit({
    sessionId: 'shared-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'First' }],
  });
  const p2 = scheduler.submit({
    sessionId: 'shared-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Second' }],
  });
  await new Promise((r) => setImmediate(r));

  // Only first task is in pendingQueue while second waits for session slot
  const list1 = scheduler.listWork().filter((i) => i.kind === 'task');
  assert.equal(list1.length, 1);

  const c1 = scheduler.claimWork({ taskId: list1[0].taskId }, workerId);
  assert.equal(c1.messages[0].content, 'First');
  scheduler.deliverWork({ taskId: c1.taskId, text: 'Answer 1' }, workerId);

  const res1 = await p1;
  assert.equal(res1.ok, true);
  assert.equal(res1.content, 'Answer 1');

  // Now second task is released into pendingQueue
  await new Promise((r) => setTimeout(r, 10));
  const list2 = scheduler.listWork().filter((i) => i.kind === 'task');
  assert.equal(list2.length, 1);

  const c2 = scheduler.claimWork({ taskId: list2[0].taskId }, workerId);
  assert.equal(c2.messages[0].content, 'Second');
  scheduler.deliverWork({ taskId: c2.taskId, text: 'Answer 2' }, workerId);

  const res2 = await p2;
  assert.equal(res2.ok, true);
  assert.equal(res2.content, 'Answer 2');
});

test('invokeClientTool: short-wait returns completed in 1 call vs pending + pollToolResult', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 120, TOOL_POLL_WAIT_MS: 300 },
  });
  const workerId = { openaiSession: 'w-tool', windowId: 'win-tool' };

  // Case A: fast receipt arrives within TOOL_SHORT_WAIT_MS -> 1 call returns completed
  const turn1Promise = scheduler.submit({
    sessionId: 'tool-sess-fast',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Check weather' }],
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  const invokePromise = scheduler.invokeClientTool(
    { taskId, requestId: 'req-fast-1', name: 'get_weather', args: { city: 'Tokyo' } },
    workerId,
  );

  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 1);
  const callId = turn1Res.toolCalls[0].id;
  assert.equal(turn1Res.toolCalls[0].function.name, 'get_weather');

  // Client immediately submits tool receipt
  const turn2Promise = scheduler.submit({
    sessionId: 'tool-sess-fast',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [
      { role: 'user', content: 'Check weather' },
      { role: 'tool', tool_call_id: callId, content: '22C Sunny' },
    ],
  });

  const toolOutcome = await invokePromise;
  assert.deepEqual(toolOutcome, { state: 'completed', callId, result: '22C Sunny' });

  // Idempotent retry with same requestId returns cached completed result immediately
  const idemOutcome = await scheduler.invokeClientTool(
    { taskId, requestId: 'req-fast-1', name: 'get_weather', args: { city: 'Tokyo' } },
    workerId,
  );
  assert.deepEqual(idemOutcome, { state: 'completed', callId, result: '22C Sunny' });

  scheduler.deliverWork({ taskId, text: 'Tokyo is 22C Sunny.' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'Tokyo is 22C Sunny.');

  // Case B: slow receipt exceeds TOOL_SHORT_WAIT_MS -> pending, then pollToolResult completes
  const slowTurn1Promise = scheduler.submit({
    sessionId: 'tool-sess-slow',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Slow tool' }],
    tools: [{ type: 'function', function: { name: 'slow_op', parameters: {} } }],
  });
  await new Promise((r) => setImmediate(r));
  const slowTask = scheduler.listWork().find((i) => i.kind === 'task');
  scheduler.claimWork({ taskId: slowTask.taskId }, workerId);

  const slowInvokeRes = await scheduler.invokeClientTool(
    { taskId: slowTask.taskId, requestId: 'req-slow-1', name: 'slow_op', args: '{}' },
    workerId,
  );
  assert.equal(slowInvokeRes.state, 'pending');
  const slowTurn1 = await slowTurn1Promise;
  const slowCallId = slowTurn1.toolCalls[0].id;
  assert.equal(slowInvokeRes.callId, slowCallId);

  const pollPromise = scheduler.pollToolResult(
    { taskId: slowTask.taskId, callId: slowCallId },
    workerId,
  );

  const slowTurn2Promise = scheduler.submit({
    sessionId: 'tool-sess-slow',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'tool', tool_call_id: slowCallId, content: 'slow-ok' }],
  });

  const pollRes = await pollPromise;
  assert.deepEqual(pollRes, { state: 'completed', callId: slowCallId, result: 'slow-ok' });

  scheduler.deliverWork({ taskId: slowTask.taskId, text: 'Finished slow tool.' }, workerId);
  const slowTurn2 = await slowTurn2Promise;
  assert.equal(slowTurn2.ok, true);
  assert.equal(slowTurn2.content, 'Finished slow tool.');
});

test('Partial streaming idempotency and final delivery deduplication', async (t) => {
  const { scheduler } = makeScheduler(t);
  const workerId = { openaiSession: 'w-stream', windowId: 'win-stream' };
  const deltas = [];

  const submitPromise = scheduler.submit({
    sessionId: 'stream-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    stream: true,
    onDelta: (chunk) => deltas.push(chunk),
    messages: [{ role: 'user', content: 'Stream please' }],
  });
  await new Promise((r) => setImmediate(r));

  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Hello ', partial: 1 }, workerId),
    { delivered: true, partial: 1 },
  );
  // Duplicate partial sequence 1 must be ignored
  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Hello ', partial: 1 }, workerId),
    { delivered: true, partial: 1, duplicate: true },
  );
  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'world', partial: 2 }, workerId),
    { delivered: true, partial: 2 },
  );

  // Final delivery with full accumulated text + trailing punctuation only emits trailing delta
  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Hello world!' }, workerId),
    { delivered: true, nextAction: 'wait_for_work' },
  );

  const res = await submitPromise;
  assert.equal(res.ok, true);
  assert.equal(res.content, 'Hello world!');
  assert.deepEqual(deltas, ['Hello ', 'world', '!']);
});

test('Graceful scheduler.close() rejects queued session waiters cleanly before db.close()', async () => {
  const db = openDatabase(':memory:');
  const scheduler = new PulseScheduler({
    db,
    config: { CLAIM_TIMEOUT_MS: 5000, SESSION_QUEUE_WAIT_MS: 5000 },
  });

  const p1 = scheduler.submit({
    sessionId: 'close-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Active' }],
  });
  const p2 = scheduler.submit({
    sessionId: 'close-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Queued' }],
  });
  await new Promise((r) => setImmediate(r));

  scheduler.close();
  db.close();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 503);
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 503);
});

test('Cold-start submit respects real-task priority + enriched getPoolStatus + triggerWarmReplenish', async (t) => {
  const emitted = [];
  let subs = [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }];
  const webhooks = {
    listSubscriptions: () => subs,
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };
  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      WARM_POOL_SIZE: 1,
      WARM_POOL_MODEL: 'gpt-6.3-astra',
      WARM_POOL_EFFORT: 'low',
      WARM_IDLE_MAX_POLLS: 15,
      TURN_TIMEOUT_MS: 5000,
      POLL_WAIT_MS: 500,
    },
  });

  // Two concurrent cold-start submits on different sessions (non-matching model while pending)
  const p1 = scheduler.submit({
    sessionId: 'cold-a',
    model: 'gpt-5.6-luna',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'First cold request' }],
  });
  const p2 = scheduler.submit({
    sessionId: 'cold-b',
    model: 'gpt-5.6-luna',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Second cold request' }],
  });
  await new Promise((r) => setImmediate(r));

  const taskEvents = emitted.filter((e) => e.payload.kind === 'task');
  const autoReplenishEvents = emitted.filter((e) => e.payload.kind === 'replenish_warm');

  assert.equal(taskEvents.length, 2);
  assert.equal(autoReplenishEvents.length, 0, 'Pending cold submits must not trigger competing auto replenish_warm');

  // Explicitly fill warm pool via triggerWarmReplenish to inspect pendingReplenishes & getPoolStatus
  const fillRes = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fillRes.ok, true);
  assert.equal(fillRes.count, 1);

  const replenishEvents = emitted.filter((e) => e.payload.kind === 'replenish_warm');
  assert.equal(replenishEvents.length, 1);

  const repPayload = replenishEvents[0].payload;
  assert.equal(repPayload.kind, 'replenish_warm');
  assert.equal(typeof repPayload.taskId, 'string');
  assert.ok(repPayload.taskId.length > 0);
  assert.equal(repPayload.agentName, null);
  assert.ok(repPayload.newAgentName.startsWith('pr_warm_'));
  assert.equal(repPayload.preferredModel, 'gpt-6.3-astra');
  assert.equal(repPayload.reasoningEffort, 'low');
  assert.equal(repPayload.poolTarget, 1);

  // Inspect enriched getPoolStatus() while tasks are pending and replenish is in flight
  const status1 = scheduler.getPoolStatus();
  assert.equal(typeof status1.activeWindowRemainingMs, 'number');
  assert.ok(status1.activeWindowRemainingMs > 0);
  assert.deepEqual(status1.config, {
    warmPoolSize: 1,
    warmPoolModel: 'gpt-6.3-astra',
    warmPoolEffort: 'low',
    warmIdleMaxPolls: 15,
    turnTimeoutMs: 5000,
  });
  assert.equal(status1.pendingReplenishes.length, 1);
  assert.equal(status1.pendingReplenishes[0].agentName, repPayload.newAgentName);
  assert.equal(status1.pendingReplenishes[0].model, 'gpt-6.3-astra');
  assert.equal(status1.pendingReplenishes[0].effort, 'low');
  assert.equal(typeof status1.pendingReplenishes[0].requestedAt, 'number');
  assert.equal(typeof status1.pendingReplenishes[0].elapsedMs, 'number');

  assert.equal(status1.activeTasks.length, 2);
  assert.equal(status1.activeTasks[0].phase, 'pending');
  assert.equal(status1.activeTasks[0].mode, 'cold_webhook');
  assert.equal(status1.activeTasks[0].model, 'gpt-5.6-luna');
  assert.equal(status1.activeTasks[0].effort, 'high');
  assert.equal(typeof status1.activeTasks[0].elapsedMs, 'number');

  // Replenished warm worker enters waitForWork -> clears pendingReplenishes and enters warmPool
  const warmWorkerId = { openaiSession: 'sess-warm-new', windowId: 'win-warm-new' };
  const warmWaitPromise = scheduler.waitForWork(
    { agentName: repPayload.newAgentName, executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    warmWorkerId,
  );

  const status2 = scheduler.getPoolStatus();
  assert.equal(status2.pendingReplenishes.length, 0);
  assert.equal(status2.warmPool.length, 1);
  assert.equal(status2.warmPool[0].agentName, repPayload.newAgentName);
  assert.equal(status2.warmPool[0].model, 'gpt-6.3-astra');
  assert.equal(status2.warmPool[0].effort, 'low');
  assert.equal(status2.warmPool[0].idleCount, 0);
  assert.equal(typeof status2.warmPool[0].waitingSince, 'number');
  assert.equal(typeof status2.warmPool[0].waitedMs, 'number');

  // Claim and complete task 1, then park worker as hot session to verify recentBindings & hotSessions
  const coldWorkerA = { openaiSession: 'sess-cold-a', windowId: 'win-cold-a' };
  const coldWorkerB = { openaiSession: 'sess-cold-b', windowId: 'win-cold-b' };
  scheduler.claimWork(
    { taskId: taskEvents[0].payload.taskId, agentName: taskEvents[0].payload.newAgentName, executionModel: 'gpt-5.6-luna', reasoningEffort: 'high' },
    coldWorkerA,
  );
  scheduler.deliverWork({ taskId: taskEvents[0].payload.taskId, text: 'Done A' }, coldWorkerA);
  scheduler.claimWork(
    { taskId: taskEvents[1].payload.taskId, agentName: taskEvents[1].payload.newAgentName, executionModel: 'gpt-5.6-luna', reasoningEffort: 'high' },
    coldWorkerB,
  );
  scheduler.deliverWork({ taskId: taskEvents[1].payload.taskId, text: 'Done B' }, coldWorkerB);
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);

  const hotWaitPromise = scheduler.waitForWork(
    { agentName: taskEvents[0].payload.newAgentName, executionModel: 'gpt-5.6-luna', reasoningEffort: 'high', idleCount: 1 },
    coldWorkerA,
  );

  const status3 = scheduler.getPoolStatus();
  assert.equal(status3.hotSessions.length, 1);
  assert.equal(status3.hotSessions[0].agentName, taskEvents[0].payload.newAgentName);
  assert.equal(status3.hotSessions[0].model, 'gpt-5.6-luna');
  assert.equal(status3.hotSessions[0].effort, 'high');
  assert.equal(status3.hotSessions[0].idleCount, 1);
  assert.ok(status3.recentBindings.length >= 2);
  assert.equal(typeof status3.recentBindings[0].agentName, 'string');
  assert.equal(typeof status3.recentBindings[0].model, 'string');
  assert.equal(typeof status3.recentBindings[0].updatedAt, 'number');

  // Manual triggerWarmReplenish(overrides)
  const manualOk = scheduler.triggerWarmReplenish({ model: 'gpt-6.2-sol', effort: 'high' });
  assert.equal(manualOk.ok, true);
  assert.ok(manualOk.agentName.startsWith('pr_warm_'));
  assert.equal(manualOk.model, 'gpt-6.2-sol');
  assert.equal(manualOk.effort, 'high');

  const manualBad = scheduler.triggerWarmReplenish({ model: 'nonexistent-model' });
  assert.equal(manualBad.ok, false);
  assert.equal(typeof manualBad.error, 'string');

  // When no webhook subscriptions exist, triggerWarmReplenish fails gracefully
  subs = [];
  const manualNoSubs = scheduler.triggerWarmReplenish();
  assert.equal(manualNoSubs.ok, false);
  assert.equal(typeof manualNoSubs.error, 'string');

  // Clean up parked waiters
  scheduler.close();
  await Promise.all([warmWaitPromise, hotWaitPromise]);
});

test('WARM_POOL_SIZE=6 fill replenish schedules 6 unique warm workers without duplicates (with stagger + config limits)', async (t) => {
  // Verify config allows WARM_POOL_SIZE up to 12 and defaults CLAIM_TIMEOUT_MS to 150000
  const cfg = loadConfig({
    PUBLIC_URL: 'https://pulse.example.com',
    API_KEY: 'a'.repeat(32),
    OWNER_CODE: 'b'.repeat(32),
    EVENT_KEY: Buffer.alloc(32, 7).toString('base64url'),
    WARM_POOL_SIZE: '6',
  });
  assert.equal(cfg.WARM_POOL_SIZE, 6);
  assert.equal(cfg.CLAIM_TIMEOUT_MS, 150000);
  assert.equal(cfg.WARM_REPLENISH_STAGGER_MS, 800);

  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal, at: Date.now() });
      return { attempted: 1, delivered: 1 };
    },
  };

  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      WARM_POOL_SIZE: 6,
      WARM_POOL_MODEL: 'gpt-6.3-astra',
      WARM_POOL_EFFORT: 'low',
      WARM_REPLENISH_STAGGER_MS: 15,
      CLAIM_TIMEOUT_MS: 150_000,
    },
  });

  // First fill schedules all 6 unique warm workers
  const fill1 = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fill1.ok, true);
  assert.equal(fill1.count, 6);
  assert.equal(fill1.requested.length, 6);

  const uniqueNames = new Set(fill1.requested.map((r) => r.agentName));
  assert.equal(uniqueNames.size, 6);
  for (const name of uniqueNames) {
    assert.ok(name.startsWith('pr_warm_'));
  }

  // Immediately tracked in pendingReplenishes so a second fill schedules 0 duplicates
  assert.equal(scheduler.getPoolStatus().pendingReplenishCount, 6);
  const fill2 = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fill2.ok, true);
  assert.equal(fill2.count, 0);
  assert.deepEqual(fill2.requested, []);

  // First webhook fires immediately; remaining 5 fire staggered
  assert.equal(emitted.length, 1);
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(emitted.length, 6);

  const emittedNames = new Set(emitted.map((e) => e.payload.newAgentName));
  assert.equal(emittedNames.size, 6);
  assert.deepEqual(emittedNames, uniqueNames);
  for (const e of emitted) {
    assert.equal(e.payload.kind, 'replenish_warm');
    assert.equal(e.payload.poolTarget, 6);
    assert.equal(e.payload.preferredModel, 'gpt-6.3-astra');
    assert.equal(e.payload.reasoningEffort, 'low');
  }
});

test('claimWork rejects unavailable or mismatched model/effort with 409 without polluting relay_worker_bindings', async (t) => {
  const { db, scheduler } = makeScheduler(t, { config: { WARM_POOL_SIZE: 0 } });

  const submitPromise = scheduler.submit({
    sessionId: 'strict-model-sess',
    model: 'gpt-5.6-luna',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Strict model task' }],
  });
  await new Promise((r) => setImmediate(r));

  const [{ taskId }] = scheduler.listWork().filter((i) => i.kind === 'task');
  const wrongWorker = { openaiSession: 'w-wrong', windowId: 'win-wrong' };
  const rightWorker = { openaiSession: 'w-right', windowId: 'win-right' };

  // 1. Worker reporting unavailable -> 409
  assert.throws(
    () =>
      scheduler.claimWork(
        { taskId, agentName: 'pr_bad_1', executionModel: 'unavailable', reasoningEffort: 'high' },
        wrongWorker,
      ),
    (err) => err.status === 409 && /unavailable/i.test(err.message),
  );

  // 2. Wrong model -> 409
  assert.throws(
    () =>
      scheduler.claimWork(
        { taskId, agentName: 'pr_bad_2', executionModel: 'gpt-6.3-astra', reasoningEffort: 'high' },
        wrongWorker,
      ),
    (err) => err.status === 409 && /expected gpt-5\.6-luna\/high/i.test(err.message),
  );

  // 3. Right model, wrong effort -> 409
  assert.throws(
    () =>
      scheduler.claimWork(
        { taskId, agentName: 'pr_bad_3', executionModel: 'gpt-5.6-luna', reasoningEffort: 'low' },
        wrongWorker,
      ),
    (err) => err.status === 409 && /expected gpt-5\.6-luna\/high/i.test(err.message),
  );

  // Task must still be pending and relay_worker_bindings must have 0 rows
  assert.equal(scheduler.listWork().filter((i) => i.kind === 'task').length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM relay_worker_bindings').get().count, 0);

  // 4. Matching worker succeeds
  const claimed = scheduler.claimWork(
    { taskId, agentName: 'pr_good', executionModel: 'gpt-5.6-luna', reasoningEffort: 'high' },
    rightWorker,
  );
  assert.equal(claimed.taskId, taskId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM relay_worker_bindings').get().count, 1);

  scheduler.deliverWork({ taskId, text: 'Exact match!' }, rightWorker);
  const res = await submitPromise;
  assert.equal(res.ok, true);
  assert.equal(res.content, 'Exact match!');

  // 5. gpt-auto accepts any concrete model (but still rejects 'unavailable')
  const autoPromise = scheduler.submit({
    sessionId: 'auto-model-sess',
    model: 'gpt-auto',
    messages: [{ role: 'user', content: 'Auto model task' }],
  });
  await new Promise((r) => setImmediate(r));
  const autoTask = scheduler.listWork().find((i) => i.kind === 'task');
  assert.throws(
    () => scheduler.claimWork({ taskId: autoTask.taskId, executionModel: 'unavailable' }, wrongWorker),
    (err) => err.status === 409,
  );
  const autoClaimed = scheduler.claimWork(
    { taskId: autoTask.taskId, agentName: 'pr_auto', executionModel: 'gpt-5.5', reasoningEffort: 'medium' },
    { openaiSession: 'w-auto', windowId: 'win-auto' },
  );
  assert.equal(autoClaimed.taskId, autoTask.taskId);
  scheduler.deliverWork({ taskId: autoTask.taskId, text: 'Auto ok' }, { openaiSession: 'w-auto', windowId: 'win-auto' });
  const autoRes = await autoPromise;
  assert.equal(autoRes.ok, true);
  assert.equal(autoRes.content, 'Auto ok');
});

test('waitForWork clears only its own pendingReplenishes entry and config wires optional REPLENISH_TTL_MS', async (t) => {
  // Verify optional REPLENISH_TTL_MS in config.js
  const baseEnv = {
    PUBLIC_URL: 'https://pulse.example.com',
    API_KEY: 'a'.repeat(32),
    OWNER_CODE: 'b'.repeat(32),
    EVENT_KEY: Buffer.alloc(32, 9).toString('base64url'),
  };
  assert.equal(loadConfig(baseEnv).REPLENISH_TTL_MS, undefined);
  assert.equal(loadConfig({ ...baseEnv, REPLENISH_TTL_MS: '180000' }).REPLENISH_TTL_MS, 180000);
  assert.throws(() => loadConfig({ ...baseEnv, REPLENISH_TTL_MS: '0' }), /REPLENISH_TTL_MS/);

  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady() {
      return { attempted: 1, delivered: 1 };
    },
  };

  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      WARM_POOL_SIZE: 2,
      WARM_POOL_MODEL: 'gpt-6.3-astra',
      WARM_POOL_EFFORT: 'low',
      WARM_REPLENISH_STAGGER_MS: 0,
      POLL_WAIT_MS: 400,
    },
  });

  const fill = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fill.ok, true);
  assert.equal(fill.count, 2);
  const [firstAgent, secondAgent] = fill.requested.map((r) => r.agentName);
  assert.equal(scheduler.getPoolStatus().pendingReplenishCount, 2);

  // First warm worker enters waitForWork -> must clear ONLY firstAgent, NOT fall through to clear secondAgent
  const wait1 = scheduler.waitForWork(
    { agentName: firstAgent, executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    { openaiSession: 'sess-rep-1', windowId: 'win-rep-1' },
  );

  const statusAfterFirst = scheduler.getPoolStatus();
  assert.equal(statusAfterFirst.pendingReplenishCount, 1);
  assert.equal(statusAfterFirst.pendingReplenishes[0].agentName, secondAgent);

  scheduler.close();
  await wait1;
});

test('WARM_POOL_TARGETS parsing & triggerWarmReplenish({ fill: true }) schedules medium, high, ultra slots', async (t) => {
  const baseEnv = {
    PUBLIC_URL: 'https://pulse.example.com',
    API_KEY: 'a'.repeat(32),
    OWNER_CODE: 'b'.repeat(32),
    EVENT_KEY: Buffer.alloc(32, 3).toString('base64url'),
  };

  // Multi-tier WARM_POOL_TARGETS parsing
  const cfg = loadConfig({
    ...baseEnv,
    WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:1,gpt-6.3-astra:high:1,gpt-6.3-astra:ultra:1',
  });
  assert.deepEqual(cfg.warmPoolTargets, [
    { model: 'gpt-6.3-astra', effort: 'medium', count: 1 },
    { model: 'gpt-6.3-astra', effort: 'high', count: 1 },
    { model: 'gpt-6.3-astra', effort: 'ultra', count: 1 },
  ]);

  // Legacy fallback when WARM_POOL_TARGETS is absent
  const legacyCfg = loadConfig({
    ...baseEnv,
    WARM_POOL_SIZE: '2',
    WARM_POOL_MODEL: 'gpt-6.3-astra',
    WARM_POOL_EFFORT: 'high',
  });
  assert.deepEqual(legacyCfg.warmPoolTargets, [
    { model: 'gpt-6.3-astra', effort: 'high', count: 2 },
  ]);

  const zeroCfg = loadConfig({ ...baseEnv, WARM_POOL_SIZE: '0' });
  assert.deepEqual(zeroCfg.warmPoolTargets, []);

  // Invalid WARM_POOL_TARGETS rejected (total > 12 or bad model)
  assert.throws(
    () => loadConfig({ ...baseEnv, WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:7,gpt-6.3-astra:high:6' }),
    /WARM_POOL_TARGETS/,
  );
  assert.throws(
    () => loadConfig({ ...baseEnv, WARM_POOL_TARGETS: 'nonexistent-model:high:1' }),
    /WARM_POOL_TARGETS/,
  );

  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };

  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      warmPoolTargets: cfg.warmPoolTargets,
      WARM_REPLENISH_STAGGER_MS: 0,
      POLL_WAIT_MS: 400,
    },
  });

  const fill = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fill.ok, true);
  assert.equal(fill.count, 3);
  assert.deepEqual(
    fill.requested.map((r) => `${r.model}:${r.effort}`),
    ['gpt-6.3-astra:medium', 'gpt-6.3-astra:high', 'gpt-6.3-astra:ultra'],
  );

  // Second fill while all 3 are pending schedules 0 duplicates
  const fillDup = scheduler.triggerWarmReplenish({ fill: true });
  assert.equal(fillDup.ok, true);
  assert.equal(fillDup.count, 0);

  const statusPending = scheduler.getPoolStatus();
  assert.equal(statusPending.warmPoolTarget, 3);
  assert.deepEqual(statusPending.slots, [
    { model: 'gpt-6.3-astra', effort: 'medium', target: 1, ready: 0, pending: 1 },
    { model: 'gpt-6.3-astra', effort: 'high', target: 1, ready: 0, pending: 1 },
    { model: 'gpt-6.3-astra', effort: 'ultra', target: 1, ready: 0, pending: 1 },
  ]);

  // Bring high worker online -> slot reflects ready: 1, pending: 0
  const highAgent = fill.requested[1].agentName;
  const waitHigh = scheduler.waitForWork(
    { agentName: highAgent, executionModel: 'gpt-6.3-astra', reasoningEffort: 'high', idleCount: 0 },
    { openaiSession: 'sess-high-1', windowId: 'win-high-1' },
  );

  const statusPartial = scheduler.getPoolStatus();
  assert.deepEqual(statusPartial.slots[1], {
    model: 'gpt-6.3-astra',
    effort: 'high',
    target: 1,
    ready: 1,
    pending: 0,
  });

  scheduler.close();
  await waitHigh;
});

test('Real-task priority: pending cold_webhook user task suppresses automatic replenish_warm', async (t) => {
  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };

  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:1,gpt-6.3-astra:high:1,gpt-6.3-astra:ultra:1',
      WARM_REPLENISH_STAGGER_MS: 0,
      POLL_WAIT_MS: 500,
    },
  });

  // Park 1 warm worker for high
  const warmHighId = { openaiSession: 'sess-warm-high', windowId: 'win-warm-high' };
  const warmWait = scheduler.waitForWork(
    { agentName: 'pr_warm_high_1', executionModel: 'gpt-6.3-astra', reasoningEffort: 'high', idleCount: 0 },
    warmHighId,
  );

  // Submit a cold-start user task (medium has no warm worker, so it stays pending)
  const coldPromise = scheduler.submit({
    sessionId: 'cold-prio-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: 'Cold medium task' }],
  });
  await new Promise((r) => setImmediate(r));

  // Must emit ONLY the task webhook, zero replenish_warm webhooks while cold task is pending
  assert.equal(emitted.filter((e) => e.payload.kind === 'task').length, 1);
  assert.equal(emitted.filter((e) => e.payload.kind === 'replenish_warm').length, 0);

  // Even if another request consumes the warm high worker while cold task is STILL pending,
  // automatic replenish_warm must remain suppressed!
  const warmTaskPromise = scheduler.submit({
    sessionId: 'warm-prio-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Warm high task' }],
  });
  const warmWork = await warmWait;
  assert.equal(warmWork.action, 'execute');
  assert.equal(
    emitted.filter((e) => e.payload.kind === 'replenish_warm').length,
    0,
    'Auto replenish_warm must be suppressed while any user task is pending',
  );

  // Once the pending cold task is claimed (no pending user tasks left), claiming re-checks matching slot
  const coldTaskEvent = emitted.find((e) => e.payload.kind === 'task');
  const coldWorkerId = { openaiSession: 'sess-cold-med', windowId: 'win-cold-med' };
  scheduler.claimWork(
    {
      taskId: coldTaskEvent.payload.taskId,
      agentName: coldTaskEvent.payload.newAgentName,
      executionModel: 'gpt-6.3-astra',
      reasoningEffort: 'medium',
    },
    coldWorkerId,
  );

  const replenishesAfterClaim = emitted.filter((e) => e.payload.kind === 'replenish_warm');
  assert.equal(replenishesAfterClaim.length, 1);
  assert.equal(replenishesAfterClaim[0].payload.preferredModel, 'gpt-6.3-astra');
  assert.equal(replenishesAfterClaim[0].payload.reasoningEffort, 'medium');

  scheduler.deliverWork({ taskId: coldTaskEvent.payload.taskId, text: 'Cold medium done' }, coldWorkerId);
  scheduler.deliverWork({ taskId: warmWork.taskId, text: 'Warm high done' }, warmHighId);
  const [coldRes, warmRes] = await Promise.all([coldPromise, warmTaskPromise]);
  assert.equal(coldRes.ok, true);
  assert.equal(warmRes.ok, true);
});

test('Non-matching tier request does NOT trigger unrelated warm pool slot replenishes', async (t) => {
  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload, signal) {
      emitted.push({ payload, signal });
      return { attempted: 1, delivered: 1 };
    },
  };

  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: {
      WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:1,gpt-6.3-astra:high:1,gpt-6.3-astra:ultra:1',
      WARM_REPLENISH_STAGGER_MS: 0,
    },
  });

  // Submit a gpt-6.3-astra low request (not in medium/high/ultra targets)
  const lowPromise = scheduler.submit({
    sessionId: 'low-tier-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Low effort task' }],
  });
  await new Promise((r) => setImmediate(r));

  const taskEvt = emitted.find((e) => e.payload.kind === 'task');
  assert.ok(taskEvt);
  assert.equal(emitted.filter((e) => e.payload.kind === 'replenish_warm').length, 0);

  // Claim and complete the low-tier task -> still must NOT trigger replenish for medium/high/ultra
  const lowWorkerId = { openaiSession: 'sess-low-1', windowId: 'win-low-1' };
  scheduler.claimWork(
    {
      taskId: taskEvt.payload.taskId,
      agentName: taskEvt.payload.newAgentName,
      executionModel: 'gpt-6.3-astra',
      reasoningEffort: 'low',
    },
    lowWorkerId,
  );
  scheduler.deliverWork({ taskId: taskEvt.payload.taskId, text: 'Low done' }, lowWorkerId);

  const res = await lowPromise;
  assert.equal(res.ok, true);
  assert.equal(
    emitted.filter((e) => e.payload.kind === 'replenish_warm').length,
    0,
    'Non-matching tier (low) must not trigger unrelated medium/high/ultra slot replenishes',
  );
});

test('Concurrent tool waiters on same callId are all woken cleanly without skipping', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 5000, TOOL_POLL_WAIT_MS: 5000 },
  });
  const workerId = { openaiSession: 'w-multi-waiter', windowId: 'win-multi-waiter' };

  const turn1Promise = scheduler.submit({
    sessionId: 'multi-waiter-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Run tool' }],
    tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }],
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  // First waiter via invokeClientTool
  const w1 = scheduler.invokeClientTool(
    { taskId, requestId: 'req-multi-1', name: 'lookup', args: { id: 1 } },
    workerId,
  );
  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  const callId = turn1Res.toolCalls[0].id;

  // Second and third concurrent waiters on the SAME callId (idempotent retry + pollToolResult)
  const w2 = scheduler.invokeClientTool(
    { taskId, requestId: 'req-multi-1', name: 'lookup', args: { id: 1 } },
    workerId,
  );
  const w3 = scheduler.pollToolResult({ taskId, callId }, workerId);

  // Deliver tool receipt -> ALL 3 waiters must wake immediately
  const turn2Promise = scheduler.submit({
    sessionId: 'multi-waiter-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'tool', tool_call_id: callId, content: 'found-42' }],
  });

  const [r1, r2, r3] = await Promise.all([w1, w2, w3]);
  assert.deepEqual(r1, { state: 'completed', callId, result: 'found-42' });
  assert.deepEqual(r2, { state: 'completed', callId, result: 'found-42' });
  assert.deepEqual(r3, { state: 'completed', callId, result: 'found-42' });

  scheduler.deliverWork({ taskId, text: 'All waiters woke' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'All waiters woke');
});

test('Secondary invokeClientTool and final deliverWork while waiting_tool return 409; onDelta abort cannot race completion', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 80, TOOL_POLL_WAIT_MS: 200 },
  });
  const workerId = { openaiSession: 'w-sec-tool', windowId: 'win-sec-tool' };

  const turn1Promise = scheduler.submit({
    sessionId: 'sec-tool-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Tool turn' }],
    tools: [{ type: 'function', function: { name: 'tool_a', parameters: {} } }],
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  // First tool call parks task in waiting_tool and resolves turn1 httpWaiter
  const firstInvoke = await scheduler.invokeClientTool(
    { taskId, requestId: 'req-a', name: 'tool_a', args: '{}' },
    workerId,
  );
  assert.equal(firstInvoke.state, 'pending');
  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  const callId = turn1Res.toolCalls[0].id;

  // Secondary invokeClientTool with NEW requestId while waiting_tool -> 409 instead of silently dropping
  const secondInvoke = await scheduler.invokeClientTool(
    { taskId, requestId: 'req-b', name: 'tool_a', args: '{}' },
    workerId,
  );
  assert.equal(secondInvoke.ok, false);
  assert.equal(secondInvoke.code, 409);

  // Final deliverWork while waiting_tool with no httpWaiter -> 409 instead of discarding output
  const prematureDeliver = scheduler.deliverWork({ taskId, text: 'Too early' }, workerId);
  assert.equal(prematureDeliver.ok, false);
  assert.equal(prematureDeliver.code, 409);

  // Submit receipt with an AbortController whose signal is aborted synchronously inside onDelta
  const ac = new AbortController();
  const deltas = [];
  const turn2Promise = scheduler.submit({
    sessionId: 'sec-tool-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    stream: true,
    signal: ac.signal,
    onDelta: (chunk) => {
      deltas.push(chunk);
      ac.abort();
    },
    messages: [{ role: 'tool', tool_call_id: callId, content: 'ok-a' }],
  });

  const finalDeliver = scheduler.deliverWork({ taskId, text: 'Final answer' }, workerId);
  assert.deepEqual(finalDeliver, { delivered: true, nextAction: 'wait_for_work' });

  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.status, 200);
  assert.equal(turn2Res.content, 'Final answer');
  assert.deepEqual(deltas, ['Final answer']);
});

test('warmPoolWaiters deduplicates by workerHash and supersedes previous waiter', async (t) => {
  const { scheduler } = makeScheduler(t, { config: { POLL_WAIT_MS: 5000 } });
  const workerId = { openaiSession: 'sess-dup-warm', windowId: 'win-dup-warm' };

  const wait1 = scheduler.waitForWork(
    { agentName: 'pr_warm_dup', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    workerId,
  );
  assert.equal(scheduler.getPoolStatus().warmPoolCount, 1);

  const wait2 = scheduler.waitForWork(
    { agentName: 'pr_warm_dup', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 1 },
    workerId,
  );
  // Previous waiter must be superseded immediately, and warmPoolCount must stay 1
  const res1 = await wait1;
  assert.deepEqual(res1, { action: 'retire', reason: 'superseded' });
  assert.equal(scheduler.getPoolStatus().warmPoolCount, 1);

  scheduler.close();
  const res2 = await wait2;
  assert.deepEqual(res2, { action: 'retire', reason: 'shutdown' });
});

test('waitForWork after scheduler.close() returns retire immediately', async () => {
  const db = openDatabase(':memory:');
  const scheduler = new PulseScheduler({
    db,
    config: { POLL_WAIT_MS: 5000 },
  });
  scheduler.close();
  db.close();

  const res = await scheduler.waitForWork(
    { agentName: 'pr_warm_after_close', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 0 },
    { openaiSession: 'sess-closed', windowId: 'win-closed' },
  );
  assert.deepEqual(res, { action: 'retire', reason: 'shutdown' });
  assert.equal(scheduler.getPoolStatus().warmPoolCount, 0);
});

test('Dot 2026-07-28 MCP handler accepts notifications with 202 and skips closed responses', async (t) => {
  const { scheduler } = makeScheduler(t, { config: { POLL_WAIT_MS: 5000 } });
  const handler = createMcpHandler(scheduler, null);

  function makeMockReq(body, headers = {}) {
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      method: 'POST',
      headers: lower,
      body,
      get(name) {
        return lower[name.toLowerCase()];
      },
    };
  }

  function makeMockRes({ destroyed = false } = {}) {
    const res = new EventEmitter();
    res.destroyed = destroyed;
    res.writableEnded = false;
    res.headersSent = false;
    res.statusCode = 200;
    res.body = null;
    res.setHeader = () => {};
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      res.body = payload;
      res.headersSent = true;
      res.writableEnded = true;
      return res;
    };
    res.end = () => {
      res.headersSent = true;
      res.writableEnded = true;
      return res;
    };
    return res;
  }

  // 1. JSON-RPC notification on 2026-07-28 path returns 202 instead of 400
  const notifReq = makeMockReq(
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { 'mcp-protocol-version': '2026-07-28' },
  );
  const notifRes = makeMockRes();
  await handler(notifReq, notifRes);
  assert.equal(notifRes.statusCode, 202);
  assert.equal(notifRes.writableEnded, true);

  // 2. Already-destroyed res must NOT park a dead wait_for_work waiter
  const deadReq = makeMockReq(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'wait_for_work',
        arguments: { executionModel: 'gpt-6.3-astra', reasoningEffort: 'low' },
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'openai/session': 'sess-dead',
          windowId: 'win-dead',
        },
      },
    },
    { 'mcp-protocol-version': '2026-07-28' },
  );
  const deadRes = makeMockRes({ destroyed: true });
  await handler(deadReq, deadRes);
  assert.equal(scheduler.getPoolStatus().warmPoolCount, 0);
});

test('Tool receipt fallback routes by call_id when sessionId differs (e.g. proxy stripped session_id)', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 200, TOOL_POLL_WAIT_MS: 400 },
  });
  const workerId = { openaiSession: 'w-fallback', windowId: 'win-fallback' };

  // Turn 1: submitted without a stable sessionId (gets an ephemeral sessionKey)
  const turn1Promise = scheduler.submit({
    model: 'gpt-6.3-astra-high',
    messages: [{ role: 'user', content: 'Get weather code' }],
    tools: [{ type: 'function', function: { name: 'get_weather_code', parameters: {} } }],
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  const invokePromise = scheduler.invokeClientTool(
    { taskId, requestId: 'req-fb-1', name: 'get_weather_code', args: {} },
    workerId,
  );

  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 1);
  const callId = turn1Res.toolCalls[0].id;

  // Turn 2: arrives with a DIFFERENT/ephemeral sessionId (simulating Caddy stripping `session_id`)
  const turn2Promise = scheduler.submit({
    sessionId: 'different-ephemeral-session',
    model: 'gpt-6.3-astra-high',
    messages: [
      { role: 'user', content: 'Get weather code' },
      { role: 'tool', tool_call_id: callId, content: '{"weather_code":"SUNNY-88"}' },
    ],
  });

  // Worker wakes in the same short-wait roundtrip (no new pending task spawned)
  const toolOutcome = await invokePromise;
  assert.deepEqual(toolOutcome, {
    state: 'completed',
    callId,
    result: '{"weather_code":"SUNNY-88"}',
  });
  assert.equal(scheduler.listWork().filter((i) => i.kind === 'task').length, 0);

  scheduler.deliverWork({ taskId, text: 'SUNNY-88' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.status, 200);
  assert.equal(turn2Res.content, 'SUNNY-88');
  assert.equal(turn2Res.taskId, taskId);
  assert.equal(scheduler.sessionQueues.size, 0, 'Original session slot must be released cleanly');
});


test('Cold-start task failure/abort auto-replenishes warm pool once no user tasks pending', async (t) => {
  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload) {
      emitted.push({ payload });
      return { attempted: 1, delivered: 1 };
    },
  };
  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: { WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:1', WARM_REPLENISH_STAGGER_MS: 0 },
  });
  const ac = new AbortController();
  const p = scheduler.submit({
    sessionId: 'cold-abort-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: 'cold' }],
    signal: ac.signal,
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(emitted.filter((e) => e.payload.kind === 'replenish_warm').length, 0);
  ac.abort();
  await p;
  await new Promise((r) => setImmediate(r));
  assert.equal(emitted.filter((e) => e.payload.kind === 'replenish_warm').length, 1);
});

test('Cold-start task completion triggers replenish_warm after drain', async (t) => {
  const emitted = [];
  const webhooks = {
    listSubscriptions: () => [{ subscriptionId: 'sub_1', eventName: 'pulse.ready' }],
    async emitPulseReady(payload) {
      emitted.push({ payload });
      return { attempted: 1, delivered: 1 };
    },
  };
  const { scheduler } = makeScheduler(t, {
    webhooks,
    config: { WARM_POOL_TARGETS: 'gpt-6.3-astra:medium:1', WARM_REPLENISH_STAGGER_MS: 0 },
  });
  const p = scheduler.submit({
    sessionId: 'cold-done-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'medium',
    messages: [{ role: 'user', content: 'cold' }],
  });
  await new Promise((r) => setImmediate(r));
  const evt = emitted.find((e) => e.payload.kind === 'task');
  const wid = { openaiSession: 'sess-cd', windowId: 'win-cd' };
  scheduler.claimWork({ taskId: evt.payload.taskId, agentName: evt.payload.newAgentName, executionModel: 'gpt-6.3-astra', reasoningEffort: 'medium' }, wid);
  // Drop any replenish requested at claim time so completion must re-trigger it.
  scheduler.pendingReplenishes.clear();
  const before = emitted.filter((e) => e.payload.kind === 'replenish_warm').length;
  scheduler.deliverWork({ taskId: evt.payload.taskId, text: 'ok' }, wid);
  assert.equal((await p).ok, true);
  await new Promise((r) => setImmediate(r));
  assert.equal(emitted.filter((e) => e.payload.kind === 'replenish_warm').length, before + 1);
});

test('getPoolStatus hotSessions exposes real sessionId', async (t) => {
  const { scheduler } = makeScheduler(t, { config: { POLL_WAIT_MS: 2000 } });
  const wid = { openaiSession: 'sess-hot-id', windowId: 'win-hot-id' };
  const p = scheduler.submit({
    sessionId: 'my-hot-session',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'hi' }],
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, wid);
  scheduler.deliverWork({ taskId, text: 'yo' }, wid);
  await p;
  scheduler.waitForWork({ agentName: 'pr_hot_1', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 1 }, wid);
  const hot = scheduler.getPoolStatus().hotSessions;
  assert.equal(hot.length, 1);
  assert.ok(hot[0].sessionId);
  assert.equal(typeof hot[0].sessionId, 'string');
  scheduler.close();
});

test('Implicit session: Turn 1 never matches, Turn 2 resolves to Turn 1 sessionId', (t) => {
  const { scheduler } = makeScheduler(t);
  const u1 = { role: 'user', content: 'remember 520' };
  assert.equal(scheduler.resolveImplicitSessionId([u1], 'm'), null);
  scheduler.rememberImplicitSession([u1], 'OK-520', 'ephemeral_abc', 'm');
  assert.equal(scheduler.resolveImplicitSessionId([u1], 'm'), null);
  const turn2 = [u1, { role: 'assistant', content: 'OK-520' }, { role: 'user', content: 'what?' }];
  assert.equal(scheduler.resolveImplicitSessionId(turn2, 'm'), 'ephemeral_abc');
  assert.equal(scheduler.resolveImplicitSessionId(turn2, 'other'), null);
  // Existing root fingerprint is preserved while Turn 2 pair is also remembered for compaction resilience
  scheduler.rememberImplicitSession(turn2, 'x', 'ephemeral_abc', 'm');
  assert.equal(scheduler.resolveImplicitSessionId(turn2, 'm'), 'ephemeral_abc');
  assert.equal(scheduler.implicitSessions.size, 2);
});

test('Batched invokeClientTool: 3 parallel calls complete in 1 roundtrip, validates names/prefix & MAX_TOOL_CALLS, default TOOL_SHORT_WAIT_MS=25000', async (t) => {
  // Verify default TOOL_SHORT_WAIT_MS is 25000 in loadConfig
  const cfg = loadConfig({
    PUBLIC_URL: 'https://pulse.example.com',
    API_KEY: 'a'.repeat(32),
    OWNER_CODE: 'b'.repeat(32),
    EVENT_KEY: Buffer.alloc(32, 3).toString('base64url'),
  });
  assert.equal(cfg.TOOL_SHORT_WAIT_MS, 25000);

  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 200, TOOL_POLL_WAIT_MS: 300, MAX_TOOL_CALLS: 4 },
  });
  const workerId = { openaiSession: 'w-batch', windowId: 'win-batch' };
  const tools = [
    { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'stat_file', parameters: { type: 'object' } } },
  ];

  const turn1Promise = scheduler.submit({
    sessionId: 'batch-sess-1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Read 3 files in parallel' }],
    tools,
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  const claimed = scheduler.claimWork({ taskId }, workerId);
  assert.match(claimed.instruction, /calls:\s*\[\.\.\.\]/);

  // Unknown tool in batch is rejected before modifying state
  await assert.rejects(
    () =>
      scheduler.invokeClientTool(
        {
          taskId,
          requestId: 'req-bad-tool',
          calls: [
            { name: 'read_file', args: { path: 'a.txt' } },
            { name: 'unknown_tool', args: {} },
          ],
        },
        workerId,
      ),
    (err) => err.status === 400 && /Unknown local tool: unknown_tool/.test(err.message),
  );

  // Batch exceeding MAX_TOOL_CALLS (4) is rejected
  await assert.rejects(
    () =>
      scheduler.invokeClientTool(
        {
          taskId,
          requestId: 'req-too-many',
          calls: [
            { name: 'read_file', args: { path: '1' } },
            { name: 'read_file', args: { path: '2' } },
            { name: 'read_file', args: { path: '3' } },
            { name: 'read_file', args: { path: '4' } },
            { name: 'read_file', args: { path: '5' } },
          ],
        },
        workerId,
      ),
    (err) => err.status === 400 && /Maximum tool calls/.test(err.message),
  );

  // Invoke 3 parallel calls (including one with local_agent__ prefix)
  const batchPromise = scheduler.invokeClientTool(
    {
      taskId,
      requestId: 'req-batch-1',
      calls: [
        { name: 'read_file', args: { path: 'a.txt' } },
        { name: 'local_agent__read_file', args: { path: 'b.txt' } },
        { name: 'stat_file', args: '{"path":"c.txt"}' },
      ],
    },
    workerId,
  );

  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 3);
  assert.deepEqual(
    turn1Res.toolCalls.map((tc) => tc.function.name),
    ['read_file', 'read_file', 'stat_file'],
  );
  assert.deepEqual(
    turn1Res.toolCalls.map((tc) => tc.function.arguments),
    ['{"path":"a.txt"}', '{"path":"b.txt"}', '{"path":"c.txt"}'],
  );
  const callIds = turn1Res.toolCalls.map((tc) => tc.id);

  // Client submits all 3 receipts in one turn (using a different sessionId to verify call_id fallback routing!)
  const turn2Promise = scheduler.submit({
    sessionId: 'different-ephemeral-session',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [
      { role: 'user', content: 'Read 3 files in parallel' },
      { role: 'tool', tool_call_id: callIds[0], content: 'content-a' },
      { role: 'tool', tool_call_id: callIds[1], content: 'content-b' },
      { role: 'tool', tool_call_id: callIds[2], content: 'size=42' },
    ],
  });

  const batchOut = await batchPromise;
  assert.deepEqual(batchOut, {
    state: 'completed',
    callId: callIds[0],
    callIds,
    results: [
      { callId: callIds[0], name: 'read_file', result: 'content-a' },
      { callId: callIds[1], name: 'read_file', result: 'content-b' },
      { callId: callIds[2], name: 'stat_file', result: 'size=42' },
    ],
  });

  // Idempotent retry on duplicate requestId returns cached completed batch immediately
  const idemOut = await scheduler.invokeClientTool(
    {
      taskId,
      requestId: 'req-batch-1',
      calls: [
        { name: 'read_file', args: { path: 'a.txt' } },
        { name: 'local_agent__read_file', args: { path: 'b.txt' } },
        { name: 'stat_file', args: '{"path":"c.txt"}' },
      ],
    },
    workerId,
  );
  assert.deepEqual(idemOut, batchOut);

  scheduler.deliverWork({ taskId, text: 'All 3 files processed.' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'All 3 files processed.');
});

test('Batched invokeClientTool: pending batch idempotency and pollToolResult completion', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 60, TOOL_POLL_WAIT_MS: 300 },
  });
  const workerId = { openaiSession: 'w-batch-slow', windowId: 'win-batch-slow' };
  const tools = [
    { type: 'function', function: { name: 'run_cmd', parameters: { type: 'object' } } },
  ];

  const turn1Promise = scheduler.submit({
    sessionId: 'batch-slow-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Run 2 slow commands' }],
    tools,
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  // Short wait times out -> pending
  const invokeRes = await scheduler.invokeClientTool(
    {
      taskId,
      requestId: 'req-slow-batch',
      calls: [
        { name: 'run_cmd', args: { cmd: 'echo 1' } },
        { name: 'run_cmd', args: { cmd: 'echo 2' } },
      ],
    },
    workerId,
  );
  const turn1Res = await turn1Promise;
  const callIds = turn1Res.toolCalls.map((tc) => tc.id);

  assert.deepEqual(invokeRes, {
    state: 'pending',
    callId: callIds[0],
    callIds,
    completedCount: 0,
    totalCount: 2,
  });

  // Duplicate requestId while pending waits on the same batch (no duplicate tool calls)
  const retryPendingPromise = scheduler.invokeClientTool(
    {
      taskId,
      requestId: 'req-slow-batch',
      calls: [
        { name: 'run_cmd', args: { cmd: 'echo 1' } },
        { name: 'run_cmd', args: { cmd: 'echo 2' } },
      ],
    },
    workerId,
  );

  // Also test pollToolResult using the first callId of the batch
  const pollPromise = scheduler.pollToolResult({ taskId, callId: callIds[0] }, workerId);

  const turn2Promise = scheduler.submit({
    sessionId: 'batch-slow-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [
      { role: 'tool', tool_call_id: callIds[0], content: '1' },
      { role: 'tool', tool_call_id: callIds[1], content: '2' },
    ],
  });

  const [retryOut, pollOut] = await Promise.all([retryPendingPromise, pollPromise]);
  const expected = {
    state: 'completed',
    callId: callIds[0],
    callIds,
    results: [
      { callId: callIds[0], name: 'run_cmd', result: '1' },
      { callId: callIds[1], name: 'run_cmd', result: '2' },
    ],
  };
  assert.deepEqual(retryOut, expected);
  assert.deepEqual(pollOut, expected);

  scheduler.deliverWork({ taskId, text: 'Both commands done.' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'Both commands done.');
});

test('Partial batch receipts (1 of 3 then remaining 2) return 400 without 409 deadlock and complete cleanly', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 300, TOOL_POLL_WAIT_MS: 400 },
  });
  const workerId = { openaiSession: 'w-partial-batch', windowId: 'win-partial-batch' };
  const tools = [
    { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
  ];

  const turn1Promise = scheduler.submit({
    sessionId: 'partial-batch-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Read 3 files' }],
    tools,
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  const batchPromise = scheduler.invokeClientTool(
    {
      taskId,
      requestId: 'req-partial-3',
      calls: [
        { name: 'read_file', args: { path: 'a.txt' } },
        { name: 'read_file', args: { path: 'b.txt' } },
        { name: 'read_file', args: { path: 'c.txt' } },
      ],
    },
    workerId,
  );

  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 3);
  const callIds = turn1Res.toolCalls.map((tc) => tc.id);

  // Request A: client sends only 1 of 3 receipts -> 400 (NOT 409 deadlock), does not attach httpWaiter or kill task
  const acA = new AbortController();
  const partialRes = await scheduler.submit({
    sessionId: 'partial-batch-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    signal: acA.signal,
    messages: [
      { role: 'user', content: 'Read 3 files' },
      { role: 'tool', tool_call_id: callIds[0], content: 'content-a' },
    ],
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.status, 400);
  assert.match(partialRes.error, /Incomplete batch tool receipts/);
  // Disconnecting Request A must not fail the task
  acA.abort();

  // Premature final deliverWork while still waiting_tool must be rejected with 409
  const premature = scheduler.deliverWork({ taskId, text: 'Too early' }, workerId);
  assert.equal(premature.ok, false);
  assert.equal(premature.code, 409);

  // Request B: client sends remaining 2 receipts -> wakes batch and completes cleanly
  const turn2Promise = scheduler.submit({
    sessionId: 'partial-batch-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [
      { role: 'user', content: 'Read 3 files' },
      { role: 'tool', tool_call_id: callIds[0], content: 'content-a' },
      { role: 'tool', tool_call_id: callIds[1], content: 'content-b' },
      { role: 'tool', tool_call_id: callIds[2], content: 'content-c' },
    ],
  });

  const batchOut = await batchPromise;
  assert.deepEqual(batchOut, {
    state: 'completed',
    callId: callIds[0],
    callIds,
    results: [
      { callId: callIds[0], name: 'read_file', result: 'content-a' },
      { callId: callIds[1], name: 'read_file', result: 'content-b' },
      { callId: callIds[2], name: 'read_file', result: 'content-c' },
    ],
  });

  const delivered = scheduler.deliverWork({ taskId, text: 'Done reading all 3.' }, workerId);
  assert.deepEqual(delivered, { delivered: true, nextAction: 'wait_for_work' });

  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.status, 200);
  assert.equal(turn2Res.content, 'Done reading all 3.');
});

test('Headerless Turn 1 with tool-only assistant turn remembers implicit session and hits hot_session on Turn 2', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 300, POLL_WAIT_MS: 2000 },
  });
  const workerId = { openaiSession: 'w-imp-tool', windowId: 'win-imp-tool' };
  const tools = [
    { type: 'function', function: { name: 'lookup_secret', parameters: { type: 'object' } } },
  ];

  // Turn 1: omit sessionId (also verifies resolvedSessionId is populated in telemetry & sessionLabels)
  const turn1Msgs = [{ role: 'user', content: 'Look up secret alpha' }];
  const turn1Promise = scheduler.submit({
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: turn1Msgs,
    tools,
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  const telemetryTask = scheduler.telemetry.getTask(taskId);
  assert.ok(telemetryTask.sessionId && telemetryTask.sessionId.startsWith('ephemeral_'));

  scheduler.claimWork({ taskId, agentName: 'pr_imp_tool', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low' }, workerId);

  const invokePromise = scheduler.invokeClientTool(
    { taskId, requestId: 'req-imp-1', name: 'lookup_secret', args: {} },
    workerId,
  );
  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.content, null);
  assert.equal(turn1Res.sessionId, telemetryTask.sessionId);
  const callId = turn1Res.toolCalls[0].id;

  // Turn 1b: headerless follow-up with tool-only assistant message (content: "") and a different ephemeral sessionId
  const turn1bMsgs = [
    { role: 'user', content: 'Look up secret alpha' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: callId, type: 'function', function: { name: 'lookup_secret', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: callId, content: '{"secret":"ALPHA-42"}' },
  ];
  const turn1bPromise = scheduler.submit({
    sessionId: 'ephemeral_turn1b_different',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: turn1bMsgs,
    tools,
  });
  await invokePromise;
  scheduler.deliverWork({ taskId, text: 'The secret is ALPHA-42.' }, workerId);
  const turn1bRes = await turn1bPromise;
  assert.equal(turn1bRes.ok, true);
  assert.equal(turn1bRes.sessionId, telemetryTask.sessionId);

  // Record implicit session just as chat-api.js / responses-api.js do using result.sessionId
  scheduler.rememberImplicitSession(turn1bMsgs, turn1bRes.content, turn1bRes.sessionId, 'gpt-6.3-astra');

  // Worker parks on hot session standby
  const hotWaitPromise = scheduler.waitForWork(
    { agentName: 'pr_imp_tool', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low', idleCount: 1 },
    workerId,
  );
  const hotStatus = scheduler.getPoolStatus().hotSessions;
  assert.equal(hotStatus.length, 1);
  assert.equal(hotStatus[0].sessionId, telemetryTask.sessionId);

  // Turn 2: headerless follow-up with full history -> resolveImplicitSessionId returns Turn 1's bound sessionId
  const turn2Msgs = [
    ...turn1bMsgs,
    { role: 'assistant', content: 'The secret is ALPHA-42.' },
    { role: 'user', content: 'Repeat the secret' },
  ];
  const resolved = scheduler.resolveImplicitSessionId(turn2Msgs, 'gpt-6.3-astra');
  assert.equal(resolved, telemetryTask.sessionId);

  const turn2Promise = scheduler.submit({
    sessionId: resolved,
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: turn2Msgs,
  });
  const hotWork = await hotWaitPromise;
  assert.equal(hotWork.action, 'execute');
  scheduler.deliverWork({ taskId: hotWork.taskId, text: 'ALPHA-42' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.timings.mode, 'hot_session');
  assert.equal(turn2Res.content, 'ALPHA-42');
});

test('Single-call invokeClientTool strips local_agent__ prefix and rejects unknown tools with 400', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: { TOOL_SHORT_WAIT_MS: 200 },
  });
  const workerId = { openaiSession: 'w-single-resolve', windowId: 'win-single-resolve' };
  const tools = [
    { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } },
  ];

  const turn1Promise = scheduler.submit({
    sessionId: 'single-resolve-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Read a file' }],
    tools,
  });
  await new Promise((r) => setImmediate(r));
  const [{ taskId }] = scheduler.listWork();
  scheduler.claimWork({ taskId }, workerId);

  // Unknown tool rejected with 400 before modifying task state
  await assert.rejects(
    () =>
      scheduler.invokeClientTool(
        { taskId, requestId: 'req-single-bad', name: 'nonexistent_tool', args: {} },
        workerId,
      ),
    (err) => err.status === 400 && /Unknown local tool: nonexistent_tool/.test(err.message),
  );

  // local_agent__ prefix is stripped to the allowlisted name
  const invokePromise = scheduler.invokeClientTool(
    { taskId, requestId: 'req-single-ok', name: 'local_agent__read_file', args: { path: 'x.txt' } },
    workerId,
  );
  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 1);
  assert.equal(turn1Res.toolCalls[0].function.name, 'read_file');

  const callId = turn1Res.toolCalls[0].id;
  const turn2Promise = scheduler.submit({
    sessionId: 'single-resolve-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'tool', tool_call_id: callId, content: 'file-data' }],
  });
  const outcome = await invokePromise;
  assert.equal(outcome.state, 'completed');
  assert.equal(outcome.result, 'file-data');
  scheduler.deliverWork({ taskId, text: 'Read x.txt' }, workerId);
  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'Read x.txt');
});

test('deliverWork with reasoning: true streams milestone deltas without polluting final content', async (t) => {
  const { scheduler, telemetry } = makeScheduler(t);
  const workerId = { openaiSession: 'w-reason', windowId: 'win-reason' };
  const deltas = [];

  // 1. Streaming submit: reasoning partial -> duplicate reasoning partial -> final answer
  const streamPromise = scheduler.submit({
    sessionId: 'reason-stream-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    stream: true,
    onDelta: (chunk) => deltas.push(chunk),
    messages: [{ role: 'user', content: 'Fix config and verify' }],
  });
  await new Promise((r) => setImmediate(r));

  const [{ taskId }] = scheduler.listWork();
  const claimed = scheduler.claimWork({ taskId }, workerId);
  assert.match(claimed.instruction, /reasoning:\s*true/);

  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Checked logs, patching config.', partial: 1, reasoning: true }, workerId),
    { delivered: true, partial: 1, reasoning: true },
  );
  // Idempotent retry of same reasoning partial must be deduplicated
  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Checked logs, patching config.', partial: 1, reasoning: true }, workerId),
    { delivered: true, partial: 1, reasoning: true, duplicate: true },
  );
  assert.ok(telemetry.getTask(taskId).firstChunkAt, 'Reasoning partial should mark firstChunkAt');

  // Final answer must not include reasoning text
  assert.deepEqual(
    scheduler.deliverWork({ taskId, text: 'Done!' }, workerId),
    { delivered: true, nextAction: 'wait_for_work' },
  );

  const streamRes = await streamPromise;
  assert.equal(streamRes.ok, true);
  assert.equal(streamRes.content, 'Done!');
  assert.deepEqual(deltas, [
    { type: 'reasoning', text: 'Checked logs, patching config.' },
    'Done!',
  ]);

  // 2. Non-streaming submit: reasoning partial accepted cleanly without polluting content
  const nonStreamPromise = scheduler.submit({
    sessionId: 'reason-nonstream-sess',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    stream: false,
    messages: [{ role: 'user', content: 'Check status' }],
  });
  await new Promise((r) => setImmediate(r));

  const nonStreamTask = scheduler.listWork().find((i) => i.kind === 'task');
  scheduler.claimWork({ taskId: nonStreamTask.taskId }, workerId);
  assert.deepEqual(
    scheduler.deliverWork(
      { taskId: nonStreamTask.taskId, text: 'Checked logs, patching config.', partial: 1, reasoning: true },
      workerId,
    ),
    { delivered: true, partial: 1, reasoning: true },
  );
  scheduler.deliverWork({ taskId: nonStreamTask.taskId, text: 'Done!' }, workerId);

  const nonStreamRes = await nonStreamPromise;
  assert.equal(nonStreamRes.ok, true);
  assert.equal(nonStreamRes.content, 'Done!');
});

test('New user message on same session immediately supersedes abandoned waiting_tool task instead of deadlocking', async (t) => {
  const { scheduler } = makeScheduler(t, {
    config: {
      SESSION_QUEUE_WAIT_MS: 2000,
      TOOL_SHORT_WAIT_MS: 1000,
      TOOL_POLL_WAIT_MS: 1500,
      WARM_POOL_SIZE: 0,
    },
  });

  const workerId = { 'openai/session': 's-sup-1', windowId: 'w-sup-1', agentName: 'pr_sup_1', executionModel: 'gpt-6.3-astra', reasoningEffort: 'low' };
  const turn1Promise = scheduler.submit({
    sessionId: 'sess-interrupt-1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: 'Run tool' }],
    tools: [{ type: 'function', function: { name: 'run_cmd', parameters: { type: 'object' } } }],
  });
  await new Promise((r) => setImmediate(r));

  const task1 = scheduler.listWork().find((i) => i.kind === 'task');
  assert.ok(task1);
  scheduler.claimWork({ taskId: task1.taskId }, workerId);

  const invokePromise = scheduler.invokeClientTool(
    { taskId: task1.taskId, requestId: 'req-sup-1', name: 'run_cmd', args: { cmd: 'ls' } },
    workerId,
  );

  // Turn 1 returns tool_call to client, leaving task1 in waiting_tool
  const turn1Res = await turn1Promise;
  assert.equal(turn1Res.ok, true);
  assert.equal(turn1Res.toolCalls.length, 1);

  // User interrupts and sends a brand-new message WITHOUT tool_call_output on the same session
  const t0 = Date.now();
  const turn2Promise = scheduler.submit({
    sessionId: 'sess-interrupt-1',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'low',
    messages: [{ role: 'user', content: '[Request interrupted by user] Do something else' }],
  });

  // Old waiting_tool call must abort immediately (well under SESSION_QUEUE_WAIT_MS)
  const invokeRes = await invokePromise;
  assert.equal(invokeRes.state, 'aborted');
  assert.ok(Date.now() - t0 < 500, 'Expected immediate supersede without waiting for session queue timeout');

  await new Promise((r) => setImmediate(r));
  const task2 = scheduler.listWork().find((i) => i.kind === 'task' && i.taskId !== task1.taskId);
  assert.ok(task2, 'Expected new task2 to enqueue immediately');
  scheduler.claimWork({ taskId: task2.taskId }, workerId);
  scheduler.deliverWork({ taskId: task2.taskId, text: 'Recovered!' }, workerId);

  const turn2Res = await turn2Promise;
  assert.equal(turn2Res.ok, true);
  assert.equal(turn2Res.content, 'Recovered!');
});

test('Implicit session self-heals after server restart and survives history compaction', async (t) => {
  const { scheduler } = makeScheduler(t);
  const model = 'gpt-6.3-astra-medium';

  // Simulate server restart: Turn 3 arrives with existing Turn 1 + Turn 2 history,
  // but implicitSessions is empty so Turn 3 misses once and gets a new ephemeral id.
  const turn3Messages = [
    { role: 'user', content: 'Build a 3D grid editor' },
    { role: 'assistant', content: 'Sure, created index.html with 3D grid.' },
    { role: 'user', content: 'Add a guide button' },
    { role: 'assistant', content: 'Added guide button modal.' },
    { role: 'user', content: 'Move tooltip next to controls' },
  ];
  assert.equal(scheduler.resolveImplicitSessionId(turn3Messages, model), null);

  // After Turn 3 completes, scheduler re-learns BOTH root pair and Turn 3 pair.
  scheduler.rememberImplicitSession(
    turn3Messages,
    'Moved tooltip next to the layout controls.',
    'ephemeral_after_restart',
    model,
  );

  // Turn 4 with intact history immediately hits via root pair -> self-healed!
  const turn4Messages = [
    ...turn3Messages,
    { role: 'assistant', content: 'Moved tooltip next to the layout controls.' },
    { role: 'user', content: 'Add default STEP model dropdown' },
  ];
  assert.equal(
    scheduler.resolveImplicitSessionId(turn4Messages, model),
    'ephemeral_after_restart',
  );

  // Turn 4 after client history compaction (Turn 1 replaced by summary, Turn 3 kept)
  // STILL resolves to the same session via the last completed (user, assistant) pair!
  const compactedTurn4 = [
    { role: 'user', content: '[Compacted summary of turns 1-2]' },
    { role: 'assistant', content: 'Understood, continuing from summary.' },
    { role: 'user', content: 'Move tooltip next to controls' },
    { role: 'assistant', content: 'Moved tooltip next to the layout controls.' },
    { role: 'user', content: 'Add default STEP model dropdown' },
  ];
  assert.equal(
    scheduler.resolveImplicitSessionId(compactedTurn4, model),
    'ephemeral_after_restart',
  );
});
