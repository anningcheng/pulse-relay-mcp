export function renderConsoleHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>热机中控台</title>
  <style>
    :root {
      --bg: #0b0f17;
      --bg-elev: #111827;
      --bg-card: #131b2b;
      --bg-card-hover: #182236;
      --border: #233047;
      --border-subtle: #1c273b;
      --text: #e6edf7;
      --text-muted: #8ea0bc;
      --text-dim: #64748b;
      --green: #22c55e;
      --green-bg: rgba(34, 197, 94, 0.14);
      --green-border: rgba(34, 197, 94, 0.35);
      --blue: #3b82f6;
      --blue-bg: rgba(59, 130, 246, 0.14);
      --blue-border: rgba(59, 130, 246, 0.35);
      --amber: #f59e0b;
      --amber-bg: rgba(245, 158, 11, 0.14);
      --amber-border: rgba(245, 158, 11, 0.35);
      --red: #ef4444;
      --red-bg: rgba(239, 68, 68, 0.14);
      --red-border: rgba(239, 68, 68, 0.35);
      --purple: #a855f7;
      --purple-bg: rgba(168, 85, 247, 0.14);
      --cyan: #06b6d4;
      --radius: 12px;
      --radius-sm: 8px;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: var(--sans);
      background: radial-gradient(circle at 15% -10%, rgba(59, 130, 246, 0.12), transparent 40%),
                  radial-gradient(circle at 85% -10%, rgba(34, 197, 94, 0.08), transparent 35%),
                  var(--bg);
      color: var(--text);
      min-height: 100vh;
      line-height: 1.45;
      -webkit-font-smoothing: antialiased;
    }

    .container {
      max-width: 1440px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }

    /* Header */
    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 20px;
      background: rgba(19, 27, 43, 0.85);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      backdrop-filter: blur(8px);
      margin-bottom: 18px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .brand-logo {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: linear-gradient(135deg, #2563eb, #06b6d4);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 16px;
      color: #fff;
      box-shadow: 0 4px 16px rgba(37, 99, 235, 0.35);
      flex-shrink: 0;
    }

    .brand-title {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .brand-sub {
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 2px;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.7);
      color: var(--text-muted);
    }

    .status-pill.ok {
      color: var(--green);
      border-color: var(--green-border);
      background: var(--green-bg);
    }

    .status-pill.warn {
      color: var(--amber);
      border-color: var(--amber-border);
      background: var(--amber-bg);
    }

    .status-pill.err {
      color: var(--red);
      border-color: var(--red-border);
      background: var(--red-bg);
    }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: currentColor;
      display: inline-block;
    }

    .dot.pulse {
      animation: pulse 1.8s infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }

    .header-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .key-box {
      display: flex;
      align-items: center;
      gap: 6px;
      background: #0d1320;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 4px 6px 4px 10px;
    }

    .key-box.invalid {
      border-color: var(--red);
      box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.18);
    }

    .key-label {
      font-size: 12px;
      color: var(--text-muted);
      white-space: nowrap;
      font-weight: 600;
    }

    .key-input {
      background: transparent;
      border: none;
      outline: none;
      color: var(--text);
      font-family: var(--mono);
      font-size: 12.5px;
      width: 210px;
      padding: 4px 4px;
    }

    .key-input::placeholder {
      color: var(--text-dim);
    }

    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: #182235;
      color: var(--text);
      font-family: var(--sans);
      font-size: 12.5px;
      font-weight: 600;
      padding: 7px 12px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 0.15s, border-color 0.15s, transform 0.08s;
      white-space: nowrap;
    }

    .btn:hover:not(:disabled) {
      background: #22304a;
      border-color: #34476a;
    }

    .btn:active:not(:disabled) {
      transform: translateY(1px);
    }

    .btn:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .btn-sm {
      padding: 4px 8px;
      font-size: 11.5px;
    }

    .btn-primary {
      background: linear-gradient(135deg, #2563eb, #1d4ed8);
      border-color: rgba(96, 165, 250, 0.4);
      color: #fff;
    }

    .btn-primary:hover:not(:disabled) {
      background: linear-gradient(135deg, #3b82f6, #2563eb);
      border-color: rgba(147, 197, 253, 0.6);
    }

    .btn-warm {
      background: linear-gradient(135deg, #16a34a, #15803d);
      border-color: rgba(74, 222, 128, 0.4);
      color: #fff;
    }

    .btn-warm:hover:not(:disabled) {
      background: linear-gradient(135deg, #22c55e, #16a34a);
    }

    .btn-ghost {
      background: transparent;
      border-color: transparent;
      color: var(--text-muted);
    }

    .btn-ghost:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.06);
      color: var(--text);
      border-color: transparent;
    }

    /* Auth banner */
    .auth-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      margin-bottom: 18px;
      border-radius: var(--radius);
      border: 1px solid var(--amber-border);
      background: var(--amber-bg);
      color: #fde68a;
      font-size: 13px;
    }

    .auth-banner.visible { display: flex; }
    .auth-banner.error {
      border-color: var(--red-border);
      background: var(--red-bg);
      color: #fecaca;
    }

    /* KPI Grid */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(6, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 18px;
    }

    @media (max-width: 1240px) {
      .kpi-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    }

    @media (max-width: 700px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }

    .kpi-card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-height: 112px;
    }

    .kpi-label {
      font-size: 12px;
      color: var(--text-muted);
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }

    .kpi-value {
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 8px 0 4px;
      font-variant-numeric: tabular-nums;
    }

    .kpi-sub {
      font-size: 11.5px;
      color: var(--text-muted);
      font-family: var(--sans);
    }

    .slot-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      margin-top: 6px;
    }

    .slot-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.65);
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .slot-pill.ready {
      color: #4ade80;
      border-color: var(--green-border);
      background: var(--green-bg);
    }

    .slot-pill.warming {
      color: #fbbf24;
      border-color: var(--amber-border);
      background: var(--amber-bg);
    }

    .select-input {
      appearance: none;
      -webkit-appearance: none;
      border: 1px solid var(--border);
      background: #0d1320;
      color: var(--text);
      font-family: var(--sans);
      font-size: 12.5px;
      font-weight: 600;
      padding: 7px 26px 7px 11px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      outline: none;
      background-image: linear-gradient(45deg, transparent 50%, var(--text-muted) 50%),
                        linear-gradient(135deg, var(--text-muted) 50%, transparent 50%);
      background-position: calc(100% - 13px) 50%, calc(100% - 8px) 50%;
      background-size: 5px 5px, 5px 5px;
      background-repeat: no-repeat;
      transition: border-color 0.15s, background-color 0.15s;
    }

    .select-input:hover:not(:disabled) {
      border-color: #34476a;
      background-color: #131c2e;
    }

    .select-input:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .p50-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      margin-top: 6px;
    }

    .p50-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 12px;
      font-family: var(--mono);
    }

    .p50-tag {
      font-family: var(--sans);
      font-weight: 600;
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 4px;
    }

    .tag-warm { background: var(--green-bg); color: #4ade80; border: 1px solid var(--green-border); }
    .tag-hot { background: var(--blue-bg); color: #60a5fa; border: 1px solid var(--blue-border); }
    .tag-cold { background: var(--amber-bg); color: #fbbf24; border: 1px solid var(--amber-border); }

    /* Action Bar */
    .action-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      margin-bottom: 18px;
    }

    .action-left {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .action-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 14px;
      font-size: 12px;
      color: var(--text-muted);
      font-family: var(--sans);
    }

    .action-meta strong {
      color: var(--text);
      font-weight: 600;
    }

    /* Panels Grid */
    .panels-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      margin-bottom: 18px;
    }

    @media (max-width: 1024px) {
      .panels-grid { grid-template-columns: 1fr; }
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--border-subtle);
      background: rgba(15, 23, 42, 0.45);
    }

    .card-title {
      font-size: 14px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .count-chip {
      font-size: 11.5px;
      font-family: var(--mono);
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 999px;
      background: #1e293b;
      color: var(--text-muted);
      border: 1px solid var(--border);
    }

    .card-body {
      padding: 0;
      overflow-x: auto;
      flex: 1;
    }

    .sub-section-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--amber);
      padding: 8px 16px;
      background: rgba(245, 158, 11, 0.06);
      border-top: 1px solid var(--border-subtle);
      border-bottom: 1px solid var(--border-subtle);
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Tables */
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.5px;
    }

    th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      color: var(--text-dim);
      text-transform: uppercase;
      letter-spacing: 0.03em;
      padding: 9px 14px;
      border-bottom: 1px solid var(--border-subtle);
      background: rgba(11, 15, 23, 0.35);
      white-space: nowrap;
    }

    td {
      padding: 9px 14px;
      border-bottom: 1px solid rgba(35, 48, 71, 0.45);
      vertical-align: middle;
      white-space: nowrap;
    }

    tbody tr:last-child td {
      border-bottom: none;
    }

    tbody tr:hover {
      background: rgba(255, 255, 255, 0.025);
    }

    .mono {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }

    .muted {
      color: var(--text-muted);
    }

    .empty-state {
      padding: 26px 16px;
      text-align: center;
      color: var(--text-dim);
      font-size: 12.5px;
    }

    /* Badges */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      font-weight: 600;
      font-family: var(--sans);
      border: 1px solid transparent;
    }

    .badge-warm_pool {
      background: var(--green-bg);
      color: #4ade80;
      border-color: var(--green-border);
    }

    .badge-hot_session {
      background: var(--blue-bg);
      color: #60a5fa;
      border-color: var(--blue-border);
    }

    .badge-cold_webhook {
      background: var(--amber-bg);
      color: #fbbf24;
      border-color: var(--amber-border);
    }

    .badge-ok {
      background: var(--green-bg);
      color: #4ade80;
      border-color: var(--green-border);
    }

    .badge-run {
      background: var(--blue-bg);
      color: #60a5fa;
      border-color: var(--blue-border);
    }

    .badge-err {
      background: var(--red-bg);
      color: #f87171;
      border-color: var(--red-border);
    }

    .badge-neutral {
      background: rgba(148, 163, 184, 0.12);
      color: #cbd5e1;
      border-color: rgba(148, 163, 184, 0.25);
    }

    /* Toast */
    .toast-container {
      position: fixed;
      right: 20px;
      bottom: 20px;
      z-index: 9999;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-width: 380px;
    }

    .toast {
      padding: 11px 15px;
      border-radius: var(--radius-sm);
      font-size: 13px;
      font-weight: 500;
      border: 1px solid var(--border);
      background: #162033;
      color: var(--text);
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
      animation: fadeInUp 0.18s ease-out;
    }

    .toast.ok {
      border-color: var(--green-border);
      background: #0f2419;
      color: #bbf7d0;
    }

    .toast.err {
      border-color: var(--red-border);
      background: #2a1215;
      color: #fecaca;
    }

    @keyframes fadeInUp {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .num-right { text-align: right; }
      .sess-pill { display:inline-flex; align-items:center; gap:6px; padding:2px 9px; border-radius:999px; cursor:pointer; font-family:inherit; font-size:12px; border:1px solid rgba(255,255,255,0.10); background:rgba(255,255,255,0.03); color:inherit; transition:background .15s, border-color .15s; }
    .sess-pill:hover { background:rgba(255,255,255,0.09); }
    .sess-pill.active { border-color:currentColor; background:rgba(255,255,255,0.12); }
    .sess-dot { font-size:11px; line-height:1; }
    tr[data-session-id] { transition:opacity .15s, background .15s; }
    body.sess-hover tr[data-session-id].dim { opacity:0.38; }
    body.sess-hover tr[data-session-id].hit { background:rgba(255,255,255,0.09) !important; }
    .group-row td { padding:6px 12px !important; font-size:12px; background:rgba(255,255,255,0.025); border-top:1px solid rgba(255,255,255,0.06); }
    .view-toggle { display:inline-flex; padding:2px; border-radius:8px; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.08); margin-left:12px; }
    .view-toggle button { border:0; background:transparent; color:inherit; opacity:.65; padding:3px 12px; border-radius:6px; font-size:12px; cursor:pointer; font-family:inherit; }
    .view-toggle button.on { background:rgba(96,165,250,0.22); opacity:1; }
    .filter-chip { display:none; align-items:center; gap:8px; margin-left:12px; padding:2px 6px 2px 10px; border-radius:999px; font-size:12px; background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.10); }
    .filter-chip.show { display:inline-flex; }
    .filter-chip button { border:0; background:rgba(255,255,255,0.10); color:inherit; border-radius:999px; padding:1px 8px; font-size:12px; cursor:pointer; font-family:inherit; }
</style>
</head>
<body>
  <div class="container">
    <header class="header">
      <div class="brand">
        <div class="brand-logo">热</div>
        <div>
          <div class="brand-title">
            热机中控台
            <span id="connPill" class="status-pill">
              <span class="dot"></span>
              <span id="connText">未连接</span>
            </span>
          </div>
          <div class="brand-sub" id="lastUpdated">实时查看热机池、子代理待机与响应速度 · 每 3 秒自动刷新</div>
        </div>
      </div>

      <div class="header-controls">
        <div class="key-box" id="keyBox">
          <span class="key-label">访问密钥</span>
          <input
            id="apiKeyInput"
            class="key-input"
            type="password"
            autocomplete="off"
            spellcheck="false"
            placeholder="输入密钥"
          />
          <button id="toggleKeyBtn" class="btn btn-sm btn-ghost" type="button" title="显示或隐藏密钥">显示</button>
          <button id="saveKeyBtn" class="btn btn-sm btn-primary" type="button">保存</button>
          <button id="clearKeyBtn" class="btn btn-sm btn-ghost" type="button" title="清空本地密钥">清空</button>
        </div>

        <button id="pauseBtn" class="btn" type="button">暂停刷新</button>
        <button id="refreshBtn" class="btn" type="button">手动刷新</button>
      </div>
    </header>

    <div id="authBanner" class="auth-banner">
      <span id="authBannerText">请先在右上角输入访问密钥并点击“保存”，即可查看实时数据（密钥仅保存在当前浏览器本地）。</span>
    </div>

    <!-- Top KPI Cards -->
    <section class="kpi-grid">
      <div class="kpi-card">
        <div class="kpi-label">
          <span>服务状态</span>
          <span id="serviceStatusBadge" class="badge badge-neutral">未连接</span>
        </div>
        <div class="kpi-value mono" id="kpiUptime">--</div>
        <div class="kpi-sub" id="kpiHealthSub">等待连接</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>事件订阅</span>
          <span id="subStatusDot" class="dot" style="color: var(--text-dim);"></span>
        </div>
        <div class="kpi-value mono" id="kpiSubs">--</div>
        <div class="kpi-sub" id="kpiSubsSub">实时通知通道</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>温备热机池</span>
          <span id="kpiWarmPendingChip" class="badge badge-neutral">0 预热中</span>
        </div>
        <div class="kpi-value mono" id="kpiWarm">-- / --</div>
        <div class="kpi-sub" id="kpiWarmSub">就绪 / 目标</div>
        <div class="slot-pills" id="kpiWarmSlots"></div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>热待机会话</span>
        </div>
        <div class="kpi-value mono" id="kpiHot">--</div>
        <div class="kpi-sub">会话挂机待命中</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>执行中任务</span>
        </div>
        <div class="kpi-value mono" id="kpiActive">--</div>
        <div class="kpi-sub" id="kpiTotalRecorded">累计已处理：--</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-label">
          <span>响应速度对比</span>
          <span class="muted" style="font-size:11px;">中位总耗时</span>
        </div>
        <div class="p50-list">
          <div class="p50-row">
            <span class="p50-tag tag-warm">热机秒接</span>
            <span id="kpiP50Warm">--</span>
          </div>
          <div class="p50-row">
            <span class="p50-tag tag-hot">热待机续接</span>
            <span id="kpiP50Hot">--</span>
          </div>
          <div class="p50-row">
            <span class="p50-tag tag-cold">冷启动</span>
            <span id="kpiP50Cold">--</span>
          </div>
        </div>
      </div>
    </section>

    <!-- Action Bar -->
    <section class="action-bar">
      <div class="action-left">
        <select id="replenishEffortSelect" class="select-input" aria-label="预热思考强度" title="选择预热思考强度">
          <option value="low">低</option>
          <option value="medium">中</option>
          <option value="high" selected>高</option>
          <option value="ultra">极致</option>
        </select>
        <button id="replenishBtn" class="btn btn-warm" type="button">立即预热 1 个</button>
        <button id="fillPoolBtn" class="btn btn-primary" type="button">补满热机池</button>
        <span id="replenishStatus" class="muted" style="font-size: 12.5px;"></span>
      </div>
      <div class="action-meta">
        <span>默认模型：<strong class="mono" id="cfgModel">--</strong></span>
        <span>思考强度：<strong id="cfgEffort">--</strong></span>
        <span>活跃期剩余：<strong class="mono" id="cfgWindow">--</strong></span>
        <span>最多空转：<strong class="mono" id="cfgIdlePolls">--</strong></span>
      </div>
    </section>

    <!-- Live Subagent Panels -->
    <section class="panels-grid">
      <!-- Warm Pool + Pending Replenishes -->
      <div class="card">
        <div class="card-header">
          <div class="card-title">温备热机池</div>
          <span class="count-chip" id="warmCountChip">0 就绪 · 0 预热中</span>
        </div>
        <div class="card-body">
          <table>
            <thead>
              <tr>
                <th>子代理</th>
                <th>模型</th>
                <th>思考强度</th>
                <th class="num-right">空转次数</th>
                <th class="num-right">已等待</th>
              </tr>
            </thead>
            <tbody id="warmPoolBody">
              <tr><td colspan="5" class="empty-state">暂无数据</td></tr>
            </tbody>
          </table>

          <div class="sub-section-title">
            <span class="dot pulse"></span>
            <span>正在预热</span>
          </div>
          <table>
            <thead>
              <tr>
                <th>子代理</th>
                <th>模型</th>
                <th>思考强度</th>
                <th class="num-right">已耗时</th>
              </tr>
            </thead>
            <tbody id="pendingReplenishBody">
              <tr><td colspan="4" class="empty-state">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Hot Sessions -->
      <div class="card">
        <div class="card-header">
          <div class="card-title">热待机会话</div>
          <span class="count-chip" id="hotCountChip">0</span>
        </div>
        <div class="card-body">
          <table>
            <thead>
              <tr>
                <th>子代理</th>
                <th>会话</th>
                <th>模型</th>
                <th>思考强度</th>
                <th class="num-right">空转次数</th>
                <th class="num-right">已等待</th>
              </tr>
            </thead>
            <tbody id="hotSessionsBody">
              <tr><td colspan="6" class="empty-state">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Active Tasks -->
      <div class="card">
        <div class="card-header">
          <div class="card-title">执行中任务</div>
          <span class="count-chip" id="activeCountChip">0</span>
        </div>
        <div class="card-body">
          <table>
            <thead>
              <tr>
                <th>用户消息</th>
                <th>接单方式</th>
                <th>模型</th>
                <th>思考强度</th>
                <th>子代理</th>
                <th>状态</th>
                <th class="num-right">已耗时</th>
              </tr>
            </thead>
            <tbody id="activeTasksBody">
              <tr><td colspan="7" class="empty-state">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Recent Bindings -->
      <div class="card">
        <div class="card-header">
          <div class="card-title">历史子代理</div>
          <span class="count-chip" id="bindingsCountChip">0</span>
        </div>
        <div class="card-body">
          <table>
            <thead>
              <tr>
                <th>子代理</th>
                <th>模型</th>
                <th>思考强度</th>
                <th class="num-right">最后活跃</th>
              </tr>
            </thead>
            <tbody id="bindingsBody">
              <tr><td colspan="4" class="empty-state">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- Recent Tasks Latency Table -->
    <section class="card">
      <div class="card-header">
        <div class="card-title">最近请求耗时</div>
        <span class="filter-chip" id="filterChip"></span>
        <div class="view-toggle" id="viewToggle"><button type="button" class="on" data-view="time">按时间</button><button type="button" data-view="group">按会话分组</button></div>
        <span class="count-chip" id="recentTasksChip">0 条记录</span>
      </div>
      <div class="card-body">
        <table>
          <thead>
            <tr>
              <th>用户消息</th>
              <th>会话</th>
              <th>子代理</th>
              <th>接单方式</th>
              <th>模型</th>
              <th>思考强度</th>
              <th class="num-right">排队耗时</th>
              <th class="num-right">生成耗时</th>
              <th class="num-right">总耗时</th>
              <th class="num-right">用量 (↑/↓)</th>
              <th class="num-right">avg tok/s</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody id="recentTasksBody">
            <tr><td colspan="12" class="empty-state">暂无数据</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>

  <div class="toast-container" id="toastContainer"></div>

  <script>
    (() => {
      const STORAGE_KEY = 'pulse_relay_console_api_key';
      const REFRESH_MS = 3000;

      const el = {
        connPill: document.getElementById('connPill'),
        connText: document.getElementById('connText'),
        lastUpdated: document.getElementById('lastUpdated'),
        keyBox: document.getElementById('keyBox'),
        apiKeyInput: document.getElementById('apiKeyInput'),
        toggleKeyBtn: document.getElementById('toggleKeyBtn'),
        saveKeyBtn: document.getElementById('saveKeyBtn'),
        clearKeyBtn: document.getElementById('clearKeyBtn'),
        pauseBtn: document.getElementById('pauseBtn'),
        refreshBtn: document.getElementById('refreshBtn'),
        authBanner: document.getElementById('authBanner'),
        authBannerText: document.getElementById('authBannerText'),
        serviceStatusBadge: document.getElementById('serviceStatusBadge'),
        kpiUptime: document.getElementById('kpiUptime'),
        kpiHealthSub: document.getElementById('kpiHealthSub'),
        subStatusDot: document.getElementById('subStatusDot'),
        kpiSubs: document.getElementById('kpiSubs'),
        kpiSubsSub: document.getElementById('kpiSubsSub'),
        kpiWarm: document.getElementById('kpiWarm'),
        kpiWarmPendingChip: document.getElementById('kpiWarmPendingChip'),
        kpiWarmSub: document.getElementById('kpiWarmSub'),
        kpiWarmSlots: document.getElementById('kpiWarmSlots'),
        kpiHot: document.getElementById('kpiHot'),
        kpiActive: document.getElementById('kpiActive'),
        kpiTotalRecorded: document.getElementById('kpiTotalRecorded'),
        kpiP50Warm: document.getElementById('kpiP50Warm'),
        kpiP50Hot: document.getElementById('kpiP50Hot'),
        kpiP50Cold: document.getElementById('kpiP50Cold'),
        replenishEffortSelect: document.getElementById('replenishEffortSelect'),
        replenishBtn: document.getElementById('replenishBtn'),
        fillPoolBtn: document.getElementById('fillPoolBtn'),
        replenishStatus: document.getElementById('replenishStatus'),
        cfgModel: document.getElementById('cfgModel'),
        cfgEffort: document.getElementById('cfgEffort'),
        cfgWindow: document.getElementById('cfgWindow'),
        cfgIdlePolls: document.getElementById('cfgIdlePolls'),
        warmCountChip: document.getElementById('warmCountChip'),
        warmPoolBody: document.getElementById('warmPoolBody'),
        pendingReplenishBody: document.getElementById('pendingReplenishBody'),
        hotCountChip: document.getElementById('hotCountChip'),
        hotSessionsBody: document.getElementById('hotSessionsBody'),
        activeCountChip: document.getElementById('activeCountChip'),
        activeTasksBody: document.getElementById('activeTasksBody'),
        bindingsCountChip: document.getElementById('bindingsCountChip'),
        bindingsBody: document.getElementById('bindingsBody'),
        recentTasksChip: document.getElementById('recentTasksChip'),
        recentTasksBody: document.getElementById('recentTasksBody'),
        toastContainer: document.getElementById('toastContainer'),
      };

      let apiKey = '';
      try {
        apiKey = localStorage.getItem(STORAGE_KEY) || '';
      } catch {}

      let paused = false;
      let timerId = null;
      let activeFetchController = null;
      let fetchSeq = 0;
      let lastPoolConfig = null;

      function abortActiveMetricsFetch() {
        fetchSeq += 1;
        if (activeFetchController) {
          try {
            activeFetchController.abort();
          } catch {}
          activeFetchController = null;
        }
      }

      function esc(val) {
        return String(val ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function fmtMs(ms) {
        if (ms == null || Number.isNaN(Number(ms))) return '--';
        const n = Math.max(0, Math.round(Number(ms)));
        if (n < 1000) return n + ' 毫秒';
        if (n < 60000) return (n / 1000).toFixed(2) + ' 秒';
        if (n < 3600000) {
          const m = Math.floor(n / 60000);
          const s = Math.round((n % 60000) / 1000);
          return s > 0 ? m + ' 分 ' + s + ' 秒' : m + ' 分';
        }
        const h = Math.floor(n / 3600000);
        const m = Math.floor((n % 3600000) / 60000);
        return m > 0 ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
      }

      function fmtUptime(sec) {
        if (sec == null || Number.isNaN(Number(sec))) return '--';
        const s = Math.max(0, Math.floor(Number(sec)));
        if (s < 60) return s + ' 秒';
        const d = Math.floor(s / 86400);
        const h = Math.floor((s % 86400) / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        if (d > 0) return d + ' 天 ' + h + ' 小时 ' + m + ' 分';
        if (h > 0) return h + ' 小时 ' + m + ' 分';
        return m + ' 分 ' + r + ' 秒';
      }

      function fmtTime(ts) {
        if (!ts) return '--';
        const d = new Date(Number(ts));
        if (Number.isNaN(d.getTime())) return String(ts);
        const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
        let rel = diffSec + ' 秒前';
        if (diffSec >= 86400) rel = Math.floor(diffSec / 86400) + ' 天前';
        else if (diffSec >= 3600) rel = Math.floor(diffSec / 3600) + ' 小时前';
        else if (diffSec >= 60) rel = Math.floor(diffSec / 60) + ' 分钟前';
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        return hh + ':' + mm + ':' + ss + '（' + rel + '）';
      }

      const EFFORT_LABELS = {
        low: '低',
        medium: '中',
        high: '高',
        xhigh: '超高',
        max: '最大',
        ultra: '极致',
        persistent: '持久',
      };

      function fmtTok(n) {
        if (n == null || Number.isNaN(Number(n))) return '--';
        const v = Math.max(0, Math.round(Number(n)));
        if (v >= 10000) return (v / 10000).toFixed(1) + '万';
        return v.toLocaleString('en-US');
      }

      function usageCell(r) {
        const hasP = typeof r.promptTokens === 'number';
        const hasC = typeof r.completionTokens === 'number';
        if (!hasP && !hasC) return '<td class="mono num-right muted">--</td>';
        const p = hasP ? r.promptTokens : 0;
        const c = hasC ? r.completionTokens : 0;
        const tip = '输入 ' + p.toLocaleString('en-US') + ' · 输出 ' + c.toLocaleString('en-US') + ' tokens';
        return '<td class="mono num-right" title="' + esc(tip) + '"><span class="muted">↑' + esc(fmtTok(p)) + '</span> · <span>↓' + esc(fmtTok(c)) + '</span></td>';
      }

      function tpsCell(r) {
        if (typeof r.avgTokensPerSec !== 'number' || !Number.isFinite(r.avgTokensPerSec)) {
          return '<td class="mono num-right muted">--</td>';
        }
        return '<td class="mono num-right" style="color:var(--green)">' + esc(r.avgTokensPerSec.toFixed(1)) + ' tok/s</td>';
      }

      function fmtEffort(effort) {
        if (!effort) return '--';
        const key = String(effort).toLowerCase();
        return EFFORT_LABELS[key] || String(effort);
      }

      function modeBadge(mode) {
        const m = String(mode || 'cold_webhook');
        if (m === 'warm_pool') {
          return '<span class="badge badge-warm_pool">热机秒接</span>';
        }
        if (m === 'hot_session') {
          return '<span class="badge badge-hot_session">热待机续接</span>';
        }
        return '<span class="badge badge-cold_webhook">冷启动</span>';
      }

      function statusBadge(status) {
        const s = String(status || '').toLowerCase();
        if (s === 'completed' || s === 'ok' || s === 'done') {
          return '<span class="badge badge-ok">成功</span>';
        }
        if (s === 'failed' || s === 'error') {
          return '<span class="badge badge-err">失败</span>';
        }
        if (s === 'timeout') {
          return '<span class="badge badge-err">超时</span>';
        }
        if (s === 'cancelled' || s === 'aborted') {
          return '<span class="badge badge-err">已取消</span>';
        }
        if (s === 'enqueued' || s === 'queued' || s === 'pending') {
          return '<span class="badge badge-run">排队中</span>';
        }
        if (s === 'dispatched') {
          return '<span class="badge badge-run">派发中</span>';
        }
        if (s === 'claimed' || s === 'running' || s === 'streaming' || s === 'waiting_tool') {
          return '<span class="badge badge-run">生成中</span>';
        }
        return '<span class="badge badge-neutral">未知</span>';
      }

      function showToast(message, type = 'ok') {
        const node = document.createElement('div');
        node.className = 'toast ' + type;
        node.textContent = message;
        el.toastContainer.appendChild(node);
        setTimeout(() => {
          node.remove();
        }, 4200);
      }

      function setConnState(state, label) {
        el.connPill.className = 'status-pill ' + state;
        const dot = el.connPill.querySelector('.dot');
        if (dot) {
          dot.className = state === 'ok' && !paused ? 'dot pulse' : 'dot';
        }
        el.connText.textContent = label;
      }

      function showAuthBanner(message, isError = false) {
        el.authBannerText.textContent = message;
        el.authBanner.className = 'auth-banner visible' + (isError ? ' error' : '');
        el.keyBox.classList.toggle('invalid', isError);
      }

      function hideAuthBanner() {
        el.authBanner.className = 'auth-banner';
        el.keyBox.classList.remove('invalid');
      }

      const SESS_COLORS = [[96,165,250],[34,211,238],[52,211,153],[251,191,36],[167,139,250],[244,114,182],[129,140,248],[251,146,60],[163,230,53],[251,113,133]];
      let filterSid = null;
      let viewMode = 'time';
      let hoverSid = null;
      let lastRecentTasks = [];
      function sessColor(sid) {
        let h = 5381;
        const str = String(sid);
        for (let i = 0; i < str.length; i++) { h = ((h * 33) ^ str.charCodeAt(i)) >>> 0; }
        return SESS_COLORS[h % SESS_COLORS.length];
      }
      function shortSid(sid) {
        const t = String(sid).replace(/^ephemeral_/, '');
        return t.length > 10 ? t.slice(0, 10) : t;
      }
      function sessRowAttrs(sid) {
        if (!sid) return '';
        const c = sessColor(sid).join(',');
        return ' data-session-id="' + esc(sid) + '" style="background:rgba(' + c + ',0.07)"';
      }
      function sessCell(sid, extraClass) {
        if (!sid) return '<td class="mono muted">--</td>';
        const c = sessColor(sid).join(',');
        const act = filterSid === sid ? ' active' : '';
        return '<td class="' + extraClass + '" style="border-left:3px solid rgb(' + c + ')">' +
          '<button type="button" class="sess-pill' + act + '" data-session-id="' + esc(sid) + '" title="' + esc(sid) + '" style="color:rgb(' + c + ')">' +
          '<span class="sess-dot">●</span><span class="mono">' + esc(shortSid(sid)) + '</span></button></td>';
      }
      function applyHover() {
        const rows = document.querySelectorAll('tr[data-session-id]');
        document.body.classList.toggle('sess-hover', !!hoverSid);
        rows.forEach((r) => {
          const m = hoverSid && r.getAttribute('data-session-id') === hoverSid;
          r.classList.toggle('hit', !!m);
          r.classList.toggle('dim', !!hoverSid && !m);
        });
      }
        const msgCell = (r) => {
       const pv = r.promptPreview ? String(r.promptPreview) : '';
       const tip = (pv ? pv + String.fromCharCode(10) : '') + '任务编号：' + (r.taskId || '');
       const shown = pv || String(r.taskId || '').slice(0, 18);
       return '<td title="' + esc(tip) + '" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(shown) + '</td>';
        };

      function renderRecentTasks() {
        const list = lastRecentTasks;
        const chip = document.getElementById('filterChip');
        if (filterSid) {
          const c = sessColor(filterSid).join(',');
          chip.innerHTML = '已筛选：<span style="color:rgb(' + c + ')" title="' + esc(filterSid) + '">● ' + esc(shortSid(filterSid)) + '</span><button type="button" data-clear-filter="1">清除筛选</button>';
          chip.classList.add('show');
        } else {
          chip.innerHTML = '';
          chip.classList.remove('show');
        }
        document.querySelectorAll('#viewToggle button').forEach((b) => b.classList.toggle('on', b.getAttribute('data-view') === viewMode));
        const shown = filterSid ? list.filter((r) => r.sessionId === filterSid) : list;
        el.recentTasksChip.textContent = shown.length + ' 条记录';
        if (shown.length === 0) {
          el.recentTasksBody.innerHTML = '<tr><td colspan="12" class="empty-state">暂无数据</td></tr>';
          return;
        }
        const rowHtml = (r) => '<tr' + sessRowAttrs(r.sessionId) + '>' +
          msgCell(r) +
          sessCell(r.sessionId, 'mono muted') +
          '<td class="mono" title="' + esc(r.agentName || '') + '">' + esc(r.agentName || '--') + '</td>' +
          '<td>' + modeBadge(r.mode) + '</td>' +
          '<td class="mono">' + esc(r.model || '--') + '</td>' +
          '<td class="muted">' + esc(fmtEffort(r.effort)) + '</td>' +
          '<td class="mono num-right">' + esc(fmtMs(r.queueToClaimMs)) + '</td>' +
          '<td class="mono num-right">' + esc(fmtMs(r.claimToFirstChunkMs)) + '</td>' +
          '<td class="mono num-right"><strong>' + esc(fmtMs(r.totalMs)) + '</strong></td>' +
          usageCell(r) +
          tpsCell(r) +
          '<td>' + statusBadge(r.status) + '</td>' +
          '</tr>';
        if (viewMode !== 'group') {
          el.recentTasksBody.innerHTML = shown.map(rowHtml).join('');
        } else {
          const groups = new Map();
          shown.forEach((r) => {
            const k = r.sessionId || '';
            if (!groups.has(k)) groups.set(k, []);
            groups.get(k).push(r);
          });
          let html = '';
          groups.forEach((rows, k) => {
            if (k) {
              const c = sessColor(k).join(',');
              html += '<tr class="group-row"><td colspan="12" style="border-left:3px solid rgb(' + c + ');color:rgb(' + c + ')" title="' + esc(k) + '">● ' + esc(shortSid(k)) + ' · 共 ' + rows.length + ' 轮</td></tr>';
            } else {
              html += '<tr class="group-row"><td colspan="12" class="muted">● 无会话 · 共 ' + rows.length + ' 轮</td></tr>';
            }
            html += rows.map(rowHtml).join('');
          });
          el.recentTasksBody.innerHTML = html;
        }
        applyHover();
      }
      document.addEventListener('mouseover', (e) => {
        const n = e.target.closest ? e.target.closest('[data-session-id]') : null;
        const sid = n ? n.getAttribute('data-session-id') : null;
        if (sid !== hoverSid) { hoverSid = sid; applyHover(); }
      });
      document.addEventListener('mouseleave', () => { hoverSid = null; applyHover(); });
      document.addEventListener('click', (e) => {
        const t = e.target;
        if (!t.closest) return;
        if (t.closest('[data-clear-filter]')) { filterSid = null; renderRecentTasks(); return; }
        const vb = t.closest('#viewToggle button');
        if (vb) { viewMode = vb.getAttribute('data-view'); renderRecentTasks(); return; }
        const pill = t.closest('.sess-pill');
        if (pill) {
          const sid = pill.getAttribute('data-session-id');
          filterSid = filterSid === sid ? null : sid;
          renderRecentTasks();
          document.querySelectorAll('.sess-pill').forEach((p) => p.classList.toggle('active', p.getAttribute('data-session-id') === filterSid));
        }
      });

      function renderMetrics(data) {
        const telemetry = data.telemetry || data || {};
        const pool = data.pool || null;
        lastPoolConfig = pool?.config || null;
        const summary = telemetry.summaryByMode || {};

        // KPI 1: Health / uptime
        el.serviceStatusBadge.textContent = '在线';
        el.serviceStatusBadge.className = 'badge badge-ok';
        el.kpiUptime.textContent = fmtUptime(data.uptimeSeconds);
        el.kpiHealthSub.textContent = '运行正常 · 持续在线';

        // KPI 2: Subscriptions
        const subs = typeof data.subscriptions === 'number' ? data.subscriptions : 0;
        el.kpiSubs.textContent = String(subs);
        el.subStatusDot.style.color = subs > 0 ? 'var(--green)' : 'var(--amber)';
        el.kpiSubsSub.textContent = subs > 0 ? '事件推送已连通' : '暂未检测到活跃订阅';

        // KPI 3: Warm Pool
        const warmList = Array.isArray(pool?.warmPool) ? pool.warmPool : [];
        const pendingList = Array.isArray(pool?.pendingReplenishes) ? pool.pendingReplenishes : [];
        const slots = Array.isArray(pool?.slots) ? pool.slots : [];
        const target = pool?.warmPoolTarget ?? pool?.config?.warmPoolSize ?? '--';
        el.kpiWarm.textContent = warmList.length + ' / ' + target;
        el.kpiWarmPendingChip.textContent = pendingList.length + ' 预热中';
        el.kpiWarmPendingChip.className = 'badge ' + (pendingList.length > 0 ? 'badge-cold_webhook' : 'badge-neutral');
        el.kpiWarmSub.textContent = '就绪 ' + warmList.length + ' / 目标 ' + target;
        if (slots.length > 0) {
          el.kpiWarmSlots.innerHTML = slots.map((s) => {
            const cls = s.ready >= s.target ? 'slot-pill ready' : (s.pending > 0 ? 'slot-pill warming' : 'slot-pill');
            const tip = (s.model || '') + ' · 就绪 ' + s.ready + ' / 目标 ' + s.target + ' · 预热中 ' + (s.pending || 0);
            return '<span class="' + cls + '" title="' + esc(tip) + '">' + esc(fmtEffort(s.effort)) + ' ' + esc(s.ready) + '/' + esc(s.target) + '</span>';
          }).join('');
        } else {
          el.kpiWarmSlots.innerHTML = '';
        }

        // KPI 4: Hot Sessions
        const hotList = Array.isArray(pool?.hotSessions) ? pool.hotSessions : [];
        el.kpiHot.textContent = String(hotList.length);

        // KPI 5: Active Tasks
        const activeList = Array.isArray(pool?.activeTasks) ? pool.activeTasks : [];
        el.kpiActive.textContent = String(activeList.length);
        el.kpiTotalRecorded.textContent = '累计已处理：' + (telemetry.totalRecorded ?? 0) + ' 次';

        // KPI 6: P50 comparison
        el.kpiP50Warm.textContent = fmtMs(summary.warm_pool?.totalMs?.p50);
        el.kpiP50Hot.textContent = fmtMs(summary.hot_session?.totalMs?.p50);
        el.kpiP50Cold.textContent = fmtMs(summary.cold_webhook?.totalMs?.p50);

        // Action bar pool config
        el.cfgModel.textContent = pool?.config?.warmPoolModel || '--';
        if (slots.length > 0) {
          el.cfgEffort.textContent = slots.map((s) => fmtEffort(s.effort)).join(' / ');
        } else {
          el.cfgEffort.textContent = fmtEffort(pool?.config?.warmPoolEffort);
        }
        el.cfgWindow.textContent = pool?.activeWindowRemainingMs != null ? fmtMs(pool.activeWindowRemainingMs) : '--';
        el.cfgIdlePolls.textContent = pool?.config?.warmIdleMaxPolls != null ? pool.config.warmIdleMaxPolls + ' 次' : '--';

        // Panel 1: Warm Pool & Pending Replenishes
        el.warmCountChip.textContent = warmList.length + ' 就绪 · ' + pendingList.length + ' 预热中';
        if (warmList.length === 0) {
          el.warmPoolBody.innerHTML = '<tr><td colspan="5" class="empty-state">暂无数据</td></tr>';
        } else {
          el.warmPoolBody.innerHTML = warmList.map((w) =>
            '<tr>' +
              '<td class="mono">' + esc(w.agentName || '--') + '</td>' +
              '<td class="mono">' + esc(w.model || '--') + '</td>' +
              '<td class="muted">' + esc(fmtEffort(w.effort)) + '</td>' +
              '<td class="mono num-right">' + esc(w.idleCount ?? 0) + '</td>' +
              '<td class="mono num-right">' + esc(fmtMs(w.waitedMs)) + '</td>' +
            '</tr>'
          ).join('');
        }

        if (pendingList.length === 0) {
          el.pendingReplenishBody.innerHTML = '<tr><td colspan="4" class="empty-state">暂无数据</td></tr>';
        } else {
          el.pendingReplenishBody.innerHTML = pendingList.map((p) =>
            '<tr>' +
              '<td class="mono">' + esc(p.agentName || '--') + '</td>' +
              '<td class="mono">' + esc(p.model || '--') + '</td>' +
              '<td class="muted">' + esc(fmtEffort(p.effort)) + '</td>' +
              '<td class="mono num-right">' + esc(fmtMs(p.elapsedMs)) + '</td>' +
            '</tr>'
          ).join('');
        }

        // Panel 2: Hot Sessions
        el.hotCountChip.textContent = String(hotList.length);
        if (hotList.length === 0) {
          el.hotSessionsBody.innerHTML = '<tr><td colspan="6" class="empty-state">暂无数据</td></tr>';
        } else {
          el.hotSessionsBody.innerHTML = hotList.map((h) =>
            '<tr' + sessRowAttrs(h.sessionId) + '>' +
              '<td class="mono">' + esc(h.agentName || '--') + '</td>' +
              sessCell(h.sessionId, 'mono muted') +
              '<td class="mono">' + esc(h.model || '--') + '</td>' +
              '<td class="muted">' + esc(fmtEffort(h.effort)) + '</td>' +
              '<td class="mono num-right">' + esc(h.idleCount ?? 0) + '</td>' +
              '<td class="mono num-right">' + esc(fmtMs(h.waitedMs)) + '</td>' +
            '</tr>'
          ).join('');
        }

        // Panel 3: Active Tasks
        el.activeCountChip.textContent = String(activeList.length);
        if (activeList.length === 0) {
          el.activeTasksBody.innerHTML = '<tr><td colspan="7" class="empty-state">暂无数据</td></tr>';
        } else {
          el.activeTasksBody.innerHTML = activeList.map((t) =>
            '<tr>' +
              msgCell(t) +
              '<td>' + modeBadge(t.mode) + '</td>' +
              '<td class="mono">' + esc(t.model || '--') + '</td>' +
              '<td class="muted">' + esc(fmtEffort(t.effort)) + '</td>' +
              '<td class="mono">' + esc(t.agentName || '--') + '</td>' +
              '<td>' + statusBadge(t.phase) + '</td>' +
              '<td class="mono num-right">' + esc(fmtMs(t.elapsedMs)) + '</td>' +
            '</tr>'
          ).join('');
        }

        // Panel 4: Recent Bindings (latest 20)
        const bindings = Array.isArray(pool?.recentBindings) ? pool.recentBindings.slice(0, 20) : [];
        el.bindingsCountChip.textContent = String(bindings.length);
        if (bindings.length === 0) {
          el.bindingsBody.innerHTML = '<tr><td colspan="4" class="empty-state">暂无数据</td></tr>';
        } else {
          el.bindingsBody.innerHTML = bindings.map((b) =>
            '<tr>' +
              '<td class="mono">' + esc(b.agentName || '--') + '</td>' +
              '<td class="mono">' + esc(b.model || '--') + '</td>' +
              '<td class="muted">' + esc(fmtEffort(b.effort)) + '</td>' +
              '<td class="mono num-right muted">' + esc(fmtTime(b.updatedAt)) + '</td>' +
            '</tr>'
          ).join('');
        }

        // Recent Tasks table (newest first)
        const recentTasks = Array.isArray(telemetry.recentTasks) ? [...telemetry.recentTasks] : [];
        recentTasks.sort((a, b) => (b.enqueuedAt || 0) - (a.enqueuedAt || 0));
        lastRecentTasks = recentTasks;
        renderRecentTasks();

        const now = new Date();
        const ts =
          String(now.getHours()).padStart(2, '0') + ':' +
          String(now.getMinutes()).padStart(2, '0') + ':' +
          String(now.getSeconds()).padStart(2, '0');
        el.lastUpdated.textContent = '实时查看热机池、子代理待机与响应速度 · 最近更新 ' + ts + (paused ? ' · 已暂停自动刷新' : ' · 每 3 秒自动刷新');
      }

      function setServiceOffline(label = '未连接') {
        el.serviceStatusBadge.textContent = label;
        el.serviceStatusBadge.className = 'badge badge-neutral';
      }

      async function fetchMetrics(options = {}) {
        const force = Boolean(options && options.force);
        if (!apiKey) {
          abortActiveMetricsFetch();
          lastPoolConfig = null;
          setConnState('warn', '未连接');
          setServiceOffline('未连接');
          showAuthBanner('请先在右上角输入访问密钥并点击“保存”，即可查看实时数据（密钥仅保存在当前浏览器本地）。', false);
          return;
        }
        if (activeFetchController) {
          if (!force) return;
          abortActiveMetricsFetch();
        }
        const seq = ++fetchSeq;
        const controller = new AbortController();
        activeFetchController = controller;
        const requestKey = apiKey;
        try {
          const res = await fetch('/metrics', {
            method: 'GET',
            headers: {
              Authorization: 'Bearer ' + requestKey,
              Accept: 'application/json',
            },
            cache: 'no-store',
            signal: controller.signal,
          });

          if (seq !== fetchSeq) return;

          if (res.status === 401 || res.status === 403) {
            setConnState('err', '密钥无效');
            setServiceOffline('未连接');
            showAuthBanner('访问密钥验证失败（状态码 ' + res.status + '），请检查密钥是否正确。', true);
            return;
          }

          if (!res.ok) {
            setConnState('err', '请求失败');
            setServiceOffline('异常');
            showAuthBanner('拉取实时数据失败（状态码 ' + res.status + '），请稍后重试。', true);
            return;
          }

          const data = await res.json();
          if (seq !== fetchSeq) return;
          hideAuthBanner();
          setConnState('ok', paused ? '已暂停' : '在线');
          renderMetrics(data);
        } catch (err) {
          if (seq !== fetchSeq || (err && err.name === 'AbortError')) return;
          setConnState('err', '网络异常');
          setServiceOffline('未连接');
          showAuthBanner('无法连接到服务：' + (err && err.message ? err.message : String(err)), true);
        } finally {
          if (activeFetchController === controller) {
            activeFetchController = null;
          }
        }
      }

      async function triggerReplenish(fill = false) {
        if (!apiKey) {
          showToast('请先输入并保存访问密钥', 'err');
          el.apiKeyInput.focus();
          return;
        }
        el.replenishBtn.disabled = true;
        el.fillPoolBtn.disabled = true;
        el.replenishEffortSelect.disabled = true;
        const selectedEffort = el.replenishEffortSelect.value || 'high';
        el.replenishStatus.textContent = fill
          ? '正在补满热机池...'
          : '正在请求预热（' + fmtEffort(selectedEffort) + '）...';
        try {
          const replenishPayload = fill
            ? { fill: true }
            : {
                ...(lastPoolConfig?.warmPoolModel ? { model: lastPoolConfig.warmPoolModel } : {}),
                effort: selectedEffort,
              };
          const res = await fetch('/api/console/replenish', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + apiKey,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(replenishPayload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.ok === false) {
            const msg = data.error?.message || data.error || ('状态码 ' + res.status);
            el.replenishStatus.textContent = '预热失败：' + msg;
            showToast('预热失败：' + msg, 'err');
          } else if (fill) {
            const count = Number(data.count) || 0;
            const info = count > 0
              ? '已下发补满指令：正在预热 ' + count + ' 个热机'
              : '热机池已满，当前无需额外预热';
            el.replenishStatus.textContent = info;
            showToast(info, 'ok');
            fetchMetrics();
          } else {
            const info = data.agentName
              ? '已下发预热指令：' + data.agentName + (data.model ? '（' + data.model + (data.effort ? ' / ' + fmtEffort(data.effort) : '') + '）' : '')
              : '已下发 1 个热机预热指令';
            el.replenishStatus.textContent = info;
            showToast(info, 'ok');
            fetchMetrics();
          }
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          el.replenishStatus.textContent = '请求异常：' + msg;
          showToast('预热请求异常：' + msg, 'err');
        } finally {
          el.replenishBtn.disabled = false;
          el.fillPoolBtn.disabled = false;
          el.replenishEffortSelect.disabled = false;
        }
      }

      function startPolling() {
        stopPolling();
        if (!paused) {
          timerId = setInterval(() => {
            if (!paused && apiKey) fetchMetrics();
          }, REFRESH_MS);
        }
      }

      function stopPolling() {
        if (timerId != null) {
          clearInterval(timerId);
          timerId = null;
        }
      }

      function saveApiKey() {
        const val = el.apiKeyInput.value.trim();
        apiKey = val;
        try {
          if (val) localStorage.setItem(STORAGE_KEY, val);
          else localStorage.removeItem(STORAGE_KEY);
        } catch {}
        if (val) {
          showToast('访问密钥已保存到本地浏览器', 'ok');
          fetchMetrics({ force: true });
          startPolling();
        } else {
          abortActiveMetricsFetch();
          lastPoolConfig = null;
          setConnState('warn', '未连接');
          setServiceOffline('未连接');
          showAuthBanner('已清空访问密钥，请输入密钥以继续查看。', false);
        }
      }

      // Wire events
      el.apiKeyInput.value = apiKey;

      el.toggleKeyBtn.addEventListener('click', () => {
        const isPwd = el.apiKeyInput.type === 'password';
        el.apiKeyInput.type = isPwd ? 'text' : 'password';
        el.toggleKeyBtn.textContent = isPwd ? '隐藏' : '显示';
      });

      el.saveKeyBtn.addEventListener('click', saveApiKey);
      el.apiKeyInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') saveApiKey();
      });

      el.clearKeyBtn.addEventListener('click', () => {
        el.apiKeyInput.value = '';
        apiKey = '';
        lastPoolConfig = null;
        abortActiveMetricsFetch();
        try { localStorage.removeItem(STORAGE_KEY); } catch {}
        setConnState('warn', '未连接');
        setServiceOffline('未连接');
        showAuthBanner('已清空本地保存的访问密钥，请输入密钥后重新连接。', false);
        showToast('已清空访问密钥', 'ok');
      });

      el.pauseBtn.addEventListener('click', () => {
        paused = !paused;
        el.pauseBtn.textContent = paused ? '恢复刷新' : '暂停刷新';
        if (paused) {
          stopPolling();
          if (apiKey) setConnState('warn', '已暂停');
        } else {
          startPolling();
          fetchMetrics({ force: true });
        }
      });

      el.refreshBtn.addEventListener('click', () => {
        fetchMetrics({ force: true });
      });

      el.replenishBtn.addEventListener('click', () => triggerReplenish(false));
      el.fillPoolBtn.addEventListener('click', () => triggerReplenish(true));

      // Boot
      if (apiKey) {
        fetchMetrics();
        startPolling();
      } else {
        setConnState('warn', '未连接');
        setServiceOffline('未连接');
        showAuthBanner('请先在右上角输入访问密钥并点击“保存”，即可查看实时数据（密钥仅保存在当前浏览器本地）。', false);
      }
    })();
  </script>
</body>
</html>`;
}
