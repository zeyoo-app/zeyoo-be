/**
 * Home cities a creator can pick when they share no device location (web, or location
 * permission refused). The city's centre stands in for where they are.
 */
export interface City {
  id: string;
  nameEn: string;
  nameAr: string;
  /** ISO 3166-1 alpha-2. */
  countryCode: string;
  lat: number;
  lng: number;
}

export const CITIES: readonly City[] = [
  // Saudi Arabia
  {
    id: 'riyadh',
    nameEn: 'Riyadh',
    nameAr: 'الرياض',
    countryCode: 'SA',
    lat: 24.7136,
    lng: 46.6753,
  },
  { id: 'jeddah', nameEn: 'Jeddah', nameAr: 'جدة', countryCode: 'SA', lat: 21.4858, lng: 39.1925 },
  {
    id: 'makkah',
    nameEn: 'Makkah',
    nameAr: 'مكة المكرمة',
    countryCode: 'SA',
    lat: 21.3891,
    lng: 39.8579,
  },
  {
    id: 'madinah',
    nameEn: 'Madinah',
    nameAr: 'المدينة المنورة',
    countryCode: 'SA',
    lat: 24.5247,
    lng: 39.5692,
  },
  {
    id: 'dammam',
    nameEn: 'Dammam',
    nameAr: 'الدمام',
    countryCode: 'SA',
    lat: 26.4207,
    lng: 50.0888,
  },
  {
    id: 'khobar',
    nameEn: 'Al Khobar',
    nameAr: 'الخبر',
    countryCode: 'SA',
    lat: 26.2172,
    lng: 50.1971,
  },
  {
    id: 'dhahran',
    nameEn: 'Dhahran',
    nameAr: 'الظهران',
    countryCode: 'SA',
    lat: 26.2361,
    lng: 50.0393,
  },
  {
    id: 'jubail',
    nameEn: 'Jubail',
    nameAr: 'الجبيل',
    countryCode: 'SA',
    lat: 27.0046,
    lng: 49.646,
  },
  {
    id: 'hofuf',
    nameEn: 'Al Ahsa',
    nameAr: 'الأحساء',
    countryCode: 'SA',
    lat: 25.3833,
    lng: 49.5833,
  },
  { id: 'taif', nameEn: 'Taif', nameAr: 'الطائف', countryCode: 'SA', lat: 21.2703, lng: 40.4158 },
  { id: 'tabuk', nameEn: 'Tabuk', nameAr: 'تبوك', countryCode: 'SA', lat: 28.3835, lng: 36.5662 },
  { id: 'abha', nameEn: 'Abha', nameAr: 'أبها', countryCode: 'SA', lat: 18.2164, lng: 42.5053 },
  {
    id: 'khamis-mushait',
    nameEn: 'Khamis Mushait',
    nameAr: 'خميس مشيط',
    countryCode: 'SA',
    lat: 18.3,
    lng: 42.7333,
  },
  {
    id: 'buraidah',
    nameEn: 'Buraidah',
    nameAr: 'بريدة',
    countryCode: 'SA',
    lat: 26.326,
    lng: 43.975,
  },
  { id: 'hail', nameEn: 'Hail', nameAr: 'حائل', countryCode: 'SA', lat: 27.5114, lng: 41.7208 },
  { id: 'jazan', nameEn: 'Jazan', nameAr: 'جازان', countryCode: 'SA', lat: 16.8892, lng: 42.5511 },
  {
    id: 'najran',
    nameEn: 'Najran',
    nameAr: 'نجران',
    countryCode: 'SA',
    lat: 17.4917,
    lng: 44.1322,
  },
  { id: 'yanbu', nameEn: 'Yanbu', nameAr: 'ينبع', countryCode: 'SA', lat: 24.0895, lng: 38.0618 },
  {
    id: 'al-kharj',
    nameEn: 'Al Kharj',
    nameAr: 'الخرج',
    countryCode: 'SA',
    lat: 24.1556,
    lng: 47.3346,
  },
  { id: 'al-ula', nameEn: 'AlUla', nameAr: 'العلا', countryCode: 'SA', lat: 26.6085, lng: 37.9232 },
  // Gulf and the wider region
  { id: 'dubai', nameEn: 'Dubai', nameAr: 'دبي', countryCode: 'AE', lat: 25.2048, lng: 55.2708 },
  {
    id: 'abu-dhabi',
    nameEn: 'Abu Dhabi',
    nameAr: 'أبوظبي',
    countryCode: 'AE',
    lat: 24.4539,
    lng: 54.3773,
  },
  {
    id: 'sharjah',
    nameEn: 'Sharjah',
    nameAr: 'الشارقة',
    countryCode: 'AE',
    lat: 25.3463,
    lng: 55.4209,
  },
  {
    id: 'al-ain',
    nameEn: 'Al Ain',
    nameAr: 'العين',
    countryCode: 'AE',
    lat: 24.2075,
    lng: 55.7447,
  },
  {
    id: 'kuwait-city',
    nameEn: 'Kuwait City',
    nameAr: 'مدينة الكويت',
    countryCode: 'KW',
    lat: 29.3759,
    lng: 47.9774,
  },
  { id: 'doha', nameEn: 'Doha', nameAr: 'الدوحة', countryCode: 'QA', lat: 25.2854, lng: 51.531 },
  {
    id: 'manama',
    nameEn: 'Manama',
    nameAr: 'المنامة',
    countryCode: 'BH',
    lat: 26.2285,
    lng: 50.586,
  },
  { id: 'muscat', nameEn: 'Muscat', nameAr: 'مسقط', countryCode: 'OM', lat: 23.588, lng: 58.3829 },
  { id: 'amman', nameEn: 'Amman', nameAr: 'عمّان', countryCode: 'JO', lat: 31.9539, lng: 35.9106 },
  {
    id: 'cairo',
    nameEn: 'Cairo',
    nameAr: 'القاهرة',
    countryCode: 'EG',
    lat: 30.0444,
    lng: 31.2357,
  },
  {
    id: 'alexandria',
    nameEn: 'Alexandria',
    nameAr: 'الإسكندرية',
    countryCode: 'EG',
    lat: 31.2001,
    lng: 29.9187,
  },
  { id: 'london', nameEn: 'London', nameAr: 'لندن', countryCode: 'GB', lat: 51.5072, lng: -0.1276 },
];

const BY_ID = new Map(CITIES.map((city) => [city.id, city]));

/** Listed cities whose English or Arabic name contains the text. */
export function searchCities(text: string): City[] {
  const wanted = normalise(text);
  if (!wanted) return [];
  return CITIES.filter((city) =>
    [city.nameEn, city.nameAr].some((name) => normalise(name).includes(wanted)),
  );
}

// Accents, Arabic diacritics and the common spellings of alef and taa marbuta.
function normalise(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u0622\u0623\u0625]/g, '\u0627')
    .replace(/\u0629/g, '\u0647')
    .trim()
    .toLowerCase();
}

export function findCity(id: string): City | undefined {
  return BY_ID.get(id);
}
