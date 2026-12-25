// Спільна дата закупів Комори, Печі й автоменю: коли купуємо продукти на тиждень плану.
//
//   import { shopSettings, tripFor, nextTrip } from 'hospoda-core/shopping';
//
// Вкладка settings, без зміни формату таблиці:
//   shoppingDay            — звичний день закупів, 1 = понеділок … 7 = неділя. Пише лише Комора.
//   shopDate:<понеділок>   — дата закупів для одного тижня плану; порожньо — скасовано, діє звичний день.
//                            Пишуть Комора (Список) і Піч («Тиждень»).
// Кожна зміна — один рядок з updatedAt: у черзі ядра перемагає пізніша, тож пристрій, що довго був без
// зв'язку, не перезапише новішого рішення (outbox.js, upsert).
//
// Тиждень плану — від понеділка. На нього купуємо в останні сім днів перед ним або в сам понеділок.
// Чисті функції без мережі й бази.

const DAY = 86400000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const days = (iso) => Date.parse(`${iso}T00:00:00Z`) / DAY;
const add = (iso, n) => new Date((days(iso) + n) * DAY).toISOString().slice(0, 10);
const weekday = (iso) => ((days(iso) + 3) % 7) + 1; // 1970-01-01 — четвер
const isDate = (s) => ISO.test(s) && Number.isFinite(days(s)) && add(s, 0) === s;

export const SHOP_DAY_ID = 'shoppingDay';
export const SHOP_DATE_PREFIX = 'shopDate:';
export const DEFAULT_SHOP_DAY = 7;

/** Час для першого запису звичного дня з пристрою: старіший за будь-яку справжню зміну, тож її не перекриє. */
export const SEED_AT = '2000-01-01T00:00:00.000Z';

const dayOf = (v) => { const n = Number(String(v ?? '').trim()); return Number.isInteger(n) && n >= 1 && n <= 7 ? n : null; };

/** Дати, які можна обрати для тижня: від вівторка перед ним до його понеділка. */
export const shopDatesOf = (week) => Array.from({ length: 7 }, (_, i) => add(week, i - 6));

const fits = (week, date) => isDate(date) && isDate(week) && weekday(week) === 1 && date > add(week, -7) && date <= week;

/**
 * Рядки settings → { day, dates, known }: day — звичний день, dates — Map понеділок → дата закупів,
 * known — чи є в таблиці спільний звичний день. Рядок з чужою чи зіпсованою датою не діє.
 * З кількох рядків з одним id діє найновіший (зміни з черги пристрою можна дописати в кінець).
 */
export function shopSettings(rows = [], fallbackDay = DEFAULT_SHOP_DAY) {
  const last = new Map();
  for (const r of rows || []) {
    const id = String(r?.id ?? '').trim();
    if (id !== SHOP_DAY_ID && !id.startsWith(SHOP_DATE_PREFIX)) continue;
    const at = String(r.updatedAt ?? '');
    if (!last.has(id) || last.get(id).at <= at) last.set(id, { at, value: String(r.value ?? '').trim() });
  }
  const dates = new Map();
  for (const [id, { value }] of last) {
    if (id === SHOP_DAY_ID) continue;
    const week = id.slice(SHOP_DATE_PREFIX.length);
    if (fits(week, value)) dates.set(week, value);
  }
  const day = dayOf(last.get(SHOP_DAY_ID)?.value);
  return { day: day ?? dayOf(fallbackDay) ?? DEFAULT_SHOP_DAY, dates, known: day !== null };
}

/** Звичний день закупів перед тижнем: останній такий день до понеділка; понеділок — сам початок тижня. */
export const usualTrip = (week, day = DEFAULT_SHOP_DAY) => (day === 1 ? week : add(week, day - 8));

/** Дата закупів на тиждень плану week (понеділок): своя, а без неї — звичний день. */
export const tripFor = (week, shop) => shop.dates.get(week) ?? usualTrip(week, shop.day);

/**
 * Найближчі закупи від сьогодні включно: { trip, week, usual, changed }.
 * week — тиждень плану, на який купуємо. Кожен тиждень має рівно одну дату, тож перенесені раніше закупи
 * не повторюються у звичний день: після них найближчі вже на наступний тиждень.
 */
export function nextTrip(today, shop) {
  let week = add(today, 1 - weekday(today));
  while (tripFor(week, shop) < today) week = add(week, 7);
  const trip = tripFor(week, shop);
  const usual = usualTrip(week, shop.day);
  return { trip, week, usual, changed: trip !== usual };
}

/** Рядок settings: закупи на тиждень week — date; null або звичний день скасовує разову зміну. */
export function shopDateRow(week, date, shop, now = new Date().toISOString()) {
  const own = date && date !== usualTrip(week, shop.day) ? date : '';
  if (own && !fits(week, own)) throw new Error(`Закупи на тиждень від ${week} не можуть бути ${own}`);
  return { id: `${SHOP_DATE_PREFIX}${week}`, value: own, updatedAt: now };
}

/** Рядок settings зі звичним днем. Перший запис із пристрою (не вибір людини) — з часом SEED_AT. */
export function shopDayRow(day, now = new Date().toISOString()) {
  if (!dayOf(day)) throw new Error(`День закупів має бути від 1 до 7, а не «${day}»`);
  return { id: SHOP_DAY_ID, value: String(day), updatedAt: now };
}
