import { emailDomain, isPublicEmailDomain, normalizeDomain } from './sso-domain';

describe('SSO domain helpers', () => {
  it('normalizes what owners paste', () => {
    expect(normalizeDomain(' https://Acme.COM/ ')).toBe('acme.com');
    expect(normalizeDomain('mail.acme.co.uk.')).toBe('mail.acme.co.uk');
  });

  it('refuses things that are not host names', () => {
    expect(normalizeDomain('localhost')).toBeNull();
    expect(normalizeDomain('acme')).toBeNull();
    expect(normalizeDomain('-acme.com')).toBeNull();
    expect(normalizeDomain('acme..com')).toBeNull();
  });

  it('reads the domain of an email address', () => {
    expect(emailDomain('Jane@Acme.com')).toBe('acme.com');
    expect(emailDomain('no-at-sign')).toBeNull();
  });

  it('knows consumer mailboxes', () => {
    expect(isPublicEmailDomain('gmail.com')).toBe(true);
    expect(isPublicEmailDomain('acme.com')).toBe(false);
  });
});
