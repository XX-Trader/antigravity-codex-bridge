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

