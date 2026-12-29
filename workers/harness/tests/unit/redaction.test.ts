import { redactUntrustedText, wrapUntrusted } from '../../src/application/context/redaction';

describe('redaction', () => {
  it('redacts identifiers in the source label', () => {
    expect(wrapUntrusted('person@example.com', 'safe')).toBe('<untrusted-data name="[REDACTED_EMAIL]">\nsafe\n</untrusted-data>');
  });
  it('redacts a parenthesized area code', () => {
    expect(redactUntrustedText('phone: (800) 555-0199')).toBe('phone: [REDACTED_PHONE]');
  });
  it.each([
    ['phone=8005550199. 2026-12-27', 'phone=[REDACTED_PHONE]. 2026-12-27'],
    ['phone=8005550199. 403', 'phone=[REDACTED_PHONE]. 403'],
    ['phone=800.555.0199. 403', 'phone=[REDACTED_PHONE]. 403'],
    ['phone=8005550199 .403', 'phone=[REDACTED_PHONE] .403'],
  ])('treats a dot as a phone separator only between digits in %s', (input, expected) => {
    expect(redactUntrustedText(input)).toBe(expected);
  });
  it.each([
    ['Basic validation failed', 'Basic validation failed'],
    ['Basic dTpw', '[REDACTED_SECRET]'],
    ['token=Basic dTpw', 'token=[REDACTED_SECRET]'],
    ['Basic validation failed for Basic dTpw', 'Basic validation failed for [REDACTED_SECRET]'],
    ['basic dXNlcjpwYXNzMQ== failed', '[REDACTED_SECRET] failed'],
    ['Authorization: Basic validation', 'Authorization: [REDACTED_SECRET]'],
    ['Bearer synthetic', '[REDACTED_SECRET]'],
  ])('distinguishes credentials from ordinary text in %s', (input, expected) => {
    expect(redactUntrustedText(input)).toBe(expected);
  });
  it.each([
    'token=Bearer synthetic',
    'secret=-----BEGIN RSA PRIVATE KEY-----\nsynthetic\n-----END RSA PRIVATE KEY-----',
    JSON.stringify({
      password: 'alpha"synthetic',
      code: 403,
    }),
    JSON.stringify({
      Authorization: 'alpha"synthetic',
      code: 403,
    }),
    'password="alpha\\"synthetic" code=403',
    'Cookie: "alpha\\"synthetic" code=403',
    "password='alpha\\'synthetic' code=403",
  ])('masks the entire overlapping or escaped secret %s', input => {
    const result = redactUntrustedText(input);

    expect(result).not.toContain('synthetic');
    expect(result).toContain('[REDACTED_SECRET]');
    if (input.includes('403')) {
      expect(result).toContain('403');
    }
  });
  it('redacts every cookie value in a header', () => {
    expect(redactUntrustedText('Cookie: session=first; tracking=second')).toBe('Cookie: [REDACTED_SECRET]');
  });
  it('masks JSON fields by decoded key while retaining adjacent evidence', () => {
    const input = String.raw`{"headers":{"Authorization":["synthetic","other"]},"pass\u0077ord":{"value":"synthetic"},"code":403}`;

    expect(JSON.parse(redactUntrustedText(input))).toEqual({
      headers: { Authorization: '[REDACTED_SECRET]' },
      password: '[REDACTED_SECRET]',
      code: 403,
    });
  });
  it('preserves exact JSON identifiers while masking repeated keys and embedded credentials', () => {
    const text = '{"id":9876543210987654321, "token": 42,"token":null,"message":"Bearer synthetic"}';

    expect(redactUntrustedText(text)).toBe('{"id":9876543210987654321, "token": "[REDACTED_SECRET]","token":"[REDACTED_SECRET]","message":"[REDACTED_SECRET]"}');
  });
  it('preserves evidence after an unquoted secret field', () => {
    expect(redactUntrustedText('password=synthetic release=12345678')).toBe('password=[REDACTED_SECRET] release=12345678');
  });
  it.each([
    ['password:\n  "synthetic"\ncode: 403', 'password:\n  [REDACTED_SECRET]\ncode: 403'],
    ['password:\ncode: 403', 'password:\ncode: 403'],
    ['auth:\n  password:\n  code: 403', 'auth:\n  password:\n  code: 403'],
    ['password:\n  synthetic value\n  continued\ncode: 403', 'password:\n  [REDACTED_SECRET]\ncode: 403'],
    ['password: |-\n  synthetic\n  continued\ncode: 403', 'password: [REDACTED_SECRET]\ncode: 403'],
    ['password: >\n  synthetic\n  continued\ncode: 403', 'password: [REDACTED_SECRET]\ncode: 403'],
    ['auth:\r\n  password:\r\n    synthetic\r\n  code: 403', 'auth:\r\n  password:\r\n    [REDACTED_SECRET]\r\n  code: 403'],
    ['password=\nJWT_SECRET = synthetic', 'password=\nJWT_SECRET = [REDACTED_SECRET]'],
  ])('masks only the credential value when wrapping %s', (input, expected) => {
    expect(wrapUntrusted('event', input)).toBe('<untrusted-data name="event">\n' + expected + '\n</untrusted-data>');
  });
  it.each([
    '-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----',
    '-----BEGIN RSA PRIVATE KEY-----\nsynthetic\n-----END RSA PRIVATE KEY-----',
    'github_pat_synthetic123', 'sk-proj-synthetic123',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.syntheticSignature',
    'Authorization: Basic c3ludGhldGljOnNlY3JldA==',
    'Authorization: token synthetic',
    'Authorization: Digest username="user", response="synthetic"',
    'https://synthetic:@localhost/repo',
    'Cookie: session=synthetic; other=private',
    'Set-Cookie: session=synthetic; HttpOnly',
    'password=synthetic', '"secret": "synthetic"', 'AWS_SECRET_ACCESS_KEY=synthetic',
    'JWT_SECRET=synthetic', 'SMTP_PASSWORD=synthetic', 'redis://:synthetic@localhost',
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
