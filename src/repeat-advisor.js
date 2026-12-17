import { createHash } from 'node:crypto';

const DEFAULT_LIMIT = 2;
const DEFAULT_CAPACITY = 256;
const DEFAULT_TTL_MS = 60_000;
const IGNORED_ARG_KEYS = new Set(['requestId', 'idempotency_key']);

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (IGNORED_ARG_KEYS.has(key)) continue;
    out[key] = canonicalize(value[key]);
  }
  return out;
}

export function argumentFingerprint(args) {
  let encoded;
  try {
    encoded = JSON.stringify(canonicalize(args && typeof args === 'object' ? args : {}));
  } catch {
    encoded = String(args);
  }
  return createHash('sha256').update(encoded || '{}', 'utf8').digest('hex').slice(0, 24);
}

/**
 * Bounded non-blocking repeat-failure advisor inspired by coding-tools-mcp's RepeatFailureBreaker.
 * Never refuses execution, but attaches a clear repeat warning when the same (tool, args) fails >= limit times.
 */
export class RepeatFailureAdvisor {
  constructor({ limit = DEFAULT_LIMIT, capacity = DEFAULT_CAPACITY, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
    this.limit = Math.max(2, Number(limit) || DEFAULT_LIMIT);
    this.capacity = Math.max(16, Number(capacity) || DEFAULT_CAPACITY);
    this.ttlMs = Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.now = now;
    /** @type {Map<string, { counts: Map<string, number>, lastAt: number }>} */
    this.entries = new Map();
  }

  #key(toolName, args) {
    return `${toolName}\0${argumentFingerprint(args)}`;
  }

  #getLive(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() - entry.lastAt > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  recordSuccess(toolName, args) {
    if (!toolName) return;
    this.entries.delete(this.#key(toolName, args));
  }

  recordFailure(toolName, args, errorCode = 'TOOL_ERROR') {
    if (!toolName) return { count: 0, warning: null };
    const code = String(errorCode || 'TOOL_ERROR');
    const key = this.#key(toolName, args);
    const now = this.now();

    let entry = this.#getLive(key);
    if (!entry) {
      entry = { counts: new Map(), lastAt: now };
    } else {
      this.entries.delete(key);
    }

    const nextCount = (entry.counts.get(code) || 0) + 1;
    entry.counts.set(code, nextCount);
    entry.lastAt = now;
    this.entries.set(key, entry);

    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }

    if (nextCount >= this.limit) {
      return {
        count: nextCount,
        warning: `Repeat warning: ${toolName} has failed ${nextCount} times recently with identical arguments (${code}). Do not repeat this call unchanged; inspect the error and adjust arguments or next action.`,
      };
    }

    return { count: nextCount, warning: null };
  }
}
