import test from 'node:test';
import assert from 'node:assert/strict';
import { mfaVerificationError } from '../lib/mfa-verification-response.js';
import { redactDeep } from '../src/shared/redactor.js';
import { validationFailureFields, validationFailureHint, validationFailureLabel } from '../../docs/validation-failure.js';
import { classifyAuthFailure, retryPolicyForFailure } from '../src/lib/auth-failure-classifier.js';

test('MFA restart diagnostic survives SSE redaction without loosening token protection', async () => {
  // Explains the historical symptom, but does not expose arbitrary provider codes.
  assert.equal(redactDeep('400 code=start_again'), '400 code=start_[REDACTED]');
  const error = await mfaVerificationError(Response.json({
    error: { code: 'start_again', message: 'private fixture text rt_fixture-private' },
  }, { status: 400 }));
  const safe = redactDeep(validationFailureFields(error));
  assert.equal(safe.validationFailure.reason, 'MFA_VERIFY_SESSION');
  assert.equal(safe.validationFailure.httpStatus, 400);
  assert.equal(safe.validationFailure.retryable, false);
  assert.match(validationFailureHint(safe), /重新开始认证.*HTTP 400/);
  assert.equal(validationFailureLabel(safe), '2FA 登录会话已失效');
  assert.doesNotMatch(JSON.stringify(safe), /private|start_|rt_fixture/);
  assert.equal(retryPolicyForFailure(classifyAuthFailure(error)).retry, false);
  assert.match(redactDeep('rt_fixture-private'), /REDACTED/);
});

test('MFA HTTP status alone never proves wrong TOTP, deactivation or a restart requirement', async () => {
  for (const status of [400, 401, 403, 500]) {
    const error = await mfaVerificationError(new Response('private upstream HTML', { status }));
    assert.equal(error.reason, status === 403 ? 'MFA_VERIFY_FORBIDDEN' : 'HTTP_ERROR');
    assert.equal(error.code, 'MFA_VERIFICATION_FAILED');
    assert.equal(error.httpStatus, status);
    assert.doesNotMatch(error.message, /private upstream/);
  }
});

test('MFA 403 preserves submit/page distinction and fixed edge diagnostics only', async () => {
  for (const stage of ['mfa_page', 'mfa_submit']) {
    const error = await mfaVerificationError(new Response(
      '<html>private fixture /cdn-cgi/challenge-platform/</html>', { status: 403 }), stage);
    const failure = validationFailureFields(error).validationFailure;
    assert.equal(failure.stage, stage);
    assert.equal(failure.reason, 'MFA_VERIFY_EDGE');
    assert.equal(failure.retryable, false);
    assert.match(validationFailureHint(error), /访问防护拦截/);
    assert.doesNotMatch(JSON.stringify(failure), /private|cdn-cgi/);
  }
});

test('explicit deleted/deactivated MFA responses and invalid TOTP are terminal, not inferred from status', async () => {
  for (const make of [
    () => Response.json({ error: { code: 'account_deleted' } }, { status: 403 }),
    () => Response.json({ error: { code: 'invalid_code', error_code: 'account_deactivated' } }, { status: 403 }),
    () => Response.json({ errorCode: 'account_suspended' }, { status: 403 }),
    () => new Response('<html><pre>error_code: account_deleted</pre></html>', { status: 403 }),
  ]) {
    const failure = await mfaVerificationError(make(), 'mfa_submit');
    assert.equal(failure.code, 'ACCOUNT_DEACTIVATED');
    assert.equal(failure.reason, 'MFA_VERIFY_ACCOUNT');
    assert.equal(failure.retryable, false);
    assert.equal(failure.httpStatus, 403);
    assert.equal(retryPolicyForFailure(classifyAuthFailure(failure)).retry, false);
  }
  const rejected = await mfaVerificationError(Response.json({ error: { code: 'invalid_totp' } }, { status: 403 }));
  assert.equal(rejected.code, 'MFA_VERIFICATION_FAILED');
  assert.equal(rejected.reason, 'MFA_VERIFY_INVALID');
  assert.equal(rejected.retryable, false);
});
