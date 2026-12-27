const SECRET_PATTERNS: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /sk-proj-[A-Za-z0-9_-]+/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /AKIA[0-9A-Z]{16}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
];
const SENSITIVE_FIELD = /(\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?(?:id|token)|aws_secret_access_key)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\r\n]+)/gi;
const SENSITIVE_HEADER = /(\b(?:authorization|proxy-authorization|cookie|set-cookie)\b["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,}\r\n]+)/gi;
const CREDENTIAL_URL = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi;

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MIN_PHONE_DIGITS = 7;
const MAX_PHONE_DIGITS = 15;
// Numeric evidence is ambiguous. Redact phone numbers only in named fields,
// including JSON keys, rather than treating every long number as a phone.
const PHONE_FIELD_PATTERN = /(\b(?:phone|phoneNumber|phone_number|mobile|telephone)\b["']?\s*[:=]\s*["']?)(\+?\d[\d ()-]*\d)/gi;

/**
 * Redacts credentials before Hawk or repository content is sent to a model.
 *
 * @param value - Untrusted text that may contain credentials.
 */
export function redactSecrets(value: string): string {
  const fields = value.replace(SENSITIVE_HEADER, '$1[REDACTED_SECRET]')
    .replace(SENSITIVE_FIELD, '$1[REDACTED_SECRET]')
    .replace(CREDENTIAL_URL, '$1[REDACTED_SECRET]@');

  return SECRET_PATTERNS.reduce((result, pattern) => result.replace(pattern, '[REDACTED_SECRET]'), fields);
}

/**
 * Redacts common direct identifiers while preserving the surrounding evidence.
 *
 * @param value - Text containing identifiers and diagnostic evidence.
 */
export function redactPii(value: string): string {
  return value.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(PHONE_FIELD_PATTERN, (match, prefix: string, phone: string) => {
      const digits = phone.replace(/\D/g, '').length;

      return digits >= MIN_PHONE_DIGITS && digits <= MAX_PHONE_DIGITS ? `${prefix}[REDACTED_PHONE]` : match;
    });
}

/**
 * @param value - Untrusted text to redact before model input.
 */
export function redactUntrustedText(value: string): string {
  return redactPii(redactSecrets(value));
}

/**
 * Delimiters make the data/instruction boundary explicit in model context.
 *
 * @param label - Name identifying the untrusted source.
 * @param value - Source text to redact and escape.
 */
export function wrapUntrusted(label: string, value: string): string {
  const escape = (text: string): string => text.replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

  const content = redactUntrustedText(value).replace(/&/g, '&amp;')
    .replace(/</g, '&lt;');

  return `<untrusted-data name="${escape(label)}">\n${content}\n</untrusted-data>`;
}
