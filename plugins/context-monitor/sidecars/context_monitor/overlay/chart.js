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
    const autoOn = p.auto_handoff_override
      ? Boolean(p.auto_handoff)
      : (data?.effective_auto_handoff !== undefined
        ? Boolean(data.effective_auto_handoff)
        : Boolean(data?.config?.stop_auto_handoff === true));
    const reviewOn = typeof p.auto_diff_review === 'boolean'
      ? p.auto_diff_review
      : (data?.effective_auto_diff_review !== undefined
        ? Boolean(data.effective_auto_diff_review)
        : ((data?.diff_review?.mode || 'auto') === 'auto'));
    return { autoOn, reviewOn };
  }

  function readGlobalDefaults(data) {
    const g = data?.global_defaults || {};
    const c = data?.config || {};
    const autoOn = typeof g.auto_handoff === 'boolean'
      ? g.auto_handoff
      : Boolean(c.stop_auto_handoff === true);
    const reviewOn = typeof g.auto_diff_review === 'boolean'
      ? g.auto_diff_review
      : ((data?.diff_review?.mode || 'auto') === 'auto');
    const warnTokens = Number.isFinite(g.warn_tokens) ? g.warn_tokens : (c.warn_tokens || 300000);
    const critTokens = Number.isFinite(g.critical_tokens) ? g.critical_tokens : (c.critical_tokens || 420000);
    return { autoOn, reviewOn, warnTokens, critTokens };
  }

  function sliderMaxK(inst = activePortalInst, critOverride = null) {
    const critVal = Number.isFinite(critOverride) ? critOverride : (inst?.data?.config?.critical_tokens || 420000);
    const critK = Math.round(critVal / 1000);
    return Math.min(2000, Math.max(1000, Math.ceil(critK / 100) * 100));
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
