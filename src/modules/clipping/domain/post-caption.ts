export interface CaptionRules {
  hashtags: string[];
  mentions: string[];
  requiredCaption: string | null;
}

const withPrefix = (prefix: string, tag: string): string =>
  `${prefix}${tag
    .trim()
    .replace(/^[#@]+/, '')
    .replace(/\s+/g, '_')}`;

/** Everything a clip's caption must contain, as clippers see it. */
export function requiredTags(rules: CaptionRules): string[] {
  return [
    ...(rules.requiredCaption?.trim() ? [rules.requiredCaption.trim()] : []),
    ...rules.hashtags.map((tag) => withPrefix('#', tag)),
    ...rules.mentions.map((tag) => withPrefix('@', tag)),
  ];
}

/** Which required tags a post's caption leaves out. Case and Arabic marks do not matter. */
export function missingTags(caption: string, rules: CaptionRules): string[] {
  const text = normalise(caption);
  return requiredTags(rules).filter((tag) => {
    const wanted = normalise(tag);
    if (!/^[#@]/.test(wanted)) return !text.includes(wanted);
    // A whole tag: #zeyoo is not in #zeyoo2026.
    const pattern = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`${pattern}(?![\\p{L}\\p{N}_])`, 'u').test(text);
  });
}

/** Suggested text for the post, with every required tag in it. */
export function withRequiredTags(text: string, rules: CaptionRules): string {
  return [text.trim(), missingTags(text, rules).join(' ')].filter(Boolean).join('\n');
}

function normalise(text: string): string {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      // Vowel marks and the stretching line do not change an Arabic word.
      .replace(/[\u064B-\u0652\u0640]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}
