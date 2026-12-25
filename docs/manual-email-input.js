// Ephemeral input only: never add challenges or entered codes to browser snapshots.
export function createManualEmailInputs({ root, fetch: request = fetch }) {
  const list = root.querySelector('[data-manual-email-list]');
  const pending = new Map();
  const remove = challengeId => {
    const entry = pending.get(challengeId);
    if (!entry) return;
    clearInterval(entry.timer);
    entry.controller.abort();
    entry.input.value = '';
    entry.form.remove();
    pending.delete(challengeId);
    root.hidden = pending.size === 0;
  };
  return {
    handle(event, data, operationId, signal) {
      if (event === 'email_code_resolved') {
        if (pending.get(data.challengeId)?.operationId === operationId) remove(data.challengeId);
        return;
      }
      if (event !== 'email_code_required' || !/^[a-f0-9]{64}$/.test(data.challengeId || '')
        || !Number.isFinite(data.expiresAt) || data.expiresAt <= Date.now() || signal?.aborted
        || pending.has(data.challengeId)) return;
      const controller = new AbortController();
      const form = document.createElement('form');
      form.className = 'manual-email-form';
      form.autocomplete = 'off';
      const label = document.createElement('label');
      label.textContent = String(data.email || '当前账号');
      const input = document.createElement('input');
      input.id = `manual-email-${data.challengeId}`;
      input.type = 'text';
      input.inputMode = 'numeric';
      input.autocomplete = 'one-time-code';
      input.pattern = '[0-9]{6}';
      input.maxLength = 6;
      input.required = true;
      input.setAttribute('data-private', 'true');
      input.setAttribute('aria-label', `邮箱验证码 · ${data.email || '当前账号'}`);
      input.placeholder = '六位邮箱验证码';
      label.htmlFor = input.id;
      const submit = document.createElement('button');
      submit.type = 'submit';
      submit.className = 'button button-primary';
      submit.textContent = '提交验证码';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'button button-secondary';
      cancel.textContent = '取消此账号';
      const status = document.createElement('span');
      status.className = 'manual-email-status';
      status.setAttribute('role', 'status');
      const updateTime = () => {
        const seconds = Math.max(0, Math.ceil((data.expiresAt - Date.now()) / 1000));
        if (!submit.disabled) status.textContent = `等待输入 · 剩余 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        if (seconds === 0) remove(data.challengeId);
      };
      form.append(label, input, submit, cancel, status);
      const send = async cancelled => {
        if (submit.disabled) return;
        if (!cancelled && !/^\d{6}$/.test(input.value.trim())) {
          status.textContent = '请输入六位数字邮箱验证码';
          input.focus();
          return;
        }
        submit.disabled = cancel.disabled = input.disabled = true;
        status.textContent = cancelled ? '正在取消…' : '正在提交…';
        const code = cancelled ? undefined : input.value.trim();
        input.value = '';
        try {
          const response = await request('/api/v2/accounts/email-code', {
            method: 'POST', credentials: 'same-origin',
            signal: AbortSignal.any([controller.signal, signal].filter(Boolean)),
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ challengeId: data.challengeId, ...(cancelled ? { cancel: true } : { code }) }),
          });
          const payload = await response.json().catch(() => ({}));
          if (response.ok && payload.ok || response.status === 410) { remove(data.challengeId); return; }
          if (form.isConnected) {
            submit.disabled = cancel.disabled = input.disabled = false;
            status.textContent = '提交未完成，请检查验证码后重新输入';
          }
        } catch {
          if (form.isConnected && !controller.signal.aborted && !signal?.aborted) {
            submit.disabled = cancel.disabled = input.disabled = false;
            status.textContent = '连接中断；请先核对账号进度，再决定是否重新输入';
          }
        }
      };
      form.addEventListener('submit', event => { event.preventDefault(); void send(false); });
      cancel.addEventListener('click', () => { void send(true); });
      list.append(form);
      const timer = setInterval(updateTime, 1000);
      pending.set(data.challengeId, { operationId, controller, form, input, timer });
      root.hidden = false;
      signal?.addEventListener('abort', () => remove(data.challengeId),
        { once: true, signal: controller.signal });
      updateTime();
      if (pending.size === 1) input.focus();
    },
    clear(operationId) {
      for (const [id, row] of pending) if (!operationId || row.operationId === operationId) remove(id);
    },
  };
}
