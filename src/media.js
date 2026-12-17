const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const MAX_IMAGE_BASE64_CHARS = 12 * 1024 * 1024; // ~9MB binary
const MAX_IMAGES_PER_TURN = 8;

export function normalizeImageMime(raw) {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase().split(';')[0];
  if (lower === 'image/jpg') return 'image/jpeg';
  return ALLOWED_IMAGE_MIMES.has(lower) ? lower : null;
}

export function parseImageDataUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('data:')) return null;
  const comma = uri.indexOf(',');
  if (comma < 0) return null;
  const header = uri.slice(5, comma);
  if (!/;base64/i.test(header)) return null;
  const mimeType = normalizeImageMime(header.split(';')[0]);
  if (!mimeType) return null;
  const data = uri.slice(comma + 1).replace(/\s+/g, '');
  if (!data || data.length > MAX_IMAGE_BASE64_CHARS) return null;
  return { mimeType, data };
}

export function extractPartImage(part) {
  if (!part || typeof part !== 'object') return null;

  // OpenAI Chat / Responses format: { type: 'image_url' | 'input_image', image_url: '...' | { url: '...' } }
  if (part.type === 'image_url' || part.type === 'input_image') {
    const url = typeof part.image_url === 'string'
      ? part.image_url
      : part.image_url?.url || part.url || '';
    return parseImageDataUri(url);
  }

  // MCP / Anthropic style: { type: 'image', data, mimeType } or { type: 'image', source: { type: 'base64', media_type, data } }
  if (part.type === 'image') {
    if (typeof part.data === 'string') {
      const mimeType = normalizeImageMime(part.mimeType || part.media_type || 'image/png');
      if (mimeType && part.data.length > 0 && part.data.length <= MAX_IMAGE_BASE64_CHARS) {
        return { mimeType, data: part.data };
      }
    }
    if (part.source?.type === 'base64' && typeof part.source.data === 'string') {
      const mimeType = normalizeImageMime(part.source.media_type || 'image/png');
      if (mimeType && part.source.data.length > 0 && part.source.data.length <= MAX_IMAGE_BASE64_CHARS) {
        return { mimeType, data: part.source.data };
      }
    }
  }

  return null;
}

export function extractRichContentAndImages(content) {
  if (content == null) return { text: '', images: [] };
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: String(content), images: [] };

  const parts = [];
  const images = [];
  for (const part of content) {
    if (part == null) continue;
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (typeof part !== 'object') {
      parts.push(String(part));
      continue;
    }

    const type = part.type;
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof part.text === 'string') {
        parts.push(part.text);
      } else if (part.text && typeof part.text.value === 'string') {
        parts.push(part.text.value);
      }
      continue;
    }

    const img = extractPartImage(part);
    if (img) {
      if (images.length < MAX_IMAGES_PER_TURN) {
        images.push(img);
        parts.push(`[Image #${images.length} attached (${img.mimeType}) — see MCP image block]`);
      } else {
        parts.push(`[Image attached (${img.mimeType}) — omitted due to per-turn limit]`);
      }
      continue;
    }

    if (type === 'image_url' || type === 'input_image') {
      const url = typeof part.image_url === 'string'
        ? part.image_url
        : part.image_url?.url || part.url || '';
      const label = url.startsWith('data:')
        ? 'inline data URI'
        : url
          ? url.slice(0, 120)
          : 'embedded';
      parts.push(`[Image attached: ${label}]`);
    } else if (type === 'input_audio') {
      parts.push('[Audio attached]');
    } else if (type === 'input_file') {
      parts.push(`[File attached: ${part.filename || part.file_id || 'embedded'}]`);
    } else if (type === 'refusal' && typeof part.refusal === 'string') {
      parts.push(part.refusal);
    } else if (typeof part.text === 'string') {
      parts.push(part.text);
    } else {
      parts.push(`[Unsupported content block: ${type || 'unknown'}]`);
    }
  }

  return { text: parts.join('\n'), images };
}

export function collectTurnImages(messages, maxImages = MAX_IMAGES_PER_TURN) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  // Prefer images from the latest user/tool messages (tail of conversation)
  const collected = [];
  for (let i = messages.length - 1; i >= 0 && collected.length < maxImages; i -= 1) {
    const msg = messages[i];
    if (!msg || !Array.isArray(msg.images) || msg.images.length === 0) continue;
    for (let j = msg.images.length - 1; j >= 0 && collected.length < maxImages; j -= 1) {
      const img = msg.images[j];
      if (img && img.mimeType && img.data) {
        collected.unshift(img);
      }
    }
    // Stop once we pass the last assistant turn so older turn images aren't resent redundantly
    if (msg.role === 'assistant') break;
  }
  return collected;
}

export function stripImagesFromMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    if (!m || typeof m !== 'object' || !('images' in m)) return m;
    const { images: _ignored, ...rest } = m;
    return rest;
  });
}
