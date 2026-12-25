// Test-only server: real UI, broker and pipeline; synthetic authentication boundary.
import express from 'express';
import { requests } from '../login-service/src/services/request-scope.js';
import { registerProtocolPipelineRoutes } from '../login-service/src/api/routes/protocol-pipeline-routes.js';
import { manualEmailCodeBroker, manualEmailCodeEnabled, requestManualEmailCode } from '../login-service/src/services/manual-email-code.js';
import { splitPasswordTotpLine } from '../docs/login-account-format.js';
import { validationFailureFields } from '../docs/validation-failure.js';
import { createLoginChallengeMethods } from '../login-service/src/services/auth/flow/login-challenges.js';
import { fileURLToPath } from 'node:url';

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  requests.run({ controller }, next);
});
let current = [], received = 0, logins = 0;
app.get('/api/system/config', (_req, res) => res.json({ taskConcurrency: 20, totpResetProtocolVersion: 2 }));
app.get('/test/stats', (_req, res) => res.json({ pending: manualEmailCodeBroker.size, received, logins }));
app.get('/vendor/markdown-it.min.js', (_req, res) =>
  res.sendFile(fileURLToPath(new URL('../node_modules/markdown-it/dist/markdown-it.min.js', import.meta.url))));
app.post('/api/v2/accounts/import', (req, res) => {
  current = String(req.body.text).split(/\r?\n/).filter(Boolean).map((line, index) => {
    const parts = splitPasswordTotpLine(line);
    return { id: String(index + 1), email: parts[0], password: parts[1], two_factor_secret: parts[2] };
  });
  res.json({ ok: true, rows: current, browserState: { accounts: current } });
});
app.post('/api/v2/accounts/export-sub2api', (_req, res) => res.json({
  ok: true, data: { accounts: [{ credentials: { refresh_token: 'synthetic-fixture-rt' } }] },
}));
registerProtocolPipelineRoutes(app, {
  requireAdmin: (_req, _res, next) => next(), ensureDatabase: async () => {},
  findAccountById: id => current.find(row => row.id === id),
  getSessionReloginConcurrency: () => 20, protocolRequestNetwork: () => ({}),
  publicAccountView: account => account,
  runAllWorkspaceCodexAuthForAccount: async (account, { onLog }) => {
    logins++;
    if (!manualEmailCodeEnabled()) return { ok: false, validationFailure: { code: 'EMAIL_VERIFICATION_REQUIRED', retryable: false } };
    const flow = {
      ...createLoginChallengeMethods(),
      account, browserHeaders: value => value, log: msg => onLog({ msg }), assertSupportedAuthStep() {},
      fetch: async (_url, init) => {
        if (JSON.parse(init.body).code !== '012345') return Response.json({ error: { code: 'invalid_code' } }, { status: 400 });
        received++;
        return Response.json({ continue_url: '/consent' });
      },
    };
    try {
      await flow.emailCodeVerify({});
      return { ok: true, personalOk: true, businessSuccess: 0 };
    } catch (error) { return { ok: false, error: error.message, ...validationFailureFields(error) }; }
  },
});
app.use(express.static(fileURLToPath(new URL('../docs/', import.meta.url))));
app.use('/src', express.static(fileURLToPath(new URL('../src/', import.meta.url))));
app.listen(Number(process.env.PORT), '127.0.0.1');
