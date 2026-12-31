import { validationError } from './validation-error.js';

const reasons = new Map([
  ['start_again', 'MFA_VERIFY_SESSION'], ['start_over', 'MFA_VERIFY_SESSION'],
  ['invalid_session', 'MFA_VERIFY_SESSION'], ['session_expired', 'MFA_VERIFY_SESSION'],
  ['login_session_expired', 'MFA_VERIFY_SESSION'],
  ['invalid_auth_step', 'MFA_VERIFY_STAGE'], ['invalid_state', 'MFA_VERIFY_STAGE'],
  ['invalid_code', 'MFA_VERIFY_INVALID'], ['invalid_otp', 'MFA_VERIFY_INVALID'],
  ['incorrect_code', 'MFA_VERIFY_INVALID'],
  ['invalid_totp', 'MFA_VERIFY_INVALID'], ['mfa_invalid_code', 'MFA_VERIFY_INVALID'],
  ['expired_code', 'MFA_VERIFY_EXPIRED'], ['code_expired', 'MFA_VERIFY_EXPIRED'],
  ['otp_expired', 'MFA_VERIFY_EXPIRED'],
  ...['account_deactivated', 'account_deleted', 'account_disabled', 'account_suspended',
    'account_banned', 'user_deleted', 'user_deactivated'].map(code => [code, 'MFA_VERIFY_ACCOUNT']),
]);

// Fixed diagnostics only: never forward raw codes, messages, tokens or HTML.
export async function mfaVerificationError(response, stage) {
  let payload;
  const body = (await response.text().catch(() => '')).slice(0, 65536);
  try { payload = JSON.parse(body); } catch {}
  const roots = [payload, payload?.error, payload?.page?.payload, payload?.page?.payload?.error];
  const candidates = roots.flatMap(root => [typeof root === 'string' ? root : null,
    root?.code, root?.type, root?.error_code, root?.errorCode]);
  // Official diagnostic HTML can carry a fixed error_code without JSON.
  if (!payload) candidates.push(body.match(/(?:^|[\s>])error_code:\s*([a-z_]+)(?=[\s<]|$)/i)?.[1]);
  const edge = response.headers.get('cf-mitigated') === 'challenge'
    || /<html[\s>]/i.test(body) && /cf-chl-|\/cdn-cgi\/challenge-platform\/|sorry, you have been blocked/i.test(body);
  const known = candidates.map(value => typeof value === 'string' ? reasons.get(value.toLowerCase()) : null);
  const reason = (known.includes('MFA_VERIFY_ACCOUNT') ? 'MFA_VERIFY_ACCOUNT' : known.find(Boolean))
    || (response.status === 429 ? 'MFA_VERIFY_RATE_LIMITED'
      : edge ? 'MFA_VERIFY_EDGE' : response.status === 403 ? 'MFA_VERIFY_FORBIDDEN' : 'HTTP_ERROR');
  return validationError(reason === 'MFA_VERIFY_ACCOUNT' ? 'ACCOUNT_DEACTIVATED' : 'MFA_VERIFICATION_FAILED',
    { reason, httpStatus: response.status, stage });
}
