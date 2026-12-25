import assert from 'node:assert/strict';
import test from 'node:test';
import { emailVerificationFailure } from '../lib/email-verification-response.js';
import { validationFailureFields, validationFailureHint, validationFailureLabel } from '../../docs/validation-failure.js';
import { classifyAuthFailure } from '../src/lib/auth-failure-classifier.js';
import { terminalLoginFailure } from '../src/services/monitor-coordinator.js';
import { validationError } from '../lib/validation-error.js';

test('unexplained 403 never claims that a code is incorrect or expired', async () => {
  const failure = await emailVerificationFailure(new Response('private body 123456', { status: 403 }));
  assert.equal(failure.reason, 'EMAIL_VERIFY_FORBIDDEN');
  assert.equal(failure.httpStatus, 403);
  assert.equal(validationFailureLabel(failure), '邮箱验证访问被拒绝');
  const hint = validationFailureHint(validationFailureFields(failure));
  assert.match(hint, /403/);
  assert.doesNotMatch(hint, /请获取新验证码|验证码错误|验证码已过期|private|123456/);
});

test('known invalid, expired, session, step and throttling responses have distinct reasons', async () => {
  for (const [code, expected] of [
    ['invalid_code', 'EMAIL_VERIFY_INVALID'], ['expired_code', 'EMAIL_VERIFY_EXPIRED'],
    ['invalid_session', 'EMAIL_VERIFY_SESSION'], ['invalid_auth_step', 'EMAIL_VERIFY_STAGE'],
  ]) {
    const response = Response.json({ error: { code, message: 'private response with code 123456' } }, { status: 403 });
    const failure = await emailVerificationFailure(response);
    assert.equal(failure.reason, expected);
    assert.equal(failure.httpStatus, 403);
    assert.equal(validationFailureFields(failure).validationFailure.reason, expected);
    assert.doesNotMatch(validationFailureHint(failure), /private|123456/);
  }
  assert.equal((await emailVerificationFailure(new Response('', { status: 429 }))).reason, 'EMAIL_VERIFY_RATE_LIMITED');
});

test('ordinary Cloudflare delivery headers do not prove that a request was challenged', async () => {
  const response = new Response('', { status: 403, headers: { server: 'cloudflare', 'cf-ray': 'fixture' } });
  assert.equal((await emailVerificationFailure(response)).reason, 'EMAIL_VERIFY_FORBIDDEN');
  const challenge = new Response('private', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
  assert.equal((await emailVerificationFailure(challenge)).reason, 'EMAIL_VERIFY_EDGE');
});

test('a 200 JSON error is classified without echoing untrusted error strings', async () => {
  const response = Response.json({ success: false, error: { code: 'invalid_code' } });
  assert.equal((await emailVerificationFailure(response)).reason, 'EMAIL_VERIFY_INVALID');
  const arbitrary = Response.json({ error: { code: 'secret-123456' } }, { status: 400 });
  const failure = await emailVerificationFailure(arbitrary);
  assert.equal(failure.reason, 'HTTP_ERROR');
  assert.doesNotMatch(JSON.stringify(failure), /secret|123456/);
});

test('explicit account deactivation is recognized in structured and official diagnostic formats', async () => {
  for (const payload of [
    { error_code: 'account_deactivated' },
    { error: 'account_deactivated' },
    { errorCode: 'account_deactivated' },
    { error: { error_code: 'account_deactivated' } },
    { page: { type: 'error', payload: { error_code: 'account_deactivated' } } },
  ]) {
    const failure = await emailVerificationFailure(Response.json(payload, { status: 401 }));
    assert.equal(failure.code, 'ACCOUNT_DEACTIVATED');
    assert.equal(failure.reason, 'EMAIL_VERIFY_ACCOUNT');
    assert.equal(validationFailureLabel(failure), '账号已停用或受限');
    const error = validationError(failure.code, failure);
    assert.equal(classifyAuthFailure(error), 'account_deactivated');
    assert.equal(terminalLoginFailure(error.message), 'account_unavailable');
  }
  const html = new Response('<html><pre>Auth login details\nrequest_id: private\nerror_code: account_deactivated</pre></html>',
    { status: 403, headers: { 'content-type': 'text/html' } });
  assert.equal((await emailVerificationFailure(html)).code, 'ACCOUNT_DEACTIVATED');
});

test('401 alone and deactivation words in arbitrary messages do not prove deactivation', async () => {
  for (const body of ['', 'account_deactivated', JSON.stringify({ message: 'example error_code: account_deactivated' })]) {
    const result = await emailVerificationFailure(new Response(body, { status: 401 }));
    assert.notEqual(result.code, 'ACCOUNT_DEACTIVATED');
  }
});

test('the official error redirect preserves a deactivation reason without following its URL', async () => {
  const payload = Buffer.from(JSON.stringify({ errorCode: 'account_deactivated', requestId: 'private' })).toString('base64url');
  const response = new Response(null, { status: 302,
    headers: { location: `https://auth.openai.com/error?payload=${payload}` } });
  assert.equal((await emailVerificationFailure(response)).code, 'ACCOUNT_DEACTIVATED');
});
