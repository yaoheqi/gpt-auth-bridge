import { lookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Agent, fetch } from 'undici';
import { normalizeEmailCodeApiUrl } from '../../docs/login-account-format.js';
import { requestSignal } from '../src/services/request-scope.js';
import { validationError } from './validation-error.js';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
  ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['2002::', 16],
]) blocked.addSubnet(address, prefix, 'ipv6');

export function isPublicEmailApiAddress(address) {
  const family = isIP(address);
  if (!family) return false;
  // BlockList also recognizes IPv4-mapped IPv6 addresses in IPv4 ranges.
  return !blocked.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

function publicLookup(host, options, callback) {
  lookup(host, { all: true, verbatim: true }, (error, addresses) => {
    if (error || !addresses?.length || addresses.some(row => !isPublicEmailApiAddress(row.address))) {
      callback(new Error('邮箱接码 API 地址不可访问'));
      return;
    }
    // The connection uses these checked addresses; no second DNS resolution.
    if (options?.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
}

export function decodeEmailCodeResponse(data, email) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || typeof data.success !== 'boolean'
    || String(data.email || '').trim().toLowerCase() !== String(email).trim().toLowerCase()) {
    throw validationError('EMAIL_CODE_API_INVALID', { reason: !data || typeof data !== 'object'
      || Array.isArray(data) || typeof data.success !== 'boolean' ? 'EMAIL_API_SHAPE' : 'EMAIL_API_MAILBOX' });
  }
  if (!data.success) return { code: '', linkOnly: false };
  // A healthy inbox API may extract numbers from invitations or invoices.
  // Those are not login failures and must never reach the OTP endpoint.
  const subject = typeof data.subject === 'string' ? data.subject.trim() : '';
  const unrelatedSubject = subject && (
    /invit(?:e[ds]?|ation)|invoice|receipt|邀请|邀請|账单|帳單|收据|收據/i.test(subject)
    || !/log[\s-]?in|sign[\s-]?in|verification|verify|one[\s-]?time|验证码|驗證碼|登录|登入|登錄/i.test(subject));
  if (unrelatedSubject) return { code: '', linkOnly: false, ignoredReason: 'non_login_mail' };
  if ((data.code == null || data.code === '') && typeof data.login_url === 'string' && data.login_url) {
    return { code: '', linkOnly: true };
  }
  if (!['string', 'number'].includes(typeof data.code)) {
    throw validationError('EMAIL_CODE_API_INVALID', { reason: 'EMAIL_API_CODE' });
  }
  const code = String(data.code || '').trim();
  if (!code && typeof data.login_url === 'string' && data.login_url) return { code: '', linkOnly: true };
  if (data.type && data.type !== 'code') return { code: '', linkOnly: false, ignoredReason: 'non_login_mail' };
  if (/^\d{6}$/.test(code)) return { code, linkOnly: false,
    // Compare provider wall-clock strings only to each other; no guessed timezone.
    ...(typeof data.received_at === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(data.received_at)
      ? { receivedAt: data.received_at } : {}),
    ...(typeof data.message_id === 'string' && data.message_id.trim() && data.message_id.length <= 512
      ? { messageId: data.message_id.trim() } : {}) };
  // Do not pad short codes, scrape text, or attach unrelated message metadata
  // to the freshness baseline. Keep waiting within the original deadline.
  return { code: '', linkOnly: false, ignoredReason: 'invalid_code' };
}

export async function readEmailCodeApi(url, email, { signal = requestSignal() } = {}) {
  const address = new URL(normalizeEmailCodeApiUrl(url));
  const host = address.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicEmailApiAddress(host)) throw validationError('EMAIL_CODE_API_INVALID');
  const dispatcher = new Agent({ connect: { lookup: publicLookup } });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)].filter(Boolean));
  try {
    deadline.throwIfAborted();
    const response = await fetch(address, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache', pragma: 'no-cache' },
      redirect: 'manual', dispatcher, signal: deadline,
    });
    if (!response.ok) throw validationError('EMAIL_CODE_API_UNAVAILABLE',
      { reason: 'HTTP_ERROR', httpStatus: response.status });
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 262144) throw validationError('EMAIL_CODE_API_INVALID');
      chunks.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw validationError('EMAIL_CODE_API_INVALID', { reason: 'EMAIL_API_JSON' }); }
    return decodeEmailCodeResponse(data, email);
  } catch (error) {
    signal?.throwIfAborted();
    // DOMException timeout/abort codes are numeric, not application error strings.
    if (typeof error?.code === 'string' && error.code.startsWith('EMAIL_CODE_API_')) throw error;
    // Never propagate a transport exception containing the URL/key or response.
    throw validationError('EMAIL_CODE_API_UNAVAILABLE');
  } finally {
    await dispatcher.destroy();
  }
}

export async function waitForEmailCode(url, email, {
  excluded = new Set(), excludedMessages = new Set(), submittedCodes = new Set(), baselineReceivedAt = '',
  returnMessage = false, onObservation, signal = requestSignal(), timeoutMs = 90000, intervalMs = 3000,
  read = readEmailCodeApi, sleep = delay,
} = {}) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean));
  try {
    while (true) {
      deadline.throwIfAborted();
      const result = await read(url, email, { signal: deadline });
      if (result.linkOnly) throw validationError('EMAIL_CODE_LINK_ONLY');
      const baselineMessage = result.messageId && excludedMessages.has(result.messageId);
      const newMessage = result.messageId && excludedMessages.size > 0 && !baselineMessage;
      const olderMessage = baselineReceivedAt && result.receivedAt && result.receivedAt < baselineReceivedAt;
      const alreadySubmitted = result.code && submittedCodes.has(result.code);
      const accepted = result.code && !baselineMessage && !olderMessage && !alreadySubmitted
        && (!excluded.has(result.code) || newMessage);
      const kind = !result.code ? (['non_login_mail', 'invalid_code'].includes(result.ignoredReason)
        ? result.ignoredReason : 'no_mail') : alreadySubmitted ? 'already_submitted'
        : baselineMessage ? 'baseline_message' : olderMessage ? 'older_message'
          : !accepted ? 'baseline_code' : newMessage ? 'new_message' : 'unseen_code';
      // No message IDs, raw dates, codes or API data enter diagnostics.
      onObservation?.({ kind });
      if (accepted) return returnMessage ? result : result.code;
      await sleep(intervalMs, undefined, { signal: deadline });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted) throw validationError('EMAIL_CODE_TIMEOUT');
    throw error;
  }
}
