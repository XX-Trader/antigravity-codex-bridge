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
    if (activePortalInst) {
      if (activePortalInst.pendingPatch && Object.keys(activePortalInst.pendingPatch).length > 0) {
        void flushPendingSettings(activePortalInst, { allowApply: true });
      }
      activePortalInst.editScope = 'auto';
    }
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
    const filterValid = (root, requireBottom = true) => Array.from((root || document).querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
      .filter(el => {
        if (!el || el.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}`)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 120 && r.height > 16 && (!requireBottom || r.bottom > window.innerHeight * 0.35);
      })
      .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);

    const searchRoot = (scopeRoot && scopeRoot !== document.body && scopeRoot.isConnected) ? scopeRoot : document;
    const inputBoxes = Array.from(searchRoot.querySelectorAll('[data-testid="agent-input-box"]')).filter(box => {
      if (box.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}`)) return false;
      const r = box.getBoundingClientRect();
      return r.width > 120 && r.height > 20;
    }).sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
    for (const box of inputBoxes) {
      const inBox = filterValid(box, false);
      if (inBox[0]) return inBox[0];
    }

    if (scopeRoot && scopeRoot !== document.body && scopeRoot.isConnected) {
      const scoped = filterValid(scopeRoot, true);
      return scoped[0] || null;
    }
    const globalCands = filterValid(document, true);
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

  function findSendButtonDetailed(editorEl) {
    const edRect = editorEl?.getBoundingClientRect?.();
    if (!edRect || edRect.width <= 0 || edRect.height <= 0) return { btn: null, matchKind: 'none' };
    const isEnabledBtn = btn => {
      if (!btn || btn.tagName !== 'BUTTON') return false;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.getAttribute('aria-hidden') === 'true') return false;
      if (btn.closest?.(`#${PILL_HOST_ID}, [${PILL_ATTR}="1"], #${PORTAL_HOST_ID}`)) return false;
      const r = btn.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (r.bottom < edRect.top - 40 || r.top > edRect.bottom + 90) return false;
      return true;
    };
    const isExcludedBtn = btn => {
      if (btn.classList?.contains('agy-stop-button')) return true;
      const hasPopup = String(btn.getAttribute('aria-haspopup') || '').trim().toLowerCase();
      if (hasPopup && hasPopup !== 'false') return true;
      const ariaExpanded = String(btn.getAttribute('aria-expanded') || '').trim().toLowerCase();
      if (ariaExpanded && ariaExpanded !== 'false') return true;
      const aria = String(btn.getAttribute('aria-label') || '').toLowerCase();
      const title = String(btn.getAttribute('title') || '').toLowerCase();
      const tid = String(btn.getAttribute('data-testid') || '').toLowerCase();
      const txt = String(btn.textContent || '').trim().toLowerCase();
      const combined = `${aria} ${title} ${tid} ${txt}`;
      return /(?:voice|record|mic|attach|add[-_\s]*context|model|turbo|permission|stop|cancel|abort|delete|remove|close|pause|interrupt|halt|image|photo|upload|file|expand|menu|more|setting|停止|取消|终止|语音|录音|备忘录|上下文|模型|权限|预设|极速|关闭|暂停|中断|上传|图片|文件|更多|设置)/.test(combined);
    };
    const matchExactAntigravitySend = btn => {
      if (isExcludedBtn(btn)) return false;
      const tid = String(btn.getAttribute('data-testid') || '').toLowerCase();
      if (tid === 'send-button') return true;
      if (btn.classList?.contains('agy-send-button')) return true;
      return false;
    };
    const matchSendAttr = btn => {
      if (isExcludedBtn(btn)) return false;
      const aria = String(btn.getAttribute('aria-label') || '').toLowerCase();
      const title = String(btn.getAttribute('title') || '').toLowerCase();
      const tid = String(btn.getAttribute('data-testid') || '').toLowerCase();
      const txt = String(btn.textContent || '').trim().toLowerCase();
      const combined = `${aria} ${title} ${tid} ${txt}`;
      if (btn.getAttribute('type') === 'submit') return true;
      if (/(?:send|submit|queue|发送|提交)/.test(combined)) return true;
      return false;
    };
    let cur = editorEl?.parentElement || null;
    let fallbackRightmost = null;
    for (let depth = 0; depth < 6 && cur; depth += 1) {
      const cr = cur.getBoundingClientRect?.();
      if (cr && cr.height > window.innerHeight * 0.55) break;
      const btns = Array.from(cur.querySelectorAll('button')).filter(isEnabledBtn);
      const agyExact = btns.find(matchExactAntigravitySend);
      if (agyExact) return { btn: agyExact, matchKind: 'exact' };
      const exact = btns.find(matchSendAttr);
      if (exact) return { btn: exact, matchKind: 'semantic' };
      if (!fallbackRightmost && btns.length > 0) {
        const iconCands = btns.filter(btn => {
          if (isExcludedBtn(btn)) return false;
          const r = btn.getBoundingClientRect();
          return r.right >= edRect.right - 64 && r.width >= 18 && r.width <= 64 && r.height >= 18 && r.height <= 48 && r.top >= edRect.top - 16 && r.bottom <= edRect.bottom + 84;
        }).sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right);
        if (iconCands[0]) fallbackRightmost = iconCands[0];
      }
      cur = cur.parentElement;
    }
    return fallbackRightmost ? { btn: fallbackRightmost, matchKind: 'fallback' } : { btn: null, matchKind: 'none' };
  }

  function findSendButton(editorEl) {
    return findSendButtonDetailed(editorEl).btn;
  }

  function hasLiveCancelButton(editorEl) {
    const edRect = editorEl?.getBoundingClientRect?.();
    if (!edRect || edRect.width <= 0 || edRect.height <= 0) return false;
    let cur = editorEl?.parentElement || null;
    for (let depth = 0; depth < 6 && cur; depth += 1) {
      const cr = cur.getBoundingClientRect?.();
      if (cr && cr.height > window.innerHeight * 0.55) break;
      const cancelBtn = cur.querySelector('button[data-testid="input-cancel-button"], button.agy-stop-button');
      if (cancelBtn) {
        const r = cancelBtn.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.bottom >= edRect.top - 40 && r.top <= edRect.bottom + 90) return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  let pendingSubmitScopeRoot = null;
  let pendingSubmitScopeExpireAt = 0;
  let manualActionInFlight = false;

  function isVisibleScopeRoot(el) {
    if (!el || !el.isConnected) return false;
    if (el === document.body) return true;
    if (el.hasAttribute?.('hidden')) return false;
    const r = el.getBoundingClientRect?.();
    return Boolean(r && r.width > 0 && r.height > 0);
  }

  function findScopeRootForConv(convId = '') {
    const cid = String(convId || '').trim();
    if (cid) {
      for (const inst of getAllInstances()) {
        if (inst.convId === cid && isVisibleScopeRoot(inst.scopeRoot)) return inst.scopeRoot;
      }
      const views = Array.from(document.querySelectorAll('[data-testid="conversation-view"][data-cascade-id]'));
      const matched = views.find(el => String(el.getAttribute('data-cascade-id') || '').trim() === cid && isVisibleScopeRoot(el));
      if (matched) return matched;
      if (extractRouteConvId() === cid) return document.body;
      return null;
    }
    if (pendingSubmitScopeRoot && Date.now() < pendingSubmitScopeExpireAt && isVisibleScopeRoot(pendingSubmitScopeRoot)) {
      return pendingSubmitScopeRoot;
    }
    if (isVisibleScopeRoot(activePortalInst?.scopeRoot)) return activePortalInst.scopeRoot;
    for (const inst of getAllInstances()) {
      if (isVisibleScopeRoot(inst.scopeRoot)) return inst.scopeRoot;
    }
    return getAllInstances()[0]?.scopeRoot || null;
  }

  function hasConversationView(convId = '') {
    const cid = String(convId || '').trim();
    if (!cid) return false;
    return Boolean(findScopeRootForConv(cid));
  }

  function getEditorTextLen(editorEl) {
    if (!editorEl) return 0;
    const raw = editorEl.tagName === 'TEXTAREA' || editorEl.tagName === 'INPUT'
      ? String(editorEl.value || '')
      : String(editorEl.innerText ?? editorEl.textContent ?? '');
    return raw.replace(/[\u200B\uFEFF]/g, '').trim().length;
  }

  function inspectChatSubmitState(convId = '', shouldFocus = false) {
    const cid = String(convId || '').trim();
    const scopeRoot = findScopeRootForConv(cid);
    if (cid && !scopeRoot) return { hasEditor: false, focused: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
    const editorEl = findChatInputElement(scopeRoot);
    if (!editorEl) return { hasEditor: false, focused: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
    if (shouldFocus) {
      try { editorEl.focus(); } catch {}
    }
    const focused = Boolean(document.activeElement === editorEl || editorEl.contains(document.activeElement));
    const len = getEditorTextLen(editorEl);
    const { btn, matchKind } = len > 0 ? findSendButtonDetailed(editorEl) : { btn: null, matchKind: 'none' };
    let sendBtnRect = null;
    let exactSendBtn = false;
    let semanticSendBtn = false;
    if (btn) {
      const r = btn.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        sendBtnRect = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        exactSendBtn = matchKind === 'exact';
        semanticSendBtn = matchKind === 'exact' || matchKind === 'semantic';
      }
    }
    const hasCancelBtn = hasLiveCancelButton(editorEl);
    return { hasEditor: true, focused, len, sendBtnRect, exactSendBtn, semanticSendBtn, hasCancelBtn };
  }

  function focusAndFillChat(convId = '', text = '') {
    const cid = String(convId || '').trim();
    const scopeRoot = findScopeRootForConv(cid);
    if (cid && !scopeRoot) return { hasEditor: false, focused: false, filled: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
    const editorEl = findChatInputElement(scopeRoot);
    if (!editorEl) return { hasEditor: false, focused: false, filled: false, len: 0, sendBtnRect: null, exactSendBtn: false, semanticSendBtn: false, hasCancelBtn: false };
    let focused = false;
    try {
      editorEl.focus();
      focused = document.activeElement === editorEl || editorEl.contains(document.activeElement);
    } catch {}
    const filled = text ? fillChatInput(text, scopeRoot) : false;
    const state = inspectChatSubmitState(cid, false);
    return {
      hasEditor: true,
      focused: state.focused || focused,
      filled,
      len: state.len,
      sendBtnRect: state.sendBtnRect,
      exactSendBtn: state.exactSendBtn,
      semanticSendBtn: state.semanticSendBtn,
      hasCancelBtn: state.hasCancelBtn
    };
  }

  async function waitForEditorReady(editorEl, timeoutMs = 420) {
    const deadline = Date.now() + timeoutMs;
    let len = getEditorTextLen(editorEl);
    while (len === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
      len = getEditorTextLen(editorEl);
    }
    if (len > 0) {
      // Give React/Lexical a brief window to mount the live Send button after text commits.
      const btnDeadline = Date.now() + 160;
      while (!findSendButton(editorEl) && Date.now() < btnDeadline) {
        await new Promise(r => setTimeout(r, 25));
      }
    }
    return len;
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

  async function submitChatInput(editorEl, targetInst = null) {
    if (!editorEl) return { submitted: false, reason: 'no_editor' };
    const readLen = () => getEditorTextLen(editorEl);
    // Lexical commits execCommand('insertText') asynchronously on the next microtask/frame.
    const beforeLen = await waitForEditorReady(editorEl, 420);
    if (beforeLen === 0) return { submitted: false, reason: 'empty' };

    const ownedScope = (targetInst?.scopeRoot && isVisibleScopeRoot(targetInst.scopeRoot))
      ? targetInst.scopeRoot
      : (editorEl.closest?.('[data-testid="conversation-view"]') || document.body);
    pendingSubmitScopeRoot = ownedScope;
    pendingSubmitScopeExpireAt = Date.now() + 7000;

    let allowDomFallback = false;
    try {
      editorEl.focus();
      const cdpRes = await apiPost('/api/submit-chat', {
        targetId: cfg.targetId || '',
        conversationId: targetInst?.convId || ''
      });
      if (cdpRes?.submitted === true) {
        return { submitted: true, method: cdpRes.method || 'cdp_enter' };
      }
      if (readLen() === 0) {
        return { submitted: true, method: cdpRes?.method || 'cdp_enter' };
      }
      // Only fall back to local DOM click/keydown if CDP never attempted input dispatch.
      const reason = String(cdpRes?.reason || cdpRes?.error || '');
      if (reason === 'no_cdp_target' || reason === 'cdp_disabled' || reason === 'submit_unavailable' || reason === 'target_not_found') {
        allowDomFallback = true;
      } else {
        return { submitted: false, method: cdpRes?.method || reason || 'pending' };
      }
    } catch {
      allowDomFallback = true;
    } finally {
      if (pendingSubmitScopeRoot === ownedScope) {
        pendingSubmitScopeRoot = null;
        pendingSubmitScopeExpireAt = 0;
      }
    }

    if (!allowDomFallback) return { submitted: false, method: 'pending' };

    await new Promise(r => setTimeout(r, 90));
    const { btn: sendBtn, matchKind } = findSendButtonDetailed(editorEl);
    if (sendBtn && (matchKind === 'exact' || matchKind === 'semantic')) {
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
    if (manualActionInFlight || Date.now() < manualActionBusyUntil) return;
    manualActionInFlight = true;
    manualActionBusyUntil = Date.now() + 900;
    try {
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
        const sent = await submitChatInput(editorEl || findChatInputElement(scopeRoot), targetInst);
        if (sent.submitted) showToast('✓ 已直接发送换窗指令，正在执行…', targetInst?.pillHost);
        else showToast('✓ 已填入换窗指令（请按回车发送）', targetInst?.pillHost);
        return;
      }
      if (copied && filled) showToast('✓ 已复制回忆 · 已填入换窗指令，回车发送', targetInst?.pillHost);
      else if (filled) showToast('✓ 已填入换窗指令，回车发送', targetInst?.pillHost);
      else if (!editorEl) showToast(copied ? '✓ 已复制回忆命令（未找到当前会话输入框）' : '未找到当前会话输入框，请点击输入框后重试', targetInst?.pillHost);
      else if (copied) showToast('✓ 已复制回忆命令', targetInst?.pillHost);
      else showToast('操作未完成，请重试', targetInst?.pillHost);
    } finally {
      manualActionInFlight = false;
    }
  }

  async function triggerManualReview(inst, { closeAfter = true, autoSubmit = true } = {}) {
    if (manualActionInFlight || Date.now() < manualActionBusyUntil) return;
    manualActionInFlight = true;
    manualActionBusyUntil = Date.now() + 900;
    try {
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
        const sent = await submitChatInput(editorEl || findChatInputElement(scopeRoot), targetInst);
        if (sent.submitted) showToast('✓ 已直接发送独立强模型审核指令，正在执行…', targetInst?.pillHost);
        else showToast('✓ 已填入审核指令（请按回车发送）', targetInst?.pillHost);
        return;
      }
      if (filled) showToast('✓ 已填入独立强模型审核指令，回车执行', targetInst?.pillHost);
      else if (!editorEl) showToast(copied ? '✓ 已复制 review-diff 命令（未找到当前会话输入框）' : '未找到当前会话输入框，请点击输入框后重试', targetInst?.pillHost);
      else if (copied) showToast('✓ 已复制 review-diff 命令', targetInst?.pillHost);
      else showToast('操作未完成，请重试', targetInst?.pillHost);
    } finally {
      manualActionInFlight = false;
    }
  }
