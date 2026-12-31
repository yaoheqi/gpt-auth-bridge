import assert from 'node:assert/strict';
import test from 'node:test';
import { withCachedWebSession } from '../src/services/cached-web-session.js';
import { createMonitorCoordinator } from '../src/services/monitor-coordinator.js';
import { resolveAccountLoginMethod } from '../src/domain/accounts/account-domain.js';
import { normalizeTotpSecret, validateTotpSecret } from '../lib/totp.js';
import { createTotpService } from '../src/services/auth/totp-service.js';
import { validationError } from '../lib/validation-error.js';

const newSecret = 'KRSXG5DSNFXGOIDB';

test('failed reset preparation preserves terminal MFA/account classification without mutating 2FA', async () => {
  for (const code of ['MFA_VERIFICATION_FAILED', 'ACCOUNT_DEACTIVATED']) {
    const account = { id: 'reset-blocked', email: 'fixture@example.test', password: 'fixture-password',
      two_factor_secret: 'JBSWY3DPEHPK3PXP' };
    let logins = 0, disposed = 0;
    const events = [];
    const run = createTotpService({
      nowIso: () => new Date().toISOString(), durationMs: () => 1,
      monitorCoordinator: createMonitorCoordinator(), findAccountById: () => account,
      accountRequestNetwork: () => ({}),
      accountRepository: { updateById: async (_id, patch) => Object.assign(account, patch) },
      OpenAIJsonAuthFlow: class {
        async dispose() { disposed++; }
      },
      withCachedWebSession: async () => {
        logins++;
        throw validationError(code, { reason: code === 'ACCOUNT_DEACTIVATED' ? 'MFA_VERIFY_ACCOUNT' : 'MFA_VERIFY_INVALID',
          httpStatus: 403, stage: 'mfa_submit' });
      },
    }).runResetTotpForAccount;
    const result = await run(account, { action: 'prepare', onAccountDone: row => events.push(row) });
    assert.equal(result.ok, false);
    assert.equal(result.validationFailure.code, code);
    assert.equal(result.validationFailure.retryable, false);
    assert.equal(result.validationFailure.httpStatus, 403);
    assert.equal(result.phase, 'failed');
    assert.equal(account.two_factor_secret, 'JBSWY3DPEHPK3PXP');
    assert.equal(account.totp_reset_pending, null);
    assert.equal(events[0].validationFailure.code, code);
    assert.equal(logins, 1);
    assert.equal(disposed, 1);
  }
});

test('reset persists the new secret, same Session and updated cookies for a subsequent logout without another login', async () => {
  for (const cached of [true, false]) {
    const account = { id: 'reset', email: 'reset@example.com', password: 'fixture-password', two_factor_secret: 'JBSWY3DPEHPK3PXP',
      session_access_token: cached ? 'cached-session' : '', storage_state_json: '{"cookies":[]}' };
    const calls = [], done = [];
    let disposed = 0;
    const bindings = {
      nowIso: () => new Date().toISOString(), durationMs: () => 1,
      monitorCoordinator: createMonitorCoordinator(), findAccountById: () => account,
      resolveAccountLoginMethod, normalizeTotpSecret, validateTotpSecret, withCachedWebSession,
      accountRequestNetwork: (_account, network) => network,
      accountRepository: { updateById: async (_id, patch) => Object.assign(account, typeof patch === 'function' ? patch(account) : patch) },
      persistChatGptWebSession: async (_id, data) => Object.assign(account, { session_access_token: data.accessToken,
        session_json: JSON.stringify(data.session), storage_state_json: data.storageState }),
      publicResetTotpCredential: (current, secret) => ({ email: current.email, totp: secret }),
      OpenAIJsonAuthFlow: class {
        constructor(current, _events, network) {
          assert.equal(network.proxyPool, 'http://127.0.0.1:17890');
          assert.equal(network.forbidPhoneChallenge, true);
          current.fingerprint_json = 'fixture-fingerprint';
        }
        log() {}
        async importStoredCookieStorageState() { calls.push('cookies'); }
        async loginChatGptWebWithPasswordTotp() { calls.push('login'); return { accessToken: 'fresh-session', session: { user: { email: account.email } }, storageState: '{"cookies":[]}' }; }
        async prepareTotpResetForSession(token) {
          assert.equal(token, cached ? 'cached-session' : 'fresh-session');
          calls.push('prepare');
          return { secret: newSecret, sessionId: 'fixture-enrollment', factorId: 'fixture-factor', phase: 'prepared' };
        }
        async activatePreparedTotpForSession() { calls.push('activate'); }
        async confirmTotpResetForSession() { calls.push('confirm'); }
        async exportCookieStorageState() { return '{"cookies":[{"name":"updated-cookie"}]}'; }
        async dispose() { disposed++; }
      },
    };
    const run = createTotpService(bindings).runResetTotpForAccount;
    const options = { proxyPool: 'http://127.0.0.1:17890', directWhenProxyPoolEmpty: true, onAccountDone: item => done.push(item) };
    await run(account, { ...options, action: 'prepare' });
    account.totp_reset_pending.phase = 'activating';
    const result = await run(account, { ...options, action: 'activate' });
    assert.equal(result.ok, true, result.error);
    assert.equal(account.two_factor_secret, newSecret);
    assert.equal(account.raw, [account.email, account.password, newSecret].join('----'));
    assert.equal(account.fingerprint_json, 'fixture-fingerprint');
    assert.match(account.storage_state_json, /updated-cookie/);
    assert.deepEqual(calls, cached ? ['cookies', 'prepare', 'cookies', 'activate', 'confirm'] : ['cookies', 'login', 'prepare', 'cookies', 'activate', 'confirm']);
    assert.equal(done.length, 2);
    assert.equal(disposed, 2);
    // A new request gets the browser snapshot, not the previous flow instance.
    await withCachedWebSession(structuredClone(account), { flow: {
      log() {}, importStoredCookieStorageState: async () => {},
      loginChatGptWebWithPasswordTotp: () => assert.fail('reset already supplied a usable Session'),
    } }, token => assert.equal(token, account.session_access_token));
  }
});
