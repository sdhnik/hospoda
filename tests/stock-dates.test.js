// Терміни придатності понад 10 днів і події після дати розрахунку (рев'ю ядра 1.14.0).
import { describe, it, expect } from 'vitest';
import { replay, stockState, activeEvents, NEVER } from '../src/stock.js';

const yogurt = { id: 'y', name: 'Йогурт', packType: 'package', packSize: 1000, unit: 'g', daysPerPack: 7, storage: 'fridge', shelfLifeDays: 14, openDays: 7 };
let n = 0;
const ev = (day, type, value = '', id = `e${++n}`) => ({ id, productId: 'y', date: `2026-12-${day}`, type, value, seq: ++n });
const cook = (day, grams) => ({ id: `c${++n}`, at: `2026-12-${day}T09:00:00`, recipeId: 'd', used: `y=${grams}` });
const at = (events, date, { product = yogurt, cooklog = [], freezer = [], packs = true } = {}) =>
  stockState([product], events, date.length === 2 ? `2026-12-${date}` : date, { inRecipes: new Set(['y']), cooklog, freezer, packs }).get('y');

describe('термін понад 10 днів', () => {
  const two = [ev('12', 'bought', '2')];
  it('дві закриті упаковки по 14 днів: останній придатний день 26-те', () => {
    expect(at(two, '26')).toMatchObject({ stock: 2000 });
    expect(at(two, '26').packs.sealed.map((x) => x.until)).toEqual(['2026-12-26', '2026-12-26']);
    expect(at(two, '27').stock).toBe(0);
    expect(at(two, '28')).toMatchObject({ stock: 0, packs: { opened: [], sealed: [], unknown: 0 } });
  });
  it('відкрита живе openDays, закрита — свій термін', () => {
    const cooklog = [cook('14', 300)];
    expect(at(two, '20', { cooklog }).packs).toMatchObject({ opened: [{ u: 700, until: '2026-12-20' }], sealed: [{ u: 1000, until: '2026-12-26' }] });
    expect(at(two, '21', { cooklog }).stock).toBe(1000);
    expect(at(two, '27', { cooklog }).stock).toBe(0);
  });
  it('відкрита наприкінці терміну не переживає термін закритої', () => {
    expect(at(two, '25', { cooklog: [cook('24', 300)] }).packs.opened).toEqual([{ u: 700, since: '2026-12-24', until: '2026-12-26', exact: true }]);
  });
  it('покупки різних днів псуються окремо', () => {
    const later = [...two, ev('20', 'bought', '1')];
    expect(at(later, '27').stock).toBe(1000);
    expect(at(later, '2027-01-04').stock).toBe(0);
  });
  it('товар без openDays теж має термін: яйця 28 днів', () => {
    const eggs = { ...yogurt, packType: 'tray', packSize: 12, unit: 'pcs', gramsPerPiece: 55, shelfLifeDays: 28, openDays: '' };
    expect(at(two, '2027-01-09', { product: eggs }).stock).toBe(24);
    expect(at(two, '2027-01-10', { product: eggs }).stock).toBe(0);
  });
  it('заданий термін діє і для товару, що зберігається в морозилці', () => {
    const meat = { ...yogurt, storage: 'freezer', shelfLifeDays: 90, openDays: '' };
    expect(at(two, '2027-03-12', { product: meat }).stock).toBe(2000);
    expect(at(two, '2027-03-13', { product: meat }).stock).toBe(0);
  });
  it.each(['', undefined, '0'])('термін не задано (%s): закрита не псується, відкрита — за openDays', (shelfLifeDays) => {
    const passata = { ...yogurt, shelfLifeDays, storage: 'cupboard' };
    expect(at(two, '2027-06-01', { product: passata })).toMatchObject({ stock: 2000, packs: { sealed: [{ until: null }, { until: null }] } });
    expect(at(two, '2027-06-01', { product: passata, cooklog: [cook('14', 300)] }).stock).toBe(1000);
    expect(at(two, '2027-06-01', { product: passata }).lots.every((l) => l.exp === NEVER)).toBe(true);
  });
  it('перевірка після терміну: продукт є, а термін невідомий', () => {
    expect(at([...two, ev('28', 'checked', 'week')], '30')).toMatchObject({ packs: { opened: [], sealed: [] } });
    expect(at([...two, ev('28', 'checked', 'week')], '30').stock).toBeGreaterThan(0);
  });
  it('без packs — як до 1.14: термін понад 10 днів не діє', () => {
    expect(at(two, '28', { packs: false }).stock).toBe(2000);
  });
});

describe('події після дати розрахунку', () => {
  const first = ev('12', 'bought', '2', 'b1');
  it.each([true, false])('майбутньої покупки ще немає (packs: %s)', (packs) => {
    expect(at([first], '11', { packs })).toBeUndefined();
    expect(at([first, ev('15', 'bought', '1')], '14', { packs }).stock).toBe(2000);
    expect(at([first, ev('15', 'bought', '1')], '15', { packs }).stock).toBe(3000);
    expect(replay({ ...yogurt }, [first], '2026-12-11', null, 'recipe', { packs })).toMatchObject({ stock: null, history: [] });
  });
  it('скасування виправляє запис, тож діє й на дати до нього', () => {
    const list = [first, ev('16', 'undone', 'b1')];
    for (const day of ['12', '15', '16', '20']) expect(at(list, day).stock).toBe(null);
    expect(at([...list, ev('14', 'bought', '1')], '15').stock).toBe(1000);
  });
  it('скасована майбутня покупка не лишає сліду', () => {
    const list = [first, ev('18', 'bought', '1', 'b2'), ev('19', 'undone', 'b2')];
    for (const day of ['17', '18', '19']) expect(at(list, day).stock).toBe(2000);
    expect(at(list, '11')).toBeUndefined(); // ще жодного запису — як і без скасованого
  });
  it('скасоване майбутнє «закінчилось» теж', () => {
    const list = [first, ev('18', 'ranOut', '', 'r1'), ev('18', 'undone', 'r1')];
    expect(at(list, '17')).toEqual(at([first], '17'));
    expect(at(list, '18').stock).toBe(2000);
  });
  it('майбутні «закінчилось», перевірка й повернення з архіву не змінюють стану', () => {
    for (const [type, value] of [['ranOut', ''], ['checked', 'none'], ['checked', 'more'], ['added', '']]) {
      const x = at([first, ev('18', type, value)], '17'); const y = at([first], '17');
      expect(x, type).toEqual(y);
    }
  });
  it('майбутні готування, «Немає вдома» й заморожування теж', () => {
    const cooklog = [{ ...cook('18', 300), missing: 'y' }];
    const freezer = [{ id: 'f', productId: 'y', grams: '500', date: '2026-12-18', status: 'frozen' }];
    expect(at([first], '17', { cooklog, freezer })).toEqual(at([first], '17'));
    expect(at([first], '18', { cooklog, freezer }).stock).not.toBe(2000);
  });
  it('без списання (товар не в стравах) майбутнє теж не враховується', () => {
    const st = (list) => stockState([yogurt], list, '2026-12-14', { packs: true }).get('y');
    expect(st([first, ev('15', 'bought', '1'), ev('16', 'checked', 'none')])).toEqual(st([first]));
  });
  it('activeEvents без until віддає всі події', () => {
    const list = [first, ev('16', 'undone', 'b1')];
    expect(activeEvents(list, 'y')).toEqual([]);
    expect(activeEvents(list.slice(0, 1), 'y', '2026-12-11')).toEqual([]);
  });
});
