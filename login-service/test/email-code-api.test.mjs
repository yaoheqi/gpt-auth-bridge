import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeEmailCodeResponse, isPublicEmailApiAddress, readEmailCodeApi, waitForEmailCode } from '../lib/email-code-api.js';
import { createLoginChallengeMethods } from '../src/services/auth/flow/login-challenges.js';
import { AUTH_BASE_URL, AUTH_EMAIL_OTP_VALIDATE_URL } from '../lib/openai-auth-urls.js';

const email = 'fixture@example.test';
const api = 'https://mail.example.test/api/key=fixture-private';

test('email API recognizes no mail, rejects wrong mailbox and never extracts numbers from messages', () => {
  assert.deepEqual(decodeEmailCodeResponse({ success: false, email, code: '', message: '最近一小时内暂未收到验证码或安全登录链接' }, email), { code: '', linkOnly: false });
  assert.equal(decodeEmailCodeResponse({ success: true, email: email.toUpperCase(), code: '012345' }, email).code, '012345');
  assert.throws(() => decodeEmailCodeResponse({ success: true, email: 'other@example.test', code: '012345' }, email), { code: 'EMAIL_CODE_API_INVALID' });
  assert.throws(() => decodeEmailCodeResponse({ success: true, email, message: 'code 012345' }, email), { code: 'EMAIL_CODE_API_INVALID' });
  assert.equal(decodeEmailCodeResponse({ success: true, email, code: '', login_url: 'https://example.test/' }, email).linkOnly, true);
  assert.equal(decodeEmailCodeResponse({ success: true, email, login_url: 'https://example.test/' }, email).linkOnly, true);
});

test('invitation and unrelated mail are ignored even when the provider extracts six digits', () => {
  for (const code of ['1124', '123456', '']) {
    const result = decodeEmailCodeResponse({ success: true, email, code, type: 'code',
      subject: 'Reminder: Example Person has invited you to ChatGPT Business',
      received_at: '2026-12-27 23:33:40', message_id: 'fixture-invitation' }, email);
    assert.deepEqual(result, { code: '', linkOnly: false, ignoredReason: 'non_login_mail' });
  }
  assert.equal(decodeEmailCodeResponse({ success: true, email, code: '123456',
    subject: 'Invoice 123456 for your subscription' }, email).ignoredReason, 'non_login_mail');
  assert.equal(decodeEmailCodeResponse({ success: true, email, code: '123456',
    subject: 'Your temporary ChatGPT login code', type: 'invitation' }, email).ignoredReason, 'non_login_mail');
});

test('login mail must contain exactly six digits without padding or extracting from text', () => {
  for (const code of ['1124', '1234567', 'code 123456', '']) {
    assert.deepEqual(decodeEmailCodeResponse({ success: true, email, code, type: 'code',
      subject: 'Your temporary ChatGPT login code' }, email),
    { code: '', linkOnly: false, ignoredReason: 'invalid_code' });
  }
  for (const subject of ['Your temporary ChatGPT login code', 'Your OpenAI verification code',
    '您的 ChatGPT 登录验证码']) {
    assert.equal(decodeEmailCodeResponse({ success: true, email, code: '012345', subject }, email).code, '012345');
  }
  assert.equal(decodeEmailCodeResponse({ success: true, email, code: '012345' }, email).code, '012345');
  assert.throws(() => decodeEmailCodeResponse({ success: true, email: 'other@example.test',
    code: '1124', subject: 'Invitation' }, email), { reason: 'EMAIL_API_MAILBOX' });
  assert.throws(() => decodeEmailCodeResponse({ success: true, email, code: {} }, email),
    { code: 'EMAIL_CODE_API_INVALID' });
});

test('irrelevant mail does not block baseline preparation and only fresh login code is submitted', async () => {
  const invitation = { success: true, email, code: '1124', type: 'code',
    subject: 'Reminder: Example Person has invited you to ChatGPT Business',
    received_at: '2026-12-27 23:33:40', message_id: 'fixture-invitation' };
  const rows = [invitation, invitation, { ...invitation, code: '123456' },
    { success: true, email, code: '222222', type: 'code', subject: 'Your temporary ChatGPT login code',
      received_at: '2026-12-27 23:34:00', message_id: 'fixture-login' }];
  let reads = 0;
  const logs = [], requests = [];
  const flow = { ...createLoginChallengeMethods({
    readEmailCodeApi: async () => decodeEmailCodeResponse(rows[reads++], email),
    waitForEmailCode: (url, mailbox, options) => waitForEmailCode(url, mailbox,
      { ...options, sleep: async () => {} }),
  }), account: { email, email_code_api_url: api }, log: text => logs.push(text),
    browserHeaders: value => value, assertSupportedAuthStep() {},
    fetch: async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return Response.json({ continue_url: '/sign-in-with-chatgpt/codex/consent' });
    } };
  await flow.prepareEmailCodeInbox();
  assert.equal(flow.emailCodeBaselineReady, true);
  assert.equal(flow.emailCodeBaselineReceivedAt, '');
  const result = await flow.emailCodeVerify({});
  assert.match(result.continueUrl, /consent$/);
  assert.equal(reads, 4);
  assert.deepEqual(requests, [{ url: AUTH_EMAIL_OTP_VALIDATE_URL, body: { code: '222222' } }]);
  assert.match(logs.join(' '), /已忽略非登录验证邮件/);
  assert.doesNotMatch(logs.join(' '), /1124|123456|222222|fixture-invitation|Example Person|fixture-private/);
});

test('only irrelevant mail times out rather than declaring the API invalid', async () => {
  const observations = [];
  await assert.rejects(waitForEmailCode(api, email, { timeoutMs: 25, intervalMs: 2,
    read: async () => decodeEmailCodeResponse({ success: true, email, code: '1124',
      subject: 'Business invitation' }, email), onObservation: row => observations.push(row) }),
  { code: 'EMAIL_CODE_TIMEOUT' });
  assert.ok(observations.length);
  assert.ok(observations.every(row => row.kind === 'non_login_mail'));
});

test('email polling skips old codes, waits for new mail, and stops on cancellation and timeout', async () => {
  let reads = 0;
  const rows = [{ code: '' }, { code: '111111' }, { code: '222222' }];
  const code = await waitForEmailCode(api, email, { excluded: new Set(['111111']),
    read: async () => rows[reads++], sleep: async () => {} });
  assert.equal(code, '222222');
  assert.equal(reads, 3);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(waitForEmailCode(api, email, { signal: controller.signal, read: () => assert.fail('no request') }), { name: 'AbortError' });
  await assert.rejects(waitForEmailCode(api, email, { timeoutMs: 15, intervalMs: 2, read: async () => ({ code: '' }) }), { code: 'EMAIL_CODE_TIMEOUT' });
  await assert.rejects(waitForEmailCode(api, email, { read: async () => ({ linkOnly: true }) }), { code: 'EMAIL_CODE_LINK_ONLY' });
});

test('email API refuses local endpoints and IPv4 mapped local addresses', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fc00::1']) {
    assert.equal(isPublicEmailApiAddress(address), false, address);
  }
  assert.equal(isPublicEmailApiAddress('8.8.8.8'), true);
  await assert.rejects(readEmailCodeApi('http://127.0.0.1/api/key=private', email), { code: 'EMAIL_CODE_API_INVALID' });
});

test('email API handles numeric DOMException codes without masking the original failure or leaking secrets', async t => {
  const timeout = new DOMException(`request timed out: ${api}`, 'TimeoutError');
  assert.equal(typeof timeout.code, 'number');
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(timeout));
  await assert.rejects(readEmailCodeApi(api, email), error => {
    assert.notEqual(error.name, 'TypeError', error.message);
    assert.equal(error.code, 'EMAIL_CODE_API_UNAVAILABLE');
    assert.doesNotMatch(error.message, /startsWith|fixture-private|mail\.example/);
    return true;
  });
});

test('email API preserves caller cancellation with numeric DOMException codes', async () => {
  const controller = new AbortController();
  const cancellation = new DOMException('cancelled by caller', 'AbortError');
  controller.abort(cancellation);
  await assert.rejects(readEmailCodeApi(api, email, { signal: controller.signal }),
    error => error === cancellation);
});

test('email challenge uses fresh code with current auth transport; credentials and API stay out of logs', async () => {
  const requests = [], logs = [];
  const methods = createLoginChallengeMethods({
    readEmailCodeApi: async () => ({ code: '111111' }),
    waitForEmailCode: async (_url, _email, options) => {
      assert.ok(options.excluded.has('111111'));
      return '222222';
    },
  });
  const flow = { ...methods, account: { email, email_code_api_url: api }, passwordSubmitted: true,
    log: text => logs.push(text), browserHeaders: value => value,
    assertPasswordTotpCredentials() {}, assertSupportedAuthStep() {},
    fetch: async (url, options) => {
      requests.push([url, options]);
      return Response.json({ continue_url: '/sign-in-with-chatgpt/codex/consent' });
    },
  };
  await flow.prepareEmailCodeInbox();
  const result = await flow.preferPasswordLoginStep({ continueUrl: AUTH_BASE_URL + '/email-verification' });
  assert.match(result.continueUrl, /consent$/);
  assert.equal(requests[0][0], AUTH_EMAIL_OTP_VALIDATE_URL);
  assert.deepEqual(JSON.parse(requests[0][1].body), { code: '222222' });
  assert.equal(requests[0][1].redirect, 'manual');
  assert.doesNotMatch(logs.join(' '), /111111|222222|fixture-private/);
  flow.emailCodeBaselineReady = false;
  await assert.rejects(flow.emailCodeVerify({}), { code: 'EMAIL_CODE_REJECTED' });
});

test('mail API failures do not fall back to password or expose provider response text', async () => {
  const methods = createLoginChallengeMethods({ waitForEmailCode: async () => '222222' });
  const flow = { ...methods, account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
    emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
    fetch: async () => new Response('private upstream data', { status: 400 }) };
  await assert.rejects(flow.emailCodeVerify({}), error => error.code === 'EMAIL_CODE_REJECTED' && !error.message.includes('private'));
  assert.equal(flow.emailCodeAttempts, 1);
});

test('email verification accepts a safe redirect without parsing an empty body', async () => {
  const methods = createLoginChallengeMethods({ waitForEmailCode: async () => '222222' });
  const flow = { ...methods, account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
    emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
    pathOf: value => new URL(value).pathname, assertSupportedAuthStep() {},
    fetch: async () => new Response(null, { status: 302, headers: { location: '/sign-in-with-chatgpt/codex/consent' } }) };
  const result = await flow.emailCodeVerify({});
  assert.match(result.continueUrl, /consent$/);
});

test('accepted email response with missing continuation is not reported as a rejected code', async () => {
  const methods = createLoginChallengeMethods({ waitForEmailCode: async () => '222222' });
  const flow = { ...methods, account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
    emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
    pathOf: value => new URL(value).pathname,
    fetch: async () => Response.json({}) };
  await assert.rejects(flow.emailCodeVerify({}), { code: 'AUTH_CONTINUATION_FAILED' });
});

test('missing email continuation resumes the original verified OAuth session once without replaying credentials', async () => {
  let submissions = 0, resumes = 0;
  const flow = { ...createLoginChallengeMethods({ waitForEmailCode: async () => '222222' }),
    account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
    emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
    passwordSubmitted: true, totpSubmitted: true,
    pathOf: value => new URL(value).pathname,
    authContinuation: { phase: 'codex', recoveryAttempted: false },
    assertSupportedAuthStep() {},
    async resumeVerifiedOAuth(phase) {
      assert.equal(phase, 'codex');
      resumes++;
      this.authContinuation.recoveryAttempted = true;
      return AUTH_BASE_URL + '/sign-in-with-chatgpt/codex/consent';
    },
    fetch: async () => { submissions++; return Response.json({}); } };
  const result = await flow.emailCodeVerify({});
  assert.match(result.continueUrl, /consent$/);
  assert.equal(submissions, 1);
  assert.equal(resumes, 1);
  await assert.rejects(flow.emailCodeVerify({}), { code: 'EMAIL_CODE_REJECTED' });
  assert.equal(resumes, 1);
});

test('an explicit failed email payload cannot trigger OAuth continuation recovery', async () => {
  const flow = { ...createLoginChallengeMethods({ waitForEmailCode: async () => '222222' }),
    account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
    emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
    passwordSubmitted: true, authContinuation: { phase: 'codex', recoveryAttempted: false },
    resumeVerifiedOAuth: () => assert.fail('rejected validation must not resume'),
    fetch: async () => Response.json({ success: false, error: { code: 'invalid_code' } }) };
  await assert.rejects(flow.emailCodeVerify({}), { code: 'EMAIL_CODE_REJECTED' });
});

test('new message identity allows a repeated numeric code but never reuses the baseline message', async () => {
  let reads = 0;
  const value = await waitForEmailCode(api, email, {
    excluded: new Set(['111111']), excludedMessages: new Set(['old-message']), timeoutMs: 30,
    read: async () => ({ code: '111111', messageId: ++reads === 1 ? 'old-message' : 'new-message' }),
    sleep: async () => new Promise(resolve => setTimeout(resolve, 1)),
  });
  assert.equal(value, '111111');
  assert.equal(reads, 2);
});

test('email API keeps message identity without exposing or interpreting an ambiguous timestamp', () => {
  const value = decodeEmailCodeResponse({ success: true, email, code: '012345',
    message_id: 'rfc822:fixture', received_at: '2026-12-24 23:29:55' }, email);
  assert.equal(value.messageId, 'rfc822:fixture');
  assert.equal(value.receivedAt, '2026-12-24 23:29:55');
});

test('polling refuses an older delivered message even when its numeric code differs', async () => {
  let reads = 0;
  const code = await waitForEmailCode(api, email, {
    baselineReceivedAt: '2026-12-24 23:29:55',
    read: async () => ++reads === 1
      ? { code: '111111', receivedAt: '2026-12-24 23:28:00' }
      : { code: '222222', receivedAt: '2026-12-24 23:30:00' },
    sleep: async () => {},
  });
  assert.equal(code, '222222');
  assert.equal(reads, 2);
});

test('polling reports old-mail evidence and returns selected message metadata without logging codes', async () => {
  const observations = [];
  let reads = 0;
  const rows = [
    { code: '111111', messageId: 'baseline', receivedAt: '2026-12-25 11:40:00' },
    { code: '222222', messageId: 'older', receivedAt: '2026-12-25 11:39:00' },
    { code: '333333', messageId: 'fresh', receivedAt: '2026-12-25 11:48:42' },
  ];
  const result = await waitForEmailCode(api, email, {
    excluded: new Set(['111111']), excludedMessages: new Set(['baseline']),
    baselineReceivedAt: '2026-12-25 11:40:00', returnMessage: true,
    onObservation: value => observations.push(value),
    read: async () => rows[reads++], sleep: async () => {},
  });
  assert.equal(result.code, '333333');
  assert.equal(result.messageId, 'fresh');
  assert.deepEqual(observations.map(row => row.kind), ['baseline_message', 'older_message', 'new_message']);
  assert.doesNotMatch(JSON.stringify(observations), /111111|222222|333333|baseline"|fresh"|11:48/);
});

test('a code already submitted cannot be resubmitted under a different message ID', async () => {
  let reads = 0;
  const result = await waitForEmailCode(api, email, {
    excludedMessages: new Set(['baseline']), submittedCodes: new Set(['111111']),
    read: async () => ++reads === 1 ? { code: '111111', messageId: 'different-id' }
      : { code: '222222', messageId: 'fresh' }, sleep: async () => {},
  });
  assert.equal(result, '222222');
  assert.equal(reads, 2);
});

test('mailbox mismatch has an explicit safe reason and never submits a code', () => {
  assert.throws(() => decodeEmailCodeResponse({ success: true, email: 'other@example.test', code: '012345' }, email),
    { code: 'EMAIL_CODE_API_INVALID', reason: 'EMAIL_API_MAILBOX' });
});

test('email verification never follows a foreign redirect or replays a 307 POST', async () => {
  for (const [status, location, expected] of [
    [302, 'https://foreign.example.test/path', 'AUTH_CONTINUATION_FAILED'],
    [307, '/next', 'EMAIL_CODE_REJECTED'],
  ]) {
    let requests = 0;
    const flow = { ...createLoginChallengeMethods({ waitForEmailCode: async () => '222222' }),
      account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
      emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
      fetch: async () => { requests++; return new Response(null, { status, headers: { location } }); } };
    await assert.rejects(flow.emailCodeVerify({}), { code: expected });
    assert.equal(requests, 1);
  }
});

test('account deactivation pages, JSON and redirects stop email verification without follow-up requests', async () => {
  const payload = Buffer.from(JSON.stringify({ errorCode: 'account_deactivated' })).toString('base64url');
  const errorUrl = `https://auth.openai.com/error?payload=${payload}`;
  for (const makeResponse of [
    () => Response.json({ error_code: 'account_deactivated' }),
    () => Response.json({ continue_url: errorUrl }),
    () => new Response(null, { status: 302, headers: { location: errorUrl } }),
    () => new Response('<html><pre>error_code: account_deactivated</pre></html>',
      { headers: { 'content-type': 'text/html' } }),
  ]) {
    let calls = 0;
    const flow = { ...createLoginChallengeMethods({ waitForEmailCode: async () => '222222' }),
      account: { email, email_code_api_url: api }, emailCodeBaselineReady: true,
      emailCodesSeen: new Set(), browserHeaders: value => value, log() {},
      resumeVerifiedOAuth: () => assert.fail('deactivated accounts must stop'),
      fetch: async () => { calls++; return makeResponse(); } };
    await assert.rejects(flow.emailCodeVerify({}), { code: 'ACCOUNT_DEACTIVATED' });
    assert.equal(calls, 1);
  }
});
