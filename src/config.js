import { z } from 'zod';
import { resolveModelRoute } from './models.js';

function blankToUndefined(value) {
  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }
  return value;
}

export function parseWarmPoolTargets(raw) {
  if (raw == null) return [];
  const text = String(raw).trim();
  if (!text) return [];

  const entries = text.split(',');
  const merged = new Map();
  let totalCount = 0;

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    if (!entry) {
      throw new Error('Empty entry in WARM_POOL_TARGETS (expected model:effort:count,...)');
    }
    const parts = entry.split(':').map((p) => p.trim());
    if (parts.length !== 3 || !parts[0] || !parts[2]) {
      throw new Error(`Invalid WARM_POOL_TARGETS entry "${entry}" (expected model:effort:count)`);
    }
    const [rawModel, rawEffort, rawCount] = parts;
    if (!/^\d+$/.test(rawCount)) {
      throw new Error(`Invalid count in WARM_POOL_TARGETS entry "${entry}" (must be an integer 0..12)`);
    }
    const count = Number.parseInt(rawCount, 10);
    if (!Number.isInteger(count) || count < 0 || count > 12) {
      throw new Error(`Invalid count in WARM_POOL_TARGETS entry "${entry}" (must be between 0 and 12)`);
    }

    const route = resolveModelRoute(rawModel, rawEffort || null);
    if (!route) {
      throw new Error(`Unsupported model or reasoning effort in WARM_POOL_TARGETS entry "${entry}"`);
    }

    totalCount += count;
    if (totalCount > 12) {
      throw new Error(`Total WARM_POOL_TARGETS count (${totalCount}) exceeds maximum of 12`);
    }

    if (count === 0) continue;

    const key = `${route.preferredModel}\0${route.reasoningEffort ?? ''}`;
    const existing = merged.get(key);
    if (existing) {
      existing.count += count;
    } else {
      merged.set(key, {
        model: route.preferredModel,
        effort: route.reasoningEffort ?? null,
        count,
      });
    }
  }

  return [...merged.values()].map((slot) => Object.freeze(slot));
}

function intEnv({ defaultValue, min, max }) {
  let schema = z.coerce.number().int();
  if (min !== undefined) schema = schema.min(min);
  if (max !== undefined) schema = schema.max(max);
  return z.preprocess(blankToUndefined, schema.default(defaultValue));
}

function optionalIntEnv({ min, max } = {}) {
  let schema = z.coerce.number().int();
  if (min !== undefined) schema = schema.min(min);
  if (max !== undefined) schema = schema.max(max);
  return z.preprocess(blankToUndefined, schema.optional());
}

function stringEnv(defaultValue) {
  return z.preprocess(blankToUndefined, z.string().trim().min(1).default(defaultValue));
}

const httpsOriginSchema = z
  .string()
  .trim()
  .refine((raw) => {
    if (!raw || raw.endsWith('/')) return false;
    try {
      const parsed = new URL(raw);
      return (
        parsed.protocol === 'https:' &&
        parsed.origin === raw &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash
      );
    } catch {
      return false;
    }
  }, 'PUBLIC_URL must be a valid https origin without trailing slash, path, query, or hash');

const eventKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'EVENT_KEY must be a 43-character base64url-encoded 32-byte key')
  .refine((val) => Buffer.from(val, 'base64url').length === 32, 'EVENT_KEY must decode to exactly 32 bytes');

const configSchema = z.object({
  PUBLIC_URL: httpsOriginSchema,
  API_KEY: z.string().trim().min(32, 'API_KEY must be at least 32 characters'),
  OWNER_CODE: z.string().trim().min(32, 'OWNER_CODE must be at least 32 characters'),
  EVENT_KEY: eventKeySchema,

  PORT: intEnv({ defaultValue: 8787, min: 1, max: 65535 }),
  HOST: stringEnv('127.0.0.1'),

  TURN_TIMEOUT_MS: intEnv({ defaultValue: 600000, min: 5000 }),
  CLAIM_TIMEOUT_MS: intEnv({ defaultValue: 150000, min: 1000 }),
  POLL_WAIT_MS: intEnv({ defaultValue: 35000, min: 1000 }),
  TOOL_SHORT_WAIT_MS: intEnv({ defaultValue: 25000, min: 100 }),
  TOOL_POLL_WAIT_MS: intEnv({ defaultValue: 40000, min: 1000 }),

  WARM_POOL_SIZE: intEnv({ defaultValue: 1, min: 0, max: 12 }),
  WARM_POOL_MODEL: stringEnv('gpt-6.3-astra'),
  WARM_POOL_EFFORT: stringEnv('low'),
  WARM_POOL_TARGETS: z.preprocess(blankToUndefined, z.string().trim().optional()),
  WARM_IDLE_MAX_POLLS: intEnv({ defaultValue: 15, min: 1 }),
  WARM_ACTIVE_WINDOW_MS: intEnv({ defaultValue: 600000, min: 10000 }),
  WARM_REPLENISH_STAGGER_MS: intEnv({ defaultValue: 800, min: 0, max: 10000 }),
  REPLENISH_TTL_MS: optionalIntEnv({ min: 1 }),

  MAX_CONCURRENT_TASKS: intEnv({ defaultValue: 32, min: 1 }),
  MAX_TOOL_CALLS: intEnv({ defaultValue: 128, min: 1 }),
  SESSION_QUEUE_WAIT_MS: intEnv({ defaultValue: 120000, min: 1000 }),
});

export function loadConfig(env = process.env) {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid pulse-relay configuration: ${details}`);
  }

  let warmPoolTargets;
  if (parsed.data.WARM_POOL_TARGETS !== undefined) {
    try {
      warmPoolTargets = parseWarmPoolTargets(parsed.data.WARM_POOL_TARGETS);
    } catch (err) {
      throw new Error(`Invalid pulse-relay configuration: WARM_POOL_TARGETS: ${err.message}`);
    }
  } else if (parsed.data.WARM_POOL_SIZE > 0) {
    const route = resolveModelRoute(parsed.data.WARM_POOL_MODEL, parsed.data.WARM_POOL_EFFORT);
    if (!route) {
      throw new Error(
        `Invalid pulse-relay configuration: unsupported WARM_POOL_MODEL (${parsed.data.WARM_POOL_MODEL}) or WARM_POOL_EFFORT (${parsed.data.WARM_POOL_EFFORT})`
      );
    }
    warmPoolTargets = [
      Object.freeze({
        model: route.preferredModel,
        effort: route.reasoningEffort,
        count: parsed.data.WARM_POOL_SIZE,
      }),
    ];
  } else {
    warmPoolTargets = [];
  }

  return Object.freeze({
    ...parsed.data,
    warmPoolTargets: Object.freeze(warmPoolTargets),
  });
}
