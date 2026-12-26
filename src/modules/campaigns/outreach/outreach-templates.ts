import { RewardType, SocialPlatform } from '@prisma/client';

/** The languages every outreach template is written in. */
export type OutreachLocale = 'en' | 'ar';

export const OUTREACH_LOCALES: readonly OutreachLocale[] = ['en', 'ar'];

/**
 * The approved templates (spec §9). Brands fill the fields only; their free-text note
 * goes in {brand_note}. The four in the spec are INVITATION, FOLLOW_UP, COUNTER_OFFER
 * and OFFER_ACCEPTED. BRAND_COUNTER, OFFER_DECLINED and OFFER_EXPIRED carry the same
 * wording style for the steps the spec's negotiation needs but gives no template for.
 */
export const OUTREACH_TEMPLATES = {
  INVITATION: {
    en: 'Hi {creator_name}, {brand_name} would like you to join "{campaign_title}". You\'d post on {platforms} between {start_date} and {end_date}, and earn {reward}. {brand_note} See the brief and reply on Zeyoo.',
    ar: 'مرحبًا {creator_name}، تودّ {brand_name} انضمامك إلى حملة "{campaign_title}". ستنشر على {platforms} بين {start_date} و{end_date}، وتحصل على {reward}. {brand_note} اطّلع على التفاصيل وردّ عبر Zeyoo.',
  },
  FOLLOW_UP: {
    en: 'Hi {creator_name}, a reminder that {brand_name}\'s invitation to "{campaign_title}" is still open until {expiry_date}. Have a look when you have a moment.',
    ar: 'مرحبًا {creator_name}، نذكّرك بأن دعوة {brand_name} للانضمام إلى حملة "{campaign_title}" ما زالت متاحة حتى {expiry_date}. ألقِ نظرة عليها متى سنحت لك الفرصة.',
  },
  COUNTER_OFFER: {
    en: '{creator_name} is interested in "{campaign_title}" and proposes {proposed_terms}. Accept, decline or counter by {expiry_date}.',
    ar: '{creator_name} مهتم بحملة "{campaign_title}" ويقترح {proposed_terms}. يمكنك القبول أو الرفض أو تقديم عرض مقابل قبل {expiry_date}.',
  },
  BRAND_COUNTER: {
    en: 'Hi {creator_name}, {brand_name} replied to your proposal for "{campaign_title}" and offers {proposed_terms}. Accept or decline by {expiry_date}.',
    ar: 'مرحبًا {creator_name}، ردّت {brand_name} على اقتراحك لحملة "{campaign_title}" وتعرض {proposed_terms}. يمكنك القبول أو الرفض قبل {expiry_date}.',
  },
  OFFER_ACCEPTED: {
    en: 'You\'re in. {brand_name} and {creator_name} agreed to {final_terms} for "{campaign_title}". The brief and posting dates are on the campaign page.',
    ar: 'تم الاتفاق. اتفقت {brand_name} و{creator_name} على {final_terms} لحملة "{campaign_title}". تجد التفاصيل ومواعيد النشر في صفحة الحملة.',
  },
  // The campaign is still a draft: the creator can't open it until the brand publishes.
  OFFER_ACCEPTED_DRAFT: {
    en: '{brand_name} and {creator_name} agreed to {final_terms} for "{campaign_title}". {creator_name} can join as soon as {brand_name} publishes the campaign.',
    ar: 'اتفقت {brand_name} و{creator_name} على {final_terms} لحملة "{campaign_title}". يمكن لـ{creator_name} الانضمام فور نشر {brand_name} للحملة.',
  },
  // Sent when that campaign is published.
  CAMPAIGN_LIVE: {
    en: '"{campaign_title}" by {brand_name} is live. Join it to start posting on the terms you agreed: {final_terms}.',
    ar: 'أصبحت حملة "{campaign_title}" من {brand_name} متاحة الآن. انضم إليها لتبدأ النشر وفق الشروط المتفق عليها: {final_terms}.',
  },
  OFFER_DECLINED: {
    en: 'The offer for "{campaign_title}" between {brand_name} and {creator_name} was declined.',
    ar: 'تم رفض العرض الخاص بحملة "{campaign_title}" بين {brand_name} و{creator_name}.',
  },
  OFFER_EXPIRED: {
    en: 'The offer for "{campaign_title}" between {brand_name} and {creator_name} expired without an answer.',
    ar: 'انتهت مدة العرض الخاص بحملة "{campaign_title}" بين {brand_name} و{creator_name} دون رد.',
  },
  EMAIL_INVITE: {
    en: '{brand_name} would like you to join "{campaign_title}" on Zeyoo. You\'d post on {platforms} between {start_date} and {end_date}, and earn {reward}. {brand_note} Create your free Zeyoo account to see the brief.',
    ar: 'تودّ {brand_name} انضمامك إلى حملة "{campaign_title}" على Zeyoo. ستنشر على {platforms} بين {start_date} و{end_date}، وتحصل على {reward}. {brand_note} أنشئ حسابك المجاني على Zeyoo للاطلاع على التفاصيل.',
  },
} as const satisfies Record<string, Record<OutreachLocale, string>>;

export type OutreachTemplateKey = keyof typeof OUTREACH_TEMPLATES;

/** Short titles for the notification that carries each message. */
export const OUTREACH_TITLES: Record<OutreachTemplateKey, Record<OutreachLocale, string>> = {
  INVITATION: { en: 'New campaign invitation', ar: 'دعوة جديدة لحملة' },
  FOLLOW_UP: { en: 'Your invitation is still open', ar: 'دعوتك ما زالت متاحة' },
  COUNTER_OFFER: { en: 'Counter-offer received', ar: 'وصلك عرض مقابل' },
  BRAND_COUNTER: {
    en: 'The brand replied to your proposal',
    ar: 'ردّت العلامة التجارية على اقتراحك',
  },
  OFFER_ACCEPTED: { en: 'Offer accepted', ar: 'تم قبول العرض' },
  OFFER_ACCEPTED_DRAFT: { en: 'Offer accepted', ar: 'تم قبول العرض' },
  CAMPAIGN_LIVE: { en: 'Your campaign is live', ar: 'حملتك متاحة الآن' },
  OFFER_DECLINED: { en: 'Offer declined', ar: 'تم رفض العرض' },
  OFFER_EXPIRED: { en: 'Offer expired', ar: 'انتهت مدة العرض' },
  EMAIL_INVITE: { en: "You're invited to a campaign", ar: 'أنت مدعو إلى حملة' },
};

/** The footer under every outreach message a creator receives by email. */
export const CREATOR_CONTROLS_FOOTER: Record<OutreachLocale, string> = {
  en: 'Not interested? Open the message on Zeyoo to mute this brand or stop all brand offers.',
  ar: 'غير مهتم؟ افتح الرسالة على Zeyoo لكتم هذه العلامة التجارية أو إيقاف جميع عروض العلامات التجارية.',
};

export type TemplateFields = Record<string, string>;

/** Puts the field values in the braces, then tidies the gap an empty note leaves. */
export function renderTemplate(
  key: OutreachTemplateKey,
  locale: OutreachLocale,
  fields: TemplateFields,
): string {
  return OUTREACH_TEMPLATES[key][locale]
    .replace(/\{(\w+)\}/g, (match, name: string) => (name in fields ? fields[name] : match))
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function renderBoth(
  key: OutreachTemplateKey,
  fields: Record<OutreachLocale, TemplateFields>,
): Record<OutreachLocale, string> {
  return { en: renderTemplate(key, 'en', fields.en), ar: renderTemplate(key, 'ar', fields.ar) };
}

export function normalizeLocale(value: string | null | undefined): OutreachLocale {
  return value?.toLowerCase().startsWith('ar') ? 'ar' : 'en';
}

const PLATFORM_NAMES: Record<SocialPlatform, Record<OutreachLocale, string>> = {
  TIKTOK: { en: 'TikTok', ar: 'تيك توك' },
  INSTAGRAM: { en: 'Instagram', ar: 'إنستغرام' },
  SNAPCHAT: { en: 'Snapchat', ar: 'سناب شات' },
  YOUTUBE: { en: 'YouTube', ar: 'يوتيوب' },
  X: { en: 'X', ar: 'إكس' },
  FACEBOOK: { en: 'Facebook', ar: 'فيسبوك' },
};

export function formatPlatforms(platforms: SocialPlatform[], locale: OutreachLocale): string {
  const names = platforms.map((platform) => PLATFORM_NAMES[platform][locale]);
  if (names.length <= 1) return names.join('');
  const last = names[names.length - 1];
  const rest = names.slice(0, -1);
  return locale === 'ar' ? `${rest.join('، ')} و${last}` : `${rest.join(', ')} and ${last}`;
}

/** Amounts are minor units; every supported currency has two decimals. */
export function formatMoney(amountMinor: number, currencyCode: string): string {
  return `${currencyCode} ${(amountMinor / 100).toFixed(2)}`;
}

/** A date in the recipient's time zone, e.g. "18 Dec 2026" / "18 ديسمبر 2026". */
export function formatDate(date: Date, locale: OutreachLocale, timeZone: string): string {
  return new Intl.DateTimeFormat(locale === 'ar' ? 'ar-u-nu-latn' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone,
  }).format(date);
}

export interface OfferTerms {
  rewardType: RewardType | null;
  rewardAmount: number | null;
  postCount: number;
  currencyCode: string;
  /** What a Perk campaign gives, used when there is no cash reward. */
  perkTitle?: string | null;
}

/** "{reward}" in the invitation: the standard reward for one post. */
export function formatReward(terms: OfferTerms, locale: OutreachLocale): string {
  if (terms.rewardAmount === null || terms.rewardType === null) {
    return terms.perkTitle ?? (locale === 'ar' ? 'مكافأة الحملة' : 'the campaign perk');
  }
  const money = formatMoney(terms.rewardAmount, terms.currencyCode);
  if (terms.rewardType === 'PER_VIEW') {
    return locale === 'ar' ? `${money} لكل 1,000 مشاهدة` : `${money} per 1,000 views`;
  }
  return locale === 'ar' ? `${money} لكل منشور` : `${money} per post`;
}

/** "{proposed_terms}" / "{final_terms}": the reward and the number of posts. */
export function formatTerms(terms: OfferTerms, locale: OutreachLocale): string {
  const posts =
    locale === 'ar'
      ? terms.postCount === 1
        ? 'منشور واحد'
        : terms.postCount === 2
          ? 'منشورين'
          : `${terms.postCount} منشورات`
      : `${terms.postCount} ${terms.postCount === 1 ? 'post' : 'posts'}`;
  return locale === 'ar'
    ? `${posts} مقابل ${formatReward(terms, locale)}`
    : `${posts} at ${formatReward(terms, locale)}`;
}
