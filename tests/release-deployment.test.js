import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('release deployment enforces retirement, rollback and process limits', async () => {
  await promisify(execFile)(process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
    ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_release_deployment.py'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true });
});
