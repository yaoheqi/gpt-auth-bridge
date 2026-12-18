import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { normalizeChangeEmail } from '../src/services/change-email.js';

export async function runChangeEmail(argv, { fetchImpl = fetch, readInput = file => readFile(file, 'utf8'), log = console.log } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    input: { type: 'string' }, email: { type: 'string' }, code: { type: 'string' },
    'base-url': { type: 'string', default: 'http://127.0.0.1:4173' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    log('用法：npm run account:change-email -- begin|verify --input credentials.json [--email new@example.com] [--code 012345] [--base-url http://127.0.0.1:4173]');
    return;
  }
  if (positionals.length !== 1 || !['begin', 'verify'].includes(positionals[0]) || !values.input) throw new Error('需要 begin 或 verify 和 --input JSON 文件；使用 --help 查看用法');
  let body;
  try { body = JSON.parse(await readInput(values.input)); } catch { throw new Error('无法读取或解析 --input JSON 文件'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('输入文件必须是 JSON 对象');
  if (values.email !== undefined) body.email = values.email;
  if (values.code !== undefined) body.code = values.code;
  normalizeChangeEmail(positionals[0], body);
  const base = new URL(values['base-url']);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('--base-url 必须是 HTTP(S) 服务地址');
  const response = await fetchImpl(`${base.href.replace(/\/+$/, '')}/api/v2/accounts/change-email/${positionals[0]}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(40000),
  });
  let result;
  try { result = await response.json(); } catch { throw new Error(`服务未返回 JSON（HTTP ${response.status}）`); }
  if (!response.ok || result?.ok !== true) throw new Error(`换绑邮箱失败（HTTP ${response.status}），请检查服务端和请求参数`);
  log(JSON.stringify({ ok: true, step: result.step, email: result.email, status: result.status }));
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runChangeEmail(process.argv.slice(2)).catch(() => {
    console.error('换绑邮箱执行失败。请检查输入、服务状态和账号结果；使用 --help 查看用法。');
    process.exitCode = 1;
  });
}
