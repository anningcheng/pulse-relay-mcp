import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { resolveModelRoute } from './models.js';
import { extractRichContentAndImages } from './media.js';
import { maybeLocalTitleReply } from './title-fastpath.js';

const SSE_KEEPALIVE_MS = 10_000;
const WS_PING_INTERVAL_MS = 20_000;
const WS_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const MAX_SESSION_MAP_ENTRIES = 2000;

function readHeader(reqOrHeaders, name) {
  if (!reqOrHeaders) return undefined;
  if (typeof reqOrHeaders.get === 'function') {
    return reqOrHeaders.get(name);
  }
  const headers = reqOrHeaders.headers && typeof reqOrHeaders.headers === 'object'
    ? reqOrHeaders.headers
    : reqOrHeaders;
  const val = headers[name.toLowerCase()];
  return Array.isArray(val) ? val[0] : val;
}

function extractRichText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  const parts = [];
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
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      if (typeof part.text === 'string') {
        parts.push(part.text);
      } else if (part.text && typeof part.text.value === 'string') {
        parts.push(part.text.value);
      }
    } else if (type === 'input_image' || type === 'image_url') {
      const url = typeof part.image_url === 'string'
        ? part.image_url
        : part.image_url?.url || part.url || '';
      const label = url.startsWith('data:')
        ? 'inline data URI'
        : url
          ? url.slice(0, 120)
          : 'embedded';
      parts.push(`[Image attached: ${label}]`);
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
  return parts.join('\n');
}

function translateResponsesInput(instructions, input) {
  const messages = [];

  if (typeof instructions === 'string' && instructions.trim().length > 0) {
    messages.push({ role: 'system', content: instructions });
  }

  if (typeof input === 'string') {
    if (input.trim().length > 0) {
      messages.push({ role: 'user', content: input });
    }
    return messages;
  }

  if (!Array.isArray(input)) {
    return messages;
  }

  for (const item of input) {
    if (item == null) continue;
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item });
      continue;
    }
    if (typeof item !== 'object') continue;

    if (item.type === 'function_call') {
      const callId = item.call_id || item.id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const args = typeof item.arguments === 'string'
        ? item.arguments
        : JSON.stringify(item.arguments ?? {});
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: callId,
            type: 'function',
            function: {
              name: item.name || 'unknown_tool',
              arguments: args,
            },
          },
        ],
      });
      continue;
    }

    if (item.type === 'function_call_output') {
      const callId = item.call_id || item.id || '';
      let outputText = '';
      let images = [];
      if (typeof item.output === 'string') {
        outputText = item.output;
      } else if (Array.isArray(item.output)) {
        const extracted = extractRichContentAndImages(item.output);
        outputText = extracted.text;
        images = extracted.images;
      } else {
        outputText = JSON.stringify(item.output ?? '');
      }
      const toolMsg = {
        role: 'tool',
        tool_call_id: callId,
        content: outputText,
      };
      if (images.length > 0) toolMsg.images = images;
      messages.push(toolMsg);
      continue;
    }

    if (item.type === 'item_reference' || item.type === 'reasoning') {
      continue;
    }

    if (item.type === 'message' || typeof item.role === 'string') {
      const rawRole = item.role || 'user';
      const role = rawRole === 'developer' ? 'system' : rawRole;
      const { text, images } = extractRichContentAndImages(item.content);
      const msg = {
        role,
        content: text,
      };
      if (images.length > 0) msg.images = images;
      messages.push(msg);
      continue;
    }

    if (item.content !== undefined || item.text !== undefined) {
      const { text, images } = extractRichContentAndImages(item.content ?? item.text);
      const msg = {
        role: 'user',
        content: text,
      };
      if (images.length > 0) msg.images = images;
      messages.push(msg);
    }
  }

  return messages;
}

function translateResponsesTools(rawTools) {
  if (!Array.isArray(rawTools) || rawTools.length === 0) return undefined;
  const translated = [];
  for (const tool of rawTools) {
    if (!tool || typeof tool !== 'object') continue;
    if (tool.type === 'function') {
      const fn = tool.function && typeof tool.function === 'object'
        ? tool.function
        : {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            strict: tool.strict,
          };
      if (fn?.name) {
        translated.push({
          type: 'function',
          function: {
            name: fn.name,
            ...(fn.description !== undefined ? { description: fn.description } : {}),
            ...(fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
            ...(fn.strict !== undefined ? { strict: fn.strict } : {}),
          },
        });
      }
    }
  }
  return translated.length > 0 ? translated : undefined;
}

function translateToolChoice(toolChoice) {
  if (toolChoice == null) return undefined;
  if (typeof toolChoice === 'string') return toolChoice;
  if (typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.name) {
    return {
      type: 'function',
      function: { name: toolChoice.name },
    };
  }
  return toolChoice;
}

function formatResponsesUsage(usage) {
  const inputTokens = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
  const outputTokens = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
  const totalTokens = Number(usage?.total_tokens ?? (inputTokens + outputTokens));
  return {
    input_tokens: inputTokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: totalTokens,
  };
}

function normalizeToolCallItem(tc) {
  const callId = tc.id || tc.callId || tc.call_id || `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const name = tc.function?.name || tc.name || 'unknown_tool';
  const rawArgs = tc.function?.arguments ?? tc.arguments ?? tc.args ?? {};
  const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
  return {
    id: `fc_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    type: 'function_call',
    status: 'completed',
    call_id: callId,
    name,
    arguments: args,
  };
}

function statusToErrorType(status) {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 404) return 'not_found_error';
  if (status === 409) return 'conflict_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 504) return 'timeout_error';
  return 'server_error';
}

function buildBaseResponse({
  responseId,
  createdAt,
  model,
  instructions,
  previousResponseId,
  reasoningEffort,
  parallelToolCalls,
  metadata,
  status,
  output = [],
  outputText = '',
  usage = null,
  error = null,
}) {
  return {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    error,
    incomplete_details: null,
    instructions: instructions ?? null,
    model,
    output,
    output_text: outputText,
    parallel_tool_calls: parallelToolCalls ?? true,
    previous_response_id: previousResponseId ?? null,
    reasoning: {
      effort: reasoningEffort ?? null,
      summary: null,
    },
    usage,
    metadata: metadata && typeof metadata === 'object' ? metadata : {},
  };
}

export function installResponsesApi(app, scheduler, _config) {
  const responseSessionMap = new Map();

  function rememberSession(responseId, sessionId) {
    if (responseSessionMap.size >= MAX_SESSION_MAP_ENTRIES) {
      const oldestKey = responseSessionMap.keys().next().value;
      if (oldestKey !== undefined) {
        responseSessionMap.delete(oldestKey);
      }
    }
    responseSessionMap.set(responseId, sessionId);
  }

  function extractExplicitSessionId(req, body) {
    const explicitCandidates = [
      readHeader(req, 'x-session-id'),
      readHeader(req, 'session_id'),
      readHeader(req, 'x-codex-session-id'),
      body?.['x-session-id'],
      body?.x_session_id,
      body?.session_id,
      body?.prompt_cache_key,
      body?.metadata?.session_id,
    ];
    for (const val of explicitCandidates) {
      if (typeof val !== 'string') continue;
      const trimmed = val.trim();
      if (!trimmed) continue;
      if (/^\$\{[^}]+\}$/.test(trimmed) || /^\{\{[^}]+\}\}$/.test(trimmed)) continue;
      return trimmed;
    }
    return null;
  }

  function resolveSessionId(req, body, messages, route) {
    const explicit = extractExplicitSessionId(req, body);
    if (explicit) return explicit;

    if (typeof body?.previous_response_id === 'string' && body.previous_response_id.trim().length > 0) {
      const prevId = body.previous_response_id.trim();
      const mapped = responseSessionMap.get(prevId);
      if (mapped) return mapped;
      return `resp_session_${prevId}`;
    }

    return implicitOrEphemeral(messages, route);
  }

  function implicitOrEphemeral(messages, route) {
    const implicit = scheduler.resolveImplicitSessionId?.(messages, route.canonicalId);
    return implicit || `ephemeral_${randomUUID()}`;
  }

  function hasExplicitSession(req, body) {
    if (extractExplicitSessionId(req, body) !== null) return true;
    return typeof body?.previous_response_id === 'string' && body.previous_response_id.trim().length > 0;
  }

  function prepareResponseRequest(req, body, { allowEmptyForWarmup = false } = {}) {
    if (!body || typeof body !== 'object') {
      return {
        ok: false,
        status: 400,
        error: {
          message: 'Request body must be a JSON object',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_body',
        },
      };
    }

    const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
    if (!rawModel) {
      return {
        ok: false,
        status: 400,
        error: {
          message: 'Missing required field: model',
          type: 'invalid_request_error',
          param: 'model',
          code: 'missing_model',
        },
      };
    }

    const explicitEffort = body.reasoning?.effort ?? body.reasoning_effort ?? undefined;
    const route = resolveModelRoute(rawModel, explicitEffort);
    if (!route) {
      return {
        ok: false,
        status: 400,
        error: {
          message: `Unknown model or unsupported reasoning effort: ${rawModel}`,
          type: 'invalid_request_error',
          param: 'model',
          code: 'model_not_found',
        },
      };
    }

    const generate = body.generate !== false;
    const messages = translateResponsesInput(body.instructions, body.input);
    const hasNonSystemMessage = messages.some((m) => m.role !== 'system' && m.role !== 'developer');
    if ((messages.length === 0 || !hasNonSystemMessage) && !(allowEmptyForWarmup && !generate)) {
      return {
        ok: false,
        status: 400,
        error: {
          message: 'Field "input" must provide at least one message or string',
          type: 'invalid_request_error',
          param: 'input',
          code: 'invalid_input',
        },
      };
    }

    const tools = translateResponsesTools(body.tools);
    const toolChoice = translateToolChoice(body.tool_choice);
    const quickTitle = generate
      ? maybeLocalTitleReply(messages, {
          responseFormat: body.text?.format || body.response_format,
          hasTools: Boolean(tools?.length),
        })
      : null;
    const sessionId = resolveSessionId(req, body, messages, route);
    const explicitSession = hasExplicitSession(req, body);
    const responseId = `resp_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    rememberSession(responseId, sessionId);
    const createdAt = Math.floor(Date.now() / 1000);

    const baseMeta = {
      responseId,
      createdAt,
      model: route.canonicalId,
      instructions: body.instructions ?? null,
      previousResponseId: body.previous_response_id ?? null,
      reasoningEffort: route.reasoningEffort,
      parallelToolCalls: body.parallel_tool_calls ?? true,
      metadata: body.metadata ?? {},
    };

    const rememberImplicit = (content, boundSessionId) => {
      if (!explicitSession && content) {
        scheduler.rememberImplicitSession?.(messages, content, boundSessionId || sessionId, route.canonicalId);
      }
    };

    return {
      ok: true,
      route,
      generate,
      quickTitle,
      messages,
      tools,
      toolChoice,
      sessionId,
      explicitSession,
      responseId,
      baseMeta,
      rememberImplicit,
    };
  }

  async function executeStreamingResponse({ prepared, isAlive, sendEvent, signal }) {
    const {
      route,
      generate,
      quickTitle,
      messages,
      tools,
      toolChoice,
      sessionId,
      responseId,
      baseMeta,
      rememberImplicit,
    } = prepared;

    const initialResponse = buildBaseResponse({
      ...baseMeta,
      status: 'in_progress',
      output: [],
      outputText: '',
      usage: null,
    });
    sendEvent('response.created', { response: initialResponse });

    // WebSocket warm-up frame (generate: false) registers state without triggering generation.
    if (!generate) {
      sendEvent('response.completed', {
        response: buildBaseResponse({
          ...baseMeta,
          status: 'completed',
          output: [],
          outputText: '',
          usage: formatResponsesUsage(null),
        }),
      });
      return;
    }

    if (quickTitle !== null) {
      sendEvent('response.in_progress', { response: initialResponse });
      const msgId = `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const part = { type: 'output_text', text: quickTitle, annotations: [] };
      const completedMsg = { id: msgId, type: 'message', status: 'completed', role: 'assistant', content: [part] };
      sendEvent('response.output_item.added', {
        output_index: 0,
        item: { id: msgId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      });
      sendEvent('response.content_part.added', {
        item_id: msgId,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      sendEvent('response.output_text.delta', { item_id: msgId, output_index: 0, content_index: 0, delta: quickTitle });
      sendEvent('response.output_text.done', { item_id: msgId, output_index: 0, content_index: 0, text: quickTitle });
      sendEvent('response.content_part.done', { item_id: msgId, output_index: 0, content_index: 0, part });
      sendEvent('response.output_item.done', { output_index: 0, item: completedMsg });
      sendEvent('response.completed', {
        response: buildBaseResponse({
          ...baseMeta,
          status: 'completed',
          output: [completedMsg],
          outputText: quickTitle,
          usage: formatResponsesUsage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
        }),
      });
      return;
    }

    sendEvent('response.in_progress', { response: initialResponse });

    let reasoningItemId = null;
    let reasoningClosed = false;
    let accumulatedReasoning = '';
    let completedReasoningItem = null;

    let messageItemId = null;
    let messageOutputIndex = 0;
    let accumulatedText = '';

    const ensureReasoningItemAdded = () => {
      if (reasoningItemId) return;
      reasoningItemId = `rs_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      sendEvent('response.output_item.added', {
        output_index: 0,
        item: {
          id: reasoningItemId,
          type: 'reasoning',
          status: 'in_progress',
          summary: [],
        },
      });
      sendEvent('response.reasoning_summary_part.added', {
        item_id: reasoningItemId,
        output_index: 0,
        summary_index: 0,
        part: {
          type: 'summary_text',
          text: '',
        },
      });
    };

    const closeReasoningItemIfOpen = () => {
      if (!reasoningItemId || reasoningClosed) return;
      reasoningClosed = true;
      const summaryPart = {
        type: 'summary_text',
        text: accumulatedReasoning,
      };
      sendEvent('response.reasoning_summary_text.done', {
        item_id: reasoningItemId,
        output_index: 0,
        summary_index: 0,
        text: accumulatedReasoning,
      });
      sendEvent('response.reasoning_summary_part.done', {
        item_id: reasoningItemId,
        output_index: 0,
        summary_index: 0,
        part: summaryPart,
      });
      completedReasoningItem = {
        id: reasoningItemId,
        type: 'reasoning',
        status: 'completed',
        summary: [summaryPart],
      };
      sendEvent('response.output_item.done', {
        output_index: 0,
        item: completedReasoningItem,
      });
    };

    const ensureMessageItemAdded = () => {
      if (messageItemId) return;
      closeReasoningItemIfOpen();
      messageItemId = `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      messageOutputIndex = reasoningItemId ? 1 : 0;
      sendEvent('response.output_item.added', {
        output_index: messageOutputIndex,
        item: {
          id: messageItemId,
          type: 'message',
          status: 'in_progress',
          role: 'assistant',
          content: [],
        },
      });
      sendEvent('response.content_part.added', {
        item_id: messageItemId,
        output_index: messageOutputIndex,
        content_index: 0,
        part: {
          type: 'output_text',
          text: '',
          annotations: [],
        },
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
        signal,
        onDelta: (chunk) => {
          if (!chunk || !isAlive()) return;
          if (typeof chunk === 'object' && chunk.type === 'reasoning') {
            if (!chunk.text || reasoningClosed) return;
            ensureReasoningItemAdded();
            accumulatedReasoning += chunk.text;
            sendEvent('response.reasoning_summary_text.delta', {
              item_id: reasoningItemId,
              output_index: 0,
              summary_index: 0,
              delta: chunk.text,
            });
            return;
          }
          const deltaText = typeof chunk === 'string' ? chunk : chunk.text;
          if (!deltaText) return;
          ensureMessageItemAdded();
          accumulatedText += deltaText;
          sendEvent('response.output_text.delta', {
            item_id: messageItemId,
            output_index: messageOutputIndex,
            content_index: 0,
            delta: deltaText,
          });
        },
      });

      if (result?.ok) {
        if (result.sessionId && result.sessionId !== sessionId) {
          rememberSession(responseId, result.sessionId);
        }
        rememberImplicit(result.content, result.sessionId);
      }
      if (!isAlive()) return;

      if (!result?.ok) {
        const errObj = {
          code: String(result?.status || 502),
          message: result?.error || 'Upstream execution failed',
        };
        sendEvent('response.failed', {
          response: buildBaseResponse({
            ...baseMeta,
            status: 'failed',
            output: [],
            outputText: accumulatedText,
            error: errObj,
          }),
        });
        return;
      }

      closeReasoningItemIfOpen();

      const finalOutput = [];
      if (completedReasoningItem) {
        finalOutput.push(completedReasoningItem);
      }
      const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
      const finalText = result.content ?? accumulatedText ?? '';

      if (messageItemId || !hasToolCalls || finalText.length > 0) {
        if (!messageItemId) {
          ensureMessageItemAdded();
          if (finalText.length > 0) {
            sendEvent('response.output_text.delta', {
              item_id: messageItemId,
              output_index: messageOutputIndex,
              content_index: 0,
              delta: finalText,
            });
          }
        }
        sendEvent('response.output_text.done', {
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          text: finalText,
        });
        const finalPart = {
          type: 'output_text',
          text: finalText,
          annotations: [],
        };
        sendEvent('response.content_part.done', {
          item_id: messageItemId,
          output_index: messageOutputIndex,
          content_index: 0,
          part: finalPart,
        });
        const completedMsg = {
          id: messageItemId,
          type: 'message',
          status: 'completed',
          role: 'assistant',
          content: [finalPart],
        };
        sendEvent('response.output_item.done', {
          output_index: messageOutputIndex,
          item: completedMsg,
        });
        finalOutput.push(completedMsg);
      }

      if (hasToolCalls) {
        for (const tc of result.toolCalls) {
          const outputIndex = finalOutput.length;
          const completedFc = normalizeToolCallItem(tc);
          sendEvent('response.output_item.added', {
            output_index: outputIndex,
            item: {
              ...completedFc,
              status: 'in_progress',
              arguments: '',
            },
          });
          if (completedFc.arguments.length > 0) {
            sendEvent('response.function_call_arguments.delta', {
              item_id: completedFc.id,
              output_index: outputIndex,
              delta: completedFc.arguments,
            });
          }
          sendEvent('response.function_call_arguments.done', {
            item_id: completedFc.id,
            output_index: outputIndex,
            name: completedFc.name,
            arguments: completedFc.arguments,
          });
          sendEvent('response.output_item.done', {
            output_index: outputIndex,
            item: completedFc,
          });
          finalOutput.push(completedFc);
        }
      }

      const completedResponse = buildBaseResponse({
        ...baseMeta,
        status: 'completed',
        output: finalOutput,
        outputText: finalText,
        usage: formatResponsesUsage(result.usage),
      });
      sendEvent('response.completed', { response: completedResponse });
    } catch (err) {
      if (isAlive()) {
        sendEvent('response.failed', {
          response: buildBaseResponse({
            ...baseMeta,
            status: 'failed',
            output: [],
            outputText: accumulatedText,
            error: {
              code: '500',
              message: err?.message || 'Internal server error',
            },
          }),
        });
      }
    }
  }

  app.get('/v1/responses', (_req, res) => {
    res.set('Allow', 'POST');
    return res.status(405).json({
      error: {
        message: 'Plain HTTP GET /v1/responses is not supported; use WebSocket (wss://) or HTTP POST /v1/responses.',
        type: 'invalid_request_error',
        code: 'method_not_allowed',
      },
    });
  });

  app.post('/v1/responses', async (req, res) => {
    const body = req.body;
    const prepared = prepareResponseRequest(req, body, { allowEmptyForWarmup: false });
    if (!prepared.ok) {
      return res.status(prepared.status).json({ error: prepared.error });
    }

    const {
      route,
      messages,
      tools,
      toolChoice,
      sessionId,
      responseId,
      baseMeta,
      rememberImplicit,
    } = prepared;
    const stream = Boolean(body.stream);

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    if (!stream) {
      if (prepared.quickTitle !== null) {
        const outputText = prepared.quickTitle;
        return res.status(200).json(
          buildBaseResponse({
            ...baseMeta,
            status: 'completed',
            output: [
              {
                id: `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
                type: 'message',
                status: 'completed',
                role: 'assistant',
                content: [{ type: 'output_text', text: outputText, annotations: [] }],
              },
            ],
            outputText,
            usage: formatResponsesUsage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
          }),
        );
      }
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

        if (result?.ok) {
          if (result.sessionId && result.sessionId !== sessionId) {
            rememberSession(responseId, result.sessionId);
          }
          rememberImplicit(result.content, result.sessionId);
        }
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

        const output = [];
        const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
        const outputText = result.content ?? '';

        if (!hasToolCalls || outputText.length > 0) {
          output.push({
            id: `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: outputText,
                annotations: [],
              },
            ],
          });
        }

        if (hasToolCalls) {
          for (const tc of result.toolCalls) {
            output.push(normalizeToolCallItem(tc));
          }
        }

        return res.status(200).json(
          buildBaseResponse({
            ...baseMeta,
            status: 'completed',
            output,
            outputText,
            usage: formatResponsesUsage(result.usage),
          })
        );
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

    let sequenceNumber = 0;
    const isAlive = () => !res.writableEnded && !res.destroyed;
    const sendEvent = (eventType, payload) => {
      if (!isAlive()) return;
      const frame = {
        type: eventType,
        sequence_number: sequenceNumber++,
        ...payload,
      };
      res.write(`event: ${eventType}\ndata: ${JSON.stringify(frame)}\n\n`);
    };

    try {
      await executeStreamingResponse({
        prepared,
        isAlive,
        sendEvent,
        signal: abortController.signal,
      });
      if (isAlive()) {
        res.end();
      }
    } finally {
      clearInterval(keepalive);
    }
  });

  function attachWebSocket(server, { authenticate } = {}) {
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: WS_MAX_PAYLOAD_BYTES,
    });

    const onUpgrade = (req, socket, head) => {
      let pathname = '';
      try {
        pathname = new URL(req.url || '/', 'http://localhost').pathname;
      } catch {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      if (pathname !== '/v1/responses') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      if (typeof authenticate === 'function' && !authenticate(req)) {
        const body = JSON.stringify({
          error: {
            message: 'Invalid or missing API key',
            type: 'authentication_error',
            param: null,
            code: 'invalid_api_key',
          },
        });
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
        );
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    };

    server.on('upgrade', onUpgrade);

    wss.on('connection', (ws, req) => {
      console.log('[ws] connected /v1/responses');
      let activeTurnAbort = null;
      let activeTurnRunning = false;

      const pingTimer = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.ping();
          } catch {}
        }
      }, WS_PING_INTERVAL_MS);
      pingTimer.unref?.();

      const isAlive = () => ws.readyState === ws.OPEN;
      const sendJson = (obj) => {
        if (!isAlive()) return;
        try {
          ws.send(JSON.stringify(obj));
        } catch {}
      };
      const sendError = (status, error) => {
        sendJson({
          type: 'error',
          status,
          error,
        });
      };

      ws.on('close', (code) => {
        clearInterval(pingTimer);
        if (activeTurnAbort) {
          activeTurnAbort.abort();
          activeTurnAbort = null;
        }
        console.log(`[ws] closed /v1/responses code=${code}`);
      });

      ws.on('error', (err) => {
        console.error('[ws] socket error:', err?.message || err);
      });

      ws.on('message', async (rawData) => {
        let msg;
        try {
          const text = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8');
          msg = JSON.parse(text);
        } catch {
          sendError(400, {
            message: 'Malformed JSON WebSocket message',
            type: 'invalid_request_error',
            param: null,
            code: 'invalid_json',
          });
          return;
        }

        if (!msg || typeof msg !== 'object') {
          sendError(400, {
            message: 'WebSocket message must be a JSON object',
            type: 'invalid_request_error',
            param: null,
            code: 'invalid_body',
          });
          return;
        }

        if (msg.type === 'ping') {
          sendJson({ type: 'pong' });
          return;
        }

        const msgType = typeof msg.type === 'string' ? msg.type : 'response.create';
        if (msgType !== 'response.create') {
          sendError(400, {
            message: `Unsupported WebSocket client event type: ${msgType}`,
            type: 'invalid_request_error',
            param: 'type',
            code: 'unsupported_event_type',
          });
          return;
        }

        if (activeTurnRunning) {
          sendError(409, {
            message: 'A response is already in progress on this WebSocket connection',
            type: 'invalid_request_error',
            param: null,
            code: 'response_in_progress',
          });
          return;
        }

        // Support both flat { type: 'response.create', model, input, ... } and nested { type: 'response.create', response: { ... } }
        const body = msg.response && typeof msg.response === 'object' && !msg.model
          ? msg.response
          : msg;

        const prepared = prepareResponseRequest(req, body, { allowEmptyForWarmup: true });
        if (!prepared.ok) {
          sendError(prepared.status, prepared.error);
          return;
        }

        activeTurnRunning = true;
        const abortController = new AbortController();
        activeTurnAbort = abortController;

        let sequenceNumber = 0;
        const sendEvent = (eventType, payload) => {
          sendJson({
            type: eventType,
            sequence_number: sequenceNumber++,
            ...payload,
          });
        };

        try {
          await executeStreamingResponse({
            prepared,
            isAlive,
            sendEvent,
            signal: abortController.signal,
          });
        } finally {
          if (activeTurnAbort === abortController) {
            activeTurnAbort = null;
          }
          activeTurnRunning = false;
        }
      });
    });

    return {
      wss,
      close() {
        server.off('upgrade', onUpgrade);
        for (const client of wss.clients) {
          try {
            client.close(1001, 'Server shutting down');
          } catch {}
        }
        try {
          wss.close();
        } catch {}
      },
    };
  }

  return { attachWebSocket };
}
