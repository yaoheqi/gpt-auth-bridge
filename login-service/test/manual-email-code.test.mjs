import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { once } from 'node:events';
import { createManualEmailCodeBroker, manualEmailCodeBroker, manualEmailCodeEnabled,
  requestManualEmailCode, withManualEmailCodeInput } from '../src/services/manual-email-code.js';
import { createLoginChallengeMethods } from '../src/services/auth/flow/login-challenges.js';
import { registerProtocolPipelineRoutes } from '../src/api/routes/protocol-pipeline-routes.js';
import { browserRoutePolicy } from '../src/api/request-policy.js';
import { requests } from '../src/services/request-scope.js';

test('manual challenges isolate concurrent accounts, validate input, and accept one submission only', async () => {
  const broker = createManualEmailCodeBroker();
  const prompts = [];
  const first = broker.wait({ onRequired: row => prompts.push(row) });
  const second = broker.wait({ onRequired: row => prompts.push(row) });
  assert.equal(broker.size, 2);
  assert.equal(broker.submit({ challengeId: 'a'.repeat(64), code: '111111' }).status, 410);
  assert.equal(broker.submit({ challengeId: prompts[0].challengeId, code: '123' }).status, 400);
  assert.equal(broker.size, 2);
  assert.equal(broker.submit({ challengeId: prompts[1].challengeId, code: '222222' }).ok, true);
  assert.equal(await second, '222222');
  assert.equal(broker.submit({ challengeId: prompts[1].challengeId, code: '333333' }).status, 410);
  broker.submit({ challengeId: prompts[0].challengeId, code: '111111' });
  assert.equal(await first, '111111');
  assert.equal(broker.size, 0);
});

test('cancel, deadline and request abort remove the ephemeral challenge', async () => {
  const broker = createManualEmailCodeBroker({ timeoutMs: 15 });
  let challenge;
  const cancelled = broker.wait({ onRequired: row => { challenge = row; } });
  const rejected = assert.rejects(cancelled, { code: 'EMAIL_CODE_MANUAL_CANCELLED' });
  broker.submit({ challengeId: challenge.challengeId, cancel: true });
  await rejected;
  await assert.rejects(broker.wait(), { code: 'EMAIL_CODE_MANUAL_TIMEOUT' });
  const controller = new AbortController();
  const aborted = broker.wait({ signal: controller.signal });
  const stopped = assert.rejects(aborted, { name: 'AbortError' });
  controller.abort();
  await stopped;
  assert.equal(broker.size, 0);
});

test('manual input is scoped to its own async account, not a global preference', async () => {
  assert.equal(manualEmailCodeEnabled(), false);
  const output = await Promise.all(['111111', '222222'].map(value =>
    withManualEmailCodeInput(async () => value, async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      assert.equal(manualEmailCodeEnabled(), true);
      return requestManualEmailCode();
    })));
  assert.deepEqual(output, ['111111', '222222']);
  assert.equal(manualEmailCodeEnabled(), false);
});

test('a three-field account submits the manual code through its existing transport without reading an API', async () => {
  const submitted = [], logs = [];
  const methods = createLoginChallengeMethods({
    readEmailCodeApi: () => assert.fail('manual mode must not read the API'),
    waitForEmailCode: () => assert.fail('manual mode must not poll the API'),
  });
  const flow = { ...methods, account: { email: 'fixture@example.test' }, passwordSubmitted: true,
    assertPasswordTotpCredentials() {}, assertSupportedAuthStep() {},
    browserHeaders: value => value, log: text => logs.push(text),
    fetch: async (url, init) => {
      submitted.push({ url, body: JSON.parse(init.body) });
      return Response.json({ continue_url: '/consent' });
    } };
  const result = await withManualEmailCodeInput(async () => '012345',
    () => flow.preferPasswordLoginStep({ continueUrl: 'https://auth.openai.com/email-verification' }));
  assert.match(result.continueUrl, /consent$/);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].body, { code: '012345' });
  assert.doesNotMatch(logs.join(' '), /012345/);
});

test('manual endpoint policy does not allocate or return an account snapshot', () => {
  assert.deepEqual(browserRoutePolicy('/api/v2/accounts/email-code', 'POST'), { context: false });
});

test('the real SSE route pauses, accepts the six-digit code, and resumes the original work', async t => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    requests.run({ controller }, next);
  });
  let handled = 0;
  const account = { id: 'fixture-manual', email: 'manual@example.test', password: 'fixture-password',
    two_factor_secret: 'JBSWY3DPEHPK3PXP' };
  registerProtocolPipelineRoutes(app, {
    requireAdmin: (_req, _res, next) => next(), ensureDatabase: async () => {},
    findAccountById: () => account, getSessionReloginConcurrency: () => 2,
    protocolRequestNetwork: () => ({}), publicAccountView: () => ({}),
    runAllWorkspaceCodexAuthForAccount: async () => {
      handled++;
      assert.equal(await requestManualEmailCode(), '012345');
      return { ok: true, personalOk: true, businessSuccess: 0 };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + '/api/v2/accounts/protocol-login-pipeline', {
    method: 'POST', headers: { 'Content-Type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify({ ids: [account.id], workspaceMode: 'all', manualEmailCode: true }),
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '', challenge;
  while (!challenge) {
    const row = await reader.read();
    assert.equal(row.done, false);
    text += decoder.decode(row.value);
    const match = text.match(/event: email_code_required\ndata: ([^\n]+)\n/);
    if (match) challenge = JSON.parse(match[1]);
  }
  assert.equal(challenge.email, account.email);
  assert.equal(manualEmailCodeBroker.size, 1);
  const submit = await fetch(base + '/api/v2/accounts/email-code', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeId: challenge.challengeId, code: '012345' }),
  });
  assert.equal(submit.status, 200);
  while (true) {
    const row = await reader.read();
    if (row.done) break;
    text += decoder.decode(row.value);
  }
  assert.match(text, /event: summary/);
  assert.match(text, /"success":1/);
  assert.doesNotMatch(text, /012345|fixture-password|JBSWY3DPEHPK3PXP/);
  assert.equal(handled, 1);
  assert.equal(manualEmailCodeBroker.size, 0);
});
