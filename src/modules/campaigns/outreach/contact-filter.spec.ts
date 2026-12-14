import { findBlockedContent } from './contact-filter';

describe('findBlockedContent', () => {
  it.each([
    'Loved your last reel, we think our summer line suits you.',
    'Posts go live on 12 Jan, 2 videos of 30 seconds each.',
    'Brief is at https://zeyoo.app/creator/campaigns/abc and www.zeyoo.app works too.',
    'نحب محتواك، ونتمنى أن تنضم إلى حملتنا الصيفية.',
  ])('lets a clean note through: %s', (note) => {
    expect(findBlockedContent(note)).toEqual([]);
  });

  it.each([
    ['Call me on +966 50 123 4567', 'PHONE'],
    ['WhatsApp 050-123-4567', 'PHONE'],
    ['رقمي ٠٥٠١٢٣٤٥٦٧', 'PHONE'],
    ['(050) 123 45 67', 'PHONE'],
  ])('blocks a phone number: %s', (note, kind) => {
    expect(findBlockedContent(note)).toContain(kind);
  });

  it.each(['Email sara@brand.com', 'sara at brand dot com', 'sara [at] brand [dot] com'])(
    'blocks an email address: %s',
    (note) => {
      expect(findBlockedContent(note)).toEqual(['EMAIL']);
    },
  );

  it.each([
    'See https://brand.com/summer',
    'DM us on instagram.com/brand',
    'Chat on wa.me/966501234567',
    'www.brand.sa',
    'Fake https://zeyoo.app.evil.com/x',
  ])('blocks a link outside Zeyoo: %s', (note) => {
    expect(findBlockedContent(note)).toContain('LINK');
  });

  it('blocks "name at domain" either way it is read', () => {
    expect(findBlockedContent('DM us at instagram.com/brand')).not.toEqual([]);
  });
});
