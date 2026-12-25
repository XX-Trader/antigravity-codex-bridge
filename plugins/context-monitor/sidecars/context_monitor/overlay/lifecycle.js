  const INLINE_PILL_STYLE = 'display:inline-flex;align-items:center;flex-shrink:0;margin-right:4px;position:relative;z-index:20;';

  function cleanBtnText(btn) {
    return String(btn?.innerText || btn?.textContent || '').replace(/\s+/g, ' ').replace(/^[⌃⌄▾▴∨∧+\s]+|[⌃⌄▾▴∨∧\s]+$/g, '').trim();
  }

  function isOwnOverlayEl(el) {
    return Boolean(el?.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}, [class*="@container/titlebar"]`));
  }

  function isVisibleComposerControl(el, { minW = 14, minH = 14, maxH = 64 } = {}) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    return r.width >= minW && r.height >= minH && r.height < maxH;
  }

  function findComposerModeButton(scopeRoot) {
    const root = scopeRoot && scopeRoot.isConnected ? scopeRoot : document;

    // Tier 1: 语言无关且窄屏折叠免疫，优先定位权限选择器触发按钮
    const exactTriggers = Array.from(root.querySelectorAll('[data-testid="permissions-selector-trigger"]')).filter(el =>
      !isOwnOverlayEl(el) && isVisibleComposerControl(el)
    );
    if (exactTriggers.length) {
      exactTriggers.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      return exactTriggers[0];
    }

    // Tier 2: 语义 aria-label 与多语言文本回退
    const inputBox = Array.from(root.querySelectorAll('[data-testid="agent-input-box"], .agy-composer-footer')).filter(el =>
      !isOwnOverlayEl(el) && isVisibleComposerControl(el, { minW: 80, minH: 20, maxH: Math.max(600, window.innerHeight || 800) })
    ).sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0];

    const searchRoot = inputBox || root;
    const btns = Array.from(searchRoot.querySelectorAll('button, [role="button"]')).filter(el => {
      if (!el || isOwnOverlayEl(el)) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 20 && r.height > 14 && r.height < 52)) return false;
      return inputBox ? true : (r.bottom > window.innerHeight * 0.55);
    });

    const ariaCandidates = btns.filter(b => PERM_ARIA_RE.test(String(b.getAttribute('aria-label') || '')));
    const textCandidates = btns.filter(b => MODE_BTN_RE.test(cleanBtnText(b)));
    if (!ariaCandidates.length && !textCandidates.length) return null;

    const modelBtns = btns.filter(b =>
      b.getAttribute('data-testid') === 'model-selector-trigger' || MODEL_BTN_RE.test(cleanBtnText(b))
    );
    const sameRowMatch = cands => {
      for (const mb of cands) {
        const mr = mb.getBoundingClientRect();
        if (modelBtns.some(m => Math.abs(m.getBoundingClientRect().top - mr.top) < 26)) return mb;
      }
      return null;
    };
    const byBottomDesc = cands => cands.slice().sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom)[0] || null;

    return sameRowMatch(ariaCandidates) || sameRowMatch(textCandidates) || byBottomDesc(ariaCandidates) || byBottomDesc(textCandidates);
  }

  function findComposerFooterTarget(scopeRoot, pillHost) {
    const root = scopeRoot && scopeRoot.isConnected ? scopeRoot : document;
    const isVisibleFooter = el => !isOwnOverlayEl(el) && isVisibleComposerControl(el, { minW: 80, minH: 18, maxH: 120 });
    let visibleFooters = Array.from(root.querySelectorAll('[data-testid="agent-input-box"] .agy-composer-footer')).filter(isVisibleFooter);
    if (!visibleFooters.length) {
      visibleFooters = Array.from(root.querySelectorAll('.agy-composer-footer')).filter(isVisibleFooter);
    }
    if (!visibleFooters.length) return null;
    visibleFooters.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    const footer = visibleFooters[0];

    const isNonOwnVisible = ch => {
      if (!ch || ch === pillHost || ch.getAttribute?.(PILL_ATTR) === '1' || isOwnOverlayEl(ch)) return false;
      const r = ch.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const directChildren = Array.from(footer.children).filter(isNonOwnVisible);
    if (!directChildren.length) return null;
    if (directChildren.length >= 2) {
      const lastGroup = directChildren[directChildren.length - 1];
      if (lastGroup.tagName === 'DIV' && lastGroup.children.length > 0) {
        const groupChildren = Array.from(lastGroup.children).filter(ch =>
          ch !== pillHost && ch.getAttribute?.(PILL_ATTR) !== '1' && !isOwnOverlayEl(ch)
        );
        if (groupChildren.length > 0) {
          return { container: lastGroup, anchor: groupChildren[0] };
        }
      }
    }
    return { container: footer, anchor: directChildren[directChildren.length - 1] };
  }

  function mountPillIntoComposer(inst) {
    if (disposed || !inst || inst.disposed) return;
    if (!portalHost.isConnected && document.body) document.body.appendChild(portalHost);
    const modeBtn = findComposerModeButton(inst.scopeRoot);
    if (modeBtn && modeBtn.parentElement) {
      inst.missingComposerCount = 0;
      inst.missingComposerSinceMs = 0;
      let anchor = modeBtn;
      while (anchor.parentElement && anchor.parentElement !== document.body && anchor.parentElement !== inst.scopeRoot) {
        const p = anchor.parentElement;
        const sibs = Array.from(p.children).filter(ch => ch !== inst.pillHost && ch.getAttribute?.(PILL_ATTR) !== '1');
        if (sibs.length >= 2 || p.classList?.contains('agy-composer-footer')) break;
        anchor = p;
      }
      const container = anchor.parentElement;
      if (container && (inst.pillHost.parentElement !== container || inst.pillHost.nextSibling !== anchor || inst.pillHost.style.position !== 'relative')) {
        inst.pillHost.style.cssText = INLINE_PILL_STYLE;
        container.insertBefore(inst.pillHost, anchor);
      }
      return;
    }

    // Tier 3: .agy-composer-footer 结构回退
    const footerTarget = findComposerFooterTarget(inst.scopeRoot, inst.pillHost);
    if (footerTarget && footerTarget.container && footerTarget.anchor) {
      inst.missingComposerCount = 0;
      inst.missingComposerSinceMs = 0;
      const { container, anchor } = footerTarget;
      if (inst.pillHost.parentElement !== container || inst.pillHost.nextSibling !== anchor || inst.pillHost.style.position !== 'relative') {
        inst.pillHost.style.cssText = INLINE_PILL_STYLE;
        container.insertBefore(inst.pillHost, anchor);
      }
      return;
    }

    // Tier 4: 兜底悬浮显示
    if (inst.scopeRoot === document.body && document.body) {
      inst.missingComposerCount = 0;
      inst.missingComposerSinceMs = 0;
      const fixedCss = 'position:fixed;right:18px;bottom:16px;z-index:2147482900;display:inline-flex;align-items:center;';
      if (!inst.pillHost.isConnected || inst.pillHost.parentElement !== document.body || inst.pillHost.style.position !== 'fixed') {
        inst.pillHost.style.cssText = fixedCss;
        document.body.appendChild(inst.pillHost);
      }
      return;
    }

    const nowMs = Date.now();
    if (!inst.missingComposerSinceMs) inst.missingComposerSinceMs = nowMs;
    inst.missingComposerCount = (inst.missingComposerCount || 0) + 1;
    if (
      inst.missingComposerCount >= 3 &&
      (nowMs - inst.missingComposerSinceMs) >= 2000 &&
      isVisibleScopeRoot(inst.scopeRoot) &&
      document.body
    ) {
      const vr = inst.scopeRoot.getBoundingClientRect();
      const nextRight = `${Math.max(12, Math.round(window.innerWidth - vr.right + 16))}px`;
      const nextBottom = `${Math.max(12, Math.round(window.innerHeight - vr.bottom + 14))}px`;
      const fixedCss = `position:fixed;right:${nextRight};bottom:${nextBottom};z-index:2147482900;display:inline-flex;align-items:center;`;
      if (
        inst.pillHost.parentElement !== document.body ||
        inst.pillHost.style.position !== 'fixed' ||
        inst.pillHost.style.right !== nextRight ||
        inst.pillHost.style.bottom !== nextBottom
      ) {
        inst.pillHost.style.cssText = fixedCss;
        if (inst.pillHost.parentElement !== document.body) document.body.appendChild(inst.pillHost);
      }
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
      saveQueue: Promise.resolve(),
      optimisticUntilMs: 0,
      editScope: 'auto',
      chartState: createChartState(convId),
      missingComposerCount: 0,
      missingComposerSinceMs: 0,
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
    inst.editScope = 'auto';
    inst.lastBreakdownByConv = { id: nextCid || null, breakdown: null };
    inst.data = null;
    inst.chartState = createChartState(nextCid);
    inst.missingComposerCount = 0;
    inst.missingComposerSinceMs = 0;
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
    updateBridge: (port, token, targetId) => {
      cfg.port = port;
      cfg.token = token;
      if (targetId !== undefined) cfg.targetId = targetId;
    },
    hasConversationView,
    focusAndFillChat,
    inspectChatSubmitState,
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
