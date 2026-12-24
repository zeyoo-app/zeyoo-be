import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * For URLs a brand gives (webhooks, linked videos): the server must never be sent into
 * Zeyoo's own network, so production allows only https to public addresses. Outside production, http to
 * localhost is allowed so integrations (and the e2e suite) can run locally.
 */
export function urlProblem(raw: string, production: boolean): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Enter a full URL, e.g. https://example.com/zeyoo/webhooks.';
  }
  if (url.username || url.password) return 'The URL must not contain a username or password.';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!production && url.protocol === 'http:' && isLocalHost(host)) return null;
  if (url.protocol !== 'https:') return 'The URL must start with https://.';
  if (isLocalHost(host) || (isIP(host) !== 0 && isPrivateAddress(host))) {
    return 'The URL must point to a public server.';
  }
  return null;
}

/** Resolves the host when it is used too, so a DNS name cannot point inside. */
export async function resolvesToPublicAddress(raw: string, production: boolean): Promise<boolean> {
  if (!production) return true;
  const host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
  try {
    const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    return addresses.length > 0 && addresses.every(({ address }) => !isPrivateAddress(address));
  } catch {
    return false;
  }
}

function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1'
  );
}

export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isPrivateAddress(lower.slice('::ffff:'.length));
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80')
  );
}
