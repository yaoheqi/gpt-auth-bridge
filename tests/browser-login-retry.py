"""Exercise the real login page and encrypted storage with synthetic results only."""
import json
from playwright.sync_api import expect


def check_login_retry(browser, url):
    context = browser.new_context(permissions=['clipboard-read', 'clipboard-write'])
    page = context.new_page()
    requests, errors = [], []
    page.on('pageerror', lambda error: errors.append(str(error)))
    accounts = [{'id': str(i), 'email': f'fixture-{i}@example.test'} for i in range(12)]
    lines = '\n'.join(row['email'] + '----fixture----JBSWY3DPEHPK3PXP' for row in accounts)
    failure = {'code': 'EMAIL_VERIFICATION_REQUIRED', 'retryable': False}

    def pipeline(route):
        ids = route.request.post_data_json['ids']
        requests.append(ids)
        results = [{**accounts[int(i)], 'ok': False, 'validationFailure': failure} for i in ids]
        events = [('account_done', row) for row in results]
        events.append(('summary', {'ok': True, 'success': 0, 'failed': len(ids), 'results': results}))
        route.fulfill(content_type='text/event-stream', body=''.join(
            f'event: {name}\ndata: {json.dumps(data)}\n\n' for name, data in events))

    context.route('**/api/v2/accounts/protocol-login-pipeline', pipeline)
    context.route('**/api/v2/accounts/import', lambda route: route.abort())
    try:
        page.goto(url, wait_until='networkidle')
        # Older versions persisted all 12 IDs, even after a verification challenge.
        page.evaluate('''async ({accounts, failure, lines}) => {
            const state = (await browserWorkspace.read())?.state || {};
            state.format = 'protocol-login';
            state.browserAccounts = accounts;
            state.loginRetry = {ids: accounts.map(a => a.id), accounts,
                inputEmails: accounts.map(a => a.email), workspaceMode: 'all',
                requireNonPersonal: document.querySelector('#login-require-non-personal').checked};
            state.loginLastResponse = {results: accounts.map((a, i) => ({...a, ok: false,
                ...(i < 9 ? {validationFailure: failure} : {error: 'network timeout'})}))};
            state.loginProgress = accounts.map((a, i) => [a.email, {...a, stage: 3, order: i,
                status: 'error', logs: [], workspaceMode: 'all',
                ...(i === 9 ? {validationFailure: failure} : {})}]);
            state.monitorRetries = {'9': {attempts: 1, after: 0}};
            await browserWorkspace.save({state, fields: [{id: 'login-accounts', value: lines}]}, {barrier: true});
        }''', {'accounts': accounts, 'failure': failure, 'lines': lines})
        page.reload(wait_until='networkidle')
        button = page.locator('#start-protocol-login')
        expect(button).to_have_text('重试失败账号 (2)')
        expect(page.locator('#login-status')).to_contain_text('已从重试名单移除 10 个需要邮箱验证的账号')
        saved = page.evaluate('async () => (await browserWorkspace.read()).state')
        assert saved['loginRetry']['ids'] == ['10', '11']
        assert saved['loginRetry']['accounts'] == accounts[10:]
        assert len(saved['loginRetry']['inputEmails']) == 12
        assert not saved['monitorRetries']
        assert saved['monitorStopped']['9'] == 'email_verification_required'
        assert not requests
        copy_button = page.locator('#copy-login-failed')
        expect(copy_button).to_be_enabled()
        copy_button.click()
        expected_retry_lines = '\n'.join(lines.splitlines()[10:])
        copied = page.evaluate('() => navigator.clipboard.readText()')
        assert copied.splitlines() == expected_retry_lines.splitlines(), repr(copied)
        expect(page.locator('#login-status')).to_contain_text('已复制 2 个失败账号')
        button.click()
        expect(page.locator('#login-status')).to_contain_text('失败 2')
        expect(page.locator('#login-status')).to_contain_text('2 个账号需要邮箱验证，已排除重试')
        expect(button).to_have_text('开始获取全部 RT')
        expect(page.locator('.login-account-stage').first).to_have_text('需要邮箱验证')
        assert requests == [['10', '11']]
        page.wait_for_function('async () => (await browserWorkspace.read()).state.loginRetry === null')
        page.reload(wait_until='networkidle')
        expect(button).to_have_text('开始获取全部 RT')
        assert len(requests) == 1
        assert not errors, errors
    finally:
        context.close()
