import { isScalar, parseAllDocuments, visit } from 'yaml';

const SECRET_PATTERNS: RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]+/g,
  /sk-proj-[A-Za-z0-9_-]+/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /AKIA[0-9A-Z]{16}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
];
const BASIC_CREDENTIAL = /\bBasic\s+(?=([A-Za-z0-9+/]+={0,2}))/gi;
const SECRET_MARKER = '[REDACTED_SECRET]';
const FIELD_NAME = /\b(?:[a-z0-9_]+_)?(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session(?:[_-]?(?:id|token))?|secret_access_key)\b/;
const HEADER_NAME = /\b(?:authorization|proxy-authorization|cookie|set-cookie)\b/;
const SENSITIVE_NAME = '(?:' + FIELD_NAME.source + '|' + HEADER_NAME.source + ')';
const SENSITIVE_KEY = new RegExp(SENSITIVE_NAME + '$', 'i');
const YAML_FIELD = new RegExp(SENSITIVE_NAME + /["']?[ \t]*:/.source, 'i');
const QUOTED_VALUE = /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/;

/**
 * @param name - Credential field or header name.
 * @param unquoted - Value boundary for unquoted text.
 */
function fieldPattern(name: RegExp, unquoted: RegExp): RegExp {
  return new RegExp('(' + name.source + /["']?[ \t]*[:=][ \t]*/.source + ')(?:' + QUOTED_VALUE.source + '|' + unquoted.source + ')', 'gi');
}

// Capture the prefix to keep the field name or URL scheme in the output.
const SENSITIVE_FIELD = fieldPattern(FIELD_NAME, /[^\s,;}]+/);
const SENSITIVE_HEADER = fieldPattern(HEADER_NAME, /[^\r\n]+/);
const CREDENTIAL_URL = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]*(?=@)/gi;

const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const MIN_PHONE_DIGITS = 7;
const MAX_PHONE_DIGITS = 15;
// Numeric evidence is ambiguous. Redact phone numbers only in named fields,
// including JSON keys, rather than treating every long number as a phone.
// A period separates digits only when it touches both of them.
const PHONE_FIELD_PATTERN = /(\b(?:phone|phoneNumber|phone_number|mobile|telephone)\b["']?\s*[:=]\s*["']?)(\+?\(?\d(?:[ ()-]*\d|\.\d)+)/gi;

/**
 * Collect YAML scalar offsets without resolving aliases or rewriting the document.
 *
 * @param text - Untrusted text that may contain indented YAML values.
 */
function yamlSecretRanges(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];

  if (!/\n[ \t]/.test(text) || !YAML_FIELD.test(text)) {
    return ranges;
  }
  const documents = parseAllDocuments(text, {
    schema: 'failsafe',
    prettyErrors: false,
    logLevel: 'silent',
  });

  for (const document of documents) {
    visit(document, {
      Pair(_, { key, value }) {
        if (!isScalar(key) || !SENSITIVE_KEY.test(String(key.value).trim()) || !isScalar(value) || !value.range) {
          return;
        }
        const [start, valueEnd] = value.range;
        let end = valueEnd;

        // Block scalar ranges include the line break before the next key.
        while (end > start && (text[end - 1] === '\n' || text[end - 1] === '\r')) {
          end--;
        }
        if (end > start) {
          ranges.push({
            start,
            end,
          });
        }
      },
    });
  }

  return ranges;
}

/**
 * Redacts credentials in unstructured text.
 *
 * @param value - Untrusted text that may contain credentials.
 */
function redactTextSecrets(value: string): string {
  // Every detector sees the same input. A field can cover just the first word
  // of a longer credential, such as a Bearer value or multiline private key.
  const ranges = yamlSecretRanges(value);

  // RFC 7617 separates the user ID and password with a colon. Only require
  // this in free text, since authorization headers are always sensitive.
  for (const match of value.matchAll(BASIC_CREDENTIAL)) {
    const [prefix, encoded] = match;

    if (Buffer.from(encoded, 'base64').includes(':')) {
      ranges.push({
        start: match.index,
        end: match.index + prefix.length + encoded.length,
      });
    }
  }

  for (const pattern of [...SECRET_PATTERNS, SENSITIVE_HEADER, SENSITIVE_FIELD, CREDENTIAL_URL]) {
    for (const match of value.matchAll(pattern)) {
      ranges.push({
        start: match.index + (match[1]?.length ?? 0),
        end: match.index + match[0].length,
      });
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  let result = '';
  let cursor = 0;

  for (const { start, end } of ranges) {
    if (start >= cursor) {
      result += value.slice(cursor, start) + SECRET_MARKER;
    }
    cursor = Math.max(cursor, end);
  }

  return result + value.slice(cursor);
}

/**
 * Walk validated JSON tokens so masking a header array or object leaves
 * neighboring evidence (including large numeric IDs) byte-for-byte intact.
 *
 * @param value - Complete JSON object or array.
 */
function redactJson(value: string): string {
  const tokens = /"(?:\\.|[^"\\])*"(\s*:)?|[[\]{}]|[^\s,:[\]{}"]+/g;
  let maskNext = false;
  let depth = 0;
  let cursor = 0;
  let result = '';

  for (const match of value.matchAll(tokens)) {
    const [token, separator] = match;
    const end = match.index + token.length;

    if (maskNext || depth > 0) {
      if (maskNext) {
        result += value.slice(cursor, match.index) + JSON.stringify(SECRET_MARKER);
        maskNext = false;
      }
      if (token === '[' || token === '{') {
        depth++;
      } else if (token === ']' || token === '}') {
        depth--;
      }
      cursor = end;
      continue;
    }
    if (!token.startsWith('"')) {
      continue;
    }
    const text: string = JSON.parse(token.slice(0, token.length - (separator?.length ?? 0)));
    const clean = redactTextSecrets(text);

    maskNext = !!separator && SENSITIVE_KEY.test(text.trim());
    if (clean !== text) {
      result += value.slice(cursor, match.index) + JSON.stringify(clean) + (separator ?? '');
      cursor = end;
    }
  }

  return result + value.slice(cursor);
}

/**
 * @param value - Untrusted text that may contain credentials.
 */
export function redactSecrets(value: string): string {
  if (/^\s*(?:\{|\[)/.test(value)) {
    try {
      JSON.parse(value);

      return redactJson(value);
    } catch {
      // Partial JSON and log fragments still need the text detectors.
    }
  }

  return redactTextSecrets(value);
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

  return `<untrusted-data name="${escape(redactUntrustedText(label))}">\n${content}\n</untrusted-data>`;
}
