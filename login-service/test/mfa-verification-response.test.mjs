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
    assert.equal(error.reason, 'HTTP_ERROR');
    assert.equal(error.code, 'MFA_VERIFICATION_FAILED');
    assert.equal(error.httpStatus, status);
    assert.doesNotMatch(error.message, /private upstream/);
  }
});
