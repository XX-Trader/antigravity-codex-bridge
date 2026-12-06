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

      .head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 8px; }
      .conv-title { font-weight: 700; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; min-width: 0; }
      .scope-btn {
        display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0;
        height: 19px; padding: 0 7px; border-radius: 999px;
        font-size: 10px; font-weight: 700; cursor: pointer; white-space: nowrap;
        border: 1px solid rgba(255,255,255,0.16);
        background: rgba(255,255,255,0.06); color: rgba(226,232,240,0.88);
        transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.1s ease;
      }
      :host([data-theme="light"]) .scope-btn {
        background: rgba(15,23,42,0.05); border-color: rgba(15,23,42,0.14); color: rgba(23,26,31,0.82);
      }
      .scope-btn:hover { background: rgba(255,255,255,0.12); border-color: rgba(148,163,184,0.45); }
      :host([data-theme="light"]) .scope-btn:hover { background: rgba(15,23,42,0.09); border-color: rgba(15,23,42,0.28); }
      .scope-btn:active { transform: scale(0.95); }
      .scope-btn.global {
        border-color: rgba(250,204,21,0.62); background: rgba(234,179,8,0.18); color: #fde047;
      }
      :host([data-theme="light"]) .scope-btn.global {
        border-color: rgba(202,138,4,0.55); background: rgba(234,179,8,0.16); color: #a16207;
      }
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
        <button id="scope-btn" class="scope-btn" type="button" title="点击切换调节范围：本窗独立配置 / 全局默认配置">本窗</button>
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
