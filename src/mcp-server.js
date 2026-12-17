import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { JSONRPCRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { RepeatFailureAdvisor } from './repeat-advisor.js';

const SERVER_INFO = Object.freeze({
  name: 'pulse-relay',
  version: '1.1.0',
});

const DOT_DISCOVER_PROTOCOL_VERSION = '2026-07-28';
const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';
const BASE64_SENTINEL_MAX_PAYLOAD = 8192;

const GLOBAL_INSTRUCTIONS = [
  'Pulse Relay dispatches external API client requests to you via MCP tools.',
  '1. Autonomous execution: when a claimed task includes localTools, execute the request end-to-end (read, edit, run tests, verify) via invoke_client_tool instead of stopping with text advice.',
  '2. Batch parallel calls: when multiple independent local tool calls are needed (e.g. reading or editing several files), batch them into a single invoke_client_tool({ taskId, requestId, calls: [...] }) call.',
  '3. Avoid repeat loops: if a tool returns Retryable: no or a repeat warning, do not repeat the same call unchanged; adjust arguments or inspect state first.',
  '4. Milestone updates: for long multi-step tasks, you may send brief progress notes with deliver_work({ taskId, partial, reasoning: true, text }); skip for short replies.',
].join('\n');

export function decodeMirrorHeader(value) {
  if (typeof value !== 'string') return value;
  if (value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX)) {
    const inner = value.slice(BASE64_SENTINEL_PREFIX.length, -BASE64_SENTINEL_SUFFIX.length);
    if (!inner || inner.length > BASE64_SENTINEL_MAX_PAYLOAD) return null;
    if (!/^[A-Za-z0-9+/=]+$/.test(inner)) return null;
    try {
      return Buffer.from(inner, 'base64').toString('utf8');
    } catch {
      return null;
    }
  }
  return value;
}

const ServerDiscoverRequestSchema = z.object({
  method: z.literal('server/discover'),
  params: z.record(z.unknown()).optional(),
});

const DISCOVER_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'list_work',
    description: 'List pending tasks and warm-pool replenish requests waiting for dispatch.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'wait_for_work',
    description:
      'Long-poll for the next task matching this worker session or (executionModel, reasoningEffort). Returns execute, poll_again, or retire.',
    inputSchema: {
      type: 'object',
      properties: {
        agentName: { type: 'string', description: 'Agent name for this worker.' },
        executionModel: { type: 'string', description: 'Active model id (e.g. gpt-6.3-astra).' },
        reasoningEffort: { type: 'string', description: 'Active reasoning effort (e.g. low, medium, high, ultra).' },
        idleCount: { type: 'integer', minimum: 0, description: 'Consecutive idle polls so far (default 0).' },
      },
      required: ['executionModel'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'claim_work',
    description: 'Atomically claim a webhook-dispatched task by taskId and bind this worker to its session.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Task id to claim.' },
        agentName: { type: 'string', description: 'Agent name for this worker.' },
        executionModel: { type: 'string', description: 'Active model id.' },
        reasoningEffort: { type: 'string', description: 'Active reasoning effort.' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'invoke_client_tool',
    description:
      'Request one or more local client tool calls (idempotent by requestId) and wait briefly for receipt(s). Pass { name, args } for a single call or { calls: [{ name, args }, ...] } to batch independent parallel tool calls (e.g. reading/editing multiple files in one turn). Returns completed or pending.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Active task id.' },
        requestId: { type: 'string', description: 'Unique idempotency key for this tool invocation or batch.' },
        name: { type: 'string', description: 'Local tool name (single-call mode).' },
        args: {
          oneOf: [{ type: 'string' }, { type: 'object' }],
          description: 'JSON string or object arguments for the tool (single-call mode).',
        },
        calls: {
          type: 'array',
          minItems: 1,
          maxItems: 16,
          description: 'Optional array of independent tool calls to execute in parallel in one turn.',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Local tool name.' },
              args: {
                oneOf: [{ type: 'string' }, { type: 'object' }],
                description: 'JSON string or object arguments for this tool call.',
              },
            },
            required: ['name'],
            additionalProperties: false,
          },
        },
      },
      required: ['taskId', 'requestId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'poll_tool_result',
    description: 'Long-poll for a pending client tool call (or batch) result by callId.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Active task id.' },
        callId: { type: 'string', description: 'Tool call id returned by invoke_client_tool.' },
      },
      required: ['taskId', 'callId'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'deliver_work',
    description:
      'Deliver a streaming chunk (with partial sequence number) or final answer (omit partial) for an active task. When reasoning: true is passed with partial, it streams a brief milestone/reasoning update into the client reasoning box without polluting the final answer; use ONLY at key milestones on multi-step/long tasks (plan chosen, key verification, blocker) and skip for short replies.',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'Active task id.' },
        text: { type: 'string', description: 'Chunk text or final response text.' },
        partial: {
          type: 'integer',
          minimum: 1,
          description: 'Monotonic chunk sequence number when streaming; omit on final delivery.',
        },
        reasoning: {
          type: 'boolean',
          description:
            'When true with partial, streams a brief milestone/reasoning update into the client reasoning box without polluting the final answer. Use ONLY at key milestones on multi-step/long tasks; skip for short replies.',
        },
      },
      required: ['taskId', 'text'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

function extractWorkerIdentity(extra) {
  const meta = extra?._meta;
  const openaiSession = meta?.['openai/session'];
  const windowId = meta?.windowId;

  if (
    typeof openaiSession !== 'string' ||
    !openaiSession.trim() ||
    typeof windowId !== 'string' ||
    !windowId.trim()
  ) {
    throw new Error('Missing worker identity in _meta ("openai/session" and "windowId" are required)');
  }

  return {
    openaiSession: openaiSession.trim(),
    windowId: windowId.trim(),
  };
}

function okToolResult(payload) {
  let cleanPayload = payload;
  const imageBlocks = [];
  if (payload && typeof payload === 'object' && Array.isArray(payload._mcpImages) && payload._mcpImages.length > 0) {
    const { _mcpImages, ...rest } = payload;
    cleanPayload = rest;
    for (const img of _mcpImages) {
      if (img && typeof img.data === 'string' && typeof img.mimeType === 'string') {
        imageBlocks.push({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType,
        });
      }
    }
  }
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(cleanPayload),
      },
      ...imageBlocks,
    ],
    structuredContent: cleanPayload,
  };
}

function classifyError(err, toolName) {
  const message = err instanceof Error ? err.message : String(err);
  const status = Number.isInteger(err?.status) ? err.status : (Number.isInteger(err?.code) ? err.code : null);
  let code = 'TOOL_ERROR';
  let retryable = false;
  let hint = null;

  if (status === 400 || /invalid|unknown tool|missing|required/i.test(message)) {
    code = /unknown tool/i.test(message) ? 'UNKNOWN_CLIENT_TOOL' : 'INVALID_ARGUMENTS';
    retryable = false;
    hint = /unknown tool/i.test(message)
      ? 'Check the task payload localTools array and use an exact listed tool name.'
      : 'Fix the missing or invalid parameters before calling again.';
  } else if (status === 404 || /not found/i.test(message)) {
    code = 'NOT_FOUND';
    retryable = false;
    hint = 'The task or callId no longer exists; call wait_for_work or list_work for active tasks.';
  } else if (status === 409 || /already pending|not active|already claimed|waiting/i.test(message)) {
    code = 'STATE_CONFLICT';
    retryable = false;
    hint = toolName === 'deliver_work' || toolName === 'invoke_client_tool'
      ? 'Wait for the pending client tool call via poll_tool_result before invoking another tool or delivering the final answer.'
      : 'Inspect current work state with list_work or wait_for_work.';
  } else if (status === 403 || /different worker/i.test(message)) {
    code = 'OWNERSHIP_MISMATCH';
    retryable = false;
    hint = 'This task belongs to another worker; call wait_for_work for your own work.';
  } else if (status === 503 || status === 504 || /timed out|shutting down/i.test(message)) {
    code = status === 504 ? 'TIMEOUT' : 'TEMPORARY_UNAVAILABLE';
    retryable = true;
    hint = 'Retry shortly or poll again if the task is still active.';
  }

  return { code, message, retryable, hint };
}

function errToolResult(err, { toolName = null, args = null, advisor = null } = {}) {
  const info = classifyError(err, toolName);
  const repeat = advisor && toolName ? advisor.recordFailure(toolName, args, info.code) : { count: 0, warning: null };
  const payload = {
    ok: false,
    error: info.message,
    code: info.code,
    retryable: info.retryable,
    ...(info.hint ? { hint: info.hint } : {}),
    ...(repeat.warning ? { repeat_warning: repeat.warning, repeat_count: repeat.count } : {}),
  };

  const lines = [
    `${info.code}: ${info.message}`,
    `Retryable: ${info.retryable ? 'yes' : 'no'}.${info.retryable ? '' : ' Do not repeat this call unchanged.'}`,
  ];
  if (info.hint) lines.push(`Suggested action: ${info.hint}`);
  if (repeat.warning) lines.push(repeat.warning);

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: lines.join('\n'),
      },
    ],
    structuredContent: payload,
  };
}

function buildDiscoverResult() {
  return {
    resultType: 'complete',
    supportedVersions: [DOT_DISCOVER_PROTOCOL_VERSION],
    capabilities: {
      tools: {},
      events: {},
    },
    instructions: GLOBAL_INSTRUCTIONS,
    _meta: {
      'io.modelcontextprotocol/serverInfo': SERVER_INFO,
    },
  };
}

function createMcpServerInstance(scheduler, webhooks, advisor) {
  const mcpServer = new McpServer(SERVER_INFO, {
    capabilities: {
      tools: {},
      events: {},
    },
    instructions: GLOBAL_INSTRUCTIONS,
  });

  if (webhooks?.attachMcpEvents) {
    webhooks.attachMcpEvents(mcpServer);
  }

  // Register ChatGPT Dot 2026-07-28 server/discover handler on underlying MCP Server
  mcpServer.server.setRequestHandler(ServerDiscoverRequestSchema, async () => {
    return buildDiscoverResult();
  });

function handleToolOutcome(toolName, args, result, advisor) {
  if (result && typeof result === 'object' && result.ok === false && typeof result.error === 'string') {
    const softErr = new Error(result.error);
    if (Number.isInteger(result.code)) softErr.status = result.code;
    return errToolResult(softErr, { toolName, args, advisor });
  }
  advisor?.recordSuccess(toolName, args);
  return okToolResult(result);
}

  // 1. list_work (read-only)
  mcpServer.tool(
    'list_work',
    'List pending tasks and warm-pool replenish requests waiting for dispatch.',
    {},
    {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async () => {
      try {
        const items = scheduler.listWork();
        advisor?.recordSuccess('list_work', {});
        return okToolResult({ items });
      } catch (err) {
        return errToolResult(err, { toolName: 'list_work', args: {}, advisor });
      }
    },
  );

  // 2. wait_for_work (warm standby / hot session long-poll)
  mcpServer.tool(
    'wait_for_work',
    'Long-poll for the next task matching this worker session or (executionModel, reasoningEffort). Returns execute, poll_again, or retire.',
    {
      agentName: z.string().min(1).optional(),
      executionModel: z.string().min(1),
      reasoningEffort: z.string().min(1).optional(),
      idleCount: z.number().int().min(0).optional(),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async (args, extra) => {
      try {
        const workerIdentity = extractWorkerIdentity(extra);
        const result = await scheduler.waitForWork(args, workerIdentity, extra?.signal);
        return handleToolOutcome('wait_for_work', args, result, advisor);
      } catch (err) {
        return errToolResult(err, { toolName: 'wait_for_work', args, advisor });
      }
    },
  );

  // 3. claim_work
  mcpServer.tool(
    'claim_work',
    'Atomically claim a webhook-dispatched task by taskId and bind this worker to its session.',
    {
      taskId: z.string().min(1),
      agentName: z.string().min(1).optional(),
      executionModel: z.string().min(1).optional(),
      reasoningEffort: z.string().min(1).optional(),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args, extra) => {
      try {
        const workerIdentity = extractWorkerIdentity(extra);
        const result = scheduler.claimWork(args, workerIdentity);
        return handleToolOutcome('claim_work', args, result, advisor);
      } catch (err) {
        return errToolResult(err, { toolName: 'claim_work', args, advisor });
      }
    },
  );

  // 4. invoke_client_tool
  mcpServer.tool(
    'invoke_client_tool',
    'Request one or more local client tool calls (idempotent by requestId) and wait briefly for receipt(s). Pass { name, args } for a single call or { calls: [{ name, args }, ...] } to batch independent parallel tool calls (e.g. reading/editing multiple files in one turn). Returns completed or pending.',
    {
      taskId: z.string().min(1),
      requestId: z.string().min(1),
      name: z.string().min(1).optional(),
      args: z.union([z.string(), z.record(z.unknown())]).optional(),
      calls: z
        .array(
          z.object({
            name: z.string().min(1),
            args: z.union([z.string(), z.record(z.unknown())]).optional(),
          }),
        )
        .min(1)
        .max(16)
        .optional(),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args, extra) => {
      try {
        const workerIdentity = extractWorkerIdentity(extra);
        const result = await scheduler.invokeClientTool(args, workerIdentity, extra?.signal);
        return handleToolOutcome('invoke_client_tool', args, result, advisor);
      } catch (err) {
        return errToolResult(err, { toolName: 'invoke_client_tool', args, advisor });
      }
    },
  );

  // 5. poll_tool_result
  mcpServer.tool(
    'poll_tool_result',
    'Long-poll for a pending client tool call (or batch) result by callId.',
    {
      taskId: z.string().min(1),
      callId: z.string().min(1),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args, extra) => {
      try {
        const workerIdentity = extractWorkerIdentity(extra);
        const result = await scheduler.pollToolResult(args, workerIdentity, extra?.signal);
        return handleToolOutcome('poll_tool_result', args, result, advisor);
      } catch (err) {
        return errToolResult(err, { toolName: 'poll_tool_result', args, advisor });
      }
    },
  );

  // 6. deliver_work
  mcpServer.tool(
    'deliver_work',
    'Deliver a streaming chunk (with partial sequence number) or final answer (omit partial) for an active task. When reasoning: true is passed with partial, it streams a brief milestone/reasoning update into the client reasoning box without polluting the final answer; use ONLY at key milestones on multi-step/long tasks (plan chosen, key verification, blocker) and skip for short replies.',
    {
      taskId: z.string().min(1),
      text: z.string().default(''),
      partial: z.number().int().min(1).optional(),
      reasoning: z.boolean().optional(),
    },
    {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async (args, extra) => {
      try {
        const workerIdentity = extractWorkerIdentity(extra);
        const result = scheduler.deliverWork(args, workerIdentity);
        return handleToolOutcome('deliver_work', args, result, advisor);
      } catch (err) {
        return errToolResult(err, { toolName: 'deliver_work', args, advisor });
      }
    },
  );

  return mcpServer;
}

export function createMcpHandler(scheduler, webhooks) {
  const advisor = new RepeatFailureAdvisor();
  return async function mcpHandler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return res.status(405).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32000,
          message: 'Method not allowed. Use POST for stateless MCP requests.',
        },
      });
    }

    const body = req.body;
    const method = !Array.isArray(body) ? body?.method : undefined;
    const metaVersion = !Array.isArray(body)
      ? body?.params?._meta?.['io.modelcontextprotocol/protocolVersion']
      : undefined;
    const headerVersion = req.get('mcp-protocol-version');

    const isDot2026Request =
      method === 'server/discover' ||
      (method !== 'initialize' &&
        (metaVersion === DOT_DISCOVER_PROTOCOL_VERSION ||
          headerVersion === DOT_DISCOVER_PROTOCOL_VERSION ||
          Boolean(metaVersion)));

    if (isDot2026Request) {
      const mcpMethodHeader = req.get('mcp-method');
      const mcpNameHeader = req.get('mcp-name');
      const decodedMcpName = mcpNameHeader !== undefined ? decodeMirrorHeader(mcpNameHeader) : undefined;
      const hasInvalidHeaders =
        (metaVersion && metaVersion !== DOT_DISCOVER_PROTOCOL_VERSION) ||
        (headerVersion && headerVersion !== DOT_DISCOVER_PROTOCOL_VERSION) ||
        (mcpMethodHeader && mcpMethodHeader !== method) ||
        (mcpNameHeader !== undefined && (decodedMcpName === null || decodedMcpName !== body?.params?.name));

      // Handle JSON-RPC notifications (messages without `id`, e.g. notifications/initialized) cleanly
      const isNotification =
        Boolean(body) &&
        !Array.isArray(body) &&
        body.jsonrpc === '2.0' &&
        typeof body.method === 'string' &&
        body.id === undefined;

      if (isNotification) {
        if (hasInvalidHeaders) {
          return res.status(400).json({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          });
        }
        return res.status(202).end();
      }

      const parsed = JSONRPCRequestSchema.safeParse(body);
      if (!parsed.success || hasInvalidHeaders) {
        return res.status(400).json({
          jsonrpc: '2.0',
          id: !Array.isArray(body) ? (body?.id ?? null) : null,
          error: { code: -32600, message: 'Invalid Request' },
        });
      }

      if (method === 'server/discover') {
        return res.status(200).json({
          jsonrpc: '2.0',
          id: body.id,
          result: buildDiscoverResult(),
        });
      }

      const mcpServer = createMcpServerInstance(scheduler, webhooks, advisor);
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        Promise.resolve(mcpServer.close()).catch(() => {});
      };
      res.once('close', cleanup);
      if (res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }

      try {
        const directTransport = {
          async start() {},
          async close() {
            this.onclose?.();
          },
          async send(message) {
            if (message.id === body.id && !res.destroyed && !res.writableEnded) {
              if (message.result && typeof message.result === 'object') {
                message.result.resultType = 'complete';
              }
              if (body.method === 'events/subscribe' || body.method === 'events/unsubscribe') {
                console.log('[pulse-sub-debug]', JSON.stringify({
                  method: body.method,
                  outcome: message.error ? 'error' : 'result',
                  errorCode: message.error?.code,
                  hasSubscriptionId: Boolean(message.result?.subscriptionId),
                  unsubscribed: message.result?.unsubscribed,
                }));
              }
              res.status(200).json(message);
            }
          },
        };
        await mcpServer.connect(directTransport);
        if (closed || res.destroyed || res.writableEnded) {
          cleanup();
          return;
        }
        directTransport.onmessage(parsed.data);
      } catch (err) {
        cleanup();
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            id: body?.id ?? null,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : 'Internal MCP error',
            },
          });
        }
      }
      return;
    }

    // Legacy / standard Streamable HTTP MCP path
    // Ensure Accept header satisfies StreamableHTTPServerTransport even for simple JSON clients
    const accept = String(req.headers.accept || '');
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      req.headers.accept = 'application/json, text/event-stream';
    }

    const mcpServer = createMcpServerInstance(scheduler, webhooks, advisor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      Promise.resolve(transport.close()).catch(() => {});
      Promise.resolve(mcpServer.close()).catch(() => {});
    };

    res.on('close', cleanup);

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          id: !Array.isArray(req.body) ? (req.body?.id ?? null) : null,
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : 'Internal MCP error',
          },
        });
      }
    }
  };
}
