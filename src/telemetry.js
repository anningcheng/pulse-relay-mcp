import fs from 'node:fs';
import path from 'node:path';

const PHASE_MAP = {
  enqueued: 'enqueuedAt',
  enqueuedAt: 'enqueuedAt',
  dispatched: 'dispatchedAt',
  dispatchedAt: 'dispatchedAt',
  claimed: 'claimedAt',
  claimedAt: 'claimedAt',
  firstChunk: 'firstChunkAt',
  firstChunkAt: 'firstChunkAt',
  completed: 'completedAt',
  completedAt: 'completedAt',
};

const MODES = ['warm_pool', 'hot_session', 'cold_webhook'];
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'aborted']);

function percentile(sortedValues, p) {
  if (!sortedValues.length) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return Math.round(sortedValues[idx]);
}

function summarizeDurations(values) {
  if (!values.length) {
    return { count: 0, p50: null, p95: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
  };
}

function computeDurations(entry) {
  const queueToClaimMs =
    entry.enqueuedAt != null && entry.claimedAt != null
      ? Math.max(0, entry.claimedAt - entry.enqueuedAt)
      : null;
  const claimToFirstChunkMs =
    entry.claimedAt != null && entry.firstChunkAt != null
      ? Math.max(0, entry.firstChunkAt - entry.claimedAt)
      : null;
  const totalMs =
    entry.enqueuedAt != null && entry.completedAt != null
      ? Math.max(0, entry.completedAt - entry.enqueuedAt)
      : null;

  const endTs =
    entry.completedAt != null
      ? entry.completedAt
      : (!TERMINAL_STATUSES.has(entry.status) ? Date.now() : null);
  const execMs =
    endTs != null && (entry.claimedAt != null || entry.enqueuedAt != null)
      ? Math.max(1, endTs - (entry.claimedAt ?? entry.enqueuedAt))
      : null;
  const avgTokensPerSec =
    typeof entry.completionTokens === 'number' && entry.completionTokens > 0 && execMs != null
      ? Number(((entry.completionTokens * 1000) / execMs).toFixed(1))
      : null;

  return {
    queueToClaimMs,
    claimToFirstChunkMs,
    totalMs,
    avgTokensPerSec,
  };
}

function formatEntry(entry) {
  return {
    ...entry,
    ...computeDurations(entry),
  };
}

export function createTelemetry(maxEntries = 50, options = {}) {
  const opts = typeof maxEntries === 'object' && maxEntries !== null
    ? maxEntries
    : { maxEntries, ...options };
  const limit = Math.max(1, Number(opts.maxEntries) || 50);
  const persistPath = typeof opts.persistPath === 'string' && opts.persistPath.trim()
    ? path.resolve(opts.persistPath.trim())
    : null;

  /** @type {Array<Record<string, any>>} */
  const entries = [];
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();

  function loadPersisted() {
    if (!persistPath) return;
    try {
      if (!fs.existsSync(persistPath)) return;
      const raw = fs.readFileSync(persistPath, 'utf8');
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : []);
      const sliced = list.slice(-limit);
      for (const item of sliced) {
        if (!item || typeof item !== 'object' || !item.taskId) continue;
        const normalized = {
          taskId: String(item.taskId),
          sessionId: item.sessionId ?? null,
          promptPreview: item.promptPreview ?? null,
          agentName: item.agentName ?? null,
          model: item.model ?? null,
          effort: item.effort ?? null,
          mode: item.mode ?? 'cold_webhook',
          status: TERMINAL_STATUSES.has(item.status) ? item.status : 'aborted',
          error: TERMINAL_STATUSES.has(item.status) ? (item.error ?? null) : (item.error || 'Server restarted'),
          enqueuedAt: typeof item.enqueuedAt === 'number' ? item.enqueuedAt : Date.now(),
          dispatchedAt: typeof item.dispatchedAt === 'number' ? item.dispatchedAt : null,
          claimedAt: typeof item.claimedAt === 'number' ? item.claimedAt : null,
          firstChunkAt: typeof item.firstChunkAt === 'number' ? item.firstChunkAt : null,
          completedAt: typeof item.completedAt === 'number' ? item.completedAt : (typeof item.enqueuedAt === 'number' ? item.enqueuedAt : Date.now()),
          promptTokens: typeof item.promptTokens === 'number' ? item.promptTokens : null,
          completionTokens: typeof item.completionTokens === 'number' ? item.completionTokens : null,
        };
        if (byId.has(normalized.taskId)) continue;
        entries.push(normalized);
        byId.set(normalized.taskId, normalized);
      }
    } catch (err) {
      console.error('[telemetry] failed to load persisted history:', err?.message || err);
    }
  }

  function persistNow() {
    if (!persistPath) return;
    try {
      const dir = path.dirname(persistPath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        savedAt: Date.now(),
        entries: entries.slice(-limit),
      });
      const tmpPath = `${persistPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, persistPath);
    } catch (err) {
      console.error('[telemetry] failed to persist history:', err?.message || err);
    }
  }

  loadPersisted();

  function startTask(meta = {}) {
    const taskId = String(meta.taskId ?? '');
    if (!taskId) {
      throw new Error('telemetry.startTask requires meta.taskId');
    }

    const now = typeof meta.enqueuedAt === 'number' ? meta.enqueuedAt : Date.now();
    const entry = {
      taskId,
      sessionId: meta.sessionId ?? null,
      promptPreview: meta.promptPreview ?? null,
      agentName: meta.agentName ?? null,
      model: meta.model ?? null,
      effort: meta.effort ?? null,
      mode: meta.mode ?? 'cold_webhook',
      status: meta.status ?? 'pending',
      error: meta.error ?? null,
      enqueuedAt: now,
      dispatchedAt: meta.dispatchedAt ?? null,
      claimedAt: meta.claimedAt ?? null,
      firstChunkAt: meta.firstChunkAt ?? null,
      completedAt: meta.completedAt ?? null,
      promptTokens: typeof meta.promptTokens === 'number' ? meta.promptTokens : null,
      completionTokens: typeof meta.completionTokens === 'number' ? meta.completionTokens : null,
    };

    if (byId.has(taskId)) {
      const existing = byId.get(taskId);
      Object.assign(existing, entry);
      return formatEntry(existing);
    }

    entries.push(entry);
    byId.set(taskId, entry);

    while (entries.length > limit) {
      const evicted = entries.shift();
      if (evicted) {
        byId.delete(evicted.taskId);
      }
    }

    return formatEntry(entry);
  }

  function mark(taskId, phase, extra = {}) {
    const entry = byId.get(String(taskId));
    if (!entry) return null;

    const now = Date.now();
    const field = phase ? PHASE_MAP[phase] : null;
    if (field) {
      if (field === 'firstChunkAt') {
        if (entry.firstChunkAt == null) {
          entry.firstChunkAt = now;
        }
      } else {
        entry[field] = now;
      }
    }

    if (extra && typeof extra === 'object') {
      if (extra.promptPreview !== undefined) entry.promptPreview = extra.promptPreview;
      if (extra.mode !== undefined) entry.mode = extra.mode;
      if (extra.sessionId !== undefined) entry.sessionId = extra.sessionId;
      if (extra.agentName !== undefined) entry.agentName = extra.agentName;
      if (extra.model !== undefined) entry.model = extra.model;
      if (extra.effort !== undefined) entry.effort = extra.effort;
      if (extra.status !== undefined) entry.status = extra.status;
      if (extra.error !== undefined) entry.error = extra.error;
      if (typeof extra.promptTokens === 'number') entry.promptTokens = extra.promptTokens;
      if (typeof extra.completionTokens === 'number') entry.completionTokens = extra.completionTokens;
      for (const tsField of ['enqueuedAt', 'dispatchedAt', 'claimedAt', 'firstChunkAt', 'completedAt']) {
        if (typeof extra[tsField] === 'number') {
          if (tsField === 'firstChunkAt' && entry.firstChunkAt != null) continue;
          entry[tsField] = extra[tsField];
        }
      }
    }

    if (field === 'completedAt' || TERMINAL_STATUSES.has(entry.status)) {
      persistNow();
    }

    return formatEntry(entry);
  }

  function getTask(taskId) {
    const entry = byId.get(String(taskId));
    return entry ? formatEntry(entry) : null;
  }

  function snapshot() {
    const recent = entries.slice(-limit).reverse().map(formatEntry);

    /** @type {Record<string, any>} */
    const byMode = {};
    for (const mode of MODES) {
      byMode[mode] = {
        count: 0,
        completed: 0,
        failed: 0,
        queueToClaimMs: [],
        claimToFirstChunkMs: [],
        totalMs: [],
      };
    }

    for (const entry of entries) {
      const mode = MODES.includes(entry.mode) ? entry.mode : 'cold_webhook';
      const bucket = byMode[mode];
      bucket.count += 1;
      if (entry.status === 'completed') bucket.completed += 1;
      if (entry.status === 'failed' || entry.status === 'timeout' || entry.status === 'aborted') {
        bucket.failed += 1;
      }
      const d = computeDurations(entry);
      if (d.queueToClaimMs != null) bucket.queueToClaimMs.push(d.queueToClaimMs);
      if (d.claimToFirstChunkMs != null) bucket.claimToFirstChunkMs.push(d.claimToFirstChunkMs);
      if (d.totalMs != null) bucket.totalMs.push(d.totalMs);
    }

    const summaryByMode = {};
    for (const mode of MODES) {
      const b = byMode[mode];
      summaryByMode[mode] = {
        count: b.count,
        completed: b.completed,
        failed: b.failed,
        queueToClaimMs: summarizeDurations(b.queueToClaimMs),
        claimToFirstChunkMs: summarizeDurations(b.claimToFirstChunkMs),
        totalMs: summarizeDurations(b.totalMs),
      };
    }

    return {
      generatedAt: Date.now(),
      totalRecorded: entries.length,
      summaryByMode,
      recentTasks: recent,
    };
  }

  function flush() {
    persistNow();
  }

  return {
    startTask,
    mark,
    getTask,
    snapshot,
    flush,
  };
}
