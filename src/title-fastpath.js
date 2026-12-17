function truncateChars(str, maxLen) {
  return Array.from(String(str || '').replace(/\s+/g, ' ').trim()).slice(0, maxLen).join('');
}

function lastUserText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      return m.content.trim();
    }
  }
  return '';
}

function combinedPromptText(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const parts = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string' && m.content.trim()) {
      parts.push(m.content.trim());
    }
  }
  return parts.join('\n');
}

/**
 * Detect background session-title generation prompts sent automatically by
 * Codex, DSH, OpenCode, Claude Code, etc., and return an immediate local title
 * without waking Dot or consuming a warm-pool slot.
 *
 * Returns null for all normal user conversations.
 */
export function maybeLocalTitleReply(messages, { responseFormat = null, hasTools = false } = {}) {
  if (hasTools || !Array.isArray(messages) || messages.length === 0) return null;
  // Never intercept multi-turn conversations or tool-receipt turns
  const nonSystem = messages.filter((m) => m && m.role !== 'system' && m.role !== 'developer');
  if (nonSystem.length !== 1 || nonSystem[0].role !== 'user') return null;

  const userText = lastUserText(messages);
  const fullText = combinedPromptText(messages);
  if (!userText) return null;

  // 1. DSH title prompt
  const dshMatch = /^Generate the session title from this JSON array of human messages:\s*(\[[\s\S]*\])$/.exec(userText);
  if (dshMatch) {
    let title = '新对话';
    try {
      const arr = JSON.parse(dshMatch[1]);
      const first = Array.isArray(arr)
        ? arr.find((v) => typeof v === 'string' && v.trim() && !v.startsWith('<system-reminder>'))
        : null;
      if (first) title = truncateChars(first, 28) || '新对话';
    } catch {}
    return title;
  }

  // 2. Codex title prompt
  if (
    fullText.includes('You will be presented with a user prompt, and your job is to provide a short title for a task') ||
    fullText.includes('Fill the structured title field')
  ) {
    const promptMatch = /\nUser prompt:\s*([\s\S]+)$/.exec(fullText);
    if (promptMatch) {
      const cleanQ = promptMatch[1].replace(/\s+/g, ' ').trim();
      const title = truncateChars(cleanQ || '新对话', 32) || '新对话';
      const description = truncateChars(cleanQ || title, 96) || title;
      const wantJson =
        responseFormat?.type === 'json_schema' ||
        responseFormat?.type === 'json_object' ||
        fullText.includes('Fill the structured title field');
      return wantJson ? JSON.stringify({ title, description }) : title;
    }
  }

  // 3. Claude Code / OpenCode / Cherry Studio short title prompts
  const genericTitlePatterns = [
    /^Please write a 5-10 word title for the following conversation:\s*([\s\S]+)$/i,
    /^Generate a concise(?:, short)? title (?:for|summarizing) (?:this|the following) conversation[^:\n]*:\s*([\s\S]+)$/i,
    /^Summarize this (?:coding )?conversation in under \d+ characters[^:\n]*:\s*([\s\S]+)$/i,
  ];
  for (const rx of genericTitlePatterns) {
    const m = rx.exec(userText);
    if (m) {
      const candidate = truncateChars(m[1], 32);
      return candidate || '新对话';
    }
  }

  return null;
}
