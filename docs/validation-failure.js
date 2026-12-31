// Shared, allowlisted contract. Never expose upstream bodies or exception stacks.
export const VALIDATION_FAILURES = Object.freeze({
  BROWSER_CLOSED: '验证浏览器意外关闭，恢复次数已用尽，请检查运行环境',
  BROWSER_UNAVAILABLE: '验证浏览器无法启动，请检查浏览器安装及运行环境',
  BROWSER_WORKER_EXITED: '验证进程异常退出，请检查进程退出记录',
  BROWSER_PROTOCOL_ERROR: '验证进程返回格式错误，请检查服务版本是否一致',
  BROWSER_PROXY_FAILED: '浏览器代理连接失败，请检查本次任务的代理',
  BROWSER_NAVIGATION_FAILED: '验证页面加载失败，请检查网络及浏览器环境',
  BROWSER_CLEANUP_FAILED: '浏览器资源回收失败，相关执行槽位已隔离',
  VALIDATION_TIMEOUT: '辅助验证超时，已停止后续验证操作',
  VALIDATION_CANCELLED: '辅助验证已取消',
  VALIDATION_CONFIG_MISSING: '没有可用的验证通道，请检查浏览器或备用通道配置',
  VALIDATION_PROVIDER_FAILED: '备用验证通道失败，请检查配置或服务状态',
  VALIDATION_CHALLENGE_FAILED: '辅助验证未完成，请稍后重试或人工处理',
  VALIDATION_CONTEXT_MISMATCH: '验证结果与当前登录上下文不一致，已拒绝继续提交',
  EMAIL_VERIFICATION_REQUIRED: '上游仍要求邮箱验证，无法继续密码登录；已停止自动重试，请在官方页面完成验证后再试',
  EMAIL_CODE_API_UNAVAILABLE: '邮箱接码 API 请求失败，请检查接口状态；未重复提交登录凭据',
  EMAIL_CODE_API_INVALID: '邮箱接码 API 返回格式无效、邮箱不匹配或地址不可访问',
  EMAIL_CODE_TIMEOUT: '等待新的邮箱验证码超时，本次登录已停止',
  EMAIL_CODE_LINK_ONLY: '邮箱接码 API 仅返回安全登录链接，请在官方页面完成登录',
  EMAIL_CODE_REJECTED: '邮箱验证码未获上游确认，本次登录已停止，请获取新验证码后再试',
  EMAIL_CODE_MANUAL_TIMEOUT: '等待手动邮箱验证码超时，本次登录已停止',
  EMAIL_CODE_MANUAL_CANCELLED: '已取消此账号的手动邮箱验证，本次登录已停止',
  EMAIL_CODE_MANUAL_UNAVAILABLE: '当前等待手动验证码的账号过多，请减少本次账号数量',
  ACCOUNT_DEACTIVATED: '上游明确报告账号已停用、删除或受限；已停止登录与自动重试',
  AUTH_CONTINUATION_FAILED: '身份验证后的 OAuth 授权未完成，已停止重复提交密码和 2FA；请稍后重试或在官方页面核查登录状态',
  MFA_VERIFICATION_FAILED: '2FA 验证流程未完成，已停止自动重试；不能仅凭 HTTP 状态判断密钥是否错误',
  WORKSPACE_DISCOVERY_FAILED: '账号验证已完成，但当前认证响应、授权页和 Cookie 均未提供可用工作区列表；已停止重复提交密码和 2FA',
  WORKSPACE_CATALOG_UNAVAILABLE: '授权服务已返回首个 RT，但缺少可用的工作区列表，无法确认其归属。本次未保存该凭据。',
  WORKSPACE_OWNERSHIP_UNCONFIRMED: '工作区归属信息不足或互相矛盾，已停止保存本次凭据。',
  WORKSPACE_CREDENTIAL_CONFLICT: '两个工作区返回了同一份 RT，已停止写入其他工作区。先前确认的归属仍有效。',
});
const stages = new Set(['sentinel', 'requirements', 'provider', 'browser_queue', 'browser_start',
  'browser_context', 'browser_navigation', 'browser_verify', 'browser_cleanup', 'mfa_page', 'mfa_submit']);

const reasons = new Set(['HTTP_ERROR', 'EDGE_CHALLENGE', 'SDK_NOT_READY', 'NAVIGATION_TIMEOUT', 'NAVIGATION_INTERRUPTED',
  'ERR_ABORTED', 'ERR_CONNECTION_RESET', 'ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_TIMED_OUT',
  'ERR_TIMED_OUT', 'ERR_EMPTY_RESPONSE', 'ERR_NETWORK_CHANGED', 'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_REFUSED', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_DATE_INVALID',
  'ERR_CERT_COMMON_NAME_INVALID', 'ERR_SSL_PROTOCOL_ERROR',
  'EMAIL_API_SHAPE', 'EMAIL_API_MAILBOX', 'EMAIL_API_CODE', 'EMAIL_API_JSON',
  'EMAIL_VERIFY_JSON', 'EMAIL_VERIFY_CHALLENGE', 'EMAIL_VERIFY_CONTINUATION', 'EMAIL_VERIFY_REPLAY', 'EMAIL_VERIFY_ORIGIN',
  'EMAIL_VERIFY_FORBIDDEN', 'EMAIL_VERIFY_EDGE', 'EMAIL_VERIFY_SESSION', 'EMAIL_VERIFY_STAGE',
  'EMAIL_VERIFY_INVALID', 'EMAIL_VERIFY_EXPIRED', 'EMAIL_VERIFY_RATE_LIMITED', 'EMAIL_VERIFY_ACCOUNT',
  'MFA_VERIFY_SESSION', 'MFA_VERIFY_STAGE', 'MFA_VERIFY_INVALID', 'MFA_VERIFY_EXPIRED',
  'MFA_VERIFY_RATE_LIMITED', 'MFA_VERIFY_NETWORK', 'MFA_VERIFY_EDGE', 'MFA_VERIFY_FORBIDDEN', 'MFA_VERIFY_ACCOUNT']);

const emailReasons = Object.freeze({
  MFA_VERIFY_EDGE: '2FA 请求被上游访问防护拦截，不能据此判断密钥是否正确；已停止',
  MFA_VERIFY_FORBIDDEN: '上游拒绝访问 2FA 接口，未说明验证码是否有效；已停止',
  MFA_VERIFY_SESSION: '上游要求重新开始认证或报告登录会话已失效；本次已停止，未重放密码和 2FA',
  MFA_VERIFY_STAGE: '当前 2FA 认证步骤或状态不一致；本次已停止',
  MFA_VERIFY_INVALID: '上游明确拒绝本次 2FA 验证码；本次已停止，请核对密钥和系统时间',
  MFA_VERIFY_EXPIRED: '上游报告本次 2FA 验证码已过期；本次已停止',
  MFA_VERIFY_RATE_LIMITED: '上游限制了 2FA 请求频率；本次已停止',
  MFA_VERIFY_NETWORK: '加载 2FA 验证页面时连接失败，尚未提交验证码',
  EMAIL_API_SHAPE: '接码接口返回结构不符合约定',
  EMAIL_API_MAILBOX: '接码接口返回的邮箱与当前账号不一致',
  EMAIL_API_CODE: '接码接口未返回六位数字验证码',
  EMAIL_API_JSON: '接码接口返回的内容不是有效 JSON',
  EMAIL_VERIFY_JSON: '邮箱验证接口返回的内容不是有效 JSON',
  EMAIL_VERIFY_CHALLENGE: '上游仍停留在邮箱验证码步骤',
  EMAIL_VERIFY_CONTINUATION: '邮箱验证接口未提供后续登录地址',
  EMAIL_VERIFY_REPLAY: '邮箱验证后要求重新提交已完成的密码或 2FA',
  EMAIL_VERIFY_ORIGIN: '邮箱验证后跳转到非预期域名',
  EMAIL_VERIFY_FORBIDDEN: '上游拒绝访问邮箱验证接口，未说明验证码是否有效；已停止本次登录',
  EMAIL_VERIFY_EDGE: '邮箱验证请求被上游访问防护拦截；不能据此判断验证码是否有效',
  EMAIL_VERIFY_SESSION: '上游明确报告登录会话无效或已过期；已停止本次登录',
  EMAIL_VERIFY_STAGE: '上游明确报告当前认证步骤或状态无效；已停止本次登录',
  EMAIL_VERIFY_INVALID: '上游明确报告邮箱验证码不正确；已停止本次登录',
  EMAIL_VERIFY_EXPIRED: '上游明确报告邮箱验证码已过期；已停止本次登录',
  EMAIL_VERIFY_RATE_LIMITED: '邮箱验证接口请求受到限流；已停止本次登录',
  EMAIL_VERIFY_ACCOUNT: '上游明确报告账号已停用或受限；已停止本次登录',
});

const catalogReasons = Object.freeze({
  EMPTY_CATALOG: '工作区列表为空',
  WORKSPACE_SESSION_MISSING: '缺少工作区会话信息',
  WORKSPACE_SESSION_INVALID: '工作区会话信息不可解析',
});

export function validationFailureFields(input) {
  const source = input?.validationFailure || input;
  if (!source || !Object.hasOwn(VALIDATION_FAILURES, source.code)) return {};
  const failure = { code: source.code, retryable: false };
  // Stopping the current flow/monitor must not forbid explicit recovery of
  // browser/context failures. Derive this locally; never trust an input flag.
  if (['BROWSER_NAVIGATION_FAILED', 'VALIDATION_CONTEXT_MISMATCH'].includes(source.code)) {
    failure.manualRetryable = true;
  }
  if (stages.has(source.stage)) failure.stage = source.stage;
  if (typeof source.reason === 'string' && (source.code === 'WORKSPACE_CATALOG_UNAVAILABLE' ? Object.hasOwn(catalogReasons, source.reason) : reasons.has(source.reason))) {
    failure.reason = source.reason;
  }
  if ((['HTTP_ERROR', 'EDGE_CHALLENGE'].includes(failure.reason) || failure.reason?.startsWith('EMAIL_VERIFY_') || failure.reason?.startsWith('MFA_VERIFY_'))
    && Number.isInteger(source.httpStatus) && source.httpStatus >= 400 && source.httpStatus <= 599) {
    failure.httpStatus = source.httpStatus;
  }
  if (Number.isInteger(source.attempt) && source.attempt >= 1 && source.attempt <= 2) failure.attempt = source.attempt;
  for (const key of ['causeCode', 'cleanupCode']) {
    if (Object.hasOwn(VALIDATION_FAILURES, source[key])) failure[key] = source[key];
  }
  return { validationFailure: failure };
}

export function isValidationAccessBlocked(input) {
  const failure = validationFailureFields(input).validationFailure;
  return failure?.code === 'BROWSER_NAVIGATION_FAILED' && (failure.reason === 'EDGE_CHALLENGE'
    || (failure.reason === 'HTTP_ERROR' && [403, 429].includes(failure.httpStatus)));
}

export function validationFailureHint(input) {
  const failure = validationFailureFields(input).validationFailure;
  if (!failure) return '';
  if (failure.code === 'ACCOUNT_DEACTIVATED') {
    return VALIDATION_FAILURES.ACCOUNT_DEACTIVATED + (failure.httpStatus ? `（HTTP ${failure.httpStatus}）` : '');
  }
  if (failure.code === 'MFA_VERIFICATION_FAILED' && emailReasons[failure.reason]) {
    return emailReasons[failure.reason] + (failure.httpStatus ? `（HTTP ${failure.httpStatus}）` : '');
  }
  if (failure.code === 'EMAIL_CODE_REJECTED' && emailReasons[failure.reason]) {
    return emailReasons[failure.reason] + (failure.httpStatus ? `（HTTP ${failure.httpStatus}）` : '');
  }
  if (failure.code === 'WORKSPACE_CATALOG_UNAVAILABLE' && failure.reason) {
    return `已返回首个 RT。${catalogReasons[failure.reason]}，无法核对凭据归属。本次未保存凭据。请在官方页面核对当前账号可访问的工作区。`;
  }
  if (isValidationAccessBlocked(failure)) {
    const detail = failure.reason === 'EDGE_CHALLENGE' ? `Cloudflare challenge${failure.httpStatus ? `，HTTP ${failure.httpStatus}` : ''}` : `HTTP ${failure.httpStatus}`;
    if (failure.httpStatus === 429) return `验证页面请求受到限流，已停止自动重试；请稍后再试（${detail}）`;
    return `上游限制了服务器浏览器访问，已停止自动重试；请在官方页面完成验证或联系服务方核查访问限制（${detail}）。此结果不能判断密码或 2FA 是否正确`;
  }
  const detail = failure.httpStatus ? `HTTP ${failure.httpStatus}`
    : failure.reason === 'SDK_NOT_READY' ? '验证 SDK 未就绪'
      : emailReasons[failure.reason] || (failure.reason === 'NAVIGATION_TIMEOUT' ? '页面加载超时'
        : failure.reason === 'NAVIGATION_INTERRUPTED' ? '页面跳转中断' : failure.reason);
  return VALIDATION_FAILURES[failure.code] + (detail ? `（${detail}）` : '');
}

export function validationFailureLabel(input) {
  const failure = validationFailureFields(input).validationFailure;
  if (!failure) return '';
  if (failure.code === 'ACCOUNT_DEACTIVATED') return '账号已停用或受限';
  if (failure.code === 'MFA_VERIFICATION_FAILED') return failure.reason === 'MFA_VERIFY_SESSION' ? '2FA 登录会话已失效' : '2FA 验证未完成';
  if (failure.code === 'EMAIL_CODE_REJECTED') {
    const label = {
      EMAIL_VERIFY_FORBIDDEN: '邮箱验证访问被拒绝',
      EMAIL_VERIFY_EDGE: '邮箱验证访问受限',
      EMAIL_VERIFY_SESSION: '登录会话已失效',
      EMAIL_VERIFY_STAGE: '认证步骤不一致',
      EMAIL_VERIFY_INVALID: '邮箱验证码不正确',
      EMAIL_VERIFY_EXPIRED: '邮箱验证码已过期',
      EMAIL_VERIFY_RATE_LIMITED: '邮箱验证请求限流',
      EMAIL_VERIFY_ACCOUNT: '账号受限',
    }[failure.reason];
    if (label) return label;
  }
  if (isValidationAccessBlocked(failure)) return failure.httpStatus === 429 ? '上游请求限流' : '上游访问受限';
  if (failure.code === 'EMAIL_VERIFICATION_REQUIRED') return '需要邮箱验证';
  if (failure.code.startsWith('EMAIL_CODE_')) return '邮箱验证未完成';
  if (failure.code === 'AUTH_CONTINUATION_FAILED') return '登录授权未完成';
  if (failure.code === 'WORKSPACE_DISCOVERY_FAILED') return '工作区授权失败';
  if (['WORKSPACE_CATALOG_UNAVAILABLE', 'WORKSPACE_OWNERSHIP_UNCONFIRMED', 'WORKSPACE_CREDENTIAL_CONFLICT'].includes(failure.code)) return '工作区归属待确认';
  if (failure.code === 'VALIDATION_TIMEOUT') return '辅助验证超时';
  if (failure.code === 'VALIDATION_CANCELLED') return '辅助验证已取消';
  return '辅助验证失败';
}
