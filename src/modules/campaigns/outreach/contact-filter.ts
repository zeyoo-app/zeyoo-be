/**
 * Keeps contact details and outside links out of a brand's free-text note (spec §9),
 * so the deal and the payment stay on Zeyoo. Catches the usual disguises: Arabic-Indic
 * digits, spaced-out numbers, "name at domain dot com", and bare domains.
 */

export type BlockedContent = 'PHONE' | 'EMAIL' | 'LINK';

export const BRAND_NOTE_MAX_LENGTH = 300;

/** Domains a note may link to: Zeyoo's own. */
const ALLOWED_DOMAINS = ['zeyoo.app'];

const ARABIC_INDIC_DIGITS = /[٠-٩۰-۹]/g;

/** Arabic-Indic (٠-٩) and Persian (۰-۹) digits become 0-9 before checking. */
function toLatinDigits(text: string): string {
  return text.replace(ARABIC_INDIC_DIGITS, (digit) => {
    const code = digit.charCodeAt(0);
    return String(code >= 0x06f0 ? code - 0x06f0 : code - 0x0660);
  });
}

// 7 or more digits, allowing spaces, dots, dashes, slashes and brackets between them.
const PHONE = /(?:\+|00)?\d(?:[\s().\-/]*\d){6,}/;

const EMAIL =
  /[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\]|\sat\s)\s*[a-z0-9-]+(?:\s*(?:\.|\(dot\)|\[dot\]|\sdot\s)\s*[a-z0-9-]+)+/i;

const URL_WITH_SCHEME = /\b(?:https?:\/\/|www\.)[^\s]+/gi;
// Bare domains such as instagram.com/brand or wa.me/123.
const BARE_DOMAIN =
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|me|app|ly|gg|link|sa|ae|info|biz|shop|store|xyz|tv|to|be|site|online)\b(?:\/[^\s]*)?/gi;

function hostOf(link: string): string {
  return link
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .split(/[/?#:]/)[0]
    .toLowerCase();
}

function isAllowedLink(link: string): boolean {
  const host = hostOf(link);
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

/** What a note contains that isn't allowed; empty when it may be sent. */
export function findBlockedContent(text: string): BlockedContent[] {
  const normalized = toLatinDigits(text);
  const found = new Set<BlockedContent>();
  if (EMAIL.test(normalized)) {
    found.add('EMAIL');
  }
  // An email address's domain is reported as the email, not as a link too.
  const withoutEmails = normalized.replace(new RegExp(EMAIL.source, 'gi'), ' ');
  const links = [
    ...(withoutEmails.match(URL_WITH_SCHEME) ?? []),
    ...(withoutEmails.match(BARE_DOMAIN) ?? []),
  ];
  if (links.some((link) => !isAllowedLink(link))) {
    found.add('LINK');
  }
  // Digits inside a link (an id in a path) are not a phone number.
  if (PHONE.test(withoutEmails.replace(URL_WITH_SCHEME, ' ').replace(BARE_DOMAIN, ' '))) {
    found.add('PHONE');
  }
  return [...found];
}
