import { randomUUID } from 'node:crypto';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { resolveModelRoute } from './models.js';
import { extractRichContentAndImages } from './media.js';
import { maybeLocalTitleReply } from './title-fastpath.js';

const SSE_KEEPALIVE_MS = 10_000;

function extractSystemText(system) {
  if (typeof system === 'string') return system.trim();
  if (!Array.isArray(system)) return '';
  return system
    .map((block) => {
      if (typeof block === 'string') return block;
      if (block && typeof block === 'object' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function translateClaudeMessages(system, rawMessages) {
  const messages = [];
  const sysText = extractSystemText(system);
  if (sysText) {
    messages.push({ role: 'system', content: sysText });
  }

  if (!Array.isArray(rawMessages)) return messages;

  for (const msg of rawMessages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';

    if (typeof msg.content === 'string') {
      messages.push({ role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) continue;

    if (role === 'assistant') {
      const textParts = [];
      const toolCalls = [];
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
            type: 'function',
            function: {
              name: block.name || 'unknown_tool',
              arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
            },
          });
        }
      }
      const out = { role: 'assistant', content: textParts.join('\n') };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    // User message may contain regular text/image blocks and/or tool_result blocks
    const regularBlocks = [];
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') {
        if (typeof block === 'string') regularBlocks.push({ type: 'text', text: block });
        continue;
      }
      if (block.type === 'tool_result') {
        const callId = block.tool_use_id || '';
        const { text, images } = extractRichContentAndImages(block.content);
        const toolMsg = {
          role: 'tool',
          tool_call_id: callId,
          content: text || (block.is_error ? 'Tool execution error' : ''),
        };
        if (images.length > 0) toolMsg.images = images;
        messages.push(toolMsg);
      } else {
        regularBlocks.push(block);
      }
    }

    if (regularBlocks.length > 0) {
      const { text, images } = extractRichContentAndImages(regularBlocks);
      const userMsg = { role: 'user', content: text };
      if (images.length > 0) userMsg.images = images;
      messages.push(userMsg);
    }
  }

  return messages;
}

function translateClaudeTools(rawTools) {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const out = [];
  for (const tool of rawTools) {
    if (!tool || typeof tool !== 'object' || !tool.name) continue;
    out.push({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        parameters: tool.input_schema || { type: 'object', properties: {} },
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

function translateClaudeToolChoice(toolChoice) {
  if (!toolChoice || typeof toolChoice !== 'object') return undefined;
  if (toolChoice.type === 'auto') return 'auto';
  if (toolChoice.type === 'any') return 'required';
  if (toolChoice.type === 'none') return 'none';
  if (toolChoice.type === 'tool' && toolChoice.name) {
    return { type: 'function', function: { name: toolChoice.name } };
  }
  return undefined;
}

function extractClaudeSessionId(req, body) {
  const candidates = [
    req.get('x-session-id'),
    req.get('session_id'),
    req.get('x-codex-session-id'),
    body?.metadata?.session_id,
    body?.metadata?.user_id,
    body?.session_id,
    body?.prompt_cache_key,
  ];
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (/^\$\{[^}]+\}$/.test(trimmed) || /^\{\{[^}]+\}\}$/.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

function parseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

function claudeErrorType(status) {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 503 || status === 504) return 'overloaded_error';
  return 'api_error';
}

function sendClaudeError(res, status, message) {
  return res.status(status).json({
    type: 'error',
    error: {
      type: claudeErrorType(status),
      message,
    },
  });
}

function estimateTokens(messages) {
  let total = 0;
  for (const m of messages) {
    if (!m) continue;
    total += 4;
    if (typeof m.content === 'string' && m.content) {
      total += encode(m.content).length;
    }
    if (Array.isArray(m.tool_calls)) {
      total += encode(JSON.stringify(m.tool_calls)).length;
    }
  }
  return Math.max(1, total);
}

function writeClaudeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendQuickClaudeReply(res, { msgId, model, text, stream, inputTokens }) {
  const outputTokens = Math.max(1, encode(text).length);
  if (!stream) {
    return res.status(200).json({
      id: msgId,
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    });
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  writeClaudeSse(res, 'message_start', {
    type: 'message_start',
    message: {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 0 },
    },
  });
  writeClaudeSse(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  writeClaudeSse(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  });
  writeClaudeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  writeClaudeSse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  writeClaudeSse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

export function installClaudeApi(app, scheduler, config) {
  const handleCountTokens = (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return sendClaudeError(res, 400, 'Request body must be a JSON object');
    }
    const messages = translateClaudeMessages(body.system, body.messages);
    return res.status(200).json({ input_tokens: estimateTokens(messages) });
  };

  const handleMessages = async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return sendClaudeError(res, 400, 'Request body must be a JSON object');
    }

    const rawModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'gpt-auto';
    // Resolve requested model; smoothly fall back to default route for Claude model names (e.g. claude-sonnet-4-5)
    let route = resolveModelRoute(rawModel);
    if (!route) {
      route = resolveModelRoute(config?.WARM_POOL_MODEL || 'gpt-6.3-astra', 'high') || resolveModelRoute('gpt-auto');
    }

    const messages = translateClaudeMessages(body.system, body.messages);
    const hasNonSystem = messages.some((m) => m.role !== 'system' && m.role !== 'developer');
    if (messages.length === 0 || !hasNonSystem) {
      return sendClaudeError(res, 400, 'Field "messages" must contain at least one non-system message');
    }

    const tools = translateClaudeTools(body.tools);
    const toolChoice = translateClaudeToolChoice(body.tool_choice);
    const stream = Boolean(body.stream);
    const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 24)}`;

    // Local fast-path for background session title generation
    const quickTitle = maybeLocalTitleReply(messages, { hasTools: Boolean(tools?.length) });
    if (quickTitle !== null) {
      return sendQuickClaudeReply(res, {
        msgId,
        model: rawModel,
        text: quickTitle,
        stream,
        inputTokens: estimateTokens(messages),
      });
    }

    const explicitSid = extractClaudeSessionId(req, body);
    const sessionId =
      explicitSid ||
      scheduler.resolveImplicitSessionId?.(messages, route.canonicalId) ||
      `ephemeral_${randomUUID()}`;
    const rememberImplicit = (content, boundSessionId) => {
      if (!explicitSid && content) {
        scheduler.rememberImplicitSession?.(messages, content, boundSessionId || sessionId, route.canonicalId);
      }
    };

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    if (!stream) {
      try {
        const result = await scheduler.submit({
          sessionId,
          model: route.canonicalId,
          reasoningEffort: route.reasoningEffort,
          messages,
          tools,
          toolChoice,
          stream: false,
          signal: abortController.signal,
        });

        if (result?.ok) rememberImplicit(result.content, result.sessionId);
        if (res.writableEnded || res.destroyed) return;

        if (!result?.ok) {
          return sendClaudeError(res, result?.status || 502, result?.error || 'Upstream execution failed');
        }

        const content = [];
        const text = result.content ?? '';
        const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
        if (!hasToolCalls || text.length > 0) {
          content.push({ type: 'text', text });
        }
        if (hasToolCalls) {
          for (const tc of result.toolCalls) {
            const id = tc.id || tc.callId || tc.call_id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
            const name = tc.function?.name || tc.name || 'unknown_tool';
            const input = parseToolArgs(tc.function?.arguments ?? tc.arguments ?? tc.args);
            content.push({ type: 'tool_use', id, name, input });
          }
        }

        return res.status(200).json({
          id: msgId,
          type: 'message',
          role: 'assistant',
          model: rawModel,
          content,
          stop_reason: hasToolCalls ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: Number(result.usage?.prompt_tokens ?? estimateTokens(messages)),
            output_tokens: Number(result.usage?.completion_tokens ?? 0),
          },
        });
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        return sendClaudeError(res, 500, err?.message || 'Internal server error');
      }
    }

    // Streaming Anthropic SSE
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        writeClaudeSse(res, 'ping', { type: 'ping' });
      }
    }, SSE_KEEPALIVE_MS);
    keepalive.unref?.();

    const inputTokens = estimateTokens(messages);
    writeClaudeSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: rawModel,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    });

    let nextIndex = 0;
    let thinkingIdx = null;
    let textIdx = null;
    let streamedText = false;

    const closeThinkingIfOpen = () => {
      if (thinkingIdx !== null) {
        writeClaudeSse(res, 'content_block_stop', { type: 'content_block_stop', index: thinkingIdx });
        thinkingIdx = null;
      }
    };

    const ensureTextOpen = () => {
      if (textIdx !== null) return;
      closeThinkingIfOpen();
      textIdx = nextIndex++;
      writeClaudeSse(res, 'content_block_start', {
        type: 'content_block_start',
        index: textIdx,
        content_block: { type: 'text', text: '' },
      });
    };

    try {
      const result = await scheduler.submit({
        sessionId,
        model: route.canonicalId,
        reasoningEffort: route.reasoningEffort,
        messages,
        tools,
        toolChoice,
        stream: true,
        signal: abortController.signal,
        onDelta: (chunk) => {
          if (!chunk || res.writableEnded || res.destroyed) return;
          if (typeof chunk === 'object' && chunk.type === 'reasoning') {
            if (!chunk.text || textIdx !== null) return;
            if (thinkingIdx === null) {
              thinkingIdx = nextIndex++;
              writeClaudeSse(res, 'content_block_start', {
                type: 'content_block_start',
                index: thinkingIdx,
                content_block: { type: 'thinking', thinking: '' },
              });
            }
            writeClaudeSse(res, 'content_block_delta', {
              type: 'content_block_delta',
              index: thinkingIdx,
              delta: { type: 'thinking_delta', thinking: chunk.text },
            });
            return;
          }
          const deltaText = typeof chunk === 'string' ? chunk : chunk.text;
          if (!deltaText) return;
          streamedText = true;
          ensureTextOpen();
          writeClaudeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: textIdx,
            delta: { type: 'text_delta', text: deltaText },
          });
        },
      });

      if (result?.ok) rememberImplicit(result.content, result.sessionId);
      if (res.writableEnded || res.destroyed) return;

      if (!result?.ok) {
        writeClaudeSse(res, 'error', {
          type: 'error',
          error: {
            type: claudeErrorType(result?.status || 502),
            message: result?.error || 'Upstream execution failed',
          },
        });
        res.end();
        return;
      }

      closeThinkingIfOpen();
      const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
      const finalText = result.content ?? '';

      if (!streamedText && (!hasToolCalls || finalText.length > 0)) {
        ensureTextOpen();
        if (finalText.length > 0) {
          writeClaudeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: textIdx,
            delta: { type: 'text_delta', text: finalText },
          });
        }
      }
      if (textIdx !== null) {
        writeClaudeSse(res, 'content_block_stop', { type: 'content_block_stop', index: textIdx });
        textIdx = null;
      }

      if (hasToolCalls) {
        for (const tc of result.toolCalls) {
          const idx = nextIndex++;
          const id = tc.id || tc.callId || tc.call_id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
          const name = tc.function?.name || tc.name || 'unknown_tool';
          const inputObj = parseToolArgs(tc.function?.arguments ?? tc.arguments ?? tc.args);
          const inputJson = JSON.stringify(inputObj);
          writeClaudeSse(res, 'content_block_start', {
            type: 'content_block_start',
            index: idx,
            content_block: { type: 'tool_use', id, name, input: {} },
          });
          writeClaudeSse(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'input_json_delta', partial_json: inputJson },
          });
          writeClaudeSse(res, 'content_block_stop', { type: 'content_block_stop', index: idx });
        }
      }

      writeClaudeSse(res, 'message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: hasToolCalls ? 'tool_use' : 'end_turn',
          stop_sequence: null,
        },
        usage: {
          output_tokens: Number(result.usage?.completion_tokens ?? 0),
        },
      });
      writeClaudeSse(res, 'message_stop', { type: 'message_stop' });
      res.end();
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        writeClaudeSse(res, 'error', {
          type: 'error',
          error: {
            type: 'api_error',
            message: err?.message || 'Internal server error',
          },
        });
        res.end();
      }
    } finally {
      clearInterval(keepalive);
    }
  };

  app.post('/v1/messages', handleMessages);
  app.post('/v1/messages/count_tokens', handleCountTokens);
  app.post('/claude/v1/messages', handleMessages);
  app.post('/claude/v1/messages/count_tokens', handleCountTokens);
}
