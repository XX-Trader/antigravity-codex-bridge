(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const PILL_HOST_ID = 'ag-ctx-mon-pill-host';
  const PILL_ATTR = 'data-ag-ctx-pill';
  const PORTAL_HOST_ID = 'ag-ctx-mon-portal-host';
  const MODE_BTN_RE = /^(?:turbo|auto|plan|planning|fast|ask|manual|safe|review|confirm|act|normal|supervised|autonomous|always\s*allow|自动|规划|快速|询问|手动|安全|审批)(?:\s*(?:mode|模式))?$/i;
  const MODEL_BTN_RE = /\b(?:gemini|claude|gpt|neon|carbon|argon|hydrogen|flash|sonnet|opus|haiku|o[134])\b/i;

  try { window.__agContextMonitorOverlay?.dispose?.(); } catch {}
  document.getElementById(PILL_HOST_ID)?.remove?.();
  document.querySelectorAll(`[${PILL_ATTR}="1"]`).forEach(el => el.remove?.());
  document.getElementById(PORTAL_HOST_ID)?.remove?.();

  let cfg = window.__agContextMonitorBridgeConfig || {};
  let disposed = false;
  let closeTimer = null;
  let anchorTimer = null;
  let syncDebounceTimer = null;
  let toastTimer = null;
  let draggingThumb = null;
  let dragPointerId = null;
  let chartPinned = false;
  let manualActionBusyUntil = 0;

  const instances = new Map();
  let fallbackInstance = null;
  let activePortalInst = null;

  const DEFAULT_VIEW_POINTS = 20;
  const MIN_ZOOM_POINTS = 6;
  const MAX_RENDER_POINTS = 240;
  const HISTORY_RETRY_MS = 10000;
  const POLL_INTERVAL_MS = 2000;

  const MIN_K = 40;
  const STEP_K = 20;
  const GAP_K = 20;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtK = n => n >= 1000000 ? `${(n / 1000000).toFixed(2)}M` : (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n || 0));
  const fmtK1 = n => n >= 1000000 ? `${(n / 1000000).toFixed(2)}M` : (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
  const FULL_BD_LABEL = {
    tool_results: '工具输出',
    assistant: 'AI回复',
    system_and_tools: '系统规则',
    user_input: '用户输入',
    checkpoint: '压缩摘要'
  };

  function detectTheme() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor || '';
      const nums = (bg.match(/[\d.]+/g) || []).map(Number);
      if (nums.length >= 3) {
        const lum = (0.2126 * nums[0] + 0.7152 * nums[1] + 0.0722 * nums[2]) / 255;
        return lum < 0.5 ? 'dark' : 'light';
      }
    } catch {}
    return window.matchMedia?.('(prefers-color-scheme: dark)')?.matches ? 'dark' : 'light';
  }

  function extractRouteConvId() {
    const pathMatch = String(location.pathname || '').match(/\/c\/([0-9a-f-]{36})(?:\/|$)/i);
    if (pathMatch && UUID_RE.test(pathMatch[1])) return pathMatch[1];
    const qId = new URLSearchParams(location.search || '').get('conversationId') || '';
    if (UUID_RE.test(qId)) return qId;
    return '';
  }

  function findVisibleConversationViews() {
    return Array.from(document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]')).filter(el => {
      const cid = String(el.getAttribute('data-cascade-id') || '').trim();
      if (!UUID_RE.test(cid) || el.hasAttribute('hidden')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }

  async function apiGet(path, signal) {
    const res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method: 'GET',
      headers: { 'X-Context-Monitor-Token': cfg.token || '' },
      signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, body) {
    const res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Context-Monitor-Token': cfg.token || ''
      },
      body: JSON.stringify(body || {})
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  const PILL_STYLE_HTML = `
    <style>
      :host { display: inline-flex; align-items: center; font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
      .pill {
        display: inline-flex; align-items: center; gap: 5px;
        height: 24px; padding: 0 6px; border-radius: 6px;
        border: none; background: transparent;
        color: rgba(226,232,240,0.82);
        font-size: 12px; font-weight: 600; cursor: pointer;
        transition: background 0.14s ease, color 0.14s ease, transform 0.1s ease;
        user-select: none; white-space: nowrap;
      }
      :host([data-theme="light"]) .pill { color: rgba(23,26,31,0.80); }
      .pill:hover { background: rgba(255,255,255,0.08); }
      :host([data-theme="light"]) .pill:hover { background: rgba(15,23,42,0.06); }
      .pill:active { transform: scale(0.95); }
      .pill.red { color: #f87171; }
      :host([data-theme="light"]) .pill.red { color: #dc2626; }
      .pill.yellow { color: #facc15; }
      :host([data-theme="light"]) .pill.yellow { color: #ca8a04; }
      .dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
      .dot.green { background: #22c55e; box-shadow: 0 0 6px rgba(34,197,94,0.85); }
      .dot.yellow { background: #facc15; box-shadow: 0 0 7px rgba(250,204,21,0.9); }
      .dot.red { background: #ef4444; box-shadow: 0 0 8px rgba(239,68,68,0.95); animation: blink 1.6s infinite ease-in-out; }
      @keyframes blink {
        0%, 100% { box-shadow: 0 0 5px rgba(239,68,68,0.72); }
        50% { box-shadow: 0 0 11px rgba(239,68,68,1); }
      }
      .txt { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; letter-spacing: -0.2px; }
      .auto-tag { font-size: 10px; opacity: 0.78; color: #60a5fa; }
      :host([data-theme="light"]) .auto-tag { color: #2563eb; }
    </style>
    <button id="pill-btn" class="pill green" type="button" title="悬停查看/设置 · 点击复制回忆命令并填入换窗指令（回车发送）">
      <span id="pill-dot" class="dot green"></span>
      <span id="pill-txt" class="txt">0</span>
      <span id="pill-auto" class="auto-tag" hidden title="本窗已开启超红灯自动换窗">↻</span>
    </button>
  `;

  // --- 全局共享浮窗（渲染当前 activePortalInst 实例） ---
  const portalHost = document.createElement('div');
  portalHost.id = PORTAL_HOST_ID;
  portalHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  const portalShadow = portalHost.attachShadow({ mode: 'open' });
  portalShadow.innerHTML = `
    <style>
      :host { font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; }
      * { box-sizing: border-box; }
      .card {
        position: fixed; width: 316px; max-width: calc(100vw - 20px);
        max-height: calc(100vh - 24px); overflow-y: auto;
        background: rgba(14, 18, 25, 0.58);
        backdrop-filter: blur(24px) saturate(170%);
        -webkit-backdrop-filter: blur(24px) saturate(170%);
        color: #eef2f7;
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 13px;
        box-shadow: 0 14px 36px rgba(0,0,0,0.42), inset 0 1px 0 rgba(255,255,255,0.09);
        padding: 10px 10px; pointer-events: auto;
        opacity: 0; transform: translateY(4px); transition: opacity 0.14s ease, transform 0.14s ease;
        display: none; font-size: 11.5px; line-height: 1.35; user-select: none;
      }
      :host([data-theme="light"]) .card {
        background: rgba(255, 255, 255, 0.72);
        color: #171a1f; border-color: rgba(15,23,42,0.12);
        box-shadow: 0 12px 30px rgba(15,23,42,0.16), inset 0 1px 0 rgba(255,255,255,0.78);
      }
      .card.open { display: block; opacity: 1; transform: translateY(0); }

      .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 8px; }
      .conv-title { font-weight: 700; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
      .live-dot { width: 6px; height: 6px; border-radius: 50%; background: #22c55e; flex-shrink: 0; }

      .mid { display: flex; align-items: stretch; gap: 6px; }
      .left-box {
        flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: space-between; gap: 5px;
        padding: 6px 7px; border-radius: 9px;
        background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.08);
      }
      :host([data-theme="light"]) .left-box { background: rgba(15,23,42,0.035); border-color: rgba(15,23,42,0.07); }
      .hero-top { display: flex; align-items: center; gap: 6px; }
      .lamps { display: flex; flex-direction: column; gap: 2.5px; padding: 3px; border-radius: 6px; background: rgba(8,10,14,0.84); border: 1px solid rgba(255,255,255,0.13); flex-shrink: 0; }
      .lamp { width: 8px; height: 8px; border-radius: 50%; }
      .lamp.r { background: #3b1717; } .lamp.y { background: #3f3412; } .lamp.g { background: #14351f; }
      .lamp.r.on { background: #ef4444; box-shadow: 0 0 7px #ef4444; }
      .lamp.y.on { background: #facc15; box-shadow: 0 0 7px #facc15; }
      .lamp.g.on { background: #22c55e; box-shadow: 0 0 7px #22c55e; }

      .num-wrap { flex: 1; min-width: 0; display: flex; align-items: baseline; justify-content: space-between; gap: 4px; }
      .big { font-family: ui-monospace, Consolas, monospace; font-size: 16px; font-weight: 800; line-height: 1.05; letter-spacing: -0.3px; }
      .badge { font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 999px; white-space: nowrap; }
      .badge.green { background: rgba(34,197,94,0.18); color: #4ade80; }
      .badge.yellow { background: rgba(234,179,8,0.22); color: #fde047; }
      .badge.red { background: rgba(239,68,68,0.22); color: #fca5a5; }
      :host([data-theme="light"]) .badge.green { color: #15803d; }
      :host([data-theme="light"]) .badge.yellow { color: #a16207; }
      :host([data-theme="light"]) .badge.red { color: #b91c1c; }

      .meta-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2.5px 5px; font-size: 9.5px; opacity: 0.88; }
      .meta-item { display: flex; justify-content: space-between; gap: 2px; white-space: nowrap; min-width: 0; }
      .meta-k { opacity: 0.72; }
      .meta-v { font-family: ui-monospace, Consolas, monospace; font-weight: 700; }
      .meta-v.danger { color: #f87171; }

      .right-col { display: flex; flex-direction: column; justify-content: space-between; gap: 5px; flex-shrink: 0; width: 66px; }
      .sw-chip {
        flex: 1; display: flex; align-items: center; justify-content: space-between; gap: 4px;
        padding: 0 5px; border-radius: 8px;
        border: 1px solid rgba(255,255,255,0.12);
        background: rgba(255,255,255,0.05); color: inherit; cursor: pointer;
        transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease, transform 0.1s ease;
      }
      :host([data-theme="light"]) .sw-chip { background: rgba(15,23,42,0.04); border-color: rgba(15,23,42,0.10); }
      .sw-chip:hover:not(:disabled) { background: rgba(255,255,255,0.10); }
      :host([data-theme="light"]) .sw-chip:hover:not(:disabled) { background: rgba(15,23,42,0.08); }
      .sw-chip:active:not(:disabled) { transform: scale(0.96); }
      .sw-chip:disabled { opacity: 0.38; cursor: not-allowed; }
      .sw-chip.on { border-color: rgba(59,130,246,0.58); background: rgba(59,130,246,0.16); }
      .sw-lbl { font-size: 10.5px; font-weight: 600; white-space: nowrap; }
      .sw-track { position: relative; width: 22px; height: 12px; border-radius: 999px; flex-shrink: 0; background: rgba(148,163,184,0.36); transition: background 0.16s ease; }
      .sw-knob { position: absolute; top: 2px; left: 2px; width: 8px; height: 8px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,0.35); transition: transform 0.15s cubic-bezier(0.22,1,0.36,1); }
      .sw-chip.on .sw-track { background: #3b82f6; }
      .sw-chip.on .sw-knob { transform: translateX(10px); }

      .act-col { display: flex; flex-direction: column; justify-content: space-between; gap: 5px; flex-shrink: 0; width: 58px; }
      .act-btn {
        flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 3px;
        padding: 0 5px; border-radius: 8px; font-size: 10.5px; font-weight: 700; white-space: nowrap;
        border: 1px solid rgba(255,255,255,0.16);
        background: rgba(255,255,255,0.08); color: inherit; cursor: pointer;
        transition: background 0.14s ease, border-color 0.14s ease, transform 0.1s ease;
      }
      :host([data-theme="light"]) .act-btn { background: rgba(15,23,42,0.06); border-color: rgba(15,23,42,0.14); }
      .act-btn:hover { background: rgba(59,130,246,0.22); border-color: rgba(96,165,250,0.62); }
      :host([data-theme="light"]) .act-btn:hover { background: rgba(37,99,235,0.14); border-color: rgba(37,99,235,0.5); }
      .act-btn:active { transform: scale(0.95); }
      .act-btn.handoff { color: #93c5fd; }
      .act-btn.review { color: #86efac; }
      :host([data-theme="light"]) .act-btn.handoff { color: #1d4ed8; }
      :host([data-theme="light"]) .act-btn.review { color: #15803d; }
      .act-ico { font-size: 10px; line-height: 1; opacity: 0.92; }

      .bars { margin-top: 8px; display: flex; flex-direction: column; gap: 6px; }
      .track { position: relative; height: 5px; border-radius: 999px; background: rgba(255,255,255,0.11); overflow: visible; }
      :host([data-theme="light"]) .track { background: rgba(15,23,42,0.10); }
      .fill { height: 100%; border-radius: 999px; transition: width 0.2s ease, background 0.2s ease; }
      .mark { position: absolute; top: -2px; bottom: -2px; width: 2px; border-radius: 1px; }
      .mark.w { background: #eab308; } .mark.c { background: #ef4444; }
      .bd-box { display: flex; flex-direction: column; gap: 4px; }
      .bd-bar { display: flex; height: 5px; border-radius: 999px; overflow: hidden; gap: 1px; background: rgba(255,255,255,0.06); }
      .bd-leg { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3px 12px; font-size: 10.5px; opacity: 0.88; }
      .bd-it { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; white-space: nowrap; }
      .bd-name { display: inline-flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
      .bd-pct { font-family: ui-monospace, Consolas, monospace; font-weight: 700; flex-shrink: 0; }
      .bd-sw { width: 6.5px; height: 6.5px; border-radius: 2px; flex-shrink: 0; }

      .chart-box {
        margin-top: 8px; padding: 5px 6px 4px; border-radius: 9px;
        background: rgba(255,255,255,0.035); border: 1px solid rgba(255,255,255,0.08);
      }
      :host([data-theme="light"]) .chart-box { background: rgba(15,23,42,0.03); border-color: rgba(15,23,42,0.08); }
      svg.trend {
        width: 100%; height: 148px; display: block; overflow: visible;
        cursor: grab; touch-action: none;
      }
      svg.trend.dragging { cursor: grabbing; }

      .dual-wrap {
        margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.10);
        display: flex; align-items: center; gap: 8px; transition: opacity 0.14s ease;
      }
      :host([data-theme="light"]) .dual-wrap { border-top-color: rgba(15,23,42,0.09); }
      .dual-wrap.disabled { opacity: 0.42; }
      .dual-wrap.disabled .dual-rail,
      .dual-wrap.disabled .thumb,
      .dual-wrap.disabled .dual-val { cursor: not-allowed; }
      .dual-val { font-family: ui-monospace, Consolas, monospace; font-size: 11px; font-weight: 700; width: 38px; flex-shrink: 0; cursor: ns-resize; }
      .dual-val.w { color: #facc15; text-align: left; }
      .dual-val.c { color: #f87171; text-align: right; }
      :host([data-theme="light"]) .dual-val.w { color: #ca8a04; }
      :host([data-theme="light"]) .dual-val.c { color: #dc2626; }

      .dual-rail { position: relative; flex: 1; height: 22px; display: flex; align-items: center; cursor: pointer; touch-action: none; }
      .dual-bg { position: relative; width: 100%; height: 5px; border-radius: 999px; overflow: hidden; background: rgba(255,255,255,0.12); }
      .seg-g { position: absolute; left: 0; top: 0; bottom: 0; background: rgba(34,197,94,0.72); }
      .seg-y { position: absolute; top: 0; bottom: 0; background: rgba(250,204,21,0.82); }
      .seg-r { position: absolute; right: 0; top: 0; bottom: 0; background: rgba(239,68,68,0.78); }

      .thumb {
        position: absolute; top: 50%; width: 14px; height: 14px; border-radius: 50%;
        transform: translate(-50%, -50%); background: #ffffff; cursor: grab;
        box-shadow: 0 1px 5px rgba(0,0,0,0.45); transition: transform 0.1s ease;
      }
      .thumb:hover { transform: translate(-50%, -50%) scale(1.16); }
      .thumb.active { cursor: grabbing; transform: translate(-50%, -50%) scale(1.24); }
      .thumb.w { border: 2.5px solid #eab308; z-index: 2; }
      .thumb.c { border: 2.5px solid #ef4444; z-index: 3; }

      .toast {
        position: fixed; padding: 6px 11px; border-radius: 999px; font-size: 11px; font-weight: 600;
        background: rgba(15,23,42,0.86); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
        color: #f8fafc; border: 1px solid rgba(96,165,250,0.45);
        box-shadow: 0 8px 20px rgba(0,0,0,0.35); pointer-events: none;
        opacity: 0; transition: opacity 0.16s ease;
      }
      .toast.show { opacity: 1; }
    </style>
    <div id="card" class="card">
      <div class="head">
        <div id="p-title" class="conv-title">当前会话</div>
        <span class="live-dot" title="实时监控中"></span>
      </div>
      <div class="mid">
        <div class="left-box">
          <div class="hero-top">
            <div class="lamps">
              <div id="p-r" class="lamp r"></div>
              <div id="p-y" class="lamp y"></div>
              <div id="p-g" class="lamp g on"></div>
            </div>
            <div class="num-wrap">
              <div id="p-big" class="big">0</div>
              <span id="p-badge" class="badge green">绿灯</span>
            </div>
          </div>
          <div class="meta-grid">
            <div class="meta-item"><span class="meta-k">峰值</span><span id="p-peak" class="meta-v">-</span></div>
            <div class="meta-item"><span class="meta-k">压缩</span><span id="p-ckpt" class="meta-v">0次</span></div>
            <div class="meta-item"><span class="meta-k">缓存</span><span id="p-cache" class="meta-v">-</span></div>
            <div class="meta-item"><span class="meta-k">轮次</span><span id="p-rounds" class="meta-v">0</span></div>
          </div>
        </div>
        <div class="right-col">
          <button id="tg-auto" class="sw-chip" type="button" role="switch" aria-checked="false" title="自动换窗：红灯或压缩时自动无损换窗并归档旧窗（默认关，各窗独立，换窗自动继承）">
            <span class="sw-lbl">换窗</span>
            <span class="sw-track"><span class="sw-knob"></span></span>
          </button>
          <button id="tg-review" class="sw-chip" type="button" role="switch" aria-checked="true" title="自动审核：动手前优先 astra/顶配 Gemini 审方案，改完后按额度优先 Gemini/Codex 独立审 Diff（Claude 池仅限量化策略编写审核）">
            <span class="sw-lbl">审核</span>
            <span class="sw-track"><span class="sw-knob"></span></span>
          </button>
        </div>
        <div class="act-col">
          <button id="btn-manual-handoff" class="act-btn handoff" type="button" title="手动换窗：点击直接发送防失忆结构化换窗指令并自动归档旧窗">
            <span class="act-ico">↻</span><span>换窗</span>
          </button>
          <button id="btn-manual-review" class="act-btn review" type="button" title="手动审核：点击直接发送零历史独立强模型 Diff 审查指令（普通及量化非策略代码选 Gemini/Codex，仅量化策略编写可用 Claude）">
            <span class="act-ico">✦</span><span>审核</span>
          </button>
        </div>
      </div>
      <div class="bars">
        <div class="track">
          <div id="p-fill" class="fill" style="width:0%;background:#22c55e"></div>
          <div id="p-mw" class="mark w"></div>
          <div id="p-mc" class="mark c"></div>
        </div>
        <div id="p-bd-box" class="bd-box" hidden>
          <div id="p-bd-bar" class="bd-bar"></div>
          <div id="p-bd-leg" class="bd-leg"></div>
        </div>
      </div>
      <div id="p-chart-box" class="chart-box" hidden>
        <svg id="p-svg" class="trend" viewBox="0 0 274 148" preserveAspectRatio="none"></svg>
      </div>
      <div id="dual-wrap" class="dual-wrap" title="本窗独立阈值：左右拖动黄点/红点调节（滚轮微调 ±20k，换窗自动继承）">
        <span id="w-val" class="dual-val w" title="本窗黄灯阈值（滚轮微调）">300k</span>
        <div id="dual-rail" class="dual-rail">
          <div class="dual-bg">
            <div id="seg-g" class="seg-g"></div>
            <div id="seg-y" class="seg-y"></div>
            <div id="seg-r" class="seg-r"></div>
          </div>
          <div id="th-w" class="thumb w" title="拖动调节本窗黄灯阈值（左侧）"></div>
          <div id="th-c" class="thumb c" title="拖动调节本窗红灯阈值（右侧）"></div>
        </div>
        <span id="c-val" class="dual-val c" title="本窗红灯阈值（滚轮微调）">420k</span>
      </div>
    </div>
    <div id="toast" class="toast"></div>
  `;

  const $ = id => portalShadow.getElementById(id);
  const cardEl = $('card');
  const toastEl = $('toast');
  const railEl = $('dual-rail');
  const dualWrapEl = $('dual-wrap');
  const thW = $('th-w');
  const thC = $('th-c');
  const chartSvgEl = $('p-svg');
  const chartBoxEl = $('p-chart-box');

  function syncTheme() {
    const t = detectTheme();
    portalHost.setAttribute('data-theme', t);
    for (const inst of getAllInstances()) {
      inst.pillHost.setAttribute('data-theme', t);
    }
    return t;
  }

  function getAllInstances() {
    const list = Array.from(instances.values());
    if (fallbackInstance) list.push(fallbackInstance);
    return list;
  }

  function showToast(msg, anchorPillHost = null) {
    const targetPill = anchorPillHost || activePortalInst?.pillHost || getAllInstances()[0]?.pillHost;
    toastEl.textContent = msg;
    const rect = targetPill?.getBoundingClientRect?.() || { right: window.innerWidth - 20, top: window.innerHeight - 40 };
    toastEl.style.left = `${Math.max(10, Math.min(window.innerWidth - 260, rect.right - 230))}px`;
    toastEl.style.top = `${Math.max(10, rect.top - 38)}px`;
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  function positionCard(inst = activePortalInst) {
    const targetPill = inst?.pillHost || getAllInstances()[0]?.pillHost;
    const rect = targetPill?.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) return;
    const cardW = 316;
    const left = Math.max(8, Math.min(window.innerWidth - cardW - 8, rect.right - cardW + 24));
    const bottom = Math.max(8, window.innerHeight - rect.top + 8);
    cardEl.style.left = `${left}px`;
    cardEl.style.bottom = `${bottom}px`;
    cardEl.style.top = 'auto';
  }

  function openCardFor(inst) {
    if (!inst || inst.disposed) return;
    clearTimeout(closeTimer);
    activePortalInst = inst;
    refreshPrimaryPillId();
    syncTheme();
    renderCard(inst);
    positionCard(inst);
    cardEl.classList.add('open');
  }

  function scheduleCloseCard() {
    if (draggingThumb || activePortalInst?.chartState?.dragging || chartPinned) return;
    clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      if (!draggingThumb && !activePortalInst?.chartState?.dragging && !chartPinned) {
        cardEl.classList.remove('open');
        if (activePortalInst?.chartState) activePortalInst.chartState.hoverIdx = null;
      }
    }, 240);
  }

  function closeCardNow() {
    clearTimeout(closeTimer);
    chartPinned = false;
    cancelThumbDrag();
    endChartDrag();
    if (activePortalInst?.chartState) {
      activePortalInst.chartState.hoverIdx = null;
      activePortalInst.chartState.dragging = false;
      resetChartToLatest(activePortalInst);
    }
    chartSvgEl?.classList?.remove('dragging');
    cardEl.classList.remove('open');
  }

  function onDocPointerDown(ev) {
    if (!cardEl.classList.contains('open')) return;
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    if (path.includes(cardEl)) return;
    for (const inst of getAllInstances()) {
      if (path.includes(inst.pillHost) || path.includes(inst.pillBtn)) return;
    }
    closeCardNow();
  }
  document.addEventListener('pointerdown', onDocPointerDown, true);

  cardEl.addEventListener('mouseenter', () => clearTimeout(closeTimer));
  cardEl.addEventListener('mouseleave', scheduleCloseCard);
  ['mousedown', 'click'].forEach(ev => cardEl.addEventListener(ev, e => e.stopPropagation()));

  function findChatInputElement(scopeRoot = null) {
    const filterValid = root => Array.from((root || document).querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
      .filter(el => {
        if (!el || el.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}`)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height > 16 && r.bottom > window.innerHeight * 0.35;
      })
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);

    if (scopeRoot && scopeRoot !== document.body && scopeRoot.isConnected) {
      const scoped = filterValid(scopeRoot);
      return scoped[0] || null;
    }
    const globalCands = filterValid(document);
    return globalCands[0] || null;
  }

  function fillChatInput(text, scopeRoot = null) {
    const el = findChatInputElement(scopeRoot);
    if (!el) return false;
    try {
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, text);
        else el.value = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.setSelectionRange?.(text.length, text.length);
        return true;
      }
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      let inserted = false;
      try { inserted = document.execCommand('insertText', false, text); } catch {}
      if (!inserted) {
        el.textContent = text;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      }
      return true;
    } catch { return false; }
  }

  async function copyText(str) {
    if (!str) return false;
    try { await navigator.clipboard.writeText(str); return true; }
    catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch { return false; }
    }
  }

  function findSendButton(editorEl) {
    const edRect = editorEl?.getBoundingClientRect?.();
    if (!edRect || edRect.width <= 0 || edRect.height <= 0) return null;
    const isEnabledBtn = btn => {
      if (!btn || btn.tagName !== 'BUTTON') return false;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('aria-hidden') === 'true') return false;
      if (btn.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}`)) return false;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (r.bottom < edRect.top - 40 || r.top > edRect.bottom + 90) return false;
      return true;
    };
    const matchSendAttr = btn => {
      const aria = String(btn.getAttribute('aria-label') || '').toLowerCase();
      const title = String(btn.getAttribute('title') || '').toLowerCase();
      const tid = String(btn.getAttribute('data-testid') || '').toLowerCase();
      const txt = String(btn.textContent || '').trim().toLowerCase();
      const combined = `${aria} ${title} ${tid} ${txt}`;
      if (/(?:voice|record|mic|attach|add context|model|turbo|permission|stop|cancel|abort|delete|remove|close|停止|取消|终止|语音|录音|关闭)/.test(combined)) return false;
      if (btn.getAttribute('type') === 'submit') return true;
      if (/(?:send|submit|queue|发送|提交)/.test(combined)) return true;
      return false;
    };
    let cur = editorEl?.parentElement || null;
    for (let depth = 0; depth < 5 && cur; depth += 1) {
      const cr = cur.getBoundingClientRect?.();
      if (cr && cr.height > window.innerHeight * 0.55) break;
      const btns = Array.from(cur.querySelectorAll('button')).filter(isEnabledBtn);
      const exact = btns.find(matchSendAttr);
      if (exact) return exact;
      cur = cur.parentElement;
    }
    return null;
  }

  function dispatchEnterKey(editorEl) {
    try {
      editorEl.focus();
      const downEv = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      });
      editorEl.dispatchEvent(downEv);
      const upEv = new KeyboardEvent('keyup', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true
      });
      editorEl.dispatchEvent(upEv);
    } catch {}
  }

  async function submitChatInput(editorEl) {
    if (!editorEl) return { submitted: false, reason: 'no_editor' };
    const readLen = () => (editorEl.value ?? editorEl.textContent ?? '').trim().length;
    const beforeLen = readLen();
    if (beforeLen === 0) return { submitted: false, reason: 'empty' };
    await new Promise(r => setTimeout(r, 90));
    const sendBtn = findSendButton(editorEl);
    if (sendBtn) {
      sendBtn.click();
      await new Promise(r => setTimeout(r, 140));
      if (readLen() === 0) return { submitted: true, method: 'button' };
    }
    dispatchEnterKey(editorEl);
    await new Promise(r => setTimeout(r, 150));
    const afterLen = readLen();
    return { submitted: afterLen === 0, method: afterLen === 0 ? 'enter' : 'fallback_pending' };
  }

  async function triggerManualHandoff(inst, { closeAfter = false, autoSubmit = false } = {}) {
    if (Date.now() < manualActionBusyUntil) return;
    manualActionBusyUntil = Date.now() + 900;
    const targetInst = inst || activePortalInst || getAllInstances()[0] || null;
    const data = targetInst?.data || null;
    const scopeRoot = targetInst?.scopeRoot || null;
    const recallCmd = data?.commands?.recall || 'pwsh -NoProfile -File "scripts/Mode.ps1" recall --query "<关键词>" --deep';
    const handoffPrompt = data?.commands?.handoff_prompt || '当前会话上下文已偏重，请立即整理结构化交接单并执行 Mode.ps1 handoff 无损换窗并自动归档旧窗。';
    const copied = await copyText(recallCmd);
    const editorEl = findChatInputElement(scopeRoot);
    const filled = fillChatInput(handoffPrompt, scopeRoot);
    if (closeAfter) closeCardNow();
    if (filled && autoSubmit) {
      const sent = await submitChatInput(editorEl || findChatInputElement(scopeRoot));
      if (sent.submitted) showToast('✓ 已直接发送换窗指令，正在执行…', targetInst?.pillHost);
      else showToast('✓ 已填入换窗指令（请按回车发送）', targetInst?.pillHost);
      return;
    }
    if (copied && filled) showToast('✓ 已复制回忆 · 已填入换窗指令，回车发送', targetInst?.pillHost);
    else if (filled) showToast('✓ 已填入换窗指令，回车发送', targetInst?.pillHost);
    else if (!editorEl) showToast(copied ? '✓ 已复制回忆命令（未找到当前会话输入框）' : '未找到当前会话输入框，请点击输入框后重试', targetInst?.pillHost);
    else if (copied) showToast('✓ 已复制回忆命令', targetInst?.pillHost);
    else showToast('操作未完成，请重试', targetInst?.pillHost);
  }

  async function triggerManualReview(inst, { closeAfter = true, autoSubmit = true } = {}) {
    if (Date.now() < manualActionBusyUntil) return;
    manualActionBusyUntil = Date.now() + 900;
    const targetInst = inst || activePortalInst || getAllInstances()[0] || null;
    const data = targetInst?.data || null;
    const scopeRoot = targetInst?.scopeRoot || null;
    const reviewCmd = data?.commands?.review || 'pwsh -NoProfile -File "scripts/Mode.ps1" review-diff';
    const reviewPrompt = data?.commands?.review_prompt || '请立即对当前工作区未提交的源码改动执行零历史独立强模型审查（普通及量化非策略代码优先在 Gemini 强模型与 Codex review_only 之间择优，严禁动用 Claude 池；仅量化策略编写核心代码可动用 Claude 池），禁止当前窗口自审。';
    const copied = await copyText(reviewCmd);
    const editorEl = findChatInputElement(scopeRoot);
    const filled = fillChatInput(reviewPrompt, scopeRoot);
    if (closeAfter) closeCardNow();
    if (filled && autoSubmit) {
      const sent = await submitChatInput(editorEl || findChatInputElement(scopeRoot));
      if (sent.submitted) showToast('✓ 已直接发送独立强模型审核指令，正在执行…', targetInst?.pillHost);
      else showToast('✓ 已填入审核指令（请按回车发送）', targetInst?.pillHost);
      return;
    }
    if (filled) showToast('✓ 已填入独立强模型审核指令，回车执行', targetInst?.pillHost);
    else if (!editorEl) showToast(copied ? '✓ 已复制 review-diff 命令（未找到当前会话输入框）' : '未找到当前会话输入框，请点击输入框后重试', targetInst?.pillHost);
    else if (copied) showToast('✓ 已复制 review-diff 命令', targetInst?.pillHost);
    else showToast('操作未完成，请重试', targetInst?.pillHost);
  }

  function recomputeLocalLevel(data) {
    const m = data?.metrics || {};
    const c = data?.config || {};
    if (!m.available) { data.level = 'green'; return; }
    const cur = m.latest_context_tokens || 0;
    const ckpt = m.checkpoint_count || 0;
    const isRedTok = cur >= (c.critical_tokens || 420000);
    const isRedCk = Boolean(c.checkpoint_triggers_critical !== false && ckpt >= 1);
    if (isRedTok || isRedCk) { data.level = 'red'; return; }
    const isWarnTok = cur >= (c.warn_tokens || 300000);
    const isWarnRnd = (c.warn_tool_rounds || 0) > 0 && (m.tool_rounds || 0) >= c.warn_tool_rounds;
    if (isWarnTok || isWarnRnd) { data.level = 'yellow'; return; }
    data.level = 'green';
  }

  function readWindowPrefs(data) {
    const p = data?.conversation_prefs || {};
    const autoOn = Boolean(p.auto_handoff);
    const reviewOn = typeof p.auto_diff_review === 'boolean'
      ? p.auto_diff_review
      : (data?.effective_auto_diff_review !== undefined
        ? Boolean(data.effective_auto_diff_review)
        : ((data?.diff_review?.mode || 'auto') === 'auto'));
    return { autoOn, reviewOn };
  }

  function sliderMaxK(inst = activePortalInst) {
    const critK = Math.round((inst?.data?.config?.critical_tokens || 420000) / 1000);
    return Math.max(1000, Math.ceil(critK / 100) * 100);
  }

  function fmtTimeShort(iso) {
    if (!iso || typeof iso !== 'string') return '';
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    } catch { return ''; }
  }

  function createChartState(convId = '') {
    return {
      convId: String(convId || ''),
      live: [],
      total: 0,
      full: null,
      loading: false,
      historyAbortCtrl: null,
      failedAt: 0,
      locked: false,
      startIdx: 0,
      endIdx: 0,
      hoverIdx: null,
      renderedPts: [],
      dragging: false,
      dragStartX: 0,
      dragStartStart: 0,
      dragStartEnd: 0,
      dragMoved: false
    };
  }

  function getActiveSeries(inst = activePortalInst) {
    const cs = inst?.chartState;
    if (!cs) return [];
    return Array.isArray(cs.full) && cs.full.length >= cs.live.length
      ? cs.full
      : cs.live;
  }

  function downsampleViewport(points, maxPts = MAX_RENDER_POINTS) {
    if (!Array.isArray(points) || points.length <= maxPts) return points;
    const keep = new Set([0, points.length - 1]);
    for (let i = 0; i < points.length; i += 1) {
      if (points[i]?.is_checkpoint) keep.add(i);
    }
    const budget = Math.max(4, maxPts - keep.size);
    const buckets = Math.max(2, Math.floor(budget / 2));
    const span = points.length - 2;
    const bSize = span / buckets;
    for (let b = 0; b < buckets; b += 1) {
      const s = 1 + Math.floor(b * bSize);
      const e = Math.min(points.length - 2, 1 + Math.floor((b + 1) * bSize) - 1);
      if (s > e) continue;
      let minI = s, maxI = s;
      let minV = points[s]?.tokens ?? 0, maxV = minV;
      for (let i = s + 1; i <= e; i += 1) {
        const v = points[i]?.tokens ?? 0;
        if (v < minV) { minV = v; minI = i; }
        if (v > maxV) { maxV = v; maxI = i; }
      }
      keep.add(minI);
      keep.add(maxI);
    }
    return Array.from(keep).sort((a, b) => a - b).map(i => points[i]);
  }

  function resetChartToLatest(inst = activePortalInst) {
    const cs = inst?.chartState;
    if (!cs) return;
    const pts = getActiveSeries(inst);
    cs.locked = false;
    cs.hoverIdx = null;
    if (pts.length === 0) {
      cs.startIdx = 0;
      cs.endIdx = 0;
    } else {
      cs.endIdx = pts.length - 1;
      cs.startIdx = Math.max(0, pts.length - DEFAULT_VIEW_POINTS);
    }
  }

  function clampChartView(inst, ptsLen) {
    const cs = inst?.chartState;
    if (!cs) return;
    if (ptsLen <= 1) {
      cs.startIdx = 0;
      cs.endIdx = Math.max(0, ptsLen - 1);
      return;
    }
    let span = Math.max(Math.min(MIN_ZOOM_POINTS - 1, ptsLen - 1), Math.min(ptsLen - 1, cs.endIdx - cs.startIdx));
    let s = Math.max(0, Math.min(ptsLen - 1 - span, cs.startIdx));
    let e = s + span;
    if (e > ptsLen - 1) {
      e = ptsLen - 1;
      s = Math.max(0, e - span);
    }
    cs.startIdx = s;
    cs.endIdx = e;
  }

  function syncChartLiveData(inst, convId, liveSeries, totalCount) {
    const cs = inst.chartState;
    const cid = String(convId || '');
    const live = Array.isArray(liveSeries) ? liveSeries : [];
    const total = Math.max(live.length, Number(totalCount) || 0);
    if (cid !== cs.convId) {
      cs.convId = cid;
      cs.live = live;
      cs.total = total;
      cs.full = null;
      cs.loading = false;
      cs.failedAt = 0;
      cs.locked = false;
      cs.hoverIdx = null;
      if (activePortalInst === inst) chartPinned = false;
      resetChartToLatest(inst);
      return;
    }

    cs.live = live;
    cs.total = Math.max(total, cs.full ? cs.full.length : 0);

    if (Array.isArray(cs.full) && live.length > 0) {
      const prevLen = cs.full.length;
      const lastFull = cs.full[prevLen - 1];
      if (!lastFull) {
        cs.full = live.slice();
      } else {
        let matchAt = -1;
        for (let i = live.length - 1; i >= 0; i -= 1) {
          if (live[i].step === lastFull.step && live[i].tokens === lastFull.tokens && Boolean(live[i].is_checkpoint) === Boolean(lastFull.is_checkpoint)) {
            matchAt = i;
            break;
          }
        }
        if (matchAt >= 0 && matchAt < live.length - 1) {
          cs.full = cs.full.concat(live.slice(matchAt + 1));
        } else if (matchAt < 0 && (live[live.length - 1].step > lastFull.step || total > prevLen)) {
          const tailNew = live.filter(p => p.step > lastFull.step);
          if (tailNew.length > 0) cs.full = cs.full.concat(tailNew);
        }
      }
      cs.total = Math.max(cs.total, cs.full.length);
    }

    const active = getActiveSeries(inst);
    if (!cs.locked) {
      const desiredSpan = Math.min(Math.max(0, active.length - 1), Math.max(DEFAULT_VIEW_POINTS - 1, Math.round(cs.endIdx - cs.startIdx) || (DEFAULT_VIEW_POINTS - 1)));
      cs.endIdx = Math.max(0, active.length - 1);
      cs.startIdx = Math.max(0, cs.endIdx - Math.min(desiredSpan, DEFAULT_VIEW_POINTS - 1));
    } else {
      clampChartView(inst, active.length);
    }
  }

  async function ensureFullHistoryLoaded(inst = activePortalInst) {
    if (!inst || inst.disposed) return;
    const cs = inst.chartState;
    const cid = cs.convId;
    if (!cid || cs.full || cs.loading) return;
    if (cs.failedAt && (Date.now() - cs.failedAt) < HISTORY_RETRY_MS) return;
    if (cs.total <= cs.live.length) return;
    cs.loading = true;
    const ac = new AbortController();
    cs.historyAbortCtrl = ac;
    try {
      const res = await apiGet(`/api/history?conversationId=${encodeURIComponent(cid)}`, ac.signal);
      if (disposed || inst.disposed || inst.chartState !== cs || cs.convId !== cid) return;
      if (res?.ok && Array.isArray(res.points) && res.points.length > 0) {
        const oldLen = getActiveSeries(inst).length;
        const shift = Math.max(0, res.points.length - oldLen);
        cs.full = res.points;
        cs.total = Math.max(res.total_points || res.points.length, res.points.length);
        cs.failedAt = 0;
        if (cs.locked) {
          cs.startIdx += shift;
          cs.endIdx += shift;
          clampChartView(inst, cs.full.length);
        } else {
          resetChartToLatest(inst);
        }
      } else {
        cs.failedAt = Date.now();
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && inst.chartState === cs) {
        cs.failedAt = Date.now();
      }
    } finally {
      if (inst.chartState === cs && cs.historyAbortCtrl === ac) {
        cs.historyAbortCtrl = null;
        cs.loading = false;
        if (activePortalInst === inst) renderCurrentChart(inst);
      }
    }
  }

  function renderCurrentChart(inst = activePortalInst) {
    if (!inst) return;
    const warnT = inst.data?.config?.warn_tokens || 300000;
    const critT = inst.data?.config?.critical_tokens || 420000;
    renderChart(inst, warnT, critT);
  }

  function renderChart(inst, warnT, critT) {
    const cs = inst?.chartState;
    const box = chartBoxEl;
    const svg = chartSvgEl;
    const active = cs ? getActiveSeries(inst) : [];
    if (!cs || !Array.isArray(active) || active.length === 0) {
      box.hidden = true;
      svg.innerHTML = '';
      if (cs) cs.renderedPts = [];
      return;
    }
    box.hidden = false;
    clampChartView(inst, active.length);

    const sIdx = Math.max(0, Math.floor(cs.startIdx));
    const eIdx = Math.min(active.length - 1, Math.ceil(cs.endIdx));
    const rawSlice = active.slice(sIdx, eIdx + 1);
    const pts = downsampleViewport(rawSlice, MAX_RENDER_POINTS);
    cs.renderedPts = pts;

    const W = 274, H = 148;
    const padL = 32, padR = 6, padT = 10, padB = 16;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const sliceMax = pts.reduce((acc, p) => Math.max(acc, p.tokens || 0), 0);
    const rawMax = Math.max(critT * 1.15, sliceMax * 1.08, 20000);
    const stepNice = rawMax >= 500000 ? 100000 : (rawMax >= 200000 ? 50000 : 20000);
    const maxV = Math.ceil(rawMax / stepNice) * stepNice;

    const tx = i => pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW;
    const ty = v => padT + plotH - (Math.max(0, Math.min(v, maxV)) / maxV) * plotH;

    const isLight = portalHost.getAttribute('data-theme') === 'light';
    const gridStroke = isLight ? 'rgba(15,23,42,0.10)' : 'rgba(255,255,255,0.09)';
    const axisFill = isLight ? 'rgba(15,23,42,0.58)' : 'rgba(226,232,240,0.56)';
    const tipBg = isLight ? 'rgba(255,255,255,0.95)' : 'rgba(12,16,24,0.94)';
    const tipStroke = isLight ? 'rgba(37,99,235,0.45)' : 'rgba(96,165,250,0.55)';
    const tipText = isLight ? '#0f172a' : '#f8fafc';

    const polyCoords = pts.map((p, i) => `${tx(i).toFixed(1)},${ty(p.tokens).toFixed(1)}`);
    const polyStr = polyCoords.join(' ');
    const areaStr = pts.length >= 2
      ? `${tx(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${polyStr} ${tx(pts.length - 1).toFixed(1)},${(padT + plotH).toFixed(1)}`
      : '';

    const yTicks = [0, maxV / 2, maxV];
    const gridSvg = yTicks.map(v => {
      const y = ty(v).toFixed(1);
      return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${gridStroke}" stroke-width="1"/>`
        + `<text x="${padL - 4}" y="${(Number(y) + 3).toFixed(1)}" text-anchor="end" font-size="9" font-family="ui-monospace,Consolas,monospace" fill="${axisFill}">${esc(fmtK(Math.round(v)))}</text>`;
    }).join('');

    const yWarn = ty(warnT);
    const yCrit = ty(critT);
    const showWarnLbl = Math.abs(yWarn - yCrit) >= 13 && yWarn > padT + 6 && yWarn < padT + plotH - 6;
    const showCritLbl = yCrit > padT + 6 && yCrit < padT + plotH - 6;
    const threshSvg = `
      <line x1="${padL}" y1="${yWarn.toFixed(1)}" x2="${W - padR}" y2="${yWarn.toFixed(1)}" stroke="#eab308" stroke-width="1" stroke-dasharray="3 3" opacity="0.72"/>
      ${showWarnLbl ? `<text x="${W - padR - 2}" y="${(yWarn - 2.5).toFixed(1)}" text-anchor="end" font-size="8.5" font-family="ui-monospace,Consolas,monospace" fill="#eab308" opacity="0.9">黄${esc(fmtK(warnT))}</text>` : ''}
      <line x1="${padL}" y1="${yCrit.toFixed(1)}" x2="${W - padR}" y2="${yCrit.toFixed(1)}" stroke="#ef4444" stroke-width="1" stroke-dasharray="3 3" opacity="0.75"/>
      ${showCritLbl ? `<text x="${W - padR - 2}" y="${(yCrit - 2.5).toFixed(1)}" text-anchor="end" font-size="8.5" font-family="ui-monospace,Consolas,monospace" fill="#f87171" opacity="0.92">红${esc(fmtK(critT))}</text>` : ''}
    `;

    const ckDots = pts.map((p, i) => p.is_checkpoint
      ? `<circle cx="${tx(i).toFixed(1)}" cy="${ty(p.tokens).toFixed(1)}" r="2.8" fill="#ef4444" stroke="#fff" stroke-width="0.9"/>`
      : '').join('');

    const lastPt = pts[pts.length - 1];
    const tailDot = eIdx === active.length - 1
      ? `<circle cx="${tx(pts.length - 1).toFixed(1)}" cy="${ty(lastPt.tokens).toFixed(1)}" r="3.2" fill="#60a5fa" stroke="#fff" stroke-width="0.9"/>`
      : '';

    const firstStep = pts[0]?.step ?? (sIdx + 1);
    const lastStep = lastPt?.step ?? (eIdx + 1);
    const xAxisSvg = `
      <text x="${padL}" y="${H - 3}" text-anchor="start" font-size="8.5" font-family="ui-monospace,Consolas,monospace" fill="${axisFill}">#${esc(firstStep)}</text>
      <text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" font-family="ui-monospace,Consolas,monospace" fill="${axisFill}">#${esc(lastStep)}</text>
    `;

    let hoverSvg = '';
    const hIdx = cs.hoverIdx !== null && cs.hoverIdx >= 0 && cs.hoverIdx < pts.length
      ? cs.hoverIdx
      : null;
    if (hIdx !== null) {
      const hp = pts[hIdx];
      const hx = tx(hIdx);
      const hy = ty(hp.tokens);
      const tStr = fmtTimeShort(hp.ts);
      const valText = `${fmtK1(hp.tokens)}`;
      const subText = `#${hp.step}${tStr ? ` ${tStr}` : ''}${hp.is_checkpoint ? ' 压' : ''}`;
      const labelText = `${subText} · ${valText}`;
      const boxW = Math.min(plotW - 4, Math.max(78, labelText.length * 5.8 + 14));
      const boxH = 19;
      let bx = hx + 7;
      if (bx + boxW > W - padR) bx = hx - boxW - 7;
      bx = Math.max(padL + 2, Math.min(W - padR - boxW - 1, bx));
      let by = hy - boxH - 6;
      if (by < padT + 1) by = hy + 8;
      if (by + boxH > padT + plotH) by = padT + plotH - boxH - 2;
      const dotColor = hp.is_checkpoint ? '#ef4444' : '#60a5fa';
      hoverSvg = `
        <line x1="${hx.toFixed(1)}" y1="${padT}" x2="${hx.toFixed(1)}" y2="${(padT + plotH).toFixed(1)}" stroke="${dotColor}" stroke-width="1" stroke-dasharray="2 2" opacity="0.75"/>
        <circle cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" r="5.5" fill="${dotColor}" opacity="0.22"/>
        <circle cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" r="3.2" fill="${dotColor}" stroke="#fff" stroke-width="1.1"/>
        <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${boxW.toFixed(1)}" height="${boxH}" rx="4.5" fill="${tipBg}" stroke="${tipStroke}" stroke-width="1"/>
        <text x="${(bx + boxW / 2).toFixed(1)}" y="${(by + 12.5).toFixed(1)}" text-anchor="middle" font-size="9.5" font-weight="700" font-family="ui-monospace,Consolas,monospace" fill="${tipText}">${esc(labelText)}</text>
      `;
    }

    svg.innerHTML = `
      <defs>
        <linearGradient id="ag-area-grad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#60a5fa" stop-opacity="0.28"/>
          <stop offset="100%" stop-color="#60a5fa" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="${W}" height="${H}" fill="transparent"/>
      ${gridSvg}
      ${threshSvg}
      ${areaStr ? `<polygon fill="url(#ag-area-grad)" points="${areaStr}"/>` : ''}
      <polyline fill="none" stroke="#60a5fa" stroke-width="1.8" stroke-linejoin="round" points="${polyStr}"/>
      ${ckDots}
      ${tailDot}
      ${xAxisSvg}
      ${hoverSvg}
    `;
  }

  function zoomChart(inst, factor, anchorRatio = 0.5) {
    if (!inst) return;
    const cs = inst.chartState;
    const active = getActiveSeries(inst);
    if (active.length <= 2) return;
    if (factor > 1) void ensureFullHistoryLoaded(inst);
    const curSpan = Math.max(1, cs.endIdx - cs.startIdx);
    const minSpan = Math.min(active.length - 1, MIN_ZOOM_POINTS - 1);
    const maxSpan = active.length - 1;
    const nextSpan = Math.max(minSpan, Math.min(maxSpan, curSpan * factor));
    const anchor = cs.startIdx + anchorRatio * curSpan;
    cs.startIdx = anchor - anchorRatio * nextSpan;
    cs.endIdx = cs.startIdx + nextSpan;
    clampChartView(inst, active.length);
    const defaultSpan = Math.min(active.length - 1, DEFAULT_VIEW_POINTS - 1);
    const actualSpan = Math.round(cs.endIdx - cs.startIdx);
    cs.locked = cs.endIdx < active.length - 1 || actualSpan !== defaultSpan;
    renderCurrentChart(inst);
  }

  function renderDualSlider(warnK, critK, enabled = true) {
    const maxK = sliderMaxK(activePortalInst);
    const span = Math.max(1, maxK - MIN_K);
    const wPct = Math.max(0, Math.min(100, ((warnK - MIN_K) / span) * 100));
    const cPct = Math.max(wPct, Math.min(100, ((critK - MIN_K) / span) * 100));

    $('seg-g').style.width = `${wPct.toFixed(2)}%`;
    $('seg-y').style.left = `${wPct.toFixed(2)}%`;
    $('seg-y').style.width = `${Math.max(0, cPct - wPct).toFixed(2)}%`;
    $('seg-r').style.width = `${Math.max(0, 100 - cPct).toFixed(2)}%`;

    thW.style.left = `${wPct.toFixed(2)}%`;
    thC.style.left = `${cPct.toFixed(2)}%`;
    $('w-val').textContent = `${warnK}k`;
    $('c-val').textContent = `${critK}k`;
    dualWrapEl.classList.toggle('disabled', !enabled);
  }

  function renderPill(inst) {
    const data = inst.data;
    if (!data) {
      inst.pillBtn.className = 'pill green';
      inst.pillDot.className = 'dot green';
      inst.pillTxt.textContent = '0';
      inst.pillAuto.hidden = true;
      return;
    }
    const level = data.level || 'green';
    const m = data.metrics || {};
    const cur = m.latest_context_tokens || 0;
    const { autoOn } = readWindowPrefs(data);
    inst.pillBtn.className = `pill ${level}`;
    inst.pillDot.className = `dot ${level}`;
    inst.pillTxt.textContent = m.available ? fmtK(cur) : '0';
    inst.pillAuto.hidden = !autoOn;
  }

  function renderCard(inst) {
    if (!inst) return;
    const data = inst.data;
    if (!data) {
      $('p-title').textContent = inst.convId ? `${inst.convId.slice(0, 8)}…` : '新对话';
      $('p-r').classList.remove('on');
      $('p-y').classList.remove('on');
      $('p-g').classList.add('on');
      const badge = $('p-badge');
      badge.className = 'badge green';
      badge.textContent = '绿灯';
      $('p-big').textContent = '0';
      const fill = $('p-fill');
      fill.style.width = '0%';
      fill.style.background = '#22c55e';
      $('p-mw').style.left = '57.1%';
      $('p-mc').style.left = '80%';
      $('p-bd-box').hidden = true;
      $('p-peak').textContent = '-';
      const ck = $('p-ckpt');
      ck.textContent = '0次';
      ck.className = 'meta-v';
      $('p-cache').textContent = '-';
      $('p-rounds').textContent = '0';
      $('tg-auto').disabled = true;
      $('tg-auto').classList.remove('on');
      $('tg-auto').setAttribute('aria-checked', 'false');
      $('tg-review').disabled = true;
      $('tg-review').classList.remove('on');
      $('tg-review').setAttribute('aria-checked', 'true');
      renderChart(inst, 300000, 420000);
      renderDualSlider(300, 420, false);
      return;
    }

    const level = data.level || 'green';
    const m = data.metrics || {};
    const c = data.config || {};
    const cur = m.latest_context_tokens || 0;
    const { autoOn, reviewOn } = readWindowPrefs(data);
    const hasConvId = Boolean(data.conversation_id && data.conversation_id === inst.convId);

    $('p-title').textContent = data.conversation_title || '新对话';
    $('p-r').classList.toggle('on', level === 'red');
    $('p-y').classList.toggle('on', level === 'yellow');
    $('p-g').classList.toggle('on', level === 'green');

    const badge = $('p-badge');
    badge.className = `badge ${level}`;
    badge.textContent = level === 'red' ? '红灯' : (level === 'yellow' ? '黄灯' : '绿灯');
    $('p-big').textContent = fmtK1(cur);

    const warnT = c.warn_tokens || 300000;
    const critT = c.critical_tokens || 420000;
    const scaleMax = Math.max(Math.round(critT * 1.25), cur, 100000);
    const fill = $('p-fill');
    fill.style.width = `${Math.min(100, (cur / scaleMax) * 100).toFixed(1)}%`;
    fill.style.background = level === 'red' ? '#ef4444' : (level === 'yellow' ? '#eab308' : '#22c55e');
    $('p-mw').style.left = `${Math.min(98, (warnT / scaleMax) * 100)}%`;
    $('p-mc').style.left = `${Math.min(98, (critT / scaleMax) * 100)}%`;

    const activeConvId = data.conversation_id || null;
    if (activeConvId && data.breakdown?.items?.length) {
      inst.lastBreakdownByConv = { id: activeConvId, breakdown: data.breakdown };
    } else if (activeConvId !== inst.lastBreakdownByConv.id) {
      inst.lastBreakdownByConv = { id: activeConvId, breakdown: null };
    }
    const effectiveBd = data.breakdown?.items?.length
      ? data.breakdown
      : (activeConvId && inst.lastBreakdownByConv.id === activeConvId ? inst.lastBreakdownByConv.breakdown : null);

    const bdBox = $('p-bd-box');
    if (Array.isArray(effectiveBd?.items) && effectiveBd.items.length > 0) {
      bdBox.hidden = false;
      $('p-bd-bar').innerHTML = effectiveBd.items.map(it =>
        `<div style="width:${Math.max(1, it.percent)}%;background:${esc(it.color)}" title="${esc(it.label)} ${esc(fmtK1(it.tokens))} (${esc(it.percent)}%)"></div>`
      ).join('');
      $('p-bd-leg').innerHTML = effectiveBd.items.map(it => {
        const pctStr = it.percent >= 10 ? `${Math.round(it.percent)}%` : `${it.percent.toFixed(1)}%`;
        return `<span class="bd-it" title="${esc(it.label)} ${esc(fmtK1(it.tokens))} (${esc(it.percent)}%)"><span class="bd-name"><span class="bd-sw" style="background:${esc(it.color)}"></span>${esc(FULL_BD_LABEL[it.key] || it.label)}</span><span class="bd-pct">${esc(pctStr)}</span></span>`;
      }).join('');
    } else {
      bdBox.hidden = true;
    }

    $('p-peak').textContent = m.available ? fmtK(m.max_context_tokens || 0) : '-';
    const ck = $('p-ckpt');
    ck.textContent = `${m.checkpoint_count ?? 0}次`;
    ck.className = `meta-v${(m.checkpoint_count || 0) >= 1 ? ' danger' : ''}`;
    $('p-cache').textContent = m.available ? `${Math.round(m.cache_hit_percent ?? 0)}%` : '-';
    $('p-rounds').textContent = `${m.tool_rounds ?? 0}`;

    const tgAuto = $('tg-auto');
    tgAuto.disabled = !hasConvId;
    tgAuto.classList.toggle('on', autoOn);
    tgAuto.setAttribute('aria-checked', String(autoOn));

    const tgReview = $('tg-review');
    tgReview.disabled = !hasConvId;
    tgReview.classList.toggle('on', reviewOn);
    tgReview.setAttribute('aria-checked', String(reviewOn));
    tgReview.title = '审核：动手前优先 astra/顶配 Gemini 审方案，改完后按额度选 Gemini/Codex 审 Diff（Claude 池仅限量化策略编写审核；各窗独立，换窗自动继承）';

    renderChart(inst, warnT, critT);
    renderDualSlider(Math.round(warnT / 1000), Math.round(critT / 1000), hasConvId);
  }

  function applyPollData(inst, data, { fromPoll = false } = {}) {
    if (fromPoll && Date.now() < inst.optimisticUntilMs && inst.data && inst.data.conversation_id === data.conversation_id) {
      data = {
        ...data,
        config: { ...(data.config || {}), ...(inst.data.config || {}) },
        conversation_prefs: { ...(data.conversation_prefs || {}), ...(inst.data.conversation_prefs || {}) }
      };
      recomputeLocalLevel(data);
    }

    inst.data = data;
    renderPill(inst);

    const m = data.metrics || {};
    syncChartLiveData(inst, data.conversation_id || '', m.series || [], m.series_total ?? (m.series?.length || 0));

    if (activePortalInst === inst && cardEl.classList.contains('open')) {
      renderCard(inst);
    }
  }

  async function flushPendingSettings(inst, { allowApply = true } = {}) {
    if (!inst) return;
    clearTimeout(inst.flushTimer);
    inst.flushTimer = null;
    const payload = inst.pendingPatch;
    inst.pendingPatch = {};
    if (!payload || !Object.keys(payload).length) return;
    const flushCid = payload.conversation_id;
    const reqSeq = ++inst.settingsSeq;
    try {
      const res = await apiPost('/api/settings', payload);
      if (!allowApply || inst.disposed || reqSeq !== inst.settingsSeq || inst.convId !== flushCid) return;
      if (res?.ok && inst.data && inst.data.conversation_id === flushCid) {
        inst.data.config = { ...(inst.data.config || {}), ...(res.config || {}) };
        if (res.conversation_prefs) inst.data.conversation_prefs = res.conversation_prefs;
        recomputeLocalLevel(inst.data);
        renderPill(inst);
        if (activePortalInst === inst) renderCard(inst);
      } else if (res?.ok === false) {
        showToast(res.error || '保存设置失败', inst.pillHost);
      }
    } catch {
      if (allowApply && !inst.disposed && inst.convId === flushCid) {
        showToast('保存设置失败', inst.pillHost);
      }
    }
  }

  function queueSettingsPatch(inst, patch, debounceMs = 0) {
    if (!inst || inst.disposed) return;
    const targetCid = String(inst.convId || '').trim();
    if (!targetCid || !inst.data || inst.data.conversation_id !== targetCid) {
      showToast('请先发第一条消息创建会话', inst.pillHost);
      return;
    }

    inst.optimisticUntilMs = Date.now() + 1800;

    const next = {
      ...inst.data,
      config: { ...(inst.data.config || {}) },
      conversation_prefs: { ...(inst.data.conversation_prefs || { has_override: false, auto_handoff: false, archive_old: false, auto_diff_review: null }) }
    };
    if (patch.auto_handoff !== undefined) {
      next.conversation_prefs.has_override = true;
      next.conversation_prefs.auto_handoff = Boolean(patch.auto_handoff);
      next.conversation_prefs.archive_old = Boolean(patch.auto_handoff);
    }
    if (patch.auto_diff_review !== undefined) {
      next.conversation_prefs.has_override = true;
      next.conversation_prefs.auto_diff_review = Boolean(patch.auto_diff_review);
      next.effective_auto_diff_review = Boolean(patch.auto_diff_review);
    }
    if (patch.warn_tokens !== undefined) {
      next.config.warn_tokens = patch.warn_tokens;
      if ((next.config.critical_tokens || 420000) < next.config.warn_tokens + GAP_K * 1000) {
        next.config.critical_tokens = Math.min(2000000, next.config.warn_tokens + GAP_K * 1000);
      }
    }
    if (patch.critical_tokens !== undefined) {
      next.config.critical_tokens = Math.max(patch.critical_tokens, (next.config.warn_tokens || 300000) + GAP_K * 1000);
    }
    recomputeLocalLevel(next);
    inst.data = next;
    renderPill(inst);
    if (activePortalInst === inst) renderCard(inst);

    inst.pendingPatch = {
      ...inst.pendingPatch,
      ...patch,
      conversation_id: targetCid,
      scope: 'conversation'
    };

    clearTimeout(inst.flushTimer);
    if (debounceMs <= 0) void flushPendingSettings(inst, { allowApply: true });
    else inst.flushTimer = setTimeout(() => { void flushPendingSettings(inst, { allowApply: true }); }, debounceMs);
  }

  $('tg-auto').addEventListener('click', () => {
    const inst = activePortalInst;
    if (!inst?.data?.conversation_id || inst.data.conversation_id !== inst.convId) {
      showToast('请先发第一条消息创建会话', inst?.pillHost);
      return;
    }
    const { autoOn } = readWindowPrefs(inst.data);
    const nextOn = !autoOn;
    queueSettingsPatch(inst, { auto_handoff: nextOn, archive_old: nextOn }, 0);
  });
  $('tg-review').addEventListener('click', () => {
    const inst = activePortalInst;
    if (!inst?.data?.conversation_id || inst.data.conversation_id !== inst.convId) {
      showToast('请先发第一条消息创建会话', inst?.pillHost);
      return;
    }
    const { reviewOn } = readWindowPrefs(inst.data);
    queueSettingsPatch(inst, { auto_diff_review: !reviewOn }, 0);
  });
  $('btn-manual-handoff').addEventListener('click', () => {
    void triggerManualHandoff(activePortalInst, { closeAfter: true, autoSubmit: true });
  });
  $('btn-manual-review').addEventListener('click', () => {
    void triggerManualReview(activePortalInst, { closeAfter: true, autoSubmit: true });
  });

  function clientXToK(clientX) {
    const rect = railEl.getBoundingClientRect();
    const maxK = sliderMaxK(activePortalInst);
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const rawK = MIN_K + ratio * (maxK - MIN_K);
    return Math.round(rawK / STEP_K) * STEP_K;
  }

  function hasActiveConvForSettings(inst) {
    return Boolean(inst && inst.convId && inst.data && inst.data.conversation_id === inst.convId);
  }

  function applyThumbDrag(which, clientX) {
    const inst = activePortalInst;
    if (!hasActiveConvForSettings(inst)) return;
    const maxK = sliderMaxK(inst);
    const curWarnK = Math.round((inst.data.config?.warn_tokens || 300000) / 1000);
    const curCritK = Math.round((inst.data.config?.critical_tokens || 420000) / 1000);
    const k = clientXToK(clientX);
    if (which === 'w') {
      const nextW = Math.max(MIN_K, Math.min(curCritK - GAP_K, k));
      if (nextW !== curWarnK) queueSettingsPatch(inst, { warn_tokens: nextW * 1000 }, 180);
    } else {
      const nextC = Math.min(maxK, Math.max(curWarnK + GAP_K, k));
      if (nextC !== curCritK) queueSettingsPatch(inst, { critical_tokens: nextC * 1000 }, 180);
    }
  }

  function cancelThumbDrag(pointerId = null) {
    if (!draggingThumb) return;
    thW.classList.remove('active');
    thC.classList.remove('active');
    const pid = pointerId !== null && pointerId !== undefined ? pointerId : dragPointerId;
    if (pid !== null && pid !== undefined) {
      try { railEl.releasePointerCapture?.(pid); } catch {}
    }
    draggingThumb = null;
    dragPointerId = null;
  }

  function startDrag(which, ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (!hasActiveConvForSettings(activePortalInst)) {
      showToast('请先发第一条消息创建会话', activePortalInst?.pillHost);
      return;
    }
    draggingThumb = which;
    dragPointerId = ev.pointerId ?? null;
    (which === 'w' ? thW : thC).classList.add('active');
    railEl.setPointerCapture?.(ev.pointerId);
    applyThumbDrag(which, ev.clientX);
  }

  thW.addEventListener('pointerdown', ev => startDrag('w', ev));
  thC.addEventListener('pointerdown', ev => startDrag('c', ev));
  railEl.addEventListener('pointerdown', ev => {
    if (ev.target === thW || ev.target === thC) return;
    if (!hasActiveConvForSettings(activePortalInst)) {
      showToast('请先发第一条消息创建会话', activePortalInst?.pillHost);
      return;
    }
    const k = clientXToK(ev.clientX);
    const curWarnK = Math.round((activePortalInst.data?.config?.warn_tokens || 300000) / 1000);
    const curCritK = Math.round((activePortalInst.data?.config?.critical_tokens || 420000) / 1000);
    const pick = Math.abs(k - curWarnK) <= Math.abs(k - curCritK) ? 'w' : 'c';
    startDrag(pick, ev);
  });
  railEl.addEventListener('pointermove', ev => {
    if (!draggingThumb) return;
    applyThumbDrag(draggingThumb, ev.clientX);
  });
  const endDrag = ev => cancelThumbDrag(ev?.pointerId ?? null);
  railEl.addEventListener('pointerup', endDrag);
  railEl.addEventListener('pointercancel', endDrag);

  $('w-val').addEventListener('wheel', ev => {
    ev.preventDefault();
    const inst = activePortalInst;
    if (!hasActiveConvForSettings(inst)) {
      showToast('请先发第一条消息创建会话', inst?.pillHost);
      return;
    }
    const curW = Math.round((inst.data?.config?.warn_tokens || 300000) / 1000);
    const curC = Math.round((inst.data?.config?.critical_tokens || 420000) / 1000);
    const nextW = Math.max(MIN_K, Math.min(curC - GAP_K, curW + (ev.deltaY < 0 ? STEP_K : -STEP_K)));
    if (nextW !== curW) queueSettingsPatch(inst, { warn_tokens: nextW * 1000 }, 180);
  }, { passive: false });
  $('c-val').addEventListener('wheel', ev => {
    ev.preventDefault();
    const inst = activePortalInst;
    if (!hasActiveConvForSettings(inst)) {
      showToast('请先发第一条消息创建会话', inst?.pillHost);
      return;
    }
    const maxK = sliderMaxK(inst);
    const curW = Math.round((inst.data?.config?.warn_tokens || 300000) / 1000);
    const curC = Math.round((inst.data?.config?.critical_tokens || 420000) / 1000);
    const nextC = Math.min(maxK, Math.max(curW + GAP_K, curC + (ev.deltaY < 0 ? STEP_K : -STEP_K)));
    if (nextC !== curC) queueSettingsPatch(inst, { critical_tokens: nextC * 1000 }, 180);
  }, { passive: false });

  function clientXToChartRatio(clientX) {
    const rect = chartSvgEl.getBoundingClientRect();
    const padLRatio = 32 / 274;
    const padRRatio = 6 / 274;
    const leftPx = rect.left + rect.width * padLRatio;
    const widthPx = Math.max(1, rect.width * (1 - padLRatio - padRRatio));
    return Math.max(0, Math.min(1, (clientX - leftPx) / widthPx));
  }

  chartBoxEl.addEventListener('mouseenter', () => {
    if (activePortalInst) void ensureFullHistoryLoaded(activePortalInst);
  });

  chartSvgEl.addEventListener('wheel', ev => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!activePortalInst) return;
    const ratio = clientXToChartRatio(ev.clientX);
    const factor = ev.deltaY < 0 ? 0.78 : 1.28;
    zoomChart(activePortalInst, factor, ratio);
  }, { passive: false });

  function onChartWindowMove(ev) {
    const inst = activePortalInst;
    const cs = inst?.chartState;
    if (!cs || !cs.dragging) return;
    const dx = ev.clientX - cs.dragStartX;
    if (Math.abs(dx) >= 3) {
      cs.dragMoved = true;
      chartPinned = true;
      cs.locked = true;
      clearTimeout(closeTimer);
    }
    if (cs.dragMoved) {
      const active = getActiveSeries(inst);
      const rect = chartSvgEl.getBoundingClientRect();
      const plotPx = Math.max(1, rect.width * ((274 - 38) / 274));
      const span = Math.max(1, cs.dragStartEnd - cs.dragStartStart);
      const shift = -(dx / plotPx) * span;
      cs.startIdx = cs.dragStartStart + shift;
      cs.endIdx = cs.dragStartEnd + shift;
      clampChartView(inst, active.length);
      if (cs.endIdx >= active.length - 1 && Math.round(cs.endIdx - cs.startIdx) === Math.min(active.length - 1, DEFAULT_VIEW_POINTS - 1)) {
        cs.locked = false;
      }
      if (cs.startIdx <= 2) void ensureFullHistoryLoaded(inst);
      const pts = cs.renderedPts;
      if (pts.length) {
        const ratio = clientXToChartRatio(ev.clientX);
        cs.hoverIdx = Math.max(0, Math.min(pts.length - 1, pts.length === 1 ? 0 : Math.round(ratio * (pts.length - 1))));
      }
      renderCurrentChart(inst);
    }
  }

  function endChartDrag() {
    for (const inst of getAllInstances()) {
      if (inst.chartState?.dragging) inst.chartState.dragging = false;
    }
    chartSvgEl.classList.remove('dragging');
    window.removeEventListener('pointermove', onChartWindowMove, true);
    window.removeEventListener('pointerup', endChartDrag, true);
    window.removeEventListener('pointercancel', endChartDrag, true);
  }

  chartSvgEl.addEventListener('pointerdown', ev => {
    if (ev.button !== 0 || !activePortalInst) return;
    const cs = activePortalInst.chartState;
    ev.preventDefault();
    ev.stopPropagation();
    void ensureFullHistoryLoaded(activePortalInst);
    cs.dragging = true;
    cs.dragStartX = ev.clientX;
    cs.dragStartStart = cs.startIdx;
    cs.dragStartEnd = cs.endIdx;
    cs.dragMoved = false;
    chartSvgEl.classList.add('dragging');
    window.addEventListener('pointermove', onChartWindowMove, true);
    window.addEventListener('pointerup', endChartDrag, true);
    window.addEventListener('pointercancel', endChartDrag, true);
  });

  chartSvgEl.addEventListener('pointermove', ev => {
    const inst = activePortalInst;
    const cs = inst?.chartState;
    if (!cs || cs.dragging) return;
    const pts = cs.renderedPts;
    if (!pts.length) return;
    const ratio = clientXToChartRatio(ev.clientX);
    const nextHover = pts.length === 1 ? 0 : Math.round(ratio * (pts.length - 1));
    if (nextHover !== cs.hoverIdx) {
      cs.hoverIdx = Math.max(0, Math.min(pts.length - 1, nextHover));
      renderCurrentChart(inst);
    }
  });

  chartSvgEl.addEventListener('pointerleave', () => {
    const inst = activePortalInst;
    const cs = inst?.chartState;
    if (!cs || cs.dragging) return;
    if (cs.hoverIdx !== null) {
      cs.hoverIdx = null;
      renderCurrentChart(inst);
    }
  });

  function cleanBtnText(btn) {
    return String(btn?.innerText || btn?.textContent || '').replace(/\s+/g, ' ').replace(/^[⌃⌄▾▴∨∧+\s]+|[⌃⌄▾▴∨∧\s]+$/g, '').trim();
  }

  function findComposerModeButton(scopeRoot) {
    const root = scopeRoot && scopeRoot.isConnected ? scopeRoot : document;
    const btns = Array.from(root.querySelectorAll('button, [role="button"]')).filter(el => {
      if (!el || el.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}, [class*="@container/titlebar"]`)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 14 && r.height < 52 && r.bottom > window.innerHeight * 0.55;
    });
    const modeCandidates = btns.filter(b => MODE_BTN_RE.test(cleanBtnText(b)));
    if (!modeCandidates.length) return null;
    const modelBtns = btns.filter(b => MODEL_BTN_RE.test(cleanBtnText(b)));
    for (const mb of modeCandidates) {
      const mr = mb.getBoundingClientRect();
      if (modelBtns.some(m => Math.abs(m.getBoundingClientRect().top - mr.top) < 26)) return mb;
    }
    modeCandidates.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    return modeCandidates[0];
  }

  function mountPillIntoComposer(inst) {
    if (disposed || !inst || inst.disposed) return;
    if (!portalHost.isConnected && document.body) document.body.appendChild(portalHost);
    const modeBtn = findComposerModeButton(inst.scopeRoot);
    if (modeBtn && modeBtn.parentElement) {
      let anchor = modeBtn;
      while (anchor.parentElement && anchor.parentElement !== document.body && anchor.parentElement !== inst.scopeRoot) {
        const p = anchor.parentElement;
        const sibs = Array.from(p.children).filter(ch => ch !== inst.pillHost && ch.getAttribute?.(PILL_ATTR) !== '1');
        if (sibs.length >= 2) break;
        anchor = p;
      }
      const container = anchor.parentElement;
      if (container && (inst.pillHost.parentElement !== container || inst.pillHost.nextSibling !== anchor)) {
        inst.pillHost.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0;margin-right:4px;position:relative;z-index:20;';
        container.insertBefore(inst.pillHost, anchor);
      }
      return;
    }
    if (inst.scopeRoot === document.body && !inst.pillHost.isConnected && document.body) {
      inst.pillHost.style.cssText = 'position:fixed;right:18px;bottom:16px;z-index:2147482900;display:inline-flex;align-items:center;';
      document.body.appendChild(inst.pillHost);
    }
  }

  function refreshPrimaryPillId() {
    const all = getAllInstances();
    const primary = (activePortalInst && !activePortalInst.disposed && all.includes(activePortalInst))
      ? activePortalInst
      : all[0];
    for (const inst of all) {
      if (inst === primary) inst.pillHost.id = PILL_HOST_ID;
      else if (inst.pillHost.id === PILL_HOST_ID) inst.pillHost.removeAttribute('id');
    }
  }

  function createViewInstance(scopeRoot, convId = '') {
    const pillHost = document.createElement('div');
    pillHost.setAttribute(PILL_ATTR, '1');
    pillHost.style.cssText = 'display:inline-flex;align-items:center;flex-shrink:0;margin-right:4px;position:relative;z-index:20;';
    ['mousedown', 'click'].forEach(ev => pillHost.addEventListener(ev, e => e.stopPropagation()));
    const pillShadow = pillHost.attachShadow({ mode: 'open' });
    pillShadow.innerHTML = PILL_STYLE_HTML;

    const inst = {
      scopeRoot,
      convId: String(convId || ''),
      convKey: String(convId || '') || '__new__',
      pillHost,
      pillShadow,
      pillBtn: pillShadow.getElementById('pill-btn'),
      pillDot: pillShadow.getElementById('pill-dot'),
      pillTxt: pillShadow.getElementById('pill-txt'),
      pillAuto: pillShadow.getElementById('pill-auto'),
      data: null,
      lastBreakdownByConv: { id: String(convId || '') || null, breakdown: null },
      abortCtrl: null,
      pollTimer: null,
      inFlight: false,
      flushTimer: null,
      pendingPatch: {},
      settingsSeq: 0,
      optimisticUntilMs: 0,
      chartState: createChartState(convId),
      disposed: false
    };

    inst.pillBtn.addEventListener('mouseenter', () => openCardFor(inst));
    inst.pillBtn.addEventListener('mouseleave', scheduleCloseCard);
    inst.pillBtn.addEventListener('click', async e => {
      e.preventDefault();
      e.stopPropagation();
      activePortalInst = inst;
      await triggerManualHandoff(inst, { closeAfter: false, autoSubmit: false });
    });

    return inst;
  }

  function resetInstanceForConversation(inst, nextConvId) {
    if (!inst || inst.disposed) return;
    void flushPendingSettings(inst, { allowApply: false });
    const nextCid = String(nextConvId || '');
    inst.convId = nextCid;
    inst.convKey = nextCid || '__new__';
    try { inst.abortCtrl?.abort(); } catch {}
    inst.abortCtrl = null;
    inst.inFlight = false;
    try { inst.chartState?.historyAbortCtrl?.abort(); } catch {}
    clearTimeout(inst.pollTimer);
    inst.pollTimer = null;
    inst.optimisticUntilMs = 0;
    inst.lastBreakdownByConv = { id: nextCid || null, breakdown: null };
    inst.data = null;
    inst.chartState = createChartState(nextCid);
    if (activePortalInst === inst) {
      chartPinned = false;
      cancelThumbDrag();
      endChartDrag();
    }
    renderPill(inst);
    if (activePortalInst === inst && cardEl.classList.contains('open')) {
      renderCard(inst);
    }
  }

  function disposeInstance(inst) {
    if (!inst || inst.disposed) return;
    void flushPendingSettings(inst, { allowApply: false });
    inst.disposed = true;
    try { inst.abortCtrl?.abort(); } catch {}
    inst.abortCtrl = null;
    inst.inFlight = false;
    try { inst.chartState?.historyAbortCtrl?.abort(); } catch {}
    clearTimeout(inst.pollTimer);
    inst.pollTimer = null;
    if (activePortalInst === inst) {
      cancelThumbDrag();
      endChartDrag();
      closeCardNow();
      activePortalInst = null;
    }
    inst.pillHost.remove();
  }

  function scheduleNextPoll(inst, delayMs = POLL_INTERVAL_MS) {
    clearTimeout(inst.pollTimer);
    if (disposed || inst.disposed || document.hidden) return;
    inst.pollTimer = setTimeout(() => {
      void pollInstance(inst, false);
    }, delayMs);
  }

  async function pollInstance(inst, immediate = false) {
    if (disposed || !inst || inst.disposed) return;
    clearTimeout(inst.pollTimer);
    inst.pollTimer = null;

    if (document.hidden && !immediate) {
      return;
    }

    if (inst.inFlight) {
      if (!immediate) return;
      try { inst.abortCtrl?.abort(); } catch {}
      inst.abortCtrl = null;
      inst.inFlight = false;
    }

    const reqCid = inst.convId;
    const ac = new AbortController();
    inst.abortCtrl = ac;
    inst.inFlight = true;

    try {
      const q = reqCid
        ? `?conversationId=${encodeURIComponent(reqCid)}&strict=1&lite=1`
        : '?strict=1&lite=1';
      const data = await apiGet(`/api/context${q}`, ac.signal);
      if (disposed || inst.disposed || inst.abortCtrl !== ac || inst.convId !== reqCid) return;
      if (reqCid && data?.conversation_id && data.conversation_id !== reqCid) return;
      applyPollData(inst, data, { fromPoll: true });
    } catch {} finally {
      if (inst.abortCtrl === ac) {
        inst.abortCtrl = null;
        inst.inFlight = false;
        scheduleNextPoll(inst, POLL_INTERVAL_MS);
      }
    }
  }

  function syncInstances() {
    if (disposed) return;
    if (!portalHost.isConnected && document.body) document.body.appendChild(portalHost);

    const views = findVisibleConversationViews();
    if (views.length > 0) {
      if (fallbackInstance) {
        disposeInstance(fallbackInstance);
        fallbackInstance = null;
      }
      const viewSet = new Set(views);
      for (const [el, inst] of instances.entries()) {
        if (!viewSet.has(el)) {
          instances.delete(el);
          disposeInstance(inst);
        }
      }
      for (const viewEl of views) {
        const cid = String(viewEl.getAttribute('data-cascade-id') || '').trim();
        let inst = instances.get(viewEl);
        if (!inst) {
          inst = createViewInstance(viewEl, cid);
          instances.set(viewEl, inst);
          syncTheme();
          mountPillIntoComposer(inst);
          void pollInstance(inst, true);
        } else {
          if (inst.convId !== cid) {
            resetInstanceForConversation(inst, cid);
            void pollInstance(inst, true);
          }
          mountPillIntoComposer(inst);
        }
      }
    } else {
      for (const [el, inst] of instances.entries()) {
        instances.delete(el);
        disposeInstance(inst);
      }
      const cid = extractRouteConvId();
      if (!fallbackInstance) {
        fallbackInstance = createViewInstance(document.body, cid);
        syncTheme();
        mountPillIntoComposer(fallbackInstance);
        void pollInstance(fallbackInstance, true);
      } else {
        if (fallbackInstance.convId !== cid) {
          resetInstanceForConversation(fallbackInstance, cid);
          void pollInstance(fallbackInstance, true);
        }
        mountPillIntoComposer(fallbackInstance);
      }
    }

    refreshPrimaryPillId();
    if (activePortalInst && !getAllInstances().includes(activePortalInst)) {
      activePortalInst = null;
      closeCardNow();
    }
  }

  function scheduleSyncInstances(delayMs = 80) {
    if (disposed) return;
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      syncInstances();
    }, delayMs);
  }

  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  const wrappedPushState = typeof origPushState === 'function'
    ? function (...args) {
        const ret = origPushState.apply(this, args);
        scheduleSyncInstances(20);
        return ret;
      }
    : null;
  const wrappedReplaceState = typeof origReplaceState === 'function'
    ? function (...args) {
        const ret = origReplaceState.apply(this, args);
        scheduleSyncInstances(20);
        return ret;
      }
    : null;
  if (wrappedPushState) history.pushState = wrappedPushState;
  if (wrappedReplaceState) history.replaceState = wrappedReplaceState;

  function isOwnOverlayNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.id === PORTAL_HOST_ID || node.id === PILL_HOST_ID || node.getAttribute?.(PILL_ATTR) === '1';
  }

  const domObserver = typeof MutationObserver === 'function'
    ? new MutationObserver(muts => {
        if (disposed) return;
        for (const m of muts) {
          if (isOwnOverlayNode(m.target)) continue;
          if (m.type === 'attributes') {
            scheduleSyncInstances(80);
            return;
          }
          if (m.addedNodes?.length || m.removedNodes?.length) {
            let onlyOwn = true;
            for (const n of m.addedNodes || []) { if (!isOwnOverlayNode(n)) { onlyOwn = false; break; } }
            if (onlyOwn) {
              for (const n of m.removedNodes || []) { if (!isOwnOverlayNode(n)) { onlyOwn = false; break; } }
            }
            if (!onlyOwn) {
              scheduleSyncInstances(120);
              return;
            }
          }
        }
      })
    : null;

  if (domObserver && document.body) {
    domObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-cascade-id', 'hidden']
    });
  }

  function onVisibilityChange() {
    if (disposed || document.hidden) return;
    syncTheme();
    syncInstances();
    for (const inst of getAllInstances()) {
      if (!inst.inFlight) void pollInstance(inst, true);
    }
  }

  const onPopState = () => scheduleSyncInstances(20);

  syncInstances();
  anchorTimer = setInterval(() => {
    if (!document.hidden) syncInstances();
  }, 1000);
  window.addEventListener('popstate', onPopState);
  document.addEventListener('visibilitychange', onVisibilityChange);

  window.__agContextMonitorOverlay = {
    version: cfg.version || '5',
    isAlive: () => !disposed && (portalHost.isConnected || getAllInstances().some(i => i.pillHost.isConnected)),
    updateBridge: (port, token) => { cfg.port = port; cfg.token = token; },
    dispose: () => {
      disposed = true;
      clearInterval(anchorTimer);
      clearTimeout(syncDebounceTimer);
      clearTimeout(closeTimer);
      clearTimeout(toastTimer);
      domObserver?.disconnect?.();
      if (wrappedPushState && history.pushState === wrappedPushState) history.pushState = origPushState;
      if (wrappedReplaceState && history.replaceState === wrappedReplaceState) history.replaceState = origReplaceState;
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      cancelThumbDrag();
      endChartDrag();
      for (const inst of Array.from(instances.values())) disposeInstance(inst);
      instances.clear();
      if (fallbackInstance) {
        disposeInstance(fallbackInstance);
        fallbackInstance = null;
      }
      activePortalInst = null;
      portalHost.remove();
      delete window.__agContextMonitorOverlay;
    }
  };
})();
