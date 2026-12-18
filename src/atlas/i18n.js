// My Atlas — Persian (RTL, Jalali) / English (LTR, Gregorian). Language: ?lang= → localStorage 'atlas-lang' → fa.
import { createContext, useContext } from 'react';
import { ATLAS_COUNTRIES, ATLAS_CONTINENTS } from '../../cloudflare/lib/atlas-countries.js';

export const DICT = {
  fa: {
    brand: 'اطلس سفرهای من', tagline: 'هر سنجاق یک داستان است. هر سفر یک فصل.', skip: 'پرش به محتوا',
    nav_home: 'خانه', nav_explore: 'کاوش', nav_gallery: 'گالری', nav_timeline: 'خط زمان',
    lang_switch: 'English', theme_light: 'حالت روز', theme_dark: 'حالت شب',
    hero_label: 'آرشیو شخصی سفر', hero_title: 'ردپاهای من روی زمین.',
    hero_text: 'نقشه‌ای زنده از جاهایی که رفته‌ام، آدم‌هایی که دیده‌ام و لحظه‌هایی که نمی‌خواهم فراموش کنم.',
    explore_world: 'جهانم را بگرد', take_me_back: 'مرا به گذشته ببر',
    s_countries: 'کشور', s_cities: 'شهر', s_continents: 'قاره', s_trips: 'سفر', s_flights: 'پرواز', s_km: 'کیلومتر', s_nights: 'شب خارج از خانه', s_memories: 'خاطره', s_photos: 'عکس', s_days: 'روز سفر',
    estimated: 'تخمینی', estimated_note: 'مسافت‌ها تخمینی‌اند: فاصلهٔ مستقیم (هاورساین) بین نقاط ثبت‌شده.',
    world_explored: 'از جهان دیده‌شده', of_world: 'از {n} کشور',
    sec_recent: 'ماجراهای اخیر', sec_fav_mem: 'خاطره‌های محبوب', sec_timeline: 'مرور سال‌ها', sec_stats: 'سفرها در یک نگاه', sec_wish: 'رؤیاهای بعدی', sec_otd: 'در چنین روزی',
    see_all: 'همه', open_timeline: 'خط زمان کامل', open_gallery: 'گالری کامل',
    years_ago: '{n} سال پیش', days_ago: '{n} روز پیش', today: 'امروز',
    v_globe: 'کره', v_map: 'نقشه', v_gallery: 'گالری', v_timeline: 'خط زمان', view_label: 'نمای کاوش',
    f_search: 'جست‌وجوی شهر، کشور، خاطره…', f_year: 'سال', f_continent: 'قاره', f_type: 'نوع سفر', f_all: 'همه', f_fav: 'فقط محبوب‌ها', f_clear: 'پاک‌کردن فیلترها', f_results: '{n} سفر',
    no_results: 'سفری با این فیلترها پیدا نشد.',
    empty_title: 'اولین سنجاق هنوز کوبیده نشده.', empty_text: 'وقتی اولین سفر منتشر شود، این‌جا جان می‌گیرد: کره روشن می‌شود و داستان‌ها از راه می‌رسند.', empty_owner: 'اولین سفرت را ثبت کن',
    private_title: 'این اطلس فعلاً خصوصی است.', private_text: 'صاحب اطلس هنوز چیزی را عمومی نکرده است.',
    error_title: 'بارگذاری نشد.', retry: 'دوباره', not_found: 'این صفحه پیدا نشد.', back_home: 'بازگشت به اطلس',
    loading: 'در حال آماده‌سازی نقشه…',
    trip_no: 'سفر شمارهٔ', boarding: 'کارت پرواز خاطره', passenger: 'مسافر', from: 'از', to: 'به', date: 'تاریخ', class: 'کلاس', gate: 'گیت', seat: 'صندلی', duration: 'مدت',
    days_n: '{n} روز', nights_n: '{n} شب', photos_n: '{n} عکس', videos_n: '{n} ویدیو', memories_n: '{n} خاطره', km_n: '{n} کیلومتر',
    story: 'روایت', journal: 'دفتر سفر', route: 'مسیر', gallery: 'تصاویر', conclusion: 'جمع‌بندی', fav_food: 'غذای محبوب', fav_memory: 'بهترین لحظه', soundtrack: 'موسیقی این سفر', would_revisit: 'دوباره می‌روم', companions: 'همسفرها', accommodation: 'اقامت',
    prev_trip: 'سفر قبلی', next_trip: 'سفر بعدی', prev: 'قبلی', next: 'بعدی', back_trip: 'بازگشت به سفر',
    all_days: 'همهٔ روزها', day_n: 'روز {n}', open_gmaps: 'در گوگل‌مپ', fullscreen: 'تمام‌صفحه', exit_fullscreen: 'خروج از تمام‌صفحه', compass: 'قطب‌نما — برگرداندن به شمال',
    reset_view: 'نمای اول', routes: 'مسیرها', wishlist_layer: 'آرزوها', labels: 'برچسب‌ها', to_2d: 'نقشهٔ دوبعدی', pause_rotation: 'توقف چرخش', resume_rotation: 'چرخش',
    approx: 'مختصات تقریبی', year_only: 'فقط سال', qr: 'کد QR این سفر', qr_hint: 'برای باز کردن این صفحه اسکن کن',
    close: 'بستن', viewer: 'نمایشگر تصویر', of: 'از', another: 'یکی دیگر', open_memory: 'باز کردن خاطره', no_memory: 'هنوز خاطره‌ای برای برگشتن نیست.', round_done: 'همهٔ خاطره‌ها را دیدی؛ دور تازه شروع شد.',
    webgl_off: 'مرورگرت کرهٔ سه‌بعدی را نشان نمی‌دهد؛ نقشهٔ دوبعدی را ببین.', map_off: 'نقشه بارگذاری نشد.',
    visits_n: '{n} بار', planned: 'برنامه‌ریزی‌شده', visited: 'دیده‌شده', wish: 'آرزو', priority: 'اولویت', target_year: 'سال هدف',
    gallery_empty: 'هنوز تصویری منتشر نشده.', timeline_empty: 'هنوز سفری در خط زمان نیست.', load_more: 'بیشتر',
    mood: 'حال', weather: 'هوا', place: 'مکان', tags: 'برچسب‌ها', drag_close: 'برای بستن بکش',
    owner_panel: 'پنل مدیریت اطلس', shared_view: 'این صفحه با لینک اشتراک باز شده است.',
    footer_note: 'آرشیو شخصی؛ نه سند هویتی یا سفر.', map_credit: 'نقشه',
  },
  en: {
    brand: 'My Atlas', tagline: 'Every pin is a story. Every journey is a chapter.', skip: 'Skip to content',
    nav_home: 'Home', nav_explore: 'Explore', nav_gallery: 'Gallery', nav_timeline: 'Timeline',
    lang_switch: 'فارسی', theme_light: 'Light mode', theme_dark: 'Dark mode',
    hero_label: 'PERSONAL TRAVEL ARCHIVE', hero_title: 'My footprints on Earth.',
    hero_text: 'A living map of the places I have been, the people I met and the moments I never want to forget.',
    explore_world: 'Explore My World', take_me_back: 'Take Me Back',
    s_countries: 'Countries', s_cities: 'Cities', s_continents: 'Continents', s_trips: 'Trips', s_flights: 'Flights', s_km: 'Kilometres', s_nights: 'Nights away', s_memories: 'Memories', s_photos: 'Photos', s_days: 'Travel days',
    estimated: 'estimated', estimated_note: 'Distances are estimated: straight-line (haversine) between recorded points.',
    world_explored: 'of the world explored', of_world: 'of {n} countries',
    sec_recent: 'Recent adventures', sec_fav_mem: 'Favourite memories', sec_timeline: 'Through the years', sec_stats: 'Travels at a glance', sec_wish: 'Dreams ahead', sec_otd: 'On this day',
    see_all: 'See all', open_timeline: 'Full timeline', open_gallery: 'Full gallery',
    years_ago: '{n} years ago', days_ago: '{n} days ago', today: 'Today',
    v_globe: 'Globe', v_map: 'Map', v_gallery: 'Gallery', v_timeline: 'Timeline', view_label: 'Explorer view',
    f_search: 'Search a city, country, memory…', f_year: 'Year', f_continent: 'Continent', f_type: 'Trip type', f_all: 'All', f_fav: 'Favourites only', f_clear: 'Clear filters', f_results: '{n} trips',
    no_results: 'No trips match these filters.',
    empty_title: 'The first pin is still waiting.', empty_text: 'Once the first trip is published this place comes alive: the globe lights up and the stories arrive.', empty_owner: 'Add your first trip',
    private_title: 'This atlas is private for now.', private_text: 'Nothing has been made public yet.',
    error_title: 'Could not load.', retry: 'Retry', not_found: 'This page was not found.', back_home: 'Back to the atlas',
    loading: 'Preparing the map…',
    trip_no: 'Trip No.', boarding: 'Memory boarding pass', passenger: 'Passenger', from: 'From', to: 'To', date: 'Date', class: 'Class', gate: 'Gate', seat: 'Seat', duration: 'Duration',
    days_n: '{n} days', nights_n: '{n} nights', photos_n: '{n} photos', videos_n: '{n} videos', memories_n: '{n} memories', km_n: '{n} km',
    story: 'Story', journal: 'Journal', route: 'Route', gallery: 'Photos', conclusion: 'Looking back', fav_food: 'Favourite food', fav_memory: 'Best moment', soundtrack: 'Soundtrack', would_revisit: 'Would go back', companions: 'Travelled with', accommodation: 'Stayed at',
    prev_trip: 'Previous trip', next_trip: 'Next trip', prev: 'Previous', next: 'Next', back_trip: 'Back to the trip',
    all_days: 'All days', day_n: 'Day {n}', open_gmaps: 'Google Maps', fullscreen: 'Fullscreen', exit_fullscreen: 'Exit fullscreen', compass: 'Compass — reset north',
    reset_view: 'Reset view', routes: 'Routes', wishlist_layer: 'Wishlist', labels: 'Labels', to_2d: '2D map', pause_rotation: 'Pause rotation', resume_rotation: 'Rotate',
    approx: 'Approximate location', year_only: 'Year only', qr: 'QR code for this trip', qr_hint: 'Scan to open this page',
    close: 'Close', viewer: 'Image viewer', of: 'of', another: 'Another one', open_memory: 'Open memory', no_memory: 'No memories to go back to yet.', round_done: 'You have seen them all — a new round begins.',
    webgl_off: 'Your browser cannot show the 3D globe — try the 2D map.', map_off: 'The map could not be loaded.',
    visits_n: '{n}×', planned: 'Planned', visited: 'Visited', wish: 'Wish', priority: 'Priority', target_year: 'Target year',
    gallery_empty: 'No photos published yet.', timeline_empty: 'No trips on the timeline yet.', load_more: 'Load more',
    mood: 'Mood', weather: 'Weather', place: 'Place', tags: 'Tags', drag_close: 'Drag to close',
    owner_panel: 'Atlas admin', shared_view: 'You opened this page with a share link.',
    footer_note: 'A personal archive — not an identity or travel document.', map_credit: 'Map',
    f_results_one: '1 trip', days_n_one: '1 day', nights_n_one: '1 night', photos_n_one: '1 photo', videos_n_one: '1 video', memories_n_one: '1 memory', years_ago_one: '1 year ago', days_ago_one: '1 day ago',
  },
};

export const TYPES = {
  fa: { leisure: 'تفریحی', business: 'کاری', family: 'خانوادگی', solo: 'تنها', friends: 'با دوستان', romantic: 'عاشقانه', adventure: 'ماجراجویی', study: 'تحصیلی', pilgrimage: 'زیارتی', 'road-trip': 'جاده‌ای', other: 'سایر' },
  en: { leisure: 'Leisure', business: 'Business', family: 'Family', solo: 'Solo', friends: 'Friends', romantic: 'Romantic', adventure: 'Adventure', study: 'Study', pilgrimage: 'Pilgrimage', 'road-trip': 'Road trip', other: 'Other' },
};
export const MOODS = {
  fa: { happy: 'شاد', excited: 'هیجان‌زده', peaceful: 'آرام', emotional: 'احساسی', nostalgic: 'نوستالژیک', surprised: 'شگفت‌زده', adventurous: 'ماجراجو', relaxed: 'رها' },
  en: { happy: 'Happy', excited: 'Excited', peaceful: 'Peaceful', emotional: 'Emotional', nostalgic: 'Nostalgic', surprised: 'Surprised', adventurous: 'Adventurous', relaxed: 'Relaxed' },
};
export const KINDS = {
  fa: { attraction: 'دیدنی', restaurant: 'رستوران', hotel: 'اقامتگاه', airport: 'فرودگاه', beach: 'ساحل', nature: 'طبیعت', shopping: 'خرید', adventure: 'ماجراجویی', food: 'غذا', people: 'آدم‌ها', transportation: 'جابه‌جایی', moment: 'لحظه', other: 'سایر' },
  en: { attraction: 'Sight', restaurant: 'Restaurant', hotel: 'Stay', airport: 'Airport', beach: 'Beach', nature: 'Nature', shopping: 'Shopping', adventure: 'Adventure', food: 'Food', people: 'People', transportation: 'Transport', moment: 'Moment', other: 'Other' },
};
export const SEGMENTS = {
  fa: { flight: 'پرواز', train: 'قطار', car: 'خودرو', bus: 'اتوبوس', ship: 'کشتی', other: 'سایر' },
  en: { flight: 'Flight', train: 'Train', car: 'Car', bus: 'Bus', ship: 'Ship', other: 'Other' },
};

const COUNTRY = new Map(ATLAS_COUNTRIES.map(r => [r[0], r]));
export const NUMERIC_TO_A2 = new Map(ATLAS_COUNTRIES.filter(r => r[8]).map(r => [r[8], r[0]]));
export { ATLAS_CONTINENTS };

export function readLang() {
  const q = new URLSearchParams(location.search).get('lang');
  if (q === 'en' || q === 'fa') { try { localStorage.setItem('atlas-lang', q); } catch (e) {} return q; }
  try { return localStorage.getItem('atlas-lang') === 'en' ? 'en' : 'fa'; } catch (e) { return 'fa'; }
}

export function makeI18n(lang) {
  const d = DICT[lang] || DICT.fa, loc = lang === 'en' ? 'en-US' : 'fa-IR';
  const t = (k, vars) => { if (vars && String(vars.n) === '1' && d[k + '_one']) return d[k + '_one']; let s = d[k] ?? DICT.en[k] ?? k; if (vars) for (const [a, b] of Object.entries(vars)) s = s.replace('{' + a + '}', b); return s; };
  const num = (n, opts) => (n == null || Number.isNaN(Number(n)) ? '—' : Number(n).toLocaleString(loc, opts));
  const digits = s => (lang === 'fa' ? String(s).replace(/\d/g, x => '۰۱۲۳۴۵۶۷۸۹'[x]) : String(s));
  const dateFmt = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'fa-IR-u-ca-persian', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const shortFmt = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'fa-IR-u-ca-persian', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const monthFmt = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'fa-IR-u-ca-persian', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const yearFmt = new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'fa-IR-u-ca-persian', { year: 'numeric', timeZone: 'UTC' });
  const asDate = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null; };
  // date-only ISO strings are calendar dates (no timezone shift); 'year' precision shows the Gregorian year only
  const date = (iso, precision) => { if (!iso) return ''; if (precision === 'year' || /^\d{4}$/.test(iso)) return digits(String(iso).slice(0, 4)); const x = asDate(iso); return x ? dateFmt.format(x) : ''; };
  const short = iso => { const x = asDate(iso); return x ? shortFmt.format(x) : ''; };
  const month = iso => { const x = asDate(iso); return x ? monthFmt.format(x) : ''; };
  const year = iso => { if (/^\d{4}$/.test(iso || '')) return digits(iso); const x = asDate(iso); return x ? yearFmt.format(x).replace(/[^\d۰-۹]/g, '') : ''; };
  const range = (a, b, precision) => { if (precision === 'year') return date(a, 'year'); if (!a) return ''; if (!b || b === a) return date(a); return short(a) + ' – ' + date(b); };
  const country = c => { if (!c) return ''; const code = typeof c === 'string' ? c : c.code; const r = COUNTRY.get(code); if (r) return lang === 'en' ? r[2] : r[3]; return typeof c === 'string' ? c : (lang === 'en' ? c.name : c.name_fa) || ''; };
  const continent = code => (ATLAS_CONTINENTS[code] || [])[lang === 'en' ? 0 : 1] || code;
  const time = hm => (hm ? digits(hm) : '');
  return { lang, dir: lang === 'en' ? 'ltr' : 'rtl', sep: lang === 'en' ? ', ' : '، ', t, num, digits, date, short, month, year, range, country, continent, time, type: k => (TYPES[lang] || TYPES.fa)[k] || k, mood: k => (MOODS[lang] || MOODS.fa)[k] || k, kind: k => (KINDS[lang] || KINDS.fa)[k] || k, seg: k => (SEGMENTS[lang] || SEGMENTS.fa)[k] || k };
}

export const I18n = createContext(makeI18n('fa'));
export const useI18n = () => useContext(I18n);
