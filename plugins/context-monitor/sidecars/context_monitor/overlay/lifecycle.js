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
      saveQueue: Promise.resolve(),
      optimisticUntilMs: 0,
      editScope: 'auto',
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
    inst.editScope = 'auto';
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
