"""Real UI -> SSE -> manual broker -> same flow, with synthetic upstream only."""
import json
import os
from pathlib import Path
import socket
import subprocess
import time
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[1]
with socket.socket() as probe:
    probe.bind(('127.0.0.1', 0))
    port = probe.getsockname()[1]
url = f'http://127.0.0.1:{port}'
process = subprocess.Popen(['node', 'tests/manual-email-browser-server.mjs'], cwd=ROOT,
    env={**os.environ, 'PORT': str(port)}, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def stats():
    with urlopen(url + '/test/stats') as response:
        return json.load(response)


try:
    for _ in range(100):
        try:
            stats()
            break
        except OSError:
            if process.poll() is not None:
                raise RuntimeError(process.stderr.read().decode())
            time.sleep(.1)
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context()
        page = context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(url, wait_until='networkidle')
        assert not errors, errors
        page.locator('.top-nav [data-format="protocol-login"]').click()
        toggle = page.locator('#login-manual-email-code')
        expect(toggle).not_to_be_checked()
        assert page.evaluate("""() => !!(document.querySelector('#manual-email-code-toggle')
            .compareDocumentPosition(document.querySelector('.monitor-controls')) & Node.DOCUMENT_POSITION_FOLLOWING)""")
        toggle.check()
        page.locator('#login-accounts').fill(
            'one@example.test----fixture-password----JBSWY3DPEHPK3PXP\n'
            'two@example.test----fixture-password----JBSWY3DPEHPK3PXP')
        page.locator('#start-protocol-login').click()
        forms = page.locator('.manual-email-form')
        expect(forms).to_have_count(2)
        (ROOT / 'output').mkdir(exist_ok=True)
        page.locator('#manual-email-inputs').screenshot(path=str(ROOT / 'output/manual-email-desktop.png'))
        page.set_viewport_size({'width': 390, 'height': 844})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        page.locator('#manual-email-inputs').screenshot(path=str(ROOT / 'output/manual-email-mobile.png'))
        page.set_viewport_size({'width': 1280, 'height': 900})
        expect(toggle).to_be_disabled()
        first = forms.filter(has_text='one@example.test')
        second = forms.filter(has_text='two@example.test')
        first.locator('input').fill('012345')
        # Snapshotting normal input events must not retain entered codes or challenge IDs.
        snapshot = page.evaluate('async () => JSON.stringify(await browserWorkspace.read())')
        assert '012345' not in snapshot
        challenge_input_id = first.locator('input').get_attribute('id')
        assert challenge_input_id not in snapshot
        first.get_by_role('button', name='提交验证码').click()
        expect(first).to_have_count(0)
        expect(second).to_have_count(1)
        second.get_by_role('button', name='取消此账号').click()
        expect(page.locator('#login-status')).to_contain_text('全部流程完成')
        expect(page.locator('#login-status')).to_contain_text('成功 1')
        expect(page.locator('#manual-email-inputs')).to_be_hidden()
        expect(page.locator('#start-protocol-login')).to_have_text('开始获取全部 RT')
        assert stats() == {'pending': 0, 'received': 1, 'logins': 2}
        page.reload(wait_until='networkidle')
        expect(toggle).to_be_checked()
        expect(forms).to_have_count(0)
        # A refresh must release a pending resolver and never replay login.
        page.locator('#login-accounts').fill('one@example.test----fixture-password----JBSWY3DPEHPK3PXP')
        page.locator('#start-protocol-login').click()
        expect(forms).to_have_count(1)
        page.reload(wait_until='networkidle')
        for _ in range(50):
            if stats()['pending'] == 0:
                break
            time.sleep(.05)
        assert stats()['pending'] == 0
        assert stats()['logins'] == 3
        # Default-off behavior remains the existing non-manual login path.
        toggle.uncheck()
        page.locator('#start-protocol-login').click()
        expect(page.locator('#login-status')).to_contain_text('全部流程完成')
        expect(forms).to_have_count(0)
        assert stats()['logins'] == 4
        assert not errors, errors
        toggle.check()
        page.locator('#start-protocol-login').click()
        expect(forms).to_have_count(1)
        page.locator('#clear-login-data').click()
        expect(page.locator('#manual-email-inputs')).to_be_hidden()
        for _ in range(50):
            if stats()['pending'] == 0:
                break
            time.sleep(.05)
        assert stats()['pending'] == 0
        expect(toggle).to_be_checked()
        page.set_viewport_size({'width': 390, 'height': 844})
        page.reload(wait_until='networkidle')
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        context.close()
        browser.close()
    print('Manual email: default off, placement, concurrent input/cancel, secret-free snapshot, refresh cancellation, opt-out and mobile: PASS')
finally:
    process.terminate()
    process.wait(timeout=10)
