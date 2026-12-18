import test from 'node:test';
import assert from 'node:assert/strict';
import { changeEmail, normalizeChangeEmail, CHANGE_EMAIL_CLIENT_ID } from '../src/services/change-email.js';
import { registerChangeEmailRoutes } from '../src/api/routes/change-email-routes.js';
import { createApp, installErrorHandlers } from '../src/app/create-app.js';
import { browserRequestMiddleware } from '../src/services/browser-request-context.js';
import { runChangeEmail } from '../scripts/change-email.mjs';

const input = { accessToken: 'secret-token', email: 'new@example.com', accountId: 'account-fixture', cookie: 'session=secret', deviceId: 'device-fixture' };

test('begin and verify reproduce the captured payloads without returning secrets', async () => {
  for (const step of ['begin', 'verify']) {
    let calls = 0;
    const result = await changeEmail(step, { ...input, code: '012345' }, { fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, `https://chatgpt.com/backend-api/accounts/change_email/${step}`);
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers.Authorization, 'Bearer secret-token');
      assert.equal(init.headers.Cookie, 'session=secret');
      assert.equal(init.headers['chatgpt-account-id'], input.accountId);
      assert.equal(init.headers['oai-did'], input.deviceId);
      assert.deepEqual(JSON.parse(init.body), step === 'begin' ? { email: input.email, auth0_client_id: CHANGE_EMAIL_CLIENT_ID } : { email: input.email, code: '012345' });
      return Response.json({ success: true, accessToken: 'secret-response' });
    } });
    assert.equal(calls, 1);
    assert.equal(result.status, step === 'begin' ? 'verification_required' : 'verified');
    assert.doesNotMatch(JSON.stringify(result), /secret|012345/);
  }
});

test('rejects invalid inputs before sending', () => {
  for (const patch of [{ email: 'bad' }, { accessToken: 'Bearer ' }, { cookie: 'x\r\ny' }, { proxyUrl: 'file:///tmp' }]) {
    assert.throws(() => normalizeChangeEmail('begin', { ...input, ...patch }), { code: 'INVALID_CHANGE_EMAIL' });
  }
  for (const code of [123456, '12345', 'abcdef', undefined]) assert.throws(() => normalizeChangeEmail('verify', { ...input, code }));
  assert.throws(() => normalizeChangeEmail('other', input));
});

test('upstream failures and malformed success are not accepted or retried', async () => {
  for (const response of [Response.json({ error: 'secret' }, { status: 401 }), Response.json({ success: false }), new Response('<html>secret</html>'), Response.json(null)]) {
    let calls = 0;
    await assert.rejects(changeEmail('begin', input, { fetchImpl: async () => { calls++; return response; } }), error => {
      assert.doesNotMatch(error.message, /secret/);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('proxy transport is disposed on failure and cancellation does not send', async () => {
  let disposed = 0;
  await assert.rejects(changeEmail('begin', { ...input, proxyUrl: 'http://proxy.example:8080' }, { createTransport: (proxy, options) => {
    assert.match(proxy, /proxy.example/);
    assert.equal(options.direct, false);
    const transport = async () => { throw new Error('private network detail'); };
    transport.dispose = async () => { disposed++; };
    return transport;
  } }), { code: 'CHANGE_EMAIL_NETWORK_ERROR' });
  assert.equal(disposed, 1);
  await assert.rejects(changeEmail('begin', input, { signal: AbortSignal.abort(), fetchImpl: () => assert.fail('must not send') }), { code: 'CHANGE_EMAIL_CANCELLED' });
});

test('routes pass strict policy and CLI performs both steps against the API', async context => {
  const app = createApp();
  app.use(browserRequestMiddleware({ strictRoutes: true, createRuntime: () => assert.fail('must not allocate account state') }));
  registerChangeEmailRoutes(app, { execute: (step, body, options) => changeEmail(step, body, { ...options, fetchImpl: async () => Response.json({}) }) });
  installErrorHandlers(app);
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  context.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const step of ['begin', 'verify']) {
    const logs = [];
    const result = await runChangeEmail([step, '--input', 'credentials.json', '--base-url', base, '--code', '012345'], {
      readInput: async () => JSON.stringify(input), log: message => logs.push(message),
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(logs.join(''), /secret|012345/);
  }
  const bad = await fetch(`${base}/api/v2/accounts/change-email/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
  assert.equal(bad.status, 400);
  assert.equal(bad.headers.get('cache-control'), 'no-store');
  assert.equal((await bad.json()).code, 'INVALID_CHANGE_EMAIL');
});
