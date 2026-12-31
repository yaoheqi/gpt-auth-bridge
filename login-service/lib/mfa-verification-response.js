import { validationError } from './validation-error.js';

const reasons = new Map([
  ['start_again', 'MFA_VERIFY_SESSION'], ['start_over', 'MFA_VERIFY_SESSION'],
  ['invalid_session', 'MFA_VERIFY_SESSION'], ['session_expired', 'MFA_VERIFY_SESSION'],
  ['login_session_expired', 'MFA_VERIFY_SESSION'],
  ['invalid_auth_step', 'MFA_VERIFY_STAGE'], ['invalid_state', 'MFA_VERIFY_STAGE'],
  ['invalid_code', 'MFA_VERIFY_INVALID'], ['invalid_otp', 'MFA_VERIFY_INVALID'],
  ['incorrect_code', 'MFA_VERIFY_INVALID'],
  ['expired_code', 'MFA_VERIFY_EXPIRED'], ['code_expired', 'MFA_VERIFY_EXPIRED'],
  ['otp_expired', 'MFA_VERIFY_EXPIRED'],
]);

// Fixed diagnostics only: never forward raw codes, messages, tokens or HTML.
export async function mfaVerificationError(response) {
  let payload;
  try { payload = await response.json(); } catch {}
  const candidates = [payload?.error?.code, payload?.error?.type, payload?.error,
    payload?.code, payload?.error_code];
  const reason = candidates.map(value => typeof value === 'string' ? reasons.get(value.toLowerCase()) : null)
    .find(Boolean) || (response.status === 429 ? 'MFA_VERIFY_RATE_LIMITED' : 'HTTP_ERROR');
  return validationError('MFA_VERIFICATION_FAILED', { reason, httpStatus: response.status });
}
