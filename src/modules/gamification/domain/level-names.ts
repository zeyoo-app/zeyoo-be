import { CreatorLevel } from '@prisma/client';

export interface LevelName {
  en: string;
  ar: string;
  unlocksEn: string;
  unlocksAr: string;
}

/** Wording for notifications; the apps carry their own for screens. */
export const LEVEL_NAMES: Record<CreatorLevel, LevelName> = {
  STARTER: { en: 'Starter', ar: 'مبتدئ', unlocksEn: '', unlocksAr: '' },
  RISING: {
    en: 'Rising',
    ar: 'صاعد',
    unlocksEn: 'Brands now see your level badge on your profile.',
    unlocksAr: 'تظهر الآن شارة مستواك للعلامات التجارية في ملفك.',
  },
  PRO: {
    en: 'Pro',
    ar: 'محترف',
    unlocksEn: 'You now rank higher when brands look for creators.',
    unlocksAr: 'تظهر الآن في ترتيب أعلى عندما تبحث العلامات التجارية عن صنّاع المحتوى.',
  },
  ELITE: {
    en: 'Elite',
    ar: 'نخبة',
    unlocksEn: 'You now see private campaigns you are invited to 24 hours before others.',
    unlocksAr: 'ترى الآن الحملات الخاصة التي تُدعى إليها قبل غيرك بـ 24 ساعة.',
  },
  ICON: {
    en: 'Icon',
    ar: 'أيقونة',
    unlocksEn: 'You are now featured when brands look for creators.',
    unlocksAr: 'تظهر الآن ضمن المميّزين عندما تبحث العلامات التجارية عن صنّاع المحتوى.',
  },
};
