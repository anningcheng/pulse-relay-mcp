const ALL_EFFORTS_ORDERED = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

export const MODEL_SPECS = Object.freeze({
  'gpt-6.3-astra': Object.freeze({
    id: 'gpt-6.3-astra',
    preferredModel: 'gpt-6.3-astra',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
    defaultEffort: 'low',
  }),
  'gpt-6.2-sol': Object.freeze({
    id: 'gpt-6.2-sol',
    preferredModel: 'gpt-6.2-sol',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'medium',
  }),
  'gpt-6.2-astra': Object.freeze({
    id: 'gpt-6.2-astra',
    preferredModel: 'gpt-6.2-astra',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'high',
  }),
  'gpt-6.1-terra': Object.freeze({
    id: 'gpt-6.1-terra',
    preferredModel: 'gpt-6.1-terra',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'medium',
  }),
  'gpt-6.1-sol': Object.freeze({
    id: 'gpt-6.1-sol',
    preferredModel: 'gpt-6.1-sol',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'medium',
  }),
  'gpt-6-astra': Object.freeze({
    id: 'gpt-6-astra',
    preferredModel: 'gpt-6-astra',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'high',
  }),
  'gpt-6-sol': Object.freeze({
    id: 'gpt-6-sol',
    preferredModel: 'gpt-6-sol',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
    defaultEffort: 'medium',
  }),
  'gpt-6-luna': Object.freeze({
    id: 'gpt-6-luna',
    preferredModel: 'gpt-6-luna',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    defaultEffort: 'low',
  }),
  'gpt-5.6-luna': Object.freeze({
    id: 'gpt-5.6-luna',
    preferredModel: 'gpt-5.6-luna',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    defaultEffort: 'low',
  }),
  'gpt-5.5': Object.freeze({
    id: 'gpt-5.5',
    preferredModel: 'gpt-5.5',
    efforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
    defaultEffort: 'medium',
  }),
});

export const MODELS = Object.freeze([
  Object.freeze({
    id: 'gpt-auto',
    preferredModel: 'auto',
    efforts: Object.freeze([...ALL_EFFORTS_ORDERED]),
    defaultEffort: null,
  }),
  ...Object.values(MODEL_SPECS),
]);

const FEATURED_ALIAS_IDS = Object.freeze([
  'gpt-6.3-astra-low',
  'gpt-6.3-astra-medium',
  'gpt-6.3-astra-high',
  'gpt-6.3-astra-xhigh',
  'gpt-6.3-astra-max',
  'gpt-6.3-astra-ultra',
  'gpt-6.3-astra-persistent',
  'gpt-6.2-sol-ultra',
  'gpt-6.2-astra-ultra',
  'gpt-6.1-terra-ultra',
  'gpt-6-sol-ultra',
]);

function normalizeRawEffort(effort) {
  if (typeof effort !== 'string') return null;
  const cleaned = effort.trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned === 'none' || cleaned === 'minimal') return 'low';
  if (ALL_EFFORTS_ORDERED.includes(cleaned)) return cleaned;
  return null;
}

function clampEffortForSpec(spec, requestedEffort) {
  const normalized = normalizeRawEffort(requestedEffort);
  if (!normalized) return spec.defaultEffort;
  if (spec.efforts.includes(normalized)) return normalized;

  const requestedIdx = ALL_EFFORTS_ORDERED.indexOf(normalized);
  if (requestedIdx === -1) return spec.defaultEffort;

  // Clamp down to the highest effort supported by this model
  for (let i = requestedIdx - 1; i >= 0; i -= 1) {
    if (spec.efforts.includes(ALL_EFFORTS_ORDERED[i])) {
      return ALL_EFFORTS_ORDERED[i];
    }
  }
  return spec.defaultEffort;
}

export function listModelIds() {
  const ids = new Set(['gpt-auto', ...Object.keys(MODEL_SPECS), ...FEATURED_ALIAS_IDS]);
  return Array.from(ids);
}

export function resolveModelRoute(rawModel, explicitEffort = null) {
  if (typeof rawModel !== 'string') return null;
  const normalized = rawModel.trim().toLowerCase();
  if (!normalized) return null;

  const hasExplicitEffort =
    explicitEffort !== null &&
    explicitEffort !== undefined &&
    (typeof explicitEffort !== 'string' || explicitEffort.trim() !== '');
  const normalizedExplicitEffort = hasExplicitEffort ? normalizeRawEffort(explicitEffort) : null;
  if (hasExplicitEffort && !normalizedExplicitEffort) {
    return null;
  }

  if (normalized === 'gpt-auto' || normalized === 'auto') {
    return {
      model: 'auto',
      preferredModel: 'auto',
      reasoningEffort: normalizedExplicitEffort,
      canonicalId: 'gpt-auto',
    };
  }

  // Direct base model match
  if (Object.hasOwn(MODEL_SPECS, normalized)) {
    const spec = MODEL_SPECS[normalized];
    const effort = clampEffortForSpec(spec, normalizedExplicitEffort);
    return {
      model: spec.id,
      preferredModel: spec.preferredModel,
      reasoningEffort: effort,
      canonicalId: `${spec.id}-${effort}`,
    };
  }

  // Suffixed alias match: <baseModel>-<effort>
  const lastDash = normalized.lastIndexOf('-');
  if (lastDash > 0) {
    const baseCandidate = normalized.slice(0, lastDash);
    const suffixCandidate = normalized.slice(lastDash + 1);
    if (Object.hasOwn(MODEL_SPECS, baseCandidate)) {
      const spec = MODEL_SPECS[baseCandidate];
      if (spec.efforts.includes(suffixCandidate)) {
        const effort = hasExplicitEffort
          ? clampEffortForSpec(spec, normalizedExplicitEffort)
          : suffixCandidate;
        return {
          model: spec.id,
          preferredModel: spec.preferredModel,
          reasoningEffort: effort,
          canonicalId: `${spec.id}-${effort}`,
        };
      }
    }
  }

  return null;
}
