# Pulse Relay

`pulse-relay` 是面向 ChatGPT Dot 的轻量级、低延迟双向中继网关，将 ChatGPT Dot 代理池包装为标准 **OpenAI Chat Completions (`/v1/chat/completions`)** 与 **OpenAI Responses API (`/v1/responses`)**。

核心特性：
- **零审查快路径**：去掉所有冗余的 review / audit 环节，事件直达调度。
- **温备代理池（Warm Standby Pool）**：子代理通过 `wait_for_work` 长轮询常驻待命，首字延迟显著降低。
- **双协议网关**：同时原生支持 `/v1/chat/completions`（Magpie / 通用客户端）与 `/v1/responses`（Codex CLI / 新版 OpenAI SDK），SSE 立即 `flushHeaders()` 并每 10s 发送 `: keepalive`。
- **同会话自动排队**：同一 `X-Session-Id` 并发请求自动排队等待，不再粗暴返回 409。

---

## 1. Docker Compose + Caddy 部署

### 1.1 生成密钥并配置 `.env`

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
```

### 1.2 启动容器

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:18799/health
```

### 1.3 Caddy 反向代理配置

在 `/etc/caddy/Caddyfile` 中添加（**务必关闭缓冲**以保证 SSE 流式输出和长轮询不被截断）：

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

## 2. ChatGPT Plugins / Dot 中配置 OAuth

1. 在 ChatGPT Dot 插件/连接器管理页面，点击 **Add Custom MCP Server**。
2. 填写 MCP Endpoint URL：
   ```text
   https://relay.example.com/mcp
   ```
3. 认证方式选择 **OAuth 2.1（自动发现 / DCR）**，ChatGPT 会自动请求：
   - `/.well-known/oauth-protected-resource`
   - `/.well-known/oauth-authorization-server`
   - `/register`（动态客户端注册）
4. 浏览器跳转到 `https://relay.example.com/authorize` 后，输入 `.env` 中的 `OWNER_CODE` 完成授权。
5. 授权成功后，在 Dot 中确认已启用 `pulse-relay` 连接器及其事件订阅权限。

---

## 3. Dot 订阅与温备池提示词（零审查精简版）

在 ChatGPT Dot 中创建面向 `pulse.ready` 事件的订阅/自动化指令时，直接使用以下精简提示词（**无任何审查代理开销**）：

```text
订阅 pulse-relay 的 `pulse.ready` 事件。收到事件后，直接根据事件 payload 字段调度，不需要额外调用 list_work，也不要创建任何审查/复核子代理：

1. 当 `payload.kind === "replenish_warm"`（补充温备池）：
   - 调用 `spawn_agent`，使用 `name = payload.newAgentName`，显式指定 `model = payload.preferredModel` 与 `reasoning_effort = payload.reasoningEffort`。
   - 子代理提示词固定为：
     「你是 pulse-relay 温备执行代理，代理名为 <agentName>，模型为 <preferredModel>，推理强度为 <reasoningEffort>。
     循环执行：
     (1) 调用 `wait_for_work({ agentName, executionModel, reasoningEffort, idleCount })`（初始 idleCount=0）。
     (2) 若返回 `action === "poll_again"`，用 `nextIdleCount` 继续调用 `wait_for_work`。
     (3) 若返回 `action === "retire"`，立即结束退出。
     (4) 若返回 `action === "execute"`，严格按 `messages` 与 `instruction` 完成任务：
         - 如需调用客户端本地工具，调用 `invoke_client_tool`（内置短等待）；若返回 `state === "pending"`，则调用 `poll_tool_result` 直到拿到结果。
         - 流式或分段输出时可调用 `deliver_work({ taskId, text, partial: <递增序号> })`。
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

---

## 4. 客户端接入示例

### 4.1 Magpie / OpenAI Chat Completions 客户端

- **Base URL**: `https://relay.example.com/v1`
- **API Key**: `.env` 中的 `API_KEY`
- **推荐模型**: `gpt-6.3-astra-low`、`gpt-6.3-astra-high`、`gpt-6.2-sol-ultra`、`gpt-auto`
- **会话粘性（可选）**：传递请求头 `X-Session-Id: <your-session-id>`；若省略，网关会自动生成临时会话 ID，开箱即用。

### 4.2 Codex CLI（直连 `/v1/responses`，无需 Magpie）

在 `~/.codex/config.toml` 中配置：

```toml
model_provider = "pulse_relay"
model = "gpt-6.3-astra"
model_reasoning_effort = "high"

[model_providers.pulse_relay]
name = "Pulse Relay"
base_url = "https://relay.example.com/v1"
env_key = "PULSE_RELAY_API_KEY"
wire_api = "responses"
```

设置环境变量后直接运行 `codex`：

```bash
export PULSE_RELAY_API_KEY="你的_API_KEY"
codex
```

### 4.3 `curl` 测试示例

查看可用模型：

```bash
curl -sS https://relay.example.com/v1/models \
  -H "Authorization: Bearer $API_KEY" | jq .
```

Chat Completions 流式请求：

```bash
curl -N https://relay.example.com/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "X-Session-Id: demo-session-1" \
  -d '{
    "model": "gpt-6.3-astra",
    "reasoning_effort": "low",
    "stream": true,
    "stream_options": { "include_usage": true },
    "messages": [
      { "role": "user", "content": "用一句话介绍 Pulse Relay。" }
    ]
  }'
```

Responses API 流式请求：

```bash
curl -N https://relay.example.com/v1/responses \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gpt-6.3-astra",
    "reasoning": { "effort": "medium" },
    "stream": true,
    "instructions": "回答简洁准确。",
    "input": "列出 3 个 Node.js 24 的实用内置特性。"
  }'
```

查看运行指标：

```bash
curl -sS https://relay.example.com/metrics \
  -H "Authorization: Bearer $API_KEY" | jq .
```
