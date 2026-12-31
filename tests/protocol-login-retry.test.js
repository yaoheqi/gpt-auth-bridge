import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { validationFailureFields } from '../docs/validation-failure.js';

const source = readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');

function sourceBetween(startName, nextName) {
  const start = source.indexOf(`  function ${startName}(`);
  const end = source.indexOf(`  function ${nextName}(`, start);
  assert.ok(start >= 0 && end > start, `${startName} source`);
  return source.slice(start, end);
}

function harness() {
  const state = {
    loginRetry: null,
    loginProgress: new Map(),
    monitorRetries: {},
    monitorStopped: {},
  };
  const elements = {
    loginRequireNonPersonal: { checked: false },
    loginAccounts: { value: '' },
  };
  const context = vm.createContext({
    state,
    validationFailureFields,
    elements,
    monitorStopLabels: { email_verification_required: '需要邮箱验证', validation_stopped: '认证流程已停止' },
    loginInputIdentity: lines => lines.map(line => line.split('----')[0].toLowerCase()).sort(),
    loginAccountEmail: line => line.split('----')[0],
    updateLoginExportActions: () => {},
  });
  const functions = sourceBetween('setLoginRetry', 'pipelineRtIds') + sourceBetween('markMonitorStopped', 'monitorEligibility')
    + sourceBetween('retryableLoginAccountLines', 'updateLoginCopyActions');
  vm.runInContext(functions, context);
  return { state, context };
}

test('protocol login retry list excludes email verification but retains transient failures', () => {
  const { state, context } = harness();
  context.setLoginRetry([
    {
      id: 'email-verification',
      email: 'verify@example.com',
      ok: false,
      validationFailure: { code: 'EMAIL_VERIFICATION_REQUIRED', retryable: false },
      error: '上游仍要求邮箱验证，无法继续密码登录',
    },
    { id: 'network', email: 'network@example.com', ok: false, error: 'network reset' },
  ], [
    'verify@example.com----password----totp',
    'network@example.com----password----totp',
  ], 'all');

  assert.deepEqual(Array.from(state.loginRetry.ids), ['network']);
});

test('typed non-retryable MFA/reset failures stay out of retry selection, including legacy logs and restored state', () => {
  for (const extra of [
    { validationFailure: { code: 'MFA_VERIFICATION_FAILED', retryable: false } },
    { retryable: false }, { code: 'MFA_VERIFICATION_FAILED' },
    { logs: [{ message: '2FA 验证流程未完成（HTTP 403） [MFA_VERIFICATION_FAILED]' }] },
    { totpResetPending: { phase: 'activation_unknown' } },
  ]) {
    const { state, context } = harness();
    context.setLoginRetry([{ id: 'blocked', ...extra }, { id: 'network', error: 'network timeout' }], [], 'all');
    assert.deepEqual(Array.from(state.loginRetry.ids), ['network']);
  }
  const { state, context } = harness();
  state.loginRetry = { accounts: [{ id: 'blocked' }, { id: 'network' }], ids: ['blocked', 'network'] };
  state.loginLastResponse = { results: [{ id: 'blocked', validationFailure: {
    code: 'MFA_VERIFICATION_FAILED', retryable: false } }] };
  context.restoreEmailVerificationStops();
  assert.deepEqual(Array.from(state.loginRetry.ids), ['network']);
});
test('all email-code failures are excluded from current and restored retry selection', () => {
  for (const code of ['EMAIL_CODE_API_UNAVAILABLE', 'EMAIL_CODE_API_INVALID', 'EMAIL_CODE_TIMEOUT',
    'EMAIL_CODE_LINK_ONLY', 'EMAIL_CODE_REJECTED']) {
    const { state, context } = harness();
    for (const failure of [{ validationFailure: { code, retryable: false } }, { code },
      { logs: [{ message: `失败 [${code}]` }] }]) {
      context.setLoginRetry([{ id: 'verify', ...failure }, { id: 'network', error: 'network timeout' }], [], 'all');
      assert.deepEqual(Array.from(state.loginRetry.ids), ['network']);
    }
  }
});

test('email verification continuation errors also stop retrying after precise error classification', () => {
  const { state, context } = harness();
  context.setLoginRetry([{ id: 'verify', validationFailure: { code: 'AUTH_CONTINUATION_FAILED',
    reason: 'EMAIL_VERIFY_CONTINUATION', retryable: false } }], [], 'all');
  assert.equal(state.loginRetry, null);
});

test('interrupted login recovery does not put a completed email-verification failure back into retry', () => {
  const { state, context } = harness();
  state.loginProgress.set('verify@example.com', {
    id: 'email-verification',
    email: 'verify@example.com',
    status: 'error',
    validationFailure: { code: 'EMAIL_VERIFICATION_REQUIRED', retryable: false },
    error: '上游仍要求邮箱验证，无法继续密码登录',
  });
  state.loginProgress.set('network@example.com', {
    id: 'network',
    email: 'network@example.com',
    status: 'error',
    error: 'stream interrupted',
  });

  context.setLoginRetryFromProgress([
    'verify@example.com----password----totp',
    'network@example.com----password----totp',
  ], 'all');

  assert.deepEqual(Array.from(state.loginRetry.ids), ['network']);
});

test('older progress errors and top-level codes are excluded without treating other failures as email verification', () => {
  const { state, context } = harness();
  for (const item of [
    { code: 'EMAIL_VERIFICATION_REQUIRED' },
    { error: '需要邮箱验证：上游仍要求邮箱验证，无法继续密码登录；已停止自动重试' },
    { logs: [{ message: '失败 [EMAIL_VERIFICATION_REQUIRED]' }] },
    { terminalReason: 'email_verification_required' },
  ]) {
    context.setLoginRetry([{ id: 'verify', ...item }], [], 'session');
    assert.equal(state.loginRetry, null);
  }
  assert.equal(context.isRetryableLoginFailure({ id: 'network', error: '邮箱验证请求连接超时' }), true);
  assert.equal(context.isRetryableLoginFailure({ id: 'validation', validationFailure: { code: 'VALIDATION_TIMEOUT' } }), false);
});

test('restored all-verification queue is removed once, including scheduled retries, without losing failures', () => {
  const { state, context } = harness();
  state.loginRetry = { ids: ['1', '2'], accounts: [{ id: '1' }, { id: '2' }] };
  state.loginLastResponse = { results: [{ id: 1, validationFailure: { code: 'EMAIL_VERIFICATION_REQUIRED' } }] };
  state.loginProgress.set('a@example.test', { id: '2', status: 'error', logs: [{ message: '[EMAIL_VERIFICATION_REQUIRED]' }] });
  state.monitorRetries = { 1: {}, 2: {}, 3: {} };
  assert.equal(context.restoreEmailVerificationStops(), true);
  assert.equal(state.loginRetry, null);
  assert.deepEqual(state.monitorRetries, { 3: {} });
  assert.equal(state.loginProgress.size, 1);
  assert.equal(context.restoreEmailVerificationStops(), false);
});

for (const code of ['BROWSER_NAVIGATION_FAILED', 'VALIDATION_CONTEXT_MISMATCH']) {
  test(`${code} permits explicit retry without enabling automatic replay`, () => {
    const failure = validationFailureFields({ code, manualRetryable: false }).validationFailure;
    assert.equal(failure.retryable, false);
    assert.equal(failure.manualRetryable, true);
    const { state, context } = harness();
    for (const extra of [
      { validationFailure: { code, retryable: false } },
      { validationFailure: failure, retryable: false, terminalReason: 'validation_stopped' },
      { code, retryable: false, terminalReason: 'validation_stopped' },
    ]) {
      context.setLoginRetry([{ id: 'manual', email: 'manual@example.test', ...extra }], [], 'session');
      assert.deepEqual(Array.from(state.loginRetry.ids), ['manual']);
    }
    state.loginLastResponse = { results: [{ id: 'manual', validationFailure: failure, terminalReason: 'validation_stopped' }] };
    state.monitorRetries.manual = {};
    assert.equal(context.restoreEmailVerificationStops(), true);
    assert.deepEqual(Array.from(state.loginRetry.ids), ['manual']);
    assert.equal(state.monitorStopped.manual, 'validation_stopped');
    assert.equal(state.monitorRetries.manual, undefined);
    assert.equal(context.restoreEmailVerificationStops(), false);
    context.elements.loginAccounts.value = 'manual@example.test----fixture----fixture\nblocked@example.test----fixture----fixture';
    assert.deepEqual(Array.from(context.loginAccountLinesByStatus('error')), ['manual@example.test----fixture----fixture']);
    for (const extra of [
      { terminalReason: 'account_unavailable' },
      { terminalReason: 'totp_invalid' },
      { totpResetPending: { phase: 'activation_unknown' } },
      { error: 'account_deleted' },
      { error: 'invalid_totp' },
    ]) {
      assert.equal(context.isRetryableLoginFailure({ id: 'manual', validationFailure: failure, ...extra }), false);
    }
    assert.equal(validationFailureFields({ code: 'MFA_VERIFICATION_FAILED', manualRetryable: true }).validationFailure.manualRetryable, undefined);
  });
}
