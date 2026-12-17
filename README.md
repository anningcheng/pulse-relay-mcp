# Pulse Relay

**English** | [简体中文](./README.zh-CN.md)

**Pulse Relay** is a lightweight, low-latency bidirectional relay gateway for **ChatGPT Dot**. It wraps the ChatGPT Dot agent pool into standard multi-protocol LLM APIs, and runs from a single codebase on either **Docker / VPS (full-featured)** or **Cloudflare Workers Free Plan (SQLite Durable Object)**.

---

## Key Features

- **Three Native API Protocols**:
  - **OpenAI Chat Completions** (`POST /v1/chat/completions`): SSE streaming, multi-turn client tool calling, and multimodal image input for Magpie, OpenCode, Cherry Studio, and generic OpenAI clients.
  - **OpenAI Responses API + Native WebSocket** (`POST /v1/responses` & `wss://.../v1/responses`): Direct connection for Codex CLI and the VS Code Codex extension with zero 405/404 fallback errors.
  - **Anthropic / Claude Messages API** (`POST /v1/messages`, `POST /v1/messages/count_tokens`, and `/claude/v1/*` aliases): Direct integration for **Claude Code** and Anthropic SDK clients, with automatic model mapping, tool calling, and image forwarding.
- **Multimodal Image Input**: Declares vision capabilities out of the box in `/v1/models` and forwards user and tool-result images (Data URI / Base64 / URL) as standard MCP Image Content Blocks.
- **1ms Background Title Fast-Path**: Intercepts client background title-generation prompts (DSH / Codex / Claude / OpenCode) locally in ~1ms without consuming Dot subagent quota.
- **Warm Standby Pool & Hot Session Continuity**: Subagents stay warm via `wait_for_work` long-polling with multi-tier targets (e.g., `medium`/`high`/`ultra`), achieving 2–6ms warm dispatch. Same-session concurrent requests queue automatically, and abandoned `waiting_tool` states are superseded cleanly to prevent deadlocks.
- **Batched Client Tools & Resilience**: Supports batched parallel `invoke_client_tool` calls, a 60s repeat-failure advisor, and structured MCP error hints.
- **Real-Time Web Console** (`/dashboard`): Inspect warm pool status, the last 50 persisted tasks, color-coded session grouping, queue/generation latency, and diagnostics.
- **Zero-Trust Security**: OAuth 2.1 (DCR + PKCE), AES-256-GCM encryption for stored webhook secrets, Standard Webhooks signature verification, and strict SSRF allowlist protection.

---

## Deployment Comparison

| Feature | Docker / VPS (Full Mode) | Cloudflare Workers (Free Plan) |
| :--- | :--- | :--- |
| **Server Cost** | 1 VPS + domain | **\$0 / month** (CF Workers Free + SQLite DO) |
| **Setup Complexity** | `.env` + `docker compose` + Caddy | Single `ACCESS_KEY` secret (auto-derives all keys) |
| **HTTPS Domain** | Auto-issued by Caddy | Built-in `*.workers.dev` or custom domain |
| **Persistence** | Node built-in `node:sqlite` + JSON | Durable Object SQLite (`new_sqlite_classes`) |
| **Warm Standby Pool** | Recommended (`WARM_POOL_TARGETS`) | Off by default (`WARM_POOL_SIZE=0`) to stay within free quotas |
| **Long-Running Tasks** | Multi-hour `TURN_TIMEOUT_MS` supported | Subject to CF edge connection limits; best for interactive & light coding |
| **Best For** | Heavy coding agents, multi-tier instant dispatch | Personal use, zero-cost hosting, quick sharing |

---

## Option 1: Cloudflare Workers (Free Plan Supported)

Deploy directly to Cloudflare Workers with zero server maintenance.

### 1.1 One-Click via Cloudflare Dashboard (Git Import)

1. Fork this repository to your GitHub account.
2. Open [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**, and select your fork.
3. Keep the default build settings (Cloudflare automatically reads [`wrangler.toml`](./wrangler.toml)) and click **Deploy**.
4. Go to **Settings → Variables and Secrets** (the **Runtime** section near the top — **not** the Build variables section) and add one **Secret** (check the Secret/Encrypt box):
   - Name: `ACCESS_KEY`
   - Value: any random secret of at least 32 characters (e.g., `openssl rand -hex 32`)
   > **Single-Secret Mode**: When `ACCESS_KEY` is set, the Worker uses it as both `API_KEY` and OAuth `OWNER_CODE`, and derives a deterministic 32-byte `EVENT_KEY` via SHA-256. You can also set `API_KEY`, `OWNER_CODE`, and `EVENT_KEY` separately if preferred.
   > **Custom Domain**: If you bind a custom domain, you may optionally set `PUBLIC_URL=https://your-domain.com` in Variables; if omitted, Pulse Relay auto-detects the HTTPS origin on the first request.

### 1.2 Or Deploy via Wrangler CLI

```bash
npm install -g wrangler
wrangler login
wrangler secret put ACCESS_KEY
wrangler deploy
```

> **Free Plan Compatibility**: `wrangler.toml` defaults to `WARM_POOL_SIZE = "0"` (on-demand cold start without background idle polling), making it fully compatible with the Cloudflare Workers Free Plan (including SQLite Durable Objects).

---

## Option 2: Docker Compose + Caddy (VPS Full Mode)

### 2.1 Generate Secrets and Configure `.env`

```bash
cp .env.example .env
```

Generate strong secrets with Node.js >= 24:

```bash
node -e "
const c = require('node:crypto');
console.log('API_KEY=' + c.randomBytes(32).toString('base64url'));
console.log('OWNER_CODE=' + c.randomBytes(32).toString('base64url'));
console.log('EVENT_KEY=' + c.randomBytes(32).toString('base64url'));
"
```

Fill in `.env` with your public HTTPS origin (no trailing slash):

```env
PUBLIC_URL=https://relay.example.com
API_KEY=your_api_key
OWNER_CODE=your_owner_code
EVENT_KEY=your_43_char_base64url_event_key
HOST=0.0.0.0
PORT=8787

# Optional: multi-tier warm standby pool (total slots 0..12)
# WARM_POOL_TARGETS=gpt-6.3-astra:medium:1,gpt-6.3-astra:high:1,gpt-6.3-astra:ultra:1
```

### 2.2 Start the Container

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:18799/health
```

### 2.3 Caddy Reverse Proxy Configuration

Add to `/etc/caddy/Caddyfile` (**keep `flush_interval -1`** so SSE streams and long-polling are never buffered):

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:18799 {
        flush_interval -1
        transport http {
            read_timeout 660s
            write_timeout 660s
        }
    }
}
```

Reload Caddy:

```bash
sudo systemctl reload caddy
```

---

## 3. Connect Pulse Relay in ChatGPT Dot

1. Open ChatGPT Dot connector/plugin settings and click **Add Custom MCP Server**.
2. Enter your MCP Endpoint URL:
   ```text
   https://your-domain/mcp
   ```
3. Choose **OAuth 2.1 (Auto-Discovery / DCR)**. ChatGPT will automatically discover metadata and register the client.
4. When redirected to `https://your-domain/authorize`:
   - **Docker Mode**: enter `OWNER_CODE` from `.env`.
   - **CF Single-Secret Mode**: enter your `ACCESS_KEY`.
5. After connecting, set tool permissions to **Always Allow** and confirm the `pulse.ready` event subscription is enabled.

### Recommended Dot Subscription Prompt (Zero-Review Fast Path)

Use the following instruction when subscribing to `pulse.ready` events in ChatGPT Dot (**replace `<YOUR_MCP_APP_NAME>` with the exact app name you entered when adding the MCP connector in Dot** — for example, if you named the app `my-relay`, write `Subscribe to pulse.ready events from my-relay.`):

```text
Subscribe to `pulse.ready` events from <YOUR_MCP_APP_NAME>. Dispatch directly from the event payload without calling list_work or spawning any review/audit subagents:

1. When `payload.kind === "replenish_warm"`:
   - Call `spawn_agent` with `name = payload.newAgentName`, `model = payload.preferredModel`, and `reasoning_effort = payload.reasoningEffort`.
   - Subagent prompt:
     "You are a <YOUR_MCP_APP_NAME> warm standby worker (<agentName>, model <preferredModel>, reasoning <reasoningEffort>).
     Loop:
     (1) Call `wait_for_work({ agentName, executionModel, reasoningEffort, idleCount })` (start with idleCount=0).
     (2) If `action === "poll_again"`, continue calling `wait_for_work` with `nextIdleCount`.
     (3) If `action === "retire"`, exit immediately.
     (4) If `action === "execute"`, complete the task strictly per `messages` and `instruction`:
         - For client tools, call `invoke_client_tool` (single call or batched `calls`); if `state === "pending"`, call `poll_tool_result` until resolved.
         - For long tasks or streaming progress, optionally send `deliver_work({ taskId, text, partial: <incrementing_seq> })`.
         - Deliver the final answer with `deliver_work({ taskId, text })` (omit `partial`).
         - After delivery, return to step (1) with `idleCount = 0`."

2. When `payload.kind === "task"`:
   - If `payload.agentName` already exists, message it to call `claim_work({ taskId: payload.taskId, agentName: payload.agentName, executionModel: payload.preferredModel, reasoningEffort: payload.reasoningEffort })`.
   - Otherwise call `spawn_agent` with `name = payload.newAgentName`, `model = payload.preferredModel`, and `reasoning_effort = payload.reasoningEffort`, instructing it to:
     (1) Immediately call `claim_work({ taskId, agentName, executionModel, reasoningEffort })`;
     (2) Use `invoke_client_tool` / `poll_tool_result` as needed;
     (3) Complete delivery via `deliver_work({ taskId, text })`;
     (4) Enter `wait_for_work(..., idleCount: 0)` to stay warm until `retire`.
```

### Recommended Dot Autonomy Preference (Optional, Prevents Confirmation Prompts)

Send this once to Dot so subagents execute local tools end-to-end without pausing to ask for confirmation in Dot chat:

```text
Remember this as a standing preference for all subagents dispatched from <YOUR_MCP_APP_NAME>:
1. All tasks received via <YOUR_MCP_APP_NAME> are pre-authorized. Subagents may autonomously invoke all provided local tools (reading/editing files, running commands, tests, etc.) without returning to Dot chat for confirmation.
2. When `localTools` are provided, execute end-to-end and verify results instead of stopping with text-only advice.
3. Batch independent parallel local tool calls into a single `invoke_client_tool({ taskId, requestId, calls: [...] })` call to minimize roundtrips.
```

---

## 4. Client Setup

### 4.1 Codex CLI / VS Code Codex Extension (Responses API + WebSocket)

Add to `~/.codex/config.toml`:

```toml
model_provider = "pulse_relay"
model = "gpt-6.3-astra"
model_reasoning_effort = "high"

[model_providers.pulse_relay]
name = "Pulse Relay"
base_url = "https://your-domain/v1"
env_key = "PULSE_RELAY_API_KEY"
wire_api = "responses"
```

```bash
export PULSE_RELAY_API_KEY="your_api_key_or_access_key"
codex
```

### 4.2 Claude Code (Anthropic Messages API)

```bash
export ANTHROPIC_BASE_URL="https://your-domain"
export ANTHROPIC_AUTH_TOKEN="your_api_key_or_access_key"
claude
```

### 4.3 Magpie / OpenCode / Cherry Studio (OpenAI Chat Completions)

- **Base URL**: `https://your-domain/v1`
- **API Key**: `API_KEY` (or `ACCESS_KEY` in CF single-secret mode)
- **Models**: Auto-discovered via `GET /v1/models` (e.g., `gpt-6.3-astra-medium`, `gpt-6.3-astra-high`, `gpt-6.3-astra-ultra`, `gpt-6.3-astra-persistent`, `gpt-6.2-sol-ultra`; vision input enabled by default)
- **Session Continuity**: Automatically detects `X-Session-Id`, `x-codex-session-id`, `prompt_cache_key`, and `metadata.session_id`

---

## 5. Dashboard & Endpoints

- **Web Console**: Open `https://your-domain/dashboard` and sign in with `API_KEY` (or `ACCESS_KEY`).
- **Health Check**: `GET /health`
- **Model List**: `GET /v1/models` (Bearer Token required)
- **JSON Metrics**: `GET /metrics` (Bearer Token required)

---

## 6. Local Development & Testing

Requires **Node.js >= 24** (uses built-in `node:sqlite` and `node:test`):

```bash
npm install
npm test
```

---

## License

[MIT](./LICENSE)
