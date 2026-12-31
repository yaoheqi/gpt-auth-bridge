import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeProtocolPipelineMode, runProtocolLoginPipelineAccount, runAllWorkspaceCodexAuth } from '../src/services/protocol-login-pipeline.js';
import { executions } from '../src/services/request-scope.js';
import { validationFailureHint, validationFailureLabel } from '../../docs/validation-failure.js';

const account = { id: 'account-1', email: 'fixture@example.com', password: 'fixture-password', two_factor_secret: 'JBSWY3DPEHPK3PXP' };

test('cancelled non-personal acquisition never starts another attempt', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(executions.run({ signal: controller.signal }, () => runProtocolLoginPipelineAccount(account, {
    workspaceMode: 'all', requireNonPersonal: true,
    runAllWorkspaces: async () => { calls++; controller.abort(); throw controller.signal.reason; },
  })), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('requiring a workspace never relabels phone, network or callback errors as missing membership or replays login', async () => {
  for (const workspaceMode of ['all', 'session', 'workspace']) {
    for (const error of ['Codex OAuth 仍要求手机验证，已按要求禁止新接码: /add-phone',
      'network timeout', 'OAuth跳转未到达callback', '返回的 RT 不属于所选非个人工作区']) {
      let calls = 0;
      const fail = async () => { calls++; throw new Error(error); };
      const result = await runProtocolLoginPipelineAccount(account, {
        workspaceMode, workspaceId: 'business-1', requireNonPersonal: true,
        runSessionLogin: fail, runAllWorkspaces: fail, runTargetWorkspace: fail,
      });
      assert.equal(calls, 1, error);
      assert.equal(result.error, error);
      assert.equal(result.attempts, 1);
    }
  }
});

test('required non-personal workspace retries Session and all-workspace modes at most three times and stops on success', async () => {
  for (const workspaceMode of ['session', 'all']) {
    for (const succeedsAt of [2, 3, 4]) {
      let calls = 0;
      const run = async (_account, options) => {
        assert.equal(options.requireNonPersonal, true);
        calls++;
        return { ok: calls === succeedsAt, nonPersonalOk: calls === succeedsAt, businessSuccess: calls === succeedsAt ? 1 : 0, error: '未获取到非个人工作区' };
      };
      const result = await runProtocolLoginPipelineAccount(account, { workspaceMode, requireNonPersonal: true, runSessionLogin: run, runAllWorkspaces: run });
      assert.equal(calls, Math.min(succeedsAt, 3));
      assert.equal(result.attempts, calls);
      assert.equal(result.ok, succeedsAt <= 3);
    }
  }
});

test('required target workspace retries the complete Session and authorization attempt at most three times', async () => {
  for (const succeedsAt of [2, 3, 4]) {
    let sessionCalls = 0;
    let workspaceCalls = 0;
    const result = await runProtocolLoginPipelineAccount(account, {
      workspaceMode: 'workspace',
      workspaceId: 'business-1',
      requireNonPersonal: true,
      runSessionLogin: async () => { sessionCalls++; return { ok: true }; },
      runTargetWorkspace: async () => {
        workspaceCalls++;
        return { ok: workspaceCalls === succeedsAt, error: '工作区尚不可用' };
      },
    });
    assert.equal(sessionCalls, Math.min(succeedsAt, 3));
    assert.equal(workspaceCalls, Math.min(succeedsAt, 3));
    assert.equal(result.attempts, workspaceCalls);
    assert.equal(result.ok, succeedsAt <= 3);
  }
});

test('required non-personal workspace stops immediately on definitive credential rejection', async () => {
  let calls = 0;
  const result = await runProtocolLoginPipelineAccount(account, { workspaceMode: 'all', requireNonPersonal: true,
    runAllWorkspaces: async () => { calls++; throw new Error('invalid_username_or_password'); } });
  assert.equal(calls, 1);
  assert.equal(result.terminalReason, 'password_invalid');
});

test('all login modes return terminal reasons for explicit credential rejections only', async () => {
  for (const workspaceMode of ['session', 'all', 'workspace']) {
    for (const [error, reason] of [['invalid_username_or_password', 'password_invalid'], ['MFAVerify: invalid_code', 'totp_invalid'], ['account_deleted', 'account_unavailable'], ['MFA HTTP 403', undefined]]) {
      const fail = async () => { throw new Error(error); };
      const result = await runProtocolLoginPipelineAccount(account, {
        workspaceMode, workspaceId: 'business-1',
        runSessionLogin: fail, runAllWorkspaces: fail, runTargetWorkspace: fail,
      });
      assert.equal(result.terminalReason, reason);
    }
  }
});

test('every login mode rejects incomplete credentials before starting its flow', async () => {
  for (const workspaceMode of ['session', 'all', 'workspace']) {
    for (const extra of [
      { session_access_token: 'session-token' },
    ]) {
      const input = { id: account.id, email: 'fixture@example.com', ...extra };
      let completed = 0;
      const result = await runProtocolLoginPipelineAccount(input, {
        workspaceMode,
        workspaceId: 'business-1',
        runSessionLogin: () => assert.fail('must reject before Web login'),
        runAllWorkspaces: () => assert.fail('must reject before Codex login'),
        runTargetWorkspace: () => assert.fail('must reject before workspace auth'),
        hooks: { done: () => { completed++; } },
      });
      assert.equal(result.ok, false);
      assert.match(result.error, /密码和TOTP/);
      assert.equal(completed, 1);
    }
  }
});

test('Session mode runs Web login only and reports the actual Session outcome', async () => {
  for (const ok of [true, false]) {
    const events = [];
    const result = await runProtocolLoginPipelineAccount(account, {
      workspaceMode: 'session',
      runSessionLogin: async (current, { onLog }) => {
        assert.equal(current, account);
        onLog({ msg: 'web-login' });
        return { ok, error: ok ? '' : 'login failed' };
      },
      runAllWorkspaces: () => assert.fail('Session mode must not request RT'),
      hooks: { start: data => events.push(data.phase), log: data => events.push(data.phase), done: data => events.push(data.ok) },
    });
    assert.equal(result.ok, ok);
    assert.equal(result.sessionOk, ok);
    assert.equal(result.personalOk, false);
    assert.deepEqual(events, ['protocol', 'protocol', ok]);
  }
});

test('target workspace mode establishes a Session and then authorizes only the requested workspace', async () => {
  const events = [];
  const result = await runProtocolLoginPipelineAccount(account, {
    workspaceMode: 'workspace',
    workspaceId: 'business-2',
    runSessionLogin: async (_current, { requireNonPersonal, onLog }) => {
      assert.equal(requireNonPersonal, false);
      onLog({ msg: 'web-login' });
      return { ok: true };
    },
    runTargetWorkspace: async (_current, { workspaceId, onLog }) => {
      assert.equal(workspaceId, 'business-2');
      onLog({ msg: 'workspace-auth' });
      return { ok: true };
    },
    runAllWorkspaces: () => assert.fail('target mode must not authorize every workspace'),
    hooks: {
      start: data => events.push(data.phase),
      phase: data => events.push(data.phase),
      log: data => events.push(data.phase),
    },
  });
  assert.deepEqual(events, ['protocol', 'protocol', 'business', 'business']);
  assert.equal(result.ok, true);
  assert.equal(result.sessionOk, true);
  assert.equal(result.businessSuccess, 1);
  assert.equal(result.workspaceId, 'business-2');
});

test('all-workspace mode, including the retired personal alias, never runs Web login', async () => {
  for (const workspaceMode of ['all', 'personal', undefined]) {
    const events = [];
    assert.equal(normalizeProtocolPipelineMode(workspaceMode), 'all');
    const result = await runProtocolLoginPipelineAccount(account, {
      workspaceMode,
      runSessionLogin: () => assert.fail('RT mode must not request Web Session'),
      runAllWorkspaces: async (_current, { onPhase, onLog }) => {
        onPhase('business');
        onLog({ phase: 'business', msg: 'workspace auth' });
        return { ok: true, sessionOk: false, personalOk: true, businessSuccess: 2 };
      },
      hooks: { start: data => events.push(data.phase), phase: data => events.push(data.phase), log: data => events.push(data.phase) },
    });
    assert.deepEqual(events, ['codex', 'business', 'business']);
    assert.equal(result.sessionOk, false);
    assert.equal(result.businessSuccess, 2);
  }
});

function fixture({ workspaces = ['business-1', 'business-2'], failed = '' } = {}) {
  const calls = [];
  const flow = {
    discoveredWorkspaces: [{ id: 'personal', kind: 'personal' }, ...workspaces.map(id => ({ id, kind: 'business' }))],
    run: async () => { calls.push('login'); return { refresh_token: 'personal-rt', account_id: 'personal' }; },
    exportCookieStorageState: async () => '{"cookies":[]}',
    loginCodexWithPhone: async options => {
      assert.equal(options.preserveAuthSession, true);
      assert.equal(flow.forbidPhoneChallenge, true);
      const id = flow.workspaceSelection.workspaceId;
      calls.push(id);
      if (id === failed) throw new Error('workspace unavailable');
      return { refresh_token: `rt-${id}`, account_id: id };
    },
    dispose: async () => calls.push('dispose'),
    log: () => {},
  };
  const options = {
    flow,
    persistPersonal: async () => calls.push('save-personal'),
    persistBusiness: async (record, id) => { assert.equal(record.account_id, id); calls.push(`save-${id}`); },
    persistCookies: async () => calls.push('save-cookies'),
  };
  return { flow, calls, options };
}

test('one Codex login processes personal then every unique workspace even if cookies change', async () => {
  const { calls, options } = fixture({ workspaces: ['business-1', 'business-1', 'business-2'] });
  const phases = [];
  const result = await runAllWorkspaceCodexAuth({ ...options, onPhase: phase => phases.push(phase) });
  assert.deepEqual(phases, ['codex', 'workspace_catalog', 'business']);
  assert.equal(result.ok, true);
  assert.equal(result.sessionOk, false);
  assert.equal(result.personalOk, true);
  assert.equal(result.businessTotal, 2);
  assert.equal(result.businessSuccess, 2);
  assert.deepEqual(calls, ['login', 'save-personal', 'save-cookies', 'business-1', 'save-business-1', 'business-2', 'save-business-2', 'save-cookies', 'dispose']);
});

test('a confirmed personal-only workspace saves once and completes without another grant', async () => {
  for (const accountId of ['personal', undefined]) {
    const { options, flow, calls } = fixture({ workspaces: [] });
    flow.run = async () => { calls.push('login'); return { refresh_token: 'fixture', account_id: accountId }; };
    const phases = [];
    const result = await runAllWorkspaceCodexAuth({ ...options, onPhase: phase => phases.push(phase) });
    assert.deepEqual(phases, ['codex', 'workspace_catalog']);
    assert.equal(result.ok, true);
    assert.equal(result.personalOk, true);
    assert.equal(result.businessTotal, 0);
    assert.deepEqual(calls, ['login', 'save-personal', 'save-cookies', 'dispose']);
  }
});

test('ambiguous workspace ownership defaults to personal unless non-personal ownership is required', async () => {
  const personal = { id: 'p', kind: 'personal' };
  const team = { id: 't', kind: 'business' };
  const cases = [
    { catalog: [personal, team], returned: '', selected: '' },
    { catalog: [personal, team], returned: 'p', selected: 't' },
    { catalog: [personal, { id: 'p', kind: 'business' }], returned: 'p' },
    { catalog: [{ id: 'p', kind: 'personal', structure: 'workspace' }], returned: 'p' },
    { catalog: [{ id: 'p', kind: 'unknown' }], returned: 'p' },
    { catalog: [personal], returned: 'unlisted' },
  ];
  for (const requireNonPersonal of [false, true]) {
    for (const { catalog, returned, selected } of cases) {
      const { options, flow, calls } = fixture();
      flow.requireNonPersonal = requireNonPersonal;
      flow.discoveredWorkspaces = catalog;
      flow.selectedWorkspaceId = selected;
      flow.run = async () => ({ refresh_token: 'personal-rt', account_id: returned });
      const result = await runAllWorkspaceCodexAuth(options);
      assert.equal(result.ok, !requireNonPersonal);
      assert.equal(result.personalOk, !requireNonPersonal);
      assert.equal(result.businessSuccess, 0);
      if (requireNonPersonal) assert.equal(validationFailureLabel(result), '工作区归属待确认');
      else assert.equal(result.workspaceOwnership, 'personal');
      assert.deepEqual(calls, requireNonPersonal ? ['dispose'] : ['save-personal', 'save-cookies', 'dispose']);
    }
  }
});

test('a subsequent workspace cannot reuse the RT already saved for the personal workspace', async () => {
  const { options, flow, calls } = fixture({ workspaces: ['business-1'] });
  flow.loginCodexWithPhone = async () => ({ account_id: 'business-1', refresh_token: ' personal-rt ' });
  const result = await runAllWorkspaceCodexAuth(options);
  assert.equal(result.ok, false);
  assert.equal(result.personalOk, true);
  assert.equal(result.businessSuccess, 0);
  assert.equal(calls.includes('save-business-1'), false);
});

test('an unavailable catalog only blocks login when a non-personal workspace is required', async () => {
  const cases = [
    [null, 'WORKSPACE_SESSION_MISSING', '缺少工作区会话信息'],
    [[], 'EMPTY_CATALOG', '工作区列表为空'],
    ['invalid-cookie', 'WORKSPACE_SESSION_INVALID', '工作区会话信息不可解析'],
  ];
  for (const requireNonPersonal of [false, true]) {
    for (const [catalog, reason, detail] of cases) {
      const { flow, calls, options } = fixture();
      flow.requireNonPersonal = requireNonPersonal;
      flow.discoveredWorkspaces = Array.isArray(catalog) ? catalog : null;
      if (catalog === 'invalid-cookie') {
        flow.exportCookieStorageState = async () => JSON.stringify({ cookies: [{ name: 'oai-client-auth-session', value: 'invalid' }] });
      }
      const phases = [];
      const result = await runProtocolLoginPipelineAccount(account, {
        workspaceMode: 'all', requireNonPersonal,
        runAllWorkspaces: () => runAllWorkspaceCodexAuth({ ...options, onPhase: phase => phases.push(phase) }),
      });
      assert.deepEqual(phases, ['codex', 'workspace_catalog']);
      assert.equal(result.ok, !requireNonPersonal);
      if (requireNonPersonal) {
        assert.equal(result.phase, 'workspace_catalog');
        assert.deepEqual(result.validationFailure, { code: 'WORKSPACE_CATALOG_UNAVAILABLE', retryable: false, reason });
        assert.equal(validationFailureLabel(result), '工作区归属待确认');
        assert.ok(validationFailureHint(result).includes(detail));
      } else {
        assert.equal(result.phase, 'done');
        assert.equal(result.workspaceOwnership, 'personal');
        assert.equal(result.validationFailure, undefined);
      }
      assert.equal(result.personalOk, !requireNonPersonal);
      assert.equal(result.businessSuccess, 0);
      assert.deepEqual(calls, requireNonPersonal ? ['login', 'dispose'] : ['login', 'save-personal', 'save-cookies', 'dispose']);
    }
  }
});

test('workspace failure does not stop the remaining workspaces or conceal partial results', async () => {
  const { options, calls } = fixture({ failed: 'business-1' });
  const result = await runAllWorkspaceCodexAuth(options);
  assert.equal(result.ok, false);
  assert.equal(result.personalOk, true);
  assert.equal(result.businessSuccess, 1);
  assert.match(result.error, /business-1/);
  assert.ok(calls.includes('save-business-2'));
  assert.equal(calls.at(-1), 'dispose');
});

test('login and persistence failures fail explicitly and release the flow', async () => {
  for (const failure of ['login', 'persistence']) {
    const { options, flow, calls } = fixture();
    if (failure === 'login') flow.run = async () => { throw new Error('login failed'); };
    if (failure === 'persistence') options.persistCookies = async () => { throw new Error('disk full'); };
    const result = await runAllWorkspaceCodexAuth(options);
    assert.equal(result.ok, false);
    assert.equal(result.sessionOk, false);
    assert.equal(result.personalOk, failure === 'persistence');
    assert.equal(result.businessSuccess, 0);
    assert.equal(calls.at(-1), 'dispose');
    assert.ok(result.error);
  }
});
