import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { requestSignal } from './request-scope.js';
import { validationError } from '../../lib/validation-error.js';

const inputScope = new AsyncLocalStorage();
export const withManualEmailCodeInput = (input, work) => inputScope.run(input, work);
export const manualEmailCodeEnabled = () => typeof inputScope.getStore() === 'function';
export function requestManualEmailCode() {
  const input = inputScope.getStore();
  if (typeof input !== 'function') throw validationError('EMAIL_VERIFICATION_REQUIRED');
  return input();
}

// Only short-lived resolvers live here, never accounts, cookies, passwords or codes.
export function createManualEmailCodeBroker({ timeoutMs = 5 * 60_000, maxPending = 1000 } = {}) {
  const pending = new Map();
  return {
    get size() { return pending.size; },
    wait({ signal = requestSignal(), onRequired, onResolved } = {}) {
      signal?.throwIfAborted();
      if (pending.size >= maxPending) throw validationError('EMAIL_CODE_MANUAL_UNAVAILABLE');
      const challengeId = randomBytes(32).toString('hex');
      const expiresAt = Date.now() + timeoutMs;
      return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          pending.delete(challengeId);
          try { onResolved?.({ challengeId }); } catch {}
          if (error) reject(error); else resolve(value);
        };
        const abort = () => finish(signal.reason || validationError('VALIDATION_CANCELLED'));
        const timer = setTimeout(() => finish(validationError('EMAIL_CODE_MANUAL_TIMEOUT')), timeoutMs);
        pending.set(challengeId, finish);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        try { onRequired?.({ challengeId, expiresAt }); }
        catch (error) { finish(error); }
      });
    },
    submit({ challengeId, code, cancel = false } = {}) {
      const finish = typeof challengeId === 'string' && /^[a-f0-9]{64}$/.test(challengeId)
        ? pending.get(challengeId) : undefined;
      if (!finish) return { ok: false, status: 410, error: '此验证码请求已结束，请查看账号进度' };
      if (cancel === true) {
        finish(validationError('EMAIL_CODE_MANUAL_CANCELLED'));
        return { ok: true };
      }
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
        return { ok: false, status: 400, error: '请输入六位数字邮箱验证码' };
      }
      finish(null, code);
      return { ok: true };
    },
  };
}
export const manualEmailCodeBroker = createManualEmailCodeBroker();
