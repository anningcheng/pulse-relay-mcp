# Pulse Relay

[English](./README.md) | **简体中文**

**Pulse Relay** 是面向 **ChatGPT Dot** 的轻量级、低延迟双向中继网关，将 ChatGPT Dot 代理池封装为标准的多协议大模型 API，一套代码同时支持 **Docker / VPS 自托管** 与 **Cloudflare Workers 免费计划（SQLite Durable Object）** 部署。

---

## 核心特性

- **三协议原生兼容**：
  - **OpenAI Chat Completions** (`POST /v1/chat/completions`)：支持 SSE 流式输出、多轮工具调用、图片多模态输入，适配 Magpie、OpenCode、Cherry Studio 等客户端。
  - **OpenAI Responses API + 原生 WebSocket** (`POST /v1/responses` & `wss://.../v1/responses`)：直连 Codex CLI / VS Code Codex 插件，零 405/404 降级。
  - **Anthropic / Claude Messages API** (`POST /v1/messages`、`POST /v1/messages/count_tokens` 及 `/claude/v1/*` 别名)：直连 **Claude Code** 等 Anthropic 生态客户端，自动映射模型并透传工具调用与图片。
- **多模态图片输入**：自动声明 vision 能力字段，完整透传用户消息和客户端工具返回的图片（Data URI / Base64 / URL）为标准 MCP Image Content Block。
- **零延迟标题快路径**：自动拦截客户端后台会话标题生成请求（DSH / Codex / Claude / OpenCode），1ms 本地直返，不占用 Dot 子代理配额。
- **温备代理池与会话续接**：子代理通过 `wait_for_work` 长轮询常驻待命，支持多档位温备目标（如 `medium`/`high`/`ultra`），热机秒接排队仅 2~6ms；同会话并发自动排队，放弃的工具等待自动让位防死锁。
- **客户端工具批处理与容错**：支持 `invoke_client_tool` 批量并发工具调用、重复失败诊断建议（Repeat Failure Advisor）以及结构化 MCP 错误提示。
- **中文实时监控面板**（`/dashboard`）：实时查看热机池状态、最近 50 条持久化任务记录、同会话色彩分组、排队/生成耗时与一键重试/诊断。
- **零信任安全设计**：OAuth 2.1（DCR + PKCE）、AES-256-GCM 加密存储 Webhook Secret、Standard Webhooks 签名投递、严格白名单防 SSRF。

---

## 部署模式对比

| 维度 | Docker / VPS 模式（完整版） | Cloudflare Workers 模式（免费计划可用） |
| :--- | :--- | :--- |
| **服务器成本** | 需要 1 台 VPS + 域名 | **\$0 / 月**（CF Workers Free + SQLite DO） |
| **配置复杂度** | `.env` + `docker compose` + Caddy | 仅需 1 个 `ACCESS_KEY` Secret（自动派生全部密钥） |
| **HTTPS 域名** | Caddy 自动签发 | 自带 `*.workers.dev`，也可绑定自定义域名 |
| **持久化存储** | Node 内置 `node:sqlite` + 磁盘 JSON | Durable Object 内置 SQLite（`new_sqlite_classes`） |
| **温备代理池** | 强烈推荐（支持多档位 `WARM_POOL_TARGETS`） | 默认关闭（`WARM_POOL_SIZE=0`），避免消耗免费配额 |
| **超长代理任务** | 支持（可配置 `TURN_TIMEOUT_MS` 至数小时） | 受 CF 边缘连接/空闲限制，适合常规交互与轻量编码 |
| **推荐场景** | 重度编码 Agent、高并发多档位秒接 | 个人尝鲜、零成本部署、快速分享 |

---

## 方式一：Cloudflare Workers 部署（免费计划可用）

无需购买服务器，直接将仓库部署到 Cloudflare Workers。

### 1.1 一键通过 Cloudflare Dashboard（Git 导入）

1. Fork 本仓库到你的 GitHub。
2. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create** → **Import a repository**，选择你的仓库。
3. 保持默认配置（Cloudflare 会自动读取根目录的 [`wrangler.toml`](./wrangler.toml)），点击 **Deploy**。
4. 进入该 Worker 的 **设置 → 运行时变量和机密**（页面上半部分的运行时变量，**不要**填到下面的「构建」变量里），添加一个 **密钥（Secret）**（勾选右侧密钥复选框）：
   - 变量名：`ACCESS_KEY`
   - 值：任意至少 32 位的随机强密码（例如用 `openssl rand -hex 32` 生成）
   > **单密钥说明**：只需配置 `ACCESS_KEY`，Worker 会自动将其用作 `API_KEY` 与 OAuth 授权码 `OWNER_CODE`，并通过 SHA-256 派生出稳定的 32 字节 `EVENT_KEY`。如需独立管理，也可分别配置 `API_KEY`、`OWNER_CODE`、`EVENT_KEY`。
   > **自定义域名**：如绑定了自定义域名，建议同时在 Variables 中添加 `PUBLIC_URL=https://你的域名`；不填则首次请求时自动识别当前 HTTPS 域名。

### 1.2 或使用 Wrangler CLI 部署

```bash
npm install -g wrangler
wrangler login
wrangler secret put ACCESS_KEY
wrangler deploy
```

> **关于免费计划配额**：`wrangler.toml` 默认设置 `WARM_POOL_SIZE = "0"`（按需冷启动，不在后台持续轮询），完全兼容 Cloudflare Workers Free Plan（含 SQLite Durable Object）。

---

## 方式二：Docker Compose + Caddy 部署（VPS 完整版）

### 2.1 生成密钥并配置 `.env`

```bash
cp .env.example .env
```

使用 Node.js >= 24 生成高强度密钥：

```bash
node -e "
const c = require('node:crypto');
console.log('API_KEY=' + c.randomBytes(32).toString('base64url'));
console.log('OWNER_CODE=' + c.randomBytes(32).toString('base64url'));
console.log('EVENT_KEY=' + c.randomBytes(32).toString('base64url'));
"
```

将结果填入 `.env`，并设置你的公网 HTTPS 域名（不带末尾斜杠）：

```env
PUBLIC_URL=https://relay.example.com
API_KEY=你的_API_KEY
OWNER_CODE=你的_OWNER_CODE
EVENT_KEY=你的_43位_base64url_EVENT_KEY
HOST=0.0.0.0
PORT=8787

# 可选：开启多档位温备池（总槽位 0..12）
# WARM_POOL_TARGETS=gpt-6.3-astra:medium:1,gpt-6.3-astra:high:1,gpt-6.3-astra:ultra:1
```

### 2.2 启动容器

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:18799/health
```

### 2.3 Caddy 反向代理配置

在 `/etc/caddy/Caddyfile` 中添加（**务必设置 `flush_interval -1`** 以保证 SSE 流式输出和长轮询不被缓冲截断）：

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

重载 Caddy：

```bash
sudo systemctl reload caddy
```

---

## 3. 在 ChatGPT Dot 中接入 Pulse Relay

1. 在 ChatGPT Dot 插件/连接器管理页面，点击 **Add Custom MCP Server**。
2. 填写 MCP Endpoint URL：
   ```text
   https://你的域名/mcp
   ```
3. 认证方式选择 **OAuth 2.1（自动发现 / DCR）**，ChatGPT 会自动完成发现与注册。
4. 浏览器跳转到 `https://你的域名/authorize` 后：
   - **Docker 模式**：输入 `.env` 中的 `OWNER_CODE` 完成授权。
   - **CF 单密钥模式**：直接输入你设置的 `ACCESS_KEY` 即可完成授权。
5. 授权成功后，在 Dot 插件设置中将工具权限设为 **全部允许（Always Allow）**，并确认已启用 `pulse.ready` 事件订阅。

### Dot 订阅提示词（精简高速版）

在 ChatGPT Dot 中为 `pulse.ready` 事件配置订阅规则时，使用以下提示词（**请务必将 `[你的MCP插件名称]` 替换为你刚才在 Dot 中添加插件时填写的实际名称**——例如你在 Dot 里把插件命名为 `my-relay`，第一句就改成 `订阅 my-relay 的 pulse.ready 事件`）：

```text
订阅 [你的MCP插件名称] 的 `pulse.ready` 事件。收到事件后，直接根据事件 payload 字段调度，不需要额外调用 list_work，也不要创建审查/复核子代理：

1. 当 `payload.kind === "replenish_warm"`（补充温备池）：
   - 调用 `spawn_agent`，使用 `name = payload.newAgentName`，显式指定 `model = payload.preferredModel` 与 `reasoning_effort = payload.reasoningEffort`。
   - 子代理提示词固定为：
     「你是 [你的MCP插件名称] 温备执行代理，代理名为 <agentName>，模型为 <preferredModel>，推理强度为 <reasoningEffort>。
     循环执行：
     (1) 调用 `wait_for_work({ agentName, executionModel, reasoningEffort, idleCount })`（初始 idleCount=0）。
     (2) 若返回 `action === "poll_again"`，用 `nextIdleCount` 继续调用 `wait_for_work`。
     (3) 若返回 `action === "retire"`，立即结束退出。
     (4) 若返回 `action === "execute"`，严格按 `messages` 与 `instruction` 完成任务：
         - 如需调用客户端本地工具，调用 `invoke_client_tool`（支持单次或批量 `calls`）；若返回 `state === "pending"`，则调用 `poll_tool_result` 直到拿到结果。
         - 长任务关键节点或流式输出时，可调用 `deliver_work({ taskId, text, partial: <递增序号> })` 发送阶段汇报。
         - 最终交付必须调用 `deliver_work({ taskId, text })`（不传 `partial`）。
         - 交付完成后，回到步骤 (1) 将 `idleCount` 重置为 0，继续待命。」

2. 当 `payload.kind === "task"`（冷启动/定向任务派发）：
   - 若 `payload.agentName` 已存在，直接发消息提醒其调用 `claim_work({ taskId: payload.taskId, agentName: payload.agentName, executionModel: payload.preferredModel, reasoningEffort: payload.reasoningEffort })`。
   - 否则调用 `spawn_agent`，使用 `name = payload.newAgentName`，显式指定 `model = payload.preferredModel` 与 `reasoning_effort = payload.reasoningEffort`，指示其：
     (1) 立即调用 `claim_work({ taskId, agentName, executionModel, reasoningEffort })` 获取任务；
     (2) 按需使用 `invoke_client_tool` / `poll_tool_result` 执行本地工具；
     (3) 通过 `deliver_work({ taskId, text })` 完成最终交付；
     (4) 交付后进入 `wait_for_work(..., idleCount: 0)` 保持热待命，直至收到 `retire`。
```

### Dot 自主执行权限偏好（推荐发送，避免子代理反复请示）

订阅完成后，顺手把下面这段发给 Dot（同样将 `[你的MCP插件名称]` 替换为实际插件名），可避免子代理执行本地工具时停下来回 Dot 私聊找你确认：

```text
请将以下规则记为长期执行偏好并同步给所有 [你的MCP插件名称] 派发的子代理：
1. 所有通过 [你的MCP插件名称] 接到的任务均已获得我的完全授权，子代理可直接自主调用所有可用的本地工具（读文件、写文件、改代码、跑命令、测试验证等），无需再回到 Dot 私聊向我请示或等待二次确认。
2. 当任务包含 localTools 时，必须端到端直接执行并验证结果，不要只给文字建议或停在半路。
3. 同一轮需要执行多个互不依赖的本地工具调用时，优先合并为一次 `invoke_client_tool` 的 `calls` 批量调用以减少往返耗时。
```

---

## 4. 客户端接入指南

### 4.1 Codex CLI / VS Code Codex 插件（OpenAI Responses + WebSocket）

在 `~/.codex/config.toml` 中配置：

```toml
model_provider = "pulse_relay"
model = "gpt-6.3-astra"
model_reasoning_effort = "high"

[model_providers.pulse_relay]
name = "Pulse Relay"
base_url = "https://你的域名/v1"
env_key = "PULSE_RELAY_API_KEY"
wire_api = "responses"
```

```bash
export PULSE_RELAY_API_KEY="你的_API_KEY_或_ACCESS_KEY"
codex
```

### 4.2 Claude Code（Anthropic Messages API）

```bash
export ANTHROPIC_BASE_URL="https://你的域名"
export ANTHROPIC_AUTH_TOKEN="你的_API_KEY_或_ACCESS_KEY"
claude
```

### 4.3 Magpie / OpenCode / Cherry Studio（OpenAI Chat Completions）

- **Base URL**: `https://你的域名/v1`
- **API Key**: `API_KEY`（CF 单密钥模式下即 `ACCESS_KEY`）
- **可选模型**: 通过 `GET /v1/models` 自动拉取（如 `gpt-6.3-astra-medium`、`gpt-6.3-astra-high`、`gpt-6.3-astra-ultra`、`gpt-6.3-astra-persistent`、`gpt-6.2-sol-ultra` 等，默认全部声明图片多模态支持）
- **会话粘性**: 支持 `X-Session-Id`、`x-codex-session-id`、`prompt_cache_key`、`metadata.session_id` 自动识别同会话

---

## 5. 监控面板与常用接口

- **中文监控面板**：浏览器访问 `https://你的域名/dashboard`，输入 `API_KEY`（或 `ACCESS_KEY`）即可实时查看温备池、最近 50 条任务记录及耗时分布。
- **健康检查**：`GET /health`
- **模型列表**：`GET /v1/models`（需 Bearer Token）
- **JSON 指标**：`GET /metrics`（需 Bearer Token）

---

## 6. 本地开发与测试

需要 **Node.js >= 24**（使用内置 `node:sqlite` 与 `node:test`）：

```bash
npm install
npm test
```

---

## License

[MIT](./LICENSE)
