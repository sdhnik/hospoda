// Спільна дата закупів: звичний день, разова зміна тижня, найближчі закупи, запис через чергу ядра.
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import { shopSettings, tripFor, nextTrip, usualTrip, shopDatesOf, shopDateRow, shopDayRow, SEED_AT } from '../src/shopping.js';
import { createHospoda, setToken, setAuthServer } from '../src/index.js';
import { _reset } from '../src/store.js';
import { fakeGoogle } from './fakeGoogle.js';

const W = '2026-12-28'; // понеділок
const NEXT = '2027-01-04';
const at = (h) => `2026-12-24T${h}:00:00.000Z`;

describe('звичний день', () => {
  it('без записів — неділя або день пристрою', () => {
    expect(shopSettings([])).toEqual({ day: 7, dates: new Map(), known: false });
    expect(shopSettings([], 6)).toMatchObject({ day: 6, known: false });
    expect(shopSettings([{ id: 'shoppingDay', value: '3' }], 6)).toMatchObject({ day: 3, known: true });
    for (const value of ['', '0', '8', 'неділя', '1.5']) expect(shopSettings([{ id: 'shoppingDay', value }]), value).toMatchObject({ day: 7, known: false });
  });
  it('усі сім днів: останній такий день перед тижнем, понеділок — початок тижня', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((d) => usualTrip(W, d))).toEqual(
      ['2026-12-28', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']);
  });
  it('найближчі закупи для кожного дня й кожної дати: рівно сім днів між закупами, сьогодні включно', () => {
    for (let day = 1; day <= 7; day += 1) {
      const shop = shopSettings([], day);
      for (let d = 1; d <= 28; d += 1) {
        const today = `2026-12-${String(d).padStart(2, '0')}`;
        const { trip, week, changed } = nextTrip(today, shop);
        const ahead = (Date.parse(trip) - Date.parse(today)) / 86400000;
        expect(ahead).toBeGreaterThanOrEqual(0);
        expect(ahead).toBeLessThan(7);
        expect(new Date(trip).getUTCDay() || 7).toBe(day);
        expect(tripFor(week, shop)).toBe(trip);
        expect(changed).toBe(false);
      }
    }
  });
});

describe('разова зміна', () => {
  const sun = shopSettings([]);
  const set = (week, date) => shopSettings([shopDateRow(week, date, sun, at('10'))]);

  it('діє лише на свій тиждень', () => {
    const shop = set(W, '2026-12-25');
    expect(nextTrip('2026-12-24', shop)).toEqual({ trip: '2026-12-25', week: W, usual: '2026-12-27', changed: true });
    expect(tripFor(NEXT, shop)).toBe('2027-01-03');
  });
  it('перенесені раніше закупи не повторюються в неділю', () => {
    const shop = set(W, '2026-12-25');
    expect(nextTrip('2026-12-25', shop).week).toBe(W);
    for (const today of ['2026-12-26', '2026-12-27', '2026-12-28']) expect(nextTrip(today, shop), today).toMatchObject({ week: NEXT, trip: '2027-01-03' });
  });
  it('перенесені на понеділок лишаються найближчими до понеділка', () => {
    const shop = set(W, W);
    expect(nextTrip('2026-12-27', shop)).toMatchObject({ trip: W, week: W });
    expect(nextTrip(W, shop)).toMatchObject({ trip: W, week: W });
    expect(nextTrip('2026-12-29', shop)).toMatchObject({ week: NEXT });
  });
  it('скасування повертає звичний день, вибір звичного дня — теж скасування', () => {
    const back = [shopDateRow(W, null, sun, at('11')), shopDateRow(W, '2026-12-27', sun, at('12'))];
    for (const row of back) {
      expect(row.value).toBe('');
      expect(nextTrip('2026-12-24', shopSettings([shopDateRow(W, '2026-12-26', sun, at('10')), row]))).toMatchObject({ trip: '2026-12-27', changed: false });
    }
  });
  it('зміна звичного дня разової дати не чіпає', () => {
    const shop = shopSettings([shopDayRow(6, at('12')), shopDateRow(W, '2026-12-24', sun, at('10'))]);
    expect([tripFor(W, shop), tripFor(NEXT, shop)]).toEqual(['2026-12-24', '2027-01-02']);
  });
  it('обрати можна сім дат до понеділка; чужа чи зіпсована не діє', () => {
    expect(shopDatesOf(W)).toEqual(['2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28']);
    expect(() => shopDateRow(W, '2026-12-21', sun)).toThrow();
    expect(() => shopDateRow(W, '2026-12-29', sun)).toThrow();
    expect(() => shopDayRow(8)).toThrow();
    for (const value of ['2026-12-29', '2026-12-21', '27.12.2026', '2026-13-40', 'сб']) expect(shopSettings([{ id: `shopDate:${W}`, value }]).dates.size, value).toBe(0);
    expect(shopSettings([{ id: 'shopDate:2026-12-29', value: '2026-12-27' }]).dates.size).toBe(0);
  });
  it('з кількох записів тижня діє найновіший, хоч у якому порядку', () => {
    const a = shopDateRow(W, '2026-12-25', sun, at('10')); const b = shopDateRow(W, '2026-12-26', sun, at('12'));
    for (const rows of [[a, b], [b, a]]) expect(tripFor(W, shopSettings(rows))).toBe('2026-12-26');
  });
});

describe('два пристрої', () => {
  const sun = shopSettings([]);
  const device = async (g, name) => {
    await _reset(name);
    const h = createHospoda({ app: 'test', fetchFn: g.fetch });
    await setToken('t1');
    await h.init();
    await h.connect();
    return h;
  };
  const read = async (h) => shopSettings((await h.read(['settings'])).settings);

  it('пізніша зміна перемагає, навіть коли стара доходить останньою', async () => {
    setAuthServer('');
    const g = fakeGoogle();
    let h = await device(g, 'shop-phone');
    await h.upsert('settings', shopDateRow(W, '2026-12-26', sun, at('12')));
    await h.sync();
    h = await device(g, 'shop-tablet'); // був без зв'язку, змінив раніше
    await h.upsert('settings', shopDateRow(W, '2026-12-25', sun, at('09')));
    expect(await h.sync()).toMatchObject({ skipped: 1 });
    expect(tripFor(W, await read(h))).toBe('2026-12-26');
    await h.upsert('settings', shopDateRow(W, null, sun, at('13')));
    await h.sync();
    expect(tripFor(W, await read(h))).toBe('2026-12-27');
  });
  it('перший запис звичного дня не перекриває вже обраного', async () => {
    const g = fakeGoogle();
    let h = await device(g, 'day-phone');
    await h.upsert('settings', shopDayRow(6, at('09')));
    await h.sync();
    h = await device(g, 'day-new');
    await h.upsert('settings', shopDayRow(7, SEED_AT));
    await h.sync();
    expect((await read(h)).day).toBe(6);
    await h.upsert('settings', shopDayRow(4, at('10')));
    await h.sync();
    expect((await read(h)).day).toBe(4);
  });
});
