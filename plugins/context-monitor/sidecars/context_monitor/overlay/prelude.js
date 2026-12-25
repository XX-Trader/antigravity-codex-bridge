
  const PILL_HOST_ID = 'ag-ctx-mon-pill-host';
  const PILL_ATTR = 'data-ag-ctx-pill';
  const PORTAL_HOST_ID = 'ag-ctx-mon-portal-host';
  const MODE_BTN_RE = /^(?:turbo|auto|plan|planning|fast|ask|manual|safe|review|confirm|act|normal|supervised|autonomous|always\s*allow|default|full\s*access|yolo|自动|规划|快速|极速|默认|询问|手动|安全|审批|审查|完全访问|自主|严格|只读)(?:\s*(?:mode|模式))?$/i;
  const PERM_ARIA_RE = /(?:permission|权限预设|权限模式)/i;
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
