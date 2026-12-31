import { sendOperationError } from '../../http/operation-error.js';
import { mapWithConcurrency } from '../../../lib/sse.js';
import { wantsEventStream, runSseResponse } from '../batch/sse-runner.js';
import { normalizeAccountIds } from '../../services/account-selection.js';
import { normalizeProtocolPipelineMode, runProtocolLoginPipelineAccount } from '../../services/protocol-login-pipeline.js';
import { probeBrowserAccount } from '../../services/browser-session-probe.js';
import { withSessionTransport, checkSessionHealth } from '../../../../src/session-network.js';
import { requestSignal } from '../../services/request-scope.js';
import { monitorCoordinator } from '../../services/monitor-coordinator.js';
import { manualEmailCodeBroker, withManualEmailCodeInput } from '../../services/manual-email-code.js';

export function registerBrowserSessionProbeRoute(app, { requireAdmin, ensureDatabase, findAccountById, getSessionReloginConcurrency, protocolRequestNetwork, accountRequestNetwork, probeSessionThroughConfiguredProxy }) {
  app.post('/api/v2/accounts/monitor-lease', requireAdmin, async (req, res) => {
    try {
      await ensureDatabase();
      const accounts = normalizeAccountIds(req.body?.ids).map(findAccountById).filter(Boolean);
      if (req.body.action === 'release') {
        monitorCoordinator.release(accounts, req.body.monitorOwner);
        return res.json({ ok: true });
      }
      res.json({ ok: true, results: monitorCoordinator.claim(accounts, req.body.monitorOwner), ttlMs: monitorCoordinator.ttlMs });
    } catch (error) {
      if (!res.destroyed) sendOperationError(res, error);
    }
  });
  app.post('/api/v2/accounts/session-probe', requireAdmin, async (req, res) => {
    try {
      await ensureDatabase();
      const accounts = normalizeAccountIds(req.body?.ids).map(findAccountById).filter(Boolean);
      if (!accounts.length) throw new Error('请先选择要测活的账号');
      const concurrency = getSessionReloginConcurrency();
      const network = protocolRequestNetwork(req.body || {});
      const owner = req.body.monitorOwner;
      const results = await mapWithConcurrency(accounts, concurrency, async account => {
        const terminalReason = owner && monitorCoordinator.stopReason(account);
        if (terminalReason) return { id: account.id, health: 'monitor_stopped', terminalReason };
        const selected = accountRequestNetwork(account, network);
        const proxy = selected.proxyPool ?? '';
        const probe = () => probeBrowserAccount(account, {
          probeSession: current => probeSessionThroughConfiguredProxy(current.session_access_token, current.storage_state_json, current.fingerprint_json, { exactProxyUrl: proxy, direct: !proxy }),
          probeToken: token => withSessionTransport(options => checkSessionHealth(token, options), { pool: proxy, signal: requestSignal() }),
        });
        try {
          const result = owner ? await monitorCoordinator.run([account.email], owner, probe) : await probe();
          if (result.health === 'deactivated') monitorCoordinator.record(account, 'account_unavailable');
          return result;
        } catch (error) {
          if (error.code === 'MONITOR_LEASE_LOST') return { id: account.id, health: 'monitor_busy' };
          throw error;
        }
      });
      res.json({ ok: true, results, concurrency });
    } catch (error) {
      if (!res.destroyed) sendOperationError(res, error);
    }
  });
}

export function registerProtocolPipelineRoutes(app, { requireAdmin, ensureDatabase, findAccountById, getSessionReloginConcurrency, protocolRequestNetwork, runSessionHealthCheckForAccount, runAllWorkspaceCodexAuthForAccount, runBusinessCodexAuthForAccount, publicAccountView }) {
  app.post('/api/v2/accounts/email-code', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const result = manualEmailCodeBroker.submit(req.body || {});
    res.status(result.status || 200).json(result);
  });
  app.post('/api/v2/accounts/protocol-login-pipeline', requireAdmin, async (req, res) => {
    try {
      const manualEmailCode = req.body?.manualEmailCode === true && !req.body?.monitorOwner;
      if (manualEmailCode && !wantsEventStream(req)) {
        return res.status(400).json({ ok: false, error: '手动邮箱接码需要保持实时登录连接' });
      }
      await ensureDatabase();
      const ids = normalizeAccountIds(req.body?.ids);
      const accounts = ids.map(findAccountById).filter(Boolean);
      if (!accounts.length) throw new Error('请先选择要处理的账号');
      const concurrency = getSessionReloginConcurrency(req.body?.concurrency);
      const workspaceMode = normalizeProtocolPipelineMode(req.body?.workspaceMode);
      const workspaceId = String(req.body?.workspaceId || '').trim();
      if (workspaceMode === 'workspace' && !workspaceId) throw new Error('请输入要加入的工作区 ID');
      const requestNetwork = protocolRequestNetwork(req.body || {});
      const owner = req.body.monitorOwner;
      const execute = async (hooks = {}) => mapWithConcurrency(accounts, concurrency, async account => {
        const terminalReason = owner && monitorCoordinator.stopReason(account);
        if (terminalReason) {
          const result = { id: account.id, email: account.email, ok: false, skipped: true, terminalReason };
          hooks.done?.(result);
          return result;
        }
        const work = () => withManualEmailCodeInput(
          manualEmailCode && hooks.emailCodeInput ? () => hooks.emailCodeInput({ id: account.id, email: account.email }) : null,
          () => runProtocolLoginPipelineAccount(account, {
          workspaceMode, workspaceId, requireNonPersonal: req.body?.requireNonPersonal === true, hooks: { ...hooks, done: undefined },
          runSessionLogin: (current, options) => runSessionHealthCheckForAccount(current, {
            reloginOnInvalid: true, forceRelogin: true, loginOnly: true,
            ...options, ...requestNetwork,
          }),
          runAllWorkspaces: (current, options) => runAllWorkspaceCodexAuthForAccount(current, {
            ...options, ...requestNetwork,
          }),
          runTargetWorkspace: (current, options) => runBusinessCodexAuthForAccount(findAccountById(current.id) || current, {
            ...options, force: true, ...requestNetwork,
          }),
        }));
        let result;
        try {
          result = owner ? await monitorCoordinator.run([account.email], owner, work) : await work();
          // Already-open clients use terminalReason to exclude an account from
          // both the streamed progress fallback and the final retry selection.
          if (!result.ok && result.validationFailure?.code === 'EMAIL_VERIFICATION_REQUIRED') {
            result.terminalReason = 'email_verification_required';
          }
          if (!result.ok && !result.terminalReason && result.validationFailure?.retryable === false) {
            result.terminalReason = result.validationFailure.code === 'ACCOUNT_DEACTIVATED'
              ? 'account_unavailable' : 'validation_stopped';
          }
          if (result.terminalReason) monitorCoordinator.record(account, result.terminalReason);
          else if (result.ok) monitorCoordinator.record(account, '');
        } catch (error) {
          if (error.code !== 'MONITOR_LEASE_LOST') throw error;
          result = { id: account.id, email: account.email, ok: false, monitorBusy: true, skipped: true };
        }
        hooks.done?.(result);
        return result;
      });

      if (wantsEventStream(req)) {
        await runSseResponse(res, async sse => {
          sse.send('log', { msg: `开始账号级流水线，共 ${accounts.length} 个账号，固定并发=${concurrency}` });
          const results = await execute({
            start: data => sse.send('account_start', data),
            phase: data => sse.send('account_phase', data),
            log: data => sse.send('account_log', data),
            timing: data => sse.send('account_timing', data),
            done: data => sse.send('account_done', data),
            emailCodeInput: identity => manualEmailCodeBroker.wait({
              signal: requestSignal(),
              onRequired: challenge => sse.send('email_code_required', { ...identity, ...challenge }),
              onResolved: challenge => sse.send('email_code_resolved', { ...identity, ...challenge }),
            }),
          });
          sse.send('summary', {
            ok: true, concurrency, workspaceMode, ...(workspaceMode === 'workspace' ? { workspaceId } : {}), results,
            success: results.filter(item => item.ok).length,
            failed: results.filter(item => !item.ok).length,
            accounts: accounts.map(account => publicAccountView(findAccountById(account.id) || account)),
          });
          sse.send('done', { ok: true });
        });
        return;
      }
      const results = await execute();
      res.json({ ok: true, concurrency, workspaceMode, ...(workspaceMode === 'workspace' ? { workspaceId } : {}), results, success: results.filter(item => item.ok).length, failed: results.filter(item => !item.ok).length });
    } catch (error) {
      sendOperationError(res, error);
    }
  });
}
