import { randomUUID } from 'node:crypto';
import { listModelIds, resolveModelRoute } from './models.js';
import { extractRichContentAndImages } from './media.js';
import { maybeLocalTitleReply } from './title-fastpath.js';

const MODEL_CREATED_TS = 1735689600;
const SSE_KEEPALIVE_MS = 10_000;

function normalizeMessages(rawMessages) {
  const normalized = [];
  for (const msg of rawMessages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = typeof msg.role === 'string' ? msg.role : 'user';
    const { text, images } = extractRichContentAndImages(msg.content);
    const out = {
      role,
      content: text,
    };
    if (images.length > 0) {
      out.images = images;
    }
    if (typeof msg.name === 'string' && msg.name) {
      out.name = msg.name;
    }
    if (typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      out.tool_call_id = msg.tool_call_id;
    }
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      out.tool_calls = msg.tool_calls;
    }
    normalized.push(out);
  }
  return normalized;
}

function normalizeToolCall(tc, index = 0) {
  const id = tc.id || tc.callId || tc.call_id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const name = tc.function?.name || tc.name || 'unknown_tool';
  const rawArgs = tc.function?.arguments ?? tc.arguments ?? tc.args ?? {};
  const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
  return {
    index,
    id,
    type: 'function',
    function: {
      name,
      arguments: args,
    },
  };
}

function normalizeUsage(usage) {
  const promptTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const completionTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  const totalTokens = Number(usage?.total_tokens ?? (promptTokens + completionTokens));
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
  };
}

function statusToErrorType(status) {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 504) return 'timeout_error';
  return 'server_error';
}

function extractExplicitSessionId(req, body) {
  const candidates = [
    req.get('x-session-id'),
    req.get('session_id'),
    req.get('x-codex-session-id'),
    body?.x_session_id,
    body?.['x-session-id'],
    body?.session_id,
    body?.prompt_cache_key,
    body?.metadata?.session_id,
  ];
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    // Ignore unresolved template placeholders like "${sessionId}" or "{{sessionId}}"
    if (/^\$\{[^}]+\}$/.test(trimmed) || /^\{\{[^}]+\}\}$/.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

function resolveSessionId(req, body, scheduler, messages, model) {
  const explicit = extractExplicitSessionId(req, body);
  if (explicit) return explicit;
  const implicit = scheduler?.resolveImplicitSessionId?.(messages, model);
  if (implicit) return implicit;
  return `ephemeral_${randomUUID()}`;
}

function hasExplicitSession(req, body) {
  return extractExplicitSessionId(req, body) !== null;
}

export function installChatApi(app, scheduler, _config) {
  app.get('/v1/models', (_req, res) => {
    const models = listModelIds().map((id) => ({
      id,
      object: 'model',
      created: MODEL_CREATED_TS,
      owned_by: 'pulse-relay',
      modalities: {
        input: ['text', 'image'],
        output: ['text'],
      },
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
      capabilities: {
        vision: true,
        attachment: true,
        tool_calling: true,
        toolcall: true,
        reasoning: true,
        input: { text: true, image: true },
        output: { text: true },
      },
      architecture: {
        modality: 'text+image->text',
        input_modalities: ['text', 'image'],
        output_modalities: ['text'],
      },
    }));
    res.json({
      object: 'list',
      data: models,
    });
  });

  app.post('/v1/chat/completions', async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({
        error: {
          message: 'Request body must be a JSON object',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_body',
        },
      });
    }

    const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!rawModel) {
      return res.status(400).json({
        error: {
          message: 'Missing required field: model',
          type: 'invalid_request_error',
          param: 'model',
          code: 'missing_model',
        },
      });
    }

    const explicitEffort = body.reasoning_effort ?? body.reasoning?.effort ?? undefined;
    const route = resolveModelRoute(rawModel, explicitEffort);
    if (!route) {
      return res.status(400).json({
        error: {
          message: `Unknown model or unsupported reasoning effort: ${rawModel}`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      });
    }

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return res.status(400).json({
        error: {
          message: 'Field "messages" must be a non-empty array',
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages',
        },
      });
    }

    const messages = normalizeMessages(body.messages);
    if (messages.length === 0) {
      return res.status(400).json({
        error: {
          message: 'Field "messages" must contain at least one valid message object',
          type: 'invalid_request_error',
          param: 'messages',
          code: 'invalid_messages',
        },
      });
    }
    const sessionId = resolveSessionId(req, body, scheduler, messages, route.canonicalId);
    const explicitSession = hasExplicitSession(req, body);
    const rememberImplicit = (content, boundSessionId) => {
      if (!explicitSession && content) {
        scheduler.rememberImplicitSession?.(messages, content, boundSessionId || sessionId, route.canonicalId);
      }
    };
    const stream = Boolean(body.stream);
    const includeUsage = Boolean(body.stream_options?.include_usage);
    const tools = Array.isArray(body.tools) ? body.tools : undefined;

    // Local 1ms fast-path for background session title generation
    const quickTitle = maybeLocalTitleReply(messages, {
      responseFormat: body.response_format,
      hasTools: Boolean(tools?.length),
    });
    if (quickTitle !== null) {
      const completionId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      if (!stream) {
        return res.status(200).json({
          id: completionId,
          object: 'chat.completion',
          created,
          model: route.canonicalId,
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: quickTitle },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      }
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: route.canonicalId,
        choices: [{ index: 0, delta: { role: 'assistant', content: quickTitle }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: route.canonicalId,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const toolChoice = body.tool_choice;

    const completionId = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const created = Math.floor(Date.now() / 1000);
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
          const status = result?.status || 502;
          return res.status(status).json({
            error: {
              message: result?.error || 'Upstream execution failed',
              type: statusToErrorType(status),
              param: null,
              code: null,
            },
          });
        }

        const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
        const message = hasToolCalls
          ? {
              role: 'assistant',
              content: result.content || null,
              tool_calls: result.toolCalls.map((tc, idx) => {
                const norm = normalizeToolCall(tc, idx);
                return {
                  id: norm.id,
                  type: norm.type,
                  function: norm.function,
                };
              }),
            }
          : {
              role: 'assistant',
              content: result.content ?? '',
            };

        return res.status(200).json({
          id: completionId,
          object: 'chat.completion',
          created,
          model: route.canonicalId,
          choices: [
            {
              index: 0,
              message,
              finish_reason: hasToolCalls ? 'tool_calls' : 'stop',
            },
          ],
          usage: normalizeUsage(result.usage),
        });
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        return res.status(500).json({
          error: {
            message: err?.message || 'Internal server error',
            type: 'server_error',
            param: null,
            code: null,
          },
        });
      }
    }

    // Streaming SSE response: flush headers immediately and start 10s keepalive.
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(': keepalive\n\n');
      }
    }, SSE_KEEPALIVE_MS);
    keepalive.unref?.();

    let roleSent = false;
    let streamedAnyText = false;

    const writeChunk = (delta, finishReason = null, usage = undefined) => {
      if (res.writableEnded || res.destroyed) return;
      const payload = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: route.canonicalId,
        choices:
          delta !== null || finishReason !== null
            ? [
                {
                  index: 0,
                  delta: delta ?? {},
                  finish_reason: finishReason,
                },
              ]
            : [],
      };
      if (usage !== undefined) {
        payload.usage = usage;
      }
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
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
            if (!chunk.text) return;
            if (!roleSent) {
              roleSent = true;
              writeChunk({ role: 'assistant', reasoning_content: chunk.text }, null);
            } else {
              writeChunk({ reasoning_content: chunk.text }, null);
            }
            return;
          }
          const deltaText = typeof chunk === 'string' ? chunk : chunk.text;
          if (!deltaText) return;
          streamedAnyText = true;
          if (!roleSent) {
            roleSent = true;
            writeChunk({ role: 'assistant', content: deltaText }, null);
          } else {
            writeChunk({ content: deltaText }, null);
          }
        },
      });

      if (result?.ok) rememberImplicit(result.content, result.sessionId);
      if (res.writableEnded || res.destroyed) return;

      if (!result?.ok) {
        const status = result?.status || 502;
        res.write(
          `data: ${JSON.stringify({
            error: {
              message: result?.error || 'Upstream execution failed',
              type: statusToErrorType(status),
              code: String(status),
            },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;

      if (hasToolCalls) {
        if (!roleSent) {
          roleSent = true;
          writeChunk({ role: 'assistant', content: result.content || null }, null);
        }
        result.toolCalls.forEach((tc, idx) => {
          const norm = normalizeToolCall(tc, idx);
          writeChunk({ tool_calls: [norm] }, null);
        });
        writeChunk({}, 'tool_calls');
      } else {
        if (!streamedAnyText) {
          const finalContent = result.content ?? '';
          if (!roleSent) {
            roleSent = true;
            writeChunk({ role: 'assistant', content: finalContent }, null);
          } else if (finalContent) {
            writeChunk({ content: finalContent }, null);
          }
        } else if (!roleSent) {
          roleSent = true;
          writeChunk({ role: 'assistant', content: '' }, null);
        }
        writeChunk({}, 'stop');
      }

      if (includeUsage) {
        writeChunk(null, null, normalizeUsage(result.usage));
      }

      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(
          `data: ${JSON.stringify({
            error: {
              message: err?.message || 'Internal server error',
              type: 'server_error',
              code: '500',
            },
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      }
    } finally {
      clearInterval(keepalive);
    }
  });
}
