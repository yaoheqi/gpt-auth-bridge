import { createCurlCffiFetch } from '../../lib/curl-cffi-fetch.js';
import { normalizeProxyUrl } from '../../lib/proxy-config.js';

export const CHANGE_EMAIL_CLIENT_ID = 'TdJIcbe16WoTHtN95nyywh5E4yOo6ItG';
export class ChangeEmailError extends Error {
  constructor(message, status = 400, code = 'INVALID_CHANGE_EMAIL') {
    super(message);
    Object.assign(this, { status, code });
  }
}

function field(value, name, max, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.length > max || /[\r\n]/.test(value) || (required && !value.trim())) {
    throw new ChangeEmailError(`${name} 必须是${required ? '非空' : ''}文本，最多 ${max} 个字符`);
  }
  return value.trim();
}

export function normalizeChangeEmail(step, body) {
  if (!['begin', 'verify'].includes(step)) throw new ChangeEmailError('步骤必须是 begin 或 verify');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ChangeEmailError('请求必须是 JSON 对象');
  const accessToken = field(body.accessToken, 'accessToken', 32768, true).replace(/^Bearer(?:\s+|$)/i, '').trim();
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken)) throw new ChangeEmailError('accessToken 格式无效');
  const email = field(body.email, 'email', 254, true);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ChangeEmailError('新邮箱格式无效');
  const payload = { email };
  if (step === 'begin') payload.auth0_client_id = field(body.auth0_client_id ?? CHANGE_EMAIL_CLIENT_ID, 'auth0_client_id', 256, true);
  else {
    payload.code = field(body.code, 'code', 6, true);
    if (!/^\d{6}$/.test(payload.code)) throw new ChangeEmailError('验证码必须是六位数字字符串');
  }
  const headers = {
    Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json',
    Origin: 'https://chatgpt.com', Referer: 'https://chatgpt.com/',
  };
  for (const [key, header, max] of [['accountId', 'chatgpt-account-id', 256], ['cookie', 'Cookie', 65536], ['deviceId', 'oai-device-id', 256]]) {
    const value = field(body[key], key, max);
    if (value) headers[header] = value;
  }
  if (headers['oai-device-id']) headers['oai-did'] = headers['oai-device-id'];
  let proxyUrl = field(body.proxyUrl, 'proxyUrl', 8192);
  if (proxyUrl) {
    try {
      proxyUrl = normalizeProxyUrl(proxyUrl);
      const parsed = new URL(proxyUrl);
      if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(parsed.protocol) || parsed.search || parsed.hash || !['', '/'].includes(parsed.pathname)) throw new Error();
    } catch { throw new ChangeEmailError('proxyUrl 格式无效'); }
  }
  return { headers, payload, proxyUrl };
}

export async function changeEmail(step, body, { fetchImpl, createTransport = createCurlCffiFetch, signal, timeoutMs = 30000 } = {}) {
  const { headers, payload, proxyUrl } = normalizeChangeEmail(step, body);
  const deadline = AbortSignal.timeout(timeoutMs);
  let transport;
  try {
    signal?.throwIfAborted();
    transport = fetchImpl || createTransport(proxyUrl, { direct: !proxyUrl });
    const response = await transport(`https://chatgpt.com/backend-api/accounts/change_email/${step}`, {
      method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) throw new ChangeEmailError(`换绑邮箱请求被拒绝（HTTP ${response.status}）`, [400, 401, 403, 409, 422, 429].includes(response.status) ? response.status : 502, 'CHANGE_EMAIL_REJECTED');
    const text = await response.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { throw new ChangeEmailError('上游未返回有效 JSON，无法确认结果', 502, 'CHANGE_EMAIL_INVALID_RESPONSE'); }
    if (!data || typeof data !== 'object' || Array.isArray(data) || data.error || data.success === false || data.ok === false) {
      throw new ChangeEmailError('上游未确认换绑请求成功', 502, 'CHANGE_EMAIL_REJECTED');
    }
    // Do not return upstream bodies: they may contain credentials or verification codes.
    return { step, email: payload.email, status: step === 'begin' ? 'verification_required' : 'verified' };
  } catch (error) {
    if (signal?.aborted) throw new ChangeEmailError('请求已取消，结果可能尚未确认', 499, 'CHANGE_EMAIL_CANCELLED');
    if (deadline.aborted) throw new ChangeEmailError('请求超时，请先核实结果再重试', 504, 'CHANGE_EMAIL_TIMEOUT');
    if (error instanceof ChangeEmailError) throw error;
    throw new ChangeEmailError('换绑邮箱网络请求失败，请先核实结果再重试', 502, 'CHANGE_EMAIL_NETWORK_ERROR');
  } finally {
    if (!fetchImpl) await transport?.dispose?.().catch(() => {});
  }
}
