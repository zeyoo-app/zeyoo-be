import {
  formatDate,
  formatPlatforms,
  formatTerms,
  OUTREACH_TEMPLATES,
  renderTemplate,
} from './outreach-templates';

describe('outreach templates', () => {
  it('has every template in English and Arabic with the same fields', () => {
    for (const [key, template] of Object.entries(OUTREACH_TEMPLATES)) {
      const fields = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect({ key, fields: fields(template.ar) }).toEqual({ key, fields: fields(template.en) });
    }
  });

  it('renders the invitation exactly as approved', () => {
    const text = renderTemplate('INVITATION', 'en', {
      creator_name: 'Sara',
      brand_name: 'Oud House',
      campaign_title: 'Summer Launch',
      platforms: 'TikTok and Instagram',
      start_date: '1 Jan 2027',
      end_date: '1 Mar 2027',
      reward: 'USD 50.00 per post',
      brand_note: 'We love your style.',
    });
    expect(text).toBe(
      'Hi Sara, Oud House would like you to join "Summer Launch". You\'d post on TikTok and Instagram between 1 Jan 2027 and 1 Mar 2027, and earn USD 50.00 per post. We love your style. See the brief and reply on Zeyoo.',
    );
  });

  it('closes the gap an empty note leaves', () => {
    const text = renderTemplate('INVITATION', 'ar', {
      creator_name: 'سارة',
      brand_name: 'بيت العود',
      campaign_title: 'إطلاق الصيف',
      platforms: 'تيك توك',
      start_date: '1 يناير 2027',
      end_date: '1 مارس 2027',
      reward: 'USD 50.00 لكل منشور',
      brand_note: '',
    });
    expect(text).not.toMatch(/ {2}/);
    expect(text).toContain('اطّلع على التفاصيل');
  });

  it('shows the days the brand picked to a creator in the same time zone', () => {
    // The apps save a campaign from 00:00 to 23:59:59 in the brand's own time zone.
    const start = new Date('2027-01-01T00:00:00+03:00');
    const end = new Date('2027-03-01T23:59:59+03:00');
    expect(formatDate(start, 'en', 'Asia/Riyadh')).toBe('1 Jan 2027');
    expect(formatDate(end, 'en', 'Asia/Riyadh')).toBe('1 Mar 2027');
  });

  it('lists platforms and terms naturally in both languages', () => {
    expect(formatPlatforms(['TIKTOK', 'INSTAGRAM', 'X'], 'en')).toBe('TikTok, Instagram and X');
    expect(formatPlatforms(['TIKTOK', 'INSTAGRAM'], 'ar')).toBe('تيك توك وإنستغرام');
    const terms = {
      rewardType: 'FIXED_PER_ITEM' as const,
      rewardAmount: 6000,
      postCount: 2,
      currencyCode: 'SAR',
    };
    expect(formatTerms(terms, 'en')).toBe('2 posts at SAR 60.00 per post');
    expect(formatTerms(terms, 'ar')).toBe('منشورين مقابل SAR 60.00 لكل منشور');
  });
});
