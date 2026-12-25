// Shared by the browser and API: boundary runs determine the separator width.
export function splitPasswordTotpLine(line) {
  const value = String(line || '').trim();
  // Split a trailing API URL first: its key may itself contain double dashes.
  const api = value.match(/^(.*?)(?:-{2,4}|\|)(https?\\?:\/\/[^\r\n]+)$/i);
  if (api) {
    const parts = splitPasswordTotpLine(api[1]);
    if (parts.length === 3) return [...parts, api[2].trim().replace(/^https?\\:/i, scheme => scheme.replace('\\', ''))];
  }
  // Match the email before looking for separators so dashes in it stay intact.
  const match = value.match(/^(.+?@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+?[a-z0-9]+)\s*(-{2,})(.*?)(-{2,})((?:[^-\r\n]|-(?!-))*)$/i);
  if (match && match[3]) {
    const [, email, left, middle, right, secret] = match;
    // A shorter run is the delimiter; excess dashes belong to the password.
    const width = Math.min(4, left.length, right.length);
    return [email.trim(), (left.slice(width) + middle + right.slice(width)).trim(), secret.trim()];
  }
  // Keep the existing API pipe format, without splitting pipes inside passwords.
  const pipe = value.match(/^([^|]+@[^|]+)\|(.+)\|([^|]+)$/);
  return pipe ? pipe.slice(1).map(part => part.trim()) : [];
}

export function normalizeEmailCodeApiUrl(value) {
  const text = String(value || '').trim().replace(/^https?\\:/i, scheme => scheme.replace('\\', ''));
  if (!text) return '';
  try {
    const url = new URL(text);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash || /[\r\n]/.test(text)) throw new Error();
    return url.href;
  } catch {
    throw new Error('邮箱接码 API 必须是有效的 HTTP(S) 地址');
  }
}
