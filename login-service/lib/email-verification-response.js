import { parseOpenAiAuthErrorUrl } from '../src/lib/openai-auth-error.js';

// Only fixed categories leave this boundary; never forward upstream text or codes.
const categories = new Map([
  ['invalid_code', 'EMAIL_VERIFY_INVALID'], ['invalid_otp', 'EMAIL_VERIFY_INVALID'],
  ['incorrect_code', 'EMAIL_VERIFY_INVALID'], ['invalid_email_otp', 'EMAIL_VERIFY_INVALID'],
  ['expired_code', 'EMAIL_VERIFY_EXPIRED'], ['code_expired', 'EMAIL_VERIFY_EXPIRED'],
  ['otp_expired', 'EMAIL_VERIFY_EXPIRED'], ['expired_otp', 'EMAIL_VERIFY_EXPIRED'],
  ['invalid_session', 'EMAIL_VERIFY_SESSION'], ['session_expired', 'EMAIL_VERIFY_SESSION'],
  ['login_session_expired', 'EMAIL_VERIFY_SESSION'], ['login_session_not_found', 'EMAIL_VERIFY_SESSION'],
  ['invalid_auth_step', 'EMAIL_VERIFY_STAGE'], ['invalid_state', 'EMAIL_VERIFY_STAGE'],
  ['account_deactivated', 'EMAIL_VERIFY_ACCOUNT'], ['account_suspended', 'EMAIL_VERIFY_ACCOUNT'],
  ['account_disabled', 'EMAIL_VERIFY_ACCOUNT'], ['user_deactivated', 'EMAIL_VERIFY_ACCOUNT'],
]);

export function emailVerificationPayloadReason(payload) {
  const roots = [payload, payload?.error, payload?.page?.payload, payload?.page?.payload?.error];
  const known = roots.flatMap(root => [typeof root === 'string' ? root : undefined,
    root?.code, root?.error_code, root?.errorCode, root?.type])
    .map(value => typeof value === 'string' ? categories.get(value.toLowerCase()) : null).filter(Boolean);
  return known.includes('EMAIL_VERIFY_ACCOUNT') ? 'EMAIL_VERIFY_ACCOUNT' : known[0];
}

export function emailVerificationRedirectFailure(response, location = response.headers.get('location')) {
  let address;
  try {
    address = new URL(location, 'https://auth.openai.com');
  } catch { return null; }
  const error = parseOpenAiAuthErrorUrl(address.href);
  const reason = error && emailVerificationPayloadReason(error);
  return reason ? { code: reason === 'EMAIL_VERIFY_ACCOUNT' ? 'ACCOUNT_DEACTIVATED' : 'EMAIL_CODE_REJECTED', reason } : null;
}

export async function emailVerificationFailure(response, payload) {
  const redirected = emailVerificationRedirectFailure(response);
  if (redirected) return redirected;
  let body = '';
  if (payload === undefined) {
    // The transport already buffers responses; cap what is parsed and inspected.
    body = (await response.text().catch(() => '')).slice(0, 65536);
    try { payload = JSON.parse(body); } catch {}
  }
  const diagnosticCode = payload === undefined
    ? body.match(/(?:^|[\s>])error_code:\s*([a-z_]+)(?=[\s<]|$)/i)?.[1] : '';
  const known = emailVerificationPayloadReason(payload) || categories.get(diagnosticCode?.toLowerCase());
  const edge = response.headers.get('cf-mitigated') === 'challenge'
    || /<html[\s>]/i.test(body) && /\/cdn-cgi\/challenge-platform\/|cf-chl-|sorry, you have been blocked/i.test(body);
  const reason = known || (response.status === 429 ? 'EMAIL_VERIFY_RATE_LIMITED'
    : edge ? 'EMAIL_VERIFY_EDGE' : response.status === 403 ? 'EMAIL_VERIFY_FORBIDDEN' : 'HTTP_ERROR');
  return { code: reason === 'EMAIL_VERIFY_ACCOUNT' ? 'ACCOUNT_DEACTIVATED' : 'EMAIL_CODE_REJECTED', reason,
    ...(response.status >= 400 && response.status <= 599 ? { httpStatus: response.status } : {}) };
}
