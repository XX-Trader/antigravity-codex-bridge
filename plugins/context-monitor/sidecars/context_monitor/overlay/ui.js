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

