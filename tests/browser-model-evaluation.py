import base64
import json
import os
import socket
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen
from playwright.sync_api import sync_playwright, expect
from browser_evaluation_push import check_evaluation_push
from browser_evaluation_logout import check_evaluation_logout, check_non_personal_control
from browser_evaluation_copy import check_evaluation_copy
from browser_push_smoke import SUB2_DEFAULTS

ROOT = Path(__file__).resolve().parents[1]
PARTIAL = '<html><body><svg width="1024" height="768" viewBox="0 0 1024 768"><rect width="1024" height="768" fill="#edf5f8"/><text x="72" y="100" font-size="30" fill="#24505a">Pelican in motion</text><g stroke="#24505a" stroke-width="8" fill="none"><circle cx="320" cy="540" r="100"/><circle cx="700" cy="540" r="100"/><path d="M320 540 440 340 550 540H320m120-200 260 200-80-260h-70"/></g>'
TAIL = '<g fill="white" stroke="#24505a" stroke-width="6"><ellipse cx="470" cy="285" rx="90" ry="55"/><path d="M500 260q20-160 100-130q50 35-10 90l-40 90"/></g><path d="m600 165 150 35-160 25" fill="#eab865" stroke="#9f722d" stroke-width="4"/><circle cx="595" cy="154" r="7" fill="#142126"/><path d="m465 330 35 90 60 50" stroke="#eab865" stroke-width="14" fill="none"><animateTransform attributeName="transform" type="rotate" values="-8 465 330;8 465 330;-8 465 330" dur="1s" repeatCount="indefinite"/></path></svg></body></html>'
HTML = PARTIAL + TAIL
HTML = HTML.replace('<body>', '<body><style>@keyframes pulse{to{opacity:.4}} #css-motion{animation:pulse 3s infinite alternate}</style><script>window.untrustedScriptExecuted=true</script>').replace('<ellipse ', '<ellipse id="css-motion" ', 1)


def main():
    release = threading.Event()
    upstream_requests = []
    candy_answer = '21'

    class Upstream(BaseHTTPRequestHandler):
        def handle(self):
            try:
                super().handle()
            except (ConnectionResetError, ConnectionAbortedError):
                pass

        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            upstream_requests.append((self.path, self.headers.get('Authorization'), body))
            chat = 'messages' in body
            prompt = body['messages'][0]['content'] if chat else body['input'][0]['content'][0]['text']
            pelican = 'SVG' in prompt
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()

            def send(event):
                self.wfile.write(('data: ' + json.dumps(event, ensure_ascii=False) + '\n\n').encode())
                self.wfile.flush()

            try:
                text = PARTIAL if pelican else f'推理过程\n答案：{candy_answer}'
                send({'choices': [{'index': 0, 'delta': {'content': text}}]} if chat else {'type': 'response.output_text.delta', 'delta': text})
                if pelican:
                    release.wait(20)
                    send({'choices': [{'index': 0, 'delta': {'content': TAIL}}]} if chat else {'type': 'response.output_text.delta', 'delta': TAIL})
                if chat:
                    send({'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}], 'usage': {'completion_tokens': 88}})
                else:
                    # Candy providers may omit repeated text after already streaming the full answer.
                    send({'type': 'response.completed', 'response': {'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': HTML}]}] if pelican else [], 'usage': {'output_tokens': 88}}})
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

    upstream = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    url = f'http://127.0.0.1:{port}'
    with tempfile.TemporaryDirectory(prefix='model-evaluation-test-') as runtime:
        env = {**os.environ, 'SKIP_DOTENV': '1', 'NODE_ENV': 'development', 'CONTAINER': 'false',
               'HOST': '127.0.0.1', 'PORT': str(port), 'RUNTIME_DIR': runtime, 'TASK_CONCURRENCY': '10', 'OPENAI_PROXY_URL': ''}
        child = subprocess.Popen(['node', 'server.js'], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        try:
            for _ in range(300):
                if child.poll() is not None:
                    raise RuntimeError(child.stderr.read().decode())
                try:
                    with urlopen(url + '/api/ready', timeout=0.5) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError('startup timed out')
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True)
                check_evaluation_push(browser, url)
                check_evaluation_copy(browser, url)
                check_evaluation_logout(browser, url)
                check_non_personal_control(browser, url)
                page = browser.new_page(viewport={'width': 1440, 'height': 1100})
                errors, requests = [], []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.route('**/api/session-health', lambda route: route.fulfill(json={'results': [
                    {'status': 200, 'usage': {'planType': 'plus'}}, {'status': 401}, {'status': 200},
                    {'status': 200}, {'status': 200, 'usage': {'planType': 'free'}}, {'status': 200}]}))

                def evaluate(route):
                    body = route.request.post_data_json
                    requests.append(body)
                    if body['account']['email'] == 'third@example.com' and body['question'] == 'candy':
                        events = [{'type': 'error', 'error': '模拟账号失败'}]
                    else:
                        events = [{'type': 'complete', 'status': 'passed' if body['question'] == 'candy' else 'manual_review',
                                   'output': '### 推理过程\n\n**保证 21 个**\n\n- 第一步\n- 第二步\n\n| 形状 | 数量 |\n| --- | --- |\n| 圆形 | 9 |\n\n```text\n安全代码块\n```\n\n<script>window.badMarkdown = true</script>\n\n答案：21' if body['question'] == 'candy' else HTML, 'durationMs': 100, 'firstTokenMs': 40}]
                    route.fulfill(content_type='text/event-stream', body=''.join('data: ' + json.dumps(item) + '\n\n' for item in events))

                page.route('**/api/model-evaluation', evaluate)
                page.goto(url)
                page.wait_for_load_state('networkidle')
                # This suite probes imported free plans to verify fresh usage overrides them.
                page.locator('#converter-skip-free').uncheck()
                expect(page.locator('#converter-skip-free')).to_be_enabled()
                panel = page.locator('#model-evaluation')
                start = panel.locator('[data-evaluation-start]')
                expect(panel).to_be_hidden()
                page.locator('#model-evaluation-tab').click()
                expect(panel).to_be_visible()
                expect(page.locator('#converter-workspace')).to_be_hidden()
                expect(page.locator('.top-nav [data-format="sub2api"]')).to_have_attribute('aria-pressed', 'false')
                expect(start).to_be_disabled()
                expect(page.locator('#evaluation-model')).to_have_value('gpt-6.3-astra')
                assert page.locator('#evaluation-models option').evaluate_all('options => options.map(o => o.value)') == SUB2_DEFAULTS['models']
                expect(page.locator('#evaluation-reasoning-effort')).to_have_value('medium')
                page.locator('#evaluation-reasoning-effort').select_option('high')
                page.locator('#evaluation-import').click()
                accounts = [{'accessToken': 'fixture-token', 'user': {'email': email}} for email in ['first@example.com', 'failed@example.com', 'third@example.com']]
                # Fresh usage overrides stale imported plans; fallback to Session, CPA and JWT plans.
                accounts[0]['account'] = {'planType': 'free'}
                accounts.extend([
                    {'accessToken': 'fixture-token', 'user': {'email': 'free-session@example.com'}, 'account': {'planType': ' FREE '}},
                    {'access_token': 'fixture-token', 'email': 'free-usage@example.com', 'plan_type': 'plus'},
                    {'access_token': 'header.' + base64.urlsafe_b64encode(json.dumps({'https://api.openai.com/auth': {'chatgpt_plan_type': 'free'}}).encode()).decode().rstrip('=') + '.signature', 'email': 'free-jwt@example.com'},
                ])
                page.locator('#evaluation-import-text').fill(json.dumps(accounts))
                page.locator('#evaluation-import-submit').click()
                expect(page.locator('#evaluation-import-dialog')).not_to_be_visible()
                expect(panel).to_be_visible()
                expect(page.locator('#health-status')).to_contain_text('测活完成')
                page.locator('#model-evaluation-tab').click()
                expect(page.locator('#evaluation-account-count')).to_have_text('2 个可测试账号 / 6 个导入账号 · 已跳过 3 个 free 账号')
                expect(page.locator('#shared-account-status')).to_contain_text('测活通过 5 个')
                expect(page.locator('#evaluation-include-pelican')).not_to_be_checked()
                expect(page.locator('#evaluation-concurrency')).to_have_text('服务端并发：10')
                effort = page.locator('#evaluation-reasoning-effort')
                ultra = effort.locator('option[value="ultra"]')
                hint = page.locator('#evaluation-reasoning-hint')
                accounts_mode = page.locator('input[name="evaluation-source"][value="accounts"]')
                api_mode = page.locator('input[name="evaluation-source"][value="api"]')
                expect(ultra).to_be_disabled()
                api_mode.check()
                expect(ultra).to_be_enabled()
                effort.select_option('ultra')
                expect(hint).to_contain_text('服务商')
                accounts_mode.check()
                expect(start).to_be_disabled()
                expect(hint).to_contain_text('请选择其他档位')
                for _ in range(100):
                    if page.evaluate("""async () => {
                        const fields = (await browserWorkspace.read())?.fields || [];
                        return fields.some(f => f.id === 'evaluation-reasoning-effort' && f.value === 'ultra')
                            && fields.some(f => f.name === 'evaluation-source' && f.value === 'accounts' && f.checked);
                    }"""):
                        break
                    page.wait_for_timeout(50)
                else:
                    raise AssertionError('expected the account source and ultra preference to be saved')
                page.reload()
                page.wait_for_load_state('networkidle')
                page.locator('#model-evaluation-tab').click()
                expect(page.locator('#evaluation-account-count')).to_contain_text('2 个可测试账号')
                expect(effort).to_have_value('ultra')
                expect(start).to_be_disabled()
                page.locator('#evaluation-form').dispatch_event('submit')
                expect(page.locator('#evaluation-status')).to_contain_text('请选择其他档位')
                assert not requests
                api_mode.check()
                expect(effort).to_have_value('ultra')
                expect(start).to_be_enabled()
                effort.select_option('max')
                accounts_mode.check()
                expect(effort).to_have_value('max')
                expect(hint).to_contain_text('20 分钟')
                expect(start).to_be_enabled()
                effort.select_option('high')
                start.click()
                expect(page.locator('#evaluation-status')).to_contain_text('测试完成')
                assert len(requests) == 2
                assert {body['account']['email'] for body in requests} == {'first@example.com', 'third@example.com'}
                assert all(body['question'] == 'candy' for body in requests)
                assert all(body['reasoningEffort'] == 'high' for body in requests)
                expect(page.locator('#evaluation-case-target')).to_contain_text('思考：高（high）')
                expect(page.locator('#evaluation-case-title')).to_have_text('糖果题')
                page.locator('#evaluation-task-select').select_option('1')
                expect(page.locator('#evaluation-case-error')).to_have_text('模拟账号失败')
                expect(page.locator('#evaluation-output-note')).to_have_text('本次请求未收到正文。')
                requests.clear()
                page.locator('#evaluation-include-pelican').check()
                start.click()
                expect(page.locator('#evaluation-status')).to_contain_text('测试完成')
                assert len(requests) == 4
                assert all(body['model'] == 'gpt-6.3-astra' and body['account']['email'] in ['first@example.com', 'third@example.com'] for body in requests)
                assert all(body['reasoningEffort'] == 'high' for body in requests)
                expect(page.locator('#evaluation-status')).to_contain_text('失败 1')
                expect(page.locator('#evaluation-progress-count')).to_have_text('4 / 4')
                expect(page.frame_locator('#evaluation-preview-frame').locator('svg text')).to_have_text('Pelican in motion')
                page.locator('#evaluation-task-select').select_option('0')
                expect(page.locator('#evaluation-output h3')).to_have_text('推理过程')
                expect(page.locator('#evaluation-output strong')).to_have_text('保证 21 个')
                expect(page.locator('#evaluation-output table')).to_have_count(1)
                expect(page.locator('#evaluation-output pre code')).to_have_text('安全代码块\n')
                assert page.evaluate('window.badMarkdown === undefined')
                page.locator('#evaluation-raw').click()
                expect(page.locator('#evaluation-output')).to_contain_text('### 推理过程')
                page.locator('#evaluation-raw').click()
                page.locator('#evaluation-task-select').select_option('1')
                expect(page.locator('.evaluation-diagnostics')).not_to_have_attribute('open', '')
                page.locator('#evaluation-pause').click()
                page.wait_for_function("document.querySelector('#evaluation-pause').getAttribute('aria-pressed') === 'true'")
                expect(page.frame_locator('#evaluation-preview-frame').locator('svg')).to_have_count(1)
                assert page.frame_locator('#evaluation-preview-frame').locator('svg').evaluate('(svg) => svg.animationsPaused()')
                assert page.frame_locator('#evaluation-preview-frame').locator('body').evaluate('(body) => !body.ownerDocument.defaultView.untrustedScriptExecuted')
                assert page.frame_locator('#evaluation-preview-frame').locator('#css-motion').evaluate('(node) => node.getAnimations().every(animation => animation.playState === "paused")')
                page.locator('#evaluation-preview-hit').click()
                expect(page.locator('#evaluation-preview-dialog')).to_be_visible()
                expect(page.locator('#evaluation-large-frame')).to_have_attribute('sandbox', 'allow-scripts')
                expect(page.frame_locator('#evaluation-large-frame').locator('animateTransform')).to_have_count(1)
                assert page.frame_locator('#evaluation-large-frame').locator('svg').evaluate('(svg) => svg.animationsPaused()')
                page.locator('#evaluation-large-pause').click()
                expect(page.locator('#evaluation-pause')).to_have_text('暂停动画')
                page.keyboard.press('Escape')
                expect(page.locator('#evaluation-preview-dialog')).not_to_be_visible()

                # Exercise the actual server route and transport against a local streaming API.
                page.unroute('**/api/model-evaluation')
                page.locator('input[name="evaluation-source"][value="api"]').check()
                page.locator('#evaluation-api-url').fill(f'http://127.0.0.1:{upstream.server_port}/v1')
                page.locator('#evaluation-api-key').fill('fixture-api-secret')
                page.set_viewport_size({'width': 1366, 'height': 768})
                page.locator('#evaluation-model').fill('custom-model')
                page.locator('#evaluation-reasoning-effort').select_option('xhigh')
                start.click()
                expect(page.locator('#evaluation-case-status')).to_have_text('生成中')
                expect(page.locator('#evaluation-reasoning-effort')).to_be_disabled()
                expect(page.frame_locator('#evaluation-preview-frame').locator('svg text')).to_have_text('Pelican in motion')
                assert not release.is_set()
                area = page.locator('#evaluation-preview-surface').bounding_box()
                assert area['y'] + area['height'] <= 768, area
                assert area['height'] >= 280, area
                page.locator('#evaluation-pause').click()
                expect(page.locator('#evaluation-progress-count')).to_have_text('1 / 2')
                assert page.locator('#evaluation-chars').inner_text() != '0 字符'
                output = Path(os.environ.get('EVALUATION_SCREENSHOT_DIR', str(ROOT / 'output' / 'model-evaluation-focused')))
                output.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(output / 'streaming-desktop.png'), full_page=True)
                page.locator('.top-nav [data-format="sub2api"]').click()
                page.locator('#model-evaluation-tab').click()
                expect(page.locator('#evaluation-case-status')).to_have_text('生成中')
                release.set()
                expect(page.locator('#evaluation-status')).to_contain_text('测试完成', timeout=10000)
                expect(page.frame_locator('#evaluation-preview-frame').locator('animateTransform')).to_have_count(1)
                expect(page.locator('#evaluation-tokens')).to_have_text('88')
                assert page.frame_locator('#evaluation-preview-frame').locator('svg').evaluate('(svg) => svg.animationsPaused()')
                assert all(item[1] == 'Bearer fixture-api-secret' and item[2]['model'] == 'custom-model' for item in upstream_requests)
                assert all(item[2]['reasoning'] == {'effort': 'xhigh'} and 'reasoning_effort' not in item[2] for item in upstream_requests)
                page.screenshot(path=str(output / 'completed-desktop.png'), full_page=True)
                assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')

                page.locator('#evaluation-task-select').select_option('0')
                expect(page.locator('#evaluation-case-status')).to_have_text('答案正确（21）')
                expect(page.locator('#evaluation-case-error')).to_be_hidden()
                expect(page.locator('#evaluation-output')).to_contain_text('答案：21')
                expect(page.locator('#evaluation-output-note')).not_to_contain_text('部分内容')
                expect(page.locator('#evaluation-status')).to_contain_text('请求失败 0')

                candy_answer = '29'
                page.locator('#evaluation-include-pelican').uncheck()
                effort.select_option('ultra')
                start.click()
                expect(page.locator('#evaluation-status')).to_contain_text('测试完成')
                expect(page.locator('#evaluation-case-status')).to_have_text('答案错误')
                expect(page.locator('#evaluation-case-error')).to_be_hidden()
                expect(page.locator('#evaluation-output')).to_contain_text('答案：29')
                expect(page.locator('#evaluation-output-note')).not_to_contain_text('部分内容')
                expect(page.locator('#evaluation-status')).to_contain_text('答案错误 1')
                expect(page.locator('#evaluation-status')).to_contain_text('请求失败 0')
                assert upstream_requests[-1][2]['reasoning'] == {'effort': 'ultra'}

                candy_answer = '21'
                page.locator('#evaluation-include-pelican').check()
                page.locator('#evaluation-protocol').select_option('chat')
                page.locator('#evaluation-reasoning-effort').select_option('low')
                release.clear()
                start.click()
                expect(page.locator('#evaluation-case-status')).to_have_text('生成中')
                expect(page.frame_locator('#evaluation-preview-frame').locator('svg text')).to_have_text('Pelican in motion')
                panel.locator('[data-evaluation-stop]').click()
                expect(page.locator('#evaluation-status')).to_contain_text('已停止')
                expect(page.locator('#evaluation-output-note')).to_contain_text('部分内容')
                expect(page.locator('#evaluation-preview-frame')).to_be_visible()
                expect(start).to_be_enabled()
                assert upstream_requests[-1][0] == '/v1/chat/completions'
                assert upstream_requests[-1][2]['reasoning_effort'] == 'low'
                assert 'reasoning' not in upstream_requests[-1][2]
                release.set()
                page.set_viewport_size({'width': 390, 'height': 844})
                expect(page.frame_locator('#evaluation-preview-frame').locator('svg text')).to_have_text('Pelican in motion')
                page.wait_for_function("document.querySelector('#evaluation-preview-frame').getBoundingClientRect().width > 200")
                page.locator('#evaluation-preview-frame').scroll_into_view_if_needed()
                page.screenshot(path=str(output / 'mobile.png'), full_page=True)
                assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
                # Wait for the debounced settings save before checking overrides after reload.
                page.wait_for_function("""async () => {
                    const fields = (await browserWorkspace.read())?.fields || [];
                    return fields.some(f => f.id === 'evaluation-model' && f.value === 'custom-model')
                        && fields.some(f => f.id === 'evaluation-reasoning-effort' && f.value === 'low');
                }""", timeout=5000)
                page.reload()
                page.wait_for_load_state('networkidle')
                page.locator('#model-evaluation-tab').click()
                expect(panel).to_be_visible()
                expect(page.locator('#evaluation-api-key')).to_have_value('')
                expect(page.locator('#evaluation-model')).to_have_value('custom-model')
                expect(page.locator('#evaluation-reasoning-effort')).to_have_value('low')
                page.locator('input[name="evaluation-source"][value="accounts"]').check()
                expect(page.locator('#evaluation-account-count')).to_have_text('2 个可测试账号 / 6 个导入账号 · 已跳过 3 个 free 账号')
                expect(start).to_be_enabled()
                page.locator('#evaluation-import').click()
                page.locator('#evaluation-import-text').fill('{invalid')
                page.locator('#evaluation-import-submit').click()
                expect(page.locator('#evaluation-import-status')).not_to_be_empty()
                page.locator('#evaluation-import-text').fill('')
                page.locator('#evaluation-import-files').set_input_files({'name': 'accounts.json', 'mimeType': 'application/json', 'buffer': json.dumps(accounts).encode()})
                page.locator('#evaluation-import-submit').click()
                expect(page.locator('#evaluation-account-count')).to_have_text('2 个可测试账号 / 6 个导入账号 · 已跳过 3 个 free 账号')
                expect(panel).to_be_visible()
                expect(page.locator('#evaluation-include-pelican')).not_to_be_checked()
                page.unroute('**/api/session-health')
                page.route('**/api/session-health', lambda route: route.fulfill(json={'results': [{'status': 200}] * 12}))
                page.locator('#evaluation-import').click()
                batch = [{'accessToken': 'fixture-token', 'user': {'email': f'batch-{i}@example.com'}} for i in range(12)]
                page.locator('#evaluation-import-text').fill(json.dumps(batch))
                page.locator('#evaluation-import-submit').click()
                expect(page.locator('#evaluation-account-count')).to_have_text('12 个可测试账号 / 12 个导入账号')
                pending = []
                page.route('**/api/model-evaluation', lambda route: pending.append(route))
                start.click()
                for _ in range(100):
                    if len(pending) >= 10:
                        break
                    page.wait_for_timeout(50)
                assert len(pending) == 10, len(pending)
                expect(page.locator('#evaluation-push-passed')).to_be_disabled()
                page.wait_for_timeout(200)
                assert len(pending) == 10
                assert all(route.request.post_data_json['question'] == 'candy' for route in pending)
                pending[0].fulfill(content_type='text/event-stream', body='data: ' + json.dumps({'type': 'complete', 'status': 'passed', 'output': '答案：21', 'durationMs': 1}) + '\n\n')
                for _ in range(100):
                    if len(pending) >= 11:
                        break
                    page.wait_for_timeout(50)
                assert len(pending) == 11
                expect(page.locator('#evaluation-push-passed')).to_be_disabled()
                panel.locator('[data-evaluation-stop]').click()
                expect(page.locator('#evaluation-status')).to_contain_text('已停止')
                expect(page.locator('#evaluation-push-passed')).to_be_enabled()
                expect(page.locator('#evaluation-push-passed')).to_contain_text('（1）')
                for route in pending[1:]:
                    route.abort()
                # A healthy free-only import must disable testing, including programmatic submit.
                page.unroute('**/api/session-health')
                page.route('**/api/session-health', lambda route: route.fulfill(json={'results': [{'status': 200, 'usage': {'planType': 'free'}}]}))
                page.locator('#evaluation-import').click()
                page.locator('#evaluation-import-text').fill(json.dumps([accounts[3]]))
                page.locator('#evaluation-import-submit').click()
                expect(page.locator('#evaluation-account-count')).to_have_text('0 个可测试账号 / 1 个导入账号 · 已跳过 1 个 free 账号')
                expect(start).to_be_disabled()
                page.locator('#evaluation-form').dispatch_event('submit')
                expect(page.locator('#evaluation-status')).to_contain_text('没有可测试账号')
                assert len(pending) == 11
                assert not errors, errors
                browser.close()
                print('PASS: inline paste/file import, healthy-only filtering, Markdown/raw and injection protection, result switcher, first-screen preview, CSS/SMIL pause/resume, stream pause persistence, API modes, cancellation and key privacy')
        finally:
            release.set()
            child.terminate()
            child.wait(timeout=15)
            upstream.shutdown()


if __name__ == '__main__':
    main()
