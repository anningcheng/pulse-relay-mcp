import crypto from 'node:crypto';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { parseWarmPoolTargets } from './config.js';
import { resolveModelRoute } from './models.js';
import { createTelemetry } from './telemetry.js';
import { collectTurnImages, extractRichContentAndImages, stripImagesFromMessages } from './media.js';

const DEFAULT_CONFIG = {
  TURN_TIMEOUT_MS: 600_000,
  CLAIM_TIMEOUT_MS: 150_000,
  POLL_WAIT_MS: 35_000,
  TOOL_SHORT_WAIT_MS: 25_000,
  TOOL_POLL_WAIT_MS: 40_000,
  WARM_POOL_SIZE: 1,
  WARM_POOL_MODEL: 'gpt-6.3-astra',
  WARM_POOL_EFFORT: 'low',
  WARM_IDLE_MAX_POLLS: 15,
  WARM_ACTIVE_WINDOW_MS: 600_000,
  WARM_REPLENISH_STAGGER_MS: 800,
  MAX_CONCURRENT_TASKS: 32,
  MAX_TOOL_CALLS: 128,
  SESSION_QUEUE_WAIT_MS: 120_000,
};

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function makeError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeWorkerIdentity(workerIdentity) {
  let openaiSession = null;
  let windowId = null;

  if (Array.isArray(workerIdentity)) {
    [openaiSession, windowId] = workerIdentity;
  } else if (workerIdentity && typeof workerIdentity === 'object') {
    openaiSession = workerIdentity.openaiSession ?? workerIdentity['openai/session'] ?? null;
    windowId = workerIdentity.windowId ?? null;
  }

  if (typeof openaiSession !== 'string' || !openaiSession.trim() || typeof windowId !== 'string' || !windowId.trim()) {
    throw makeError('Missing worker identity (_meta["openai/session"] and _meta.windowId are required)', 400);
  }

  return {
    openaiSession: openaiSession.trim(),
    windowId: windowId.trim(),
    workerHash: sha256(`${openaiSession.trim()}\0${windowId.trim()}`),
  };
}

function normalizeEffort(effort) {
  if (effort == null || effort === '') return null;
  return String(effort).trim().toLowerCase();
}

function matchesModelAndEffort(route, executionModel, reasoningEffort) {
  const execModel = executionModel ? String(executionModel).trim() : '';
  const execEffort = normalizeEffort(reasoningEffort);
  const routeEffort = normalizeEffort(route.reasoningEffort);

  if (route.preferredModel === 'auto') {
    if (routeEffort && execEffort && routeEffort !== execEffort) {
      return false;
    }
    return true;
  }

  if (!execModel) return false;
  if (execModel !== route.preferredModel && execModel !== route.canonicalId) {
    return false;
  }

  if (routeEffort && execEffort && routeEffort !== execEffort) {
    return false;
  }
  if (routeEffort && !execEffort) {
    return false;
  }

  return true;
}

function countTokensSafe(text) {
  if (!text) return 0;
  try {
    return encode(String(text)).length;
  } catch {
    return Math.ceil(String(text).length / 4);
  }
}

function serializeMessageForTokens(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const parts = [];
  if (msg.role) parts.push(String(msg.role));
  if (typeof msg.content === 'string') {
    parts.push(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block.text === 'string') parts.push(block.text);
      else if (block) parts.push(JSON.stringify(block));
    }
  } else if (msg.content != null) {
    parts.push(JSON.stringify(msg.content));
  }
  if (msg.tool_calls) parts.push(JSON.stringify(msg.tool_calls));
  if (msg.tool_call_id) parts.push(String(msg.tool_call_id));
  return parts.join('\n');
}

function estimatePromptTokens(messages, tools) {
  let total = 0;
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      total += countTokensSafe(serializeMessageForTokens(msg)) + 4;
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    total += countTokensSafe(JSON.stringify(tools));
  }
  return total;
}

function estimateCompletionTokens(content, toolCalls) {
  let total = 0;
  if (content) total += countTokensSafe(content);
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    for (const tc of toolCalls) {
      total += countTokensSafe(tc?.function?.name || '');
      total += countTokensSafe(tc?.function?.arguments || '');
      total += 4;
    }
  }
  return total;
}

function buildInstruction(task) {
  if (Array.isArray(task.tools) && task.tools.length > 0) {
    const toolNames = [...(getAllowedToolNames(task.tools) || [])];
    const toolListHint = toolNames.length > 0 ? ` (${toolNames.slice(0, 12).join(', ')}${toolNames.length > 12 ? ', ...' : ''})` : '';
    return `IMPORTANT: You DO have local workspace/file/shell access through invoke_client_tool using the client-provided localTools${toolListHint}. NEVER claim you lack tools to read or edit local files—always use invoke_client_tool directly. Complete the user request autonomously end-to-end: when the user asks to read, inspect, fix, configure, or implement something, directly call invoke_client_tool (batch independent read/edit calls in a single invoke_client_tool({ taskId, requestId, calls: [...] }) for speed; if state is "pending", call poll_tool_result) instead of asking the user to paste files or stopping at text advice (the local client enforces its own permissions). Only stop early if genuinely blocked by missing info or a user-only step. On multi-step or long tasks only, you may send 1-2 brief milestone updates via deliver_work({ taskId, text, partial, reasoning: true }) (never for short answers). Stream optional chunks with deliver_work(partial) and finish with deliver_work without partial.`;
  }
  return 'Complete the user request. On multi-step or long tasks only, you may send 1-2 brief milestone updates via deliver_work({ taskId, text, partial, reasoning: true }) (never for short answers). Stream optional chunks with deliver_work(partial) and finish with deliver_work without partial.';
}

function getAllowedToolNames(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const names = new Set();
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const name = tool.function?.name ?? tool.name;
    if (typeof name === 'string' && name.trim()) {
      names.add(name.trim());
    }
  }
  return names.size > 0 ? names : null;
}

function resolveToolName(rawName, allowedNames) {
  const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
  if (!trimmed) {
    throw makeError('Tool name is required', 400);
  }
  if (!allowedNames) return trimmed;
  if (allowedNames.has(trimmed)) return trimmed;
  if (trimmed.startsWith('local_agent__')) {
    const stripped = trimmed.slice('local_agent__'.length);
    if (allowedNames.has(stripped)) return stripped;
  }
  throw makeError(`Unknown local tool: ${trimmed}`, 400);
}

function extractPromptPreview(messages, maxLen = 160) {
  if (!Array.isArray(messages)) return null;
  const textOfMsg = (m) => {
    let c = m?.content;
    if (Array.isArray(c)) {
      c = c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join(' ');
    }
    if (typeof c !== 'string') return '';
    return c.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\s+/g, ' ').trim();
  };
  let text = '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      text = textOfMsg(messages[i]);
      if (text) break;
    }
  }
  if (!text) {
    for (const m of messages) {
      text = textOfMsg(m);
      if (text) break;
    }
  }
  return text ? text.slice(0, maxLen) : null;
}

function extractToolReceipts(messages) {
  if (!Array.isArray(messages)) return new Map();
  const receipts = new Map();
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      let content = '';
      let images = Array.isArray(msg.images) ? [...msg.images] : [];
      if (typeof msg.content === 'string') {
        content = msg.content;
      } else if (Array.isArray(msg.content)) {
        const extracted = extractRichContentAndImages(msg.content);
        content = extracted.text;
        if (extracted.images.length > 0) {
          images = images.concat(extracted.images);
        }
      } else if (msg.content != null) {
        content = JSON.stringify(msg.content);
      }
      receipts.set(msg.tool_call_id, { text: content, images });
    }
  }
  return receipts;
}

export class PulseScheduler {
  constructor({ db, webhooks, telemetry, config } = {}) {
    this.db = db ?? null;
    this.webhooks = webhooks ?? null;
    this.telemetry = telemetry ?? createTelemetry();
    this.config = { ...DEFAULT_CONFIG, ...(config ?? {}) };

    /** @type {Map<string, any>} */
    this.tasks = new Map();
    /** @type {string[]} */
    this.pendingQueue = [];
    /** @type {Map<string, { activeTaskId: string | null, waiters: Array<any> }>} */
    this.sessionQueues = new Map();
    /** @type {Map<string, any>} sessionHash -> standby waiter */
    this.hotSessionWaiters = new Map();
    /** @type {Array<any>} FIFO list of unbound warm-standby waiters */
    this.warmPoolWaiters = [];
    /** @type {Map<string, any>} newAgentName -> pending replenish entry */
    this.pendingReplenishes = new Map();

    this.lastUserActivityAt = Date.now();
    /** @type {Map<string, string>} implicit (model,firstUser,firstAssistant) fingerprint -> sessionId */
    this.implicitSessions = new Map();
    this._closed = false;
    this.warmPoolTargets = this.#resolveWarmPoolTargets();

    this.#prepareStatements();
  }

  #resolveWarmPoolTargets() {
    if (Array.isArray(this.config.warmPoolTargets)) {
      return this.config.warmPoolTargets
        .filter((slot) => slot && Number(slot.count) > 0)
        .map((slot) => ({
          model: String(slot.model),
          effort: normalizeEffort(slot.effort),
          count: Number(slot.count),
        }));
    }
    if (typeof this.config.WARM_POOL_TARGETS === 'string' && this.config.WARM_POOL_TARGETS.trim()) {
      return parseWarmPoolTargets(this.config.WARM_POOL_TARGETS).map((slot) => ({
        model: slot.model,
        effort: normalizeEffort(slot.effort),
        count: slot.count,
      }));
    }
    const legacySize = Number(this.config.WARM_POOL_SIZE) || 0;
    if (legacySize > 0) {
      const route = resolveModelRoute(this.config.WARM_POOL_MODEL, this.config.WARM_POOL_EFFORT);
      return [
        {
          model: route ? route.preferredModel : this.config.WARM_POOL_MODEL,
          effort: route ? normalizeEffort(route.reasoningEffort) : normalizeEffort(this.config.WARM_POOL_EFFORT),
          count: legacySize,
        },
      ];
    }
    return [];
  }

  #totalWarmPoolTarget() {
    return this.warmPoolTargets.reduce((sum, slot) => sum + slot.count, 0);
  }

  #defaultWarmSlot() {
    if (this.warmPoolTargets.length > 0) {
      return this.warmPoolTargets[0];
    }
    return {
      model: this.config.WARM_POOL_MODEL,
      effort: normalizeEffort(this.config.WARM_POOL_EFFORT),
      count: Math.max(Number(this.config.WARM_POOL_SIZE) || 0, 1),
    };
  }

  #hasPendingUserTasks() {
    for (const task of this.tasks.values()) {
      if (task.status === 'pending') {
        return true;
      }
    }
    return false;
  }

  #countSlotCurrent(slot) {
    const slotEffort = normalizeEffort(slot.effort);
    let ready = 0;
    for (const w of this.warmPoolWaiters) {
      if (!w.settled && w.executionModel === slot.model && normalizeEffort(w.reasoningEffort) === slotEffort) {
        ready += 1;
      }
    }
    let pending = 0;
    for (const req of this.pendingReplenishes.values()) {
      if (req.preferredModel === slot.model && normalizeEffort(req.reasoningEffort) === slotEffort) {
        pending += 1;
      }
    }
    return { ready, pending };
  }

  #prepareStatements() {
    if (!this.db) {
      this._stmts = null;
      return;
    }
    this._stmts = {
      findByWorkerHash: this.db.prepare(
        'SELECT worker_hash, session_hash, agent_name, model_id, reasoning_effort, updated_at FROM relay_worker_bindings WHERE worker_hash = ?',
      ),
      findBySessionAndModel: this.db.prepare(
        'SELECT worker_hash, session_hash, agent_name, model_id, reasoning_effort, updated_at FROM relay_worker_bindings WHERE session_hash = ? AND model_id = ? ORDER BY updated_at DESC LIMIT 1',
      ),
      findBySession: this.db.prepare(
        'SELECT worker_hash, session_hash, agent_name, model_id, reasoning_effort, updated_at FROM relay_worker_bindings WHERE session_hash = ? ORDER BY updated_at DESC LIMIT 1',
      ),
      deleteConflicting: this.db.prepare(
        'DELETE FROM relay_worker_bindings WHERE worker_hash = ? OR agent_name = ?',
      ),
      insertBinding: this.db.prepare(
        'INSERT INTO relay_worker_bindings (worker_hash, session_hash, agent_name, model_id, reasoning_effort, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ),
      listRecentBindings: this.db.prepare(
        'SELECT agent_name, model_id, reasoning_effort, updated_at FROM relay_worker_bindings ORDER BY updated_at DESC LIMIT 20',
      ),
    };
  }

  #upsertWorkerBinding({ workerHash, sessionHash, agentName, modelId, reasoningEffort }) {
    if (!this._stmts) return;
    const resolvedAgentName =
      typeof agentName === 'string' && agentName.trim()
        ? agentName.trim()
        : `pr_w_${workerHash.slice(0, 12)}`;
    const now = Date.now();
    this._stmts.deleteConflicting.run(workerHash, resolvedAgentName);
    this._stmts.insertBinding.run(
      workerHash,
      sessionHash,
      resolvedAgentName,
      String(modelId || 'auto'),
      reasoningEffort ? String(reasoningEffort) : null,
      now,
    );
  }

  #findBindingByWorker(workerHash) {
    if (!this._stmts) return null;
    return this._stmts.findByWorkerHash.get(workerHash) ?? null;
  }

  #findBindingBySession(sessionHash, modelId) {
    if (!this._stmts) return null;
    if (modelId) {
      const exact = this._stmts.findBySessionAndModel.get(sessionHash, modelId);
      if (exact) return exact;
    }
    return this._stmts.findBySession.get(sessionHash) ?? null;
  }

  #getOrCreateSessionSlot(sessionKey) {
    let slot = this.sessionQueues.get(sessionKey);
    if (!slot) {
      slot = { activeTaskId: null, waiters: [] };
      this.sessionQueues.set(sessionKey, slot);
    }
    return slot;
  }

  #releaseSessionSlot(sessionKey, taskId) {
    const slot = this.sessionQueues.get(sessionKey);
    if (!slot) return;
    if (slot.activeTaskId === taskId || taskId === 'reserved') {
      slot.activeTaskId = null;
    }
    while (slot.activeTaskId === null && slot.waiters.length > 0) {
      const next = slot.waiters.shift();
      if (next && !next.settled) {
        next.settled = true;
        slot.activeTaskId = 'reserved';
        clearTimeout(next.timer);
        next.abortCleanup?.();
        next.resolve({ ok: true });
        return;
      }
    }
    if (slot.activeTaskId === null && slot.waiters.length === 0) {
      this.sessionQueues.delete(sessionKey);
    }
  }

  #acquireSessionSlot(sessionKey, signal) {
    const slot = this.#getOrCreateSessionSlot(sessionKey);
    if (slot.activeTaskId === null) {
      slot.activeTaskId = 'reserved';
      return Promise.resolve({ ok: true });
    }

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        resolve,
        timer: null,
        abortCleanup: null,
      };

      const finish = (result) => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.abortCleanup?.();
        const idx = slot.waiters.indexOf(waiter);
        if (idx >= 0) slot.waiters.splice(idx, 1);
        if (slot.activeTaskId === null && slot.waiters.length === 0) {
          this.sessionQueues.delete(sessionKey);
        }
        resolve(result);
      };

      waiter.timer = setTimeout(() => {
        finish({
          ok: false,
          status: 503,
          error: 'Timed out waiting for active session request to complete',
        });
      }, this.config.SESSION_QUEUE_WAIT_MS);

      if (signal) {
        if (signal.aborted) {
          finish({ ok: false, status: 499, error: 'Request aborted while queued' });
          return;
        }
        const onAbort = () => finish({ ok: false, status: 499, error: 'Request aborted while queued' });
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      slot.waiters.push(waiter);
    });
  }

  #activeTaskCount() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === 'pending' || task.status === 'claimed' || task.status === 'waiting_tool') {
        count += 1;
      }
    }
    return count;
  }

  #clearTaskTimers(task) {
    if (task.claimTimer) {
      clearTimeout(task.claimTimer);
      task.claimTimer = null;
    }
    if (task.turnTimer) {
      clearTimeout(task.turnTimer);
      task.turnTimer = null;
    }
  }

  #armTurnTimeout(task, overrideMs = null) {
    if (task.turnTimer) {
      clearTimeout(task.turnTimer);
    }
    const timeoutMs = Number.isInteger(overrideMs) && overrideMs > 0
      ? overrideMs
      : this.config.TURN_TIMEOUT_MS;
    task.turnTimer = setTimeout(() => {
      this.#failTask(task, 504, 'Worker turn timed out', 'timeout');
    }, timeoutMs);
    task.turnTimer.unref?.();
  }

  #removeFromPendingQueue(taskId) {
    const idx = this.pendingQueue.indexOf(taskId);
    if (idx >= 0) {
      this.pendingQueue.splice(idx, 1);
    }
  }

  #failTask(task, status, errorMessage, telemetryStatus = 'failed') {
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'aborted') {
      return;
    }
    task.status = telemetryStatus === 'aborted' ? 'aborted' : 'failed';
    this.#removeFromPendingQueue(task.taskId);
    this.#clearTaskTimers(task);
    task.webhookAbort?.abort();

    // Wake any pending tool waiters so workers aren't stuck waiting forever
    const touchedBatches = new Set();
    for (const callRecord of task.toolCallsById.values()) {
      if (callRecord.state === 'pending') {
        callRecord.state = 'aborted';
        callRecord.error = errorMessage;
        for (const w of callRecord.waiters.splice(0)) {
          w.finish();
        }
        if (callRecord.batch) {
          touchedBatches.add(callRecord.batch);
        }
      }
    }
    for (const batch of touchedBatches) {
      this.#wakeBatchWaitersIfDone(batch);
    }

    this.telemetry.mark(task.taskId, 'completedAt', {
      status: telemetryStatus,
      error: errorMessage,
    });

    if (!this._closed && !this.#hasPendingUserTasks()) {
      this.#maybeReplenishWarmPool(task.route);
    }

    const httpWaiter = task.httpWaiter;
    task.httpWaiter = null;
    if (httpWaiter) {
      httpWaiter.abortCleanup?.();
      httpWaiter.resolve({
        ok: false,
        status,
        error: errorMessage,
        content: null,
        toolCalls: null,
        usage: null,
        timings: this.telemetry.getTask(task.taskId),
        taskId: task.taskId,
        sessionId: task.sessionId,
      });
    }

    this.#releaseSessionSlot(task.sessionKey, task.taskId);
    this.#scheduleTaskCleanup(task.taskId);
  }

  #scheduleTaskCleanup(taskId) {
    const timer = setTimeout(() => {
      this.tasks.delete(taskId);
    }, 60_000);
    timer.unref?.();
  }

  #assignTaskToWorker(task, { workerHash, agentName, executionModel, reasoningEffort, mode }) {
    this.#removeFromPendingQueue(task.taskId);
    if (task.claimTimer) {
      clearTimeout(task.claimTimer);
      task.claimTimer = null;
    }
    task.webhookAbort?.abort();

    task.status = 'claimed';
    task.mode = mode;
    task.workerHash = workerHash;
    task.agentName = agentName || task.suggestedAgentName || task.suggestedNewAgentName || `pr_${workerHash.slice(0, 8)}`;
    task.executionModel = executionModel || task.route.preferredModel;
    task.executionEffort = normalizeEffort(reasoningEffort) ?? task.route.reasoningEffort;

    this.#upsertWorkerBinding({
      workerHash,
      sessionHash: task.sessionHash,
      agentName: task.agentName,
      modelId: task.route.canonicalId,
      reasoningEffort: task.route.reasoningEffort,
    });

    this.#armTurnTimeout(task);

    this.telemetry.mark(task.taskId, 'claimedAt', {
      mode,
      status: 'claimed',
      agentName: task.agentName,
    });

    const turnImages = collectTurnImages(task.messages);
    return {
      action: 'execute',
      taskId: task.taskId,
      messages: stripImagesFromMessages(task.messages),
      localTools: task.tools,
      toolChoice: task.toolChoice,
      stream: task.stream,
      instruction: buildInstruction(task),
      ...(turnImages.length > 0 ? { _mcpImages: turnImages } : {}),
    };
  }

  #hasWebhookSubscriptions() {
    if (!this.webhooks?.emitPulseReady) return false;
    if (typeof this.webhooks.listSubscriptions === 'function') {
      const subs = this.webhooks.listSubscriptions();
      return Array.isArray(subs) && subs.length > 0;
    }
    return true;
  }

  #replenishTtlMs() {
    const configured = Number(this.config.REPLENISH_TTL_MS);
    if (Number.isFinite(configured) && configured > 0) {
      return configured;
    }
    return Math.max(120_000, Number(this.config.CLAIM_TIMEOUT_MS) || 0);
  }

  #clearPendingReplenish(name) {
    const req = this.pendingReplenishes.get(name);
    if (!req) return false;
    if (req.timer) {
      clearTimeout(req.timer);
      req.timer = null;
    }
    if (req.staggerTimer) {
      clearTimeout(req.staggerTimer);
      req.staggerTimer = null;
    }
    req.abortController?.abort();
    this.pendingReplenishes.delete(name);
    return true;
  }

  #pruneExpiredReplenishRequests() {
    const now = Date.now();
    const ttl = this.#replenishTtlMs();
    for (const [name, req] of this.pendingReplenishes.entries()) {
      if (now - req.requestedAt > ttl) {
        this.#clearPendingReplenish(name);
      }
    }
  }

  #dispatchWarmReplenish({ preferredModel, reasoningEffort, poolTarget, agentName = null, delayMs = 0 }) {
    const newAgentName =
      typeof agentName === 'string' && agentName.trim()
        ? agentName.trim()
        : `pr_warm_${crypto.randomBytes(6).toString('hex')}`;
    this.#clearPendingReplenish(newAgentName);
    const taskId = crypto.randomUUID();
    const requestedAt = Date.now();
    const abortController = new AbortController();
    const ttl = this.#replenishTtlMs();

    const entry = {
      kind: 'replenish_warm',
      taskId,
      newAgentName,
      model: preferredModel,
      effort: reasoningEffort ?? null,
      preferredModel,
      reasoningEffort: reasoningEffort ?? null,
      poolTarget,
      requestedAt,
      createdAt: requestedAt,
      abortController,
      timer: null,
      staggerTimer: null,
    };

    entry.timer = setTimeout(() => {
      const current = this.pendingReplenishes.get(newAgentName);
      if (current === entry) {
        if (current.staggerTimer) {
          clearTimeout(current.staggerTimer);
          current.staggerTimer = null;
        }
        current.abortController?.abort();
        this.pendingReplenishes.delete(newAgentName);
      }
    }, ttl);
    entry.timer.unref?.();

    this.pendingReplenishes.set(newAgentName, entry);

    const emitNow = () => {
      if (this._closed || abortController.signal.aborted) return;
      if (this.webhooks?.emitPulseReady) {
        Promise.resolve(
          this.webhooks.emitPulseReady(
            {
              kind: 'replenish_warm',
              taskId: entry.taskId,
              agentName: null,
              newAgentName: entry.newAgentName,
              preferredModel: entry.preferredModel,
              reasoningEffort: entry.reasoningEffort,
              poolTarget: entry.poolTarget,
            },
            abortController.signal,
          ),
        ).catch(() => {});
      }
    };

    const safeDelay = Math.max(0, Number(delayMs) || 0);
    if (safeDelay > 0) {
      entry.staggerTimer = setTimeout(() => {
        entry.staggerTimer = null;
        emitNow();
      }, safeDelay);
      entry.staggerTimer.unref?.();
    } else {
      emitNow();
    }

    return entry;
  }

  #maybeReplenishWarmPool(targetRoute = null) {
    if (this._closed) return;
    const totalTarget = this.#totalWarmPoolTarget();
    if (totalTarget <= 0 || this.warmPoolTargets.length === 0) return;

    if (!this.#hasWebhookSubscriptions()) return;

    // Rule 1 (Real-task priority): never let background warm replenishes compete with pending cold-start user tasks
    if (this.#hasPendingUserTasks()) return;

    const now = Date.now();
    if (now - this.lastUserActivityAt > this.config.WARM_ACTIVE_WINDOW_MS) {
      return;
    }

    this.#pruneExpiredReplenishRequests();

    // Rule 2 (Slot-targeted replenishment)
    let candidateSlots;
    if (targetRoute) {
      if (targetRoute.preferredModel === 'auto') {
        const routeEffort = normalizeEffort(targetRoute.reasoningEffort);
        candidateSlots = this.warmPoolTargets.filter(
          (slot) => !routeEffort || normalizeEffort(slot.effort) === routeEffort,
        );
      } else {
        candidateSlots = this.warmPoolTargets.filter((slot) =>
          matchesModelAndEffort(targetRoute, slot.model, slot.effort),
        );
      }
    } else {
      candidateSlots = this.warmPoolTargets;
    }

    if (candidateSlots.length === 0) return;

    const staggerMs = Math.max(0, Number(this.config.WARM_REPLENISH_STAGGER_MS ?? 800) || 0);
    let dispatchIndex = 0;

    for (const slot of candidateSlots) {
      const { ready, pending } = this.#countSlotCurrent(slot);
      const missing = slot.count - (ready + pending);
      if (missing <= 0) continue;

      for (let i = 0; i < missing; i += 1) {
        this.#dispatchWarmReplenish({
          preferredModel: slot.model,
          reasoningEffort: slot.effort,
          poolTarget: totalTarget,
          delayMs: dispatchIndex * staggerMs,
        });
        dispatchIndex += 1;
      }
    }
  }

  triggerWarmReplenish(overrides = {}) {
    if (this._closed) {
      return { ok: false, error: 'Scheduler is shutting down' };
    }
    if (!this.#hasWebhookSubscriptions()) {
      return { ok: false, error: 'No active webhook subscriptions' };
    }

    this.lastUserActivityAt = Date.now();
    this.#pruneExpiredReplenishRequests();

    if (overrides?.fill === true) {
      const totalTarget = this.#totalWarmPoolTarget();
      const staggerMs = Math.max(0, Number(this.config.WARM_REPLENISH_STAGGER_MS ?? 800) || 0);
      const requested = [];
      let dispatchIndex = 0;

      for (const slot of this.warmPoolTargets) {
        const { ready, pending } = this.#countSlotCurrent(slot);
        const missing = Math.max(0, slot.count - (ready + pending));
        for (let i = 0; i < missing; i += 1) {
          const entry = this.#dispatchWarmReplenish({
            preferredModel: slot.model,
            reasoningEffort: slot.effort,
            poolTarget: totalTarget,
            delayMs: dispatchIndex * staggerMs,
          });
          dispatchIndex += 1;
          requested.push({
            agentName: entry.newAgentName,
            model: entry.model,
            effort: entry.effort,
          });
        }
      }

      return {
        ok: true,
        requested,
        count: requested.length,
      };
    }

    const defaultSlot = this.#defaultWarmSlot();
    const hasModelOverride = overrides?.model !== undefined || overrides?.preferredModel !== undefined;
    const rawModel = overrides?.model ?? overrides?.preferredModel ?? defaultSlot.model;
    const rawEffort =
      overrides?.effort !== undefined
        ? overrides.effort
        : overrides?.reasoningEffort !== undefined
          ? overrides.reasoningEffort
          : hasModelOverride
            ? null
            : defaultSlot.effort;

    const route = resolveModelRoute(rawModel, rawEffort);
    if (!route) {
      return {
        ok: false,
        error: `Unsupported model or reasoning effort: ${rawModel}${rawEffort ? ` (${rawEffort})` : ''}`,
      };
    }

    const poolTarget = Math.max(this.#totalWarmPoolTarget(), 1);
    const entry = this.#dispatchWarmReplenish({
      preferredModel: route.preferredModel,
      reasoningEffort: route.reasoningEffort,
      poolTarget,
      agentName: overrides?.agentName ?? null,
    });

    return {
      ok: true,
      agentName: entry.newAgentName,
      model: entry.model,
      effort: entry.effort,
    };
  }

  #attachHttpWaiter(task, { onDelta, signal }) {
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        onDelta: typeof onDelta === 'function' ? onDelta : null,
        abortCleanup: null,
      };

      if (signal) {
        if (signal.aborted) {
          this.#failTask(task, 499, 'Client disconnected', 'aborted');
          resolve({
            ok: false,
            status: 499,
            error: 'Client disconnected',
            content: null,
            toolCalls: null,
            usage: null,
            timings: this.telemetry.getTask(task.taskId),
            taskId: task.taskId,
          });
          return;
        }
        const onAbort = () => {
          this.#failTask(task, 499, 'Client disconnected', 'aborted');
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      task.httpWaiter = waiter;
    });
  }

  async submit({
    sessionId,
    model,
    reasoningEffort = null,
    messages = [],
    tools = null,
    toolChoice = null,
    stream = false,
    onDelta = null,
    signal = null,
  } = {}) {
    if (this._closed) {
      return { ok: false, status: 503, error: 'Scheduler is shutting down', content: null, toolCalls: null, usage: null, timings: null, taskId: null };
    }

    const route = resolveModelRoute(model, reasoningEffort);
    if (!route) {
      return {
        ok: false,
        status: 400,
        error: `Unsupported model or reasoning effort: ${model}${reasoningEffort ? ` (${reasoningEffort})` : ''}`,
        content: null,
        toolCalls: null,
        usage: null,
        timings: null,
        taskId: null,
      };
    }

    this.lastUserActivityAt = Date.now();
    const resolvedSessionId = sessionId ? String(sessionId) : `ephemeral_${crypto.randomUUID()}`;
    const sessionKey = `${resolvedSessionId}\0${route.canonicalId}`;
    const sessionHash = sha256(sessionKey);

    // Check if this request carries tool receipt(s) for an active waiting_tool task
    // First try the exact session slot; if not found (e.g. reverse proxy stripped underscore `session_id`
    // header so each turn got a different ephemeral sessionId), fall back to scanning active waiting_tool
    // tasks by globally unique pending tool call_id on a compatible model route.
    const receipts = extractToolReceipts(messages);
    if (receipts.size > 0) {
      const findMatchingRecords = (candidate) => {
        if (!candidate || candidate.status !== 'waiting_tool' || candidate.toolCallsById.size === 0) {
          return null;
        }
        const matched = [];
        for (const [callId, callRecord] of candidate.toolCallsById.entries()) {
          if (callRecord.state === 'pending' && receipts.has(callId)) {
            matched.push([callId, callRecord]);
          }
        }
        return matched.length > 0 ? matched : null;
      };

      let matchedTask = null;
      let matchingRecords = null;

      const existingSlot = this.sessionQueues.get(sessionKey);
      if (existingSlot?.activeTaskId) {
        const slotTask = this.tasks.get(existingSlot.activeTaskId);
        const slotMatches = findMatchingRecords(slotTask);
        if (slotMatches) {
          matchedTask = slotTask;
          matchingRecords = slotMatches;
        }
      }

      if (!matchedTask) {
        for (const candidate of this.tasks.values()) {
          if (candidate.status !== 'waiting_tool' || candidate.toolCallsById.size === 0) continue;
          if (candidate.route.canonicalId !== route.canonicalId && route.preferredModel !== 'auto') continue;
          const fallbackMatches = findMatchingRecords(candidate);
          if (fallbackMatches) {
            matchedTask = candidate;
            matchingRecords = fallbackMatches;
            break;
          }
        }
      }

      if (matchedTask && matchingRecords) {
        if (matchedTask.httpWaiter) {
          return {
            ok: false,
            status: 409,
            error: 'A follow-up request is already attached to this active task',
            content: null,
            toolCalls: null,
            usage: null,
            timings: this.telemetry.getTask(matchedTask.taskId),
            taskId: matchedTask.taskId,
            sessionId: matchedTask.sessionId,
          };
        }

        const touchedBatches = new Set();
        for (const [callId, callRecord] of matchingRecords) {
          const receipt = receipts.get(callId);
          callRecord.state = 'completed';
          callRecord.result = typeof receipt === 'object' && receipt !== null ? receipt.text : receipt;
          callRecord.images = typeof receipt === 'object' && receipt !== null && Array.isArray(receipt.images)
            ? receipt.images
            : [];
          for (const w of callRecord.waiters.splice(0)) {
            w.finish();
          }
          if (callRecord.batch) {
            touchedBatches.add(callRecord.batch);
          }
        }
        for (const batch of touchedBatches) {
          this.#wakeBatchWaitersIfDone(batch);
        }

        const stillPendingTools = [...matchedTask.toolCallsById.values()].some((c) => c.state === 'pending');
        if (stillPendingTools) {
          this.#armTurnTimeout(matchedTask);
          const remainingIds = [...matchedTask.toolCallsById.values()]
            .filter((c) => c.state === 'pending')
            .map((c) => c.callId);
          return {
            ok: false,
            status: 400,
            error: `Incomplete batch tool receipts; still waiting for: ${remainingIds.join(', ')}`,
            content: null,
            toolCalls: null,
            usage: null,
            timings: this.telemetry.getTask(matchedTask.taskId),
            taskId: matchedTask.taskId,
            sessionId: matchedTask.sessionId,
          };
        }

        matchedTask.messages = messages;
        matchedTask.tools = tools ?? matchedTask.tools;
        matchedTask.toolChoice = toolChoice ?? matchedTask.toolChoice;
        matchedTask.stream = Boolean(stream);
        matchedTask.accumulatedText = '';
        matchedTask.seenPartials.clear();
        matchedTask.status = 'claimed';
        this.#armTurnTimeout(matchedTask);
        return this.#attachHttpWaiter(matchedTask, { onDelta, signal });
      }
    }

    // If the same session has an abandoned waiting_tool task and this request is a fresh user
    // turn (not carrying its tool receipt), abort the stale waiting_tool task immediately so
    // the user's new message doesn't deadlock behind SESSION_QUEUE_WAIT_MS.
    const existingSlot = this.sessionQueues.get(sessionKey);
    if (existingSlot?.activeTaskId && existingSlot.activeTaskId !== 'reserved') {
      const existingTask = this.tasks.get(existingSlot.activeTaskId);
      if (existingTask && existingTask.status === 'waiting_tool') {
        this.#failTask(
          existingTask,
          499,
          'Superseded by a new user message on the same session',
          'aborted',
        );
      }
    }

    // Queue if another request is active on the same (sessionId, canonicalId)
    const slotResult = await this.#acquireSessionSlot(sessionKey, signal);
    if (!slotResult.ok) {
      return {
        ok: false,
        status: slotResult.status,
        error: slotResult.error,
        content: null,
        toolCalls: null,
        usage: null,
        timings: null,
        taskId: null,
      };
    }

    if (this._closed) {
      this.#releaseSessionSlot(sessionKey, 'reserved');
      return {
        ok: false,
        status: 503,
        error: 'Scheduler is shutting down',
        content: null,
        toolCalls: null,
        usage: null,
        timings: null,
        taskId: null,
      };
    }

    if (this.#activeTaskCount() >= this.config.MAX_CONCURRENT_TASKS) {
      this.#releaseSessionSlot(sessionKey, 'reserved');
      return {
        ok: false,
        status: 429,
        error: `Maximum concurrent tasks (${this.config.MAX_CONCURRENT_TASKS}) reached`,
        content: null,
        toolCalls: null,
        usage: null,
        timings: null,
        taskId: null,
      };
    }

    const taskId = `tsk_${crypto.randomBytes(12).toString('hex')}`;
    const slot = this.#getOrCreateSessionSlot(sessionKey);
    slot.activeTaskId = taskId;

    const existingBinding = this.#findBindingBySession(sessionHash, route.canonicalId);
    const task = {
      taskId,
      sessionId: resolvedSessionId,
      sessionKey,
      sessionHash,
      route,
      messages,
      promptPreview: extractPromptPreview(messages),
      tools: Array.isArray(tools) ? tools : null,
      toolChoice: toolChoice ?? null,
      stream: Boolean(stream),
      status: 'pending',
      mode: 'cold_webhook',
      createdAt: Date.now(),
      workerHash: null,
      agentName: null,
      executionModel: null,
      executionEffort: null,
      suggestedAgentName: existingBinding?.agent_name ?? null,
      suggestedNewAgentName: existingBinding ? null : `pr_${crypto.randomBytes(6).toString('hex')}`,
      webhookAbort: null,
      claimTimer: null,
      turnTimer: null,
      httpWaiter: null,
      accumulatedText: '',
      liveToolCompletionTokens: 0,
      seenPartials: new Set(),
      toolCallsCount: 0,
      toolRequestsByRequestId: new Map(),
      toolCallsById: new Map(),
    };

    this.tasks.set(taskId, task);
    if (!this.sessionLabels) this.sessionLabels = new Map();
    this.sessionLabels.set(sessionHash, resolvedSessionId);
    if (this.sessionLabels.size > 500) {
      const oldestKey = this.sessionLabels.keys().next().value;
      if (oldestKey !== undefined) this.sessionLabels.delete(oldestKey);
    }
    const initialPromptTokens = estimatePromptTokens(messages, task.tools);
    this.telemetry.startTask({
      taskId,
      sessionId: resolvedSessionId,
      promptPreview: task.promptPreview,
      model: route.canonicalId,
      effort: route.reasoningEffort,
      mode: 'cold_webhook',
      status: 'pending',
      promptTokens: initialPromptTokens,
      completionTokens: 0,
    });

    const responsePromise = this.#attachHttpWaiter(task, { onDelta, signal });

    // If signal was already aborted, #attachHttpWaiter already failed the task
    if (task.status !== 'pending') {
      return responsePromise;
    }

    // 1. Try hot session standby worker bound to this session
    const hotWaiter = this.hotSessionWaiters.get(sessionHash);
    if (hotWaiter && !hotWaiter.settled && matchesModelAndEffort(route, hotWaiter.executionModel, hotWaiter.reasoningEffort)) {
      this.hotSessionWaiters.delete(sessionHash);
      this.telemetry.mark(taskId, 'dispatchedAt', { mode: 'hot_session' });
      const payload = this.#assignTaskToWorker(task, {
        workerHash: hotWaiter.workerHash,
        agentName: hotWaiter.agentName,
        executionModel: hotWaiter.executionModel,
        reasoningEffort: hotWaiter.reasoningEffort,
        mode: 'hot_session',
      });
      hotWaiter.deliver(payload);
      this.#maybeReplenishWarmPool(route);
      return responsePromise;
    }

    // 2. Try warm standby pool (FIFO)
    const warmIdx = this.warmPoolWaiters.findIndex(
      (w) => !w.settled && matchesModelAndEffort(route, w.executionModel, w.reasoningEffort),
    );
    if (warmIdx >= 0) {
      const [warmWaiter] = this.warmPoolWaiters.splice(warmIdx, 1);
      this.telemetry.mark(taskId, 'dispatchedAt', { mode: 'warm_pool' });
      const payload = this.#assignTaskToWorker(task, {
        workerHash: warmWaiter.workerHash,
        agentName: warmWaiter.agentName,
        executionModel: warmWaiter.executionModel,
        reasoningEffort: warmWaiter.reasoningEffort,
        mode: 'warm_pool',
      });
      warmWaiter.deliver(payload);
      this.#maybeReplenishWarmPool(route);
      return responsePromise;
    }

    // 3. Cold webhook dispatch
    this.pendingQueue.push(taskId);
    task.webhookAbort = new AbortController();
    task.claimTimer = setTimeout(() => {
      if (task.status === 'pending') {
        this.#failTask(task, 504, 'Timed out waiting for worker to claim task', 'timeout');
      }
    }, this.config.CLAIM_TIMEOUT_MS);
    task.claimTimer.unref?.();

    this.telemetry.mark(taskId, 'dispatchedAt', { mode: 'cold_webhook' });

    if (this.webhooks?.emitPulseReady) {
      const webhookPayload = {
        kind: 'task',
        taskId,
        agentName: task.suggestedAgentName,
        newAgentName: task.suggestedNewAgentName,
        preferredModel: route.preferredModel,
        reasoningEffort: route.reasoningEffort,
        poolTarget: this.#totalWarmPoolTarget(),
      };
      Promise.resolve(this.webhooks.emitPulseReady(webhookPayload, task.webhookAbort.signal)).catch(() => {});
    }

    this.#maybeReplenishWarmPool(route);
    return responsePromise;
  }

  listWork() {
    this.#pruneExpiredReplenishRequests();
    const items = [];

    for (const taskId of this.pendingQueue) {
      const task = this.tasks.get(taskId);
      if (!task || task.status !== 'pending') continue;
      items.push({
        kind: 'task',
        taskId: task.taskId,
        agentName: task.suggestedAgentName,
        newAgentName: task.suggestedNewAgentName,
        preferredModel: task.route.preferredModel,
        reasoningEffort: task.route.reasoningEffort,
        canonicalModel: task.route.canonicalId,
        createdAt: task.createdAt,
      });
    }

    for (const req of this.pendingReplenishes.values()) {
      items.push({
        kind: 'replenish_warm',
        taskId: req.taskId,
        agentName: null,
        newAgentName: req.newAgentName,
        preferredModel: req.preferredModel,
        reasoningEffort: req.reasoningEffort,
        poolTarget: req.poolTarget,
        createdAt: req.requestedAt,
      });
    }

    return items;
  }

  async waitForWork({ agentName, executionModel, reasoningEffort = null, idleCount = 0 } = {}, workerIdentity, signal = null) {
    if (this._closed) {
      return { action: 'retire', reason: 'shutdown' };
    }
    const id = normalizeWorkerIdentity(workerIdentity);
    const safeIdleCount = Math.max(0, Number(idleCount) || 0);
    const normEffort = normalizeEffort(reasoningEffort);

    // Fulfill replenish request if this worker matches one
    let clearedReplenish = false;
    if (agentName && this.pendingReplenishes.has(agentName)) {
      clearedReplenish = this.#clearPendingReplenish(agentName);
    }

    const binding = this.#findBindingByWorker(id.workerHash);
    const isWarmAgent = typeof agentName === 'string' && agentName.startsWith('pr_warm_');

    // 1. Check if a pending task matches this worker's bound session
    if (binding) {
      for (const taskId of this.pendingQueue) {
        const task = this.tasks.get(taskId);
        if (!task || task.status !== 'pending') continue;
        if (
          task.sessionHash === binding.session_hash &&
          matchesModelAndEffort(task.route, executionModel || binding.model_id, normEffort ?? binding.reasoning_effort)
        ) {
          return this.#assignTaskToWorker(task, {
            workerHash: id.workerHash,
            agentName: agentName || binding.agent_name,
            executionModel: executionModel || binding.model_id,
            reasoningEffort: normEffort ?? binding.reasoning_effort,
            mode: 'hot_session',
          });
        }
      }
    }

    // 2. If unbound, check if any pending task matches (executionModel, reasoningEffort)
    if (!binding) {
      for (const taskId of this.pendingQueue) {
        const task = this.tasks.get(taskId);
        if (!task || task.status !== 'pending') continue;
        if (matchesModelAndEffort(task.route, executionModel, normEffort)) {
          const payload = this.#assignTaskToWorker(task, {
            workerHash: id.workerHash,
            agentName: agentName || task.suggestedNewAgentName || task.suggestedAgentName,
            executionModel,
            reasoningEffort: normEffort,
            mode: isWarmAgent ? 'warm_pool' : 'cold_webhook',
          });
          this.#maybeReplenishWarmPool(task.route);
          return payload;
        }
      }
    }

    // 3. No immediate work -> park in hotSessionWaiters or warmPoolWaiters up to POLL_WAIT_MS
    // Also satisfy an outstanding replenish request if an unbound worker matching WARM_POOL_MODEL enters standby
    if (!clearedReplenish && !binding && this.pendingReplenishes.size > 0) {
      for (const [reqName, req] of this.pendingReplenishes.entries()) {
        if (
          executionModel === req.preferredModel &&
          (!req.reasoningEffort || normEffort === normalizeEffort(req.reasoningEffort))
        ) {
          this.#clearPendingReplenish(reqName);
          break;
        }
      }
    }

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        workerHash: id.workerHash,
        agentName: agentName || binding?.agent_name || `pr_warm_${id.workerHash.slice(0, 8)}`,
        executionModel: executionModel || binding?.model_id || this.config.WARM_POOL_MODEL,
        reasoningEffort: normEffort ?? binding?.reasoning_effort ?? null,
        idleCount: safeIdleCount,
        waitingSince: Date.now(),
        sessionHash: null,
        timer: null,
        abortCleanup: null,
        deliver: (payload) => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          waiter.abortCleanup?.();
          resolve(payload);
        },
      };

      const removeWaiter = () => {
        if (waiter.sessionHash) {
          if (this.hotSessionWaiters.get(waiter.sessionHash) === waiter) {
            this.hotSessionWaiters.delete(waiter.sessionHash);
          }
        } else {
          const idx = this.warmPoolWaiters.indexOf(waiter);
          if (idx >= 0) this.warmPoolWaiters.splice(idx, 1);
        }
      };

      const finishIdle = (reason) => {
        if (waiter.settled) return;
        waiter.settled = true;
        clearTimeout(waiter.timer);
        waiter.abortCleanup?.();
        removeWaiter();
        resolve(reason);
      };

      if (binding) {
        waiter.sessionHash = binding.session_hash;
        const prev = this.hotSessionWaiters.get(waiter.sessionHash);
        if (prev && !prev.settled) {
          prev.deliver({ action: 'retire', reason: 'replaced' });
        }
        this.hotSessionWaiters.set(waiter.sessionHash, waiter);
      } else {
        for (let i = this.warmPoolWaiters.length - 1; i >= 0; i -= 1) {
          const prev = this.warmPoolWaiters[i];
          if (prev.workerHash === waiter.workerHash) {
            this.warmPoolWaiters.splice(i, 1);
            if (!prev.settled) {
              prev.deliver({ action: 'retire', reason: 'superseded' });
            }
          }
        }
        this.warmPoolWaiters.push(waiter);
      }

      if (signal) {
        if (signal.aborted) {
          finishIdle({ action: 'retire', reason: 'aborted' });
          return;
        }
        const onAbort = () => finishIdle({ action: 'retire', reason: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      waiter.timer = setTimeout(() => {
        const inactive = Date.now() - this.lastUserActivityAt > this.config.WARM_ACTIVE_WINDOW_MS;
        if (safeIdleCount >= this.config.WARM_IDLE_MAX_POLLS || inactive) {
          finishIdle({
            action: 'retire',
            reason: safeIdleCount >= this.config.WARM_IDLE_MAX_POLLS ? 'idle_limit' : 'inactive_window',
          });
        } else {
          finishIdle({
            action: 'poll_again',
            nextIdleCount: safeIdleCount + 1,
          });
        }
      }, this.config.POLL_WAIT_MS);
    });
  }

  claimWork({ taskId, agentName, executionModel, reasoningEffort = null } = {}, workerIdentity) {
    const id = normalizeWorkerIdentity(workerIdentity);
    if (!taskId) {
      throw makeError('taskId is required', 400);
    }

    const task = this.tasks.get(String(taskId));
    if (!task) {
      throw makeError(`Task not found: ${taskId}`, 404);
    }

    if (task.status === 'claimed' || task.status === 'waiting_tool') {
      if (task.workerHash === id.workerHash) {
        const turnImages = collectTurnImages(task.messages);
        return {
          taskId: task.taskId,
          messages: stripImagesFromMessages(task.messages),
          localTools: task.tools,
          toolChoice: task.toolChoice,
          stream: task.stream,
          instruction: buildInstruction(task),
          ...(turnImages.length > 0 ? { _mcpImages: turnImages } : {}),
        };
      }
      throw makeError(`Task ${taskId} is already claimed by another worker`, 409);
    }

    if (task.status !== 'pending') {
      throw makeError(`Task ${taskId} is not claimable (status: ${task.status})`, 409);
    }

    const hasExecModel = executionModel !== undefined && executionModel !== null;
    const hasExecEffort = reasoningEffort !== undefined && reasoningEffort !== null;
    const normalizedExecModel = hasExecModel ? String(executionModel).trim() : '';
    const normalizedExecEffort = normalizeEffort(reasoningEffort);

    if (normalizedExecModel.toLowerCase() === 'unavailable') {
      throw makeError('Worker reported unavailable', 409);
    }

    if (hasExecModel || hasExecEffort) {
      const modelToCheck = hasExecModel ? normalizedExecModel : task.route.preferredModel;
      if (!matchesModelAndEffort(task.route, modelToCheck, normalizedExecEffort)) {
        const expected = task.route.reasoningEffort
          ? `${task.route.preferredModel}/${task.route.reasoningEffort}`
          : task.route.preferredModel;
        throw makeError(`Model or reasoning effort mismatch: expected ${expected}`, 409);
      }
    }

    const payload = this.#assignTaskToWorker(task, {
      workerHash: id.workerHash,
      agentName: agentName || task.suggestedAgentName || task.suggestedNewAgentName,
      executionModel: executionModel || task.route.preferredModel,
      reasoningEffort: normalizeEffort(reasoningEffort) ?? task.route.reasoningEffort,
      mode: 'cold_webhook',
    });

    this.#maybeReplenishWarmPool(task.route);

    return {
      taskId: payload.taskId,
      messages: payload.messages,
      localTools: payload.localTools,
      toolChoice: payload.toolChoice,
      stream: payload.stream,
      instruction: payload.instruction,
      ...(payload._mcpImages ? { _mcpImages: payload._mcpImages } : {}),
    };
  }

  #waitForToolCall(callRecord, timeoutMs, signal = null) {
    const buildCompleted = () => ({
      state: 'completed',
      callId: callRecord.callId,
      result: callRecord.result,
      ...(Array.isArray(callRecord.images) && callRecord.images.length > 0 ? { _mcpImages: callRecord.images } : {}),
    });

    if (callRecord.state === 'completed') {
      return Promise.resolve(buildCompleted());
    }
    if (callRecord.state === 'aborted') {
      return Promise.resolve({ state: 'aborted', callId: callRecord.callId, error: callRecord.error || 'Task aborted' });
    }

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        timer: null,
        abortCleanup: null,
        finish: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          waiter.abortCleanup?.();
          const idx = callRecord.waiters.indexOf(waiter);
          if (idx >= 0) callRecord.waiters.splice(idx, 1);
          if (callRecord.state === 'completed') {
            resolve(buildCompleted());
          } else if (callRecord.state === 'aborted') {
            resolve({ state: 'aborted', callId: callRecord.callId, error: callRecord.error || 'Task aborted' });
          } else {
            resolve({ state: 'pending', callId: callRecord.callId });
          }
        },
      };

      callRecord.waiters.push(waiter);

      if (signal) {
        if (signal.aborted) {
          waiter.finish();
          return;
        }
        const onAbort = () => waiter.finish();
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      waiter.timer = setTimeout(() => waiter.finish(), timeoutMs);
    });
  }

  #getBatchStatus(batch) {
    let completedCount = 0;
    let abortedRecord = null;
    for (const cr of batch.callRecords) {
      if (cr.state === 'completed') completedCount += 1;
      else if (cr.state === 'aborted' && !abortedRecord) abortedRecord = cr;
    }
    const totalCount = batch.callRecords.length;
    if (completedCount === totalCount) {
      const batchImages = [];
      for (const cr of batch.callRecords) {
        if (Array.isArray(cr.images) && cr.images.length > 0) {
          batchImages.push(...cr.images);
        }
      }
      return {
        done: true,
        payload: {
          state: 'completed',
          callId: batch.callIds[0],
          callIds: [...batch.callIds],
          results: batch.callRecords.map((cr) => ({
            callId: cr.callId,
            name: cr.name,
            result: cr.result,
          })),
          ...(batchImages.length > 0 ? { _mcpImages: batchImages } : {}),
        },
      };
    }
    if (abortedRecord) {
      return {
        done: true,
        payload: {
          state: 'aborted',
          callId: batch.callIds[0],
          callIds: [...batch.callIds],
          completedCount,
          totalCount,
          error: abortedRecord.error || 'Task aborted',
        },
      };
    }
    return {
      done: false,
      payload: {
        state: 'pending',
        callId: batch.callIds[0],
        callIds: [...batch.callIds],
        completedCount,
        totalCount,
      },
    };
  }

  #wakeBatchWaitersIfDone(batch) {
    if (!batch) return;
    const status = this.#getBatchStatus(batch);
    if (status.done) {
      for (const w of batch.waiters.splice(0)) {
        w.finish();
      }
    }
  }

  #waitForToolBatch(batch, timeoutMs, signal = null) {
    const initial = this.#getBatchStatus(batch);
    if (initial.done) {
      return Promise.resolve(initial.payload);
    }

    return new Promise((resolve) => {
      const waiter = {
        settled: false,
        timer: null,
        abortCleanup: null,
        finish: () => {
          if (waiter.settled) return;
          waiter.settled = true;
          clearTimeout(waiter.timer);
          waiter.abortCleanup?.();
          const idx = batch.waiters.indexOf(waiter);
          if (idx >= 0) batch.waiters.splice(idx, 1);
          resolve(this.#getBatchStatus(batch).payload);
        },
      };

      batch.waiters.push(waiter);

      if (signal) {
        if (signal.aborted) {
          waiter.finish();
          return;
        }
        const onAbort = () => waiter.finish();
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.abortCleanup = () => signal.removeEventListener('abort', onAbort);
      }

      waiter.timer = setTimeout(() => waiter.finish(), timeoutMs);
    });
  }

  async invokeClientTool({ taskId, requestId, name, args, calls } = {}, workerIdentity, signal = null) {
    const id = normalizeWorkerIdentity(workerIdentity);
    if (!taskId) throw makeError('taskId is required', 400);
    if (!requestId) throw makeError('requestId is required', 400);

    const isBatch = Array.isArray(calls);
    if (isBatch) {
      if (calls.length === 0) throw makeError('calls must be a non-empty array', 400);
      if (calls.length > 16) throw makeError('calls cannot exceed 16 items per batch', 400);
    } else if (!name) {
      throw makeError('Tool name is required', 400);
    }

    const task = this.tasks.get(String(taskId));
    if (!task) throw makeError(`Task not found: ${taskId}`, 404);
    if (task.workerHash !== id.workerHash) {
      throw makeError('Worker identity does not own this task', 403);
    }
    if (task.status !== 'claimed' && task.status !== 'waiting_tool') {
      throw makeError(`Task ${taskId} is not active (status: ${task.status})`, 409);
    }

    const reqKey = String(requestId);
    const existing = task.toolRequestsByRequestId.get(reqKey);
    if (existing) {
      if (existing.isBatch) {
        return this.#waitForToolBatch(existing, this.config.TOOL_SHORT_WAIT_MS, signal);
      }
      return this.#waitForToolCall(existing, this.config.TOOL_SHORT_WAIT_MS, signal);
    }

    if (task.status === 'waiting_tool' || !task.httpWaiter) {
      return {
        ok: false,
        code: 409,
        error: 'A client tool call is already pending; wait for its receipt before invoking another tool',
      };
    }

    if (isBatch) {
      const allowedNames = getAllowedToolNames(task.tools);
      const normalizedCalls = calls.map((item, idx) => {
        if (!item || typeof item !== 'object') {
          throw makeError(`calls[${idx}] must be an object with name`, 400);
        }
        const resolvedName = resolveToolName(item.name, allowedNames);
        const itemArgs = item.args;
        const argsString =
          typeof itemArgs === 'string'
            ? itemArgs
            : itemArgs === undefined || itemArgs === null
              ? '{}'
              : JSON.stringify(itemArgs);
        return { name: resolvedName, argsString };
      });

      if (task.toolCallsCount + normalizedCalls.length > this.config.MAX_TOOL_CALLS) {
        throw makeError(`Maximum tool calls (${this.config.MAX_TOOL_CALLS}) exceeded for task ${taskId}`, 400);
      }

      const batch = {
        isBatch: true,
        requestId: reqKey,
        callRecords: [],
        callIds: [],
        waiters: [],
      };

      const toolCalls = [];
      for (const item of normalizedCalls) {
        const callId = `call_${crypto.randomBytes(12).toString('hex')}`;
        const callRecord = {
          callId,
          requestId: reqKey,
          name: item.name,
          args: item.argsString,
          state: 'pending',
          result: null,
          error: null,
          waiters: [],
          batch,
        };
        batch.callRecords.push(callRecord);
        batch.callIds.push(callId);
        task.toolCallsById.set(callId, callRecord);
        toolCalls.push({
          id: callId,
          type: 'function',
          function: {
            name: callRecord.name,
            arguments: callRecord.args,
          },
        });
      }

      task.toolCallsCount += normalizedCalls.length;
      task.toolRequestsByRequestId.set(reqKey, batch);
      task.status = 'waiting_tool';
      this.#armTurnTimeout(task, Math.min(this.config.TURN_TIMEOUT_MS, 600_000));

      this.telemetry.mark(task.taskId, 'firstChunkAt');

      task.liveToolCompletionTokens += estimateCompletionTokens('', toolCalls);
      this.telemetry.mark(task.taskId, null, {
        completionTokens: task.liveToolCompletionTokens + estimateCompletionTokens(task.accumulatedText, null),
      });

      const httpWaiter = task.httpWaiter;
      task.httpWaiter = null;
      if (httpWaiter) {
        httpWaiter.abortCleanup?.();
        const promptTokens = estimatePromptTokens(task.messages, task.tools);
        const completionTokens = estimateCompletionTokens(task.accumulatedText, toolCalls);
        httpWaiter.resolve({
          ok: true,
          status: 200,
          content: task.accumulatedText || null,
          toolCalls,
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
          timings: this.telemetry.getTask(task.taskId),
          taskId: task.taskId,
          sessionId: task.sessionId,
        });
      }

      return this.#waitForToolBatch(batch, this.config.TOOL_SHORT_WAIT_MS, signal);
    }

    const allowedNames = getAllowedToolNames(task.tools);
    const resolvedName = resolveToolName(name, allowedNames);

    if (task.toolCallsCount >= this.config.MAX_TOOL_CALLS) {
      throw makeError(`Maximum tool calls (${this.config.MAX_TOOL_CALLS}) exceeded for task ${taskId}`, 400);
    }

    const argsString =
      typeof args === 'string'
        ? args
        : args === undefined || args === null
          ? '{}'
          : JSON.stringify(args);

    const callId = `call_${crypto.randomBytes(12).toString('hex')}`;
    const callRecord = {
      callId,
      requestId: reqKey,
      name: resolvedName,
      args: argsString,
      state: 'pending',
      result: null,
      error: null,
      waiters: [],
    };

    task.toolCallsCount += 1;
    task.toolRequestsByRequestId.set(reqKey, callRecord);
    task.toolCallsById.set(callId, callRecord);
    task.status = 'waiting_tool';
    this.#armTurnTimeout(task, Math.min(this.config.TURN_TIMEOUT_MS, 600_000));

    const toolCalls = [
      {
        id: callId,
        type: 'function',
        function: {
          name: callRecord.name,
          arguments: argsString,
        },
      },
    ];

    task.liveToolCompletionTokens += estimateCompletionTokens('', toolCalls);
    this.telemetry.mark(task.taskId, 'firstChunkAt', {
      completionTokens: task.liveToolCompletionTokens + estimateCompletionTokens(task.accumulatedText, null),
    });

    const httpWaiter = task.httpWaiter;
    task.httpWaiter = null;
    if (httpWaiter) {
      httpWaiter.abortCleanup?.();
      const promptTokens = estimatePromptTokens(task.messages, task.tools);
      const completionTokens = estimateCompletionTokens(task.accumulatedText, toolCalls);
      httpWaiter.resolve({
        ok: true,
        status: 200,
        content: task.accumulatedText || null,
        toolCalls,
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
        timings: this.telemetry.getTask(task.taskId),
        taskId: task.taskId,
        sessionId: task.sessionId,
      });
    }

    return this.#waitForToolCall(callRecord, this.config.TOOL_SHORT_WAIT_MS, signal);
  }

  async pollToolResult({ taskId, callId } = {}, workerIdentity, signal = null) {
    const id = normalizeWorkerIdentity(workerIdentity);
    if (!taskId) throw makeError('taskId is required', 400);
    if (!callId) throw makeError('callId is required', 400);

    const task = this.tasks.get(String(taskId));
    if (!task) throw makeError(`Task not found: ${taskId}`, 404);
    if (task.workerHash !== id.workerHash) {
      throw makeError('Worker identity does not own this task', 403);
    }

    const callRecord = task.toolCallsById.get(String(callId));
    if (!callRecord) {
      throw makeError(`Tool call not found: ${callId}`, 404);
    }

    if (callRecord.batch) {
      return this.#waitForToolBatch(callRecord.batch, this.config.TOOL_POLL_WAIT_MS, signal);
    }

    return this.#waitForToolCall(callRecord, this.config.TOOL_POLL_WAIT_MS, signal);
  }

  deliverWork({ taskId, text = '', partial, reasoning = false } = {}, workerIdentity) {
    const id = normalizeWorkerIdentity(workerIdentity);
    if (!taskId) throw makeError('taskId is required', 400);

    const task = this.tasks.get(String(taskId));
    if (!task) throw makeError(`Task not found: ${taskId}`, 404);
    if (task.workerHash !== id.workerHash) {
      throw makeError('Worker identity does not own this task', 403);
    }

    const isPartial = partial !== undefined && partial !== null;
    const isReasoning = Boolean(reasoning);

    if (task.status === 'completed') {
      if (!isPartial) {
        return { delivered: true, nextAction: 'wait_for_work' };
      }
      return isReasoning
        ? { delivered: true, partial, reasoning: true, duplicate: true }
        : { delivered: true, partial, duplicate: true };
    }

    if (task.status !== 'claimed' && task.status !== 'waiting_tool') {
      throw makeError(`Task ${taskId} is not active (status: ${task.status})`, 409);
    }

    const chunk = text == null ? '' : String(text);

    if (isPartial) {
      const seqKey = `${isReasoning ? 'r' : 'c'}:${partial}`;
      if (task.seenPartials.has(seqKey)) {
        return isReasoning
          ? { delivered: true, partial, reasoning: true, duplicate: true }
          : { delivered: true, partial, duplicate: true };
      }
      task.seenPartials.add(seqKey);
      this.telemetry.mark(task.taskId, 'firstChunkAt');
      if (isReasoning) {
        if (chunk && task.httpWaiter?.onDelta) {
          try {
            task.httpWaiter.onDelta({ type: 'reasoning', text: chunk });
          } catch {
            // Ignore downstream write errors; abort handler will clean up if closed
          }
        }
        return { delivered: true, partial, reasoning: true };
      }
      task.accumulatedText += chunk;
      this.telemetry.mark(task.taskId, null, {
        completionTokens: task.liveToolCompletionTokens + estimateCompletionTokens(task.accumulatedText, null),
      });
      if (chunk && task.httpWaiter?.onDelta) {
        try {
          task.httpWaiter.onDelta(chunk);
        } catch {
          // Ignore downstream write errors; abort handler will clean up if closed
        }
      }
      return { delivered: true, partial };
    }

    // Final delivery
    if (task.status === 'waiting_tool') {
      return {
        ok: false,
        code: 409,
        error: 'Cannot deliver final answer while waiting for client tool receipt',
      };
    }

    let finalContent = '';
    let trailingDelta = '';
    if (task.accumulatedText) {
      if (!chunk) {
        finalContent = task.accumulatedText;
      } else if (chunk.startsWith(task.accumulatedText)) {
        finalContent = chunk;
        trailingDelta = chunk.slice(task.accumulatedText.length);
      } else {
        finalContent = task.accumulatedText + chunk;
        trailingDelta = chunk;
      }
    } else {
      finalContent = chunk;
      trailingDelta = chunk;
    }

    const promptTokens = estimatePromptTokens(task.messages, task.tools);
    const completionTokens = estimateCompletionTokens(finalContent, null);
    const usage = {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    };

    this.telemetry.mark(task.taskId, 'firstChunkAt');
    this.telemetry.mark(task.taskId, 'completedAt', {
      status: 'completed',
      promptTokens,
      completionTokens: task.liveToolCompletionTokens + completionTokens,
    });

    task.status = 'completed';
    this.#clearTaskTimers(task);

    const touchedBatches = new Set();
    for (const callRecord of task.toolCallsById.values()) {
      if (callRecord.state === 'pending') {
        callRecord.state = 'aborted';
        callRecord.error = 'Task completed';
        for (const w of callRecord.waiters.splice(0)) {
          w.finish();
        }
        if (callRecord.batch) {
          touchedBatches.add(callRecord.batch);
        }
      }
    }
    for (const batch of touchedBatches) {
      this.#wakeBatchWaitersIfDone(batch);
    }

    const httpWaiter = task.httpWaiter;
    task.httpWaiter = null;
    if (httpWaiter) {
      httpWaiter.abortCleanup?.();
      if (trailingDelta && httpWaiter.onDelta) {
        try {
          httpWaiter.onDelta(trailingDelta);
        } catch {
          // Ignore downstream write errors
        }
      }
      httpWaiter.resolve({
        ok: true,
        status: 200,
        content: finalContent,
        toolCalls: null,
        usage,
        timings: this.telemetry.getTask(task.taskId),
        taskId: task.taskId,
        sessionId: task.sessionId,
      });
    }

    this.#releaseSessionSlot(task.sessionKey, task.taskId);
    this.#scheduleTaskCleanup(task.taskId);

    if (!this._closed && !this.#hasPendingUserTasks()) {
      this.#maybeReplenishWarmPool(task.route);
    }

    return { delivered: true, nextAction: 'wait_for_work' };
  }

  #implicitParts(messages) {
    if (!Array.isArray(messages)) return null;
    const textOf = (m) => {
      const c = m?.content;
      if (typeof c === 'string') return c.trim();
      if (Array.isArray(c)) {
        return c.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('').trim();
      }
      return '';
    };
    const ui = messages.findIndex((m) => m?.role === 'user' && textOf(m));
    if (ui < 0) return null;
    let assistant = '';
    let hasAssistant = false;
    for (let i = ui + 1; i < messages.length; i += 1) {
      if (messages[i]?.role === 'assistant') {
        hasAssistant = true;
        assistant = textOf(messages[i]);
        if (assistant) break;
      }
    }

    // Most recent non-empty user message (for remembering the turn that just completed)
    let lastUser = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        const t = textOf(messages[i]);
        if (t) {
          lastUser = t;
          break;
        }
      }
    }

    // Most recent completed (user, assistant) pair already in messages (survives history compaction)
    let prevUser = '';
    let prevAssistant = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'assistant') {
        const aText = textOf(messages[i]);
        if (!aText) continue;
        for (let j = i - 1; j >= 0; j -= 1) {
          if (messages[j]?.role === 'user') {
            const uText = textOf(messages[j]);
            if (uText) {
              prevUser = uText;
              prevAssistant = aText;
              break;
            }
          }
        }
        if (prevUser && prevAssistant) break;
      }
    }

    return {
      user: textOf(messages[ui]),
      assistant,
      hasAssistant,
      lastUser,
      prevUser,
      prevAssistant,
    };
  }

  #storeImplicitFingerprint(fp, sessionId) {
    this.implicitSessions.delete(fp);
    this.implicitSessions.set(fp, sessionId);
    while (this.implicitSessions.size > 2000) {
      this.implicitSessions.delete(this.implicitSessions.keys().next().value);
    }
  }

  resolveImplicitSessionId(messages, model) {
    const p = this.#implicitParts(messages);
    if (!p) return null;
    if (p.user && p.assistant) {
      const rootFp = sha256(JSON.stringify([model, p.user, p.assistant]));
      const hit = this.implicitSessions.get(rootFp);
      if (hit) return hit;
    }
    if (p.prevUser && p.prevAssistant) {
      const prevFp = sha256(JSON.stringify([model, p.prevUser, p.prevAssistant]));
      const hit = this.implicitSessions.get(prevFp);
      if (hit) return hit;
    }
    return null;
  }

  rememberImplicitSession(messages, assistantText, sessionId, model) {
    const p = this.#implicitParts(messages);
    if (!p || !sessionId) return;
    const text = typeof assistantText === 'string' ? assistantText.trim() : '';

    // 1. Bind the conversation root pair if not already mapped (self-heals after server restart or compaction)
    if (p.user && p.assistant) {
      const rootFp = sha256(JSON.stringify([model, p.user, p.assistant]));
      if (!this.implicitSessions.has(rootFp) || this.implicitSessions.get(rootFp) === sessionId) {
        this.#storeImplicitFingerprint(rootFp, sessionId);
      }
    } else if (p.user && text) {
      this.#storeImplicitFingerprint(sha256(JSON.stringify([model, p.user, text])), sessionId);
    }

    // 2. Also bind the turn that just completed so compaction of earlier messages still matches
    if (p.lastUser && text) {
      this.#storeImplicitFingerprint(sha256(JSON.stringify([model, p.lastUser, text])), sessionId);
    }
  }

  getPoolStatus() {
    this.#pruneExpiredReplenishRequests();
    const now = Date.now();
    const activeWindowRemainingMs = Math.max(
      0,
      this.config.WARM_ACTIVE_WINDOW_MS - (now - this.lastUserActivityAt),
    );

    const warmPool = this.warmPoolWaiters.map((w) => ({
      agentName: w.agentName,
      model: w.executionModel,
      effort: w.reasoningEffort ?? null,
      idleCount: w.idleCount ?? 0,
      waitingSince: w.waitingSince ?? now,
      waitedMs: Math.max(0, now - (w.waitingSince ?? now)),
    }));

    const hotSessions = [...this.hotSessionWaiters.values()].map((w) => ({
      agentName: w.agentName,
      sessionId: this.sessionLabels?.get(w.sessionHash) ?? (w.sessionHash ? w.sessionHash.slice(0, 12) : null),
      model: w.executionModel,
      effort: w.reasoningEffort ?? null,
      idleCount: w.idleCount ?? 0,
      waitingSince: w.waitingSince ?? now,
      waitedMs: Math.max(0, now - (w.waitingSince ?? now)),
    }));

    const pendingReplenishes = [...this.pendingReplenishes.values()].map((req) => ({
      agentName: req.newAgentName,
      model: req.model,
      effort: req.effort ?? null,
      requestedAt: req.requestedAt,
      elapsedMs: Math.max(0, now - req.requestedAt),
    }));

    const activeTasks = [];
    for (const task of this.tasks.values()) {
      if (task.status === 'pending' || task.status === 'claimed' || task.status === 'waiting_tool') {
        activeTasks.push({
          taskId: task.taskId,
          promptPreview: task.promptPreview || null,
          sessionId: task.sessionId || null,
          mode: task.mode || 'cold_webhook',
          model: task.executionModel || task.route.preferredModel,
          effort: task.executionEffort ?? task.route.reasoningEffort ?? null,
          agentName: task.agentName || task.suggestedAgentName || task.suggestedNewAgentName || null,
          phase: task.status,
          elapsedMs: Math.max(0, now - task.createdAt),
        });
      }
    }

    const recentBindings =
      this._stmts && !this._closed
        ? this._stmts.listRecentBindings.all().map((row) => ({
            agentName: row.agent_name,
            model: row.model_id,
            effort: row.reasoning_effort ?? null,
            updatedAt: row.updated_at,
          }))
        : [];

    const slots = this.warmPoolTargets.map((slot) => {
      const { ready, pending } = this.#countSlotCurrent(slot);
      return {
        model: slot.model,
        effort: slot.effort ?? null,
        target: slot.count,
        ready,
        pending,
      };
    });
    const warmPoolTarget = this.#totalWarmPoolTarget();
    const defaultSlot = this.#defaultWarmSlot();

    return {
      warmPoolCount: warmPool.length,
      warmPoolTarget,
      slots,
      hotSessionCount: hotSessions.length,
      pendingTasksCount: this.pendingQueue.length,
      activeTasksCount: activeTasks.length,
      pendingReplenishCount: pendingReplenishes.length,
      activeWindowRemainingMs,
      config: {
        warmPoolSize: warmPoolTarget,
        warmPoolModel: defaultSlot.model,
        warmPoolEffort: defaultSlot.effort,
        warmIdleMaxPolls: this.config.WARM_IDLE_MAX_POLLS,
        turnTimeoutMs: this.config.TURN_TIMEOUT_MS,
      },
      warmPool,
      hotSessions,
      pendingReplenishes,
      activeTasks,
      recentBindings,
    };
  }

  close() {
    this._closed = true;

    // Drain all queued session waiters BEFORE failing active tasks so #releaseSessionSlot cannot wake them
    for (const slot of this.sessionQueues.values()) {
      for (const waiter of slot.waiters.splice(0)) {
        if (waiter && !waiter.settled) {
          waiter.settled = true;
          clearTimeout(waiter.timer);
          waiter.abortCleanup?.();
          waiter.resolve({
            ok: false,
            status: 503,
            error: 'Scheduler is shutting down',
          });
        }
      }
    }

    for (const waiter of this.warmPoolWaiters.splice(0)) {
      waiter.deliver({ action: 'retire', reason: 'shutdown' });
    }
    for (const waiter of this.hotSessionWaiters.values()) {
      waiter.deliver({ action: 'retire', reason: 'shutdown' });
    }
    this.hotSessionWaiters.clear();

    for (const req of this.pendingReplenishes.values()) {
      if (req.timer) {
        clearTimeout(req.timer);
        req.timer = null;
      }
      if (req.staggerTimer) {
        clearTimeout(req.staggerTimer);
        req.staggerTimer = null;
      }
      req.abortController?.abort();
    }
    this.pendingReplenishes.clear();

    for (const task of this.tasks.values()) {
      if (task.status === 'pending' || task.status === 'claimed' || task.status === 'waiting_tool') {
        this.#failTask(task, 503, 'Server shutting down', 'aborted');
      }
    }
    this.sessionQueues.clear();
  }
}
