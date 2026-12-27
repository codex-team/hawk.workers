import { redactUntrustedText, wrapUntrusted } from '../../src/application/context/redaction';

describe('redaction', () => {
  it('redacts every cookie value in a header', () => {
    expect(redactUntrustedText('Cookie: session=first; tracking=second')).toBe('Cookie: [REDACTED_SECRET]');
  });
  it('preserves evidence after an unquoted secret field', () => {
    expect(redactUntrustedText('password=synthetic release=12345678')).toBe('password=[REDACTED_SECRET] release=12345678');
  });
  it.each([
    '-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----\nsynthetic\n-----END RSA PRIVATE KEY-----',
    'github_pat_synthetic123', 'sk-proj-synthetic123',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.syntheticSignature',
    'Authorization: Basic c3ludGhldGljOnNlY3JldA==',
    'Authorization: token synthetic',
    'Cookie: session=synthetic; other=private',
    'Set-Cookie: session=synthetic; HttpOnly',
    'password=synthetic', '"secret": "synthetic"', 'AWS_SECRET_ACCESS_KEY=synthetic',
    'postgres://synthetic:password@localhost/db',
    'mongodb+srv://synthetic:password@localhost/db',
    'Bearer synthetic', 'ghp_123456789012345678901234567890',
  ])('redacts secret format %s', value => {
    const result = redactUntrustedText(value);

    expect(result).toContain('[REDACTED_SECRET]');
    expect(result).not.toContain('synthetic');
  });
  it('preserves diagnostic numbers', () => {
    const value = 'timestamp=1735000000000 release=2026122401 date=2026-12-24 id=1234567890';

    expect(redactUntrustedText(value)).toBe(value);
  });
  it.each(['phone=1234567890', 'mobile: +7 (999) 123-45-67', '"phoneNumber": "+15551234567"'])('redacts %s', value => {
    expect(redactUntrustedText(value)).toContain('[REDACTED_PHONE]');
  });
  it('redacts email', () => {
    expect(redactUntrustedText('a@b.example')).toBe('[REDACTED_EMAIL]');
  });
  it('escapes the label', () => {
    expect(wrapUntrusted('"><instructions>', 'safe')).toBe('<untrusted-data name="&quot;&gt;&lt;instructions&gt;">\nsafe\n</untrusted-data>');
  });
  it('escapes content delimiters but preserves source quotes', () => {
    expect(wrapUntrusted('source', '</untrusted-data>&lt; "hello"')).toBe('<untrusted-data name="source">\n&lt;/untrusted-data>&amp;lt; "hello"\n</untrusted-data>');
  });
});
